/**
 * Where a write delegate runs is decided by CODE from what the job declares it
 * needs (delegate.ts routeWrite), not by the model naming the box. Driven
 * through the real agent loop, so what is proven is what the daemon's
 * delegateTo receives -- not only what the pure function returns.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { delegateTool, routeWrite } from './delegate.ts';
import type { Provider, Turn } from './providers.ts';
import { Router } from './router.ts';

/** One delegate call with `input`, then done; returns the mode delegateTo got and the report the caller saw. */
async function route(input: Record<string, unknown>, box: boolean): Promise<{ mode: string | null; report: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-route-'));
  let mode: string | null = null;
  let report = '';
  const caller: Provider = {
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const tool = messages.find((m) => m.role === 'tool');
      if (tool !== undefined) {
        report = typeof tool.content === 'string' ? tool.content : JSON.stringify(tool.content);
        return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      }
      return { text: '', toolCalls: [{ id: 'd1', name: 'delegate', input: { task: 'change a file', ...input } }], stop: 'tools' };
    },
  };
  await runAgentLoop({
    provider: caller,
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 't',
    adopt: async () => ({ ok: true, text: 'x' }),
    ...(box ? { box: 'Claude Code' } : {}),
    delegateTo: async (_task, _ctx, _agent, m) => {
      mode = m ?? null;
      return { report: 'delegate report' };
    },
  });
  return { mode, report };
}

test('CP1a: box on, a write job with no needs goes INTO the box', async () => {
  const r = await route({ mode: 'write' }, true);
  assert.equal(r.mode, 'box');
  assert.match(r.report, /^\[ran in the box\]\ndelegate report/);
});

test('CP1b: box on, a job that needs mcp (or db, browser, merge ...) stays on this machine', async () => {
  const r = await route({ mode: 'write', needs: ['mcp'] }, true);
  assert.equal(r.mode, 'write');
  assert.match(r.report, /^\[ran on this machine: it needs mcp\]/);
  const many = await route({ mode: 'write', needs: ['db', 'browser', 'db'] }, true);
  assert.equal(many.mode, 'write');
  assert.match(many.report, /it needs db, browser\]/);
});

test('CP1c: box off, the path is exactly today: plain write, no note, no needs parameter offered', async () => {
  const r = await route({ mode: 'write' }, false);
  assert.equal(r.mode, 'write');
  assert.equal(r.report, 'delegate report', 'no routing note when the box is off');
  const props = (delegateTool([], { write: true }).parameters as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(props).sort(), ['mode', 'task', 'tier']);
  assert.deepEqual((props['mode'] as { enum: string[] }).enum, ['read', 'write']);
  // A read job is a read job either way.
  assert.equal((await route({}, true)).mode, 'read');
});

test('CP1d: the model cannot force the box -- mode "box" with needs stays on the host; host_reason is honoured and logged', async () => {
  const forced = await route({ mode: 'box', needs: ['deploy'] }, true);
  assert.equal(forced.mode, 'write', 'the declaration wins over the model naming the box');
  const kept = await route({ mode: 'write', host_reason: 'needs the Windows-only test suite' }, true);
  assert.equal(kept.mode, 'write');
  assert.match(kept.report, /^\[ran on this machine: needs the Windows-only test suite\]/);
  const bad = await route({ mode: 'write', needs: ['internet'] }, true);
  assert.equal(bad.mode, null, 'an unknown need is refused, not guessed');
  assert.match(bad.report, /unknown need\(s\) "internet"/);
});

test('the box survives the ROUTER: a routed turn sees needs and its write delegate lands in the box', async () => {
  // Measured 2026-10-03 on the live daemon: router.ts passed adopt but not
  // box, so the box was offered by the daemon and absent in every real turn.
  const dir = await mkdtemp(join(tmpdir(), 'senka-route-router-'));
  let offeredNeeds = false;
  let mode: string | null = null;
  const p: Provider = {
    id: 'p',
    capabilities: ['shell', 'write'],
    async send(messages, tools): Promise<Turn> {
      offeredNeeds ||= (tools ?? []).some((t) => t.name === 'delegate' && 'needs' in ((t.parameters as { properties?: object }).properties ?? {}));
      if (messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'd', name: 'delegate', input: { task: 'x', mode: 'write' } }], stop: 'tools' };
    },
  };
  const r = await new Router([p]).run({
    system: 's',
    task: 't',
    ctx: { workDir: dir, scope: [] },
    adopt: async () => ({ ok: true, text: 'x' }),
    box: 'Claude Code',
    delegateTo: async (_t, _c, _a, m) => {
      mode = m ?? null;
      return { report: 'r' };
    },
  });
  assert.equal(r.kind, 'completed');
  assert.equal(offeredNeeds, true, 'the routed worker was offered the box (needs on the delegate tool)');
  assert.equal(mode, 'box');
});

test('box_cli: offered only when there are two CLIs, its values are exactly them, and it reaches delegateTo only for a box job', async () => {
  const props = (o: Parameters<typeof delegateTool>[1]) => (delegateTool([], o).parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.equal(props({ write: true, box: 'Claude Code', boxClis: ['claude'] })['box_cli'], undefined, 'one CLI: nothing to choose, the schema is unchanged');
  assert.equal(props({ write: true, box: 'Claude Code' })['box_cli'], undefined);
  assert.deepEqual(props({ write: true, box: 'a or b', boxClis: ['claude', 'codex'] })['box_cli']?.enum, ['claude', 'codex']);
  assert.equal(props({ write: true, boxClis: ['claude', 'codex'] })['box_cli'], undefined, 'no box, no choice');

  const dir = await mkdtemp(join(tmpdir(), 'senka-route-cli-'));
  const drive = async (input: Record<string, unknown>) => {
    let got: { mode: string | null; cli: string | undefined } = { mode: null, cli: 'unset' };
    let report = '';
    const caller: Provider = {
      id: 'caller',
      capabilities: [],
      async send(messages): Promise<Turn> {
        const tool = messages.find((m) => m.role === 'tool');
        if (tool !== undefined) {
          report = typeof tool.content === 'string' ? tool.content : JSON.stringify(tool.content);
          return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        }
        return { text: '', toolCalls: [{ id: 'd1', name: 'delegate', input: { task: 'change a file', mode: 'write', ...input } }], stop: 'tools' };
      },
    };
    await runAgentLoop({
      provider: caller,
      ctx: { workDir: dir, scope: [] },
      system: 's',
      task: 't',
      adopt: async () => ({ ok: true, text: 'x' }),
      box: 'Claude Code or Codex',
      boxClis: ['claude', 'codex'],
      delegateTo: async (_task, _ctx, _agent, m, cli) => {
        got = { mode: m ?? null, cli };
        return { report: 'delegate report' };
      },
    });
    return { ...got, report };
  };
  const codex = await drive({ box_cli: 'codex' });
  assert.deepEqual([codex.mode, codex.cli], ['box', 'codex']);
  const dflt = await drive({});
  assert.deepEqual([dflt.mode, dflt.cli], ['box', undefined], 'no choice: the daemon takes the default');
  const host = await drive({ box_cli: 'codex', needs: ['db'] });
  assert.deepEqual([host.mode, host.cli], ['write', undefined], 'a job routed to the host carries no box CLI');
  assert.match(host.report, /^\[ran on this machine: it needs db; box_cli=codex ignored: needs route to host\]/);
  const bad = await drive({ box_cli: 'gemini' });
  assert.equal(bad.mode, null, 'an unoffered CLI is refused, never swapped');
  assert.match(bad.report, /box_cli must be one of: claude, codex/);
});

test('routeWrite is the whole rule, and the tool offers needs only with the box', () => {
  assert.deepEqual(routeWrite({ boxOffered: false, needs: ['mcp'] }), { ok: true, mode: 'write', note: null });
  assert.equal(routeWrite({ boxOffered: true, needs: 'mcp' }).ok, false);
  const props = (delegateTool([], { write: true, box: 'Claude Code' }).parameters as { properties: Record<string, unknown> }).properties;
  assert.ok('needs' in props && 'host_reason' in props);
  assert.match(delegateTool([], { write: true, box: 'Claude Code' }).description, /decided for you/);
});

test('TODO -255: on a supervised turn the box gets the turn prompt WITHOUT the supervisor direction; the main worker gets it', async () => {
  const { Daemon } = await import('./daemon.ts');
  const { execFileSync } = await import('node:child_process');
  const saved = { box: process.env['SENKA_BOX'], cred: process.env['ANTHROPIC_API_KEY'] };
  process.env['SENKA_BOX'] = '1';
  process.env['ANTHROPIC_API_KEY'] = 'test-only';
  try {
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-boxprompt-state-'));
    const work = await mkdtemp(join(tmpdir(), 'senka-boxprompt-'));
    const g = (...a: string[]) => execFileSync('git', a, { cwd: work });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    g('commit', '-q', '--allow-empty', '-m', 'init');
    g('checkout', '-q', '-b', 'feat/x');

    let mainSawDirection = false;
    let boxSystem: string | null = null;
    const p: Provider = {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write', 'judgement'],
      async send(messages, _tools, system): Promise<Turn> {
        if (system.startsWith('You are the supervisor')) {
          const prompt = messages[0]?.content ?? '';
          return prompt.includes('Give the agent its DIRECTION')
            ? { text: 'VERDICT: PROCEED\nDIRECTION: call delegate exactly once\nRISKS: none\nPROOF: none', toolCalls: [], stop: 'end' }
            : { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
        }
        mainSawDirection ||= system.includes('SUPERVISOR DIRECTION');
        if (messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        return { text: '', toolCalls: [{ id: 'd', name: 'delegate', input: { task: 'change a file', mode: 'write' } }], stop: 'tools' };
      },
    };
    const daemon = new Daemon({
      port: 0,
      stateRoot,
      providers: [p],
      supervisors: [p],
      system: 't',
      boxRunner: async (o) => {
        boxSystem = o.system;
        return { ok: true, report: 'box did it', commits: 0, usage: null, usd: null, proxyLog: [], notes: [] };
      },
    });
    const { port, close } = await daemon.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const post = async (u: string, b: unknown) => (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
      const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
      await post(`/api/session/${id}/send`, { text: 'fix the auth check in src/a.ts' });
    } finally {
      await close();
    }
    assert.equal(mainSawDirection, true, 'positive control: the main worker got the direction');
    assert.notEqual(boxSystem, null, 'the write delegate went into the box');
    assert.doesNotMatch(boxSystem ?? '', /SUPERVISOR DIRECTION/);
    assert.match(boxSystem ?? '', /^t/, 'the box still gets the turn prompt itself');
  } finally {
    if (saved.box === undefined) delete process.env['SENKA_BOX'];
    else process.env['SENKA_BOX'] = saved.box;
    if (saved.cred === undefined) delete process.env['ANTHROPIC_API_KEY'];
    else process.env['ANTHROPIC_API_KEY'] = saved.cred;
  }
});
