import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { creatorRoute, MOVES_FILE, watchCreator, watchSection, type CreatorDeps, type RecordRow } from './creator-routes.ts';

const OWNER = 'owner-token';
const COLLEAGUE = 'colleague-token';
const auth = { token: OWNER, people: [{ name: 'mila', hash: hashToken(COLLEAGUE) }] };
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

function fixture(creator = true) {
  const root = mkdtempSync(join(tmpdir(), 'creator-'));
  const stateRoot = join(root, 'state');
  mkdirSync(join(root, 'config'), { recursive: true });
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'web'));
  mkdirSync(stateRoot);
  writeFileSync(join(root, 'web/settings-ui.js'), "const TABS = [\n  { id: 'work' },\n];\n");
  if (creator) writeFileSync(join(root, 'config/public-copy.json'), '{}');
  writeFileSync(join(root, 'config/systems.json'), JSON.stringify({
    systems: [
      { id: 'core', ime: 'Jezgro', namena: 'TIM', kanal: 'javna kopija', src: ['core'], tabovi: ['work'], belezi: ['sessions/', 'creator-seen.json', 'creator-moves.jsonl'] },
      { id: 'keys', ime: 'Ključevi', namena: 'TIM', kanal: 'javna kopija', zakljucan: 'ostaju na računaru', src: ['keys'] },
      { id: 'brief', ime: 'Jutarnji', namena: 'KREATOR', kanal: 'nema', src: ['brief'] },
    ],
    izuzeci: [{ file: 'src/brief.ts', system: 'brief', oznaka: 'test' }],
  }));
  writeFileSync(join(root, 'src/core.ts'), "import { brief } from './brief.ts';\n");
  mkdirSync(join(stateRoot, 'sessions'));
  writeFileSync(join(stateRoot, 'odd.json'), '{}');
  const rows: RecordRow[] = [{ kind: 'skill', name: 'tone', namena: 'KREATOR' }, { kind: 'mcp', name: 'stvorio', namena: 'TIM' }];
  const calls: string[] = [];
  const why: string[] = [];
  const deps: CreatorDeps = {
    root, stateRoot,
    files: async () => ['src/core.ts', 'src/keys.ts', 'src/brief.ts', 'src/core.test.ts', 'config/systems.json'],
    inPublicCopy: (p) => p !== 'config/systems.json',
    records: async () => ({ rows, why }),
    moveRecord: async (kind, name, toTeam) => {
      calls.push(`${kind}:${name}:${toTeam}`);
      const r = rows.find((x) => x.kind === kind && x.name === name)!;
      r.namena = toTeam ? 'TIM' : 'KREATOR';
    },
    moveSystem: async (id, to, brief) => {
      calls.push(`system:${id}:${to}:${brief.includes(`"namena" of "${id}" to "${to}"`)}`);
      return 'session-1';
    },
    now: () => '2026-12-22T12:00:00.000Z',
  };
  return { deps, calls, stateRoot, rows, why };
}

const call = (deps: CreatorDeps, method: string, path: string, headers: Record<string, string>, body: Record<string, unknown> = {}, local = true) =>
  creatorRoute(deps, { method, path, auth, headers, isLocal: async () => local, body: async () => body });

test('only the strict owner, on the creator\'s own Senka, from this computer, gets the page', async () => {
  const { deps } = fixture();
  assert.equal((await call(deps, 'GET', '/api/creator', {})).status, 401, 'no credential');
  assert.equal((await call(deps, 'GET', '/api/creator', bearer(COLLEAGUE))).status, 403, 'a colleague on this Senka');
  assert.equal((await call(deps, 'GET', '/api/creator', bearer(OWNER), {}, false)).status, 403, 'not from this computer');
  assert.equal((await call(deps, 'POST', '/api/creator/move', bearer(COLLEAGUE), { kind: 'skill', name: 'tone', to: 'TIM' })).status, 403, 'a colleague cannot move');
  const copy = fixture(false);
  assert.equal((await call(copy.deps, 'GET', '/api/creator', bearer(OWNER))).status, 404, 'a colleague\'s own Senka (no public-copy config) has no page, owner or not');
  const ok = await call(deps, 'GET', '/api/creator', bearer(OWNER));
  assert.equal(ok.status, 200);
  const body = ok.body as { systems: { id: string; namena: string; files: number; marked: { other: number; code: number } }[]; waiting: string[] };
  assert.deepEqual(body.systems.map((s) => [s.id, s.namena, s.files]), [['core', 'TIM', 1], ['keys', 'TIM', 1], ['brief', 'KREATOR', 1]]);
  assert.deepEqual(body.systems[2]!.marked, { code: 1, other: 0 });
  assert.deepEqual((body.systems[2] as unknown as { markedFiles: unknown[] }).markedFiles, [{ file: 'src/brief.ts', oznaka: 'test', usedByTeam: ['core'] }], 'a marked code file says which team systems use it');
  assert.deepEqual(body.waiting, ['file config/systems.json', 'state:odd.json'], 'what has no place is shown as waiting');
});

test('a record moves at once and leaves one line in the log', async () => {
  const { deps, calls, stateRoot } = fixture();
  const r = await call(deps, 'POST', '/api/creator/move', bearer(OWNER), { kind: 'skill', name: 'tone', to: 'TIM' });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, ['skill:tone:true']);
  assert.equal((await call(deps, 'POST', '/api/creator/move', bearer(OWNER), { kind: 'skill', name: 'tone', to: 'TIM' })).status, 409, 'already there');
  const lines = readFileSync(join(stateRoot, MOVES_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [{ at: '2026-12-22T12:00:00.000Z', who: 'owner', kind: 'skill', name: 'tone', from: 'KREATOR', to: 'TIM' }]);
});

test('a whole system: preview first, a locked one refused, then a work session, waiting for ship it', async () => {
  const { deps, calls } = fixture();
  assert.equal((await call(deps, 'POST', '/api/creator/system', bearer(OWNER), { id: 'keys', to: 'KREATOR' })).status, 409, 'locked');
  const p = await call(deps, 'POST', '/api/creator/system', bearer(OWNER), { id: 'brief', to: 'TIM' });
  assert.equal(p.status, 200);
  assert.equal(calls.length, 0, 'a preview moves nothing');
  const done = await call(deps, 'POST', '/api/creator/system', bearer(OWNER), { id: 'brief', to: 'TIM', confirm: true });
  assert.equal(done.status, 200);
  assert.deepEqual(calls, ['system:brief:TIM:true']);
  const view = (await call(deps, 'GET', '/api/creator', bearer(OWNER))).body as { systems: { id: string; waitingShip: string | null }[]; moves: { session?: string }[] };
  assert.equal(view.systems.find((s) => s.id === 'brief')!.waitingShip, 'TIM', 'the registry still says KREATOR until ship it');
  assert.equal(view.moves[0]!.session, 'session-1');
});

test('a record that appears later waits for a place until it is moved or left with the creator', async () => {
  const { deps, rows } = fixture();
  const first = (await call(deps, 'GET', '/api/creator', bearer(OWNER))).body as { newRecords: RecordRow[] };
  assert.deepEqual(first.newRecords, [], 'the first look remembers everything already here');
  rows.push({ kind: 'skill', name: 'rucno-dodata', namena: 'KREATOR' });
  const w = await watchCreator(deps);
  assert.deepEqual(w.newRecords.map((r) => r.name), ['rucno-dodata']);
  const section = watchSection(w)!;
  assert.match(section, /^Waiting for a place: 3. /, 'two without a place and one new record');
  assert.ok(section.includes('- new: skill rucno-dodata'), 'the morning brief says it');
  assert.equal((await call(deps, 'POST', '/api/creator/seen', bearer(COLLEAGUE), { kind: 'skill', name: 'rucno-dodata' })).status, 403, 'only the owner gives it a place');
  assert.equal((await call(deps, 'POST', '/api/creator/seen', bearer(OWNER), { kind: 'skill', name: 'rucno-dodata' })).status, 200);
  assert.deepEqual((await watchCreator(deps)).newRecords, []);
});

test('an unread source is said, and nothing moves or counts as new on a partial read', async () => {
  const { deps, rows, why, calls } = fixture();
  why.push('team skills: offline');
  rows.push({ kind: 'skill', name: 'na-timu-ali-nepoznato', namena: 'KREATOR' });
  const w = await watchCreator(deps);
  assert.deepEqual(w.newRecords, []);
  assert.match(watchSection(w)!, /not read: team skills: offline/);
  const r = await call(deps, 'POST', '/api/creator/move', bearer(OWNER), { kind: 'skill', name: 'tone', to: 'TIM' });
  assert.equal(r.status, 503);
  assert.deepEqual(calls, []);
});
