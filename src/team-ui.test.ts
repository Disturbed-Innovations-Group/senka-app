/**
 * Team skills, shared sessions and the share flow, asserted against the
 * panel's SOURCE -- the same approach as accounts-ui.test.ts, since the web
 * client has no DOM harness. Each test slices exactly the code it is about,
 * so a match cannot come from a neighbouring function.
 *
 * What is pinned is the small set of properties that would be invisible until
 * something leaked or broke: Upload cannot be pressed before a preview of the
 * exact recipient and note; {available:false} hides both sections behind one
 * line; only owners/admins get publish controls; a shared transcript is never
 * parsed as markup; the editor panel (no openSession) still works.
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

const knowledge = async () => slice(await web('settings-ui.js'), '// -- team knowledge: begin', '// -- team knowledge: end');
const shareFlow = async () => slice(await web('app.js'), 'async function pillShare()', 'async function pillRewind()');

describe('Team tab: team skills and shared sessions', () => {
  it('the Skills tab and the Team tab load their lists apart: one failure does not hide the other', async () => {
    const k = await knowledge();
    const shares = slice(k, 'async function drawTeamKnowledge(', 'async function drawSkillsTab(');
    assert.match(shares, /adopt\(host\.api\('\/api\/cloud\/shares'\)\)/);
    assert.doesNotMatch(shares, /\/api\/cloud\/skills/);
    assert.match(shares, /sharesR\.status === 'rejected'\) return into\.append\(failed\('Shared sessions'/);
    const skills = slice(k, 'async function drawSkillsTab(', 'function drawTeamSkills(');
    assert.match(skills, /adopt\(host\.api\('\/api\/cloud\/skills'\)\)/);
    assert.match(skills, /failed\('Team skills', e\)/);
    assert.match(k, /could not be loaded/);
  });

  it('a roster that failed to load is said, not hidden behind "a teammate"', async () => {
    const head = slice(await knowledge(), 'async function drawTeamKnowledge(', 'async function drawSkillsTab(');
    assert.match(head, /rosterR\.status === 'rejected'\) \{\s*into\.append\(el\('p', 'fo-set-help fo-err', `Teammate names could not be loaded:/);
  });

  it('an unavailable list is one line, for schema, offline and a missing team choice', async () => {
    const k = await knowledge();
    const off = slice(k, 'const offLine = ', 'const failed = ');
    assert.match(off, /this needs a Senka Cloud update\./);
    assert.match(off, /reason === 'offline'/);
    assert.match(off, /no team selected/);
    assert.match(k, /available === false\) return into\.append\(el\('p', 'fo-set-help', offLine\('Shared sessions'/);
    assert.match(k, /available === false\) return body\.append\(el\('p', 'fo-set-help', offLine\('Team skills'/);
  });

  it('every skill row keeps its button on the right edge: the left part wraps, the row does not', async () => {
    const b = slice(await knowledge(), 'function drawTeamSkills(', 'function drawShares(');
    assert.match(b, /action\.classList\.add\('fo-set-keyend'\)/);
    const css = await web('app.css');
    assert.match(css, /\.fo-skill-row \{ flex-wrap: nowrap;[^}]*\}/);
    assert.match(css, /\.fo-skill-left \{[^}]*flex-wrap: wrap;[^}]*min-width: 0;/);
    assert.match(css, /\.fo-set-keyend \{ margin-left: auto;/);
    assert.match(b, /const pub = group\('Published to the team', published\.length, true\)/);
    assert.match(b, /const own = group\('Your skills on this machine', '…', false\)/);
  });

  it('success copy only for an answer that proves the write happened', async () => {
    const b = await knowledge();
    assert.match(b, /typeof r\.removed !== 'boolean'/);
    assert.match(b, /typeof r\.published !== 'string'/);
    assert.match(b, /r\.sync === undefined/);
    assert.match(b, /typeof r\.revoked !== 'boolean'/);
    assert.match(b, /typeof imp\.sessionId !== 'string'/);
    // And a local copy that did not refresh is said, not hidden.
    assert.match(b, /this machine's copy did not refresh/i);
  });

  it('an import says how many records were left out', async () => {
    const b = slice(await knowledge(), 'function drawShares(', 'function drawShareView(');
    assert.match(b, /imp\.dropped > 0/);
    assert.match(b, /left out \$\{imp\.dropped\} \(approvals, mode switches/);
  });

  it('gives publish and unpublish to the owner and admins only; Sync now to everyone', async () => {
    const b = slice(await knowledge(), 'function drawTeamSkills(', 'function drawShares(');
    assert.match(b, /const mayPublish = team\.role === 'owner' \|\| team\.role === 'admin';/);
    const unpublish = b.indexOf("button('Unpublish'");
    const publish = b.indexOf("button('Publish'");
    const sync = b.indexOf("button('Sync now'");
    assert.ok(unpublish > b.indexOf('if (mayPublish) {'), 'Unpublish sits inside the mayPublish branch');
    assert.ok(publish > b.lastIndexOf('if (mayPublish) {'), 'Publish sits inside the mayPublish branch');
    assert.ok(sync !== -1 && sync < b.lastIndexOf('if (mayPublish) {'), 'Sync now is outside it');
    // Only the person's own skills are offered.
    assert.match(b, /e\.source !== 'user' && e\.source !== 'repo'/);
  });

  it('Continue opens the session only when the host gave a way to, and says where it is otherwise', async () => {
    const b = slice(await knowledge(), 'function drawShares(', 'function drawShareView(');
    assert.match(b, /typeof openSession === 'function'/);
    assert.match(b, /Open it from the session list/);
    assert.match(b, /\/import`, postInit\(\)/);
  });

  it('renders a shared transcript as text, never as markup', async () => {
    const b = await knowledge();
    assert.equal(/innerHTML|insertAdjacentHTML|outerHTML/.test(b), false);
  });

  it('the privacy note says what sharing sends', async () => {
    const src = await web('settings-ui.js');
    assert.match(src, /unless you explicitly ' \+\s*'share a session, in which case a redacted, size-capped transcript is stored for the named teammate/);
  });

  it('teamSection receives openSession from openSettings', async () => {
    const src = await web('settings-ui.js');
    assert.match(src, /export function openSettings\(root, \{ host, status, onApply, onClose, openSession, recovery, focus \}\)/);
    assert.match(src, /return teamSection\(host, openSession, 'team', recovery\?\.account === 'cloud' \? recovery : undefined\);/);
    assert.match(src, /return teamSection\(host, openSession, 'skills'\);/);
  });
});

describe('the share… flow in the session bar', () => {
  it('has a share… pill wired to pillShare', async () => {
    const src = await web('app.js');
    assert.match(src, /data-act="pill-share"/);
    assert.match(src, /\$\('\[data-act="pill-share"\]'\)\.onclick = \(\) => void pillShare\(\);/);
  });

  it('Upload works on the first click: it is not disabled until a preview', async () => {
    const b = await shareFlow();
    const head = slice(b, "uploadBtn.textContent = 'Upload';", 'pick.onchange');
    assert.doesNotMatch(head, /uploadBtn\.disabled = true;/);
    const preview = slice(b, 'previewBtn.onclick = async () => {', 'uploadBtn.onclick');
    assert.match(preview, /await ask\(false\)/);
  });

  it('Upload says it is sending, and a send that may have landed is not offered again', async () => {
    const up = slice(await shareFlow(), 'uploadBtn.onclick = async () => {', 'menu.append(');
    assert.match(up, /summary\.textContent = 'Uploading…';/);
    assert.match(up, /if \(\/may have reached\/\.test\(why\)\) return;/);
    assert.match(up, /uploadBtn\.disabled = false;\s*\};\s*$/);
    const css = await web('app.css');
    assert.match(css, /\.fo-rewind-row:disabled \{ opacity: \.45;/);
  });

  it('changing the teammate or the note clears the preview summary', async () => {
    const b = await shareFlow();
    assert.match(b, /pick\.onchange = stale;/);
    assert.match(b, /msg\.oninput = stale;/);
    assert.match(slice(b, 'const stale = () => {', '};'), /summary\.textContent = '';/);
  });

  it('only Upload sends confirm: true; the preview sends confirm: false', async () => {
    const b = await shareFlow();
    assert.match(b, /JSON\.stringify\(\{ sessionId: id, toUser: pick\.value, note: msg\.value, confirm \}\)/);
    assert.equal((b.match(/ask\(true\)/g) ?? []).length, 1);
    assert.match(slice(b, 'uploadBtn.onclick = async () => {', 'menu.append('), /if \(uploadBtn\.disabled\) return;/);
  });

  it('reports "shared" only when the answer carries the new share id', async () => {
    const up = slice(await shareFlow(), 'uploadBtn.onclick = async () => {', 'menu.append(');
    assert.match(up, /typeof r\?\.shareId !== 'string'/);
    assert.ok(up.indexOf("typeof r?.shareId !== 'string'") < up.indexOf('shared with'), 'checked before the success line');
  });

  it('says why sharing is unavailable instead of failing, and writes no markup', async () => {
    const b = await shareFlow();
    assert.match(b, /shares\?\.available === false/);
    assert.match(b, /sharing needs a Senka Cloud update/);
    assert.equal(/innerHTML|insertAdjacentHTML/.test(b), false);
  });
});

describe('the panel speaks the person\'s language', () => {
  it('no Serbian literal in the panel outside tr(...) or the Serbian half of a table', async () => {
    const src = await web('app.js');
    const sr = slice(src, '    sr: {', '\n    },');
    const left: string[] = [];
    let inHtmlComment = false;
    for (const [i, line] of src.split('\n').entries()) {
      if (line.includes('<!--')) inHtmlComment = true;
      const wasComment = inHtmlComment;
      if (line.includes('-->')) inHtmlComment = false;
      if (wasComment || /^\s*(\/\/|\*|\/\*)/.test(line) || line.includes('tr(') || sr.includes(line) || line.includes('const REJECTED_GOES_ON')) continue;
      if (/['`"][^'`"]*[čćžšđČĆŽŠĐ][^'`"]*['`"]/.test(line)) left.push(`${i + 1}: ${line.trim()}`);
    }
    assert.deepEqual(left, []);
  });

  it('reads the language from /api/status', async () => {
    const src = await web('app.js');
    assert.match(src, /state\.lang = s\.lang === 'sr' \? 'sr' : 'en';/);
  });
});

describe('the rail\'s Shared section', () => {
  it('sits above Copilot and draws a coloured count only from the daemon\'s unseen number', async () => {
    const src = await web('app.js');
    assert.ok(src.indexOf('data-shared-segment') < src.indexOf('data-copilot-segment'), 'Shared is above Copilot');
    const b = slice(src, 'async function loadShared()', 'void loadShared();');
    assert.match(b, /typeof data\?\.unseen === 'number' \? data\.unseen : 0/);
    assert.match(b, /badge\.hidden = unseen === 0;/);
    assert.match(b, /\/import`/);
    assert.equal(/innerHTML|insertAdjacentHTML/.test(b), false);
    assert.match(await web('app.css'), /\.fo-rail-shared-new \{[^}]*background: var\(--fo-warn\)/);
  });
});
