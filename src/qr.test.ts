import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { qrMatrix, qrSvg } from './qr.ts';

const URL_ = 'https://senka.example.com/phone#0b5d6a3e-1c2f-4a7b-9d8e-123456789abc.ABCD2345';

test('the QR code has the standard’s fixed parts, grows with the text, and says when a text does not fit', () => {
  for (const [bytes, version] of [[14, 1], [15, 2], [26, 2], [84, 5], [85, 6], [122, 7], [213, 10]] as const) {
    const m = qrMatrix('a'.repeat(bytes));
    assert.equal(m.length, 17 + 4 * version, `${bytes} bytes`);
    const n = m.length;
    for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
      const eye = m.slice(r, r + 7).map((row) => row.slice(c, c + 7).map((v) => (v ? '#' : '.')).join(''));
      assert.deepEqual(eye, ['#######', '#.....#', '#.###.#', '#.###.#', '#.###.#', '#.....#', '#######']);
    }
    assert.ok(m[n - 8]![8], 'the module that is always dark');
  }
  assert.throws(() => qrMatrix('a'.repeat(214)), /too long/);
  assert.match(qrSvg(URL_), /^<svg [^>]*viewBox="0 0 45 45"/, '37 squares and four empty ones on each side');
});

// Read back by a real scanner library when it was written (2026-12-29, every size above); this keeps it from changing unseen.
test('the code for a phone address is the one a scanner read', () => {
  assert.equal(createHash('sha256').update(qrMatrix(URL_).map((r) => r.map(Number).join('')).join('\n')).digest('hex'), 'af96c822b03fcdf89026f64637971d8817d927a58b64b166d4a716875acfabf3');
});
