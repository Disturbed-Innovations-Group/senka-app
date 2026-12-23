import { link, lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { readLimitedBody } from './copilot-bridge.ts';
import { MAX_VIDEO_BYTES } from './images.ts';
import { fetchPublic, isPrivateHost } from './net-private.ts';
import { bestAttempt, type RenderAttempt, type RenderTarget } from './render-attempts.ts';
import { repoIdentity } from './worktree.ts';

const formats: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
};

export async function mediaRepositoryName(workDir: string): Promise<string> {
  const identity = await repoIdentity(workDir);
  if ('error' in identity) throw new Error(identity.error);
  if (!('repo' in identity)) throw new Error('This session has no Git repository for the asset.');
  return basename(basename(identity.repo) === '.git' ? dirname(identity.repo) : identity.repo);
}

export async function exportRepositoryMedia(
  product: string,
  workDir: string,
  path: string,
  target: RenderTarget,
  attemptNo: unknown,
  download = fetchPublic,
): Promise<{ file: string; provenance: string }> {
  await mediaRepositoryName(workDir);
  const parts = path.split('/');
  if (parts.some((part) => !part || part.startsWith('.') || /[\\:<>"|?*\x00-\x1f]|[ .]$/.test(part)
    || /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('Use a repository-relative asset path with forward slashes.');
  }
  const mime = formats[extname(path).toLowerCase()];
  if (!mime?.startsWith(`${target.kind}/`)) throw new Error(`Choose a file extension for a ${target.kind} asset.`);
  const a = attemptNo === undefined ? bestAttempt(target) : target.attempts.find((x) => x.n === attemptNo);
  if (a?.url === undefined || a.status !== 'made' || a.wrong === undefined || a.round !== target.round) {
    throw new Error('Compare a finished attempt from this round before exporting it.');
  }
  const { url, model, prompt, projectId, quality, jobId } = a;
  if (!model || !prompt || !projectId) throw new Error('The attempt has no verified model, prompt or source folder.');
  const root = await realpath(workDir);
  const file = join(root, ...parts);
  const provenance = `${file}.media-provenance.json`;
  const parent = dirname(file);
  if (relative(parent, await realpath(parent)) !== '') throw new Error('The asset folder goes through a link.');
  const alreadyThere = async (p: string): Promise<boolean> => lstat(p).then(() => true, (e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return false;
  });
  if (await alreadyThere(file) || await alreadyThere(provenance)) throw new Error('The asset or its provenance file already exists.');

  const bytes = await resultBytes(a, mime, download);
  const metadata = { source: product, kind: target.kind, target: target.name, attempt: a.n, createdAt: a.at, model, prompt, projectId, quality, jobId };
  const temp = await mkdtemp(join(parent, '.media-export-'));
  let linked = false;
  try {
    const media = join(temp, 'media');
    const record = join(temp, 'provenance.json');
    await writeFile(media, bytes);
    await writeFile(record, JSON.stringify(metadata, null, 2) + '\n', 'utf8');
    await link(media, file);
    linked = true;
    await link(record, provenance);
  } catch (e) {
    if (linked) await rm(file);
    throw e;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return { file: relative(root, file), provenance: relative(root, provenance) };
}

async function resultBytes(a: RenderAttempt, mime: string, download: typeof fetchPublic): Promise<Buffer> {
  if (a.merged !== undefined) {
    if (mime !== 'image/png') throw new Error('The merged picture is PNG.');
    return readFile(a.merged);
  }
  const source = new URL(a.url!);
  if (source.protocol !== 'https:' || source.username || source.password || isPrivateHost(source.hostname)) {
    throw new Error('The result has no public HTTPS media URL.');
  }
  const response = await download(source, { signal: AbortSignal.timeout(120_000) });
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
  if (!response.ok || contentType !== mime) {
    await response.body?.cancel();
    throw new Error(`Expected ${mime} media from the app (HTTP ${response.status}, ${contentType ?? 'unknown format'}).`);
  }
  const bytes = await readLimitedBody(response.body, MAX_VIDEO_BYTES);
  if (bytes.length === 0 || bytes.length > MAX_VIDEO_BYTES) throw new Error('The result is empty or too large.');
  return bytes;
}
