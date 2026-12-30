// A Playbook's form and its result format at done (docs/PLAN-playbook-obrazac-i-format.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, resultProblemLine } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';
import { fillParameters, renderBrief, resolvePlaybook, validatePlaybookParameters, type Playbook, type PlaybookParameter } from './playbooks.ts';
import type { ResultSchema } from './playbook-result.ts';

const projekat: PlaybookParameter = { key: 'projekat', label: 'Projekat', inputType: 'select', requirement: 'required', description: 'Za koji projekat', optionsFrom: 'repos' };
const period: PlaybookParameter = { key: 'period', label: 'Period', inputType: 'string', requirement: 'optional', description: 'Opseg', default: 'poslednjih 7 dana' };
const brief = 'Izveštaj za {{ projekat }} za period {{period}}.';

test('number and boolean defaults obey the same rules at save and run time', () => {
  for (const [inputType, bad, good] of [['number', 'five', '0'], ['boolean', 'maybe', 'false']] as const) {
    const field = { ...period, inputType, default: bad };
    assert.equal(validatePlaybookParameters([field], '{{period}}').ok, false);
    assert.equal(fillParameters([field], {}).ok, false);
    assert.equal(fillParameters([field], { period: good }).ok, true);
    const valid = { ...field, default: good };
    assert.equal(validatePlaybookParameters([valid], '{{period}}').ok, true);
    assert.deepEqual(fillParameters([valid], {}), { ok: true, values: { period: good } });
  }
  assert.equal(validatePlaybookParameters([{ ...period, inputType: 'number', default: '   ' }], null).ok, false);
});

test('the form is checked at save time, field by field', () => {
  assert.equal(validatePlaybookParameters([projekat, period], brief).ok, true);
  const field = (params: unknown, b = brief) => (validatePlaybookParameters(params, b) as { field?: string }).field;
  assert.equal(field([projekat, { ...period, default: undefined }]), 'period', 'optional needs a default');
  assert.equal(field([{ ...projekat, optionsFrom: undefined, inputType: 'string', default: 'x' }, period]), 'projekat', 'required has no default');
  assert.equal(field([{ ...projekat, optionsFrom: undefined }, period]), 'projekat', 'a choice needs choices');
  assert.equal(field([projekat, period], `${brief} {{ klijent }}`), 'klijent', 'an unknown placeholder');
  assert.equal(field([projekat, period], 'Izveštaj za {{ projekat }}.'), 'period', 'a field never used');
});

test('a run fills the form: required named in words, optional defaulted, a repository must be known', () => {
  const repos = ['C:\\r\\senka', 'C:\\r\\stvorio'];
  assert.deepEqual(fillParameters([projekat, period], {}, repos), { ok: false, field: 'projekat', why: 'The field “Projekat” is required.' });
  assert.equal(fillParameters([projekat, period], { projekat: 'C:\\elsewhere' }, repos).ok, false);
  const optionalRepo = { ...projekat, requirement: 'optional' as const };
  assert.equal(validatePlaybookParameters([optionalRepo, period], brief).ok, true);
  assert.deepEqual(fillParameters([optionalRepo], {}, repos), { ok: true, values: { projekat: '' } });
  const ok = fillParameters([projekat, period], { projekat: 'C:\\r\\stvorio' }, repos);
  assert.deepEqual(ok, { ok: true, values: { projekat: 'C:\\r\\stvorio', period: 'poslednjih 7 dana' } });
  assert.equal(renderBrief(brief, ok.ok ? ok.values : {}), 'Izveštaj za C:\\r\\stvorio za period poslednjih 7 dana.');
});

test('the nearest Playbook with a form or a format wins, like a folder', () => {
  const s1: ResultSchema = { type: 'object', properties: { a: { type: 'string' } } };
  const all: Playbook[] = [
    { id: 'root', name: 'Izveštaji', parent: null, brief, parameters: [projekat, period], result: s1 },
    { id: 'mid', name: 'Nedeljni', parent: 'root' },
    { id: 'leaf', name: 'Stvorio', parent: 'mid', parameters: [period] },
    { id: 'alone', name: 'Sam', parent: null },
  ];
  assert.deepEqual(resolvePlaybook(all, 'mid')?.parameters, [projekat, period]);
  assert.deepEqual(resolvePlaybook(all, 'mid')?.result, s1);
  assert.deepEqual(resolvePlaybook(all, 'leaf')?.parameters, [period], 'its own form wins');
  assert.deepEqual(resolvePlaybook(all, 'leaf')?.result, s1, 'the format of the nearest ancestor');
  assert.deepEqual(resolvePlaybook(all, 'alone')?.parameters, []);
  assert.equal(resolvePlaybook(all, 'alone')?.result, undefined);
});

const schema: ResultSchema = {
  type: 'object',
  required: ['nalazi'],
  properties: { nalazi: { type: 'array', minItems: 1, items: { type: 'object', required: ['nalaz', 'dokaz'], properties: { nalaz: { type: 'string' }, dokaz: { type: 'string' } } } } },
};
const done = (result: unknown): Turn => ({ text: '', toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name: 'done', input: { report: 'gotovo', result } }], stop: 'tools' });
function scripted(turns: Turn[]): { provider: Provider; seen: string[] } {
  const seen: string[] = [];
  let i = 0;
  return {
    seen,
    provider: {
      id: 'fake',
      capabilities: ['shell', 'write'],
      async send(messages) {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') seen.push(String(last.content));
        const t = turns[i++];
        if (t === undefined) throw new Error('script exhausted');
        return t;
      },
    },
  };
}
const bad = { nalazi: [{ nalaz: 'a', dokaz: 'b' }, { nalaz: 'c' }] };

test('done with a missing field is sent back with its path, then accepted once it fits', async () => {
  const s = scripted([done(bad), done({ nalazi: [{ nalaz: 'a', dokaz: 'b' }] })]);
  const ctx = { workDir: await mkdtemp(join(tmpdir(), 'senka-pbf-')), scope: [], resultSchema: schema };
  const out = await runAgentLoop({ system: 'test', task: 'do it', ctx, provider: s.provider });
  assert.equal(out.status, 'done');
  assert.equal(s.seen.filter((m) => m.includes('missing field "nalazi[1].dokaz"')).length, 1);
  assert.deepEqual(out.result, { nalazi: [{ nalaz: 'a', dokaz: 'b' }] });
  assert.equal(out.resultProblem, undefined);
});

test('after two send-backs the result is accepted, marked incomplete with the field', async () => {
  const s = scripted([done(bad), done(bad), done(bad)]);
  const ctx = { workDir: await mkdtemp(join(tmpdir(), 'senka-pbf-')), scope: [], resultSchema: schema };
  const out = await runAgentLoop({ system: 'test', task: 'do it', ctx, provider: s.provider });
  assert.equal(s.seen.filter((m) => m.startsWith('NOT DONE. Your result')).length, 2, 'exactly two send-backs');
  assert.equal(out.resultProblem?.path, 'nalazi[1].dokaz');
  assert.match(out.report ?? '', /The result is not complete:.* the field “dokaz” is missing in nalazi 2/);
  assert.equal(resultProblemLine('nalazi', true), '**Rezultat nije potpun:** nedostaje polje „nalazi".');
});

test('the panel asks for the form before a run and shows a refused field under it', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(app, /if \(playbookHasForm\(playbookId\)\) \{\s*host\.api\(`\/api\/playbooks\/\$\{encodeURIComponent\(playbookId\)\}\/form`\)/);
  assert.match(app, /tr\('This field is required\.', 'Ovo polje je obavezno\.'\)/);
  assert.match(app, /\.\.\.\(params \? \{ params \} : \{\}\)/);
  assert.match(html, /typeof body\.field === 'string' \? \{ field: body\.field \}/);
});

test('leaving a loading Playbook form lets the next one open without painting the old form', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const begin = app.indexOf('  function openPlaybookRow(');
  const end = app.indexOf('  function newSession(', begin);
  assert.ok(begin >= 0 && end > begin);
  const shown: string[] = [];
  const pending: { resolve: (form: unknown) => void; reject: (error: Error) => void }[] = [];
  const warnings: unknown[][] = [];
  const run = new Function('pending', 'shown', 'warnings', `
    let openSeq = 0, playbookOpening = null, sessionInFlight, empty;
    const state = { playbooks: [] };
    const pickedRepo = () => '.';
    const renderBrowserBtn = () => {}, working = () => {}, clearPlans = () => {}, turn = () => {};
    const playbookHasForm = () => true;
    const log = { replaceChildren() { shown.length = 0; }, append(form) { shown.push(form.id); } };
    const playbookForm = (id) => ({ id, querySelector: () => null });
    const console = { warn: (...args) => warnings.push(args) };
    const host = { api: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
    ${app.slice(begin, end)}
    return { openPlaybookRow, leave: () => ++openSeq };
  `)(pending, shown, warnings);
  run.openPlaybookRow('old');
  run.openPlaybookRow('duplicate');
  assert.equal(pending.length, 1);
  run.leave();
  run.openPlaybookRow('current');
  assert.equal(pending.length, 2);
  pending[0]!.resolve({});
  pending[1]!.resolve({});
  await Promise.resolve();
  assert.deepEqual(shown, ['current']);

  run.leave();
  run.openPlaybookRow('failed');
  run.leave();
  run.openPlaybookRow('final');
  pending[2]!.reject(new Error('request failed'));
  pending[3]!.resolve({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(shown, ['final']);
  assert.equal(warnings[0]?.[1], 'failed');
});

test('a session with no format finishes as before', async () => {
  const s = scripted([done(undefined)]);
  const out = await runAgentLoop({ system: 'test', task: 'do it', ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-pbf-')), scope: [] }, provider: s.provider });
  assert.equal(out.status, 'done');
  assert.equal(s.seen.length, 0);
});
