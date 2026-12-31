/**
 * The Team tab's layout, asserted against the panel's SOURCE (the approach of
 * team-ui.test.ts: the web client has no DOM harness, so each test slices the
 * one function it is about, and a match cannot come from a neighbour).
 *
 * Pinned is the order the owner settled on 2026-10-19, and the facts a person
 * would only notice once they are wrong: the member list is drawn for EVERY
 * role (a member used to get no list at all), Sign out and Leave team live in
 * the signed-in person's own row and nowhere else, and Sign out revokes this
 * computer's session only -- cloud.ts asks the cloud for scope=local, where
 * the default would sign the person out of every computer at once.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

function slice(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.notEqual(a, -1, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.notEqual(b, -1, `missing end: ${end}`);
  return src.slice(a, b);
}

/** Every mark is present, and each one comes after the one before it. */
function inOrder(src: string, marks: string[], what: string): void {
  let last = -1;
  for (const m of marks) {
    const at = src.indexOf(m);
    assert.notEqual(at, -1, `${what}: missing ${JSON.stringify(m)}`);
    assert.ok(at > last, `${what}: ${JSON.stringify(m)} comes before the mark it should follow`);
    last = at;
  }
}

const team = async () => slice(await read('web', 'settings-ui.js'), 'function teamSection(', 'function cloudSection(');
const members = async () => slice(await team(), 'async function drawMembers(', 'async function drawUsage(');

describe('Team tab layout (owner, 2026-10-19; two folds, 2026-10-27; no passkeys, 2026-12-28)', () => {
  it('signed in: team name, members, invites, delete team; usage and knowledge in the usage fold', async () => {
    const draw = slice(await team(), 'async function draw()', 'void draw();');
    inOrder(
      draw,
      ['drawHeader(team)', 'drawMembers(team)', 'drawInvites(team)', 'drawDeleteTeam(team)', 'drawUsage(team, usage)', 'drawTeamKnowledge(team, usage)'],
      'draw()',
    );
    assert.match(draw, /drawEach\(\[\(\) => drawUsage\(team, usage\), \(\) => drawTeamKnowledge\(team, usage\)\], usage\)/, 'usage and knowledge draw into the usage fold');
  });

  it('two folds, one open at a time; without a team the usage fold hides and the Team fold opens', async () => {
    const src = await team();
    assert.match(src, /accordionFold\('fo-set-team', label, open\)/, 'native exclusive <details>, as the Accounts tab');
    assert.match(src, /fold\('Team', true\)[\s\S]*fold\('Shared tools', false\)[\s\S]*fold\('Team usage', false\)/);
    // The owner's shared MCP servers draw into their own fold, which only the owner sees.
    const draw0 = slice(src, 'async function draw()', 'void draw();');
    assert.match(draw0, /toolsFold\.hidden = team === null \|\| team\.role !== 'owner';/);
    assert.match(draw0, /if \(team\.role === 'owner'\) await drawEach\(\[\(\) => drawTeamMcp\(\)\], tools\)/);
    const draw = slice(src, 'async function draw()', 'void draw();');
    assert.match(draw, /usageFold\.hidden = team === null;\s*if \(team === null\) teamFold\.open = true;/);
    // The explanations are behind (?) marks, not above the sections; the
    // members count sits in the team row.
    for (const head of [/boxHead\(\s*'Invite someone'/, /boxHead\('Delete team'/]) assert.match(src, head);
    assert.match(src, /teamFold\.firstChild\.append\(tip\(note\)\)/);
    assert.match(src, /membersCount\.textContent = `Members \(\$\{members\.length\}\)`/);
  });

  it('the member list is drawn for every role; invites for the owner and admins; delete team for the owner', async () => {
    const draw = slice(await team(), 'async function draw()', 'void draw();');
    // Since 2026-10-22 each section is an entry of `sections`, drawn in its own try.
    assert.match(draw, /^\s*\(\) => drawMembers\(team\),$/m, 'no role check may guard the member list');
    assert.match(draw, /team\.role !== 'member' \? \[[^\]]*\(\) => drawInvites\(team\)\]/);
    assert.match(draw, /team\.role === 'owner' \? \[\(\) => drawDeleteTeam\(team\)\]/);
  });

  it('the header carries the team and the team picker -- not the role, the email or Sign out', async () => {
    // The slice ends on drawHeader's last line, before the next function's comment.
    const head = slice(await team(), 'function drawHeader(', '// schedules is on the Cloud tab (cloudSection), not here.');
    assert.match(head, /team\.name/);
    assert.match(head, /'Reporting to'/);
    assert.doesNotMatch(head, /signOutButton|Leave team|cloud\.email|fo-set-provstate/);
  });

  it('Sign out and Leave team are in your own row, and Sign out otherwise only on the no-team screen', async () => {
    const src = await team();
    const m = await members();
    const self = slice(m, 'if (isSelf) {', '} else {');
    assert.match(self, /signOutButton\(\)/);
    assert.match(self, /if \(team\.role !== 'owner'\) \{[\s\S]*'Leave team'/, 'the owner cannot leave; everyone else can');
    const others = slice(m, '} else {', 'list.append(r);');
    assert.doesNotMatch(others, /signOutButton|'Leave team'/);
    // The one button: its label and its copy live in the helper alone.
    assert.equal(src.split("'Sign out'").length - 1, 1, "'Sign out' is written once, in signOutButton");
    assert.match(slice(src, 'const signOutButton = ', 'async function adopt('), /Signed out on this computer; your other computers stay signed in/);
    // Drawn exactly twice: your row, and the no-team screen.
    assert.equal(src.split('signOutButton()').length - 1, 2);
    assert.match(slice(src, 'function drawNoTeam()', 'async function drawPendingInvites('), /signOutButton\(\)/);
    assert.equal(src.split("'Leave team'").length - 1, 1, 'Leave team is in your own row only');
  });

  it('the owner gets the role buttons; an admin may remove a member; a member gets no buttons in other rows', async () => {
    const others = slice(await members(), '} else {', 'list.append(r);');
    assert.match(others, /if \(team\.role === 'owner' && m\.role !== 'owner' && m\.pending !== true\) \{[\s\S]*'Make owner'/);
    assert.match(others, /mayRemove = m\.role !== 'owner' && m\.pending !== true && \(team\.role === 'owner' \|\| \(team\.role === 'admin' && m\.role === 'member'\)\)/);
  });

  it('your own row is marked and says (you); the owner comes first because the cloud orders the roster', async () => {
    const m = await members();
    assert.match(m, /isSelf \? 'fo-set-keyrow fo-set-me' : 'fo-set-keyrow'/);
    assert.match(m, /\(you\)/);
    assert.match(await read('web', 'app.css'), /\.fo-set-keyrow\.fo-set-me \{/);
    assert.doesNotMatch(m, /\.sort\(/, 'the panel keeps the order the cloud gave');
    const sql = await read('cloud', 'supabase', 'migrations', '20260930090000_team_gaps.sql');
    assert.match(sql, /order by case m\.role when 'owner' then 0 when 'admin' then 1 else 2 end, m\.joined_at/);
    // A member is allowed to read the roster: the function refuses only non-members.
    assert.match(sql, /if v_mine is null then raise exception 'not a member of that team'/);
  });

  it('a member row is one line at any width: nothing in it wraps; the name and a flag give way, the marks and buttons do not', async () => {
    const css = await read('web', 'app.css');
    assert.match(css, /\.fo-member-row \{ flex-wrap: nowrap;/);
    assert.match(css, /\.fo-member-left \{[^}]*flex-wrap: nowrap;[^}]*min-width: 0;/);
    assert.match(css, /\.fo-member-actions \{[^}]*flex-wrap: nowrap;/);
    assert.match(css, /\.fo-member-left > \.fo-tip \{ flex: none;/);
    assert.match(css, /\.fo-member-left > \.fo-set-keyname, \.fo-member-left > \.fo-member-meta \{[^}]*text-overflow: ellipsis;/);
    // What a narrow row cuts short is whole in the envelope's pop-up.
    assert.match(await members(), /tip\(\[m\.display_name, m\.email, m\.role, flags\]/);
  });

  it("not signed in: the app's one connection and nothing else -- no passkey, no code of Senka's own, no password (owner, 2026-12-28)", async () => {
    const signIn = slice(await team(), 'function drawSignIn()', 'function drawAppLink()');
    // The SAME form the rail's link card draws: the Team tab has no app sign-in of its own.
    assert.match(signIn, /appConnectForm\(host, \{/);
    assert.doesNotMatch(signIn, /\/api\/cloud\//, "the one sign-in is appConnectForm's alone");
    assert.match(await read('web', 'app.js'), /settings\.connectForm\(host, \{ app: setup\.signInApp/);
    // Signed in, on a team or on none: the rail's own green tick above it, on the rail's own condition.
    assert.match(await read('web', 'app.js'), /settings\.connectedMark\(product\)/);
    const draw = slice(await team(), 'function drawAppLink()', 'function drawNoTeam()');
    let shown = '';
    let update!: (e: { detail: unknown }) => void;
    const row = { isConnected: true, replaceChildren: (v: string) => { shown = v; }, querySelector: () => null };
    const env = {
      body: { append() {} }, document: { addEventListener: (_: string, f: typeof update) => { update = f; } },
      host: {}, el: (tag: string) => tag === 'div' ? row : 'waiting',
      appConnectedMark: () => 'tick', appConnectForm: () => 'form',
    };
    new Function(...Object.keys(env), `let link = null; ${draw}; drawAppLink();`)(...Object.values(env));
    const show = (chat: string, mine = true, state = 'up') => {
      update({ detail: { copilotLink: { state }, copilotSetup: { signInApp: { label: 'App' }, mine, chat } } });
      return shown;
    };
    assert.equal(show('checking'), 'waiting');
    assert.equal(show('ready'), 'tick');
    assert.equal(show('checking'), 'waiting', 'an open Team tab also loses its tick');
    assert.equal(show('reconnect'), 'form');
    assert.equal(show('ready', false), 'form');
    assert.equal(show('ready', true, 'down'), 'waiting');
    // Connected from here, the rail shows it now: the tab says a key was saved, the rail asks the daemon again.
    assert.match(signIn, /await refresh\(\);\s*keysChanged\(\);/);
    assert.match(await read('web', 'app.js'), /addEventListener\('senka:keys-changed', \(\) => void refreshStatus\(\)\)/);
    inOrder(await team(), ['drawAppLink();', 'if (team === null) return drawNoTeam();', 'drawHeader(team);'], 'draw()');
    // Nothing in the whole panel offers, or calls, a closed door.
    const all = await read('web', 'settings-ui.js');
    assert.doesNotMatch(all, /\/api\/cloud\/(?:sign-up|sign-in|code|passkey|reset-password)/);
    assert.doesNotMatch(all, /navigator\.credentials|Sign in with a passkey|Use a password instead|'Create account'|Forgot password/);
  });
});

describe('Sign out signs out this computer only', () => {
  it('cloud.ts asks the cloud for scope=local', async () => {
    const out = slice(await read('src', 'cloud.ts'), 'async signOut()', '// Team');
    assert.match(out, /'\/auth\/v1\/logout\?scope=local'/);
  });
});

describe('Waiting for a typed code is plain to see (owner, 2026-12-06)', () => {
  it('an email sent opens the code row, says where it went, and puts the cursor in it', async () => {
    // The app's code is waited for in its one form (appConnectForm): the code row opens, says where it went, takes the cursor.
    const connect = slice(await read('web', 'settings-ui.js'), 'export function appConnectForm(', 'function appKeySection(');
    assert.match(connect, /second\.hidden = false;[\s\S]*emailed a code to \$\{email\.value\.trim\(\)\}[\s\S]*code\.focus\(\);/);
    assert.match(await read('web', 'app.css'), /\.fo-set-await \{/);
  });

  it('not on a team: email and code are two framed choices, making a team is folded', async () => {
    const noTeam = slice(await team(), 'function drawNoTeam()', 'async function drawPendingInvites(');
    inOrder(noTeam, ["'Join by email'", "'Or join with an invite code'", "'Create a new team instead'"], 'drawNoTeam()');
    assert.match(noTeam, /makeBox\.hidden = true;/);
  });

  it('a button says it is working while its call runs', async () => {
    const src = await team();
    assert.match(src, /const busy = `\$\{b\.textContent\}…`;/);
  });
});
