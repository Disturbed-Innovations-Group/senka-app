import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudBrowserRefusal, prodHosts, PROD_HOSTS } from './cloud-browser-policy.ts';

test('cloud browser refuses private addresses, metadata, and internal names even when allowlisted', () => {
  for (const host of [
    '169.254.169.254', '10.0.0.5', '172.16.0.5', '192.168.1.1', '127.0.0.1',
    '[fe80::1]', '[fd00::1]', '[fdaa::1]', '[::ffff:169.254.169.254]', '[::1]',
    'worker.internal', 'localhost.', 'app.localhost.',
  ]) {
    assert.match(cloudBrowserRefusal(`http://${host}/`, [host]) ?? '', /private network/, host);
  }
});

test('cloud browser refuses production, infrastructure, and merge URLs even when allowlisted', () => {
  assert.ok(PROD_HOSTS.length > 0, 'production hosts are read from config/sign-in.json');
  assert.ok(PROD_HOSTS.every((h) => cloudBrowserRefusal(`https://www.${h}/`, []) !== null), 'www. of a production host is refused too');
  assert.deepEqual(prodHosts('no-such-file.json', 'Prod.Example, '), ['prod.example']);
  for (const url of [
    ...PROD_HOSTS.map((host) => `https://${host}/`),
    'https://supabase.com/dashboard/project/example',
    'https://example.supabase.co/auth/v1/admin/users',
    'https://app.netlify.com/',
    'https://fly.io/dashboard',
    'https://github.com/owner/repo/pull/1/merge',
    'https://github.com/owner/repo/pull/1/%6derge',
    'https://github.com/owner/repo/settings',
    'https://api.github.com/repos/owner/repo/pulls/1/merge',
  ]) {
    assert.match(cloudBrowserRefusal(url, [new URL(url).hostname]) ?? '', /infrastructure/, url);
  }
});

test('cloud browser accepts only HTTP(S) and matches allowlist hosts exactly', () => {
  for (const url of ['javascript:alert(1)', 'file:///tmp/profile', 'data:text/plain,test', 'about:blank']) {
    assert.match(cloudBrowserRefusal(url, []) ?? '', /only allows HTTP and HTTPS/, url);
  }
  assert.match(cloudBrowserRefusal('https://other.example/', ['example.com']) ?? '', /allowlist/);
  assert.match(cloudBrowserRefusal('https://example.com.other.example/', ['example.com']) ?? '', /allowlist/);
  assert.equal(cloudBrowserRefusal('https://example.com./page', ['EXAMPLE.COM']), null);
  assert.equal(cloudBrowserRefusal('https://github.com/owner/repo/pull/1', []), null);
});
