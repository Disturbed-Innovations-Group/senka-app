/**
 * `room_review` "history" (room-digest.ts historyText): the Copilot to-do
 * Playbook ranks from it, so every proposal must sit under the day that made
 * it, with its status -- an approved one is not "still missing".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { historyText, notOpenIds } from './room-digest.ts';
import type { RoomDigestRow, TeamSkillProposalRow } from './cloud.ts';

const digest = (id: string, day: string): RoomDigestRow => ({ id, day, summary: `summary of ${day}`, observations: 3, created_at: `${day}T20:00:00Z` });
const proposal = (id: string, digestId: string | null, status: TeamSkillProposalRow['status']): TeamSkillProposalRow => ({
  id, skill: 'stvorio-image', title: `title ${id}`, change: `change ${id}`, why: `why ${id}`, source: digestId === null ? 'member' : 'senka',
  proposed_by: 'u', digest: digestId, status, decided_at: null, applied_version: status === 'approved' ? 1 : null, created_at: '2026-10-20T20:00:00Z',
});

test('history: days oldest first, each proposal under its day with its status', () => {
  const text = historyText(
    [digest('d2', '2026-10-16'), digest('d1', '2026-10-15')],
    [proposal('p3', null, 'open'), proposal('p2', 'd2', 'rejected'), proposal('p1', 'd1', 'approved')],
  );
  assert.match(text, /^2 digest\(s\) 2026-10-15\.\.2026-10-16, 3 proposal\(s\)\./);
  const d1 = text.indexOf('## 2026-10-15'), d2 = text.indexOf('## 2026-10-16'), members = text.indexOf("## Without a digest (members')");
  assert.ok(d1 !== -1 && d1 < d2 && d2 < members, 'oldest day first, members last');
  assert.ok(text.indexOf('- p1 · approved (v1)') > d1 && text.indexOf('- p1 ·') < d2, 'p1 under its own day');
  assert.ok(text.indexOf('- p2 · rejected') > d2 && text.indexOf('- p2 ·') < members);
  assert.ok(text.indexOf('- p3 · open') > members);
  assert.doesNotMatch(text, /older ones may be missing/);
});

test('publish refusal names each id: a retyped UUID points at the real one (b693135f, 2026-11-06)', () => {
  const real = 'b693135f-d9b6-4344-9069-686168827e0e';
  const typed = 'b693135f-d9b6-4e77-a7fc-3fb9ff0c7b39';
  const open = [proposal(real, 'd1', 'open'), { ...proposal('v1', 'd1', 'open'), skill: 'stvorio-video' }];
  assert.equal(notOpenIds([real], open, 'stvorio-image'), '');
  assert.match(notOpenIds([typed], open, 'stvorio-image'), new RegExp(`${typed} is no proposal id; the open one starting b693135f is ${real}`));
  assert.match(notOpenIds(['v1'], open, 'stvorio-image'), /v1 is open for stvorio-video, not stvorio-image/);
  assert.match(notOpenIds(['gone'], open, 'stvorio-image'), /gone is not open/);
});

test('history: a full page says rows may be missing', () => {
  assert.match(historyText([digest('d1', '2026-10-15')], [], 1), /older ones may be missing/);
});
