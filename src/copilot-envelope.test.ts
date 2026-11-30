import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('a Copilot JSON envelope becomes reply, changes and next steps -- no braces or keys', async () => {
  const source = (await readFile(new URL('../web/app.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const start = source.indexOf('  function copilotEnvelopeText(');
  assert.notEqual(start, -1);
  const fn = source.slice(start, source.indexOf('\n  }', start) + 4);
  const run = vm.runInNewContext(`${fn}; copilotEnvelopeText`) as (t: string) => string;
  const env = {
    reply: 'Prvi pasus.\n\nDrugi pasus sa @Beercanpackaging.',
    summary: 's',
    actions: [{ type: 'set_prompt', text: 'a can' }],
    followUps: ['Ispravi @tagove', 'Ukloni duple reference'],
  };
  const out = run('```json\n' + JSON.stringify(env) + '\n```');
  assert.doesNotMatch(out, /[{}]|"reply"|"followUps"/);
  assert.ok(out.includes('Prvi pasus.\n\nDrugi pasus'), 'paragraph breaks kept');
  assert.ok(out.includes('**Changes made**\n- `set_prompt`: a can'));
  assert.ok(out.includes('**Next steps**\n- Ispravi @tagove\n- Ukloni duple reference'));
  assert.equal(run('plain words'), 'plain words');
});
