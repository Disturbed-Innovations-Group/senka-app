import { createHash } from 'node:crypto';

const PACKAGES = ['Senka-Setup.exe', 'Senka-Setup.dmg'] as const;
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;

export const SETUP_WAITING = 'Windows and macOS installers are waiting for verification';

export interface SetupReceipt {
  readonly base: string;
  readonly commit: string;
  readonly until: number;
  readonly state: 'pending' | 'confirmed' | 'failed';
}

export function setupReleaseBase(remote: string): string | null {
  const repo = /^https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(remote)?.[1];
  return repo === undefined ? null : `https://github.com/${repo}/releases/download/setup/`;
}

type Asset = { size: number; sha256: string };
type Check = { ok: true } | { ok: false; why: string };

function validAsset(input: unknown): input is Asset {
  if (typeof input !== 'object' || input === null) return false;
  const { size, sha256 } = input as Partial<Asset>;
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= MAX_PACKAGE_BYTES &&
    typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256);
}

/** Verify the actual public bytes. A new manifest cannot make a partial transfer read as delivered. */
export async function checkInstallers(
  receipt: Pick<SetupReceipt, 'base' | 'commit'>,
  signal: AbortSignal,
  get: typeof fetch = fetch,
): Promise<Check> {
  const load = (name: string) => get(new URL(name, receipt.base), { signal, cache: 'no-store' });
  try {
    const manifest = await load('Senka-Setup.json');
    if (!manifest.ok) return { ok: false, why: `installer manifest returned HTTP ${manifest.status}` };
    const data = await manifest.json() as { commit?: unknown; assets?: Partial<Record<typeof PACKAGES[number], unknown>> } | null;
    if (data?.commit !== receipt.commit) return { ok: false, why: 'installer manifest is for a different public commit' };

    for (const name of PACKAGES) {
      const asset = data.assets?.[name];
      if (!validAsset(asset)) return { ok: false, why: `${name} has no valid size and SHA-256 in the manifest` };
      const response = await load(name);
      if (!response.ok || response.body === null) return { ok: false, why: `${name} returned HTTP ${response.status}` };
      let size = 0;
      const hash = createHash('sha256');
      const reader = response.body.getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > asset.size) {
            await reader.cancel();
            return { ok: false, why: `${name} is larger than its recorded size` };
          }
          hash.update(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      if (size !== asset.size || hash.digest('hex') !== asset.sha256) {
        return { ok: false, why: `${name} does not match its recorded size or SHA-256` };
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, why: `checking installer downloads failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
