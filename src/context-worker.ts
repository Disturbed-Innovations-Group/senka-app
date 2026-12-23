/** Persistent context owner. No import of daemon.ts (which can start a server). */
import { parentPort, workerData } from 'node:worker_threads';
import { ContextEngine } from './context-engine.ts';
import type { ContextInput } from './context-service.ts';
import { serveWorker } from './worker-rpc.ts';

if (parentPort === null) throw new Error('context-worker: no parent port');
let engine: ContextEngine | undefined;
let configuration = '';
serveWorker(parentPort, async (raw) => {
  const input = raw as ContextInput | { repoMap: { root: string; query: string } };
  if ('repoMap' in input) {
    const { root, query } = input.repoMap;
    const { repoMapFor } = await import('./repo-map.ts');
    return repoMapFor(root, query);
  }
  const key = JSON.stringify(input.options);
  if (engine === undefined || key !== configuration) {
    configuration = key;
    engine = new ContextEngine(input.options, async () => {
      // Measured at the real loader boundary, not a busy loop on a spare
      // worker unrelated to the service the daemon actually uses.
      const stall = Number(workerData?.testLoaderStallMs ?? 0);
      const until = performance.now() + stall;
      while (performance.now() < until) { /* synchronous fixture loader */ }
    });
  }
  return engine.prepare(input);
}, (raw) => {
  const { memoryDir } = raw as { memoryDir?: string };
  engine?.invalidate(memoryDir);
});
