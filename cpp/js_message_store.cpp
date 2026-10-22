#include "js_message_store.h"

#include <cmath>
#include <cstdio>
#include <utility>

#include "quickfix/Exceptions.h"
#include "quickfix/FieldTypes.h"
#include "session_id_wrap.h"

namespace napi_quickfix {

namespace {

const char* MethodName(JsMessageStoreFactory::Method m) {
  switch (m) {
    case JsMessageStoreFactory::Method::kLoad: return "load";
    case JsMessageStoreFactory::Method::kCreate: return "create";
    case JsMessageStoreFactory::Method::kSetSeqNums: return "setSeqNums";
    case JsMessageStoreFactory::Method::kSetMessage: return "setMessage";
    case JsMessageStoreFactory::Method::kGetMessages: return "getMessages";
    case JsMessageStoreFactory::Method::kReset: return "reset";
    case JsMessageStoreFactory::Method::kClose: return "close";
  }
  return "";
}

Napi::Value ToDate(Napi::Env env, const FIX::UtcTimeStamp& ts) {
  const double ms = static_cast<double>(ts.getTimeT()) * 1000.0 +
                    static_cast<double>(ts.getFraction(3));
  return Napi::Date::New(env, ms);
}

FIX::UtcTimeStamp FromDate(Napi::Value v) {
  double ms = 0;
  if (v.IsDate()) {
    ms = v.As<Napi::Date>().ValueOf();
  } else if (v.IsNumber()) {
    ms = v.As<Napi::Number>().DoubleValue();
  } else {
    throw std::runtime_error("creationTime must be a Date");
  }
  const double secs = std::floor(ms / 1000.0);
  return FIX::UtcTimeStamp(static_cast<time_t>(secs),
                           static_cast<int>(ms - secs * 1000.0));
}

Napi::Object StateToJs(Napi::Env env,
                       const JsMessageStoreFactory::StoreState& s) {
  Napi::Object o = Napi::Object::New(env);
  o.Set("creationTime", ToDate(env, s.creationTime));
  o.Set("nextSenderMsgSeqNum",
        Napi::Number::New(env, static_cast<double>(s.nextSender)));
  o.Set("nextTargetMsgSeqNum",
        Napi::Number::New(env, static_cast<double>(s.nextTarget)));
  return o;
}

FIX::SEQNUM ReadSeq(Napi::Value v, const char* what) {
  if (!v.IsNumber()) throw std::runtime_error(std::string(what) + " must be a number");
  const double d = v.As<Napi::Number>().DoubleValue();
  if (!std::isfinite(d) || d < 1 || std::floor(d) != d) {
    throw std::runtime_error(std::string(what) + " must be a positive integer");
  }
  return static_cast<FIX::SEQNUM>(d);
}

std::string ErrorMessage(Napi::Env env, Napi::Value err) {
  try {
    if (err.IsObject()) {
      Napi::Value m = err.As<Napi::Object>().Get("message");
      if (m.IsString()) return m.As<Napi::String>().Utf8Value();
    }
    if (err.IsString()) return err.As<Napi::String>().Utf8Value();
    return err.ToString().Utf8Value();
  } catch (...) {
    return "store adapter rejected";
  }
}

}  // namespace

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

JsMessageStoreFactory::JsMessageStoreFactory(Napi::Env env, Napi::Object adapter)
    : jsThread_(std::this_thread::get_id()) {
  adapter_ = Napi::Persistent(adapter);
  tsfn_ = TSFN::New(env, "napi_quickfix::JsMessageStore", 0, 1, this,
                    [](Napi::Env, void*, JsMessageStoreFactory*) {});
}

JsMessageStoreFactory::~JsMessageStoreFactory() {
  inactive_.store(true, std::memory_order_release);
  WakeAllPending();
  if (!released_) {
    tsfn_.Abort();
    released_ = true;
  }
  if (!adapter_.IsEmpty()) adapter_.Reset();
}

FIX::MessageStore* JsMessageStoreFactory::create(const FIX::UtcTimeStamp& now,
                                                 const FIX::SessionID& id) {
  return new JsMessageStore(*this, now, id);
}

void JsMessageStoreFactory::destroy(FIX::MessageStore* store) {
  auto* js = static_cast<JsMessageStore*>(store);
  if (!adapter_.IsEmpty() && OnJsThread()) {
    Request req;
    req.method = Method::kClose;
    req.id = js->SessionID();
    Call(req);  // optional method; outcome ignored
  }
  delete store;
}

void JsMessageStoreFactory::Deactivate() {
  inactive_.store(true, std::memory_order_release);
  WakeAllPending();
}

void JsMessageStoreFactory::Release() {
  if (!released_) {
    inactive_.store(true, std::memory_order_release);
    WakeAllPending();
    released_ = true;
    tsfn_.Release();
  }
}

void JsMessageStoreFactory::Abort() {
  if (!released_) {
    inactive_.store(true, std::memory_order_release);
    WakeAllPending();
    released_ = true;
    tsfn_.Abort();
  }
}

void JsMessageStoreFactory::DropAdapter() {
  if (!adapter_.IsEmpty()) adapter_.Reset();
}

bool JsMessageStoreFactory::RegisterChannel(const std::shared_ptr<Channel>& ch,
                                            std::uint64_t& id) {
  std::lock_guard<std::mutex> lock(pendingMtx_);
  if (inactive_.load(std::memory_order_acquire)) return false;
  id = nextChannelId_++;
  pending_[id] = ch;
  return true;
}

void JsMessageStoreFactory::UnregisterChannel(std::uint64_t id) {
  std::lock_guard<std::mutex> lock(pendingMtx_);
  pending_.erase(id);
}

void JsMessageStoreFactory::WakeAllPending() {
  std::lock_guard<std::mutex> lock(pendingMtx_);
  for (auto& kv : pending_) {
    Outcome o;
    o.aborted = true;
    Fulfil(kv.second, std::move(o));
  }
}

void JsMessageStoreFactory::Fulfil(const std::shared_ptr<Channel>& ch,
                                   Outcome outcome) {
  {
    std::lock_guard<std::mutex> lock(ch->mtx);
    if (ch->done) return;
    ch->outcome = std::move(outcome);
    ch->done = true;
  }
  ch->cv.notify_all();
}

JsMessageStoreFactory::Outcome JsMessageStoreFactory::Call(const Request& req) {
  auto ch = std::make_shared<Channel>();

  if (OnJsThread()) {
    // Direct dispatch: the engine constructor/destructor path. A Promise
    // returned here cannot be awaited; it is observed only for rejection.
    directCalls_.fetch_add(1);
    if (adapter_.IsEmpty()) {
      Outcome o;
      o.aborted = true;
      return o;
    }
    Napi::Env env = adapter_.Env();
    Napi::HandleScope scope(env);
    Invoke(env, this, req, ch);
    std::lock_guard<std::mutex> lock(ch->mtx);
    if (ch->done) return ch->outcome;
    Outcome o;
    o.deferred = true;
    return o;
  }

  bridgedCalls_.fetch_add(1);
  if (inactive_.load(std::memory_order_acquire)) {
    Outcome o;
    o.aborted = true;
    return o;
  }
  std::uint64_t channelId = 0;
  if (!RegisterChannel(ch, channelId)) {
    Outcome o;
    o.aborted = true;
    return o;
  }
  auto data = std::make_unique<CallData>();
  data->req = req;
  data->ch = ch;
  napi_status status = tsfn_.BlockingCall(data.get());
  if (status != napi_ok) {
    UnregisterChannel(channelId);
    Outcome o;
    o.aborted = true;
    return o;
  }
  data.release();
  {
    std::unique_lock<std::mutex> lock(ch->mtx);
    ch->cv.wait(lock, [&ch] { return ch->done; });
  }
  UnregisterChannel(channelId);
  std::lock_guard<std::mutex> lock(ch->mtx);
  return ch->outcome;
}

// JS thread (TSFN trampoline).
void JsMessageStoreFactory::CallJs(Napi::Env env, Napi::Function,
                                   JsMessageStoreFactory* self, CallData* data) {
  std::unique_ptr<CallData> owned(data);
  if (env == nullptr || self == nullptr || self->adapter_.IsEmpty()) {
    Outcome o;
    o.aborted = true;
    Fulfil(owned->ch, std::move(o));
    return;
  }
  Napi::HandleScope scope(env);
  Invoke(env, self, owned->req, owned->ch);
}

JsMessageStoreFactory::Outcome JsMessageStoreFactory::ParseResult(
    Napi::Env env, Method method, Napi::Value value) {
  Outcome o;
  switch (method) {
    case Method::kLoad: {
      if (value.IsNull() || value.IsUndefined()) {
        o.state.present = false;
        break;
      }
      if (!value.IsObject()) throw std::runtime_error("load() must return an object or null");
      Napi::Object s = value.As<Napi::Object>();
      o.state.present = true;
      o.state.creationTime = FromDate(s.Get("creationTime"));
      o.state.nextSender = ReadSeq(s.Get("nextSenderMsgSeqNum"), "nextSenderMsgSeqNum");
      o.state.nextTarget = ReadSeq(s.Get("nextTargetMsgSeqNum"), "nextTargetMsgSeqNum");
      break;
    }
    case Method::kGetMessages: {
      if (!value.IsArray()) throw std::runtime_error("getMessages() must return string[]");
      Napi::Array arr = value.As<Napi::Array>();
      const uint32_t n = arr.Length();
      o.strings.reserve(n);
      for (uint32_t i = 0; i < n; ++i) {
        Napi::Value v = arr.Get(i);
        if (!v.IsString()) throw std::runtime_error("getMessages() entries must be strings");
        o.strings.push_back(v.As<Napi::String>().Utf8Value());
      }
      break;
    }
    default:
      break;
  }
  (void)env;
  return o;
}

void JsMessageStoreFactory::Invoke(Napi::Env env, JsMessageStoreFactory* self,
                                   const Request& req,
                                   std::shared_ptr<Channel> ch) {
  const Method method = req.method;
  try {
    Napi::Object adapter = self->adapter_.Value();
    Napi::Value fnv = adapter.Get(MethodName(method));
    if (!fnv.IsFunction()) {
      if (method == Method::kClose) {
        Fulfil(ch, Outcome{});
        return;
      }
      throw std::runtime_error(std::string("store adapter has no ") + MethodName(method) + "()");
    }
    Napi::Function fn = fnv.As<Napi::Function>();
    Napi::Object sid = SessionIDWrap::NewInstance(env, req.id);
    std::vector<napi_value> args;
    args.push_back(sid);
    switch (method) {
      case Method::kLoad:
      case Method::kClose:
        break;
      case Method::kCreate:
      case Method::kReset:
        args.push_back(StateToJs(env, req.state));
        break;
      case Method::kSetSeqNums:
      case Method::kGetMessages:
        args.push_back(Napi::Number::New(env, static_cast<double>(req.a)));
        args.push_back(Napi::Number::New(env, static_cast<double>(req.b)));
        break;
      case Method::kSetMessage:
        args.push_back(Napi::Number::New(env, static_cast<double>(req.a)));
        args.push_back(Napi::String::New(env, req.msg));
        break;
    }
    Napi::Value result = fn.Call(adapter, args);

    if (result.IsPromise()) {
      Napi::Object promise = result.As<Napi::Object>();
      Napi::Function then = promise.Get("then").As<Napi::Function>();
      auto onFulfilled = [ch, method](const Napi::CallbackInfo& info) -> Napi::Value {
        Napi::Env e = info.Env();
        try {
          Fulfil(ch, ParseResult(e, method, info.Length() ? info[0] : e.Undefined()));
        } catch (const std::exception& ex) {
          Outcome o;
          o.threw = true;
          o.error = ex.what();
          Fulfil(ch, std::move(o));
        }
        return e.Undefined();
      };
      auto onRejected = [ch](const Napi::CallbackInfo& info) -> Napi::Value {
        Napi::Env e = info.Env();
        Outcome o;
        o.threw = true;
        o.error = ErrorMessage(e, info.Length() ? info[0] : e.Undefined());
        Fulfil(ch, std::move(o));
        return e.Undefined();
      };
      then.Call(promise, {Napi::Function::New(env, onFulfilled, "storeFulfilled"),
                          Napi::Function::New(env, onRejected, "storeRejected")});
      return;  // settled later by the continuation
    }
    Fulfil(ch, ParseResult(env, method, result));
  } catch (const Napi::Error& e) {
    Outcome o;
    o.threw = true;
    o.error = ErrorMessage(env, e.Value());
    Fulfil(ch, std::move(o));
  } catch (const std::exception& e) {
    Outcome o;
    o.threw = true;
    o.error = e.what();
    Fulfil(ch, std::move(o));
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

JsMessageStore::JsMessageStore(JsMessageStoreFactory& factory,
                               const FIX::UtcTimeStamp& now,
                               const FIX::SessionID& id)
    : factory_(factory), id_(id), cache_(now) {
  // Engine constructor path, JS thread: load() must answer synchronously.
  JsMessageStoreFactory::Request req;
  req.method = JsMessageStoreFactory::Method::kLoad;
  req.id = id_;
  JsMessageStoreFactory::Outcome o = factory_.Call(req);
  if (o.threw) throw FIX::ConfigError("store load() failed: " + o.error);
  if (o.aborted) throw FIX::ConfigError("store load() aborted");
  if (o.deferred) {
    throw FIX::ConfigError(
        "store load() returned a Promise; the engine constructor needs a "
        "synchronous answer (preload it before constructing the engine)");
  }
  if (o.state.present) {
    Apply(o.state);
  } else {
    JsMessageStoreFactory::Request c;
    c.method = JsMessageStoreFactory::Method::kCreate;
    c.id = id_;
    c.state = Snapshot();
    c.state.present = true;
    JsMessageStoreFactory::Outcome co = factory_.Call(c);
    if (co.threw) throw FIX::ConfigError("store create() failed: " + co.error);
  }
}

JsMessageStoreFactory::StoreState JsMessageStore::Snapshot() const {
  std::lock_guard<std::mutex> lock(cacheMtx_);
  JsMessageStoreFactory::StoreState s;
  s.present = true;
  s.creationTime = cache_.getCreationTime();
  s.nextSender = cache_.getNextSenderMsgSeqNum();
  s.nextTarget = cache_.getNextTargetMsgSeqNum();
  return s;
}

void JsMessageStore::Apply(const JsMessageStoreFactory::StoreState& s) {
  std::lock_guard<std::mutex> lock(cacheMtx_);
  cache_.setCreationTime(s.creationTime);
  cache_.setNextSenderMsgSeqNum(s.nextSender);
  cache_.setNextTargetMsgSeqNum(s.nextTarget);
}

JsMessageStoreFactory::Outcome JsMessageStore::Call(
    JsMessageStoreFactory::Request req) const {
  req.id = id_;
  JsMessageStoreFactory::Outcome o = factory_.Call(req);
  if (o.threw) throw FIX::IOException("message store: " + o.error);
  if (o.aborted) throw FIX::IOException("message store call aborted (engine tearing down)");
  return o;
}

bool JsMessageStore::set(FIX::SEQNUM seq, const std::string& msg) EXCEPT(FIX::IOException) {
  JsMessageStoreFactory::Request r;
  r.method = JsMessageStoreFactory::Method::kSetMessage;
  r.a = seq;
  r.msg = msg;
  Call(r);
  return true;
}

void JsMessageStore::get(FIX::SEQNUM b, FIX::SEQNUM e,
                         std::vector<std::string>& out) const EXCEPT(FIX::IOException) {
  JsMessageStoreFactory::Request r;
  r.method = JsMessageStoreFactory::Method::kGetMessages;
  r.a = b;
  r.b = e;
  out = Call(r).strings;
}

FIX::SEQNUM JsMessageStore::getNextSenderMsgSeqNum() const EXCEPT(FIX::IOException) {
  std::lock_guard<std::mutex> lock(cacheMtx_);
  return cache_.getNextSenderMsgSeqNum();
}

FIX::SEQNUM JsMessageStore::getNextTargetMsgSeqNum() const EXCEPT(FIX::IOException) {
  std::lock_guard<std::mutex> lock(cacheMtx_);
  return cache_.getNextTargetMsgSeqNum();
}

void JsMessageStore::setNextSenderMsgSeqNum(FIX::SEQNUM n) EXCEPT(FIX::IOException) {
  JsMessageStoreFactory::StoreState s = Snapshot();
  JsMessageStoreFactory::Request r;
  r.method = JsMessageStoreFactory::Method::kSetSeqNums;
  r.a = n;
  r.b = s.nextTarget;
  Call(r);
  std::lock_guard<std::mutex> lock(cacheMtx_);
  cache_.setNextSenderMsgSeqNum(n);
}

void JsMessageStore::setNextTargetMsgSeqNum(FIX::SEQNUM n) EXCEPT(FIX::IOException) {
  JsMessageStoreFactory::StoreState s = Snapshot();
  JsMessageStoreFactory::Request r;
  r.method = JsMessageStoreFactory::Method::kSetSeqNums;
  r.a = s.nextSender;
  r.b = n;
  Call(r);
  std::lock_guard<std::mutex> lock(cacheMtx_);
  cache_.setNextTargetMsgSeqNum(n);
}

void JsMessageStore::incrNextSenderMsgSeqNum() EXCEPT(FIX::IOException) {
  setNextSenderMsgSeqNum(getNextSenderMsgSeqNum() + 1);
}

void JsMessageStore::incrNextTargetMsgSeqNum() EXCEPT(FIX::IOException) {
  setNextTargetMsgSeqNum(getNextTargetMsgSeqNum() + 1);
}

FIX::UtcTimeStamp JsMessageStore::getCreationTime() const EXCEPT(FIX::IOException) {
  std::lock_guard<std::mutex> lock(cacheMtx_);
  return cache_.getCreationTime();
}

void JsMessageStore::reset(const FIX::UtcTimeStamp& now) EXCEPT(FIX::IOException) {
  JsMessageStoreFactory::Request r;
  r.method = JsMessageStoreFactory::Method::kReset;
  r.state.present = true;
  r.state.creationTime = now;
  r.state.nextSender = 1;
  r.state.nextTarget = 1;
  Call(r);
  std::lock_guard<std::mutex> lock(cacheMtx_);
  cache_.reset(now);
}

void JsMessageStore::refresh() EXCEPT(FIX::IOException) {
  JsMessageStoreFactory::Request r;
  r.method = JsMessageStoreFactory::Method::kLoad;
  JsMessageStoreFactory::Outcome o = Call(r);
  if (o.deferred) {
    throw FIX::IOException("message store: refresh() on the JS thread cannot await load()");
  }
  if (o.state.present) Apply(o.state);
}

}  // namespace napi_quickfix
