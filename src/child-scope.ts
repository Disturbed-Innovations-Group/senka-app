/** A worker request owns its children, including calls nested inside loaders. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';

export const childScope = new AsyncLocalStorage<{
  signal: AbortSignal;
  track: (child: ChildProcess) => void;
}>();

/** A stage deadline narrows, never replaces, the enclosing request deadline. */
export function withChildSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const scope = childScope.getStore();
  return childScope.run({
    signal: scope === undefined ? signal : AbortSignal.any([scope.signal, signal]),
    track: scope?.track ?? (() => {}),
  }, work);
}
