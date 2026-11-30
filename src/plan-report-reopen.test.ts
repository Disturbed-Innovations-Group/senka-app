/**
 * A session finished BEFORE reports were put on pages (2026-10-12) has a
 * "Plan — " page of bare steps, or none, while its records already carry the
 * report of its last turn -- and no model turn will ever come to write it.
 * Opening the session is the moment the report is wanted, so the daemon
 * catches the page up from the records then (daemon.ts refreshSessionDoc),
 * on the same share link the panel already holds.
 *
 * Written by an independent reviewer (gpt) against the first version of the
 * fix, which only wrote the report when a turn ended -- and failed on it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { PageStore } from './pages.ts';
import { planDocId } from './plan-doc.ts';
import { Store } from './state.ts';

test('reopening an old session brings its saved report onto the existing plan link without another model turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-report-reopen-'));
  let close: (() => Promise<void>) | undefined;
  try {
    const stateRoot = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const store = new Store(stateRoot);
    const title = 'Senka Copilot izveštaj';
    const id = await store.create(title, workDir, []);
    const at = '2026-10-11T12:00:00.000Z';
    const report = '# Saved coverage report\n\nStoryboard coverage requires a live demonstration.\n\nFinal recommendation: verify the complete workflow.';
    await store.append(id, { t: 'user', at, text: 'Write the detailed report.' });
    await store.append(id, {
      t: 'plan', at, provider: 'alpha',
      steps: [{ id: 'report', text: 'Write the detailed report', state: 'done' }],
    });
    await store.append(id, { t: 'outcome', at, provider: 'alpha', status: 'done', report });

    // Reproduce the persisted state from before reports were put on pages.
    // Seed before boot so no live outcome event can silently repair the fixture.
    const pages = new PageStore(join(stateRoot, 'pages'));
    const pageId = planDocId(id);
    const legacyHtml = '<html><head><title>Plan</title></head><body><ol><li>Write the detailed report</li></ol></body></html>';
    const { meta } = await pages.publish(
      { id: pageId, title: `Plan — ${title}`, html: legacyHtml },
      { actor: 'senka', session: id },
    );
    assert.equal((await pages.html(pageId))?.html, legacyHtml);
    const originalShare = `/p/${pageId}?t=${encodeURIComponent(meta.token)}`;

    const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
    const started = await daemon.start();
    close = started.close;
    const base = `http://127.0.0.1:${started.port}`;
    const reopened = await fetch(`${base}/api/session/${id}`);
    assert.equal(reopened.status, 200);
    const snap = await reopened.json() as { records: { t: string; report?: string }[] };
    assert.ok(snap.records.some((r) => r.t === 'outcome' && r.report === report), 'the report already exists in the reopened conversation');

    // Follow the panel's page lookup and the original shared URL. Allow a
    // background refresh, but never send a new turn or call a private writer.
    const deadline = Date.now() + 5000;
    let html = '';
    let page: { id: string; title: string; share: string } | undefined;
    do {
      const listed = await fetch(`${base}/api/pages`);
      assert.equal(listed.status, 200);
      const listing = await listed.json() as { pages: { id: string; title: string; share: string }[] };
      page = listing.pages.find((p) => p.id === pageId);
      const opened = await fetch(`${base}${originalShare}`);
      assert.equal(opened.status, 200, 'the original plan link remains usable');
      html = await opened.text();
      if (html.includes('Final recommendation: verify the complete workflow.') && page?.title === `Report — ${title}`) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);

    assert.match(html, /Saved coverage report/, 'reopening a legacy session must recover its report, not leave only the old plan steps');
    assert.match(html, /Storyboard coverage requires a live demonstration\./);
    assert.match(html, /Final recommendation: verify the complete workflow\./, 'the end of the report is present too');
    assert.match(html, /Write the detailed report/, 'the original plan is retained');
    assert.ok(html.indexOf('Saved coverage report') < html.indexOf('<ol>'), 'the detailed report precedes the steps');
    assert.equal(page?.title, `Report — ${title}`);
    assert.equal(page?.share, originalShare, 'the panel keeps the existing share link');

    // Opened again, the page is already right: no version is added for nothing.
    const versionsBefore = (await pages.meta(pageId))?.versions.length;
    assert.equal((await fetch(`${base}/api/session/${id}`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await pages.meta(pageId))?.versions.length, versionsBefore, 'a second open writes nothing');
  } finally {
    try {
      await close?.();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('a stalled published-page listing cannot stall opening the conversation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-session-open-pages-'));
  let close: (() => Promise<void>) | undefined;
  let releaseListing: (() => void) | undefined;
  try {
    const stateRoot = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const store = new Store(stateRoot);
    const id = await store.create('conversation opens', workDir, []);
    await store.append(id, { t: 'user', at: '2026-10-25T06:00:00.000Z', text: 'Open this session.' });

    const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
    const pageStore = (daemon as unknown as { pages: PageStore }).pages;
    let markListingStarted!: () => void;
    const listingStarted = new Promise<void>((resolve) => { markListingStarted = resolve; });
    const listingReleased = new Promise<void>((resolve) => { releaseListing = resolve; });
    pageStore.list = async () => {
      markListingStarted();
      await listingReleased;
      return { pages: [], problems: [] };
    };

    const started = await daemon.start();
    close = started.close;
    const base = `http://127.0.0.1:${started.port}`;
    const stalledListing = fetch(`${base}/api/pages`);
    await listingStarted;

    const opened = await Promise.race([
      fetch(`${base}/api/session/${id}`),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('session open waited for the stalled page listing')), 1500)),
    ]);
    assert.equal(opened.status, 200);
    const snap = await opened.json() as { title: string };
    assert.equal(snap.title, 'conversation opens');

    const sessionPages = await Promise.race([
      fetch(`${base}/api/session/${id}/pages`),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('session page actions waited for the stalled page listing')), 1500)),
    ]);
    assert.equal(sessionPages.status, 200, 'the direct plan and report lookup stays available while the optional list is stalled');

    releaseListing?.();
    releaseListing = undefined;
    assert.equal((await stalledListing).status, 200);
  } finally {
    releaseListing?.();
    try {
      await close?.();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('opening a session that never planned and only chatted writes no page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-report-reopen-'));
  let close: (() => Promise<void>) | undefined;
  try {
    const stateRoot = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const store = new Store(stateRoot);
    const id = await store.create('chat', workDir, []);
    const at = '2026-10-11T12:00:00.000Z';
    await store.append(id, { t: 'user', at, text: 'what does git stash do?' });
    await store.append(id, { t: 'outcome', at, provider: 'alpha', status: 'done', report: 'It parks uncommitted changes; git stash pop brings them back.' });

    const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
    const started = await daemon.start();
    close = started.close;
    const base = `http://127.0.0.1:${started.port}`;
    assert.equal((await fetch(`${base}/api/session/${id}`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const listing = await (await fetch(`${base}/api/pages`)).json() as { pages: { id: string }[] };
    assert.equal(listing.pages.length, 0, 'a short chat answer stays in the chat');
  } finally {
    try {
      await close?.();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});
