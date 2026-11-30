// Types for netlify-build.mjs, which stays plain JS because the daemon runs it with bare node.
export interface BuildResult {
  readonly ok: boolean;
  readonly skipped?: string;
  readonly restored?: boolean;
  readonly buildId?: string | null;
  readonly deployId?: string | null;
  readonly error?: string;
}
export interface PublishedResult {
  readonly ok: boolean;
  readonly commit?: string | null;
  readonly deployId?: string | null;
  readonly state?: string | null;
  readonly unpublished?: boolean;
  readonly error?: string;
}
export interface WaitResult {
  readonly ok: boolean;
  readonly state?: string;
  readonly commit?: string | null;
  readonly error?: string;
}
export function startBuild(siteId: string, token: string, f?: typeof fetch): Promise<BuildResult>;
export function publishedCommit(siteId: string, token: string, f?: typeof fetch): Promise<PublishedResult>;
export function deployStatus(deployId: string, token: string, f?: typeof fetch): Promise<WaitResult & { readonly errorMessage?: unknown }>;
export function waitDeploy(
  deployId: string,
  token: string,
  f?: typeof fetch,
  opts?: { timeoutMs?: number; everyMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<WaitResult>;
