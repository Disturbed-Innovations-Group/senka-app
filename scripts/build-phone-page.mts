/**
 * Writes the "ask from your phone" page (cloud/web/index.html) as ONE static
 * file, ready for the team web host (pages-online):
 *
 *   node --experimental-strip-types scripts/build-phone-page.mts <out.html>
 *
 * Why it exists (2026-10-14): the page used to be served only by the cloud
 * worker on Fly. The worker moved to a private server, and the page went dark
 * with it -- though it never needed the worker: it talks to the board alone.
 * The board address and key are the PUBLIC ones (src/cloud.ts DEFAULT_CLOUD);
 * the policy is the worker's own (PAGE_CSP), as a meta tag.
 */
import { writeFile } from 'node:fs/promises';

import { DEFAULT_CLOUD } from '../src/cloud.ts';
import { renderStaticPage } from '../src/cloud-worker.ts';

const out = process.argv[2];
if (!out) {
  console.error('usage: build-phone-page.mts <out.html>');
  process.exit(2);
}
if (DEFAULT_CLOUD === null) {
  console.error('no default Senka Cloud is configured in src/cloud.ts');
  process.exit(2);
}
const html = await renderStaticPage(DEFAULT_CLOUD.url, DEFAULT_CLOUD.key);
await writeFile(out, html, 'utf8');
console.log(`wrote ${out} (${Buffer.byteLength(html)} bytes) for ${DEFAULT_CLOUD.url}`);
