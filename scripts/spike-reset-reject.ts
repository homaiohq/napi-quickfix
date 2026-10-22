// SPIKE: does a rejected adapter.reset() escape QuickFIX? ResetOnDisconnect=Y
// makes Session::disconnect() call m_state.reset(); disconnect() runs inside
// the IOException catch handlers of Session::next(), so a throw there escapes.
import { Acceptor, Initiator, SessionSettings, SessionID } from '../dist/esm/index.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { SleepyAdapter } from '../test/spike-adapters.js';
import { acceptorCfg, initiatorCfg, freePort, waitForEvent } from '../test/helpers.js';

const INI_ID = new SessionID('FIX.4.4', 'CLIENT', 'SERVER');
const port = await freePort();
let rejectReset = false;
const adapter = new SleepyAdapter(undefined, { delayMs: 1 });
const realReset = adapter.reset.bind(adapter);
adapter.reset = (id, st) => (rejectReset ? Promise.reject(new Error('reset rejected')) : realReset(id, st));
const acc = new Acceptor({ settings: SessionSettings.fromString(acceptorCfg(port)), store: 'memory', log: 'none' });
const ini = new Initiator({
  settings: SessionSettings.fromString(initiatorCfg(port).replace('[SESSION]', 'ResetOnDisconnect=Y\n[SESSION]')),
  store: adapter,
  log: 'screen',
});
const logons = Promise.all([waitForEvent(acc, 'logon', 'acc', 8000), waitForEvent(ini, 'logon', 'ini', 8000)]);
await acc.start();
await ini.start();
await logons;
console.log('logged on; now rejecting reset() and logging out');
rejectReset = true;
const logout = waitForEvent(ini, 'logout', 'ini logout', 8000).then(() => 'logout-event', (e) => `no-logout: ${e.message}`);
await ini.getSession(INI_ID)!.logoutAsync('bye');
console.log('outcome:', await logout);
console.log('waiting 1.5 s so the rejection (not stop) is what QuickFIX sees');
await sleep(1500);
console.log('still alive after the rejection; now stop(true)');
await ini.stop(true);
await acc.stop(true);
console.log('clean exit');
