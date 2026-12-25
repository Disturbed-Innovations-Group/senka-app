/**
 * The per-person reply language (reply-lang.ts): English by default for everyone
 * (the owner of a fresh install too), each person's own pick in Settings -> Profile, and every
 * model-facing prompt built in the language of the person the reply goes to.
 */

import { strict as assert } from 'node:assert';
import { request } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  REPLY_LANGS,
  REPLY_LANG_OPTIONS,
  defaultReplyLang,
  panelLang,
  parseReplyLang,
  replyLangFor,
  replyLangKey,
  replyLanguageInstruction,
  withReplyLanguage,
} from './reply-lang.ts';
import { withIdentity, runAgentLoop } from './agent-loop.ts';
import { latinTurn } from './latin.ts';
import { supervisorSystem } from './supervisor.ts';
import { namePrompt } from './auto-name.ts';
import { journalTool, todoTool, JOURNAL_TOOL, TODO_TOOL } from './owner-tools.ts';
import { Profiles, profilesFile } from './profiles.ts';
import { invite } from './people.ts';
import { Daemon } from './daemon.ts';
import type { Person } from './auth.ts';
import type { Provider, Turn } from './providers.ts';

const PEOPLE: readonly Person[] = [
  { name: 'Korisnik', hash: 'a'.repeat(64), owner: true },
  { name: 'Kolega', hash: 'b'.repeat(64) },
];

describe('who gets which language', () => {
  it('English is the default for anyone who is not the owner', () => {
    assert.equal(defaultReplyLang(), 'en');
    assert.equal(replyLangFor('Kolega', PEOPLE, () => undefined), 'en');
    // Nobody identifiable is never answered in a language chosen for someone else.
    assert.equal(replyLangFor(undefined, PEOPLE, () => 'sr'), 'en');
    assert.equal(replyLangFor('', PEOPLE, () => 'sr'), 'en');
  });

  it('the owner of a fresh install gets English too, and a stored Serbian stays -- as "owner" and on his named token', () => {
    assert.equal(replyLangFor('owner', PEOPLE, () => undefined), 'en');
    assert.equal(replyLangFor('Korisnik', PEOPLE, () => undefined), 'en');
    assert.equal(replyLangFor('owner', PEOPLE, () => 'sr'), 'sr');
    assert.equal(replyLangFor('Korisnik', PEOPLE, (k) => (k === 'owner' ? 'sr' : undefined)), 'sr');
  });

  it('a stored pick wins over the default, both ways', () => {
    assert.equal(replyLangFor('owner', PEOPLE, () => 'en'), 'en');
    assert.equal(replyLangFor('Kolega', PEOPLE, () => 'sr'), 'sr');
  });

  it('only known languages parse', () => {
    assert.deepEqual([...REPLY_LANGS].slice(0, 2), ['en', 'sr'], 'English first, then Serbian');
    for (const id of ['en', 'sr', 'de', 'fr', 'es', 'it', 'pt', 'ru', 'ar']) assert.equal(parseReplyLang(id), id);
    for (const bad of ['SR', 'DE', 'klingon', '', null, 1, undefined, {}]) assert.equal(parseReplyLang(bad), undefined);
  });

  it('every language has its own name in the picker and its English name in the prompt', () => {
    assert.equal(new Set(REPLY_LANGS).size, REPLY_LANGS.length, 'no language twice');
    assert.deepEqual(REPLY_LANG_OPTIONS.map((o) => o.id), [...REPLY_LANGS]);
    for (const o of REPLY_LANG_OPTIONS) assert.ok(o.label.trim() !== '', `${o.id} has a label`);
    assert.match(replyLanguageInstruction('de'), /^REPLY LANGUAGE: German\. .*is in German, /);
    assert.match(replyLanguageInstruction('ru'), /REPLY LANGUAGE: Russian\./);
    assert.match(replyLanguageInstruction('ar'), /^REPLY LANGUAGE: Arabic\. .*is in Arabic, /);
    assert.equal(REPLY_LANG_OPTIONS.find((o) => o.id === 'ar')?.label, 'العربية');
    for (const id of REPLY_LANGS) assert.doesNotMatch(replyLanguageInstruction(id), /undefined/);
  });

  it('the panel reads Serbian only for Serbian, English for every other language', () => {
    assert.equal(panelLang('sr'), 'sr');
    for (const id of REPLY_LANGS.filter((l) => l !== 'sr')) assert.equal(panelLang(id), 'en');
  });

  it('the answer labels are English for English and German readers, and German ones are told to translate them', () => {
    const de = withIdentity('base', 'gpt', 'GPT', undefined, 'de');
    assert.match(de, /\*\*What happened:\*\*/);
    assert.match(de, /translate the labels into German/);
    assert.ok(de.endsWith(replyLanguageInstruction('de')));
    assert.doesNotMatch(withIdentity('base', 'gpt', 'GPT', undefined, 'en'), /translate the labels/);
  });
});

describe('prompts are built in the chosen language', () => {
  it('the instruction names the language and overrides the rules files injected before it', () => {
    const en = replyLanguageInstruction('en');
    const sr = replyLanguageInstruction('sr');
    assert.match(en, /REPLY LANGUAGE: English/);
    assert.match(en, /overrides any other language rule/);
    assert.match(sr, /REPLY LANGUAGE: Serbian, in Latin script \(latinica\)/);
    assert.match(sr, /never Cyrillic/);
    assert.ok(withReplyLanguage('BASE', 'en').endsWith(en));
  });

  it("withIdentity puts the person's language LAST, after the identity lines", () => {
    const en = withIdentity('Respond in Serbian.', 'gpt', 'GPT', undefined, 'en');
    assert.ok(en.endsWith(replyLanguageInstruction('en')), 'the language line is the last word');
    assert.match(en, /\*\*What happened:\*\*/, 'the answer shape is given in English for an English reader');
    assert.doesNotMatch(en, /Šta se desilo/);

    const sr = withIdentity('base', 'gpt', 'GPT', undefined, 'sr');
    assert.ok(sr.endsWith(replyLanguageInstruction('sr')));
    assert.match(sr, /in Serbian latinica/);

    // Without a language (a caller that has no person): the behaviour before the setting.
    const none = withIdentity('base', 'gpt');
    assert.doesNotMatch(none, /REPLY LANGUAGE/);
    assert.match(none, /into the language the person writes in/);
  });

  it('the loop sends the language line to the model, and converts Cyrillic only for Serbian', async () => {
    const run = async (lang: 'en' | 'sr'): Promise<{ system: string; report: string }> => {
      let seen = '';
      const provider: Provider = {
        id: 'fake',
        capabilities: [],
        async send(_m, _t, system): Promise<Turn> {
          seen = system;
          return { text: 'Здраво, ово је готово.', toolCalls: [], stop: 'end' };
        },
      };
      const dir = await mkdtemp(join(tmpdir(), 'senka-lang-loop-'));
      try {
        const out = await runAgentLoop({ provider, ctx: { workDir: dir, scope: [] }, system: 'rules', task: 'say hi', replyLang: lang });
        return { system: seen, report: out.report };
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    };

    const en = await run('en');
    assert.ok(en.system.endsWith(replyLanguageInstruction('en')));
    assert.equal(en.report, 'Здраво, ово је готово.', 'an English reader gets the text as written');

    const sr = await run('sr');
    assert.ok(sr.system.endsWith(replyLanguageInstruction('sr')));
    assert.equal(sr.report, 'Zdravo, ovo je gotovo.', 'a Serbian reader gets latinica');
  });

  it('latinTurn converts for Serbian and for no language, never for English', () => {
    const turn: Turn = { text: 'Ћао', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'Готово' } }], stop: 'tools' };
    assert.equal(latinTurn(turn, {}, 'en'), turn);
    assert.equal(latinTurn(turn, {}, 'ru'), turn, 'a Russian reader keeps Cyrillic');
    assert.equal(latinTurn(turn, {}, 'de'), turn);
    const sr = latinTurn(turn, {}, 'sr');
    assert.equal(sr.text, 'Ćao');
    assert.deepEqual(sr.toolCalls[0]?.input, { report: 'Gotovo' });
    assert.equal(latinTurn(turn, {}).text, 'Ćao', 'no language: as before the setting');
  });

  it('the supervisor and the session namer write in the language given', () => {
    assert.match(supervisorSystem('en'), /in English \(keep the format keywords in English\)/);
    assert.match(supervisorSystem('sr'), /in Serbian latinica/);
    assert.match(supervisorSystem(), /in the same language as the task/);

    assert.match(namePrompt('napravi mi login', 'en'), /Write both in English, whatever language the request is in\./);
    assert.match(namePrompt('make a login', 'sr'), /Write both in Serbian latinica/);
    assert.match(namePrompt('make a login'), /Write both in the same language as the request\./);
  });

  it("the owner's-files tools follow the owner's language and keep their parsed keywords", () => {
    assert.equal(journalTool('sr').description, JOURNAL_TOOL.description);
    assert.equal(todoTool('sr').description, TODO_TOOL.description);
    const en = journalTool('en').description;
    assert.doesNotMatch(en, /Serbian latinica/);
    assert.match(en, /English -- but keep the point prefixes/);
    assert.match(en, /"Uzrok: \.\.\."/, 'the prefixes journal.ts files by stay');
    assert.doesNotMatch(todoTool('en').description, /Serbian latinica/);
    assert.equal(journalTool('en').name, 'journal');
  });
});

describe('the store', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('keeps the language through a name/role save, and the name through a language save', async () => {
    const root = await mkdtemp(join(tmpdir(), 'senka-lang-store-'));
    roots.push(root);
    const p = new Profiles(root);
    await p.setText('Kolega', 'Kolegin prikaz', 'Saradnik');
    await p.setReplyLang('Kolega', 'sr');
    assert.equal(p.get('Kolega').displayName, 'Kolegin prikaz');
    await p.setText('Kolega', 'Novo ime', '');
    assert.equal(p.get('Kolega').replyLang, 'sr');

    // From disk, through a fresh store.
    const again = new Profiles(root);
    await again.load();
    assert.equal(again.get('Kolega').replyLang, 'sr');
    assert.equal(again.get('Kolega').displayName, 'Novo ime');
  });

  it('never saves over a profiles file it could not read -- corrupt, or unreadable for any reason but ENOENT', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'senka-lang-store-'));
    roots.push(root);
    await writeFile(profilesFile(root), '{ not json', 'utf8');
    const p = new Profiles(root);
    await assert.rejects(p.setReplyLang('Kolega', 'sr'), /profiles were not saved: .*not valid JSON/);
    assert.equal(await readFile(profilesFile(root), 'utf8'), '{ not json', 'everyone else is still in the file');

    const root2 = await mkdtemp(join(tmpdir(), 'senka-lang-store-'));
    roots.push(root2);
    // A directory where the file should be: readFile fails with EISDIR, not ENOENT.
    await mkdir(profilesFile(root2));
    const q = new Profiles(root2);
    await q.load();
    assert.match(String(q.reason()), /could not be read/);
    await assert.rejects(q.setText('owner', 'x', 'y'), /profiles were not saved/);
  });

  it("the owner's two names share one language slot", () => {
    const stored = new Map<string, 'en' | 'sr'>([['owner', 'en']]);
    // Picked on the desktop (loopback 'owner'), honoured on his personal token too.
    assert.equal(replyLangFor('Korisnik', PEOPLE, (k) => stored.get(k)), 'en');
    // A colleague is never read from the owner's slot.
    assert.equal(replyLangFor('Kolega', PEOPLE, (k) => stored.get(k)), 'en');
    stored.set('owner', 'sr');
    assert.equal(replyLangFor('Kolega', PEOPLE, (k) => stored.get(k)), 'en');
    assert.equal(replyLangKey('Korisnik', PEOPLE), 'owner');
    assert.equal(replyLangKey('owner', PEOPLE), 'owner');
    assert.equal(replyLangKey('Kolega', PEOPLE), 'Kolega');
  });

  it('refuses a language it does not know, and drops one hand-edited in', async () => {
    const root = await mkdtemp(join(tmpdir(), 'senka-lang-store-'));
    roots.push(root);
    const p = new Profiles(root);
    await assert.rejects(p.setReplyLang('Kolega', 'klingon'), /not a reply language Senka knows/);
    await p.setReplyLang('Kolega', 'en');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(profilesFile(root), JSON.stringify({ Kolega: { replyLang: 'klingon', role: 'x' } }), 'utf8');
    const fresh = new Profiles(root);
    await fresh.load();
    assert.equal(fresh.get('Kolega').replyLang, undefined);
  });
});

describe('GET and PUT /api/profile/language', () => {
  const open: { close: () => Promise<void>; root: string }[] = [];
  afterEach(async () => {
    for (const u of open.splice(0)) {
      await u.close();
      await rm(u.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  /**
   * A request that is NOT treated as the loopback owner: a Host header that
   * is not a local name (auth.ts isLocalHost), so the personal token decides
   * who is asking -- the only way to reach a named person from a test, since
   * every fetch from here is loopback.
   */
  function call(port: number, method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: {
            host: token === null ? `127.0.0.1:${port}` : 'senka.office.test',
            ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async function boot(): Promise<{ port: number; root: string; token: string }> {
    const root = await mkdtemp(join(tmpdir(), 'senka-lang-http-'));
    // Invited BEFORE start: the daemon reads the people list once, at start.
    const token = await invite(root, 'Kolega');
    const daemon = new Daemon({ port: 0, stateRoot: root, system: 't', providers: [] });
    const { close, port } = await daemon.start();
    open.push({ close, root });
    return { port, root, token };
  }

  it('a colleague on a personal token starts in English, saves Serbian, and reads it back -- in their own slot', async () => {
    const { port, root, token } = await boot();

    const first = await call(port, 'GET', '/api/profile/language', token);
    assert.equal(first.status, 200);
    assert.equal(first.json['lang'], 'en');
    assert.equal(first.json['chosen'], false);
    assert.equal(first.json['default'], 'en');
    assert.deepEqual(
      (first.json['options'] as { id: string }[]).map((o) => o.id),
      [...REPLY_LANGS],
    );

    const put = await call(port, 'PUT', '/api/profile/language', token, { lang: 'sr' });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { ok: true, lang: 'sr' });

    const back = await call(port, 'GET', '/api/profile/language', token);
    assert.equal(back.json['lang'], 'sr');
    assert.equal(back.json['chosen'], true);

    const onDisk = JSON.parse(await readFile(profilesFile(root), 'utf8')) as Record<string, { replyLang?: string }>;
    assert.deepEqual(Object.keys(onDisk), ['Kolega'], 'stored under the token holder, nobody else');
    assert.equal(onDisk['Kolega']?.replyLang, 'sr');

    // The owner's own language is untouched by the colleague's save.
    const owner = await call(port, 'GET', '/api/profile/language', null);
    assert.equal(owner.json['lang'], 'en');
    assert.equal(owner.json['chosen'], false);
  });

  it('the owner (loopback) defaults to English, like every fresh install, and can switch to Serbian or German', async () => {
    const { port } = await boot();
    const first = await call(port, 'GET', '/api/profile/language', null);
    assert.equal(first.json['lang'], 'en');
    assert.equal(first.json['default'], 'en');
    const put = await call(port, 'PUT', '/api/profile/language', null, { lang: 'sr' });
    assert.deepEqual(put.json, { ok: true, lang: 'sr' });
    assert.equal((await call(port, 'GET', '/api/profile/language', null)).json['lang'], 'sr');
    assert.deepEqual((await call(port, 'PUT', '/api/profile/language', null, { lang: 'de' })).json, { ok: true, lang: 'de' });
  });

  it('refuses a language it does not know, and stores nothing', async () => {
    const { port, root, token } = await boot();
    const bad = await call(port, 'PUT', '/api/profile/language', token, { lang: 'klingon' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json['ok'], false);
    await assert.rejects(readFile(profilesFile(root), 'utf8'), /ENOENT/);
    assert.equal((await call(port, 'POST', '/api/profile/language', token, {})).status, 405);
  });
});
