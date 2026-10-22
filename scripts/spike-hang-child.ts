// SPIKE hang reproducer (child). Usage:
//   node --import tsx scripts/spike-hang-child.ts <sync|async|flag> [seconds] [delayMs]
//
// Loopback acceptor+initiator. The INITIATOR persists through a SleepyAdapter
// (each store write resolves after delayMs on a timer). While orders flow
// (fire-and-forget sendToTarget bursts), a JS-thread loop calls
//   sync : session.logout('x'); session.logon(); session.setNext*(n)   (design B as-is)
//   flag : same, but skipped while the adapter reports a call in flight  (design B + in-flight flag)
//   async: await session.logoutAsync(); ...                              (design A)
// Prints "alive <iteration> <sends> <ops>" every 200 ms; the parent treats a
// missing heartbeat as a hang.
import { setTimeout as sleep } from 'node:timers/promises';

import {
  Acceptor,
  Initiator,
  SessionSettings,
  SessionID,
  createMessage,
  sendToTarget,
  MsgType,
  FIELD,
} from '../dist/esm/index.js';
import { SleepyAdapter } from '../test/spike-adapters.js';
import { acceptorCfg, initiatorCfg, freePort, waitForEvent } from '../test/helpers.js';

const mode = process.argv[2] ?? 'sync';
const seconds = Number(process.argv[3] ?? '6');
const delayMs = Number(process.argv[4] ?? '2');

const INI_ID = new SessionID('FIX.4.4', 'CLIENT', 'SERVER');

function newOrder() {
  return createMessage()
    .setField(FIELD.MsgType, MsgType.NewOrderSingle)
    .setField(FIELD.Symbol, 'SPK')
    .setField(FIELD.Side, '1')
    .setField(FIELD.OrderQty, 1);
}

async function main() {
  const port = await freePort();
  const adapter = new SleepyAdapter(undefined, { delayMs });
  const acc = new Acceptor({ settings: SessionSettings.fromString(acceptorCfg(port)), store: 'memory', log: 'none' });
  const ini = new Initiator({ settings: SessionSettings.fromString(initiatorCfg(port)), store: adapter, log: 'none' });
  const logons = Promise.all([
    waitForEvent(acc, 'logon', 'acc', 8000),
    waitForEvent(ini, 'logon', 'ini', 8000),
  ]);
  await acc.start();
  await ini.start();
  await logons;
  console.log(`ready mode=${mode} delay=${delayMs}ms`);

  const session = ini.getSession(INI_ID)!;
  let sends = 0;
  let ops = 0;
  let maxOpMs = 0;
  let stop = false;
  // Sender: keep the persisting path busy (sendRaw -> persist -> set -> JS
  // promise) with a BOUNDED number of sends in flight, so the libuv pool
  // queue cannot grow without limit (an unbounded fire-and-forget loop built a
  // 20k backlog in an earlier run and looked like a hang).
  const sender = (async () => {
    while (!stop) {
      const burst: Promise<unknown>[] = [];
      for (let i = 0; i < 2; i++) {
        burst.push(sendToTarget(newOrder(), INI_ID).then(() => sends++, () => {}));
      }
      await Promise.all(burst);
    }
  })();
  // Hammer: JS-thread calls that take SessionState::m_mutex.
  const hammer = (async () => {
    let n = 1000;
    while (!stop) {
      const t0 = Date.now();
      if (mode === 'async') {
        await session.logoutAsync('x');
        await session.logonAsync();
        await session.setNextTargetMsgSeqNumAsync(n++);
      } else {
        if (mode === 'flag' && adapter.inflight > 0) {
          await sleep(0);
          continue;
        }
        session.logout('x');
        session.logon();
        session.setNextTargetMsgSeqNum(n++);
      }
      ops++;
      maxOpMs = Math.max(maxOpMs, Date.now() - t0);
      await sleep(0);
    }
  })();
  const started = Date.now();
  let it = 0;
  const beat = setInterval(() => {
    console.log(`alive ${++it} sends=${sends} ops=${ops} maxOpMs=${maxOpMs} inflight=${adapter.inflight} maxInflight=${adapter.maxInflight}`);
  }, 200);
  await sleep(seconds * 1000);
  stop = true;
  await Promise.all([sender, hammer]);
  clearInterval(beat);
  console.log(`done sends=${sends} ops=${ops} maxOpMs=${maxOpMs} elapsedMs=${Date.now() - started}`);
  await ini.stop(true);
  await acc.stop(true);
  console.log('stopped');
}

main().catch((e) => {
  console.error('child error', e);
  process.exit(2);
});
