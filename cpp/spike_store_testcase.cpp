// SPIKE: run QuickFIX's own MessageStore test-case sequences
// (src/C++/test/MessageStoreTestCase.h: SET_GET, SET_GET_WITH_QUOTE, OTHER,
// RELOAD, REFRESH) against a JsMessageStore built over a JS adapter.
//
//   __spikeStoreTestCase(adapter: object, sessionID: SessionID): Promise<string[]>
//
// The checks run on a libuv worker (so a Promise-returning adapter is served
// through the TSFN exactly as the engine's network thread would be); the
// store itself is created on the JS thread, as FIX::Session's constructor
// would. Resolves with the list of passed check names, rejects on the first
// failed CHECK with its description.
#include <napi.h>

#include <memory>
#include <sstream>
#include <string>
#include <vector>

#include "errors.h"
#include "js_message_store.h"
#include "quickfix/Message.h"
#include "quickfix/SessionID.h"
#include "session_id_wrap.h"

namespace napi_quickfix {

namespace {

struct CheckFailed : std::runtime_error {
  using std::runtime_error::runtime_error;
};

#define SPIKE_CHECK(cond)                                                     \
  do {                                                                        \
    if (!(cond)) {                                                            \
      std::ostringstream os;                                                  \
      os << __func__ << ": CHECK failed: " #cond;                             \
      throw CheckFailed(os.str());                                            \
    }                                                                         \
  } while (0)

FIX::Message Msg(const char* type, FIX::SEQNUM seq, const std::string& text = "") {
  FIX::Message m;
  m.getHeader().setField(FIX::BeginString("FIX.4.2"));
  m.getHeader().setField(FIX::MsgType(type));
  m.getHeader().setField(FIX::MsgSeqNum(seq));
  if (!text.empty()) m.setField(FIX::Text(text));
  return m;
}

// CHECK_MESSAGE_STORE_SET_GET
void SetGet(FIX::MessageStore* object) {
  FIX::Message logon = Msg("A", 1);
  object->set(1, logon.toString());
  FIX::Message heartbeat = Msg("0", 2);
  object->set(2, heartbeat.toString());
  FIX::Message newOrderSingle = Msg("D", 3);
  object->set(3, newOrderSingle.toString());

  std::vector<std::string> messages;
  object->get(1, 3, messages);
  SPIKE_CHECK(3U == messages.size());
  SPIKE_CHECK(logon.toString() == messages[0]);
  SPIKE_CHECK(heartbeat.toString() == messages[1]);
  SPIKE_CHECK(newOrderSingle.toString() == messages[2]);

  object->get(4, 6, messages);
  SPIKE_CHECK(0U == messages.size());

  object->get(2, 6, messages);
  SPIKE_CHECK(2U == messages.size());
  SPIKE_CHECK(heartbeat.toString() == messages[0]);
  SPIKE_CHECK(newOrderSingle.toString() == messages[1]);
}

// CHECK_MESSAGE_STORE_SET_GET_WITH_QUOTE
void SetGetWithQuote(FIX::MessageStore* object) {
  FIX::Message singleQuote = Msg("8", 1, "Some Text");
  object->set(1, singleQuote.toString());
  FIX::Message doubleQuote = Msg("8", 2, "\"Some Text\"");
  object->set(2, doubleQuote.toString());
  FIX::Message bothQuote = Msg("8", 3, "'\"Some Text\"'");
  object->set(3, bothQuote.toString());
  FIX::Message escape = Msg("8", 4, "\\Some Text\\");
  object->set(4, escape.toString());

  std::vector<std::string> messages;
  object->get(1, 4, messages);
  SPIKE_CHECK(4U == messages.size());
  SPIKE_CHECK(singleQuote.toString() == messages[0]);
  SPIKE_CHECK(doubleQuote.toString() == messages[1]);
  SPIKE_CHECK(bothQuote.toString() == messages[2]);
  SPIKE_CHECK(escape.toString() == messages[3]);
}

// CHECK_MESSAGE_STORE_OTHER
void Other(FIX::MessageStore* object) {
  object->setNextSenderMsgSeqNum(10);
  SPIKE_CHECK(10 == object->getNextSenderMsgSeqNum());
  object->setNextTargetMsgSeqNum(20);
  SPIKE_CHECK(20 == object->getNextTargetMsgSeqNum());
  object->incrNextSenderMsgSeqNum();
  SPIKE_CHECK(11 == object->getNextSenderMsgSeqNum());
  object->incrNextTargetMsgSeqNum();
  SPIKE_CHECK(21 == object->getNextTargetMsgSeqNum());
}

// SET_SEQUENCE_NUMBERS + CHECK_MESSAGE_STORE_RELOAD / REFRESH, with values
// inside JS's safe-integer range (upstream uses uint64 max; see the report).
constexpr FIX::SEQNUM kBigSender = 9007199254740990ULL;  // 2^53 - 2
constexpr FIX::SEQNUM kBigTarget = 9007199254740991ULL;  // 2^53 - 1

void SetSequenceNumbers(FIX::MessageStore* object) {
  object->setNextSenderMsgSeqNum(kBigSender);
  object->setNextTargetMsgSeqNum(kBigTarget);
}
void Reload(FIX::MessageStore* object) {
  SPIKE_CHECK(kBigSender == object->getNextSenderMsgSeqNum());
  SPIKE_CHECK(kBigTarget == object->getNextTargetMsgSeqNum());
}
void Refresh(FIX::MessageStore* object) {
  object->refresh();
  SPIKE_CHECK(kBigSender == object->getNextSenderMsgSeqNum());
  SPIKE_CHECK(kBigTarget == object->getNextTargetMsgSeqNum());
}

class StoreTestWorker : public Napi::AsyncWorker {
 public:
  StoreTestWorker(Napi::Env env, std::shared_ptr<JsMessageStoreFactory> factory,
                  FIX::MessageStore* store, FIX::SessionID id)
      : Napi::AsyncWorker(env),
        deferred_(Napi::Promise::Deferred::New(env)),
        factory_(std::move(factory)),
        store_(store),
        id_(std::move(id)) {}

  Napi::Promise Promise() { return deferred_.Promise(); }

  void Execute() override {
    try {
      store_->reset(FIX::UtcTimeStamp::now());
      SetGet(store_);
      passed_.push_back("SET_GET");
      store_->reset(FIX::UtcTimeStamp::now());
      SetGetWithQuote(store_);
      passed_.push_back("SET_GET_WITH_QUOTE");
      Other(store_);
      passed_.push_back("OTHER");
      SetSequenceNumbers(store_);
      // RELOAD: a second store over the same adapter row must see the numbers.
      // (Created off the JS thread: load() goes through the TSFN here, which
      // is fine for the spike -- the engine would do this on the JS thread.)
      std::unique_ptr<FIX::MessageStore> second(
          factory_->create(FIX::UtcTimeStamp::now(), id_));
      Reload(second.get());
      passed_.push_back("RELOAD");
      Refresh(second.get());
      passed_.push_back("REFRESH");
    } catch (const std::exception& e) {
      err_.Capture(e);
    }
  }

  void OnOK() override {
    Napi::Env env = Env();
    Napi::HandleScope scope(env);
    factory_->destroy(store_);
    if (err_.has) {
      std::string msg = err_.message + " (passed so far:";
      for (auto& p : passed_) msg += " " + p;
      msg += ")";
      deferred_.Reject(Napi::Error::New(env, msg).Value());
      return;
    }
    Napi::Array out = Napi::Array::New(env, passed_.size());
    for (uint32_t i = 0; i < passed_.size(); ++i) out.Set(i, passed_[i]);
    deferred_.Resolve(out);
  }

 private:
  Napi::Promise::Deferred deferred_;
  std::shared_ptr<JsMessageStoreFactory> factory_;
  FIX::MessageStore* store_;
  FIX::SessionID id_;
  std::vector<std::string> passed_;
  CapturedError err_;
};

Napi::Value SpikeStoreTestCase(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsObject()) {
    throw Napi::TypeError::New(env, "__spikeStoreTestCase(adapter, sessionID)");
  }
  SessionIDWrap* id = SessionIDWrap::UnwrapArg(env, info[1], "sessionID");
  auto factory = std::make_shared<JsMessageStoreFactory>(env, info[0].As<Napi::Object>());
  FIX::MessageStore* store = nullptr;
  NQ_TRY(env) {
    store = factory->create(FIX::UtcTimeStamp::now(), id->SessionID());
  } NQ_CATCH(env)
  auto* worker = new StoreTestWorker(env, factory, store, id->SessionID());
  Napi::Promise p = worker->Promise();
  worker->Queue();
  return p;
}

}  // namespace

void RegisterSpikeStoreTestCase(Napi::Env env, Napi::Object exports) {
  exports.Set("__spikeStoreTestCase",
              Napi::Function::New(env, SpikeStoreTestCase, "__spikeStoreTestCase"));
}

}  // namespace napi_quickfix
