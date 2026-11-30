/**
 * Senka talks to Stvorio's PRODUCTION MCP and Copilot bridge, never DEV.
 *
 * Owner's rule, 2026-10-10: "Nikad ne koristimo više dev mcp nego production
 * mcp." The same day a carried-over change had pointed the Copilot bridge at
 * stvorio-dev -- a config edit no other test would have noticed. DEV spends
 * credits that the real (PROD) ledger never shows, and its elements, models and
 * assets are not the ones the people using Copilot have.
 *
 * These read the shipped config files, so pointing either back at DEV fails
 * the proof instead of reaching the live daemon.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROD_REF = 'gkaphrfttecamzkjcxjy';
const DEV_REF = 'eokcptwookfkyklxduzt';

function json(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, rel), 'utf8').replace(/^﻿/, '')) as Record<string, unknown>;
}

test('the Copilot bridge answers through PROD: PROD bridge URL, PROD key, the PROD MCP server', () => {
  const b = json('config/copilot-bridge.json');
  assert.equal(b['mcpServer'], 'stvorio');
  assert.ok(String(b['url']).includes(`${PROD_REF}.supabase.co`), `bridge url is not PROD: ${String(b['url'])}`);
  assert.equal(b['key'], '${STVORIO_MCP_KEY_PROD}');
  assert.doesNotMatch(JSON.stringify(b), new RegExp(`${DEV_REF}|_DEV\\b|stvorio-dev`));
});

test('the DEV Stvorio MCP server is switched off in Senka, and the PROD one points at PROD', () => {
  const servers = json('config/mcp.json')['mcpServers'] as Record<string, Record<string, unknown>>;
  assert.equal(servers['stvorio-dev']?.['disabled'], true);
  assert.ok(String(servers['stvorio']?.['url']).includes(`${PROD_REF}.supabase.co`));
  assert.doesNotMatch(JSON.stringify(servers), new RegExp(DEV_REF));
  // Spending through this key is refused until the owner approves a budget on a card (spend-budget.ts).
  assert.equal((servers['stvorio']?.['headers'] as Record<string, string>)['X-Stvorio-Spend-Budget'], 'required');
});
