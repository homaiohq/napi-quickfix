// SPIKE helpers: in-memory MessageStoreAdapter implementations.
import { setTimeout as sleep } from 'node:timers/promises';

import type { MessageStoreAdapter, MessageStoreState, SessionID } from '../dist/esm/index.js';

interface Row {
  state: MessageStoreState;
  messages: Map<number, string>;
}

/** Synchronous reference adapter: a Map per session. */
export class MapMessageStore implements MessageStoreAdapter {
  readonly rows = new Map<string, Row>();
  readonly calls: string[] = [];

  private row(id: SessionID): Row {
    const r = this.rows.get(id.toString());
    if (!r) throw new Error(`no row for ${id.toString()}`);
    return r;
  }
  load(id: SessionID): MessageStoreState | null {
    this.calls.push('load');
    const r = this.rows.get(id.toString());
    return r ? { ...r.state } : null;
  }
  create(id: SessionID, state: MessageStoreState): void {
    this.calls.push('create');
    this.rows.set(id.toString(), { state: { ...state }, messages: new Map() });
  }
  setSeqNums(id: SessionID, s: number, t: number): void {
    this.calls.push(`setSeqNums(${s},${t})`);
    const r = this.row(id);
    r.state.nextSenderMsgSeqNum = s;
    r.state.nextTargetMsgSeqNum = t;
  }
  setMessage(id: SessionID, seq: number, msg: string): void {
    this.calls.push(`setMessage(${seq})`);
    this.row(id).messages.set(seq, msg);
  }
  getMessages(id: SessionID, b: number, e: number): string[] {
    this.calls.push(`getMessages(${b},${e})`);
    const out: string[] = [];
    const m = this.row(id).messages;
    for (const k of [...m.keys()].sort((x, y) => x - y)) {
      if (k >= b && k <= e) out.push(m.get(k)!);
    }
    return out;
  }
  reset(id: SessionID, state: MessageStoreState): void {
    this.calls.push('reset');
    const r = this.rows.get(id.toString());
    if (r) {
      r.messages.clear();
      r.state = { ...state };
    } else {
      this.rows.set(id.toString(), { state: { ...state }, messages: new Map() });
    }
  }
  close(_id: SessionID): void {
    this.calls.push('close');
  }
}

export interface SleepyOptions {
  /** Delay before each write/read resolves (ms). `load` stays synchronous. */
  delayMs?: number;
  /** Reject `setMessage` when this returns true. */
  rejectSetMessage?: (seq: number) => boolean;
  /** Never settle `setMessage` when this returns true (hang simulation). */
  hangSetMessage?: (seq: number) => boolean;
}

/**
 * Async wrapper: every method except `load` returns a Promise that settles
 * after `delayMs` (via a timer, so the continuation is a macrotask). `load`
 * stays sync because the engine constructor needs it so.
 */
export class SleepyAdapter implements MessageStoreAdapter {
  readonly inner: MapMessageStore;
  readonly opts: SleepyOptions;
  inflight = 0;
  maxInflight = 0;
  constructor(inner = new MapMessageStore(), opts: SleepyOptions = {}) {
    this.inner = inner;
    this.opts = opts;
  }
  private async wrap<T>(fn: () => T): Promise<T> {
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      if (this.opts.delayMs) await sleep(this.opts.delayMs);
      return fn();
    } finally {
      this.inflight--;
    }
  }
  load(id: SessionID) {
    return this.inner.load(id);
  }
  create(id: SessionID, s: MessageStoreState) {
    return this.wrap(() => this.inner.create(id, s));
  }
  setSeqNums(id: SessionID, s: number, t: number) {
    return this.wrap(() => this.inner.setSeqNums(id, s, t));
  }
  setMessage(id: SessionID, seq: number, msg: string): Promise<void> {
    if (this.opts.hangSetMessage?.(seq)) {
      this.inflight++;
      this.maxInflight = Math.max(this.maxInflight, this.inflight);
      return new Promise<void>(() => {});
    }
    if (this.opts.rejectSetMessage?.(seq)) {
      return this.wrap(() => {
        throw new Error(`injected failure for seq ${seq}`);
      });
    }
    return this.wrap(() => this.inner.setMessage(id, seq, msg));
  }
  getMessages(id: SessionID, b: number, e: number) {
    return this.wrap(() => this.inner.getMessages(id, b, e));
  }
  reset(id: SessionID, s: MessageStoreState) {
    return this.wrap(() => this.inner.reset(id, s));
  }
  close(id: SessionID) {
    return this.wrap(() => this.inner.close(id));
  }
}
