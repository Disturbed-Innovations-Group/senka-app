import { test } from 'node:test';
import assert from 'node:assert/strict';
import { falseReadOnlyClaim } from './read-only-claim.ts';

test('a read-only claim with nothing refused is caught, a real refusal or a quote is not', () => {
  const said = 'Popravka je blokirana jer ova sesija ima dozvolu samo za čitanje izvornog koda.';
  assert.ok(falseReadOnlyClaim(said, []) !== null);
  assert.ok(falseReadOnlyClaim('U ovoj sesiji imam pristup fajlovima samo za čitanje.', [{ role: 'tool', content: 'edited a.ts', toolCallId: '1' }]) !== null);
  assert.equal(falseReadOnlyClaim(said, [{ role: 'tool', content: 'ERROR: Refused by policy: write outside the session folder', toolCallId: '1' }]), null);
  assert.equal(falseReadOnlyClaim('Radnik ti kaže da je sesija „samo za čitanje“, a nije.', []), null);
  assert.equal(falseReadOnlyClaim('Promenila sam dva fajla i testovi prolaze.', []), null);
});
