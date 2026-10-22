// SPIKE (throwaway): a FIX::MessageStore backed by a JS adapter object.
//
// Shape follows the scratchpad plan (db-store-plan.md §2): the adapter is one
// object serving every session, keyed by SessionID:
//   load(sid) -> state | null        create(sid, state)
//   setSeqNums(sid, s, t)            setMessage(sid, seq, msg)
//   getMessages(sid, b, e) -> str[]  reset(sid, state)        close?(sid)
// Every method may return a Promise (promise-aware SyncChannel) or a value.
//
// Dispatch: on the JS thread (engine constructor / destructor) the adapter is
// called directly; on any other thread the call goes through a dedicated
// TypedThreadSafeFunction with BlockingCall + SyncChannel, released either by
// the JS continuation or by Deactivate()/Abort() (-> IOException).
#ifndef NAPI_QUICKFIX_JS_MESSAGE_STORE_H
#define NAPI_QUICKFIX_JS_MESSAGE_STORE_H

#include <napi.h>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "quickfix/MessageStore.h"
#include "quickfix/SessionID.h"

namespace napi_quickfix {

class JsMessageStoreFactory : public FIX::MessageStoreFactory {
 public:
  struct StoreState {
    bool present = false;
    FIX::UtcTimeStamp creationTime;
    FIX::SEQNUM nextSender = 1;
    FIX::SEQNUM nextTarget = 1;
  };

  enum class Method { kLoad, kCreate, kSetSeqNums, kSetMessage, kGetMessages, kReset, kClose };

  struct Request {
    Method method;
    FIX::SessionID id;
    FIX::SEQNUM a = 0;
    FIX::SEQNUM b = 0;
    std::string msg;
    StoreState state;
  };

  struct Outcome {
    bool threw = false;    // adapter threw / rejected: `error` holds the message
    bool aborted = false;  // released by Deactivate()/Abort(): no result
    bool deferred = false; // JS-thread call returned a Promise we did not await
    std::string error;
    std::vector<std::string> strings;
    StoreState state;
  };

  struct Channel {
    std::mutex mtx;
    std::condition_variable cv;
    bool done = false;
    Outcome outcome;
  };

  struct CallData {
    Request req;
    std::shared_ptr<Channel> ch;
  };

  static void CallJs(Napi::Env env, Napi::Function, JsMessageStoreFactory* self,
                     CallData* data);
  using TSFN = Napi::TypedThreadSafeFunction<JsMessageStoreFactory, CallData,
                                             JsMessageStoreFactory::CallJs>;

  JsMessageStoreFactory(Napi::Env env, Napi::Object adapter);
  ~JsMessageStoreFactory() override;

  FIX::MessageStore* create(const FIX::UtcTimeStamp& now,
                            const FIX::SessionID& id) override;
  void destroy(FIX::MessageStore* store) override;

  // Teardown protocol, mirroring ApplicationBridge.
  void Deactivate();  // wake every waiter with `aborted`, refuse new ones
  void Release();
  void Abort();
  void DropAdapter();  // JS thread only, once no call can reach JS any more

  // Any thread. Blocks (off the JS thread) until the adapter settles or the
  // factory is deactivated.
  Outcome Call(const Request& req);

  bool OnJsThread() const { return std::this_thread::get_id() == jsThread_; }

  // Spike instrumentation.
  int DirectCalls() const { return directCalls_.load(); }
  int BridgedCalls() const { return bridgedCalls_.load(); }

 private:
  static void Invoke(Napi::Env env, JsMessageStoreFactory* self,
                     const Request& req, std::shared_ptr<Channel> ch);
  static void Fulfil(const std::shared_ptr<Channel>& ch, Outcome outcome);
  static Outcome ParseResult(Napi::Env env, Method method, Napi::Value value);

  bool RegisterChannel(const std::shared_ptr<Channel>& ch, std::uint64_t& id);
  void UnregisterChannel(std::uint64_t id);
  void WakeAllPending();

  Napi::ObjectReference adapter_;
  TSFN tsfn_;
  std::thread::id jsThread_;
  std::atomic<bool> inactive_{false};
  bool released_ = false;

  std::mutex pendingMtx_;
  std::unordered_map<std::uint64_t, std::shared_ptr<Channel>> pending_;
  std::uint64_t nextChannelId_ = 0;

  std::atomic<int> directCalls_{0};
  std::atomic<int> bridgedCalls_{0};
};

// Mirrors upstream PostgreSQLStore: a MemoryStore cache for the sequence
// numbers and creation time (read without JS), write-through for everything
// else. Unlike upstream, the cache is updated AFTER the adapter acknowledged
// the write (upstream's incr* bump the cache first).
class JsMessageStore : public FIX::MessageStore {
 public:
  JsMessageStore(JsMessageStoreFactory& factory, const FIX::UtcTimeStamp& now,
                 const FIX::SessionID& id);

  bool set(FIX::SEQNUM, const std::string&) EXCEPT(FIX::IOException) override;
  void get(FIX::SEQNUM, FIX::SEQNUM, std::vector<std::string>&) const
      EXCEPT(FIX::IOException) override;
  FIX::SEQNUM getNextSenderMsgSeqNum() const EXCEPT(FIX::IOException) override;
  FIX::SEQNUM getNextTargetMsgSeqNum() const EXCEPT(FIX::IOException) override;
  void setNextSenderMsgSeqNum(FIX::SEQNUM) EXCEPT(FIX::IOException) override;
  void setNextTargetMsgSeqNum(FIX::SEQNUM) EXCEPT(FIX::IOException) override;
  void incrNextSenderMsgSeqNum() EXCEPT(FIX::IOException) override;
  void incrNextTargetMsgSeqNum() EXCEPT(FIX::IOException) override;
  FIX::UtcTimeStamp getCreationTime() const EXCEPT(FIX::IOException) override;
  void reset(const FIX::UtcTimeStamp& now) EXCEPT(FIX::IOException) override;
  void refresh() EXCEPT(FIX::IOException) override;

  const FIX::SessionID& SessionID() const { return id_; }

 private:
  JsMessageStoreFactory::StoreState Snapshot() const;
  void Apply(const JsMessageStoreFactory::StoreState& s);
  // Throws IOException on threw/aborted outcomes.
  JsMessageStoreFactory::Outcome Call(JsMessageStoreFactory::Request req) const;

  JsMessageStoreFactory& factory_;
  FIX::SessionID id_;
  mutable std::mutex cacheMtx_;
  FIX::MemoryStore cache_;
};

}  // namespace napi_quickfix

#endif  // NAPI_QUICKFIX_JS_MESSAGE_STORE_H
