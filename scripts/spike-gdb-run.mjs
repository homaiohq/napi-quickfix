// SPIKE: run any command under gdb; if its stdout/stderr go quiet for STALL ms,
// SIGINT the inferior and dump every thread's backtrace.
//   node scripts/spike-gdb-run.mjs <stallMs> <dumpFile> -- <program> <args...>
// Environment (e.g. LD_PRELOAD, TSAN_OPTIONS) is inherited by gdb and passed to
// the inferior via `set environment`.
import { spawn, execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const sep = process.argv.indexOf('--');
const [stallMs, dumpFile] = process.argv.slice(2, sep);
const cmd = process.argv.slice(sep + 1);
const STALL = Number(stallMs);

const envArgs = [];
for (const k of ['LD_PRELOAD', 'TSAN_OPTIONS']) {
  if (process.env[k]) envArgs.push('-ex', `set environment ${k} ${process.env[k]}`);
}
const gdbArgs = [
  '-q', '-batch',
  '-ex', 'set pagination off',
  '-ex', 'set print thread-events off',
  '-ex', 'handle SIGPIPE nostop noprint pass',
  '-ex', 'handle SIGUSR1 nostop noprint pass',
  '-ex', 'handle SIG34 nostop noprint pass',
  '-ex', 'handle SIGSEGV nostop noprint pass',
  ...envArgs,
  '-ex', 'run',
  '-ex', 'echo \\n=== THREAD DUMP ===\\n',
  '-ex', 'info threads',
  '-ex', 'thread apply all bt 30',
  '-ex', 'kill',
  '--args', ...cmd,
];
const env = { ...process.env };
delete env.LD_PRELOAD; // gdb itself must not load libtsan
const gdb = spawn('gdb', gdbArgs, { stdio: ['ignore', 'pipe', 'pipe'], env });
let out = '';
let lastBeat = Date.now();
let interrupted = false;
const onChunk = (c) => {
  const s = c.toString();
  out += s;
  if (!interrupted) lastBeat = Date.now();
  process.stdout.write(s.split('\n').filter((l) => /^(ok|not ok|# |    ok|    not ok|\s+# Subtest)/.test(l)).map((l) => l + '\n').join(''));
};
gdb.stdout.on('data', onChunk);
gdb.stderr.on('data', onChunk);
const watchdog = setInterval(() => {
  if (interrupted || Date.now() - lastBeat < STALL) return;
  interrupted = true;
  let pid = null;
  try {
    pid = Number(execSync(`pgrep -P ${gdb.pid}`).toString().trim().split('\n')[0]);
  } catch {}
  process.stdout.write(`\n!!! quiet for ${STALL} ms -> HANG; interrupting pid ${pid}\n`);
  if (pid) process.kill(pid, 'SIGINT');
}, 250);
gdb.on('exit', (code) => {
  clearInterval(watchdog);
  writeFileSync(dumpFile, out);
  process.stdout.write(`\nVERDICT ${interrupted ? 'HANG' : `EXIT(${code})`} (full output: ${dumpFile})\n`);
  if (interrupted) {
    const dump = out.slice(out.indexOf('=== THREAD DUMP ==='));
    process.stdout.write(
      dump
        .split('\n')
        .filter((l) => /^Thread |^#\d+ .*(napi_quickfix|FIX::|pthread_mutex_lock|__lll_lock|cond_wait|uv_run|epoll)/.test(l))
        .map((l) => l.replace(/\(this=[^)]*\)/g, '').replace(/ at \/home\/ctjhoa\/homaio\/napi-quickfix\/(build\/_deps\/quickfix-src\/src\/C\+\+\/|build\/qf_include\/quickfix\/|cpp\/)/, ' @ ').replace(/0x[0-9a-f]+ in /, ''))
        .slice(0, 150)
        .join('\n') + '\n',
    );
  }
  process.exit(interrupted ? 3 : code ?? 1);
});
