import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeHttpError, COPILOT_ACTIONS, CopilotBridge, INFLIGHT_LIVE_MAX_MS, MAX_KNOWLEDGE_CHARS, readInflight, bridgePoster, collectImages, confirmAttached, copilotActiveModel, copilotClosedModels, copilotKnowledgeModels, copilotMessage, copilotPlace, copilotSessionCandidates, copilotSessionKey, copilotSessionPlace, copilotSessionTitle, copilotSkills, copilotWorkDirParts, parseCopilotAnswer, planCopilotSession, pickAnswerText, readBridgeConfig, readLimitedBody, referenceMedia, referencesLeftOut, reviewUrl, sniffImageMime, sniffVideoMime, MAX_IMAGE_BYTES, MAX_REFERENCE_VIDEO_BYTES, type BridgeDeps, type CopilotTurn } from './copilot-bridge.ts';
import { copilotMemorySlug, isCopilotWorkDir } from './copilot-work.ts';
import { observationFrom } from './room-observer.ts';
import { roomOf, type RoomModelCard } from './copilot-room.ts';

test('a bridge request that stops answering reports its own timeout', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    await new Promise<void>((resolve) => init.signal?.addEventListener('abort', () => resolve(), { once: true }));
    throw new Error('aborted');
  });
  const post = bridgePoster({ url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } }, 25);
  await assert.rejects(post({ action: 'turn_status' }), /copilot: timed out after 25ms/);
});

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('collectImages: refine URL fetched, vision b64 decoded, every failure NAMED', async () => {
  const base = { id: 't', threadId: 'th', generator: 'image', history: [] };
  const ok = await collectImages(
    {
      ...base,
      request: {
        mode: 'refine',
        refineContext: { imageUrl: 'https://cdn.example/img.png' },
        visionContext: { b64: PNG_1PX.toString('base64'), media_type: 'image/png', label: 'canvas' },
      },
    },
    async () => ({ ok: true, status: 200, mime: 'image/png; charset=binary', bytes: PNG_1PX }),
  );
  assert.deepEqual(ok.images.map((i) => i.name), ['image-to-review', 'canvas']);
  assert.deepEqual(ok.problems, []);

  const bad = await collectImages(
    { ...base, request: { refineContext: { imageUrl: 'http://insecure.example/x.png' }, visionContext: { b64: 'aGk=', media_type: 'image/png' } } },
    async () => {
      throw new Error('must not be fetched');
    },
  );
  assert.deepEqual(bad.images, []);
  assert.equal(bad.problems.length, 2);
  assert.match(bad.problems.join(' | '), /not an https URL/);
  // "hi" labelled image/png: the BYTES decide, not the label.
  assert.match(bad.problems.join(' | '), /not a PNG, JPEG, WebP or GIF/);

  // A real PNG served as binary/octet-stream (object stores do) is accepted as PNG.
  const octet = await collectImages(
    { ...base, request: { refineContext: { imageUrl: 'https://s3.example/x' } } },
    async () => ({ ok: true, status: 200, mime: 'binary/octet-stream', bytes: PNG_1PX }),
  );
  assert.equal(octet.images[0]?.mime, 'image/png');

  const junk = await collectImages({ ...base, request: { visionContext: { b64: 'not*base64!!' } } }, async () => {
    throw new Error('unused');
  });
  assert.match(junk.problems[0] ?? '', /not valid base64/);

  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(reviewUrl('https://ik.imagekit.io/dmgbucket/a.png'), 'https://ik.imagekit.io/dmgbucket/a.png?tr=w-1568%2Cf-jpg');
  assert.equal(reviewUrl('https://cdn.example/a.png'), 'https://cdn.example/a.png');

  const down = await collectImages(
    { ...base, request: { refineContext: { imageUrl: 'https://cdn.example/gone.png' } } },
    async () => ({ ok: false, status: 404, mime: 'text/plain', bytes: Buffer.from('') }),
  );
  assert.match(down.problems[0] ?? '', /HTTP 404/);
});

test('an image stored but NOT read back is not named as attached, and the refine brief goes blind-safe', () => {
  const stored = [{ id: 'a', name: 'image-to-review' }, { id: 'b', name: 'canvas' }];
  // The loader gave back only `b` (a lock or permission on `a`).
  const c = confirmAttached(stored, new Set(['b']));
  assert.deepEqual(c.names, ['canvas']);
  assert.deepEqual(c.ids, ['b']);
  assert.match(c.problems[0] ?? '', /image-to-review was stored but could not be read back/);
  const turn: CopilotTurn = { id: 't', threadId: 'th', generator: 'image', history: [], request: { mode: 'refine', refineContext: { model: 'm' }, userMessage: 'x' } };
  const brief = copilotMessage(turn, false, { product: 'App', mcpServer: '' }, { images: c.names, problems: c.problems });
  assert.match(brief, /you could NOT see the image/);
  assert.doesNotMatch(brief, /Do what their message asks\. Write the set_prompt/);
});

test('a refine brief follows the person\'s instruction with the image as reference -- no review against the old prompt (owner 2026-09-29)', () => {
  const turn: CopilotTurn = {
    id: 't',
    threadId: 'th',
    generator: 'image',
    history: [],
    request: { mode: 'refine', userMessage: 'neka miš stoji na cirkuskoj stolici', refineContext: { model: 'nb2', promptUsed: 'mouse on the beach' } },
  };
  const m = copilotMessage(turn, false, { product: 'App', mcpServer: '' }, { images: ['image-to-review'], problems: [] });
  assert.match(m, /says in their message what they want made from it/);
  assert.match(m, /REFERENCE image/);
  assert.match(m, /Do what their message asks/);
  assert.match(m, /Do not review it against its old prompt unless they ask/);
  assert.doesNotMatch(m, /asks you to review it/);
  // The instruction itself still closes the brief.
  assert.match(m, /Message:\nneka miš stoji na cirkuskoj stolici$/);
});

test('copilotMessage: a refine turn carries the review brief, attached images, and what was NOT attached', () => {
  const turn: CopilotTurn = {
    id: 't',
    threadId: 'th',
    generator: 'image',
    history: [],
    request: { mode: 'refine', userMessage: 'why is it blurry?', refineContext: { model: 'seedream-5', promptUsed: 'a fox in snow', aspectRatio: '1:1' } },
  };
  // Without the image, the brief forbids a review instead of asking for one.
  const blind = copilotMessage(turn, false, { product: 'App', mcpServer: '' }, { images: [], problems: ['the image to review could not be fetched (HTTP 404)'] });
  assert.match(blind, /you could NOT see the image/);
  assert.match(blind, /Do NOT review or describe the image/);
  assert.doesNotMatch(blind, /Look at the image/);

  const m = copilotMessage(turn, false, { product: 'App', mcpServer: '' }, { images: ['image-to-review'], problems: ['the attached image is empty'] });
  assert.match(m, /REFINE request/);
  assert.match(m, /seedream-5 at 1:1/);
  assert.match(m, /Its prompt was: a fox in snow/);
  assert.match(m, /Attached to this message: image-to-review/);
  assert.match(m, /NOT attached: the attached image is empty/);
  assert.doesNotMatch(copilotMessage({ ...turn, request: { userMessage: 'hi' } }, false), /REFINE|Attached to this message/);
});

test('pickAnswerText: the json block wins over a later meta report (first DEV run)', () => {
  const block = 'Prompt je spreman.\n\n```json\n{"reply":"Evo prompta.","actions":[{"type":"set_prompt","text":"cat"}]}\n```';
  const meta = 'Copilot panel odgovor (bez fajlova).\n\nUrađeno:\n- potvrdio preset';
  assert.equal(pickAnswerText(['Proveravam preset.', block, meta], meta), block);
  // No block anywhere: the report, then the last thing said.
  assert.equal(pickAnswerText(['a', 'b'], 'the report'), 'the report');
  assert.equal(pickAnswerText(['a', 'b'], ''), 'b');
  assert.equal(pickAnswerText(['  '], ''), null);
});

const TURN: CopilotTurn = {
  id: 'turn-1',
  threadId: 'thread-1',
  generator: 'image',
  request: { userMessage: 'make it moodier', currentState: { prompt: 'a cat on a roof' } },
  history: [
    { role: 'user', content: 'a cat on a roof' },
    { role: 'assistant', content: 'Done: a cat on a roof at noon.' },
  ],
};

/** Fake deps: posts are recorded and answered by `reply`; timers run only when flushed. */
function fake(reply: (body: Record<string, unknown>) => Record<string, unknown>, runTurn: BridgeDeps['runTurn']) {
  const posts: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const aborted: string[] = [];
  const timers = new Map<number, () => void>();
  let next = 1;
  const deps: BridgeDeps = {
    post: async (b) => {
      posts.push(b);
      return reply(b);
    },
    runTurn,
    abortTurn: (t) => aborted.push(t.id),
    track: (w) => w(),
    log: (l) => logs.push(l),
    now: () => 0,
    setTimeout: (fn, ms) => {
      const id = next++;
      // Retry waits inside `answer` must not hang the test: run them at once.
      if (ms > 0 && ms <= 5_000) queueMicrotask(fn);
      else timers.set(id, fn);
      return id;
    },
    clearTimeout: (h) => {
      timers.delete(h as number);
    },
  };
  /** Run every parked timer once (the "still working" ticker). */
  const fire = (): void => {
    for (const [id, fn] of [...timers]) {
      timers.delete(id);
      fn();
    }
  };
  return { deps, posts, logs, timers, aborted, fire };
}

const JSON_ANSWER = [
  'Made it moodier.',
  '```json',
  '{"reply":"Moodier now: dusk, rain.","summary":"A cat on a wet roof at dusk.","actions":[{"type":"set_prompt","text":"a cat on a wet roof at dusk, rain"}],"followUps":["Add neon"]}',
  '```',
].join('\n');

test('parseCopilotAnswer takes the LAST json block; prose is the fallback reply', () => {
  const ok = parseCopilotAnswer(JSON_ANSWER);
  assert.equal(ok.note, undefined);
  assert.equal(ok.result.reply, 'Moodier now: dusk, rain.');
  assert.deepEqual(ok.result.actions, [{ type: 'set_prompt', text: 'a cat on a wet roof at dusk, rain' }]);

  // No block: the text is the reply, and the person is TOLD nothing changed.
  const none = parseCopilotAnswer('Just words, no block.');
  assert.match(none.result.reply, /^Just words, no block\./);
  assert.match(none.result.reply, /nothing in the generator was changed/);
  assert.deepEqual(none.result.actions, []);
  assert.match(none.note ?? '', /no json block/);

  // Broken block: the prose before it, never the broken json itself.
  const broken = parseCopilotAnswer('Here.\n```json\n{"reply": oops}\n```');
  assert.match(broken.result.reply, /^Here\./);
  assert.doesNotMatch(broken.result.reply, /oops/);
  assert.match(broken.note ?? '', /did not parse/);
});

test('a BARE answer object (no fence) is the answer, not a reply showing raw JSON (live 2026-09-28)', () => {
  const bare = '{"reply": "Dodao sam maglu.", "summary": "Magla u pozadini.", "actions": [{"type": "set_prompt", "text": "mouse, beach, fog"}], "followUps": ["Jače"]}';
  const got = parseCopilotAnswer(`\n${bare}\n`);
  assert.equal(got.note, undefined);
  assert.equal(got.result.reply, 'Dodao sam maglu.');
  assert.deepEqual(got.result.actions, [{ type: 'set_prompt', text: 'mouse, beach, fog' }]);
  assert.deepEqual(got.result.followUps, ['Jače']);
  // And it is picked over a later meta report, like a fenced block.
  assert.equal(pickAnswerText([bare], 'Odgovoreno korisniku.'), bare);
  // Control: JSON that is not an answer object stays plain text with the note.
  for (const notAnswer of ['{"summary": "no reply field"}', '[1, 2]', '{"reply": ""}']) {
    const r = parseCopilotAnswer(notAnswer);
    assert.match(r.note ?? '', /no json block/, notAnswer);
    assert.deepEqual(r.result.actions, []);
  }
});

test('the answer object is found with a HALF fence, after prose, and with braces inside strings (live 2026-09-29)', () => {
  const obj = '{"reply": "Postavio sam scenu.", "actions": [{"type": "set_prompt", "text": "mouse on a circus chair {ringmaster hat}, 85mm"}], "followUps": ["Jače"]}';
  const shapes: Record<string, string> = {
    // Exactly what the live turn wrote: the object, then a lone closing fence.
    'lone closing fence': `${obj}\n\`\`\``,
    'lone opening fence': `\`\`\`json\n${obj}`,
    'prose before': `Evo:\n\n${obj}`,
    'prose after': `${obj}\n\nJavi ako treba još.`,
  };
  for (const [name, text] of Object.entries(shapes)) {
    const got = parseCopilotAnswer(text);
    assert.equal(got.note, undefined, name);
    assert.equal(got.result.reply, 'Postavio sam scenu.', name);
    assert.deepEqual(got.result.actions, [{ type: 'set_prompt', text: 'mouse on a circus chair {ringmaster hat}, 85mm' }], name);
    assert.equal(pickAnswerText([text], 'meta report'), text, `${name}: picked over the report`);
  }
  // The LAST answer object wins when there are two.
  const two = `${obj}\n\n{"reply": "Druga verzija.", "actions": []}`;
  assert.equal(parseCopilotAnswer(two).result.reply, 'Druga verzija.');
  // A stray `{` (and quote) in the prose BEFORE the answer does not hide it.
  for (const lead of ['Koristi { za grupu.\n\n', 'Znak { i "navodnik\n\n']) {
    const got = parseCopilotAnswer(`${lead}${obj}\n\`\`\``);
    assert.equal(got.note, undefined, lead);
    assert.equal(got.result.actions.length, 1, lead);
  }
  // Control: prose with a non-answer object stays plain, with the note.
  const plain = parseCopilotAnswer('Settings were {"aspect": "4:3"} before.');
  assert.match(plain.note ?? '', /no json block/);
  assert.deepEqual(plain.result.actions, []);
});

test('a BROKEN answer block never lets an earlier object (the brief\'s example) stand in for it', () => {
  // The model echoes the format example, then writes the real block with a trailing comma.
  const text = [
    'Format: {"reply": "markdown shown in the chat", "actions":[{"type":"set_prompt","text":"..."}]}',
    '```json',
    '{"reply": "Postavio sam.", "actions": [{"type": "set_prompt", "text": "mouse, circus"}],}',
    '```',
  ].join('\n');
  const got = parseCopilotAnswer(text);
  assert.deepEqual(got.result.actions, [], 'no placeholder action applied');
  // The prose before the block is shown as before; the person is told nothing changed.
  assert.match(got.result.reply, /nothing in the generator was changed/);
  assert.match(got.note ?? '', /did not parse/);
});

test('an answer object that is there but invalid says "did not parse", not "no json block"', () => {
  const got = parseCopilotAnswer('{"reply": "line one\nline two", "actions": []}\n```');
  assert.match(got.note ?? '', /answer object did not parse/);
  assert.deepEqual(got.result.actions, []);
});

test('an answer wrapped whole in {"text": ...} is unwrapped -- actions kept (live 2026-09-29)', () => {
  const inner = [
    'Napomena: koristiću opis u tekstu promta. Postavio sam scenu.',
    '',
    '```json',
    '{"reply": "Postavio sam scenu: isti miš iz #image1 na cirkuskoj stolici.", "summary": "Miš na stolici.", "actions": [{"type": "set_prompt", "text": "The mouse from #image1 standing on a circus chair"}, {"type": "set_lens", "name": "85mm Portrait"}], "followUps": ["Imaš li sliku stolice?"]}',
    '```',
  ].join('\n');
  const envelope = JSON.stringify({ text: inner });
  const got = parseCopilotAnswer(envelope);
  assert.equal(got.note, undefined);
  assert.equal(got.result.reply, 'Postavio sam scenu: isti miš iz #image1 na cirkuskoj stolici.');
  assert.deepEqual(got.result.actions.map((a) => (a as { type: string }).type), ['set_prompt', 'set_lens']);
  // Picked as the answer text over a meta report.
  assert.equal(pickAnswerText([envelope], 'Odgovoreno.'), envelope);
  // Controls: a real answer object is never taken apart; a text-only envelope stays plain with the note.
  assert.equal(parseCopilotAnswer('{"reply": "Da.", "text": "x"}').result.reply, 'Da.');
  const plain = parseCopilotAnswer('{"text": "samo tekst bez bloka"}');
  assert.match(plain.note ?? '', /no json block/);
  assert.match(plain.result.reply, /^samo tekst bez bloka/);
});

test('the image brief lists the references as #imageN / @Name tags and asks to cite every one', () => {
  const base: CopilotTurn = { id: 't', threadId: 'th', generator: 'image', history: [], request: { userMessage: 'stavi ga na stolicu' } };
  const withRefs = copilotMessage(
    { ...base, request: { ...base.request, currentState: { attachedReferenceImages: ['https://x.test/a.png', { url: 'https://x.test/b.png', role: 'style' }], selectedElements: [{ name: 'Circus Chair' }] } } },
    false,
    { product: 'App', mcpServer: '' },
  );
  assert.match(withRefs, /- #image1 -> reference image 1 \(https:\/\/x\.test\/a\.png\)/);
  assert.match(withRefs, /- #image2 -> reference image 2/);
  assert.match(withRefs, /- @CircusChair -> saved element "Circus Chair"/);
  assert.match(withRefs, /Cite EVERY one of #image1, #image2, @CircusChair/);
  // No references: told to write no tags at all.
  assert.match(copilotMessage({ ...base, request: { ...base.request, currentState: {} } }, false), /References: none in the generator/);
  // Control: the video generator gets no image-tag block (its frames use other tags).
  assert.doesNotMatch(copilotMessage({ ...base, generator: 'video', request: { ...base.request, currentState: { attachedReferenceImages: ['https://x.test/a.png'] } } }, false), /#image1/);
});

/** An in-memory in-flight record, with every save seen. */
function memoryInflight(start: string | null, heldByLivePid?: number) {
  let v = start;
  const saves: (string | null)[] = [];
  return {
    saves,
    get: () => v,
    store: {
      load: async () => (v === null ? null : { turnId: v, ...(heldByLivePid !== undefined ? { heldByLivePid } : {}) }),
      save: async (id: string | null) => {
        saves.push(id);
        v = id;
      },
    },
  };
}

test('a turn is recorded in flight while answered and cleared after', async () => {
  const mem = memoryInflight(null);
  let seenDuring: string | null = null;
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async () => {
      seenDuring = mem.get();
      return JSON_ANSWER;
    },
  );
  await new CopilotBridge({ ...f.deps, inflight: mem.store }, 'Senka').tick();
  assert.equal(seenDuring, TURN.id);
  assert.equal(mem.get(), null);
  assert.deepEqual(mem.saves, [TURN.id, null]);
});

test('a turn left in flight by a dead process is FAILED on the next start, before any claim', async () => {
  const mem = memoryInflight('turn-cut-off');
  const f = fake((b) => (b['action'] === 'claim' ? { turn: null } : { ok: true }), async () => JSON_ANSWER);
  await new CopilotBridge({ ...f.deps, inflight: mem.store }, 'Senka').tick();
  assert.deepEqual(f.posts.map((p) => p['action']), ['heartbeat', 'fail', 'claim']);
  assert.equal(f.posts[1]?.['turnId'], 'turn-cut-off');
  assert.match(String(f.posts[1]?.['error']), /restarted/);
  assert.equal(mem.get(), null);
  assert.ok(f.logs.some((l) => /cut off by a restart/.test(l)));
});

test('an orphan that cannot be reported stays on disk for the next start; checked only once per run', async () => {
  const mem = memoryInflight('turn-cut-off');
  let failDown = true;
  const f = fake((b) => {
    if (b['action'] === 'fail' && failDown) throw new Error('network down');
    return b['action'] === 'claim' ? { turn: null } : { ok: true };
  }, async () => JSON_ANSWER);
  const bridge = new CopilotBridge({ ...f.deps, inflight: mem.store }, 'Senka');
  await bridge.tick();
  assert.equal(mem.get(), 'turn-cut-off');
  assert.ok(f.logs.some((l) => /will retry on the next start/.test(l)));
  failDown = false;
  await bridge.tick();
  // Not retried inside the same run: one fail post in total.
  assert.equal(f.posts.filter((p) => p['action'] === 'fail').length, 1);
});

test('a turn recorded by a process that is STILL RUNNING is not failed (second daemon beside a live one)', async () => {
  const mem = memoryInflight('turn-live-elsewhere', 4242);
  const f = fake((b) => (b['action'] === 'claim' ? { turn: null } : { ok: true }), async () => JSON_ANSWER);
  await new CopilotBridge({ ...f.deps, inflight: mem.store }, 'Senka').tick();
  assert.ok(!f.posts.some((p) => p['action'] === 'fail'), 'no fail posted');
  assert.equal(mem.get(), 'turn-live-elsewhere', 'its record is left alone');
  assert.ok(f.logs.some((l) => /process 4242, which is still running/.test(l)));
});

test('readInflight: a live pid holds the turn only while the record is recent (pid reuse)', () => {
  const now = 10 * 60_000;
  const alive = () => true;
  const ctx = { now, selfPid: 1, alive };
  // Recent + another live process: held, not failed.
  assert.deepEqual(readInflight({ turnId: 't', pid: 7, at: now - 60_000 }, ctx), { turnId: 't', heldByLivePid: 7 });
  // Same live pid but the record is older than the bound: a recycled pid -> orphan, failed.
  assert.deepEqual(readInflight({ turnId: 't', pid: 7, at: now - INFLIGHT_LIVE_MAX_MS - 1 }, ctx), { turnId: 't' });
  // Dead pid, own pid, or no pid/time (older record): orphan.
  assert.deepEqual(readInflight({ turnId: 't', pid: 7, at: now }, { ...ctx, alive: () => false }), { turnId: 't' });
  assert.deepEqual(readInflight({ turnId: 't', pid: 1, at: now }, ctx), { turnId: 't' });
  assert.deepEqual(readInflight({ turnId: 't' }, ctx), { turnId: 't' });
  // Nothing recorded.
  assert.equal(readInflight({ turnId: null }, ctx), null);
  assert.equal(readInflight({}, ctx), null);
});

test('a waited restart tells the panel how long, and the panel ADDS it to its 90 s wait', async () => {
  const { readFile } = await import('node:fs/promises');
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  const app = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  const cap = Number(daemon.match(/const COPILOT_RESTART_WAIT_MS = ([\d_]+);/)?.[1]?.replace(/_/g, ''));
  assert.ok(cap > 0 && cap <= 120_000, `cap ${cap}`);
  assert.match(daemon, /waitingForMs: COPILOT_RESTART_WAIT_MS/);
  assert.match(app, /r\.waitingForMs/);
  assert.match(app, /const until = Date\.now\(\) \+ 90_000 \+ extraMs;/);
});

test('an unreadable in-flight record is said and removed, never fails a turn', async () => {
  const saves: (string | null)[] = [];
  const store = {
    load: async (): Promise<never> => {
      throw new SyntaxError('Unexpected end of JSON input');
    },
    save: async (id: string | null) => {
      saves.push(id);
    },
  };
  const f = fake((b) => (b['action'] === 'claim' ? { turn: null } : { ok: true }), async () => JSON_ANSWER);
  await new CopilotBridge({ ...f.deps, inflight: store }, 'Senka').tick();
  assert.ok(!f.posts.some((p) => p['action'] === 'fail'));
  assert.deepEqual(saves, [null]);
  assert.ok(f.logs.some((l) => /unreadable.*removed/.test(l)));
});

test('the bridge is NOT idle while a claim request is in flight; stopClaiming keeps the heartbeat', async () => {
  let releaseClaim: (v: Record<string, unknown>) => void = () => undefined;
  const f = fake(() => ({ ok: true }), async () => JSON_ANSWER);
  const deps: BridgeDeps = {
    ...f.deps,
    post: async (b) => {
      f.posts.push(b);
      if (b['action'] === 'claim') return new Promise((res) => (releaseClaim = res));
      return { ok: true };
    },
  };
  const bridge = new CopilotBridge(deps, 'Senka');
  assert.equal(bridge.idle, true);
  const round = bridge.tick();
  // Let the heartbeat resolve and the claim go out.
  await new Promise((r) => setImmediate(r));
  assert.equal(f.posts.at(-1)?.['action'], 'claim');
  assert.equal(bridge.idle, false, 'a claim in flight is not idle');
  bridge.stopClaiming();
  releaseClaim({ turn: null });
  await round;
  assert.equal(bridge.idle, true);
  // No further claim once stopped, but a heartbeat still goes out.
  const before = f.posts.length;
  assert.equal(await bridge.tick(), 2_000);
  assert.equal(f.posts.length, before, 'tick after stopClaiming sends nothing');
  await bridge.beat();
  assert.equal(f.posts.at(-1)?.['action'], 'heartbeat');
});

test('a spoken image order carries only the approved task into the Stvorio brief, without private lines or an unreadable reference', () => {
  const request = { mode: 'refine', userMessage: 'Pripremi varijantu kuće', refineContext: { model: 'nb3' } };
  const work = { ...TURN, request, transcript: 'Privatni deo razgovora' };
  const refs = confirmAttached([{ id: 'house', name: 'image-to-review' }], new Set<string>());
  const brief = copilotMessage(work, false, { product: 'Stvorio', mcpServer: 'stvorio' }, { images: refs.names, problems: refs.problems });
  assert.match(brief, /Pripremi varijantu kuće/);
  assert.match(brief, /you could NOT see the image/);
  assert.doesNotMatch(brief, /Privatni deo razgovora/);
});

test('copilotMessage carries the state, the message, and history only on a new session', () => {
  const first = copilotMessage(TURN, true, { product: 'Stvorio', mcpServer: 'stvorio' });
  assert.match(first, /image generator/);
  assert.match(first, /a cat on a roof/);
  assert.match(first, /Earlier in this chat:/);
  assert.match(first, /Message:\nmake it moodier$/);
  assert.doesNotMatch(copilotMessage(TURN, false), /Earlier in this chat:/);
});

test('place: one session per app session (thread), named by generator and topic, filed under event and folder', () => {
  const F = '11111111-2222-3333-4444-555555555555';
  const E = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const at = (place: unknown, threadId = 'th1', generator = 'image'): CopilotTurn => ({ ...TURN, threadId, generator, place });
  const placed = { eventId: E, eventTitle: 'Nike  Launch', folderId: F, folderTitle: 'Hero Video ščć' };
  // Two generators of the same folder are two sessions (owner, 2026-11-08).
  assert.equal(copilotSessionKey(at(placed, 'th1', 'image')), 'th1');
  assert.equal(copilotSessionKey(at(placed, 'th2', 'video')), 'th2');
  assert.equal(copilotSessionTitle(at(placed, 'th2', 'video'), 'Stvorio'), 'Video · make it moodier');
  assert.equal(copilotSessionTitle({ ...at(placed, 'th2', 'video'), threadTitle: ' Moj  folder ' }, 'Stvorio'), 'Moj folder');
  assert.equal(copilotSessionTitle({ ...at(placed, 'th3', 'model'), request: { userMessage: '  ' } }, 'Stvorio'), '3D · Hero Video ščć');
  assert.deepEqual(copilotSessionPlace(at(placed, 'th2', 'video'), false), { event: 'Nike Launch', folder: 'Hero Video ščć', generator: 'video', threadId: 'th2', folderId: '11111111-2222-3333-4444-555555555555' });
  assert.deepEqual(copilotSessionPlace(at(placed), true)?.shared, true);
  assert.deepEqual(copilotWorkDirParts(at(placed)), ['copilot-work', 'nike-launch-aaaaaaaa', 'hero-video-scc-11111111']);
  // A folder outside an event.
  const loose = { eventId: null, eventTitle: null, folderId: F, folderTitle: 'Loose' };
  assert.equal(copilotSessionPlace(at(loose), false)?.event, null);
  assert.deepEqual(copilotWorkDirParts(at(loose)), ['copilot-work', 'no-event', 'loose-11111111']);
  // No place, or a malformed one -> still one session per thread, the old name, no place.
  for (const bad of [undefined, null, 'x', {}, { folderId: '../../etc' }, { folderId: 42, folderTitle: 'x' }]) {
    assert.equal(copilotPlace(at(bad)), null);
    assert.equal(copilotSessionKey(at(bad, 'th9')), 'th9');
    assert.equal(copilotSessionTitle(at(bad, 'th9', 'video'), 'Stvorio'), 'Stvorio Copilot · video');
    assert.equal(copilotSessionPlace(at(bad), false), null);
    assert.deepEqual(copilotWorkDirParts(at(bad)), ['copilot-work']);
  }
  // An event title without a valid event id is not shown.
  assert.equal(copilotPlace(at({ ...placed, eventId: 'nope' }))?.eventTitle, null);
  // The brief says which generator's session of which folder this is.
  assert.match(copilotMessage(at(placed), false), /This is the image session of the folder "Hero Video ščć" in the event "Nike Launch"\./);
  assert.doesNotMatch(copilotMessage(at(undefined), false), /This is the .* session of the folder/);
});

test('planCopilotSession: one session per thread; a thread of an old folder session keeps it; clear chat opens a new one', () => {
  const t = (threadId: string, history: CopilotTurn['history'] = [{ role: 'user', content: 'x' }]): CopilotTurn => ({ ...TURN, threadId, history });
  const alive = (...ids: string[]) => new Map(ids.map((id) => [id, { hasUserTurns: true }]));

  // A new thread: a new session, its history sent once.
  assert.deepEqual(planCopilotSession({}, t('th1'), alive()), { key: 'th1', sessionId: null, first: true, shared: false });
  // The same thread again: its session, no history.
  assert.deepEqual(planCopilotSession({ th1: 'S1' }, t('th1'), alive('S1')), { key: 'th1', sessionId: 'S1', first: false, shared: false });
  // Another generator's thread of the same folder never joins it.
  assert.deepEqual(planCopilotSession({ th1: 'S1' }, t('th2'), alive('S1')), { key: 'th2', sessionId: null, first: true, shared: false });
  // A thread that lived in a folder session before 2026-11-08 keeps that session, marked shared.
  const old = { 'folder:F': 'FS', 'thread:th1': 'FS', 'thread:th2': 'FS' };
  assert.deepEqual(planCopilotSession(old, t('th1'), alive('FS')), { key: 'th1', sessionId: 'FS', first: false, shared: true });
  // ...but a NEW thread of that folder (a split-off video session, "+") gets its own.
  assert.deepEqual(planCopilotSession(old, t('th3'), alive('FS')), { key: 'th3', sessionId: null, first: true, shared: false });
  // Its own entry wins over an old mark once it has one.
  assert.deepEqual(planCopilotSession({ ...old, th1: 'S1' }, t('th1'), alive('FS', 'S1')), { key: 'th1', sessionId: 'S1', first: false, shared: false });
  // Clear chat (empty history on a session with turns): a new session.
  assert.equal(planCopilotSession({ th1: 'S1' }, t('th1', []), alive('S1')).sessionId, null);
  // A session that is gone: a new one, history again.
  assert.deepEqual(planCopilotSession({ th1: 'S1' }, t('th1'), alive()), { key: 'th1', sessionId: null, first: true, shared: false });
  // The caller loads exactly these.
  assert.deepEqual(copilotSessionCandidates({ ...old, th1: 'S1' }, t('th1')), ['S1', 'FS']);
});

test('a changed app session/opened revision refreshes the rail once, without manual refresh', async () => {
  let claims = 0;
  let changed = 0;
  const f = fake((b) => {
    if (b['action'] !== 'claim') return { ok: true };
    claims++;
    return { turn: null, sessionsRevision: claims < 3 ? 'r1' : 'r2' };
  }, async () => JSON_ANSWER);
  const bridge = new CopilotBridge({ ...f.deps, sessionsChanged: () => { changed++; } }, 'Senka');
  await bridge.tick();
  await bridge.tick();
  await bridge.tick();
  assert.equal(changed, 2, 'initial state and the one real change; the repeated revision is ignored');
});

test('a claimed turn: status first, then the parsed answer is completed', async () => {
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async (_t, message) => {
      assert.match(message(true), /make it moodier/);
      return JSON_ANSWER;
    },
  );
  const bridge = new CopilotBridge(f.deps, 'Senka');
  assert.equal(await bridge.tick(), 0);
  const actions = f.posts.map((p) => p['action']);
  assert.deepEqual(actions, ['heartbeat', 'claim', 'event', 'complete']);
  // The claim speaks for this process: the app hands a member's turn only to a claim that says room-vN.
  assert.equal(f.posts[1]?.['room'], 'room-v1');
  assert.equal(f.posts[2]?.['kind'], 'status');
  assert.equal(f.posts[2]?.['seq'], 1);
  // The first status names the state: the turn was picked up (A2 vocabulary).
  assert.equal((f.posts[2]?.['payload'] as { state?: string }).state, 'claimed');
  const result = f.posts[3]?.['result'] as { reply: string; actions: unknown[] };
  assert.equal(result.reply, 'Moodier now: dusk, rain.');
  assert.equal(result.actions.length, 1);
  // The "still working" ticker is gone once the turn ended.
  assert.equal(f.timers.size, 0);
});

test('a claimed turn reads the room\'s version cards: the gate reaches the brief and the log; cards that cannot be read fail the turn, never open the gate', async () => {
  const turn: CopilotTurn = { ...TURN, generator: 'video', request: { userMessage: 'which model?', currentState: { selectedModel: 'kept', availableModels: ['kept', 'unprofiled'] } } };
  // No product is configured on this bridge: its room is "the app", so its skills are `the-app-*`.
  const cards = new Map<string, RoomModelCard>([['kept', { id: 'kept', skill: 'the-app-video-alpha', status: 'active', tested: true }]]);
  let brief = '';
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn } : { ok: true }),
    async (_t, message) => {
      brief = message(true);
      return JSON_ANSWER;
    },
  );
  await new CopilotBridge({ ...f.deps, modelCards: async () => cards }, 'Senka').tick();
  assert.match(brief, /Model gate: the page also offers unprofiled,/);
  assert.ok(f.logs.some((l) => /model gate closed unprofiled/.test(l)), f.logs.join('\n'));
  assert.ok(f.posts.some((p) => p['action'] === 'complete'));

  const broken = fake((b) => (b['action'] === 'claim' ? { turn } : { ok: true }), async () => JSON_ANSWER);
  await new CopilotBridge({ ...broken.deps, modelCards: async () => { throw new Error('room skills unreadable'); } }, 'Senka').tick();
  assert.ok(broken.posts.some((p) => p['action'] === 'fail'), 'the turn is failed, said');
  assert.ok(!broken.posts.some((p) => p['action'] === 'complete'));
  assert.ok(broken.logs.some((l) => /room skills unreadable/.test(l)), broken.logs.join('\n'));
});

test('an answer with NO json block gets ONE corrective retry in the same session, and the retry\'s block is delivered (plan 0.3)', async () => {
  const runs: { readonly message: string; readonly opts: unknown }[] = [];
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async (_t, message, opts) => {
      runs.push({ message: message(false), opts });
      // Exactly what the live turn of 2026-10-10 wrote: a refusal, no block.
      return runs.length === 1 ? 'Ne, to ne mogu.' : JSON_ANSWER;
    },
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(runs.length, 2, 'the turn ran twice: the answer and one retry');
  assert.deepEqual(runs[1]?.opts, { retry: true }, 'the retry is marked, so the daemon keeps the session and fetches no pictures');
  assert.match(runs[1]?.message ?? '', /NO json block/);
  assert.match(runs[1]?.message ?? '', /carry it as an action/);
  assert.doesNotMatch(runs[1]?.message ?? '', /Current generator state/, 'the retry is a short request, not the whole brief again');
  const completes = f.posts.filter((p) => p['action'] === 'complete');
  assert.equal(completes.length, 1);
  const result = completes[0]?.['result'] as { reply: string; actions: unknown[] };
  assert.equal(result.reply, 'Moodier now: dusk, rain.');
  assert.equal(result.actions.length, 1);
  assert.ok(!f.posts.some((p) => p['action'] === 'fail'));
  assert.ok(f.logs.some((l) => /asking once more for the block/.test(l)), f.logs.join('\n'));
  assert.ok(!f.logs.some((l) => /delivered as plain reply/.test(l)), 'the mended answer is not logged as a plain reply');
  // The "still working" ticker was still armed through the retry and is gone after.
  assert.equal(f.timers.size, 0);
});

test('the retry is ONE: a second block-less answer delivers the FIRST as the plain reply; a broken block is not retried at all', async () => {
  let runs = 0;
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async () => {
      runs++;
      return runs === 1 ? 'Prvi odgovor, bez bloka.' : 'Drugi odgovor, opet bez bloka.';
    },
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(runs, 2, 'never a third run');
  const result = f.posts.find((p) => p['action'] === 'complete')?.['result'] as { reply: string; actions: unknown[] };
  assert.match(result.reply, /^Prvi odgovor, bez bloka\./, 'the first answer is the reply, not the retry\'s');
  assert.match(result.reply, /nothing in the generator was changed/);
  assert.deepEqual(result.actions, []);
  assert.ok(f.logs.some((l) => /retry had no usable block either/.test(l)));

  // Control: a block that is there but does not parse is another fault -- no retry.
  let brokenRuns = 0;
  const g = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async () => {
      brokenRuns++;
      return 'Here.\n```json\n{"reply": oops}\n```';
    },
  );
  await new CopilotBridge(g.deps, 'Senka').tick();
  assert.equal(brokenRuns, 1);
  assert.ok(g.logs.some((l) => /did not parse.*-- delivered as plain reply/.test(l)), g.logs.join('\n'));

  // Control: a good first answer is never retried.
  let goodRuns = 0;
  const h = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async () => {
      goodRuns++;
      return JSON_ANSWER;
    },
  );
  await new CopilotBridge(h.deps, 'Senka').tick();
  assert.equal(goodRuns, 1);
});

test('a retry that throws or is cancelled costs nothing: the first answer still goes, or nothing does', async () => {
  let runs = 0;
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async () => {
      runs++;
      if (runs === 2) throw new Error('the Senka turn ended blocked');
      return 'Bez bloka.';
    },
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(runs, 2);
  const result = f.posts.find((p) => p['action'] === 'complete')?.['result'] as { reply: string };
  assert.match(result.reply, /^Bez bloka\./);
  assert.ok(!f.posts.some((p) => p['action'] === 'fail'), 'a failed retry does not fail a turn that has an answer');
  assert.ok(f.logs.some((l) => /the retry failed/.test(l)));

  // Cancelled by the browser DURING the retry: nothing is completed.
  let release!: (t: string) => void;
  let events = 0;
  let cancelRuns = 0;
  const g = fake(
    (b) => {
      if (b['action'] === 'claim') return { turn: TURN };
      if (b['action'] === 'event') return ++events === 1 ? { ok: true } : { ignored: true };
      return { ok: true };
    },
    async () => {
      cancelRuns++;
      if (cancelRuns === 1) return 'Bez bloka.';
      return new Promise<string>((r) => (release = r));
    },
  );
  const done = new CopilotBridge(g.deps, 'Senka').tick();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  g.fire(); // the ticker, still running through the retry: Stvorio answers `ignored`
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(g.aborted, ['turn-1'], 'the retry turn is stopped like any other');
  release(JSON_ANSWER);
  await done;
  assert.ok(!g.posts.some((p) => p['action'] === 'complete' || p['action'] === 'fail'));
});

test('a turn cancelled before it started is not run at all', async () => {
  let ran = false;
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : b['action'] === 'event' ? { ignored: true } : { ok: true }),
    async () => {
      ran = true;
      return JSON_ANSWER;
    },
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(ran, false);
  assert.ok(!f.posts.some((p) => p['action'] === 'complete'));
});

test('an answer the browser gave up on is DROPPED, never retried as a second answer', async () => {
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : b['action'] === 'complete' ? { ignored: true } : { ok: true }),
    async () => JSON_ANSWER,
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(f.posts.filter((p) => p['action'] === 'complete').length, 1);
  assert.ok(f.logs.some((l) => /answer dropped/.test(l)));
});

test('a Senka turn that throws is reported as fail with its reason', async () => {
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : { ok: true }),
    async () => {
      throw new Error('the Senka turn ended blocked');
    },
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  const fail = f.posts.find((p) => p['action'] === 'fail');
  assert.equal(fail?.['error'], 'the Senka turn ended blocked');
  assert.ok(!f.posts.some((p) => p['action'] === 'complete'));
});

test('a lost complete is retried, and an unreachable Stvorio backs off and is logged ONCE', async () => {
  let completes = 0;
  const f = fake(
    (b) => {
      if (b['action'] === 'claim') return { turn: TURN };
      if (b['action'] === 'complete' && ++completes < 3) throw new Error('network down');
      return { ok: true };
    },
    async () => JSON_ANSWER,
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(completes, 3);

  const down = fake(() => {
    throw new Error('fetch failed');
  }, async () => '');
  const b = new CopilotBridge(down.deps, 'Senka');
  assert.equal(await b.tick(), 15_000);
  assert.equal(await b.tick(), 15_000);
  assert.equal(down.logs.filter((l) => /fetch failed/.test(l)).length, 1);
});

test('a browser cancel seen by the "still working" ticker STOPS the Senka turn and writes nothing', async () => {
  let release!: (t: string) => void;
  let events = 0;
  const f = fake(
    (b) => {
      if (b['action'] === 'claim') return { turn: TURN };
      if (b['action'] === 'event') return ++events === 1 ? { ok: true } : { ignored: true };
      return { ok: true };
    },
    () => new Promise<string>((r) => (release = r)),
  );
  const done = new CopilotBridge(f.deps, 'Senka').tick();
  await new Promise((r) => setImmediate(r));
  f.fire(); // the 15 s ticker: Stvorio answers `ignored`
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.aborted, ['turn-1']);
  release(JSON_ANSWER); // the stopped turn ends anyway
  await done;
  assert.ok(!f.posts.some((p) => p['action'] === 'complete' || p['action'] === 'fail'));
});

test('Stvorio refusing the answer (4xx) fails the turn at once instead of retrying', async () => {
  let completes = 0;
  const f = fake(
    (b) => {
      if (b['action'] === 'claim') return { turn: TURN };
      if (b['action'] === 'complete') {
        completes++;
        throw new BridgeHttpError('complete: HTTP 400 result rejected: result has no reply', 400);
      }
      return { ok: true };
    },
    async () => JSON_ANSWER,
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(completes, 1);
  assert.match(String(f.posts.find((p) => p['action'] === 'fail')?.['error']), /refused/);
});

test('an already-delivered answer is logged as delivered, not as the browser giving up', async () => {
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: TURN } : b['action'] === 'complete' ? { ok: true, alreadyDone: true } : { ok: true }),
    async () => JSON_ANSWER,
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.ok(f.logs.some((l) => /already delivered/.test(l)));
  assert.ok(!f.logs.some((l) => /gave up/.test(l)));
});

test('the first status failing to post fails the turn -- the browser is not left guessing', async () => {
  let ran = false;
  const f = fake(
    (b) => {
      if (b['action'] === 'claim') return { turn: TURN };
      if (b['action'] === 'event') throw new Error('network down');
      return { ok: true };
    },
    async () => {
      ran = true;
      return JSON_ANSWER;
    },
  );
  await new CopilotBridge(f.deps, 'Senka').tick();
  assert.equal(ran, false);
  assert.match(String(f.posts.find((p) => p['action'] === 'fail')?.['error']), /could not start/);
});

test('readBridgeConfig: missing file is off; an unset key is a named problem; https required', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-bridge-cfg-'));
  assert.deepEqual(await readBridgeConfig(join(dir, 'nope.json'), {}), { off: true });

  const file = join(dir, 'b.json');
  await writeFile(file, JSON.stringify({ url: 'https://x.example/fn', key: '${BRIDGE_KEY}' }), 'utf8');
  const unset = await readBridgeConfig(file, {});
  assert.ok('problem' in unset && /BRIDGE_KEY is not set/.test(unset.problem));
  // Known before the key is set: the app's name and the key's NAME, for Settings and the rail.
  await writeFile(file, JSON.stringify({ url: 'https://x.example/fn', key: '${BRIDGE_KEY}', product: 'Stvorio', mcpServer: 'stvorio', keyPage: 'https://x.example/account' }), 'utf8');
  const named = await readBridgeConfig(file, {});
  assert.deepEqual('problem' in named ? named.setup : null, { product: 'Stvorio', keyName: 'BRIDGE_KEY', mcpServer: 'stvorio', keyPage: 'https://x.example/account' });
  const setUp = await readBridgeConfig(file, { BRIDGE_KEY: 'stv_mcp_x' });
  assert.equal('config' in setUp ? setUp.setup.keyName : '', 'BRIDGE_KEY');
  // Another unset name (here the url's) is a startup fault, not a key to paste: no setup.
  await writeFile(file, JSON.stringify({ url: 'https://${BRIDGE_HOST}/fn', key: '${BRIDGE_KEY}' }), 'utf8');
  const broken = await readBridgeConfig(file, {});
  assert.ok('problem' in broken && broken.setup === undefined && /BRIDGE_HOST/.test(broken.problem));
  await writeFile(file, JSON.stringify({ url: 'https://x.example/fn', key: '${BRIDGE_KEY}' }), 'utf8');
  const ok = await readBridgeConfig(file, { BRIDGE_KEY: 'stv_mcp_x' });
  assert.ok('config' in ok && ok.config.headers['Authorization'] === 'Bearer stv_mcp_x');

  await writeFile(file, JSON.stringify({ url: 'http://x.example/fn', key: 'k' }), 'utf8');
  const insecure = await readBridgeConfig(file, {});
  assert.ok('problem' in insecure && /https/.test(insecure.problem));
});

test('the brief names the element, reference and model actions', () => {
  const turn: CopilotTurn = { id: 't', threadId: 'th', generator: 'image', history: [], request: { userMessage: 'make a cat' } };
  const m = copilotMessage(turn, true, { product: 'Stvorio', mcpServer: 'stvorio' });
  for (const a of ['set_model', 'add_element', 'remove_element', 'add_reference', 'remove_reference']) assert.ok(m.includes(a), a);
});

/**
 * The app's server-side allowlist, `_shared/copilot-agent.ts`
 * COPILOT_AGENT_ACTION_TYPES, copied literally (order and all) from the app's
 * commit 0d36a2dd of 2026-10-12 (plan items 2.1-2.3). When the app adds or
 * drops an action, this list and COPILOT_ACTIONS move together -- the point of
 * the test is that neither moves alone.
 */
const APP_ALLOWLIST = [
  // shared
  'set_prompt', 'set_lighting', 'set_style', 'set_lens', 'set_capture', 'set_composition', 'set_summary', 'explain', 'suggest_followups', 'set_concept', 'set_aspect_ratio',
  // image
  'set_background', 'set_multi_frame', 'set_reference_role', 'set_model', 'add_element', 'remove_element', 'add_reference', 'remove_reference',
  // display-only "Run it" button (plan item 2.3)
  'propose_generate',
  // plan item 2.3
  'set_count', 'set_seed', 'set_reference_video', 'save_to_folder', 'open_tool',
  // video
  'set_duration', 'set_audio', 'set_environment', 'set_quality', 'set_motion',
  // plan item 2.2: audio, 3D and storyboard
  'set_marker_prompt', 'set_phase_engine', 'set_phase_params', 'propose_pipeline_steps', 'emit_scenes', 'set_scene', 'remove_scene', 'reorder_scenes',
  'build_canvas', 'update_card', 'connect_cards', 'disconnect_cards',
  // image editor
  'add_image_layer', 'replace_layer_image', 'add_text', 'set_text', 'style_text', 'update_layer', 'arrange_layers', 'structure_layers', 'delete_layers', 'style_layer', 'resize_document', 'adjust_layer', 'auto_adjust', 'apply_filter', 'set_render', 'set_layer_intent', 'set_ai_operation', 'propose_export',
];

/**
 * The allowlist's actions an app applies only through the turn's own list
 * (`turn.vocabulary`, plan items 2.2/2.3): the app's `copilot-vocabulary.ts`
 * names them for the generator they belong to (image: set_count,
 * save_to_folder, open_tool; video: set_seed, open_tool; audio: set_marker_prompt;
 * 3D: the phase and pipeline ones; storyboard: the scene ones). An app that
 * sends no list is older than them and would drop them -- so the brief on its
 * own never offers them, and with the list it carries them by that list.
 */
const LIST_ONLY = [
  'set_count', 'set_seed', 'set_reference_video', 'save_to_folder', 'open_tool',
  'set_marker_prompt', 'set_phase_engine', 'set_phase_params', 'propose_pipeline_steps', 'emit_scenes', 'set_scene', 'remove_scene', 'reorder_scenes',
  'build_canvas', 'update_card', 'connect_cards', 'disconnect_cards',
  // image editor
  'add_image_layer', 'replace_layer_image', 'add_text', 'set_text', 'style_text', 'update_layer', 'arrange_layers', 'structure_layers', 'delete_layers', 'style_layer', 'resize_document', 'adjust_layer', 'auto_adjust', 'apply_filter', 'set_render', 'set_layer_intent', 'set_ai_operation', 'propose_export',
];

/** Every action type the "Allowed actions" section of a brief names. */
function actionsNamed(brief: string): Set<string> {
  const from = brief.indexOf('Allowed actions');
  const to = brief.indexOf('End your final answer');
  assert.ok(from > 0 && to > from, 'the brief has its actions section');
  return new Set([...brief.slice(from, to).matchAll(/\b(?:set|add|remove|propose|suggest|save|open|emit|reorder|build|update|connect|disconnect|replace|style|arrange|structure|delete|resize|adjust|auto|apply)_[a-z_]+\b|\bexplain\b/g)].map((x) => x[0]));
}

test('the brief\'s actions ARE the app\'s allowlist -- nothing the app drops, nothing it accepts left unnamed (plan 0.4)', () => {
  assert.deepEqual([...COPILOT_ACTIONS.map((a) => a.type)].sort(), [...APP_ALLOWLIST].sort());
  assert.equal(new Set(COPILOT_ACTIONS.map((a) => a.type)).size, APP_ALLOWLIST.length, 'each type once');
  for (const action of COPILOT_ACTIONS) {
    const expected = action.type === 'propose_generate' ? 'spend' : action.type === 'save_to_folder' ? 'publish' : 'free';
    assert.equal(action.approval, expected, `${action.type}: approval class`);
  }
  // The helper below reads every allowlist name (a new prefix must be added to it, not silently missed).
  for (const t of APP_ALLOWLIST) assert.ok(actionsNamed(`...\nAllowed actions: ${t}.\nEnd your final answer`).has(t), `actionsNamed reads ${t}`);
  for (const a of COPILOT_ACTIONS) assert.ok(a.shown === a.type || a.shown.startsWith(`${a.type} `), `${a.type}: its line starts with its name (${a.shown})`);
  // The twelve of plan 2.2/2.3 are exactly the list-only ones, and every one
  // of them reaches the brief when the turn's own list names it.
  assert.deepEqual(COPILOT_ACTIONS.filter((a) => a.applies === 'vocabulary').map((a) => a.type).sort(), [...LIST_ONLY].sort());
  for (const t of LIST_ONLY) assert.ok(APP_ALLOWLIST.includes(t), `${t} is list-only but not in the allowlist`);
  const names = { product: 'App', mcpServer: 'app' };
  for (const t of LIST_ONLY) {
    const listed = actionsNamed(copilotMessage({ ...TURN, generator: 'image', vocabulary: `## ${t}\nfields: {}` }, false, names));
    assert.ok(listed.has(t), `${t}: named by the turn's list, so in the brief`);
  }

  // Without the turn's list (an app older than plan 2.2) the brief offers the
  // allowlist of that app: everything but the list-only twelve.
  const offered = APP_ALLOWLIST.filter((t) => !LIST_ONLY.includes(t));
  const image = actionsNamed(copilotMessage({ ...TURN, generator: 'image' }, false, names));
  for (const t of image) assert.ok(offered.includes(t), `${t} is offered without the turn's list, which an older app would drop`);
  for (const t of ['set_prompt', 'set_model', 'add_element', 'remove_element', 'add_reference', 'remove_reference', 'set_reference_role', 'set_background', 'set_multi_frame', 'propose_generate', 'set_concept']) {
    assert.ok(image.has(t), `${t} missing from the image brief`);
  }
  for (const t of ['set_duration', 'set_audio', 'set_environment', 'set_quality', 'set_motion']) assert.ok(!image.has(t), `${t} is a video action, offered in the image generator`);

  // The video page applies the element actions (plan 2.2) but has no model or
  // reference action -- offering set_model there is a dropped action.
  const video = actionsNamed(copilotMessage({ ...TURN, generator: 'video' }, false, names));
  for (const t of video) assert.ok(offered.includes(t), `${t} is offered without the turn's list, which an older app would drop`);
  for (const t of ['set_prompt', 'add_element', 'remove_element', 'set_duration', 'set_audio', 'set_environment', 'set_quality', 'set_motion', 'propose_generate']) {
    assert.ok(video.has(t), `${t} missing from the video brief`);
  }
  for (const t of ['set_model', 'add_reference', 'remove_reference', 'set_reference_role', 'set_background', 'set_multi_frame']) assert.ok(!video.has(t), `${t} is an image action, offered in the video generator`);

  // A generator the bridge does not know hears everything an app without the
  // list has, labelled by page -- and none of the list-only twelve.
  const other = copilotMessage({ ...TURN, generator: 'storyboard' }, false, names);
  assert.deepEqual([...actionsNamed(other)].sort(), [...offered].sort());
  assert.match(other, /image only -- image generator:/);
  assert.match(other, /video only -- video generator:/);
  for (const t of LIST_ONLY) assert.ok(!image.has(t) && !video.has(t), `${t} is offered without the turn's list`);
});

test('the brief carries the app\'s knowledge from the claim -- capped, before the state -- and names the copilotContext in the state (plan 1.2)', () => {
  const site = '# Site map\n\nImage models: A (no elements), B (elements, references).\nCredits: 1 per image.';
  const withContext = { ...TURN.request, currentState: { prompt: 'x', copilotContext: { credits: { balance: 12, unlimited: false }, folderAssets: [] }, elementLibrary: ['id-1 · Maya (character)'] } };
  const turn: CopilotTurn = { ...TURN, knowledge: site, request: withContext };
  const m = copilotMessage(turn, false, { product: 'App', mcpServer: '' });
  assert.match(m, /What you know about App \(sent by the app; these facts win over your assumptions about it\):/);
  assert.ok(m.includes(site), 'the knowledge is carried whole');
  assert.ok(m.indexOf('What you know about App') > m.indexOf('Allowed actions'), 'after the rules');
  assert.ok(m.indexOf('What you know about App') < m.indexOf('Current generator state'), 'before the state');
  assert.match(m, /The copilotContext block below \(before the state\) carries the person's credit balance and the folder's newest assets/);
  assert.doesNotMatch(m, /copilotContext is incomplete/);

  // Capped at MAX_KNOWLEDGE_CHARS, and the cut is said.
  const long = copilotMessage({ ...turn, knowledge: `${'k'.repeat(MAX_KNOWLEDGE_CHARS + 5_000)}` }, false, { product: 'App', mcpServer: '' });
  assert.ok(long.includes('k'.repeat(MAX_KNOWLEDGE_CHARS)));
  assert.ok(!long.includes('k'.repeat(MAX_KNOWLEDGE_CHARS + 1)));
  assert.match(long, new RegExp(`cut at ${MAX_KNOWLEDGE_CHARS} characters`));

  // No knowledge (an older bridge), or not a string: no section, no crash; no
  // copilotContext in the state: not named.
  assert.doesNotMatch(copilotMessage(TURN, false), /What you know about|copilotContext/);
  assert.doesNotMatch(copilotMessage({ ...TURN, knowledge: { site: 'x' } }, false), /What you know about/);
  assert.doesNotMatch(copilotMessage({ ...TURN, knowledge: '   ' }, false), /What you know about/);

  // What the app could not read is SAID, so a missing balance is not "no credits".
  const incomplete = copilotMessage({ ...turn, contextErrors: ['credits: rpc timed out', 7, ''] }, false, { product: 'App', mcpServer: '' });
  assert.match(incomplete, /The copilotContext is incomplete: credits: rpc timed out\. Say so if the answer depends on it/);
});

test('the copilotContext is carried whole as its own block before the state, never lost to the state\'s cap (plan 1.3)', () => {
  // The app appends copilotContext LAST to the page's state: a page large
  // enough to be cut would lose it first (measured 2026-10-12: a full image
  // page is ~15k characters, the context starting past 10k).
  const context = { credits: { balance: 12, unlimited: false }, folderAssets: [{ id: 'asset-1', type: 'image', url: 'https://x.test/a.png', prompt: 'a cat', model: 'm1' }] };
  const big = { elementLibrary: ['id-1 · Maya (character)'], prompt: 'p'.repeat(20_000), copilotContext: context };
  const m = copilotMessage({ ...TURN, request: { ...TURN.request, currentState: big } }, false, { product: 'App', mcpServer: '' });
  const at = m.indexOf("The person's context (copilotContext: the credit balance, the folder's newest assets):");
  assert.ok(at > 0, 'the context block is there');
  assert.ok(at < m.indexOf('Current generator state (JSON):'), 'before the state');
  assert.ok(m.includes(JSON.stringify(context, null, 1)), 'carried whole, as the app sent it');
  const stateBlock = m.slice(m.indexOf('Current generator state (JSON):'));
  assert.match(stateBlock, /cut at 12000 characters/, 'the page state itself is still cut');
  assert.ok(!stateBlock.includes('"copilotContext"'), 'not repeated (or half-cut) inside the state');
  assert.ok(stateBlock.includes('"elementLibrary"'), 'the rest of the page state stays');

  // An oversized context is cut and said; a small page state is not cut at all.
  const huge = copilotMessage({ ...TURN, request: { ...TURN.request, currentState: { prompt: 'x', copilotContext: { note: 'n'.repeat(9_000) } } } }, false);
  assert.match(huge, /cut at 8000 characters/);
  assert.doesNotMatch(huge.slice(huge.indexOf('Current generator state')), /cut at/);

  // Without copilotContext the state is as before, and no block is made.
  const plain = copilotMessage({ ...TURN, request: { ...TURN.request, currentState: { prompt: 'x' } } }, false);
  assert.doesNotMatch(plain, /The person's context|copilotContext/);
  assert.ok(plain.includes('Current generator state (JSON):\n{\n "prompt": "x"\n}'));
});

test('copilotSkills: only the product room\'s skills (<product>-*) -- the owner\'s user, plugin and repository skills are not in it', () => {
  const entries = ['app-core', 'app-video', 'seedance-prompt', 'ship-it', 'document-skills:xlsx', 'app-dev:edge', 'preview', 'app-', 'copilot-core'].map((name) => ({ name, body: '' }));
  assert.deepEqual(copilotSkills('App', entries).map((e) => e.name), ['app-core', 'app-video']);
  assert.deepEqual(copilotSkills(undefined, entries).map((e) => e.name), ['copilot-core'], 'no bridge configured: the generic room');
  assert.deepEqual(copilotSkills('App', []), []);
});

test('copilotMemorySlug: the product\'s own folder name under projects/, never a repository\'s path slug (plan 1.4)', () => {
  assert.equal(copilotMemorySlug('My App'), 'my-app-copilot');
  assert.equal(copilotMemorySlug('Čarobni Štap 2'), 'carobni-stap-2-copilot');
  assert.equal(copilotMemorySlug('Acme Copilot'), 'acme-copilot', 'a product already called a Copilot is not doubled');
  assert.equal(copilotMemorySlug(undefined), 'copilot', 'no bridge configured');
  assert.equal(copilotMemorySlug('Copilot'), 'copilot');
  assert.equal(copilotMemorySlug('!!!'), 'copilot');
});

test('the brief says a Copilot session is not a development session; a Copilot session is known by its folder (plan 1.5)', () => {
  const m = copilotMessage(TURN, false, { product: 'App', mcpServer: '' });
  assert.match(m, /You are App's Copilot, not a development session/);
  assert.match(m, /do not change App's code, run git or a shell, or build or fix the product itself/);
  assert.match(m, /even from the owner/);
  assert.match(m, /needs a development session in Senka/);
  assert.ok(m.indexOf('not a development session') < m.indexOf('Allowed actions'), 'a rule, with the other rules, before the actions');

  // The owner can read this chat or name a specific Senka session to look up.
  const owner = copilotMessage(TURN, false, { product: 'App', mcpServer: 'app' });
  assert.match(owner, /history for this conversation and senka_status for a specific Senka session the person named/);
  assert.doesNotMatch(owner, /senka_list_sessions/);
  assert.match(owner, /upload_asset "init", then put_file, then upload_asset "complete"/);
  const withFiles = copilotMessage({
    ...TURN,
    request: {
      ...TURN.request,
      senkaAttachments: [
        { path: 'C:\\state\\images\\s\\pic', file_name: 'hero.png', content_type: 'image/png', size_bytes: 7 },
        { path: 'C:\\state\\images\\s\\clip', file_name: 'move.mp4', content_type: 'video/mp4', size_bytes: 4 },
      ],
    },
  }, false, { product: 'App', mcpServer: 'app' });
  assert.match(withFiles, /upload_asset phase="init"[\s\S]*put_file[\s\S]*upload_asset phase="complete"/);
  assert.match(withFiles, /add_reference \{url, position:"reference"\|"start"\|"end"\}/);
  assert.match(withFiles, /set_reference_video \{url, slot\?\}/);
  assert.match(COPILOT_ACTIONS.find((action) => action.type === 'set_reference_video')?.shown ?? '', /HappyHorse 1\.1.*HappyHorse 1\.0 Video-Edit/);
  assert.ok(withFiles.includes(JSON.stringify('C:\\state\\images\\s\\pic')));
  assert.ok(withFiles.includes(JSON.stringify('C:\\state\\images\\s\\clip')));
  assert.match(withFiles, /Do not call save_asset unless the person explicitly asked/);
  const malformedFiles = copilotMessage({ ...TURN, request: { ...TURN.request, senkaAttachments: [{ path: 'C:\\missing-fields' }] } }, false, { product: 'App', mcpServer: 'app' });
  assert.match(malformedFiles, /NOT attached: attachment 1 has malformed metadata/);
  const member = copilotMessage({ ...TURN, actorUserId: 'member-1' }, false, { product: 'App', mcpServer: 'app' });
  assert.doesNotMatch(member, /senka_list_sessions|put_file/);

  // What makes a session a Copilot session: its folder under <state>/copilot-work.
  const state = join(tmpdir(), 'senka-state-x');
  assert.equal(isCopilotWorkDir(state, join(state, 'copilot-work')), true);
  assert.equal(isCopilotWorkDir(state, join(state, 'copilot-work', 'ev-1', 'folder-2')), true);
  assert.equal(isCopilotWorkDir(state, join(state, ...copilotWorkDirParts(TURN))), true, 'the folder the daemon makes for a turn');
  assert.equal(isCopilotWorkDir(state, join(state, ...copilotWorkDirParts({ ...TURN, place: { folderId: 'abcdef12-3456', folderTitle: 'Promo' } }))), true);
  assert.equal(isCopilotWorkDir(state, state), false);
  assert.equal(isCopilotWorkDir(state, join(state, 'copilot-work-other')), false);
  assert.equal(isCopilotWorkDir(state, join(tmpdir(), 'elsewhere', 'copilot-work')), false);
});

test('the brief scopes reads, uses ids from the state and puts the action before the prompt (plan 0.4)', () => {
  const m = copilotMessage(TURN, false, { product: 'App', mcpServer: 'app' });
  assert.match(m, /Use mcp__app__list_canvas for this folder and its references/);
  assert.match(m, /a different folder or a different Copilot session only when the person names where to look/);
  assert.match(m, /canvas and how each video or image was made .* is list_canvas/);
  assert.match(copilotMessage({ ...TURN, request: { ...TURN.request, projectId: 'f-1' } }, false, { product: 'App', mcpServer: 'app' }), /list_canvas with project_id "f-1"/);
  assert.match(m, /set_model \{id\} \(an id from availableModels in the state/);
  assert.match(m, /add_element \{element_id\} \(an id from the elementLibrary lines in the state/);
  assert.match(m, /the ACTION is the answer: add_element \/ remove_element \/ add_reference \/ remove_reference \/ set_model/);
  assert.match(m, /set_prompt is optional then/);
  assert.match(m, /Never answer that it cannot be done while an action for it is listed below/);
  // propose_generate never generates by itself: the brief says so where it names it.
  assert.match(m, /propose_generate \{note\?\} offers a "Run it" button -- nothing is generated and no credit is spent until the person clicks it/);
  // The redundant display actions are named (the app accepts them) but not pushed.
  assert.match(m, /set_summary, explain, suggest_followups are accepted but redundant/);
  // No MCP server: no reading line, no lookup hint -- the actions are the same.
  const none = copilotMessage(TURN, false, { product: 'App', mcpServer: '' });
  assert.doesNotMatch(none, /list_elements|mcp__/);
  assert.deepEqual([...actionsNamed(none)].sort(), [...actionsNamed(m)].sort());
});

test('a canvas turn: the brief carries the board actions and no generator page fields', () => {
  const vocabulary = ['Actions for the canvas generator.', '', '## build_canvas', 'fields: {}', '', '## update_card', 'fields: {}', '', '## connect_cards', 'fields: {}', '', '## disconnect_cards', 'fields: {}'].join('\n');
  const m = copilotMessage({ ...TURN, generator: 'canvas', vocabulary }, false, { product: 'Stvorio', mcpServer: 'stvorio' });
  const named = actionsNamed(m);
  for (const t of ['build_canvas', 'update_card', 'connect_cards', 'disconnect_cards']) assert.ok(named.has(t), t);
  assert.doesNotMatch(m, /image only|video only|image generator:|video generator:|page fields:/);
  for (const t of ['set_model', 'add_element', 'set_background', 'set_duration']) assert.ok(!actionsNamed(m.replace(vocabulary, '')).has(t), t);
});

test('the heartbeat names every generator the bridge answers (plan 2.2)', async () => {
  const f = fake(() => ({ ok: true }), async () => JSON_ANSWER);
  await new CopilotBridge(f.deps, 'Senka').beat();
  // `room`: this Senka runs Copilot turns in the isolated Stvorio room, so Stvorio may hand it a colleague's turn.
  assert.deepEqual(f.posts, [{ action: 'heartbeat', label: 'Senka', generators: ['image', 'video', 'audio', 'model', 'storyboard', 'canvas', 'editor'], room: 'room-v1' }]);
});

test('a turn WITH vocabulary: the brief carries it as "Actions for this generator" and no longer claims image/video actions are all there is (plan 2.2)', () => {
  const vocabulary = [
    'Actions for the storyboard generator. Emit each as a flat object in "actions": {"type": "<name>", ...fields}.',
    '',
    '## emit_scenes',
    'Replace the board with these scenes.',
    'fields: {"type":"object","properties":{"scenes":{"type":"array"}}}',
  ].join('\n');
  const names = { product: 'Stvorio', mcpServer: 'stvorio' };
  const m = copilotMessage({ ...TURN, generator: 'storyboard', vocabulary }, false, names);
  assert.ok(m.includes(`Actions for this generator:\n${vocabulary}\n`), m);
  assert.match(m, /Everything else this generator can do is listed under "Actions for this generator"/);
  assert.match(m, /set_prompt \{text\}/);
  assert.doesNotMatch(m, /900 characters/, 'set_prompt has no cap of its own; only the model\'s maxPromptLength');
  // No image/video page actions spoken for a storyboard, and no "image only / video only" split.
  assert.doesNotMatch(m, /image only|video only|image generator:|video generator:|page fields:|have no action/);
  for (const t of ['set_model', 'add_element', 'set_background', 'set_duration']) assert.ok(!actionsNamed(m.replace(vocabulary, '')).has(t), t);

  // Image: the page fields the app's list does not carry stay; what the list carries is not repeated.
  const image = copilotMessage({ ...TURN, vocabulary: '## set_model\nfields: {}\n\n## propose_generate\nfields: {}' }, false, names);
  assert.match(image, /image page fields: [^\n]*set_background/);
  assert.doesNotMatch(image, /image page fields: [^\n]*set_model/);
  assert.doesNotMatch(image, /shown in the chat[^\n]*propose_generate/);
  // Video: no claim that the model has no action once the list is there.
  const video = copilotMessage({ ...TURN, generator: 'video', vocabulary: '## set_model\nfields: {}' }, false, names);
  assert.match(video, /video page fields: [^\n]*set_duration/);
  assert.doesNotMatch(video, /have no action/);

  // An oversized list is cut, and the cut is said.
  const huge = copilotMessage({ ...TURN, vocabulary: 'x'.repeat(30_000) }, false);
  assert.match(huge, /… \(cut at 24000 characters\)/);
  assert.ok(!huge.includes('x'.repeat(24_001)));
});

test('a turn WITHOUT vocabulary keeps today\'s brief (empty or non-string vocabulary is the same as none)', () => {
  for (const generator of ['image', 'video']) {
    const plain = copilotMessage({ ...TURN, generator }, false);
    assert.doesNotMatch(plain, /Actions for this generator|page fields:/);
    assert.match(plain, new RegExp(`${generator} generator: `));
    assert.equal(copilotMessage({ ...TURN, generator, vocabulary: '  ' }, false), plain);
    assert.equal(copilotMessage({ ...TURN, generator, vocabulary: 42 }, false), plain);
  }
});

// ------------------------------------------------------------------------
// References in the generator state reach the model as pictures (2026-10-18).
// Measured 2026-10-17: 18 of 25 Copilot answers said "I cannot see the
// image/video" because only the refine image was fetched.

const IMG = (n: string): string => `https://cdn.example/${n}.png`;
const turnOf = (generator: string, currentState: unknown, more: Partial<CopilotTurn['request']> = {}): CopilotTurn =>
  ({ id: 't', threadId: 'th', generator, history: [], request: { userMessage: 'x', currentState, ...more } });

test('referenceMedia: image generator -- #imageN by slot, elements as @Name with the sheet preferred, no duplicate, no refine image, https only', () => {
  const sheet = 'https://cdn.example/x/Stvorio-reference-sheet-2026-09-09-1914-59ae4ee4.jpg';
  const state = {
    attachedReferenceImages: [IMG('a'), { url: IMG('b'), role: 'style' }, IMG('a'), 'http://insecure.example/c.png', { url: IMG('d') }, 42, { role: 'auto' }],
    selectedElements: [
      // The sheet is neither first nor last: the rule is the name, not the position.
      { name: 'Circus Chair', reference_images: ['https://cdn.example/upload.jpg', sheet, 'https://cdn.example/later-upload.jpg'] },
      { name: 'No Pictures', reference_images: [] },
      { name: '  ', reference_images: [IMG('nameless')] },
      { name: 'Plain', reference_images: [IMG('p1'), IMG('p2')] },
    ],
  };
  // #image2 is the refine image: attached as image-to-review, so not fetched twice. `d` is #image5: the app's
  // prompt card resolves #imageN by position in the page's list, and positions 3 and 4 (a duplicate, an http
  // address) still hold their places there.
  assert.deepEqual(referenceMedia(turnOf('image', state, { mode: 'refine', refineContext: { imageUrl: IMG('b') } })), [
    { url: sheet, tag: '@CircusChair', kind: 'image' },
    { url: IMG('p1'), tag: '@Plain', kind: 'image' },
    { url: IMG('a'), tag: '#image1', kind: 'image' },
    { url: IMG('d'), tag: '#image5', kind: 'image' },
  ]);
  assert.deepEqual(referenceMedia(turnOf('image', state)).map((r) => r.tag), ['@CircusChair', '@Plain', '#image1', '#image2', '#image5']);
  // What could not be attached is named by its slot; an entry with no address at all is not a reference.
  assert.deepEqual(referencesLeftOut(turnOf('image', state)), [
    '@NoPictures has no picture to attach',
    '#image4 is not an https address the bridge can fetch',
  ]);
  // The brief numbers the same slots.
  const brief = copilotMessage(turnOf('image', state), false, { product: 'App', mcpServer: '' });
  assert.match(brief, /- #image1 -> reference image 1 \(https:\/\/cdn\.example\/a\.png\)/);
  assert.match(brief, /- #image2 -> reference image 2 \(https:\/\/cdn\.example\/b\.png\)/);
  assert.match(brief, /- #image5 -> reference image 5 \(https:\/\/cdn\.example\/d\.png\)/);
  assert.doesNotMatch(brief, /#image3|#image4/);
  assert.match(brief, /Cite EVERY one of #image1, #image2, #image5, @CircusChair, @NoPictures, @Plain/);
  // Nothing in the state, or a state that is not an object: nothing to fetch.
  assert.deepEqual(referenceMedia(turnOf('image', {})), []);
  assert.deepEqual(referenceMedia(turnOf('image', 'prompt only')), []);
  assert.deepEqual(referenceMedia({ ...TURN, request: {} }), []);
});

test('referenceMedia: video generator -- #startFrame/#endFrame, @Name from reference_sheet_url, #refN from the model slots counted past them, #videoN at most two', () => {
  const sheet = 'https://cdn.example/Stvorio-reference-sheet-chair.jpg';
  const turn = turnOf('video', {
    startFrameUrl: IMG('start'),
    endFrameUrl: IMG('end'),
    selectedElements: [{ name: 'Circus Chair', reference_sheet_url: sheet, description: null }],
    attachedReferenceImages: [{ slot: '1', url: IMG('legacy') }],
    modelMediaRefs: {
      klingOmniStyleImages: [IMG('style')],
      // Slot 0 is the element's identity: attached once, as @CircusChair, and #ref counts on.
      klingOmniElementImages: [sheet, IMG('angle')],
      seedanceRefImages: [],
      seedanceRefVideos: ['https://cdn.example/seedance.mp4'],
      // The same picture as the start frame: not twice.
      happyhorseRefImages: [IMG('start')],
      omniRefImages: [IMG('omni')],
    },
    referenceVideos: [
      { url: 'https://cdn.example/drive.mp4', role: 'driving' },
      'https://cdn.example/drive.mp4',
      { url: 'https://cdn.example/seedance.mp4', role: 'seedance' },
      { url: 'https://cdn.example/third.mp4', role: 'ref' },
    ],
  });
  assert.deepEqual(referenceMedia(turn), [
    { url: IMG('start'), tag: '#startFrame', kind: 'image' },
    { url: IMG('end'), tag: '#endFrame', kind: 'image' },
    { url: sheet, tag: '@CircusChair', kind: 'image' },
    { url: IMG('style'), tag: '#ref1', kind: 'image' },
    { url: IMG('angle'), tag: '#ref2', kind: 'image' },
    { url: IMG('omni'), tag: '#ref3', kind: 'image' },
    { url: 'https://cdn.example/drive.mp4', tag: '#video1', kind: 'video' },
    { url: 'https://cdn.example/seedance.mp4', tag: '#video2', kind: 'video' },
  ]);
  // No model slot filled: the page's own list is the free references -- every alias of a slot points at one URL, kept once.
  const aliases = [{ slot: '1', url: IMG('legacy') }, { slot: 'image1', url: IMG('legacy') }, { slot: 'ref1', url: IMG('legacy') }, { slot: '2', url: IMG('two') }];
  assert.deepEqual(referenceMedia(turnOf('video', { modelMediaRefs: { seedanceRefImages: [], klingOmniStyleImages: [] }, attachedReferenceImages: aliases })), [
    { url: IMG('legacy'), tag: '#ref1', kind: 'image' },
    { url: IMG('two'), tag: '#ref2', kind: 'image' },
  ]);
  // The page tags its pictures (live Kling Omni turn, 2026-11-07): those tags are cited, and an
  // inactive model's slot (HappyHorse, still in modelMediaRefs) is not attached as a phantom #ref2.
  const klingOmni = turnOf('video', {
    attachedReferenceImages: [
      { slot: '1', token: '#image1', url: IMG('style') },
      { slot: 'image1', token: '#image1', url: IMG('style') },
      { slot: 'image', token: '#image1', url: IMG('style') },
      { slot: 'ref1', token: '#ref1', url: IMG('angle') },
    ],
    modelMediaRefs: { klingOmniStyleImages: [IMG('style')], happyhorseRefImages: [IMG('stale')] },
    referenceVideos: [{ url: 'https://cdn.example/clip.mp4', role: 'edit' }],
  });
  assert.deepEqual(referenceMedia(klingOmni), [
    { url: IMG('style'), tag: '#image1', kind: 'image' },
    { url: IMG('angle'), tag: '#ref1', kind: 'image' },
    { url: 'https://cdn.example/clip.mp4', tag: '#video1', kind: 'video' },
  ]);
  // A video page without frames or slots: nothing to fetch; an element without any picture is said.
  const bare = turnOf('video', { startFrameUrl: null, endFrameUrl: '', selectedElements: [{ name: 'Ghost' }], modelMediaRefs: {}, referenceVideos: [] });
  assert.deepEqual(referenceMedia(bare), []);
  assert.deepEqual(referencesLeftOut(bare), ['@Ghost has no picture to attach']);
  // A picture still uploading (blob:) in a model slot, and a clip on http: named by position.
  assert.deepEqual(referencesLeftOut(turnOf('video', { modelMediaRefs: { seedanceRefImages: [IMG('ok'), 'blob:https://app.example/1234'] }, referenceVideos: ['http://cdn.example/clip.mp4'] })), [
    'reference image 2 is not an https address the bridge can fetch',
    'reference video 1 is not an https address the bridge can fetch',
  ]);
  // The video brief keeps no image-tag block: the attachments carry the tags.
  assert.doesNotMatch(copilotMessage(turn, false), /#image1|References in the generator/);
});

test('referenceMedia: storyboard -- a pin keeps its own #N token, a rendered scene is #imageN by position, and the brief lists no image tags', () => {
  const turn = turnOf('storyboard', {
    references: [{ token: '#1', label: 'hero' }, { token: '#2', label: 'set' }],
    attachedReferenceImages: [
      { url: IMG('pin1'), label: 'hero', role: 'auto', token: '#1' },
      { url: IMG('pin2'), label: 'set', role: 'auto', token: '#2' },
      { url: IMG('scene1'), label: 'Scene 1 (generated)', role: 'auto', token: null },
      // The same picture pinned and rendered: once, under the pin's number.
      { url: IMG('pin1'), label: 'Scene 2 (generated)', role: 'auto', token: null },
      // A token that is not a tag is not trusted as one.
      { url: IMG('scene3'), label: 'Scene 3 (generated)', role: 'auto', token: 'see #1' },
    ],
    elements: [{ token: '@Mila', name: 'Mila' }],
  });
  assert.deepEqual(referenceMedia(turn), [
    { url: IMG('pin1'), tag: '#1', kind: 'image' },
    { url: IMG('pin2'), tag: '#2', kind: 'image' },
    { url: IMG('scene1'), tag: '#image3', kind: 'image' },
    { url: IMG('scene3'), tag: '#image5', kind: 'image' },
  ]);
  assert.deepEqual(referencesLeftOut(turn), []);
  // A pin whose picture is still uploading is named by its pin number.
  assert.deepEqual(referencesLeftOut(turnOf('storyboard', { attachedReferenceImages: [{ url: 'blob:https://app.example/9', label: 'hero', token: '#1' }] })), ['#1 is not an https address the bridge can fetch']);
  assert.doesNotMatch(copilotMessage(turn, false), /References in the generator|References: none in the generator/);
});

test('referenceMedia: at most 16 pictures (elements count as pictures, no ceiling of their own) and 2 videos -- each one beyond a ceiling NAMED; a URL over 2000 characters or without https is left out; other generators carry none', () => {
  const many = Array.from({ length: 20 }, (_, i) => IMG(`r${i + 1}`));
  const elements = Array.from({ length: 6 }, (_, i) => ({ name: `E${i + 1}`, reference_images: [IMG(`e${i + 1}`)] }));
  const crowded = turnOf('image', { attachedReferenceImages: many, selectedElements: elements });
  assert.deepEqual(referenceMedia(crowded).map((r) => r.tag), ['@E1', '@E2', '@E3', '@E4', '@E5', '@E6', ...Array.from({ length: 10 }, (_, i) => `#image${i + 1}`)]);
  assert.deepEqual(referencesLeftOut(crowded), [
    ...[11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((n) => `#image${n} is beyond the 16 pictures attached per turn`),
  ]);
  // The owner's video page, 2026-11-14: ten ingredient elements, a start frame and two pictures -- every element attached, each under its own tag.
  const ingredients = ['Dicedrawchickencubes', 'Rawbeefsteak', 'Rawbeefcube', 'Rawmeatslices', 'RawSalmonCube', 'Freshbroccolihead', 'Freshspinachleaves', 'Dicedsweetpotatocubes', 'Freshripeblueberry', 'FreshRedCranberry'];
  const pet = turnOf('video', {
    startFrameUrl: IMG('start'),
    selectedElements: ingredients.map((name) => ({ name, reference_sheet_url: IMG(`sheet-${name}`) })),
    attachedReferenceImages: [{ url: IMG('dog-bag'), token: '#image1' }, { url: IMG('cat-bag'), token: '#image2' }],
  });
  const petMedia = referenceMedia(pet);
  assert.deepEqual(petMedia.filter((r) => r.tag.startsWith('@')).map((r) => [r.tag, r.url]), ingredients.map((n) => [`@${n}`, IMG(`sheet-${n}`)]));
  assert.deepEqual(referencesLeftOut(pet), []);
  const long = `https://cdn.example/${'x'.repeat(2_000)}.png`;
  const video = turnOf('video', {
    startFrameUrl: long,
    endFrameUrl: 'ftp://cdn.example/end.png',
    referenceVideos: ['https://cdn.example/1.mp4', 'https://cdn.example/2.mp4', 'https://cdn.example/3.mp4'],
  });
  assert.deepEqual(referenceMedia(video).map((r) => r.tag), ['#video1', '#video2']);
  assert.deepEqual(referencesLeftOut(video), [
    '#startFrame is not an https address the bridge can fetch',
    '#endFrame is not an https address the bridge can fetch',
    '#video3 is beyond the 2 clips attached per turn',
  ]);
  // Within the ceilings, and a duplicate beyond them: nothing to say.
  assert.deepEqual(referencesLeftOut(turnOf('image', { attachedReferenceImages: [...many.slice(0, 8), IMG('r1')] })), []);
  assert.deepEqual(referenceMedia(turnOf('audio', { attachedReferenceImages: many })), []);
  assert.deepEqual(referencesLeftOut(turnOf('audio', { attachedReferenceImages: many })), []);
});

test('collectImages: references fetched together and named by tag; images resized through the CDN at 3.5 MB, videos raw at 25 MB; every failure named by its tag', async () => {
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(8)]);
  const turn = turnOf('video', {
    startFrameUrl: 'https://ik.imagekit.io/dmgbucket/start.png',
    modelMediaRefs: { seedanceRefImages: ['https://cdn.example/gone.png', 'https://cdn.example/huge.png', 'https://cdn.example/text.png', 'https://cdn.example/boom.png'] },
    referenceVideos: ['https://cdn.example/clip.mp4', 'https://cdn.example/page.html'],
  });
  const calls: { url: string; maxBytes: number }[] = [];
  let inflight = 0;
  let peak = 0;
  const got = await collectImages(turn, async (url, maxBytes) => {
    calls.push({ url, maxBytes });
    inflight++;
    peak = Math.max(peak, inflight);
    // Answered out of order: the first request last.
    await new Promise((r) => setTimeout(r, url.includes('start') ? 30 : 1));
    inflight--;
    if (url.includes('gone')) return { ok: false, status: 404, mime: 'text/plain', bytes: Buffer.from('') };
    if (url.includes('huge')) return { ok: true, status: 200, mime: 'image/png', bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1) };
    if (url.includes('text') || url.includes('page')) return { ok: true, status: 200, mime: 'text/html', bytes: Buffer.from('<html>') };
    if (url.includes('boom')) throw new Error('socket hang up');
    if (url.includes('clip')) return { ok: true, status: 200, mime: 'binary/octet-stream', bytes: MP4 };
    return { ok: true, status: 200, mime: 'image/png', bytes: PNG_1PX };
  });
  // Generator order kept although the first answer came last; the clip is accepted by its bytes, not its label.
  assert.deepEqual(got.images.map((i) => [i.name, i.mime]), [['#startFrame', 'image/png'], ['#video1', 'video/mp4']]);
  assert.deepEqual(got.problems, [
    '#ref1 could not be fetched (HTTP 404)',
    '#ref2 is larger than 3.5 MB',
    '#ref3 is not a PNG, JPEG, WebP or GIF (served as text/html)',
    '#ref4 could not be fetched (socket hang up)',
    '#video2 is not a MP4, QuickTime or WebM (served as text/html)',
  ]);
  assert.equal(peak, 7, 'all seven downloads were in flight together');
  assert.deepEqual(calls.find((c) => c.url.includes('start')), { url: 'https://ik.imagekit.io/dmgbucket/start.png?tr=w-1568%2Cf-jpg', maxBytes: MAX_IMAGE_BYTES });
  assert.deepEqual(calls.find((c) => c.url.includes('clip')), { url: 'https://cdn.example/clip.mp4', maxBytes: MAX_REFERENCE_VIDEO_BYTES });

  // Image generator: the tag in the problem is the slot the person sees.
  const image = await collectImages(
    turnOf('image', { attachedReferenceImages: [IMG('a'), IMG('gone')] }),
    async (url) => (url.includes('gone') ? { ok: false, status: 404, mime: '', bytes: Buffer.from('') } : { ok: true, status: 200, mime: 'image/png', bytes: PNG_1PX }),
  );
  assert.deepEqual(image.images.map((i) => i.name), ['#image1']);
  assert.equal(image.images[0]?.sourceUrl, IMG('a'), 'the exact fetched address becomes the session cache key');
  assert.deepEqual(image.problems, ['#image2 could not be fetched (HTTP 404)']);
  // A clip over the ceiling, as the daemon reports one (a buffer one byte over): named, never attached.
  const big = await collectImages(
    turnOf('video', { referenceVideos: ['https://cdn.example/big.mp4'] }),
    async () => ({ ok: true, status: 200, mime: 'video/mp4', bytes: Buffer.alloc(MAX_REFERENCE_VIDEO_BYTES + 1) }),
  );
  assert.deepEqual(big.images, []);
  assert.deepEqual(big.problems, ['#video1 is larger than 25 MB']);
  // A third clip is beyond the ceiling: not fetched, and said.
  const fetched: string[] = [];
  const third = await collectImages(
    turnOf('video', { referenceVideos: ['https://cdn.example/1.mp4', 'https://cdn.example/2.mp4', 'https://cdn.example/3.mp4'] }),
    async (url) => {
      fetched.push(url);
      return { ok: true, status: 200, mime: 'video/mp4', bytes: MP4 };
    },
  );
  assert.deepEqual(third.images.map((i) => i.name), ['#video1', '#video2']);
  assert.deepEqual(third.problems, ['#video3 is beyond the 2 clips attached per turn']);
  assert.deepEqual(fetched, ['https://cdn.example/1.mp4', 'https://cdn.example/2.mp4']);
});

test('readLimitedBody stops an undeclared response at limit plus one byte', async () => {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(Uint8Array.from(pulls === 1 ? [1, 2, 3] : [4, 5, 6, 7, 8]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const got = await readLimitedBody(body, 5);
  assert.deepEqual([...got], [1, 2, 3, 4, 5, 6]);
  assert.equal(cancelled, true, 'the unread remainder is cancelled');
  assert.equal(pulls, 2, 'no third chunk is requested');

  const small = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from([9, 10]));
      controller.close();
    },
  });
  assert.deepEqual([...(await readLimitedBody(small, 5))], [9, 10]);
});

test('sniffVideoMime: mp4 and QuickTime from ftyp at offset 4, WebM from the EBML header, nothing else', () => {
  const ftyp = (brand: string): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftyp'), Buffer.from(brand), Buffer.alloc(8)]);
  assert.equal(sniffVideoMime(ftyp('isom')), 'video/mp4');
  assert.equal(sniffVideoMime(ftyp('mp42')), 'video/mp4');
  assert.equal(sniffVideoMime(ftyp('qt  ')), 'video/quicktime');
  assert.equal(sniffVideoMime(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])), 'video/webm');
  assert.equal(sniffVideoMime(PNG_1PX), null);
  assert.equal(sniffVideoMime(Buffer.from('ftyp')), null);
  assert.equal(sniffVideoMime(Buffer.from('<html>ftypisom</html>')), null);
  assert.equal(sniffVideoMime(Buffer.alloc(0)), null);
});

test('the brief says what the attachment names mean, and that #videoN is still frames rather than a clip to play', () => {
  const m = copilotMessage({ ...TURN, generator: 'video' }, false, { product: 'App', mcpServer: '' }, { images: ['#startFrame', '#ref1', '#video1', '@Mila'], problems: ['#ref2 could not be fetched (HTTP 404)'] });
  assert.match(m, /Attached to this message: #startFrame, #ref1, #video1, @Mila\. Look at them before answering\./);
  assert.match(m, /#image1, #ref1, #startFrame, #endFrame, a storyboard pin #N or @Name identify that exact reference in the generator/);
  assert.match(m, /#videoN is shown as still frames from the clip; you cannot play it or hear its audio/);
  assert.match(m, /NOT attached: #ref2 could not be fetched \(HTTP 404\)\. Say so if the answer depends on it\./);
  // Nothing attached, nothing to explain.
  assert.doesNotMatch(copilotMessage({ ...TURN, generator: 'video' }, false, { product: 'App', mcpServer: '' }, { images: [], problems: [] }), /Attached to this message/);
});

test('referenceMedia: a SeeDance reskin page with 16 tagged pictures and its reference clip -- all 16 and the clip, none left out (owner, 2026-11-12: Senka and the Copilot see every picture the generator takes)', () => {
  // The state the page shows its Copilot; Senka's own panel reads the very same object
  // through get_generator_state and runs it through this function (daemon copilotPanelTurn).
  const pictures = Array.from({ length: 16 }, (_, i) => ({ slot: String(i + 1), token: `#image${i + 1}`, url: IMG(`p${i + 1}`) }));
  const state = { attachedReferenceImages: pictures, referenceVideos: [{ url: 'https://cdn.example/blocking.mp4', role: 'seedance' }] };
  const media = referenceMedia(turnOf('video', state));
  assert.deepEqual(media.map((m) => m.tag), [...pictures.map((p) => p.token), '#video1']);
  assert.deepEqual(media.slice(0, 16).map((m) => m.url), pictures.map((p) => p.url));
  assert.deepEqual(referencesLeftOut(turnOf('video', state)), []);
  // A seventeenth is named, never silently dropped.
  const crowded = { ...state, attachedReferenceImages: [...pictures, { slot: '17', token: '#image17', url: IMG('p17') }] };
  assert.deepEqual(referencesLeftOut(turnOf('video', crowded)), ['#image17 is beyond the 16 pictures attached per turn']);
});

// ---- action receipt (docs/PLAN-copilot-faza-a-poverenje.md, A1) ----

const RECEIPT_TURN: CopilotTurn = { ...TURN, bridgeContract: { receipt: 1, states: 1 } };

/** Run one claimed turn against `reply`, returning what was observed and the order of posts. */
async function observed(reply: (b: Record<string, unknown>) => Record<string, unknown>, turn: CopilotTurn = RECEIPT_TURN) {
  const ends: { at: number; end: unknown }[] = [];
  const f = fake((b) => (b['action'] === 'claim' ? { turn } : reply(b)), async () => JSON_ANSWER);
  const bridge = new CopilotBridge({ ...f.deps, observe: (_t, end) => { ends.push({ at: f.posts.length, end }); } }, 'Senka');
  await bridge.tick();
  return { ends, posts: f.posts };
}

test('receipt: the turn is observed only AFTER the page receipt is read, and a rejected action is carried', async () => {
  const { ends, posts } = await observed((b) =>
    b['action'] === 'receipt'
      ? { ok: true, receipt: { receiptVersion: 1, results: [{ index: 0, type: 'set_prompt', outcome: 'rejected', reason: 'too long' }] } }
      : b['action'] === 'complete' ? { ok: true, dropped: ['x'] } : { ok: true },
  );
  assert.equal(ends.length, 1);
  const receiptAt = posts.findIndex((p) => p['action'] === 'receipt');
  assert.ok(receiptAt >= 0 && ends[0]!.at > receiptAt, 'no observation before the receipt was read');
  assert.deepEqual((ends[0]!.end as { receipt: unknown }).receipt, { applied: 0, rejected: ['set_prompt (too long)'], dropped: ['x'] });
});

test('receipt: none within the wait is "missing", never read as applied', async () => {
  const { ends, posts } = await observed((b) => (b['action'] === 'receipt' ? { ok: true, receipt: null } : { ok: true }));
  assert.equal(posts.filter((p) => p['action'] === 'receipt').length, 5);
  assert.deepEqual((ends[0]!.end as { receipt: unknown }).receipt, { applied: 0, rejected: [], dropped: [], missing: true });
});

test('receipt: a bridge without the receipt contract is not asked and the turn ends as before', async () => {
  const { ends, posts } = await observed(() => ({ ok: true }), TURN);
  assert.equal(posts.some((p) => p['action'] === 'receipt'), false);
  assert.deepEqual((ends[0]!.end as { receipt: unknown }).receipt, { applied: 0, rejected: [], dropped: [] });
});

test('receipt: the next brief names what the page rejected last time', () => {
  const lastReceipt = { receiptVersion: 1, results: [{ index: 0, type: 'set_duration', outcome: 'rejected', reason: 'max is 10 s' }] };
  assert.match(copilotMessage({ ...TURN, lastReceipt }, false), /Last time the page REJECTED these actions of yours: set_duration \(max is 10 s\)/);
  assert.doesNotMatch(copilotMessage(TURN, false), /REJECTED/);
});

test('lineage: the next brief names the last render this chat offered (B1.5)', () => {
  const lastRender = { jobId: 'j1', status: 'failed', model: 'flux-2', errorCode: 'provider_timeout' };
  assert.match(copilotMessage({ ...TURN, lastRender }, false), /last render your offer started in this chat FAILED on flux-2 with provider_timeout/);
  assert.match(copilotMessage({ ...TURN, lastRender: { status: 'completed', model: 'flux-2' } }, false), /is completed on flux-2\./);
  assert.doesNotMatch(copilotMessage(TURN, false), /last render/);
});

test('receipt: a turn whose actions did not all take effect is recorded `partial` with the reason, and the rail state says so', async () => {
  const f = fake(
    (b) => (b['action'] === 'claim' ? { turn: RECEIPT_TURN } : b['action'] === 'complete' ? { ok: true, dropped: ['x'] } : { ok: true, receipt: { results: [{ index: 0, type: 'set_prompt', outcome: 'applied' }] } }),
    async () => JSON_ANSWER,
  );
  const rows: unknown[] = [];
  const bridge = new CopilotBridge({ ...f.deps, observe: (t, end) => { rows.push(observationFrom(t, end, '2026-11-13T00:00:00Z')); } }, 'Senka');
  await bridge.tick();
  const row = rows[0] as { outcome: string; correction?: string };
  assert.equal(row.outcome, 'partial');
  assert.match(row.correction ?? '', /the server dropped: x/);
  assert.equal(bridge.turnStates.get('thread-1'), 'actions_partial');
});

test('the model gate: a model with no profile and test is taken out of what the Copilot may pick, and named; an active one is said to have no profile', () => {
  const room = roomOf('App');
  const cards = new Map<string, RoomModelCard>([
    ['kept', { id: 'kept', skill: 'app-video-alpha', status: 'active', tested: true }],
    ['untested', { id: 'untested', skill: 'app-video-alpha', status: 'active', tested: false }],
  ]);
  const turn = (state: Record<string, unknown>): CopilotTurn => ({ ...TURN, generator: 'video', request: { userMessage: 'pick a model', currentState: state } });
  const offered = turn({ selectedModel: 'kept', availableModels: ['kept', 'untested', 'unprofiled'] });
  assert.equal(copilotActiveModel(offered), 'kept');
  assert.equal(copilotActiveModel({ ...TURN, request: { currentState: { model: 'img-1' } } }), 'img-1', 'the image page names it `model`');
  assert.equal(copilotActiveModel(TURN), undefined);
  assert.deepEqual(copilotKnowledgeModels(offered), ['kept'], 'a video turn loads only the active family');
  assert.deepEqual(copilotKnowledgeModels({ ...offered, generator: 'model' }), ['kept', 'untested', 'unprofiled'], 'a 3D workflow loads every offered family it may use');
  assert.deepEqual(copilotKnowledgeModels({ ...offered, generator: 'storyboard' }), ['kept', 'untested', 'unprofiled'], 'a storyboard prompt may be rendered by every offered family');
  const board = { ...TURN, generator: 'canvas', request: { currentState: { models: { image: ['img-a', 'img-b'], video: ['vid-a', 'img-a'] } } } };
  assert.deepEqual(copilotKnowledgeModels(board), ['img-a', 'img-b', 'vid-a'], 'a canvas loads the families of the image and video models it offers, each once');
  const closed = copilotClosedModels(offered, room, cards);
  assert.deepEqual(closed, ['untested', 'unprofiled']);

  const brief = copilotMessage(offered, false, { product: 'App', mcpServer: '' }, { images: [], problems: [] }, closed);
  assert.match(brief, /Model gate: the page also offers untested, unprofiled, with no profile and test in this room yet\. Closed to you/);
  const state = JSON.parse(brief.slice(brief.indexOf('Current generator state (JSON):\n') + 'Current generator state (JSON):\n'.length, brief.indexOf('\n\nMessage:'))) as { availableModels: string[] };
  assert.deepEqual(state.availableModels, ['kept'], 'the closed ids are not among the models it may set');
  assert.doesNotMatch(brief, /The active model/, 'the active model has its profile');

  // The active model is itself closed -- even when the page left it out of availableModels.
  const blind = turn({ selectedModel: 'unprofiled', availableModels: ['kept'] });
  assert.deepEqual(copilotClosedModels(blind, room, cards), ['unprofiled']);
  assert.match(copilotMessage(blind, false, { product: 'App', mcpServer: '' }, { images: [], problems: [] }, ['unprofiled']), /The active model unprofiled is one of them: work only from the limits this brief states.*say that its profile is missing/);

  // No gate where the room has no family skill for the generator, and none without closed ids.
  assert.deepEqual(copilotClosedModels({ ...offered, generator: 'audio' }, room, cards), []);
  const open = copilotMessage(offered, false);
  assert.doesNotMatch(open, /Model gate/);
  assert.match(open, /"unprofiled"/, 'ungated: the state goes as the page sent it');
});
