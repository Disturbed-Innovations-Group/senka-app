/** Real worker fixture: crashes, late messages, and an actual waiting git child. */
import { parentPort } from 'node:worker_threads';
import { serveWorker } from './worker-rpc.ts';
import { git } from './worktree.ts';

if (parentPort === null) throw new Error('fixture needs a parent');
const port = parentPort;
port.on('message', (message) => {
  if (message.kind !== 'request' || message.input.kind !== 'wrong-reply') return;
  port.postMessage({ kind: 'reply', id: message.id - 1, generation: message.generation, value: 'late' });
  port.postMessage({ kind: 'reply', id: message.id, generation: message.generation - 1, value: 'old generation' });
});
serveWorker(port, async (raw) => {
  const input = raw as { kind: string; delay?: number; value?: string; cwd?: string; blockMs?: number };
  if (input.kind === 'crash') throwLater();
  if (input.kind === 'block') {
    // Blocked JS: no ping can be answered while this runs.
    const until = performance.now() + (input.blockMs ?? 0);
    while (performance.now() < until) { /* synchronous */ }
  }
  if (input.kind === 'git-stall') {
    // Starts synchronously and reports its PID before blocking the worker.
    void git(['hash-object', '--stdin'], input.cwd ?? process.cwd());
    const until = performance.now() + 10_000;
    while (performance.now() < until) { /* cancellation cannot run here */ }
  }
  await new Promise<void>((done) => setTimeout(done, input.delay ?? 0));
  return input.value ?? 'correct';
});

function throwLater(): void {
  setImmediate(() => { throw new Error('fixture crash'); });
}
