import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Record_ } from './state.ts';
import { MIRROR_MAX_MESSAGES, folderOf, mirrorId, planAppMirror } from './app-mirror.ts';

const APP = { server: 'stvorio', product: 'Stvorio' };
const LONG = 'Shot 1: wide establishing, dawn fog over the harbour.\nCamera: slow dolly in, 35mm.\n\n\n[LIGHTING]\nLighting: low warm key, cold rim.\n  trailing spaces stay  ';

const records = (): Record_[] => [
  { t: 'user', at: '2026-11-07T10:00:00.000Z', text: 'napravi video luke u zoru' },
  { t: 'assistant', at: '2026-11-07T10:00:01.000Z', provider: 'claude', text: 'Šaljem Stvoriju.' },
  { t: 'tool', at: '2026-11-07T10:00:02.000Z', provider: 'claude', name: 'mcp__stvorio__list_models', input: {}, callId: 'c0' },
  { t: 'result', at: '2026-11-07T10:00:02.500Z', ok: true, detail: '{"folder": "not this one"}', callId: 'c0' },
  { t: 'tool', at: '2026-11-07T10:00:03.000Z', provider: 'claude', name: 'mcp__stvorio__generate_video', input: { prompt: LONG, model: 'seedance-2.0-pro', duration: 5, session: 'x' }, callId: 'c1' },
  { t: 'result', at: '2026-11-07T10:00:04.000Z', ok: true, detail: '{\n  "ok": true,\n  "jobId": "j1",\n  "event": "MCP Stvorio",\n  "folder": "2026-11-07 Harbour \\"teaser\\""\n}', callId: 'c1' },
  { t: 'assistant', at: '2026-11-07T10:00:05.000Z', provider: 'claude', text: 'Poslala sam video na generisanje.' },
];

test('the person\'s message and the request with the WHOLE prompt are mirrored, into the folder the render landed in; Senka\'s own prose is not', () => {
  const plan = planAppMirror(records(), 'sess-1', APP);
  assert.ok(plan !== null);
  assert.equal(plan.generator, 'video');
  assert.equal(plan.folder, '2026-11-07 Harbour "teaser"', 'from the render\'s own answer, not an unrelated tool\'s');
  assert.deepEqual(plan.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(plan.messages[0]?.content, 'napravi video luke u zoru');
  const request = plan.messages[1]?.content ?? '';
  assert.match(request, /^Request to Stvorio: generate_video\nmodel: seedance-2\.0-pro\nduration: 5\n\nPrompt:\n/);
  assert.ok(request.endsWith(`Prompt:\n${LONG}`), 'the prompt verbatim: blank lines, brackets and trailing spaces kept');
  assert.doesNotMatch(request, /session:/);
  assert.ok(!plan.messages.some((m) => /Šaljem|Poslala/.test(m.content)), 'how Senka works is not the conversation');
});

test('a request the app did not accept (failed, or never run) is not mirrored as if it went', () => {
  const recs: Record_[] = [
    { t: 'user', at: '2026-11-10T10:00:00.000Z', text: 'pokreni draft' },
    { t: 'tool', at: '2026-11-10T10:00:01.000Z', provider: 'gpt', name: 'mcp__stvorio__generate_video', input: { prompt: 'FAILED ONE' }, callId: 'g1' },
    { t: 'result', at: '2026-11-10T10:00:02.000Z', ok: false, detail: 'ERROR: Error (provider_failed): Image generation failed. Try again.', callId: 'g1' },
    { t: 'tool', at: '2026-11-10T10:00:03.000Z', provider: 'gpt', name: 'mcp__stvorio__generate_video', input: { prompt: 'NOT RUN ONE' }, callId: 'g2' },
    { t: 'result', at: '2026-11-10T10:00:04.000Z', ok: false, detail: 'NOT RUN: the supervisor direction arrived', callId: 'g2' },
  ];
  assert.equal(planAppMirror(recs, 'sess-1', APP), null, 'nothing reached the app, so there is no folder session to write into');
  const ok = planAppMirror([...recs,
    { t: 'tool', at: '2026-11-10T10:00:05.000Z', provider: 'gpt', name: 'mcp__stvorio__generate_video', input: { prompt: 'SENT ONE' }, callId: 'g3' },
    { t: 'result', at: '2026-11-10T10:00:06.000Z', ok: true, detail: 'Submitted.\njob_id: j1\ndestination: MCP Stvorio / Shots', callId: 'g3' },
  ], 'sess-1', APP)!;
  assert.deepEqual(ok.messages.map((m) => m.content.split('\n').at(-1)), ['pokreni draft', 'SENT ONE']);
  assert.equal(ok.messages[1]?.created_at, '2026-11-10T10:00:05.000Z', 'timed by the call, as before');
  assert.equal(ok.folder, 'Shots');
});

test('ids are stable across syncs and distinct per message, so a resend writes nothing twice', () => {
  const a = planAppMirror(records(), 'sess-1', APP)!;
  const b = planAppMirror([...records(), { t: 'user', at: '2026-11-07T10:01:00.000Z', text: 'još jedan' }], 'sess-1', APP)!;
  assert.deepEqual(b.messages.slice(0, a.messages.length).map((m) => m.id), a.messages.map((m) => m.id));
  assert.equal(new Set(b.messages.map((m) => m.id)).size, b.messages.length);
  assert.notEqual(mirrorId('sess-2', 'user', 'x', 'y'), mirrorId('sess-1', 'user', 'x', 'y'));
  assert.match(a.messages[0]!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('a session that never asked the app for a render mirrors nothing; only the newest messages go', () => {
  assert.equal(planAppMirror(records().filter((r) => r.t !== 'tool'), 'sess-1', APP), null);
  const many: Record_[] = Array.from({ length: MIRROR_MAX_MESSAGES + 10 }, (_, i) => ({ t: 'user', at: `2026-11-07T09:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`, text: `m${i}` }));
  const plan = planAppMirror([...many, ...records()], 'sess-1', APP)!;
  assert.equal(plan.messages.length, MIRROR_MAX_MESSAGES);
  assert.match(plan.messages.at(-1)?.content ?? '', /^Request to Stvorio: generate_video/);
});

test('folderOf reads the folder out of a JSON answer, and nothing out of anything else', () => {
  assert.equal(folderOf('{"folder":"A"}'), 'A');
  assert.equal(folderOf('no json here'), undefined);
  assert.equal(folderOf('{"folder": ""}'), undefined);
});

test('the app\'s text answer names the folder; a folder it made and a finished result are mirrored once each; reads are not', () => {
  const url = 'https://s3.example/v/harbour.mp4';
  const done = JSON.stringify({ job_id: 'j9', status: 'completed', progress: 100, result: { wasabiUrl: url, videoUrl: url } }, null, 2);
  const recs: Record_[] = [
    { t: 'tool', at: '2026-11-10T10:00:00.000Z', provider: 'claude', name: 'mcp__stvorio__create_folder', input: { folder: 'Harbour' }, callId: 'f1' },
    { t: 'result', at: '2026-11-10T10:00:00.500Z', ok: true, detail: '{\n  "folder_id": "p1",\n  "folder": "Harbour",\n  "event": "MCP Stvorio"\n}', callId: 'f1' },
    { t: 'tool', at: '2026-11-10T10:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__generate_video', input: { prompt: 'p', model: 'm' }, callId: 'g1' },
    { t: 'result', at: '2026-11-10T10:00:02.000Z', ok: true, detail: 'Submitted. This runs in the background.\njob_id: j9\nmodel: m\ndestination: MCP Stvorio / 2026-11-05 bird-of-prey-hypergram', callId: 'g1' },
    { t: 'tool', at: '2026-11-10T10:00:03.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k1' },
    { t: 'result', at: '2026-11-10T10:00:03.500Z', ok: true, detail: '{"job_id": "j9", "status": "running"}', callId: 'k1' },
    { t: 'tool', at: '2026-11-10T10:00:04.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k2' },
    { t: 'result', at: '2026-11-10T10:00:04.500Z', ok: true, detail: done, callId: 'k2' },
    { t: 'tool', at: '2026-11-10T10:00:05.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k3' },
    { t: 'result', at: '2026-11-10T10:00:05.500Z', ok: true, detail: done, callId: 'k3' },
    { t: 'tool', at: '2026-11-10T10:00:06.000Z', provider: 'claude', name: 'mcp__stvorio__list_assets', input: {}, callId: 'l1' },
    { t: 'result', at: '2026-11-10T10:00:06.500Z', ok: true, detail: `{"assets": [{"url": "${url}"}]}`, callId: 'l1' },
  ];
  const plan = planAppMirror(recs, 'sess-1', APP)!;
  assert.equal(plan.folder, '2026-11-05 bird-of-prey-hypergram');
  assert.deepEqual(plan.messages.map((m) => m.content.split('\n')[0]), ['Folder created in Stvorio: MCP Stvorio / Harbour', 'Request to Stvorio: generate_video', 'Result from Stvorio:']);
  assert.equal(plan.messages[2]?.content, `Result from Stvorio:\n${url}`);
  assert.equal(folderOf('Image generated.\nURL: https://x/y.png\ndestination: MCP Stvorio / Shots'), 'Shots');
});

test('a render sent to a folder by id carries it; a Copilot session mirrors only what was typed in Senka, render or not', () => {
  const toFolder = planAppMirror([
    { t: 'tool', at: '2026-11-10T10:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__generate_image', input: { prompt: 'p', project_id: 'f-1' }, callId: 'g1' },
    { t: 'result', at: '2026-11-10T10:00:02.000Z', ok: true, detail: 'Image generated.', callId: 'g1' },
  ], 'sess-1', APP)!;
  assert.equal(toFolder.projectId, 'f-1');
  assert.equal(toFolder.generator, 'image');

  const chat: Record_[] = [
    { t: 'user', at: '2026-11-10T09:00:00.000Z', text: 'BRIEF', shown: 'typed in the app' },
    { t: 'assistant', at: '2026-11-10T09:00:01.000Z', provider: 'claude', text: 'answered in the panel' },
    { t: 'user', at: '2026-11-10T09:01:00.000Z', text: 'typed in Senka' },
    { t: 'assistant', at: '2026-11-10T09:01:01.000Z', provider: 'claude', text: 'Senka answers' },
  ];
  const plan = planAppMirror(chat, 'sess-1', APP, true)!;
  assert.deepEqual(plan.messages.map((m) => m.content), ['typed in Senka', 'Senka answers']);
  assert.equal(plan.generator, undefined, 'the session\'s own page decides');
  assert.equal(planAppMirror(chat, 'sess-1', APP), null, 'outside the app nothing goes before a render');
  assert.equal(planAppMirror(chat.slice(0, 2), 'sess-1', APP, true), null, 'all of it already on the site');
});
