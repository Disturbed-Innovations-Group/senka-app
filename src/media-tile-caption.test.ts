// The caption under a picture or clip stays short (owner, 2026-12-17). The limit
// was once lost while another line was added to the caption (ddfbe009).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p: string): Promise<string> => readFile(new URL(p, import.meta.url), 'utf8');

test('a media tile shows two lines of the prompt, the whole of it on hover and by copy', async () => {
  const css = await read('../web/app.css');
  const rule = css.match(/\.fo-tile-prompt \{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /-webkit-line-clamp:\s*2;/);
  assert.match(rule, /display:\s*-webkit-box;/);
  assert.match(rule, /overflow:\s*hidden;/);
  const js = await read('../web/app.js');
  assert.match(js, /prompt\.className = 'fo-tile-prompt';/);
  assert.match(js, /prompt\.title = m\.prompt/);
  assert.match(js, /copyText\(m\.prompt\)/);
});
