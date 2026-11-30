/**
 * Joining a team by email, against a REAL Supabase (the local stack): the
 * owner invites an address, the person signed in with a code sent to that
 * address sees the invite and joins with no code; a password sign-in of the
 * same address is NOT offered it and is refused (migration
 * 20261022200000_email_invite_proof); the invite-code door still works.
 *
 *   cd cloud && supabase start   (migrations applied)
 *   SENKA_CLOUD_TEST_URL, SENKA_CLOUD_TEST_KEY, SENKA_CLOUD_TEST_SERVICE_KEY
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, CloudError, type SecretBox } from './cloud.ts';

const env = (n: string): string => process.env[n] ?? '';
const URL_ = env('SENKA_CLOUD_TEST_URL');
const KEY = env('SENKA_CLOUD_TEST_KEY');
const SERVICE = env('SENKA_CLOUD_TEST_SERVICE_KEY');
const skip = URL_ !== '' && KEY !== '' && SERVICE !== '' ? false : 'set SENKA_CLOUD_TEST_URL/KEY/SERVICE_KEY (local stack)';

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(name: string): string | null {
    return this.map.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    this.map.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.map.delete(name);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function admin(path: string, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(`${URL_}/auth/v1/admin/${path}`, {
    method: 'POST',
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const b = (await r.json()) as Record<string, unknown>;
  assert.ok(r.status === 200 || r.status === 201, `admin ${path}: ${r.status} ${JSON.stringify(b).slice(0, 200)}`);
  return b;
}

/** A 6-digit email code for an existing address, minted without sending mail. */
async function codeFor(email: string): Promise<string> {
  const b = await admin('generate_link', { type: 'magiclink', email });
  return ((b['properties'] ?? b) as Record<string, string>)['email_otp']!;
}

async function cloud(): Promise<Cloud> {
  const root = await mkdtemp(join(tmpdir(), 'senka-invite-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: { SENKA_CLOUD_URL: URL_, SENKA_CLOUD_KEY: KEY } });
  await c.load();
  return c;
}

const addr = (who: string) => `${who}-${randomUUID().slice(0, 8)}@senka.test`;

describe('joining a team by email, against a real Supabase', { skip }, () => {
  it('invited by email: signed in with a code, the invite is offered and Join needs no code', async () => {
    const ownerEmail = addr('owner');
    const inviteeEmail = addr('colleague');
    await admin('users', { email: ownerEmail, email_confirm: true });
    await admin('users', { email: inviteeEmail, email_confirm: true });

    const owner = await cloud();
    await owner.signInWithCode(ownerEmail, await codeFor(ownerEmail));
    const teamId = await owner.createTeam(`T ${randomUUID().slice(0, 6)}`, 'Owner');

    // The colleague is already signed in and on no team -- the owner's case.
    const colleague = await cloud();
    await colleague.signInWithCode(inviteeEmail, await codeFor(inviteeEmail));
    assert.equal(colleague.status()['teamId'], null);
    assert.deepEqual(await colleague.emailInvitedTeams(), [], 'no invite yet: only the code form');

    await owner.emailInvite(inviteeEmail.toUpperCase(), 'member');
    const pending = (await owner.pendingEmailInvites()) as { email: string }[];
    assert.deepEqual(pending.map((p) => p.email), [inviteeEmail]);

    // "Check for an invite": the list the panel draws Join team from.
    const offered = await colleague.emailInvitedTeams();
    assert.deepEqual(offered.map((t) => [t.team_id, t.role]), [[teamId, 'member']]);
    // Join team: no code.
    assert.equal(await colleague.acceptEmailInvite('Colleague'), teamId);
    assert.equal(colleague.status()['teamId'], teamId);
    assert.deepEqual((await colleague.teams()).map((t) => [t.id, t.role]), [[teamId, 'member']]);
    assert.deepEqual(await owner.pendingEmailInvites(), [], 'the invite is used up');
    owner.stop();
    colleague.stop();
  });

  it('a password sign-in of the invited address is not offered the invite and cannot take it', async () => {
    const ownerEmail = addr('owner');
    const victim = addr('victim');
    await admin('users', { email: ownerEmail, email_confirm: true });
    const owner = await cloud();
    await owner.signInWithCode(ownerEmail, await codeFor(ownerEmail));
    await owner.createTeam(`T ${randomUUID().slice(0, 6)}`, 'Owner');
    await owner.emailInvite(victim, 'member');

    // Someone types the victim's address and a password ("Confirm email" is off).
    const intruder = await cloud();
    await intruder.signUp(victim, `Pw-${randomUUID()}`);
    assert.equal(intruder.status()['signedIn'], true);
    assert.equal(intruder.status()['teamId'], null, 'not auto-joined at sign-up');
    assert.deepEqual(await intruder.emailInvitedTeams(), []);
    await assert.rejects(() => intruder.acceptEmailInvite('x'), (e: unknown) => e instanceof CloudError && /sign in with a code sent to that email/.test(e.message));
    assert.equal(((await owner.pendingEmailInvites()) as unknown[]).length, 1, 'the invite is still waiting');
    owner.stop();
    intruder.stop();
  });

  it('the invite-code door still works', async () => {
    const ownerEmail = addr('owner');
    const joinerEmail = addr('joiner');
    await admin('users', { email: ownerEmail, email_confirm: true });
    await admin('users', { email: joinerEmail, email_confirm: true });
    const owner = await cloud();
    await owner.signInWithCode(ownerEmail, await codeFor(ownerEmail));
    const teamId = await owner.createTeam(`T ${randomUUID().slice(0, 6)}`, 'Owner');
    const code = await owner.invite('member');
    const joiner = await cloud();
    await joiner.signInWithCode(joinerEmail, await codeFor(joinerEmail));
    assert.equal(await joiner.joinTeam(code, 'Joiner'), teamId);
    assert.deepEqual((await joiner.teams()).map((t) => [t.id, t.role]), [[teamId, 'member']]);
    owner.stop();
    joiner.stop();
  });
});
