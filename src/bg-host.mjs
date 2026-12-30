/**
 * Holds ONE background job (background.ts) apart from the daemon, so a restart
 * of Senka does not end it. Started detached: on Windows an ordinary child is
 * in libuv's kill-on-close job and dies with its parent.
 *
 * While Senka runs, this only passes the job's output on; Senka writes the
 * log. When Senka is gone the pipe breaks, and from that chunk on the lines go
 * to the log here, in the same format, with the same values redacted. The exit
 * code always goes to a file, so the next Senka reads the job's real ending.
 *
 * argv[2] is the job's id: how the next Senka tells this process from another
 * one that was given the same pid. The rest comes on stdin as JSON.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';

let raw = '';
for await (const c of process.stdin) raw += c;
const { file, args, log, exit, capBytes, maxLine, secrets } = JSON.parse(raw);

const redact = (s) => secrets.reduce((t, v) => t.split(v).join('REDACTED'), s);
const append = (text) => {
  try {
    if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > capBytes) renameSync(log, `${log}.1`);
    appendFileSync(log, text);
  } catch {
    // Nobody is left to tell; the exit code still says how the job ended.
  }
};

let alone = false;
const partial = { out: '', err: '' };
const line = (k, s) => append(`${new Date().toISOString().slice(11, 23)}${k === 'err' ? ' !' : '  '} ${redact(s).slice(0, maxLine)}\n`);
const own = (k, chunk) => {
  alone = true;
  const parts = (partial[k] + chunk.toString('utf8')).split(/\r\n|\n|\r/);
  partial[k] = parts.pop() ?? '';
  for (const p of parts) line(k, p);
  if (partial[k].length > maxLine) {
    line(k, partial[k]);
    partial[k] = '';
  }
  try {
    // A progress bar with no newline is still life: Senka reads the file's time.
    utimesSync(log, new Date(), new Date());
  } catch {
    // No log yet.
  }
};
/** To Senka, or -- the pipe broken -- to the log. */
const say = (k, chunk, done = () => {}) =>
  (k === 'out' ? process.stdout : process.stderr).write(chunk, (e) => {
    if (e) own(k, chunk);
    done();
  });

// A broken pipe is answered per chunk, in `say`.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
for (const [k, from] of [['out', child.stdout], ['err', child.stderr]]) {
  from.on('data', (d) => {
    if (!say(k, d, () => from.resume())) from.pause();
  });
}

let ended = false;
const end = (code) => {
  if (ended) return;
  ended = true;
  // After every earlier chunk is answered: a broken pipe may still hand one back.
  let left = 2;
  const last = () => {
    if (--left > 0) return;
    for (const k of ['out', 'err']) if (partial[k] !== '') line(k, partial[k]);
    if (alone) append(`# ${new Date().toISOString()} exited (exit ${code})\n`);
    writeFileSync(`${exit}.tmp`, JSON.stringify({ code, at: new Date().toISOString() }));
    renameSync(`${exit}.tmp`, exit);
    process.exitCode = code;
  };
  process.stdout.write('', last);
  process.stderr.write('', last);
};
child.on('error', (e) => {
  say('err', `[could not run: ${e.message}]\n`);
  end(127);
});
child.on('close', (code) => end(code ?? -1));
