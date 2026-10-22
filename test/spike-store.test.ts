// SPIKE: JS MessageStoreAdapter through the loopback harness.
// Run alone:  node --test --import tsx test/spike-store.test.ts
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  Acceptor,
  Initiator,
  SessionSettings,
  SessionID,
  createMessage,
  sendToTarget,
  FIELD,
  MsgType,
  Side,
  type Message,
} from '../dist/esm/index.js';
import { native } from '../dist/esm/native.js';
import { acceptorCfg, initiatorCfg, freePort, waitForEvent, waitUntil } from './helpers.js';
import { MapMessageStore, SleepyAdapter } from './spike-adapters.js';

const T = 10_000;
const INI_ID = new SessionID('FIX.4.4', 'CLIENT', 'SERVER');
const ACC_ID = new SessionID('FIX.4.4', 'SERVER', 'CLIENT');

function newOrder(tag = 'x') {
  return createMessage()
    .setField(FIELD.MsgType, MsgType.NewOrderSingle)
    .setField(FIELD.ClOrdID, tag)
    .setField(FIELD.Symbol, 'SPK')
    .setField(FIELD.Side, Side.Buy)
    .setField(FIELD.OrderQty, 1);
}

const noReset = (cfg: string) => cfg.replace('ResetOnLogon=Y', 'ResetOnLogon=N');

interface Received {
  seq: string;
  possDup: string;
  clOrdID: string;
}

function makePair(
  port: number,
  accStore: 'memory' | MapMessageStore | SleepyAdapter,
  iniStore: 'memory' | MapMessageStore | SleepyAdapter,
  resetOnLogon = true,
) {
  const received: Received[] = [];
  const accCfg = resetOnLogon ? acceptorCfg(port) : noReset(acceptorCfg(port));
  const iniCfg = resetOnLogon ? initiatorCfg(port) : noReset(initiatorCfg(port));
  const acc = new Acceptor({
    settings: SessionSettings.fromString(accCfg),
    store: accStore,
    log: 'none',
    handlers: {
      fromApp(msg: Message) {
        received.push({
          seq: msg.getHeaderField(FIELD.MsgSeqNum),
          possDup: safeHeader(msg, FIELD.PossDupFlag),
          clOrdID: msg.getFieldIfSet(FIELD.ClOrdID) ?? '',
        });
      },
    },
  });
  const ini = new Initiator({ settings: SessionSettings.fromString(iniCfg), store: iniStore, log: 'none' });
  return { acc, ini, received };
}

function safeHeader(msg: Message, tag: number): string {
  try {
    return msg.getHeaderField(tag);
  } catch {
    return '';
  }
}

async function logonBoth(acc: Acceptor, ini: Initiator) {
  const logons = Promise.all([
    waitForEvent(acc, 'logon', 'acceptor logon', T),
    waitForEvent(ini, 'logon', 'initiator logon', T),
  ]);
  await acc.start();
  await ini.start();
  await logons;
}

describe('SPIKE: JS message store', () => {
  test('sync Map adapter on both sides: messages flow, seqnums persist write-through', { timeout: 30_000 }, async () => {
    const port = await freePort();
    const accStore = new MapMessageStore();
    const iniStore = new MapMessageStore();
    const { acc, ini, received } = makePair(port, accStore, iniStore);
    try {
      await logonBoth(acc, ini);
      assert.ok(iniStore.calls.includes('create'), 'constructor called create() (no row yet)');
      assert.ok(iniStore.calls.includes('reset'), 'ResetOnLogon=Y: reset() went through the adapter');
      assert.equal(await sendToTarget(newOrder('a'), INI_ID), true);
      assert.equal(await sendToTarget(newOrder('b'), INI_ID), true);
      assert.ok(await waitUntil(() => received.length === 2, T));
      const session = ini.getSession(INI_ID)!;
      const row = iniStore.rows.get(INI_ID.toString())!;
      assert.equal(row.state.nextSenderMsgSeqNum, session.getExpectedSenderNum(), 'adapter row == C++ cache');
      assert.equal(row.state.nextTargetMsgSeqNum, session.getExpectedTargetNum());
      assert.ok(row.messages.has(2) && row.messages.has(3), 'orders 2 and 3 persisted');
      // Every outbound message = setMessage + setSeqNums (2 round trips), as upstream.
      const sets = iniStore.calls.filter((c) => c.startsWith('setMessage(')).length;
      assert.ok(sets >= 3, `logon + 2 orders persisted, got ${sets}`);
    } finally {
      await ini.stop().catch(() => {});
      await acc.stop().catch(() => {});
    }
    assert.ok(iniStore.calls.includes('close'), 'destroy() reached close()');
  });

  test('async (sleeping) adapter: promise-aware channel, both sides, 20 messages', { timeout: 40_000 }, async () => {
    const port = await freePort();
    const accStore = new SleepyAdapter(undefined, { delayMs: 1 });
    const iniStore = new SleepyAdapter(undefined, { delayMs: 1 });
    const { acc, ini, received } = makePair(port, accStore, iniStore);
    try {
      await logonBoth(acc, ini);
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => sendToTarget(newOrder(`o${i}`), INI_ID)));
      assert.ok(results.every(Boolean));
      assert.ok(await waitUntil(() => received.length === 20, T), `received ${received.length}`);
      const seqs = received.map((r) => Number(r.seq));
      assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'in order');
      assert.equal(accStore.maxInflight, 1, 'acceptor store calls never overlap (one network thread)');
      assert.equal(iniStore.inner.rows.get(INI_ID.toString())!.state.nextSenderMsgSeqNum, ini.getSession(INI_ID)!.getExpectedSenderNum());
    } finally {
      await ini.stop().catch(() => {});
      await acc.stop().catch(() => {});
    }
  });

  test('adapter rejection on setMessage: send reports false, seqnum unchanged, session survives, retry reuses the seqnum', { timeout: 30_000 }, async () => {
    const port = await freePort();
    let failNext = false;
    const iniStore = new SleepyAdapter(undefined, { delayMs: 1, rejectSetMessage: () => failNext });
    const { acc, ini, received } = makePair(port, 'memory', iniStore);
    try {
      await logonBoth(acc, ini);
      const session = ini.getSession(INI_ID)!;
      const before = session.getExpectedSenderNum();
      failNext = true;
      assert.equal(await sendToTarget(newOrder('fail'), INI_ID), false, 'IOException in persist -> sendRaw returns false');
      failNext = false;
      assert.equal(session.getExpectedSenderNum(), before, 'cache not advanced');
      assert.equal(session.isLoggedOn(), true, 'outbound store failure is not fatal for the session');
      assert.equal(await sendToTarget(newOrder('ok'), INI_ID), true);
      assert.ok(await waitUntil(() => received.length === 1, T));
      assert.equal(received[0].seq, String(before), 'the retried message took the seqnum the failed one did not consume');
      assert.equal(received[0].clOrdID, 'ok');
    } finally {
      await ini.stop().catch(() => {});
      await acc.stop().catch(() => {});
    }
  });

  test('ResetOnLogon=N: restart with the same adapters continues seqnums; a gap is served from getMessages', { timeout: 60_000 }, async () => {
    const port = await freePort();
    const accStore = new MapMessageStore();
    const iniStore = new SleepyAdapter(undefined, { delayMs: 1 });
    let iniSenderAfterRun1: number;
    {
      const { acc, ini, received } = makePair(port, accStore, iniStore, false);
      await logonBoth(acc, ini);
      assert.equal(await sendToTarget(newOrder('r1a'), INI_ID), true);
      assert.equal(await sendToTarget(newOrder('r1b'), INI_ID), true);
      assert.ok(await waitUntil(() => received.length === 2, T));
      iniSenderAfterRun1 = ini.getSession(INI_ID)!.getExpectedSenderNum();
      assert.equal(iniSenderAfterRun1, 4, 'Logon=1, orders=2,3 -> next 4');
      await ini.stop(); // sends Logout (seq 4) -> next 5
      await acc.stop();
    }
    const iniRow = iniStore.inner.rows.get(INI_ID.toString())!;
    assert.equal(iniRow.state.nextSenderMsgSeqNum, 5, 'adapter holds the post-Logout seqnum');
    assert.deepEqual([...iniRow.messages.keys()].sort(), [1, 2, 3, 4], 'logon, 2 orders, logout persisted');
    const accRow = accStore.rows.get(ACC_ID.toString())!;
    assert.equal(accRow.state.nextTargetMsgSeqNum, 5);

    // Run 2: same adapters. Open a gap on the acceptor so its first inbound
    // (Logon seq 5) is "too high" and it asks for a resend from 3.
    accRow.state.nextTargetMsgSeqNum = 3;
    {
      const { acc, ini, received } = makePair(port, accStore, iniStore, false);
      try {
        const iniSession = ini.getSession(INI_ID)!;
        assert.equal(iniSession.getExpectedSenderNum(), 5, 'constructor loaded the seqnum from the adapter (no reset)');
        const accSession = acc.getSession(ACC_ID)!;
        assert.equal(accSession.getExpectedTargetNum(), 3);
        await logonBoth(acc, ini);
        // The resend of order 3 (PossDup) arrives through fromApp; 4 (Logout)
        // and 5 (Logon) are admin -> SequenceReset-GapFill.
        assert.ok(await waitUntil(() => received.length >= 1, T), 'resent order arrived');
        assert.equal(received[0].seq, '3');
        assert.equal(received[0].possDup, 'Y');
        assert.equal(received[0].clOrdID, 'r1b');
        const gets = iniStore.inner.calls.filter((c) => c.startsWith('getMessages('));
        assert.ok(gets.length >= 1, `resend served from the adapter: ${gets.join(',')}`);
        assert.ok(gets[0].startsWith('getMessages(3,'), gets[0]);
        assert.ok(await waitUntil(() => accSession.getExpectedTargetNum() === 6, T), `acceptor caught up: ${accSession.getExpectedTargetNum()}`);
        assert.equal(await sendToTarget(newOrder('r2a'), INI_ID), true);
        assert.ok(await waitUntil(() => received.length === 2, T));
        assert.equal(received[1].seq, '6', 'numbering continued across the restart');
      } finally {
        await ini.stop().catch(() => {});
        await acc.stop().catch(() => {});
      }
    }
  });

  test("QuickFIX's own MessageStoreTestCase sequences pass through the shim (sync and async adapters)", { timeout: 30_000 }, async () => {
    const run = (native as unknown as { __spikeStoreTestCase: (a: object, id: unknown) => Promise<string[]> })
      .__spikeStoreTestCase;
    const sid = new SessionID('FIX.4.2', 'TW', 'ISLD');
    const sync = await run(new MapMessageStore(), sid.nativeHandle);
    assert.deepEqual(sync, ['SET_GET', 'SET_GET_WITH_QUOTE', 'OTHER', 'RELOAD', 'REFRESH']);
    const async = await run(new SleepyAdapter(undefined, { delayMs: 1 }), sid.nativeHandle);
    assert.deepEqual(async, ['SET_GET', 'SET_GET_WITH_QUOTE', 'OTHER', 'RELOAD', 'REFRESH']);
  });

  test('a store promise that never settles: stop(true) returns, the parked send fails', { timeout: 30_000 }, async () => {
    const port = await freePort();
    let hang = false;
    const iniStore = new SleepyAdapter(undefined, { delayMs: 1, hangSetMessage: () => hang });
    const { acc, ini } = makePair(port, 'memory', iniStore);
    try {
      await logonBoth(acc, ini);
      hang = true;
      const parked = sendToTarget(newOrder('park'), INI_ID).then(
        (ok) => `resolved:${ok}`,
        (e: Error & { fixErrorName?: string }) => `rejected:${e.fixErrorName}`,
      );
      await sleep(100);
      assert.equal(iniStore.inflight, 1, 'the store call is parked');
      const t0 = Date.now();
      await ini.stop(true);
      const ms = Date.now() - t0;
      assert.ok(ms < 8000, `stop(true) returned in ${ms} ms`);
      const outcome = await Promise.race([parked, sleep(3000).then(() => 'still-pending')]);
      assert.notEqual(outcome, 'still-pending', 'the parked send settled');
      assert.ok(outcome === 'resolved:false' || outcome.startsWith('rejected:'), outcome);
    } finally {
      await ini.stop(true).catch(() => {});
      await acc.stop(true).catch(() => {});
    }
  });

  test('a store promise that never settles: graceful stop() (observed, expected to stall)', { timeout: 30_000 }, async () => {
    const port = await freePort();
    let hang = false;
    const iniStore = new SleepyAdapter(undefined, { delayMs: 1, hangSetMessage: () => hang });
    const { acc, ini } = makePair(port, 'memory', iniStore);
    await logonBoth(acc, ini);
    hang = true;
    void sendToTarget(newOrder('park'), INI_ID).catch(() => {});
    await sleep(100);
    const stopping = ini.stop();
    const outcome = await Promise.race([stopping.then(() => 'settled'), sleep(4000).then(() => 'stalled')]);
    console.log(`graceful stop() with a parked store call: ${outcome}`);
    // Leave it to the environment cleanup hook (Teardown -> Deactivate) to
    // release the parked call; a second stop(true) returns the same promise.
    await acc.stop(true).catch(() => {});
    assert.equal(outcome, 'stalled', 'documented: graceful stop waits on the adapter (SessionState::m_mutex via Initiator::stop -> logout)');
  });
});
