/**
 * Two things the owner saw break on 2026-10-22, pinned against the web
 * client's source (no DOM harness, as in team-ui.test.ts):
 *  - a newer Senka is announced in the header of every window, not only in
 *    Settings -> This daemon;
 *  - one Team section the cloud cannot answer no longer hides the rest.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const web = (f: string) => readFile(join(process.cwd(), 'web', f), 'utf8');

function slice(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.notEqual(a, -1, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.notEqual(b, -1, `missing end: ${end}`);
  return src.slice(a, b);
}

/** renderUpdate lifted out of app.js and run against a stand-in button. */
async function renderWith(v: unknown) {
  const fn = slice(await web('app.js'), 'function renderUpdate(v) {', '  if (updateBtn) {');
  const btn = { hidden: true, textContent: '', title: '', disabled: false, dataset: {} as Record<string, string> };
  new Function('updateBtn', 'v', `${fn}\nrenderUpdate(v);`)(btn, v);
  return btn;
}

describe('header notice for a newer Senka', () => {
  it('shows when GitHub has a newer version, and hides when current', async () => {
    const on = await renderWith({ update: { state: 'available', behind: 3, latest: { sha: 'abc1234' } } });
    assert.equal(on.hidden, false);
    assert.match(on.textContent, /New Senka version/);
    assert.match(on.title, /3 new change/);
    const off = await renderWith({ update: { state: 'current' } });
    assert.equal(off.hidden, true);
    assert.equal((await renderWith(undefined)).hidden, true);
  });

  it('says it is updating and cannot be pressed twice; installed offers a reload', async () => {
    const busy = await renderWith({ updating: 'to abc', update: { state: 'available', behind: 1, latest: { sha: 'abc' } } });
    assert.equal(busy.disabled, true);
    assert.match(busy.textContent, /Updating/);
    const done = await renderWith({ update: { state: 'installed', installed: { sha: 'abc' } } });
    assert.equal(done.dataset['state'], 'installed');
    assert.match(done.textContent, /reload/);
  });

  it('a window left on the code it loaded offers a reload once the daemon runs another commit', async () => {
    const fn = slice(await web('app.js'), 'function renderUpdate(v) {', '  if (updateBtn) {');
    const btn = { hidden: true, textContent: '', title: '', disabled: false, dataset: {} as Record<string, string> };
    const run = new Function('updateBtn', 'v', `${fn}\nrenderUpdate(v);`) as (b: unknown, v: unknown) => void;
    const live = (sha: string) => ({ running: { sha }, update: { state: 'not-applicable' } });
    run(btn, live('aaa1111'));
    assert.equal(btn.hidden, true, 'the commit it loaded: nothing to say');
    run(btn, live('aaa1111'));
    assert.equal(btn.hidden, true);
    run(btn, live('bbb2222'));
    assert.equal(btn.hidden, false, 'ship it restarted Senka onto new code');
    assert.equal(btn.dataset['state'], 'installed', 'the click reloads the window');
    assert.match(btn.title, /bbb2222/);
  });

  it('every status poll redraws it, and the header carries the button', async () => {
    const src = await web('app.js');
    assert.match(slice(src, 'async function refreshStatus()', 'const ready = (s.all'), /renderUpdate\(s\.version\)/);
    assert.match(src, /<button type="button" class="fo-btn fo-update" data-update hidden><\/button>/);
  });
});

describe('Team tab: joining by an email invite', () => {
  it('the panel reads emailInvitedTeams where GET /api/cloud puts it, beside teams', async () => {
    const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
    assert.match(daemon, /return done\(\{ teams, teamsError, emailInvitedTeams \}\)/, 'the daemon answers it at the top level');
    const ui = await web('settings-ui.js');
    assert.match(slice(ui, 'async function refresh() {', 'function drawConfig()'), /emailInvited = Array\.isArray\(data\.emailInvitedTeams\)/);
    const noTeam = slice(ui, 'function drawNoTeam() {', 'async function drawPendingInvites(');
    assert.match(noTeam, /const invited = emailInvited;/);
    assert.doesNotMatch(noTeam, /cloud\.emailInvitedTeams/, 'cloud is c.status(), which never carries it');
    // With no invite yet, the email way is still on screen, beside the code.
    assert.match(noTeam, /'Join by email'/);
    assert.match(noTeam, /button\('Check for an invite', async \(\) => \{\s*await refresh\(\);/);
    assert.match(noTeam, /'Or join with an invite code'/);
    // The name typed for an email invite is on screen and sent.
    assert.match(noTeam, /row\(el\('span', 'fo-set-keyname', t\.name\), you, button\('Join team'/);
    assert.doesNotMatch(noTeam, /approves you/, 'there is no approval step to wait for');
  });

  it('a pending email invite has no Approve button (it would use the invite up)', async () => {
    const pending = slice(await web('settings-ui.js'), 'async function drawPendingInvites(', 'async function drawPasskeys(');
    assert.doesNotMatch(pending, /button\('Approve'/);
    assert.match(pending, /button\('Reject'/);
  });
});

describe('Team tab sections', () => {
  it('each section runs in its own try, so one failure does not hide the rest', async () => {
    const draw = slice(await web('settings-ui.js'), 'const sections = [', 'void draw();');
    assert.match(draw, /for \(const section of list\) \{\s*try \{\s*await section\(\);/);
    for (const s of ['drawMembers', 'drawPendingInvites', 'drawInvites', 'drawUsage', 'drawTeamKnowledge', 'drawPasskeys']) {
      assert.match(draw, new RegExp(`${s}\\(`));
    }
  });
});
