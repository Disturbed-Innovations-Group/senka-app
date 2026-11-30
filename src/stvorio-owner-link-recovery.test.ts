/**
 * A successful owner sign-in must remember the verified Stvorio identity
 * even when reading that owner's memberships temporarily fails. Otherwise
 * the production fallback (owner ids without emails) cannot link a colleague
 * later, although the owner already signed in successfully.
 *
 * Runs the real sign-in handler and HTTP dependencies; no live services.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  adminDeps,
  fetchAppTeamOwners,
  fetchAppUser,
  handleSignIn,
} from '../cloud/supabase/functions/app-sign-in/core.ts';

test('a successful Stvorio owner sign-in records the verified identity despite a temporary team lookup failure', async () => {
  const app = { url: 'https://stvorio.test', key: 'public-test-key' };
  const cloudUrl = 'https://senka.test';
  const serviceKey = 'service-test-key';
  const recorded: unknown[] = [];
  const calls: string[] = [];
  const response = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status });

  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === `${app.url}/auth/v1/user`) {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer owner-session');
      return response(200, {
        id: 'stvorio-owner',
        email: 'Owner@Example.com',
        email_confirmed_at: '2026-10-01T00:00:00Z',
      });
    }
    if (url === `${app.url}/rest/v1/rpc/my_team_owner_emails`) {
      return response(404, { code: 'PGRST202', message: 'Could not find the function' });
    }
    if (url.startsWith(`${app.url}/rest/v1/team_members?`)) {
      return response(503, { message: 'temporary membership service outage' });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${serviceKey}`);
    if (url === `${cloudUrl}/auth/v1/admin/users`) {
      return response(422, { error_code: 'email_exists' });
    }
    if (url === `${cloudUrl}/auth/v1/admin/generate_link`) {
      return response(200, { hashed_token: 'h'.repeat(56) });
    }
    if (url === `${cloudUrl}/rest/v1/rpc/app_sign_in_teams`) {
      recorded.push(JSON.parse(String(init?.body)));
      return response(200, []);
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  const result = await handleSignIn({ app: 'stvorio', access_token: 'owner-session' }, {
    apps: { stvorio: app },
    appUser: (a, token) => fetchAppUser(a, token, fetchFn),
    appTeamOwners: (a, token, userId) => fetchAppTeamOwners(a, token, userId, fetchFn),
    ...adminDeps(cloudUrl, serviceKey, fetchFn),
  });

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body['ok'], true);
  assert.equal(result.body['token_hash'], 'h'.repeat(56));
  assert.match(String(result.body['team_error']), /503/);
  assert.deepEqual(result.body['joined_teams'], [], 'an unavailable membership list grants no memberships');
  assert.ok(calls.some((url) => url.startsWith(`${app.url}/rest/v1/team_members?`)));
  assert.deepEqual(recorded, [{
    p_app: 'stvorio',
    p_app_user: 'stvorio-owner',
    p_email: 'owner@example.com',
    p_owners: [],
    p_owner_emails: [],
  }], 'successful authentication must still record the verified owner identity, so a later colleague sign-in can resolve this owner without another owner sign-in');
});
