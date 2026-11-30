import { posix } from 'node:path';

/**
 * `rel` joined under the folder's URI path, or null when it lands outside it.
 * The path comes from a model's text, so `../` must not reach the rest of the
 * disk. Backslashes count as separators: on Windows VS Code reads them so.
 */
export function insideFolder(folderPath: string, rel: string): string | null {
  const root = posix.normalize(folderPath).replace(/\/+$/, '');
  const target = posix.join(root, rel.replace(/\\/g, '/'));
  return target.startsWith(`${root}/`) ? target : null;
}
