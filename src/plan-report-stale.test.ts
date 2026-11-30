/**
 * A page titled "Report — " does not prove the page carries the LATEST saved
 * report: a turn records its revised report, the daemon stops before the page
 * is rewritten, and the title still agrees with the records. Opening the
 * session must compare what the page was written from with what the records
 * say now (plan-doc.ts sessionDocFingerprint, daemon.ts refreshSessionDoc),
 * on the share link the owner already has.
 *
 * Written by an independent reviewer (gpt) against fix round 1, which judged
 * the page by its title -- and failed on it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { PageStore } from './pages.ts';
import { planDocHtml, planDocId } from './plan-doc.ts';
import { Store } from './state.ts';

test('reopening recovers a newer saved report when the existing page already has a Report title', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-report-stale-'));
  let close: (() => Promise<void>) | undefined;
  try {
    const stateRoot = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const store = new Store(stateRoot);
    const title = 'Senka Copilot izveštaj';
    const id = await store.create(title, workDir, []);
    const at = '2026-10-11T12:00:00.000Z';
    const steps = [{ id: 'report', text: 'Write the detailed report', state: 'done' as const }];
    const oldReport = '# Initial coverage report\n\nObsolete conclusion: all workflows are covered.';
    await store.append(id, { t: 'user', at, text: 'Write the coverage report.' });
    await store.append(id, { t: 'plan', at, provider: 'alpha', steps });
    await store.append(id, { t: 'outcome', at, provider: 'alpha', status: 'done', report: oldReport });

    const pages = new PageStore(join(stateRoot, 'pages'));
    const pageId = planDocId(id);
    const { meta } = await pages.publish(
      { id: pageId, title: `Report — ${title}`, html: planDocHtml({ sessionId: id, title, steps, planOnly: false, at, report: oldReport }) },
      { actor: 'senka', session: id },
    );
    const originalShare = `/p/${pageId}?t=${encodeURIComponent(meta.token)}`;

    // Simulate a stop after the revised outcome was saved, before its page
    // was published. Both versions are reports, so their title prefix agrees.
    const revisedAt = '2026-10-11T13:00:00.000Z';
    const revisedReport = '# Revised coverage report\n\nStoryboard coverage requires a live demonstration.\n\nFinal recommendation: verify the complete workflow before release.';
    await store.append(id, { t: 'user', at: revisedAt, text: 'Revise the report with the missing workflow and final recommendation.' });
    await store.append(id, { t: 'outcome', at: revisedAt, provider: 'alpha', status: 'done', report: revisedReport });
    assert.match((await pages.html(pageId))!.html, /Obsolete conclusion/);

    const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
    const started = await daemon.start();
    close = started.close;
    const base = `http://127.0.0.1:${started.port}`;
    const reopened = await fetch(`${base}/api/session/${id}`);
    assert.equal(reopened.status, 200);
    const snap = await reopened.json() as { records: { t: string; report?: string }[] };
    assert.ok(snap.records.some((r) => r.t === 'outcome' && r.report === revisedReport), 'the revised report is already persisted');

    // Use the same public link the owner already has, without a model turn.
    const deadline = Date.now() + 5000;
    let html = '';
    do {
      const opened = await fetch(`${base}${originalShare}`);
      assert.equal(opened.status, 200, 'the existing share link remains usable');
      html = await opened.text();
      if (html.includes('Final recommendation: verify the complete workflow before release.')) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);

    assert.match(html, /Revised coverage report/, 'a Report title does not prove that the page contains the latest saved report');
    assert.match(html, /Storyboard coverage requires a live demonstration\./);
    assert.match(html, /Final recommendation: verify the complete workflow before release\./);
    assert.doesNotMatch(html, /Obsolete conclusion: all workflows are covered\./);
    assert.match(html, /Write the detailed report/, 'the existing plan remains visible');
    assert.equal((await pages.meta(pageId))?.token, meta.token, 'recovery preserves the original share token');

    // Opened again, the page already says what the records say: nothing is written.
    const versionsBefore = (await pages.meta(pageId))?.versions.length;
    assert.equal((await fetch(`${base}/api/session/${id}`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await pages.meta(pageId))?.versions.length, versionsBefore, 'a second open adds no version');
  } finally {
    try {
      await close?.();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});
