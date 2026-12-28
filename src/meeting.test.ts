/**
 * Meeting recording (src/meeting.ts). What must hold: audio is on the disk
 * before any transcription; a failed transcription keeps the audio and says
 * the gap; finish retries once and builds the worker's task without calling
 * a model; the 2 h limit; discard removes this recording and nothing else.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maskSecrets, Meetings, MAX_ACTIVE_SEC, MeetingError } from './meeting.ts';

const at = new Date(2026, 11, 3, 14, 5, 9);
const dir = () => mkdtemp(join(tmpdir(), 'senka-meeting-'));

test('audio is appended to one webm before anything is transcribed, and segments read in order', async () => {
  const d = await dir();
  let calls = 0;
  const m = new Meetings(async (audio) => {
    calls++;
    return { text: `rekao ${audio.toString()}` };
  });
  const { id, base } = await m.start(d, 's1', 'samo mikrofon', at);
  assert.equal(base, `meeting-140509-${id}`);
  await m.appendAudio(id, 's1', Buffer.from('AA'));
  await m.appendAudio(id, 's1', Buffer.from('BB'));
  assert.equal(calls, 0, 'the whole-meeting slices never go to a model');
  assert.equal((await readFile(join(d, `${base}.webm`))).toString(), 'AABB');

  await m.addSegment(id, 's1', 1, 120, 'audio/webm', Buffer.from('drugi'));
  await m.addSegment(id, 's1', 0, 0, 'audio/webm', Buffer.from('prvi'));
  const t = await readFile(join(d, `${base}-transcript.md`), 'utf8');
  assert.ok(t.indexOf('[00:00] rekao prvi') < t.indexOf('[02:00] rekao drugi'), t);
  assert.deepEqual(await readdir(join(d, base)), [], 'a transcribed segment file is removed');
});

test('mute ignores late text, keeps the recording and does not retry transcription at finish', async () => {
  const d = await dir();
  const mute = new AbortController();
  let calls = 0;
  const m = new Meetings(async (_audio, _mime, signal) => {
    calls++;
    assert.equal(signal, mute.signal);
    mute.abort();
    return { text: 'zakasneli tekst' };
  });
  const { id } = await m.start(d, 's1', 'mic', at);
  const bytes = Buffer.from('test');
  await m.appendAudio(id, 's1', bytes);
  const part = await m.addSegment(id, 's1', 0, 0, 'audio/webm', bytes, mute.signal);
  assert.equal(part.text, null);
  const result = await m.finish(id, 's1', false);
  assert.equal(calls, 1);
  assert.equal(result.missing, 1);
  assert.doesNotMatch(await readFile(result.transcript, 'utf8'), /zakasneli tekst/);
  assert.deepEqual(await readFile(result.audio), bytes);
});

test('mute during finish cancels a retry without losing the summary or starting the next retry', async () => {
  const d = await dir();
  let calls = 0;
  let cancelled = false;
  const m = new Meetings(async (_audio, _mime, signal) => {
    if (++calls <= 2) throw new Error('offline');
    m.mute(id, 's1');
    cancelled = signal?.aborted === true;
    return { text: 'late' };
  });
  const { id } = await m.start(d, 's1', 'mic', at);
  for (const i of [0, 1]) await m.addSegment(id, 's1', i, i, 'audio/webm', Buffer.from('test'));
  assert.throws(() => m.mute(id, 'other'), /no such recording/);
  const done = await m.finish(id, 's1');
  assert.equal(calls, 3);
  assert.equal(cancelled, true);
  assert.equal(done.missing, 2);
  assert.match(done.task, /meeting summary/);
});

test('two recordings started together keep separate audio and transcripts', async () => {
  const d = await dir();
  const meetings = new Meetings(async (audio) => ({ text: audio.toString() }));
  const records = await Promise.all(['first', 'second'].map(async (text) => {
    const { id, base } = await meetings.start(d, 's1', text, at);
    await meetings.appendAudio(id, 's1', Buffer.from(text));
    await meetings.addSegment(id, 's1', 0, 0, 'audio/webm', Buffer.from(text));
    const done = await meetings.finish(id, 's1');
    assert.equal(await readFile(done.audio, 'utf8'), text);
    assert.match(await readFile(done.transcript, 'utf8'), new RegExp(text));
    return base;
  }));
  assert.notEqual(records[0], records[1]);
});

test('a failed transcription keeps the segment audio, marks the gap, and finish retries it once', async () => {
  const d = await dir();
  let fail = true;
  let fetched = false;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetched = true;
    throw new Error('no network in this test');
  }) as typeof fetch;
  try {
    const m = new Meetings(async () => {
      if (fail) throw new Error('vendor down');
      return { text: 'sada radi' };
    });
    const { id, base } = await m.start(d, 's1', 'samo mikrofon', at);
    const r = await m.addSegment(id, 's1', 0, 0, 'audio/webm', Buffer.from('zvuk'));
    assert.equal(r.text, null);
    assert.ok(existsSync(join(d, base, 'seg-000.webm')), 'the audio of a failed segment stays');
    assert.match(await readFile(join(d, `${base}-transcript.md`), 'utf8'), /\[00:00\] \(not transcribed\)/);

    fail = false;
    const done = await m.finish(id, 's1');
    assert.equal(done.missing, 0);
    assert.match(await readFile(join(d, `${base}-transcript.md`), 'utf8'), /\[00:00\] sada radi/);
    assert.ok(done.task.includes(`${base}-transcript.md`));
    assert.ok(done.task.includes(`${base}-summary.md`));
    assert.match(done.task, /action items/);
    assert.match(done.task, /Do not invent quotes/);
    assert.equal(fetched, false, 'finish calls no model of its own: the summary is the worker\'s');
    await assert.rejects(m.appendAudio(id, 's1', Buffer.from('x')), (e: unknown) => e instanceof MeetingError && e.status === 404);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('a recording stopped half way keeps what reached the disk', async () => {
  const d = await dir();
  const m = new Meetings(async (a) => ({ text: a.toString() }));
  const { id, base } = await m.start(d, 's1', 'samo mikrofon', at);
  for (let i = 0; i < 4; i++) {
    await m.appendAudio(id, 's1', Buffer.from(String(i)));
    await m.addSegment(id, 's1', i, i * 120, 'audio/webm', Buffer.from(`deo${i}`));
  }
  // No finish: the panel died. Nothing is held back in memory.
  assert.equal((await readFile(join(d, `${base}.webm`))).toString(), '0123');
  const t = await readFile(join(d, `${base}-transcript.md`), 'utf8');
  for (let i = 0; i < 4; i++) assert.match(t, new RegExp(`deo${i}`));
});

test('the 2 h limit refuses a segment past it, and another session cannot use the id', async () => {
  const d = await dir();
  const m = new Meetings(async () => ({ text: 'x' }));
  const { id } = await m.start(d, 's1', 'samo mikrofon', at);
  await assert.rejects(m.addSegment(id, 's1', 0, MAX_ACTIVE_SEC, 'audio/webm', Buffer.from('x')), (e: unknown) => e instanceof MeetingError && e.status === 409);
  await assert.rejects(m.appendAudio(id, 's2', Buffer.from('x')), (e: unknown) => e instanceof MeetingError && e.status === 404);
});

test('discard removes this recording and leaves the rest of the folder', async () => {
  const d = await dir();
  await writeFile(join(d, 'drugo.md'), 'ostaje');
  const m = new Meetings(async () => {
    throw new Error('down');
  });
  const { id, base } = await m.start(d, 's1', 'samo mikrofon', at);
  await m.appendAudio(id, 's1', Buffer.from('AA'));
  await m.addSegment(id, 's1', 0, 0, 'audio/webm', Buffer.from('x'));
  await m.discard(id, 's1');
  assert.deepEqual(await readdir(d), ['drugo.md']);
  assert.ok(!existsSync(join(d, base)));
});

test('obvious credentials read aloud are masked in the transcript', () => {
  const out = maskSecrets('ključ je sk-abcdefghijklmnopqrstu i AIzaSyA1234567890abcdefghijklmnopqrstu, Bearer abcdefghijklmnop1234');
  assert.doesNotMatch(out, /sk-abc|AIzaSy|abcdefghijklmnop1234/);
  assert.match(out, /\[hidden\]/);
});
