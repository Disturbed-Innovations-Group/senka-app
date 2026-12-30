// A Playbook's form through the daemon (docs/PLAN-playbook-obrazac-i-format.md, part A).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { playbooksFile } from './playbooks.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';

const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
type Rec = Record<string, unknown>;

test('a form is saved, served, and a run without its required field opens no session', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pbform-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-pbform-work-'));
  const provider: Provider = { id: 'alpha', capabilities: ['shell', 'write'], async send() { return { text: 'ok', toolCalls: [], stop: 'end' }; } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/api/playbooks/%/form`)).status, 400);
    assert.equal((await post(`${base}/api/playbooks/store/%E0%A4/install`, {})).status, 400);
    const kind = { key: 'vrsta', label: 'Vrsta', inputType: 'select', requirement: 'required', description: 'Koja vrsta', options: ['kratki', 'dugi'] };
    const refused = await post(`${base}/api/playbooks`, { name: 'Izveštaj', workDir: work, brief: 'Napiši {{ vrsta }} izveštaj.', parameters: [{ ...kind, default: 'kratki' }] });
    assert.equal(refused.status, 400);
    assert.equal(((await refused.json()) as Rec)['field'], 'vrsta');
    const saved = (await (await post(`${base}/api/playbooks`, { name: 'Izveštaj', workDir: work, brief: 'Napiši {{ vrsta }} izveštaj.', parameters: [kind], result: { type: 'object', required: ['n'], properties: { n: { type: 'string' } } } })).json()) as { playbook: Rec };
    const id = saved.playbook['id'] as string;
    const form = (await (await fetch(`${base}/api/playbooks/${id}/form`)).json()) as Rec;
    assert.deepEqual((form['parameters'] as Rec[]).map((p) => p['key']), ['vrsta']);
    assert.ok(form['result'] !== undefined);

    const before = ((await (await fetch(`${base}/api/status`)).json()) as { sessions: unknown[] }).sessions.length;
    const missing = await post(`${base}/api/session`, { playbookId: id, goal: 'g', doneWhen: 'd' });
    assert.equal(missing.status, 400);
    assert.equal(((await missing.json()) as Rec)['field'], 'vrsta');
    assert.equal(((await (await fetch(`${base}/api/status`)).json()) as { sessions: unknown[] }).sessions.length, before, 'no session was made');

    const made = (await (await post(`${base}/api/session`, { playbookId: id, goal: 'g', doneWhen: 'd', params: { vrsta: 'dugi' } })).json()) as { id: string };
    const snap = (await (await fetch(`${base}/api/session/${made.id}`)).json()) as Rec;
    assert.deepEqual(snap['playbookParams'], { vrsta: 'dugi' });
    assert.equal(snap['playbookBrief'], 'Napiši dugi izveštaj.');
    assert.ok(snap['playbookResult'] !== undefined, 'the format is pinned on the session');

    const category = ((await (await post(`${base}/api/playbooks`, { name: 'Category', parent: id })).json()) as { playbook: Rec }).playbook;
    const cycle = await post(`${base}/api/playbooks/${id}`, { parent: category['id'] });
    assert.equal(cycle.status, 400);
    assert.match(String(((await cycle.json()) as Rec)['error']), /cycle/);

    const file = playbooksFile(stateRoot);
    const handEdited = JSON.stringify([
      { ...saved.playbook, parameters: false },
      { id: 'healthy', name: 'Independent', parent: null },
    ]);
    await writeFile(file, handEdited, 'utf8');
    const invalidForm = await fetch(`${base}/api/playbooks/${id}/form`);
    assert.equal(invalidForm.status, 409);
    assert.match(String(((await invalidForm.json()) as Rec)['error']), /Izveštaj.*parameters/);
    assert.equal((await fetch(`${base}/api/playbooks/healthy/form`)).status, 200);
    assert.equal((await fetch(`${base}/api/playbooks/missing/form`)).status, 404);
    assert.equal((await post(`${base}/api/session`, { playbookId: id, goal: 'g', doneWhen: 'd' })).status, 409);
    assert.equal((await post(`${base}/api/playbooks`, { name: 'Another' })).status, 409);
    assert.equal(await readFile(file, 'utf8'), handEdited);
  } finally {
    await close();
  }
});
