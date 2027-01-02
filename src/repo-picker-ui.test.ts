/**
 * The repository picker and the two rail filters, asserted against the panel's
 * SOURCE -- the idiom this repository already uses for UI (accounts-ui.test.ts).
 *
 * Two kinds of check live here, and the difference matters:
 *
 *   - Source assertions, for the properties that are invisible until someone
 *     is hurt by them: which control comes first in a row whose DOM order IS
 *     its visual order, and whether filtering happens before the row cap.
 *   - One EXECUTABLE test of the filter predicate, extracted from the file and
 *     run. A source check can prove the call is in the right place; only
 *     running it proves the answer is right.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const app = () => readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
const css = () => readFile(join(process.cwd(), 'web', 'app.css'), 'utf8');

describe('the repository picker', () => {
  it('is the FIRST control in the composer tool row', async () => {
    // The owner asked for it far left, and in this markup source order IS
    // visual order -- `.fo-tools` is a plain flex row with no `order` rules.
    // A later edit that inserts anything above it moves the picker without
    // anyone noticing, so the position is pinned rather than assumed.
    const src = await app();
    const tools = src.indexOf('<div class="fo-tools">');
    assert.notEqual(tools, -1, 'the tool row exists');

    const picker = src.indexOf('data-menu="repo"', tools);
    const model = src.indexOf('<select data-model', tools);
    assert.notEqual(picker, -1, 'the picker is in the tool row');
    assert.notEqual(model, -1, 'the model picker is in the tool row');
    assert.ok(picker < model, 'the repository picker comes before the model picker');
  });

  it('has no `order` rule that could undo that position', async () => {
    // The assertion above is only as good as the claim that source order wins.
    // If a rule ever sets `order` inside the tool row, first-in-source stops
    // meaning leftmost and the test above becomes a comforting lie.
    const sheet = await css();
    const block = sheet.slice(sheet.indexOf('.fo-tools {'));
    const scoped = block.slice(0, block.indexOf('\n.fo-send'));
    assert.equal(/\border\s*:/.test(scoped), false, 'nothing reorders the tool row');
  });

  it('reuses the exclusive menu idiom rather than inventing a dropdown', async () => {
    // `name="fo-menu"` is what makes the browser close the others when one
    // opens. A picker without it leaves two panels stacked over the composer.
    const src = await app();
    const tag = src.match(/<details class="fo-menu fo-repo"[^>]*>/);
    assert.ok(tag, 'the picker is a details menu');
    assert.match(tag[0], /name="fo-menu"/, 'it joins the exclusive group');
  });

  it('never offers to retarget a session that is already open', async () => {
    // The measured danger: a live session's worktrees, branches and running
    // jobs were all resolved against its folder. The list refuses to draw
    // choices while a session exists, and says why rather than going blank.
    const src = await app();
    const fn = src.slice(src.indexOf('function renderRepoList('));
    const body = fn.slice(0, fn.indexOf('\n  async function refreshRepos('));
    assert.match(body, /const open = state\.sessionId !== null/, 'it checks for an open session');
    assert.match(body, /Picking a folder below starts a new session there/, 'and explains rather than just disabling');
  });

  it('checks a folder in ONE place: where the session is created', async () => {
    /**
     * A second route that takes a path from a client was considered and
     * rejected: it would answer about a filesystem that can change before the
     * session is created, and it would put another path-taking endpoint into a
     * daemon that runs shell commands, to say what session creation already
     * says. This pins that there is no such route and no caller of one.
     */
    const src = await app();
    assert.equal(src.includes('/api/repos/check'), false, 'the panel asks no separate check route');

    const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
    assert.equal(daemon.includes("'/api/repos/check'"), false, 'and the daemon serves none');

    // checkRepoPath is called from exactly three places, all inside session
    // creation: an explicit workDir; a Playbook's own saved folder; and, for a
    // Playbook with no folder anywhere in its chain, the folder the picker
    // sent (playbook-repo.test.ts).
    const calls = daemon.match(/checkRepoPath\(/g) ?? [];
    assert.equal(calls.length, 3, `three call sites, found ${calls.length}`);
  });

  it('shows the daemon\'s own refusal when a typed folder is rejected', async () => {
    // The 400 carries a sentence naming the path and what was wrong with it.
    // Swallowing it, or replacing it with "could not start a session", is the
    // failure this picker exists to remove.
    const src = await app();
    const fn = src.slice(src.indexOf('async function ensureSession('));
    const body = fn.slice(0, fn.indexOf('\n  /** The request itself'));
    assert.match(body, /catch \(e\)/, 'the refusal is caught');
    assert.match(body, /err\.textContent = said/, 'and shown as the daemon wrote it');
    assert.match(body, /repoNew\(\)\.hidden = false/, 'with the field reopened to act on');
    assert.match(body, /throw e;/, 'and still rethrown, so callers behave as before');
  });

  it('never reaches a `const` element handle from a function defined above it', async () => {
    /**
     * MEASURED 2026-09-22, and it was a real crash, not a style point.
     *
     * `renderRepoFace` and `renderRepoList` are called from `openSession` and
     * `newSession`, both defined far ABOVE the picker block. Function
     * declarations hoist, so those calls resolve -- but the element handles did
     * not: they were `const`, and a `const` is in its temporal dead zone until
     * its own line runs. Opening a session threw
     * `ReferenceError: Cannot access 'repoMenu' before initialization`, and the
     * source-parsing tests above all passed against it, because none of them
     * runs the file.
     *
     * The fix is that the handles are FUNCTIONS, which hoist like their callers.
     * This test pins that, since `const repoMenu = $(...)` reads as the more
     * natural thing to write and is what a later edit would reach for.
     */
    const src = await app();
    for (const name of ['repoMenu', 'repoName', 'repoList', 'repoNew', 'repoPath', 'repoErr']) {
      assert.match(
        src,
        new RegExp(`function ${name}\\(\\)`),
        `${name} must be a hoisted function, not a const in a dead zone`,
      );
      assert.equal(
        new RegExp(`const ${name}\\s*=`).test(src),
        false,
        `${name} is a const again -- opening a session will throw before its line runs`,
      );
    }
  });

  it('calls renderRepoFace only through hoisted declarations', async () => {
    // The other half of the same hazard: the render functions themselves are
    // called from above, so they must be declarations too. An arrow assigned
    // to a const would fail identically and just as invisibly.
    const src = await app();
    for (const fn of ['renderRepoFace', 'renderRepoList', 'shortRepo', 'nextRepo', 'chooseRepo', 'startSession']) {
      assert.match(src, new RegExp(`function ${fn}\\(`), `${fn} must be a hoisted declaration`);
    }
  });

  it('declares `transferring` in mount(), where renderRepoFace reads it', async () => {
    // MEASURED 2027-01-02: it was declared in livePreview() and read in mount().
    // renderRepoFace threw `transferring is not defined` at start, so the panel
    // showed no sessions and no models while the daemon served both.
    const src = await app();
    const mount = src.indexOf('export function mount(');
    const decl = src.indexOf('let transferring = false;');
    assert.notEqual(decl, -1, 'the flag is declared');
    assert.equal(src.indexOf('let transferring', decl + 1), -1, 'and only once');
    assert.ok(decl > mount, 'inside mount(), not in a function above it');
    assert.ok(decl < src.indexOf('  function renderRepoFace('), 'before its reader, which is called early');
  });

  it('survives being CALLED before its own block has run', async () => {
    /**
     * The same hazard, executed rather than described.
     *
     * There is no DOM here -- `client-nan.test.ts` records why adding one for
     * a single check costs more than it saves -- so this builds the smallest
     * thing that reproduces the ordering: the picker's declarations, with a
     * call placed ABOVE them, exactly as `openSession` sits above the block in
     * app.js. If a handle goes back to being a `const`, this throws the real
     * ReferenceError instead of asserting about the text of the file.
     */
    const src = await app();

    const grab = (name: string): string => {
      const at = src.indexOf(`  function ${name}(`);
      assert.notEqual(at, -1, `${name} exists in web/app.js`);
      const end = src.indexOf('\n  }', at);
      assert.notEqual(end, -1, `${name} closes`);
      return src.slice(at, end + 4);
    };

    // The accessors, copied out of the real file, in the real order.
    const accessors = ['repoMenu', 'repoName', 'repoList', 'repoNew', 'repoPath', 'repoErr']
      .map((n) => {
        const line = src.match(new RegExp(`^  function ${n}\\(\\) \\{.*$`, 'm'));
        assert.ok(line, `${n} is declared on one line`);
        return line[0];
      })
      .join('\n');

    const program = `
      const seen = [];
      // The call from ABOVE, standing in for openSession/newSession.
      early();
      function early() { return repoMenu(); }
      ${accessors}
      function $(sel) { seen.push(sel); return { dataset: {}, style: {} }; }
      return seen;
    `;

    // eslint-disable-next-line no-new-func
    const run = new Function(program) as () => string[];
    const selectors = run();
    assert.deepEqual(selectors, ['[data-menu="repo"]'], 'the early call resolved instead of throwing');

    // And the control: the shape this REPLACED must still fail, or the test
    // above would pass for a reason unrelated to hoisting.
    const broken = `
      early();
      function early() { return repoMenu; }
      const repoMenu = 1;
    `;
    assert.throws(
      // eslint-disable-next-line no-new-func
      () => (new Function(broken) as () => unknown)(),
      /before initialization/,
      'the const form is genuinely the failure this guards',
    );
  });

  it('sends the chosen folder when a session is created', async () => {
    // The whole point. `host.workDir` stays the DEFAULT so the editor keeps
    // its workspace; the picker overrides it only once the owner has chosen.
    const src = await app();
    assert.match(src, /const wanted = nextRepo\(\);/, 'the request uses the same resolver as the face');
    assert.match(
      src,
      /return state\.repo \?\? host\.workDir \?\? state\.repos\[0\] \?\? '\.';/,
      'picker, then host, then a folder the owner added, then the daemon',
    );
    // And that value is what actually goes in the body, rather than being
    // recomputed there and drifting from the one the failure message names.
    assert.match(src, /await startSession\(wanted, seed\)/, 'the same value is sent');
    assert.match(src, /^\s*workDir,$/m, 'and passed through, not rebuilt');
  });

  it('remembers the choice under the key it is read back from', async () => {
    // Measured 2026-10-01: written to 'fo-repo', read from key('repo'), so a
    // reload forgot it and sessions fell back to the daemon's System32 cwd.
    const src = await app();
    const fn = src.slice(src.indexOf('  function chooseRepo('));
    const body = fn.slice(0, fn.indexOf('\n  }'));
    assert.match(body, /localStorage\.setItem\(key\('repo'\), p\)/, 'written under key(repo)');
    assert.match(src, /localStorage\.getItem\(key\('repo'\)\)/, 'and read under the same key');
  });

  it('opens a NEW session when a folder is picked while one is open', async () => {
    // The open session is never retargeted, but the pick must not vanish
    // either: before, the face kept the old folder and the pick looked ignored.
    const src = await app();
    const fn = src.slice(src.indexOf('  function chooseRepo('));
    const body = fn.slice(0, fn.indexOf('\n  }'));
    assert.match(body, /newSession\(\);/, 'a pick on an open session starts a new one');
    const list = src.slice(src.indexOf('function renderRepoList('));
    const listBody = list.slice(0, list.indexOf('\n  async function refreshRepos('));
    assert.equal(/Picking a folder below starts a new session there[^\n]*\n\s*list\.append\(p\);\n\s*return;/.test(listBody), false, 'the folders are still listed under the note');
  });

  it('keeps the backslashes of the path hint', async () => {
    // The markup is a JS template literal: `\t` in "C:\Users\you\projects\thing"
    // became a TAB and the hint read "C:Usersyouprojects hing".
    const src = await app();
    const tag = src.match(/placeholder="C:[^"]*thing"/);
    assert.ok(tag, 'the hint exists');
    // eslint-disable-next-line no-new-func -- evaluate it the way the browser does
    const rendered = new Function(`return \`${tag[0]}\`;`)() as string;
    assert.equal(rendered, 'placeholder="C:\\Users\\you\\projects\\thing"');
  });
});

describe('the two rail filters', () => {
  it('filter BEFORE the row cap', async () => {
    // Measured consequence of the other order: a session matching the word at
    // row 41 never appears, and the rail says nothing matched a list it never
    // looked at. Both orders "work"; only one is honest.
    const src = await app();
    const fn = src.slice(src.indexOf('function renderSessions('));
    const body = fn.slice(0, fn.indexOf('\n  function renderRepoFilter('));

    // `mine`: the sessions minus the app's Copilot ones, which have their own
    // section (2026-10-12); the list above is filtered from what is left.
    const filtered = body.indexOf('filterSessions(mine');
    const capped = body.indexOf('shown.slice(0, SESSION_ROWS)');
    assert.notEqual(filtered, -1, 'the filter runs');
    assert.notEqual(capped, -1, 'the cap is applied');
    assert.ok(filtered < capped, 'filtering happens first');
  });

  it('say WHICH filter emptied the list', async () => {
    // An empty rail over a full store reads as data loss. The three messages
    // name the cause, and are distinct from "No sessions yet."
    const src = await app();
    assert.match(src, /No sessions match that word in that folder\./);
    assert.match(src, /No sessions match that word\./);
    assert.match(src, /No sessions in that folder\./);
    assert.match(src, /No sessions yet\./, 'and the empty store still has its own');
  });

  it('say when the cap is hiding matches', async () => {
    const src = await app();
    assert.match(src, /Showing \$\{SESSION_ROWS\} of \$\{shown\.length\}/, 'the count is reported');
  });

  it('sit outside the scroll, so they cannot scroll away from their own effect', async () => {
    const src = await app();
    const filter = src.indexOf('class="fo-rail-filter"');
    const scroll = src.indexOf('class="fo-rail-scroll"');
    assert.notEqual(filter, -1, 'the filter row exists');
    assert.ok(filter < scroll, 'and it is above the scrolling area');
  });

  it('never change where the next session would run', async () => {
    // Narrowing a list is a way of LOOKING. A filter that also retargeted the
    // composer would be a surprise nobody could predict from the control.
    const src = await app();
    const find = src.slice(src.indexOf("$('[data-session-find]').oninput"));
    const both = find.slice(0, find.indexOf('/**', 10));
    assert.equal(/state\.repo\s*=/.test(both), false, 'the filters never touch the picker');
    assert.equal(/ensureSession|\/api\/session\b/.test(both), false, 'and never create or modify a conversation');
  });
});

describe('the filter predicate, actually run', () => {
  /**
   * Lifted out of app.js and evaluated.
   *
   * The file is a browser module that calls `document` at import time, so it
   * cannot simply be imported here. Extracting the one pure function keeps the
   * test honest about WHICH code it ran: if the function is renamed or its
   * shape changes, this fails to find it rather than quietly testing a copy.
   */
  async function predicate(): Promise<(s: unknown[], w: string, r: string) => unknown[]> {
    const src = await app();
    const start = src.indexOf('  function filterSessions(');
    assert.notEqual(start, -1, 'filterSessions exists in web/app.js');
    const end = src.indexOf('\n  }', start);
    assert.notEqual(end, -1, 'and it closes');
    const text = src.slice(start, end + 4);
    const keyStart = src.indexOf('  function repoKey(');
    assert.notEqual(keyStart, -1, 'repoKey exists in web/app.js');
    const keyText = src.slice(keyStart, src.indexOf('\n  }', keyStart) + 4);
    // eslint-disable-next-line no-new-func
    return new Function(`const state = { showDone: true, doneIds: new Set(), personal: { tags: { a1: ['refund', 'topaz'], b2: ['security'] } } }; ${keyText}; ${text}; return filterSessions;`)() as (s: unknown[], w: string, r: string) => unknown[];
  }

  const rows = [
    { id: 'a1', title: 'Topaz refund', workDir: 'C:\\repo\\stvorio' },
    { id: 'b2', title: 'Anon RLS hole', workDir: 'C:\\repo\\stvorio' },
    { id: 'c3', title: 'Repo picker', workDir: 'C:\\repo\\senka' },
    { id: 'd4', title: '', workDir: 'C:\\repo\\senka' },
  ];

  it('matches a word anywhere in the name, ignoring case', async () => {
    const f = await predicate();
    assert.deepEqual((f(rows, 'REFUND', '') as { id: string }[]).map((r) => r.id), ['a1']);
    assert.deepEqual((f(rows, 'rls', '') as { id: string }[]).map((r) => r.id), ['b2']);
  });

  it('returns everything for an empty or blank word', async () => {
    const f = await predicate();
    assert.equal(f(rows, '', '').length, 4);
    assert.equal(f(rows, '   ', '').length, 4, 'whitespace is not a search');
  });

  it("finds this person's exact #tag, including an AND of two tags", async () => {
    const f = await predicate();
    assert.deepEqual((f(rows, '#topaz', '') as { id: string }[]).map((r) => r.id), ['a1']);
    assert.deepEqual((f(rows, '#topaz #refund', '') as { id: string }[]).map((r) => r.id), ['a1']);
    assert.equal(f(rows, '#missing', '').length, 0);
  });

  it('exclude hides the chosen folder and keeps every other', async () => {
    const f = (await predicate()) as (s: unknown[], w: string, r: string, x?: boolean) => { id: string }[];
    assert.deepEqual(f(rows, '', 'C:\\repo\\senka', true).map((r) => r.id), ['a1', 'b2']);
    assert.equal(f(rows, '', '', true).length, 4, 'no folder chosen: exclude hides nothing');
  });

  it('filters by repository exactly, never by name fragment', async () => {
    const f = await predicate();
    assert.deepEqual((f(rows, '', 'C:\\repo\\senka') as { id: string }[]).map((r) => r.id), ['c3', 'd4']);
    assert.equal(f(rows, '', 'C:\\repo').length, 0, 'a parent folder matches nothing');
  });

  it('puts every worktree of one repository, and every spelling of its path, under it', async () => {
    // The owner's ask, 2026-09-28: one entry per repository worked in. The
    // live rail offered `senka` twice plus `live` and `auto-merge` -- two
    // spellings of one folder and two worktrees of the same repository.
    const f = await predicate();
    const mixed = [
      { id: 'w1', title: 'main', workDir: 'C:\\Users\\A\\senka', repo: 'C:\\Users\\A\\senka' },
      { id: 'w2', title: 'slashes', workDir: 'C:/Users/A/senka', repo: 'C:\\Users\\A\\senka' },
      { id: 'w3', title: 'live', workDir: 'C:\\Users\\A\\senka-wt\\live', repo: 'C:\\Users\\A\\senka' },
      { id: 'w4', title: 'old daemon', workDir: 'c:/users/a/senka/' },
      { id: 'w5', title: 'other', workDir: 'C:\\Users\\A\\senka-os', repo: 'C:\\Users\\A\\senka-os' },
    ];
    assert.deepEqual((f(mixed, '', 'c:/users/a/senka') as { id: string }[]).map((r) => r.id), ['w1', 'w2', 'w3', 'w4']);
    assert.deepEqual((f(mixed, '', 'C:\\Users\\A\\senka-os') as { id: string }[]).map((r) => r.id), ['w5'], 'a name prefix is another repository');
  });

  it('combines the two with AND', async () => {
    const f = await predicate();
    assert.deepEqual((f(rows, 'picker', 'C:\\repo\\senka') as { id: string }[]).map((r) => r.id), ['c3']);
    assert.equal(f(rows, 'picker', 'C:\\repo\\stvorio').length, 0, 'right word, wrong folder');
  });

  it('falls back to the id for a session with no name', async () => {
    const f = await predicate();
    assert.deepEqual((f(rows, 'd4', '') as { id: string }[]).map((r) => r.id), ['d4']);
  });

  it('does not lose a row whose folder is missing, unless a folder is chosen', async () => {
    // Very old logs may carry no workDir at all. They must stay visible in the
    // unfiltered rail rather than vanishing because of a field they predate.
    const f = await predicate();
    const legacy = [...rows, { id: 'e5', title: 'ancient' }];
    assert.equal(f(legacy, '', '').length, 5, 'visible with no folder filter');
    assert.equal(f(legacy, '', 'C:\\repo\\senka').length, 2, 'and excluded from a specific folder');
  });
});

describe('the repository filter entries, actually run', () => {
  function liftFn(src: string, name: string): string {
    const start = src.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, `${name} exists in web/app.js`);
    return src.slice(start, src.indexOf('\n  }', start) + 4);
  }

  async function entries(sessions: unknown[]): Promise<{ value: string; label: string }[]> {
    const src = await app();
    const options: { value: string; textContent: string; title: string }[] = [];
    const sel = {
      value: '',
      get options() {
        return options;
      },
      replaceChildren: () => options.splice(0),
      append: (o: { value: string; textContent: string; title: string }) => options.push(o),
    };
    const env = {
      $: () => sel,
      document: { createElement: () => ({ value: '', textContent: '', title: '' }) },
      state: { sessions, filterRepo: '', repoCwd: 'C:\\Users\\A\\senka' },
      localStorage: { setItem: () => {} },
      key: (k: string) => k,
    };
    const body = `${liftFn(src, 'repoKey')}\n${liftFn(src, 'shortRepo')}\n${liftFn(src, 'renderRepoFilter')}\nrenderRepoFilter();`;
    // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
    new Function(...Object.keys(env), body)(...Object.values(env));
    return options.map((o) => ({ value: o.value, label: o.textContent }));
  }

  it('offers All plus one entry per repository, not per folder', async () => {
    // The exact set measured on the live rail 2026-09-28, with the daemon's
    // `repo` answer attached: five folders, two repositories.
    const got = await entries([
      { id: '1', workDir: 'C:\\Users\\A\\senka', repo: 'C:\\Users\\A\\senka' },
      { id: '2', workDir: 'C:\\Users\\A\\senka-wt\\live', repo: 'C:\\Users\\A\\senka' },
      { id: '3', workDir: 'c:\\Users\\A\\GitHub\\stvorio-development\\', repo: 'C:\\Users\\A\\GitHub\\stvorio-development' },
      { id: '4', workDir: 'C:/Users/A/senka', repo: 'C:\\Users\\A\\senka' },
      { id: '5', workDir: 'C:/Users/A/senka-wt/auto-merge', repo: 'C:\\Users\\A\\senka' },
    ]);
    assert.deepEqual(got.map((o) => o.label), ['All', 'senka', 'stvorio-development']);
  });
});

describe('the exclude button', () => {
  it('sits among the folder chips and inverts the personal-folder filter', async () => {
    const src = await app();
    const chips = src.slice(src.indexOf('function renderFolderChips'), src.indexOf('async function loadPersonal'));
    assert.ok(chips.includes('dataset.sessionExclude'), 'the chip row draws it');
    assert.ok(src.includes('folderBySession) === state.selectedFolder) !== state.filterExclude'), 'and the folder filter honours it');
  });
});

describe('the exclude button with a personal folder chosen', () => {
  it('inverts only the folder, never the repository select at the same time', async () => {
    const src = await app();
    assert.ok(src.includes('state.filterRepo, state.filterExclude && state.selectedFolder == null)'), 'the repository filter is inverted only when no personal folder is chosen');
  });
});

describe('the drawer under the find row (owner, 2026-12-26)', () => {
  type El = {
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: El[];
    textContent: string;
    value: string;
    title: string;
    type: string;
    className: string;
    hidden: boolean;
    focused: number;
    onclick: unknown;
    onkeydown: unknown;
    setAttribute(k: string, v: string): void;
    replaceChildren(...xs: El[]): void;
    matches(): boolean;
    focus(): void;
    readonly lastElementChild: El | undefined;
  };
  const el = (): El => {
    const e: El = {
      dataset: {},
      attrs: {},
      children: [],
      textContent: '',
      value: '',
      title: '',
      type: '',
      className: '',
      hidden: false,
      focused: 0,
      onclick: null,
      onkeydown: null,
      setAttribute: (k, v) => void (e.attrs[k] = v),
      replaceChildren: (...xs) => void (e.children = xs),
      matches: () => false,
      focus: () => void e.focused++,
      get lastElementChild() {
        return e.children[e.children.length - 1];
      },
    };
    return e;
  };
  const lift = (src: string, name: string): string => {
    const start = src.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, `${name} exists in web/app.js`);
    return src.slice(start, src.indexOf('\n  }', start) + 4);
  };
  const run = <T>(src: string, names: string[], give: string, env: Record<string, unknown>): T =>
    new Function(...Object.keys(env), `${names.map((n) => lift(src, n)).join('\n')}\nreturn ${give};`)(...Object.values(env)) as T;

  it('stays open while folders and tags are picked', async () => {
    const state = { findOpen: true, selectedFolder: null as string | null, filterWord: '' };
    const { selectFolder, toggleFindTag } = run<{ selectFolder(id: string): void; toggleFindTag(tag: string): void }>(
      await app(), ['selectFolder', 'toggleFindTag'], '{ selectFolder, toggleFindTag }', {
        state,
        $: () => el(),
        renderSessions: () => {},
        localStorage: { setItem: () => {} },
        key: (k: string) => k,
        saveRail: () => {},
      });
    selectFolder('house');
    assert.equal(state.selectedFolder, 'house');
    toggleFindTag('kuća');
    assert.equal(state.filterWord, '#kuća');
    assert.equal(state.findOpen, true, 'the panel is the owner\'s to close');
  });

  it('opens on a click of the magnifier and by nothing else', async () => {
    const src = await app();
    const css = await readFile(join(process.cwd(), 'web', 'app.css'), 'utf8');
    const opening = [...src.matchAll(/setFind\(([^)]*)\)/g)].map((m) => m[1]).filter((arg) => arg !== 'open' && arg !== 'false');
    assert.deepEqual(opening, ['!state.findOpen'], 'one call can open it');
    assert.match(src, /button\.onclick = \(\) => setFind\(!state\.findOpen\);/, 'and that call is the click');
    assert.deepEqual([...src.matchAll(/state\.findOpen = ([^;]+);/g)].map((m) => m[1]), ['open'], 'there is no other write');
    const drawer = src.slice(src.indexOf('  function drawerWord('), src.indexOf('  function renderTagChips('));
    assert.doesNotMatch(drawer, /mouseenter|mouseover|pointerenter|pointerover|onmouse|onpointer/, 'no pointer passing over it is listened to');
    const grows = [...css.matchAll(/([^{}]+)\{[^}]*grid-template-rows: 1fr/g)].map((m) => m[1]!.trim()).filter((sel) => sel.includes('fo-rail-drawer'));
    assert.deepEqual(grows, [':is(.fo-rail-drawer[data-open="on"], .fo-rail-drawer[data-drag])'], 'the panel opens for that state alone, never for :hover');
    const panel = src.slice(src.indexOf('data-rail-drawer inert'), src.indexOf('class="fo-rail-scroll"'));
    for (const part of ['data-session-find', 'data-rail-folders', 'data-rail-tags']) assert.ok(panel.includes(part), `${part} waits in the panel`);
  });

  it('lights a dot on the side that works out of sight, and puts it out when that work ends', async () => {
    const side = (kind: string) => {
      const b = el();
      b.dataset['kind'] = kind;
      b.children = [el(), el()];
      return b;
    };
    const bar = el();
    bar.children = [side('work'), side('chat')];
    const state = {
      chats: false,
      workspaceMode: 'coding',
      selectedFolder: null,
      sessions: [{ id: 'w' }, { id: 'c', chatSession: true }],
      running: new Set(['c']),
    };
    const draw = run<() => void>(await app(), ['renderCategories'], 'renderCategories', {
      state,
      $: (sel: string) => (sel === '[data-categories]' ? bar : el()),
      tr: (en: string) => en,
      chooseCategory: () => {},
    });
    const live = () => bar.children.map((b) => b.dataset['live']);
    draw();
    assert.deepEqual(live(), ['off', 'on'], 'a chat works while Sessions is on screen');
    assert.equal(bar.dataset['on'], 'work', 'the thumb is under the chosen side');
    state.running = new Set();
    draw();
    assert.deepEqual(live(), ['off', 'off'], 'its turn ended: the dot is out');
    state.chats = true;
    state.running = new Set(['w', 'c']);
    draw();
    assert.deepEqual(live(), ['on', 'off'], 'on Chats only Sessions is marked, never the side on screen');
    state.running = new Set(['c']);
    draw();
    assert.deepEqual(live(), ['off', 'off'], 'the side on screen says its own work in its rows');
  });

  it('offers every tag, narrows them with its own find box, and keeps what was chosen', async () => {
    const names = ['kuća', 'render', 'video', 'stvorio', 'senka', 'sajt', 'dizajn', 'ponuda', 'blender', 'modeli', 'provera', 'izveštaj'];
    const bar = el();
    const find = el();
    const state = {
      findOpen: true,
      filterWord: '#video',
      sessionId: null,
      sessions: names.map((t, i) => ({ id: `s${i}`, autoTags: [t] })),
      personal: { tags: {} },
    };
    const draw = run<() => void>(await app(), ['fold', 'allTags', 'chosenTags', 'drawerWord', 'renderTagChips'], 'renderTagChips', {
      state,
      $: (sel: string) => (sel === '[data-rail-tags]' ? bar : find),
      document: { createElement: el },
      localStorage: { getItem: () => null },
      key: (k: string) => k,
      toggleFindTag: () => {},
    });
    const shown = () => bar.children.map((c) => c.textContent);
    draw();
    assert.equal(bar.children.length, names.length, 'all twelve, where the rail used to stop at the eight most used');
    assert.equal(bar.dataset['total'], '12', 'and the count of all of them');
    find.value = 'Kuc';
    draw();
    assert.deepEqual(shown(), ['#kuća'], 'the drawer find narrows the offer, diacritics folded');
    assert.equal(state.filterWord, '#video', 'narrowing the offer never touches the choice');
    state.findOpen = false;
    draw();
    assert.equal(bar.children.length, names.length, 'a closed drawer narrows nothing');
    assert.equal(bar.children.find((c) => c.textContent === '#video')?.attrs['aria-pressed'], 'true', 'the chosen tag is still marked');
  });
});
