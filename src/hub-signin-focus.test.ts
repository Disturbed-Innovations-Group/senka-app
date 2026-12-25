/**
 * TODO -736: the header alert's click must leave the code field visible (System tab
 * active) and focused, also after the sign-in page was opened. The REAL chain from
 * web/app.js runs: providerRecovery -> beginRecovery -> hubSignIn -> redraw ->
 * recoveryControls, on a small fake page whose focus() sets document.activeElement
 * and whose open of the link tries to steal nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js'), 'utf8');

function lift(name: string, indent: string): string {
  const head = src.search(new RegExp(`^${indent}(async )?function ${name}\\(`, 'm'));
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  const close = src.indexOf(`\n${indent}}\n`, head);
  return src.slice(head, close + indent.length + 2);
}

test('header alert click: System tab active, code field visible and focused after the link opened', async () => {
  const doc: any = { activeElement: null, createElement: () => {
    const el: any = { dataset: {}, focus() { doc.activeElement = el; }, scrollIntoView() {}, set disabled(_v: boolean) {} };
    return el;
  } };
  const sysCard = { dataset: { tab: 'servers' } as Record<string, string> };
  const state: any = { status: null };
  let controls: any[] = [];
  const recoveries = new Map<string, any>();
  const $ = () => ({ click: () => { sysCard.dataset['tab'] = 'sys'; } });
  const host: any = { api: async () => ({ ok: true, link: 'https://claude.ai/oauth/authorize?x=1' }), openExternal: async () => { /* a browser window opening never takes focus from the field here */ } };
  const body = ['providerRecovery', 'beginRecovery', 'hubSignIn', 'recoveryControls'].map((n, i) => lift(n, i === 0 ? '' : '  ')).join('\n');
  const make = new Function('document', 'sysCard', '$', 'host', 'recoveries', 'state', 'setControls', 'verifyRecovery', 'sendHubCode', 'openSettingsPanel',
    `function redrawRecovery() { setControls(recoveryControls(state.pr)); }\n${body}\nreturn { providerRecovery, beginRecovery };`);
  const { providerRecovery, beginRecovery } = make(doc, sysCard, $, host, recoveries, state, (c: any[]) => { controls = c; }, async () => {}, async () => {}, () => {});
  const pr = { id: 'claude', label: 'Claude', state: 'ready', runsOn: 'local', recoveryPlace: 'hub.example', model: 'm' };
  state.pr = pr;
  const action = providerRecovery(pr);
  assert.equal(action.account, 'hub');
  await beginRecovery(pr, action);
  const flow = recoveries.get('claude');
  assert.equal(sysCard.dataset['tab'], 'sys', 'System tab is the active one');
  assert.ok(flow.codeInput, 'the code field exists');
  assert.ok(controls.includes(flow.codeInput), 'the field is among the System row controls (visible with the tab)');
  assert.equal(doc.activeElement, flow.codeInput, 'the field has focus after the sign-in page was opened');
});

test('the code field is never appended outside the System row (it is one node: appending moves it)', () => {
  // 2026-12-24, live 1d211210: the Subscription card appended the same field after the System row, so it
  // left the System card and sat last in the Subscription line, 14 px wide and past the window's edge.
  const calls = src.match(/\.append\(\.\.\.recoveryControls\(pr\)[^;]*;/g) ?? [];
  assert.ok(calls.length > 0, 'the Subscription card still adds recovery buttons');
  for (const c of calls) assert.match(c, /\.filter\(\(c\) => c\.className !== 'fo-sys-code'\)/, `unfiltered: ${c}`);
});

test('after the code: "did not finish" only for a sign-in that really failed (TODO -764)', async () => {
  const say = async (error: string): Promise<string> => {
    const flow: any = { kind: 'token', codeInput: { value: 'AbC123' } };
    const host = { api: async () => ({ ok: false, error }) };
    const run = new Function('host', 'redrawRecovery', 'verifyRecovery', `${lift('sendHubCode', '  ')}\nreturn sendHubCode;`)(host, () => {}, async () => {});
    await run(flow, { id: 'claude' });
    return flow.detail;
  };
  const signedIn = await say('The sign-in finished on the team server, but Claude (subscription) there has not answered yet. Press Check now.');
  assert.doesNotMatch(signedIn, /did not finish/);
  assert.match(signedIn, /^The sign-in finished on the team server/);
  assert.match(await say('the sign-in ended without giving a token -- start it again, or use the ordinary sign-in'), /^The sign-in did not finish: the sign-in ended without giving a token/);
  assert.match(await say('the code was not accepted: that is not a sign-in code'), /^The sign-in did not finish: the code was not accepted/);
});
