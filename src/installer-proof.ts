import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitBin } from './git-bin.ts';

const PACKAGES = ['Senka-Setup.exe', 'Senka-Setup.dmg'] as const;
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;

/**
 * Everything that decides what the two installers contain. Anything a build starts to read belongs here,
 * or a change to it leaves people with the old installer (installer-contract.test.ts checks what package.json packs).
 */
export const INSTALLER_INPUTS = [
  'installer',
  'Senka-Setup.cmd',
  'Senka-Setup.command',
  'app/make-icon.mjs',
  'web/senka.png',
  '.gitattributes',
  '.github/workflows/senka-setup.yml',
] as const;

/** Three tries for a Mac at about 15 minutes each, then the build and the upload. */
export const SETUP_WINDOW_MS = 75 * 60_000;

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

/** The confirmed pair's assets when it still holds for HEAD of `dir`; otherwise why the installers must be built. Any doubt builds. */
export async function reusablePair(base: string, dir: string, signal: AbortSignal, get: typeof fetch = fetch): Promise<{ assets: unknown } | { why: string }> {
  let data: { commit?: unknown; assets?: unknown } | null;
  try {
    const manifest = await get(new URL('Senka-Setup.json', base), { signal, cache: 'no-store' });
    if (!manifest.ok) return { why: `installer manifest returned HTTP ${manifest.status}` };
    data = await manifest.json() as typeof data;
  } catch (error) {
    return { why: `installer manifest not read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const commit = data?.commit;
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return { why: 'installer manifest names no commit' };
  const diff = spawnSync(gitBin(), ['diff', '--quiet', commit, 'HEAD', '--', ...INSTALLER_INPUTS], { cwd: dir, windowsHide: true });
  if (diff.status === 1) return { why: `installer files changed since ${commit}` };
  if (diff.status !== 0) return { why: `git could not compare with ${commit}: ${diff.error?.message ?? String(diff.stderr).trim()}` };
  const bytes = await checkInstallers({ base, commit }, signal, get);
  return bytes.ok ? { assets: data?.assets } : bytes;
}

/** Run by .github/workflows/senka-setup.yml: says whether to build, and writes the manifest that confirms the existing pair when not. */
async function main(): Promise<void> {
  const { GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_OUTPUT } = process.env;
  const base = setupReleaseBase(`https://github.com/${GITHUB_REPOSITORY}`);
  if (base === null || !GITHUB_SHA || !GITHUB_OUTPUT) throw new Error('GITHUB_REPOSITORY, GITHUB_SHA and GITHUB_OUTPUT are needed');
  const pair = await reusablePair(base, process.cwd(), AbortSignal.timeout(5 * 60_000));
  const build = 'why' in pair;
  if (!build) writeFileSync('Senka-Setup.json', JSON.stringify({ commit: GITHUB_SHA, assets: pair.assets }, null, 2));
  appendFileSync(GITHUB_OUTPUT, `build=${build}\n`);
  console.log(build ? `Building both installers: ${pair.why}` : 'Nothing in the installers changed: the published pair is confirmed for this commit');
}

if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) await main();
