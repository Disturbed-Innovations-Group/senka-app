/**
 * The Accounts screen, asserted against the panel's SOURCE.
 *
 * The panel has no DOM harness here, so these read web/settings-ui.js as text,
 * exactly as settings-secret.test.ts does for the key field. What they pin is
 * the small set of properties that would be invisible until someone got hurt:
 * that no credential can be typed into this section, that a control missing
 * for a measured reason still explains itself, and that the fallback command
 * is always offered rather than produced only on failure.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const read = () => readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

/** Just the accountsSection body, so a match cannot come from a neighbour. */
async function section(): Promise<string> {
  const src = await read();
  const start = src.indexOf('function accountsSection(');
  assert.notEqual(start, -1, 'the section exists');
  // The section after it opens with a doc comment, so the boundary is that
  // comment's first line rather than the function keyword.
  const end = src.indexOf('API keys: one provider dropdown, one field, Add.', start);
  assert.notEqual(end, -1, 'and it ends before the key section');
  return src.slice(start, end);
}

describe('the accounts section', () => {
  it('has no field a credential could be typed into', async () => {
    const body = await section();
    // The whole premise: signing in happens in the vendor's window. An input
    // here would be a place to paste a token, and the one next to it would be
    // where someone pastes a password next.
    assert.equal(/createElement\('input'\)|el\('input'/.test(body), false, 'no input element');
    assert.equal(body.includes("type = 'password'"), false, 'no password field');
    assert.equal(/<textarea|el\('textarea'/.test(body), false, 'no textarea');
    // A key-backed row (Kimi, DeepSeek) is reached with a key, so its key is
    // managed in its row -- but through the SHARED key editor, defined with the
    // key section, never through a field written into this one.
    assert.match(body, /keyEditor\(host, \{ names: a\.keyNames/, 'key rows delegate to the key editor');
  });

  it('offers ONE sign action: in when signed out, out when signed in', async () => {
    const body = await section();
    // "Sign in again" beside "Sign out" offered both directions at once; the
    // owner asked why he would sign in to something he was signed in to.
    assert.equal(body.includes('Sign in again'), false, 'no "Sign in again"');
    assert.match(body, /a\.state !== 'signed-in' && a\.canSignIn === true/, 'Sign in only while signed out');
  });

  it('changes a level through the per-provider route, never the whole overlay', async () => {
    const body = await section();
    // A whole-overlay PUT from a page holding a list read minutes ago would
    // write that stale list back. The daemon merges a rung against disk.
    assert.match(body, /\/api\/providers\/\$\{encodeURIComponent\(a\.providerId\)\}\/tiers/);
    assert.match(body, /\/api\/providers\/\$\{encodeURIComponent\(a\.providerId\)\}\/models/);
    assert.equal(/host\.api\('\/api\/providers'/.test(body), false, 'no whole-overlay call here');
  });

  it('never sends anything but a tool id and an action', async () => {
    const body = await section();
    // The command run is looked up from the fixed catalogue in accounts.ts, so
    // a request cannot name what gets executed. A POST body here would be the
    // way that stops being true.
    const post = body.match(/host\.api\(`\/api\/accounts\/[\s\S]{0,160}?\}\)/);
    assert.ok(post, 'the sign-in call exists');
    assert.equal(post[0].includes('body:'), false, 'it carries no body at all');
    assert.match(post[0], /encodeURIComponent\(a\.id\)/, 'and the id is escaped into the path');
  });

  it('reaches the daemon through host.api, never a bare fetch', async () => {
    const body = await section();
    // The rule arrived with the host.api change and is enforced repo-wide by
    // client.test.ts; asserted here too because this section was WRITTEN with
    // bare fetch and converted during the merge. A bare fetch sends no bearer
    // token and, in the editor webview, does not reach the daemon at all -- the
    // request simply goes nowhere, silently.
    assert.equal(/[^.]\bfetch\(/.test(body), false, 'no bare fetch in this section');
    assert.ok(body.includes('host.api('), 'it uses the host');
  });

  it('shows what the daemon said when an action is refused', async () => {
    const body = await section();
    // host.api THROWS with the daemon's own words on a non-2xx, and those words
    // are the answer: a 409 says the tool has no such command, is not installed,
    // or is not signed in. The first conversion swallowed them into an empty
    // object, leaving a disabled button and no reason on screen.
    assert.match(body, /catch \(e\)/, 'the refusal is caught with its error');
    assert.match(body, /e instanceof Error \? e\.message/, 'and its message is shown');
    assert.match(body, /btn\.disabled = false/, 'and the button comes back');
  });

  it('offers the exact command every time, not only when something fails', async () => {
    const body = await section();
    // MEASURED: a daemon running as a service may have no interactive desktop,
    // and `start` succeeds either way -- nothing in the daemon can tell. So
    // the command is shown whenever an action is taken, which is the owner's
    // chosen behaviour: a button, with the command as the way through when the
    // window never appears.
    assert.match(body, /if \(typeof data\.command === 'string'\)/, 'the command is used when present');
    assert.match(body, /If no window opened/, 'and introduced in the owner\u2019s terms');
    // It must not be gated behind a failure branch.
    // Not gated behind a failure branch: the window may fail to appear while
    // the POST itself succeeded, which is the whole reason the command is shown.
    assert.equal(/catch[\s\S]{0,60}commandLine/.test(body), false, 'not conditional on failure');
  });

  it('reads completion from the STATE, never from the child process', async () => {
    const body = await section();
    // The browser half of an OAuth flow outlives the process that opened it,
    // so exit 0 proves nothing. The screen polls the state it actually cares
    // about instead.
    assert.match(body, /host\.api\(`\/api\/accounts`\)/, 'it re-reads the state');
    assert.match(body, /fresh\.state !== before/, 'and waits for it to CHANGE');
  });

  it('explains a control that is missing for a measured reason', async () => {
    const body = await section();
    // Gemini has no logout subcommand, measured. A row with no button and no
    // sentence reads as a bug in Senka rather than a limit of the tool.
    assert.match(body, /typeof a\.note === 'string'/, 'the note is rendered when there is one');
    assert.match(body, /a\.canSignOut === true/, 'and sign-out is offered only when the tool allows it');
  });

  it('makes signing out a two-step, and says how far it reaches', async () => {
    const body = await section();
    // Native <details>: a webview will not reliably show `confirm()`, and this
    // signs the owner out of that tool everywhere on the machine -- including
    // the editor he is reading this in.
    assert.match(body, /el\('details'/, 'two-step, not one click');
    assert.match(body, /everywhere on this machine/, 'and the reach is stated');
  });

  it('is in English, like the rest of the panel', async () => {
    // The owner writes to Senka in Serbian; the interface is English. Strings
    // are what a reader sees, so only they are checked -- the reasoning in
    // comments is not user-visible.
    //
    // BOTH files, and that is the point: this test first checked only
    // settings-ui.js and passed while `note` and `plan` in accounts.ts -- which
    // the panel renders verbatim -- were Serbian. A live probe caught it, not
    // this test. Text that reaches the screen is not all written in the file
    // that draws the screen.
    // Detected by COMMON WORDS, not by diacritics.
    //
    // This test first looked for [čćžšđ] and passed against a deliberately
    // Serbian mutant -- "Gemini ne nudi odjavu iz komandne linije, pa Senka ne
    // dira fajl" contains none of those letters. Plenty of Serbian does not.
    // Function words are what actually separates the two languages, and they
    // are short enough to be unambiguous at word boundaries.
    const SERBIAN = /\b(ne|nije|nema|se|su|je|za|sa|ili|ali|pa|da|koji|koje|ovo|ovaj|preko|nego|samo|kao|iz|na|u)\b/i;

    // Scanned LINE BY LINE, and comment lines dropped first.
    //
    // Matching quoted runs across the whole file silently failed: an apostrophe
    // in ordinary prose (`the tool's own window`) shifts how every later quote
    // pairs up, so the string this test exists to catch was simply never among
    // the 129 "quoted runs" the scan produced. Measured 2026-09-21 -- the
    // detector was correct on the sentence and the sentence never reached it.
    // Per line, one stray apostrophe can only spoil its own line.
    const serbianIn = (text: string) =>
      text
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .flatMap((line) => [...line.matchAll(/'([^'\\]{4,})'/g)].map((m) => m[1] ?? ''))
        // Only sentences: a lone identifier like 'not-installed' or a class
        // name can trip a two-letter word by accident.
        .filter((s) => s.includes(' '))
        .filter((s) => SERBIAN.test(s) || /[čćžšđ]/i.test(s));

    const fromPanel = serbianIn(await section());
    assert.deepEqual(fromPanel, [], `panel strings must be English, found: ${fromPanel.join(' | ')}`);

    // The daemon-side strings the panel prints as-is: `note`, and the `plan`
    // it synthesises for a key-backed row.
    const src = await readFile(join(process.cwd(), 'src', 'accounts.ts'), 'utf8');
    // The same detector, over every quoted sentence in the file. Keying on
    // `note:`/`plan:` missed a string passed as a positional argument -- which
    // is how both of the Serbian ones were actually written.
    const fromDaemon = serbianIn(src);
    assert.deepEqual(fromDaemon, [], `daemon strings the panel shows must be English, found: ${fromDaemon.join(' | ')}`);
  });
});

describe('the accounts group in the schema', () => {
  it('is daemon-owned, so an email never reaches browser storage', async () => {
    const src = await readFile(join(process.cwd(), 'web', 'settings.js'), 'utf8');
    // DAEMON_OWNED is what keeps a value out of `save()` and therefore out of
    // localStorage. Missing from that set, the account rows would be persisted
    // by the browser -- an email and an organisation, kept where nothing is
    // encrypted and nothing expires.
    const owned = src.match(/const DAEMON_OWNED = new Set\(\[[^\]]*\]\)/);
    assert.ok(owned, 'the set exists');
    assert.match(owned[0], /'accounts'/, 'accounts is daemon-owned');

    // And the group itself must be scoped to the daemon, not the device.
    // Anchored from `id: 'accounts'` to the first `items:` -- the group's own
    // header. Trying to span the whole group instead failed for a reason that
    // had nothing to do with scope: the help text pushes it past any sane
    // character budget, and `},\n` closes an inner item long before the group.
    const header = src.match(/id: 'accounts',[\s\S]{0,800}?items:/);
    assert.ok(header, 'the group exists');
    assert.match(header[0], /scope: 'daemon'/, 'and is owned by the daemon, not this browser');
  });
});
