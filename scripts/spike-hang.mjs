// SPIKE hang driver. Runs spike-hang-child.ts under gdb (ptrace_scope=1 only
// lets an ancestor attach, so gdb must be the parent from the start). If the
// child's heartbeat stops for STALL_MS, the inferior gets SIGINT; gdb then
// prints every thread's backtrace and quits.
//
//   node scripts/spike-hang.mjs <sync|async|flag> [seconds] [delayMs] [dumpFile]
import { spawn, execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [mode = 'sync', seconds = '6', delayMs = '2', dumpFile] = process.argv.slice(2);
const STALL_MS = 4000;

const gdbArgs = [
  '-q',
  '-batch',
  '-ex', 'set pagination off',
  '-ex', 'set print thread-events off',
  '-ex', 'handle SIGPIPE nostop noprint pass',
  '-ex', 'handle SIGUSR1 nostop noprint pass',
  '-ex', 'handle SIG34 nostop noprint pass',
  '-ex', 'run',
  '-ex', 'echo \\n=== THREAD DUMP ===\\n',
  '-ex', 'info threads',
  '-ex', 'thread apply all bt 25',
  '-ex', 'kill',
  '--args',
  process.execPath,
  '--import', 'tsx',
  'scripts/spike-hang-child.ts',
  mode,
  seconds,
  delayMs,
];

const gdb = spawn('gdb', gdbArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
let lastBeat = Date.now();
let sawReady = false;
let sawDone = false;
let interrupted = false;

function onChunk(chunk) {
  const s = chunk.toString();
  out += s;
  for (const line of s.split('\n')) {
    if (line.startsWith('alive') || line.startsWith('ready')) {
      lastBeat = Date.now();
      if (line.startsWith('ready')) sawReady = true;
      process.stdout.write(line + '\n');
    }
    if (line.startsWith('stopped')) sawDone = true;
  }
}
gdb.stdout.on('data', onChunk);
gdb.stderr.on('data', onChunk);

function nodePid() {
  try {
    const kids = execSync(`pgrep -P ${gdb.pid}`).toString().trim().split('\n').filter(Boolean);
    return kids.length ? Number(kids[0]) : null;
  } catch {
    return null;
  }
}

const watchdog = setInterval(() => {
  if (interrupted) return;
  if (Date.now() - lastBeat > STALL_MS) {
    interrupted = true;
    const pid = nodePid();
    process.stdout.write(`\n!!! no heartbeat for ${STALL_MS} ms -> HANG; interrupting pid ${pid} for a thread dump\n`);
    if (pid) process.kill(pid, 'SIGINT');
  }
}, 250);

gdb.on('exit', (code) => {
  clearInterval(watchdog);
  const verdict = interrupted ? 'HANG' : sawDone ? 'PASS' : `EXIT(${code})`;
  const dump = out.includes('=== THREAD DUMP ===') ? out.slice(out.indexOf('=== THREAD DUMP ===')) : '';
  if (dumpFile) writeFileSync(dumpFile, `mode=${mode} verdict=${verdict} ready=${sawReady}\n\n${out}`);
  process.stdout.write(`\nVERDICT mode=${mode} ${verdict}\n`);
  if (interrupted) {
    // Condense: show thread list + frames mentioning our code or locks.
    const interesting = dump
      .split('\n')
      .filter((l) => /^Thread |^\* |^  [0-9]+ |^#\d+ .*(napi_quickfix|FIX::|pthread_mutex|__lll_lock|cond_wait|uv_cond|uv_run|Session|Store|CallSync|Call\b)/.test(l))
      .slice(0, 120)
      .join('\n');
    process.stdout.write(interesting + '\n');
  }
  process.exit(interrupted ? 3 : code ?? 1);
});
