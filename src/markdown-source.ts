import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { foldKey, underKey } from './path-key.ts';
import { looksSecret } from './policy.ts';

async function readMarkdown<T>(path: string, root: string | undefined, read: (file: FileHandle, size: number) => Promise<T>): Promise<T> {
  if (looksSecret(foldKey(path))) throw new Error('secret store');
  const target = await realpath(path);
  const key = foldKey(target);
  if (looksSecret(key)) throw new Error('secret store');
  if (root !== undefined && !underKey(foldKey(await realpath(root)), key)) throw new Error('source is outside the project');
  if (!(await stat(target)).isFile()) throw new Error('source is not a regular file');
  const file = await open(target, 'r');
  try {
    return await read(file, (await file.stat()).size);
  } finally {
    await file.close();
  }
}

export async function readMarkdownPrefix(path: string, maxBytes: number, root?: string): Promise<{ text: string; bytes: number }> {
  return readMarkdown(path, root, async (file, bytes) => {
    const buffer = Buffer.alloc(Math.min(bytes, maxBytes));
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    return { text: new StringDecoder('utf8').write(buffer.subarray(0, used)), bytes };
  });
}

export const MARKDOWN_HEADER_BYTES = 8_192;

export async function readMarkdownHeader(path: string): Promise<{ text: string; bytes: number }> {
  return readMarkdown(path, undefined, async (file, bytes) => {
    const size = Math.min(bytes, MARKDOWN_HEADER_BYTES);
    const buffer = Buffer.alloc(Math.min(size, 512));
    const decoder = new StringDecoder('utf8');
    let text = '';
    let used = 0;
    while (used < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - used), used);
      if (bytesRead === 0) break;
      used += bytesRead;
      text += decoder.write(buffer.subarray(0, bytesRead));
      if (!/^\uFEFF?---\r?\n/.test(text)) return { text: '', bytes };
      const header = /^\uFEFF?---\r?\n[\s\S]*?\n---(?=\r?\n|$)/.exec(text)?.[0];
      if (header !== undefined && (header.length < text.length || used >= bytes)) return { text: header, bytes };
    }
    if (bytes > MARKDOWN_HEADER_BYTES) throw new Error(`frontmatter exceeds ${MARKDOWN_HEADER_BYTES} bytes`);
    return { text: '', bytes };
  });
}
