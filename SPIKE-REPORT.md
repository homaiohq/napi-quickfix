# JS message store: spike report (issue #29 vs `db-store-plan.md`)

Date: 2026-10-22. Branch: `spike/js-store-hang` (throwaway, commit `70e132e`). QuickFIX v1.16.0 sources
read from `build/_deps/quickfix-src/src/C++`. Everything below that is marked **observed** was run on this
machine; everything marked **derived** was read from the sources and not executed.

## 1. What the spike built

- `cpp/js_message_store.{h,cpp}`: `JsMessageStoreFactory` (one adapter object per engine, keyed by `SessionID`,
  the plan's §2 shape) + `JsMessageStore` (upstream `PostgreSQLStore` layout: `MemoryStore` cache for the two
  seqnums and creation time, write-through for everything else; cache updated **after** the adapter acknowledged,
  unlike upstream's `incr*` which bump the cache first). Dispatch rule: on the JS thread (engine constructor /
  destructor) the adapter is called directly; on any other thread through a dedicated TSFN with `BlockingCall` +
  a promise-aware channel: the trampoline attaches `then/catch` native closures holding the `shared_ptr<Channel>`;
  a sync return or throw fulfils immediately; `Deactivate()/Abort()` fulfil every pending channel with
  `aborted` → `IOException`.
- Both wraps accept `store: <object>`, deactivate the store bridge in `Teardown()` and, **additionally**, before
  the worker of a **forced** `stop(true)` (see §2.4 for why).
- `SessionWrap`: the five SessionState-touching members also exist as `*Async` variants on a libuv worker under the
  `SessionOpGate` (design A), next to the existing sync ones (design B as-is), so both designs run in one build.
- `scripts/spike-hang.mjs` + `spike-hang-child.ts`: loopback acceptor (memory store) + initiator (sleeping
  adapter, 2 ms per write), a **bounded** `sendToTarget` loop, and a JS-thread loop calling
  `logout('x'); logon(); setNextTargetMsgSeqNum(n)` either sync (B), sync-guarded-by-in-flight-flag (B+flag), or
  awaited `*Async` (A). The child runs under gdb (ptrace_scope=1 forbids attaching to a sibling); a missing
  heartbeat for 4 s triggers `thread apply all bt`.
- `test/spike-store.test.ts` (7 tests) and `cpp/spike_store_testcase.cpp` (QuickFIX `MessageStoreTestCase.h`
  sequences against a `JsMessageStore`, run on a worker so promise-returning adapters are served exactly as the
  network thread would be).

## 2. Spike results (observed)

### 2.1 The hang reproduces under B, immediately, with or without an in-flight flag

| mode | what the JS thread does | result |
| --- | --- | --- |
| `sync` (B as-is) | `session.logout(); logon(); setNextTargetMsgSeqNum()` | **HANG** before the first 200 ms heartbeat |
| `flag` (B + "skip while a store call is in flight") | same, skipped while `adapter.inflight > 0` | **HANG** before the first heartbeat |
| `async` (A) | `await logoutAsync(); await logonAsync(); await setNextTargetMsgSeqNumAsync()` | **PASS**: 6.0 s, 856 sends, 524 op triples, max op latency 26 ms, clean `stop(true)` |

Thread dump of the `sync` hang (condensed; full dumps in `hang-sync.txt`, `hang-flag.txt`):

```
Thread 1  "node" (JS main)            pthread_mutex_lock            <- BLOCKED on SessionState::m_mutex
  FIX::SessionState::logoutReason     SessionState.h:132
  FIX::Session::logout                Session.h:65
  napi_quickfix::SessionWrap::Logout  session_wrap.cpp:432

Thread 11 "libuv-worker" (sendToTarget)   pthread_cond_wait          <- HOLDER, waiting for the JS promise
  napi_quickfix::JsMessageStoreFactory::Call   js_message_store.cpp:228
  napi_quickfix::JsMessageStore::set           js_message_store.cpp:428
  FIX::SessionState::set              SessionState.h:157   (holds SessionState::m_mutex)
  FIX::Session::persist               Session.cpp:664
  FIX::Session::sendRaw               Session.cpp:591      (holds Session::m_mutex)
  FIX::Session::sendToTarget          Session.cpp:1331
  SendToTargetWorker::Execute         session_static.cpp:69

Thread 12 "libuv-worker" (sendToTarget)   pthread_mutex_lock on Session::m_mutex   Session.cpp:541
Thread 15 "libuv-worker" (initiator network thread)
  pthread_mutex_lock on SessionState::m_mutex
  FIX::SessionState::getCreationTime  SessionState.h:188
  FIX::Session::next(now)             Session.cpp:121      (checkSessionTime)
Thread 14 (acceptor network thread)   cond_wait in ApplicationBridge::CallSync(kToAdmin)  <- waits for the JS loop
```

Three things the dump shows that neither document says:

1. **The holder is not necessarily the network thread.** Here it is a `sendToTarget` libuv worker: `sendRaw` runs
   on whichever thread sends. In the `flag` run the holder was the same worker inside
   `SessionState::incrNextSenderMsgSeqNum` (Session.cpp:666) while the JS thread sat in `logoutReason`: the flag
   is set by the JS trampoline, i.e. *after* `Locker l(m_mutex)` in `SessionState::set` ran on the other thread,
   so the window the issue describes ("opens inside QuickFIX before our store code runs") is exactly where the
   JS call landed. The flag idea is dead.
2. **The getters are on the hazard list too.** Thread 15 is blocked in `SessionState::getCreationTime` under
   `SessionState::m_mutex`. `Session::getExpectedSenderNum()` → `m_state.getNextSenderMsgSeqNum()` →
   `Locker l(m_mutex)` (SessionState.h:165) is the same shape: a sync `getExpected*` on the JS thread deadlocks
   just like `logout()`. Both documents claim the getters can stay sync "reading the cache under the store's own
   lock"; through `FIX::Session` they cannot (see §3, P1/I3).
3. **The whole process freezes, not one session.** The initiator's network thread (Thread 15), the acceptor's
   network thread (Thread 14, parked in a `toAdmin` BlockingCall that needs the JS loop) and all four libuv pool
   threads are stuck.

### 2.2 Design A under load: no deadlock, but a starvation profile

With an **unbounded** fire-and-forget sender (first attempt) design A completed **one** op triple in 6 s: the
four-thread libuv pool was permanently occupied by `SendToTargetWorker`s (one holding `Session::m_mutex` while
parked in the store, three waiting for it), and the hammer's workers queued behind ~20 000 pending sends. The
JS thread was idle in `uv_run` (not a deadlock; the harness misreported it as a hang until the drain phase got
heartbeats). With a bounded sender (2 in flight) the op latency is bounded (max 26 ms at 2 ms/write).
Consequence for the spec: under A, `logout()`/`setNext*()` latency is a function of the `sendToTarget` backlog and
of `UV_THREADPOOL_SIZE`, and a store adapter that itself needs the pool (`fs.promises`, `dns`, `zlib`,
`crypto.*Async`) can wedge: 4 parked session operations + an adapter waiting for a pool slot = deadlock through the
pool. Not demonstrated; structurally present (§4).

### 2.3 Loopback tests (all 7 pass, `node --test --import tsx test/spike-store.test.ts`)

1. Sync `Map` adapter both sides: constructor → `create()`; `ResetOnLogon=Y` → `reset()` through the adapter; 2
   orders; adapter row == C++ cache; `close()` reached from `destroy()`.
2. Sleeping adapter both sides, 20 messages in order; acceptor store calls never overlap (one network thread).
3. `setMessage` rejection: `sendToTarget` resolves `false` (Session.cpp:603 `catch (IOException&)`), cache
   unchanged, session still logged on, the retry **reuses the seqnum** and is delivered.
4. **`ResetOnLogon=N` restart** with the same adapters: run 1 ends with the adapter at `nextSender=5` and messages
   1..4; run 2's constructor loads 5 (no reset); the acceptor's expected target is lowered to 3 → its first inbound
   (Logon seq 5) is too high → ResendRequest → the initiator calls `getMessages(3, …)` on the adapter and
   redelivers order 3 with `PossDupFlag=Y`; the acceptor catches up to 6 and the next order goes out as 6.
5. **QuickFIX's own `MessageStoreTestCase.h` sequences** (`SET_GET`, `SET_GET_WITH_QUOTE`, `OTHER`, `RELOAD`,
   `REFRESH`) pass against both a sync and a sleeping adapter. Not run: the `*_UINT64` variants (seqnums cross as
   JS numbers; `RELOAD`/`REFRESH` used 2^53−2 and 2^53−1 instead of `uint64` max).
6. Never-settling store promise + `stop(true)`: returns (because the spike deactivates the store bridge **before**
   launching the stop worker), and the parked send settles.
7. Never-settling store promise + graceful `stop()`: **stalls** (4 s race). `FIX::Initiator::stop()` calls
   `pSession->logout()` (Initiator.cpp:262) → `logoutReason` → `SessionState::m_mutex`, held by the parked store
   call. A later `stop(true)` returns the same promise, and the process cannot exit by draining its loop (§6, §9).

### 2.4 Rejected `reset()` escapes QuickFIX (derived, then **observed**: the process aborts)

`scripts/spike-reset-reject.ts` (initiator with `ResetOnDisconnect=Y`, sleeping adapter whose `reset()`
rejects after logon, `logoutAsync()`, then `stop(true)`) ends with:

```
  (Received logout response)
  (Disconnecting)
  (IO Error: message store call aborted (engine tearing down))
terminate called after throwing an instance of 'FIX::IOException'
  what():  IO Error: message store call aborted (engine tearing down)
timeout: the monitored command dumped core
```

Path: `nextLogout` → `disconnect()` → `m_state.reset()` throws → caught by `next(Message)` (1301) → `onEvent`
(the logged line) → `disconnect()` **again** → `m_state.reset()` throws **inside the catch handler** → escapes →
`std::terminate`. In this run the second throw was the spike's own `stop(true)` deactivating the store bridge
(`aborted`), which shows the hole is reachable without any adapter failure: **force-stop + `ResetOnDisconnect=Y`
is enough**. The variant with a 1.5 s pause before `stop(true)` (adapter rejection only, `reset-reject.txt`)
aborts the same way, exit code 134:

```
  (Disconnecting)
  (IO Error: message store: reset rejected)
terminate called after throwing an instance of 'FIX::IOException'
  what():  IO Error: message store: reset rejected
```

Derivation:

`Session::disconnect()` (Session.cpp:617-643) calls `m_state.reset()` when `ResetOnDisconnect=Y`. `disconnect()`
runs **inside** the `catch (IOException&)` handlers of `Session::next(now)` (173-176) and `Session::next(Message)`
(1301-1304), and `nextLogout` → `disconnect()` runs inside the `try` of `next(Message)` whose handler calls
`disconnect()` again. An `IOException` thrown from `reset()` there leaves `next()`; `SocketConnection::readMessages`
(SocketConnection.cpp:234-245) and `SocketConnection::read` (190-205) catch only `InvalidMessage` /
`SocketRecvFailed`; the exception reaches the thread procedure → `std::terminate`. `Session::setResponder()`
(Session.h) calls `refresh()` (`RefreshOnLogon=Y`) and `reset()` (outside session time) too: on the **acceptor**
it runs from `SocketConnection::read` → `acceptor.getSession(message, *this)` (SocketConnection.cpp:171), guarded
only by the same two catches → terminate; on the **initiator** it runs inside `SocketInitiator::doConnect`
(SocketInitiator.cpp:128-162), whose `catch (std::exception&) {}` swallows it silently, leaving the connected
socket unregistered (leaked) and the session never logging on until the next reconnect attempt.

## 3. Claims corrected against the sources

Verified correct and not repeated here: every Session.cpp line the plan cites (86, 206/217, 326, 404, 564, 639,
664, 681); "one network thread per `SocketInitiator`/`SocketAcceptor`" (Initiator.cpp:200/307,
SocketInitiator.cpp:87-101, SocketAcceptor.cpp:97-98); "`getMessages` must omit, never pad" (generateRetransmits
parses each string, Session.cpp:402+); the issue's "2 round trips outbound, 1 inbound" (observed: `setMessage` +
`setSeqNums` per outbound); "plain bools take no lock" (SessionState.h:52-71); "no try-lock" (Mutex.h; it *is*
re-entrant on the owning thread via its own counter, which is what lets `nextLogon`'s `Locker` nest `sendRaw`'s).

| # | doc | claim | what the sources / spike say |
| --- | --- | --- | --- |
| P1 | plan §1 | "The two getters stay sync: for adapter-backed engines they read the C++ cache under the store's own lock" | `Session::getExpectedSenderNum()` → `SessionState::getNextSenderMsgSeqNum()` takes `SessionState::m_mutex` **before** reaching the store (SessionState.h:165-172). Through `FIX::Session` the getters deadlock exactly like `logout()` (Thread 15 in §2.1). Only true if `SessionWrap` bypasses `FIX::Session` and reads the `JsMessageStore` cache via the factory's `SessionID → store` map (plan §3 has the map; §1 must say the getters use it, and that for `file`/`memory` stores they keep the `FIX::Session` path). |
| I3 | issue, option A | "`getExpected*` stay synchronous: for a JS store they read the C++ cache under the store's own mutex, which is never held across the JS wait" | Same error as P1; the issue has no bypass at all. |
| P2 / I1 | plan §1, issue | "the network thread holds that mutex while waiting on a JS promise" | The holder is whichever thread runs `sendRaw`: the network thread **or a `sendToTarget` libuv worker** (§2.1, Thread 11), and `Initiator::stop()` takes it on the stop worker (`logout()`, Initiator.cpp:262). Say "a QuickFIX-owned or libuv thread". |
| I4 | issue, option B | an in-flight flag + bounded wait "degrades to an IOException instead of a hang" | `flag` mode hangs immediately (§2.1). And a bounded wait freezes the **JS loop** for the bound: every engine in the process stalls (Thread 14). B is not a smaller change, it is a non-fix. |
| I2 | issue, API | "`set` returns `false` for 'already stored' (duplicate seq), as in QuickFIX" | `MemoryStore::set`, `FileStore::set` and `PostgreSQLStore::set` all return `true` (FileStore throws; Postgres falls back to `UPDATE`), and `Session::persist` (Session.cpp:664) discards the result. Dead API; the plan's `void` is right. |
| I6 | issue, "Why it works" | rejection → `IOException`, handled by `sendRaw` and `next(Message)`; "both leave the sequence numbers consistent with what was persisted" | Also handled by `next(now)` (173). **Not** handled: `reset()` from `disconnect()` (`ResetOnDisconnect=Y`) and `refresh()`/`reset()` from `setResponder()` → `std::terminate` (§2.4). "Consistent" holds only if a rejection implies "not committed"; an ambiguous network error or a late resolve breaks it (§5). |
| I7 / P4 | issue tests, plan §3 | "graceful `stop()`, forced stop, and GC without `stop()` all return" with a pending store call; "`Deactivate()`/`Abort()` releasing waits so `Teardown()`'s join cannot hang" | `Teardown()` is fine (test 7's process exited). But `stop()` is not `Teardown()`: graceful `stop()` **stalls** on `SessionState::m_mutex` via `Initiator::stop() → logout()`; `stop(true)` returns only because the spike deactivates the store bridge first. GC without `stop()` was not tested. |
| I8 | issue tests | "hammer `logout()`/`logon()` … must complete" | Under A it completes, but with an unbounded `sendToTarget` loop the ops starve (§2.2). The test needs a latency bound, not just completion. |
| I10 | issue | "`sendToTarget` already runs on a libuv worker and stays safe" | Deadlock-safe, yes. But each parked send pins a pool thread and `Session::m_mutex`; 3 of 4 pool threads were waiting on it in every dump. New hazard class: pool exhaustion if the adapter needs the pool (§4). |
| I5 | issue | "`create()` and `load()` are synchronous because `FIX::Session`'s constructor calls the factory and reads the creation time" | Correct (Session.cpp:79-87). The plan's TS-side preload satisfies the same constraint while allowing async drivers; the spike used the sync form. Either is valid; the plan's is the one to ship. |
| I11 | ARCHITECTURE.md §5 (quoted by the issue) | "`enabled` … formally a data race (TSan reports it)" | The TSan baseline (129 tests, including `logout()`/`logon()` on live sessions) produced **no** report in `FIX::` frames. Not reproduced (not disproved either: the surrounding `logoutReason` lock gives TSan a happens-before edge most of the time). |
| P5 | plan §1 | "`set()` and `incr*` complete before the message hits the wire" | Confirmed: `persist()` (Session.cpp:573/591) precedes `send()`. This is also why a `set` rejection is harmless (test 3) and an `incr` rejection leaves the message in the DB but unsent (§5). |

## 4. Lock-order graphs

Nodes: `S` = `Session::m_mutex` (per session), `SS` = `SessionState::m_mutex` (per session), `R` = `Session::s_mutex`
(registry, leaf), `E` = `Initiator/Acceptor::m_mutex`, `G` = `SessionOpGate` (`OpScope` in flight / `Freeze` waits),
`LOOP` = the JS event loop (a resource: every `BlockingCall` waits for it to be free), `POOL` = a libuv pool slot
(4), `C` = the store cache mutex (leaf). An edge `X → Y` means "holds X while acquiring/waiting for Y".

**Common to both designs (from the sources):**

```
sendRaw (network thread or sendToTarget worker):   [POOL] → G → S → LOOP (toApp/toAdmin BlockingCall)
                                                                S → SS → LOOP (store promise)      <- new with a JS store
                                                                S → SS → C
disconnect (network thread):                        S → SS (clearQueue/logoutReason/reset→store→LOOP)
nextResendRequest / nextLogon retransmits:          S → SS → LOOP (get)
Initiator::stop (stop worker):                      E → R ;  then SS (logout)  ;  then G.Freeze → waits every OpScope
Teardown (JS thread):                               Deactivate(bridge, store) FIRST, then stop(force) → SS
lookupSession anywhere:                             R (leaf)
```

**Design B (five members sync on the JS thread):**

```
JS thread:  LOOP(held by definition) → SS            logout/logon/setNext*/refresh/getExpected*
other:      S → SS → LOOP                            any store call
                                        ==> cycle  LOOP → SS → LOOP      (observed, §2.1)
```

The cycle needs no promise: a sync adapter has the same window, because the TSFN trampoline that would run the
adapter needs the loop the JS thread is blocking. The only B-shaped escape is to never take `SS` on the JS
thread, which is design A.

**Design A (five members on libuv workers under the gate; getters via the cache map):**

```
worker:     POOL → G → SS → LOOP (setNext*/refresh store call)   -- LOOP is free: no cycle
worker:     POOL → G → S → SS → LOOP                              -- sendToTarget, as today plus the store hop
JS thread:  LOOP → C                                              -- getters via JsMessageStore cache (leaf)
JS thread:  LOOP → SS   ONLY in the engine constructor/destructor (no other thread owns the session then)
stop worker: SS (logout) → may wait for a parked store call → needs LOOP free (it is) but needs the promise to SETTLE
            ==> graceful stop() stalls on a never-settling adapter (observed, test 7); needs a policy
adapter →   POOL (fs.promises, dns, zlib, crypto async)
            ==> potential cycle POOL → … → LOOP → adapter → POOL when 4 ops are parked (derived, not observed)
```

Order to document: `E → R`, `G → S → SS → {LOOP, C}`, `SS → LOOP`, never `LOOP → SS` outside construction /
destruction, never `C → anything`.

## 5. State table per store method

Columns: what QuickFIX does with the outcome; cache (`JsMessageStore::cache_`), DB (adapter), wire; whether the
spec needs a **fatal-for-session** policy (disconnect; `RefreshOnLogon=Y` reloads from the DB on the next logon).
"reject" = Promise rejected or sync throw before any DB effect (a sync throw can only be this case); "hang" =
never settles; "late" = a timeout/abort already released the waiter with `IOException`, the promise settles
later (its result is discarded by the done channel). Call sites are Session.cpp v1.16.0.

### `setMessage` ← `MessageStore::set` ← `persist` (664) ← `sendRaw` (573/591), before `send()`

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject | `sendRaw` returns `false` (603); `sendToTarget` → `false`; `onEvent` | N (unchanged) | no row N | nothing sent | **no** (observed, test 3): the next send reuses N and upserts |
| hang | `sendRaw` blocked holding `S`+`SS`: whole engine frozen (heartbeats too); peer times out | N | unknown | nothing | needs a **timeout**; on expiry treat as reject |
| late | as reject at expiry; row N appears later | N | row N | nothing | **no**: next send upserts N (adapter must be an upsert, as the plan says) |

### `setSeqNums` ← `incrNextSenderMsgSeqNum` ← `persist` (666), after `set`, before `send()`

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject | `sendRaw` → `false` | N | msg N stored, seq N | nothing | **no** if "rejected ⇒ not committed"; next send upserts N and re-sets seq. (Upstream Postgres bumps the cache first: cache N+1, DB N; the spike's DB-first order avoids that.) |
| hang | engine frozen | N | unknown | nothing | timeout |
| late | as reject at expiry | N | **N+1** | nothing | **yes**: cache N ≠ DB N+1; a crash now restarts at N+1 while the peer expects N, and a resend of N would redeliver a message the peer never got. Disconnect + `RefreshOnLogon=Y`, or re-`load()` into the cache before continuing. |

### `setSeqNums` ← `incrNextTargetMsgSeqNum` (265, 299, 308, 324, 335, 398, 809, 887, 906, 1157, 1249, 1300), after `fromApp`/`fromAdmin` ran

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject | `next(Message)` → `onEvent` + `disconnect()` (1301) | N | N | Logout not sent; TCP dropped; peer reconnects | effectively a disconnect already. The app has **already seen** message N: on reconnect we request from N → **duplicate delivery with `PossDupFlag=Y`**. Document (standard FIX dedupe), not a seqnum inconsistency. |
| hang | engine frozen | N | unknown | — | timeout |
| late | as reject | N | **N+1** | — | **yes** (same divergence as above); with `RefreshOnLogon=Y` the reload lands on N+1 = what the peer sent → consistent. |

### `setSeqNums` ← `setNextTargetMsgSeqNum` ← `nextSequenceReset` (357); `setNext*` ← JS `setNext*` (design A: worker)

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject | from `next(Message)`: disconnect; from the JS API: the Promise rejects `IOException` | old | old (or new if ambiguous) | — | **yes if ambiguous** (same divergence); cheap to make unconditional: reload. |
| hang | engine frozen / the JS Promise never settles | old | unknown | — | timeout |
| late | as reject | old | **new** | — | **yes** |

### `getMessages` ← `get` ← `generateRetransmits` (404) ← `nextResendRequest` (392, under `S`) / `nextLogon` (290, under `S`)

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject | `next(Message)` → disconnect | — | — | no retransmit; peer reconnects and re-requests | **no** (QuickFIX's own behaviour) |
| hang | engine frozen | — | — | — | timeout |
| late | result discarded | — | — | — | **no** |

### `reset` ← `MessageStore::reset` ← ctor (86, JS thread), `nextLogon` (206/217), `nextLogout` (326), `sendRaw` (564, Logon with `ResetSeqNumFlag`), `disconnect` (639, `ResetOnDisconnect=Y`), `generateLogon` (681, `ResetOnLogon=Y`), `Session::reset()` (outside session time), `setResponder` (outside session time)

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject (ctor) | `ConfigError` out of `new Initiator` (spike); plan: `create()` rejects after teardown | — | row untouched | — | engine never exists |
| reject (sendRaw 564) | `sendRaw` → `false`: the Logon is **not sent**; `sentLogon` already true → logon timeout → `disconnect` → retry | old | old | no Logon | **yes**: session cannot log on until the adapter recovers; log it loudly |
| reject (nextLogon/nextLogout/generateLogon/`Session::reset()`) | caught in `next*` → `disconnect()` | old | old | Logout maybe not sent | disconnect already |
| reject (**disconnect 639**, **setResponder**) | **escapes QuickFIX → `std::terminate`** (§2.4) | — | — | — | **fatal-for-process unless the binding prevents it**: `JsMessageStore::reset()` must not throw from these paths. Spec: `reset()` never throws; on rejection it poisons the store (every later call throws `IOException`) and reports through the session log / an engine `'error'` event. |
| hang | engine frozen (and `stop()` with it) | old | unknown | — | timeout |
| late | as reject at expiry | old | **1/1, messages deleted** | — | **yes**: cache old ≠ DB 1; next outbound goes out as old-N while the DB says 1; a restart would start at 1 → "MsgSeqNum too low" Logout from the peer. |

### `load` ← `refresh` ← `nextLogon` (183, `RefreshOnLogon=Y`), `generateLogon` (677), `setResponder`, JS `refresh()`

| outcome | QuickFIX | cache | DB | wire | fatal? |
| --- | --- | --- | --- | --- | --- |
| reject | `next*` → disconnect; from `setResponder` → **terminate** (§2.4); JS API → `IOException` | stale | — | — | as `reset` for the `setResponder` path: must not throw there |
| hang | engine frozen | stale | — | — | timeout |
| late | discarded | stale | — | — | **no** |

### `load` / `create` in the engine constructor (JS thread, sync answer required)

reject → `ConfigError`/`TypeError` out of the constructor (spike) or a rejected `create()` (plan). Nothing to make
fatal; `DestroyOrphanedSessions` is only needed if a *later* `[SESSION]` fails after an earlier one succeeded,
exactly as today.

### `close` ← `destroy` ← `~Session` (JS thread)

Outcome ignored (optional method). A rejection must be observed (`.catch`) so it is never an unhandled rejection.

**Summary of policy needs.** Fatal-for-session (disconnect + reload the cache from the DB before the next logon,
i.e. `RefreshOnLogon=Y` or an explicit `load()` on reconnect): every **late** outcome of a seqnum or reset write,
and every **ambiguous** rejection of one. Never fatal: `setMessage` and `getMessages` in any outcome. Must never
reach QuickFIX as a throw: `reset()`/`refresh()` from `disconnect()`/`setResponder()`. Hang: a per-call timeout is
the only remedy; without one `stop()` (graceful) and every session of the engine wait for the adapter.

## 6. ThreadSanitizer

Build: `-fsanitize=thread -fno-omit-frame-pointer`, RelWithDebInfo, QuickFIX instrumented (same CMake project),
Node 22.23.3 uninstrumented with `LD_PRELOAD=libtsan.so.2`, `TSAN_OPTIONS=exitcode=0 halt_on_error=0`.

**Baseline (`main` @ 6cdc587, 16 test files, 129 tests): all pass under TSan; 20 reports in 13 processes,
none in `napi_quickfix::` or `FIX::` *racing* frames.** By summary: 12 in `node`/V8 (`DefaultJobState`,
`TracingController`, turboshaft init: uninstrumented runtime, expected noise); 4 `std::condition_variable::
~condition_variable()` vs `notify_all()`. The latter four are the only ones whose allocation stack is ours:
`ApplicationBridge::SyncChannel` created in `CallSync` (application_bridge.cpp:247), destroyed on the QuickFIX
network thread while the main thread's `notify_all()` is reported as the previous access. Pre-existing, on the
Application bridge (not the store), and the destroy/notify frames are inside the uninstrumented `libstdc++.so`
so TSan cannot see the `shared_ptr` edge that should order them. The spike's store `Channel` copies that pattern.
Worth a separate look; not a blocker for the A/B decision.

**Spike (`spike/js-store-hang`, 17 test files incl. `spike-store.test.ts`): 132/133 pass; the one failure is
`spike-store.test.ts`, whose process never exited under TSan (JS main thread idle in `uv_run`, every libuv
worker in a futex wait) and had to be killed after 8 minutes.** Re-run alone under gdb + TSan: all 7 tests pass,
then the process does not exit; the thread dump (§9) shows it is the aftermath of test 7 (graceful `stop()` with a
never-settling store promise), not a new deadlock: the stop worker is blocked in `Initiator::stop → logout()` on
`SessionState::m_mutex`, held by a `sendToTarget` worker parked in `set`, and the initiator's network thread is
blocked on the same mutex in `getCreationTime`. Those AsyncWorkers and the TSFNs keep the event loop alive, so
the environment cleanup hook (`Teardown → Deactivate`) that would release them **never runs**: the process can
only end through `process.exit()` (which is what `node --test`'s child does after reporting, which is why the
same file "passed" without TSan). Correction to §2.3 #7: a parked store call + graceful `stop()` is a process
that cannot exit on its own, not one that recovers at exit.

Reports: 29 in 15 processes. 17 in V8/node frames (noise as in the baseline), 5 `~condition_variable` vs
`notify_all` on `ApplicationBridge::SyncChannel` (pre-existing), and **two in the spike's store path**:

```
WARNING: ThreadSanitizer: data race
  Write of size 8 by main thread (mutexes: V8 ThreadManager):
    #7 ~<lambda>                                   cpp/js_message_store.cpp:338   (the promise continuation
    #8 ~CallbackData                               napi-inl.h:168                  closure, destroyed by the
    #9 default_basic_finalizer<CallbackData<...>>                                   N-API function finalizer, GC)
  Previous atomic read of size 1 by thread T14 (mutexes: SessionState::m_mutex):
    #4 JsMessageStoreFactory::Call                 cpp/js_message_store.cpp:231   (the waiter's lock/wait on
                                                                                    the Channel)
SUMMARY: data race cpp/js_message_store.cpp:338 in ~<lambda>
SUMMARY: data race in std::_Sp_counted_base<...>::_M_release()           (1, same family)
```

Both stacks are refcount / mutex operations on the promise-aware `Channel`: the continuation closures (`then`
handlers created with `Napi::Function::New`) own a `shared_ptr<Channel>` that the GC releases at some later
finalization, while the waiting thread owns another. Either a libstdc++ `shared_ptr` / TSan modelling artefact
or a genuine order-of-destruction problem in that ownership scheme; not resolved by the spike. **"TSan clean on
the store path" was therefore NOT obtained.** The spec should give the continuation closures a lifetime that
does not depend on GC (e.g. a single `Napi::Reference`d pair of functions per factory that dispatch on a
channel id, or settle via a `napi_threadsafe_function`-free path), and keep the channel's last owner on the
waiting thread.

## 7. Acceptance evidence

| evidence | status |
| --- | --- |
| TSan clean on the store path | **not obtained**: two reports in `js_message_store.cpp` (promise-continuation channel ownership, §6) plus the spike test file deadlocking under TSan timing (§6, §9); the pre-existing `SyncChannel` report is on the Application bridge, not the store |
| the stress test hanging under B and passing under A | **obtained** (§2.1): `sync` HANG, `flag` HANG, `async` PASS (856 sends / 524 ops / 6 s / max op latency 26 ms) |
| QuickFIX's own store test cases passing through a shim | **obtained** (§2.3 #5) for `SET_GET`, `SET_GET_WITH_QUOTE`, `OTHER`, `RELOAD`, `REFRESH`, sync and async adapters; `*_UINT64` variants not run (JS numbers) |
| `ResetOnLogon=N` restart continuing seqnums from the adapter with the resend served from it | **obtained** (§2.3 #4) |

## 8. Verdict

**Make `db-store-plan.md` the spec, and keep issue #29 as the problem statement and decision record (decision:
A, now settled by the spike rather than by argument).** The plan's API is the one the spike implemented and that
passed every test: one adapter object keyed by `SessionID`, `setSeqNums`/`setMessage`/`getMessages`/`reset` with
`void`/`string[]` results, `Awaitable`, the per-session serial chain, the TS-side preload for construction, the
factory `SessionID → store` map. The issue's API has a dead `boolean` on `set`, a `refresh(): StoreState` the plan
replaces with `load()`, and no answer for async `load`.

**Amend the plan:**

1. §1: the getters stay sync **only by bypassing `FIX::Session`** through the factory's cache map (P1); say which
   thread holds `SessionState::m_mutex` (P2); replace "Teardown cannot hang" with a `stop()` policy: `stop(true)`
   fails every pending store call before `FIX::Initiator::stop()` runs (what the spike does); graceful `stop()`
   either does the same after its logout grace period or documents that it waits on the adapter (I7/P4).
2. §1/§2: add the per-call **timeout** (the issue's open question) and the **fatal-for-session** policy from §5:
   late or ambiguous seqnum/reset writes → disconnect + reload; `setMessage`/`getMessages` never fatal.
3. §3: `JsMessageStore::reset()`/`refresh()` **never throw** into QuickFIX from `disconnect()`/`setResponder()`
   (poison + report), because those paths terminate the process (§2.4). Cache updated after the adapter
   acknowledged (DB-first), not upstream's cache-first `incr*`.
4. §3: the five members as workers (A) **plus** a stated latency contract: per-session serialization keyed by
   `sessionID.toString()` (already in the plan) and a README note that `logout()`/`setNext*()` queue behind
   in-flight `sendToTarget`s on the libuv pool; recommend bounding in-flight sends and/or `UV_THREADPOOL_SIZE`;
   document the pool-exhaustion rule ("an adapter must not depend on the libuv threadpool", or size it) (§2.2, §4).
5. §4 tests: keep every test the plan lists; add the stress test with a **latency bound**, the `ResetOnDisconnect=Y`
   + rejecting `reset()` case, the `RefreshOnLogon=Y` + rejecting `refresh()` case, and the TSan job (the recipe
   is in the spike).
6. ARCHITECTURE §5: the lock-order list from §4; and either drop or soften "TSan reports it" for `enabled` (I11).

**Drop:** option B and the in-flight flag (I4); `set → boolean` (I2); the sentence that the getters read "under the
store's own lock" in both documents (P1/I3); the plan's worker_threads rejection paragraph can stay but should
note that a dedicated servicing thread does not fix the pool starvation either (sends still take `S`).

**Open because the spike did not reach them:**

- Awaiting an engine operation on the **same** session from inside a store method (the issue's "new deadlock
  class"): not exercised; under A it is a self-wait on `S`/`SS` through the pool, so it needs the timeout to
  surface as `IOException`.
- GC without `stop()` with a parked store call, and collectability of an engine whose adapter closes over it
  (#28 shape): not exercised; the spike's `DropAdapter()` runs in `DestroyStoppedEngine()` only.
- Pool exhaustion through an adapter that uses the libuv pool (§4): derived only.
- The late-resolve rows of §5 are derived: no timeout exists in the spike, so no late resolve was executed.
- `*_UINT64` store test cases; whether seqnums should cross as `bigint` for parity.
- Multi-session engines (one network thread) and the `ThreadedSocket*` follow-up: untouched.
- The baseline `SyncChannel` condvar TSan report (§6).

## 9. Addendum: the exit-time dump (TSan + gdb, after all 7 spike tests passed)

```
Thread 1  "node" (JS main)        epoll_pwait / uv_run / SpinEventLoopInternal        <- idle, loop kept alive
Thread 13 "libuv-worker" (stop worker)   pthread_mutex_lock on SessionState::m_mutex
  FIX::SessionState::logoutReason  SessionState.h:132
  FIX::Session::logout             Session.h:65
  FIX::Initiator::stop             Initiator.cpp:262
  EngineOpWorker::Execute          engine_workers.h:120        (InitiatorWrap::Stop's op)
Thread 12 "libuv-worker" (sendToTarget)  cond_wait in JsMessageStoreFactory::Call js_message_store.cpp:228
  JsMessageStore::set / SessionState::set (holds SessionState::m_mutex) / Session::persist / sendRaw (holds Session::m_mutex)
Thread 27 "libuv-worker" (initiator network thread)  pthread_mutex_lock on SessionState::m_mutex
  FIX::SessionState::getCreationTime SessionState.h:188 / Session::checkSessionTime / Session::next(now) Session.cpp:121
Threads 10, 11 (pool)             uv_cond_wait (idle)
```

Nothing is waiting on the JS thread, so this is not the §2.1 deadlock; it is a liveness failure: the pending
`stop()` promise can never settle (no timeout, no deactivation on the graceful path), and the pending workers keep
the process alive. The spec's `stop()` policy (§8, amendment 1) and the per-call timeout (amendment 2) are what
close it; `Teardown()` alone does not, because it only runs once the loop is empty.
