// Types for agy-gate-lib.mjs, which stays plain JS because agy runs the gate with bare node.
export function normalise(p: unknown): string | null;
export function mediaList(mediaEnv: unknown): string[] | null;
export function isListedMedia(path: unknown, mediaEnv: unknown): boolean;
export function decide(
  raw: string,
  mediaEnv: string | undefined,
): { name: string; server: string; path?: string; ok: boolean };
