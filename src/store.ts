/**
 * SPIKE: the JS message-store adapter contract (db-store-plan.md §2).
 *
 * One adapter object serves every session of an engine; each method receives
 * the {@link SessionID}. Methods may return a value or a Promise. Calls made
 * on QuickFIX's network thread block that thread (not the event loop) until
 * the Promise settles; a rejection surfaces to the engine as `IOException`.
 */
import type { SessionID } from './session-id.js';

export type Awaitable<T> = T | Promise<T>;

export interface MessageStoreState {
  creationTime: Date;
  nextSenderMsgSeqNum: number;
  nextTargetMsgSeqNum: number;
}

export interface MessageStoreAdapter {
  /** Called synchronously on the JS thread by the engine constructor: must not return a Promise there. */
  load(sessionID: SessionID): Awaitable<MessageStoreState | null>;
  create(sessionID: SessionID, state: MessageStoreState): Awaitable<void>;
  setSeqNums(sessionID: SessionID, nextSender: number, nextTarget: number): Awaitable<void>;
  setMessage(sessionID: SessionID, seqNum: number, message: string): Awaitable<void>;
  /** Inclusive range, ascending, missing seqnums omitted (never padded). */
  getMessages(sessionID: SessionID, begin: number, end: number): Awaitable<string[]>;
  reset(sessionID: SessionID, state: MessageStoreState): Awaitable<void>;
  close?(sessionID: SessionID): Awaitable<void>;
}
