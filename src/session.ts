/**
 * Ergonomic wrapper around a live native `FIX::Session`.
 */
import { native, type NativeSession } from './native.js';
import { SessionID, toNativeSessionID } from './session-id.js';

/**
 * A handle on one live FIX session (wraps `FIX::Session`).
 *
 * Obtain one with {@link lookupSession} (any session in the process) or
 * {@link Engine.getSession} (a session of a particular engine); sessions
 * cannot be constructed directly.
 *
 * **Lifetime.** The underlying `FIX::Session` is owned by its engine. This
 * handle stores only the {@link SessionID} and the identity of the engine it
 * was obtained from, and re-resolves the session on every call, so it never
 * dangles: once that engine has been stopped (which destroys its sessions)
 * every method throws a {@link QuickFixError} whose `fixErrorName` is
 * `'SessionNotFound'` -- also after a new engine has been created with the
 * same id. A handle never crosses over to another engine's session; obtain a
 * new one from the new engine.
 *
 * **Everything is synchronous.** State queries, sequence-number access, the
 * runtime option getters/setters, {@link Session.logon}, {@link Session.logout}
 * and {@link Session.refresh} never take the mutex QuickFIX holds while running
 * your application handlers, so they cannot deadlock the main thread, and calls
 * made in program order take effect in program order. ({@link Session.logon} /
 * {@link Session.logout} flip a plain flag the engine's network thread reads
 * without a lock, exactly as QuickFIX's own `Initiator::stop()` does; the
 * engine picks the change up on its next pass.) QuickFIX's
 * `Session::disconnect()` / `reset()` are deliberately not exposed: they are
 * only safe on the engine's own network thread (see ARCHITECTURE.md §5). Use
 * {@link Session.logout} to bring a session down, and the sequence-number
 * setters to reset its numbering -- on a quiet session; see
 * {@link Session.setNextSenderMsgSeqNum}.
 *
 * @example
 * ```ts
 * const session = initiator.getSession(sessionID)!;
 * if (session.isLoggedOn()) {
 *   console.log('next outbound seq', session.getExpectedSenderNum());
 *   session.logout('maintenance');
 * }
 * ```
 */
export class Session {
  /** @internal Underlying native handle. */
  readonly #native: NativeSession;

  /** @internal Use {@link lookupSession} / {@link Engine.getSession}. */
  private constructor(handle: NativeSession) {
    this.#native = handle;
  }

  /** @internal Wrap an existing native session handle. */
  static fromNative(handle: NativeSession): Session {
    return new Session(handle);
  }

  /** @internal The native handle backing this session. */
  get nativeHandle(): NativeSession {
    return this.#native;
  }

  /** The id this handle refers to. Always available, even after the session is gone. */
  get sessionID(): SessionID {
    return SessionID.fromNative(this.#native.getSessionID());
  }

  // --- state -----------------------------------------------------------------

  /** `true` once a Logon has been both sent and received. */
  isLoggedOn(): boolean {
    return this.#native.isLoggedOn();
  }

  /**
   * Whether the session is enabled. `false` after {@link Session.logout} until
   * {@link Session.logon}; a disabled initiator session is not reconnected.
   */
  isEnabled(): boolean {
    return this.#native.isEnabled();
  }

  /** Whether this side has sent a Logon on the current connection. */
  sentLogon(): boolean {
    return this.#native.sentLogon();
  }

  /** Whether this side has sent a Logout on the current connection. */
  sentLogout(): boolean {
    return this.#native.sentLogout();
  }

  /** Whether a Logon has been received on the current connection. */
  receivedLogon(): boolean {
    return this.#native.receivedLogon();
  }

  /** `true` for a session owned by an {@link Initiator}. */
  isInitiator(): boolean {
    return this.#native.isInitiator();
  }

  /** `true` for a session owned by an {@link Acceptor}. */
  isAcceptor(): boolean {
    return this.#native.isAcceptor();
  }

  /**
   * Whether `now` (default: the current time) falls inside the session's
   * configured `StartTime`/`EndTime` window. Throws `RangeError` for an
   * invalid `Date`.
   */
  isSessionTime(now?: Date): boolean {
    return this.#native.isSessionTime(now?.getTime());
  }

  /**
   * Whether `now` (default: the current time) falls inside the session's
   * configured `LogonTime`/`LogoutTime` window. Throws `RangeError` for an
   * invalid `Date`.
   */
  isLogonTime(now?: Date): boolean {
    return this.#native.isLogonTime(now?.getTime());
  }

  // --- sequence numbers --------------------------------------------------------

  /** The MsgSeqNum (tag 34) the next outbound message will carry. */
  getExpectedSenderNum(): number {
    return this.#native.getExpectedSenderNum();
  }

  /** The MsgSeqNum (tag 34) expected on the next inbound message. */
  getExpectedTargetNum(): number {
    return this.#native.getExpectedTargetNum();
  }

  /**
   * Set the MsgSeqNum the next outbound message will carry (writes to the
   * message store; a file store may throw `IOException`).
   *
   * **Call it on a quiet session.** The setter is not serialised against a
   * message the engine is sending or receiving on this session at the same
   * time: QuickFIX reads the next number into the outbound header, runs your
   * `toApp`/`toAdmin` handler, then increments from the store, all under a
   * lock this call does not (and must not) take. A value set inside that
   * window -- from a handler, or while a {@link sendToTarget} promise or a
   * heartbeat is in flight on this session -- is overwritten by the increment,
   * and the session ends up one off from its counterparty (a Resend Request or
   * a "MsgSeqNum too low" Logout). Set it before {@link Engine.start}, from a
   * `'logout'` event, or when you know nothing is in flight; never from a
   * handler.
   *
   * @throws `RangeError` if `seqNum` is not a positive safe integer (MsgSeqNum is
   * 1-based).
   */
  setNextSenderMsgSeqNum(seqNum: number): void {
    this.#native.setNextSenderMsgSeqNum(seqNum);
  }

  /**
   * Set the MsgSeqNum expected on the next inbound message (writes to the
   * message store; a file store may throw `IOException`).
   *
   * **Call it on a quiet session.** Like {@link Session.setNextSenderMsgSeqNum},
   * it is not serialised against a message the engine is processing on this
   * session: QuickFIX checks the inbound number, runs your `fromApp`/`fromAdmin`
   * handler, then increments the expected number from the store under a lock
   * this call does not take, so a value set meanwhile is overwritten. Set it
   * before {@link Engine.start}, from a `'logout'` event, or when you know
   * nothing is in flight; never from a handler.
   *
   * @throws `RangeError` if `seqNum` is not a positive safe integer (MsgSeqNum is
   * 1-based).
   */
  setNextTargetMsgSeqNum(seqNum: number): void {
    this.#native.setNextTargetMsgSeqNum(seqNum);
  }

  // --- runtime options -----------------------------------------------------------
  // Each pair mirrors a QuickFIX session setting; the setter changes the LIVE
  // session only (the SessionSettings it was created from are not updated).

  /** `ResetOnLogon` */
  getResetOnLogon(): boolean {
    return this.#native.getResetOnLogon();
  }
  setResetOnLogon(value: boolean): void {
    this.#native.setResetOnLogon(value);
  }

  /** `ResetOnLogout` */
  getResetOnLogout(): boolean {
    return this.#native.getResetOnLogout();
  }
  setResetOnLogout(value: boolean): void {
    this.#native.setResetOnLogout(value);
  }

  /** `ResetOnDisconnect` */
  getResetOnDisconnect(): boolean {
    return this.#native.getResetOnDisconnect();
  }
  setResetOnDisconnect(value: boolean): void {
    this.#native.setResetOnDisconnect(value);
  }

  /** `RefreshOnLogon` */
  getRefreshOnLogon(): boolean {
    return this.#native.getRefreshOnLogon();
  }
  setRefreshOnLogon(value: boolean): void {
    this.#native.setRefreshOnLogon(value);
  }

  /** `CheckCompID` */
  getCheckCompId(): boolean {
    return this.#native.getCheckCompId();
  }
  setCheckCompId(value: boolean): void {
    this.#native.setCheckCompId(value);
  }

  /** `CheckLatency` */
  getCheckLatency(): boolean {
    return this.#native.getCheckLatency();
  }
  setCheckLatency(value: boolean): void {
    this.#native.setCheckLatency(value);
  }

  /** `PersistMessages` */
  getPersistMessages(): boolean {
    return this.#native.getPersistMessages();
  }
  setPersistMessages(value: boolean): void {
    this.#native.setPersistMessages(value);
  }

  /** `SendRedundantResendRequests` */
  getSendRedundantResendRequests(): boolean {
    return this.#native.getSendRedundantResendRequests();
  }
  setSendRedundantResendRequests(value: boolean): void {
    this.#native.setSendRedundantResendRequests(value);
  }

  /** `ValidateLengthAndChecksum` */
  getValidateLengthAndChecksum(): boolean {
    return this.#native.getValidateLengthAndChecksum();
  }
  setValidateLengthAndChecksum(value: boolean): void {
    this.#native.setValidateLengthAndChecksum(value);
  }

  /** `SendNextExpectedMsgSeqNum` */
  getSendNextExpectedMsgSeqNum(): boolean {
    return this.#native.getSendNextExpectedMsgSeqNum();
  }
  setSendNextExpectedMsgSeqNum(value: boolean): void {
    this.#native.setSendNextExpectedMsgSeqNum(value);
  }

  /** `NonStopSession` */
  getIsNonStopSession(): boolean {
    return this.#native.getIsNonStopSession();
  }
  setIsNonStopSession(value: boolean): void {
    this.#native.setIsNonStopSession(value);
  }

  /** `LogonTimeout`, in seconds. */
  getLogonTimeout(): number {
    return this.#native.getLogonTimeout();
  }
  /** @throws {RangeError} if `seconds` is not an integer in the int32 range. */
  setLogonTimeout(seconds: number): void {
    this.#native.setLogonTimeout(seconds);
  }

  /** `LogoutTimeout`, in seconds. */
  getLogoutTimeout(): number {
    return this.#native.getLogoutTimeout();
  }
  /** @throws {RangeError} if `seconds` is not an integer in the int32 range. */
  setLogoutTimeout(seconds: number): void {
    this.#native.setLogoutTimeout(seconds);
  }

  /** `MaxLatency`, in seconds. */
  getMaxLatency(): number {
    return this.#native.getMaxLatency();
  }
  /** @throws {RangeError} if `seconds` is not an integer in the int32 range. */
  setMaxLatency(seconds: number): void {
    this.#native.setMaxLatency(seconds);
  }

  /** `TimestampPrecision` (number of sub-second digits, `0..9`). */
  getTimestampPrecision(): number {
    return this.#native.getTimestampPrecision();
  }
  /** @throws `RangeError` unless `precision` is an integer in `0..9`. */
  setTimestampPrecision(precision: number): void {
    this.#native.setTimestampPrecision(precision);
  }

  // --- control -----------------------------------------------------------------------

  /**
   * Enable the session. An initiator session reconnects and logs on at its
   * next `ReconnectInterval`; an acceptor session accepts the next inbound
   * Logon. Takes effect immediately ({@link Session.isEnabled} is `true` on
   * return); observe the handshake through the engine's `'logon'` event.
   */
  logon(): void {
    this.#native.logon();
  }

  /**
   * Disable the session and initiate a graceful Logout (sent with `reason` as
   * tag 58 on the next engine tick). The session stays disabled — it will not
   * reconnect — until {@link Session.logon}. Takes effect immediately
   * ({@link Session.isEnabled} is `false` on return); observe completion
   * through the engine's `'logout'` event.
   */
  logout(reason?: string): void {
    this.#native.logout(reason);
  }

  /**
   * Re-read the session state (sequence numbers etc.) from the message store.
   *
   * @throws {QuickFixError} `IOException` if the store cannot be read.
   */
  refresh(): void {
    this.#native.refresh();
  }

  // --- SPIKE (design A): off-thread variants ------------------------------------
  // Each runs FIX::Session's member on a libuv worker under the engine's
  // SessionOpGate and returns a Promise. Not serialised per session here (the
  // spike measures the raw behaviour); the plan/issue call for a per-session
  // chain keyed by sessionID.toString().

  logonAsync(): Promise<void> {
    return this.#native.logonAsync();
  }
  logoutAsync(reason?: string): Promise<void> {
    return this.#native.logoutAsync(reason);
  }
  refreshAsync(): Promise<void> {
    return this.#native.refreshAsync();
  }
  setNextSenderMsgSeqNumAsync(seqNum: number): Promise<void> {
    return this.#native.setNextSenderMsgSeqNumAsync(seqNum);
  }
  setNextTargetMsgSeqNumAsync(seqNum: number): Promise<void> {
    return this.#native.setNextTargetMsgSeqNumAsync(seqNum);
  }
}

/**
 * Look up a live session by id, across every engine in this process.
 *
 * @returns The {@link Session}, or `undefined` if no session with that id
 *   exists (never created, or its engine has been stopped).
 *
 * @example
 * ```ts
 * const session = lookupSession(new SessionID('FIX.4.4', 'CLIENT', 'BROKER'));
 * console.log(session?.isLoggedOn());
 * ```
 */
export function lookupSession(sessionID: SessionID): Session | undefined {
  const handle = native.lookupSession(toNativeSessionID(sessionID, 'sessionID'));
  return handle ? Session.fromNative(handle) : undefined;
}

/** Whether a session with this id exists in this process. */
export function doesSessionExist(sessionID: SessionID): boolean {
  return native.doesSessionExist(toNativeSessionID(sessionID, 'sessionID'));
}

/** The ids of every session in this process, across all engines. */
export function getSessions(): SessionID[] {
  return native.getSessions().map((h) => SessionID.fromNative(h));
}

/** The number of sessions in this process, across all engines. */
export function numSessions(): number {
  return native.numSessions();
}
