/**
 * Ship it's Netlify step: start a production build of a site whose automatic
 * builds stay stopped on purpose (stop_builds: true).
 *
 * Netlify refuses every build -- API, build hook, UI -- while builds are
 * stopped, so the only way to build without leaving them on is a window of a
 * few seconds: stop_builds off, POST a build, stop_builds on, read it back.
 * A build already started finishes normally after the switch is back on.
 * The switch goes back on whatever happened in between, and a failed restore
 * is a failure of the whole step, never a footnote.
 *
 * Plain JS on purpose: the daemon runs it as
 *   powershell -File secrets.ps1 run -Keys NETLIFY_AUTH_TOKEN node src/netlify-build.mjs <siteId>
 * so the token lives only in this child's environment, never in the daemon's
 * (whose env every MCP server and shell tool inherits). It prints one JSON line
 * and never the token.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.netlify.com/api/v1';

export async function startBuild(siteId, token, f = fetch) {
  const call = async (method, path, body) => {
    const r = await f(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} answered ${r.status}: ${text.slice(0, 200)}`);
    return text === '' ? {} : JSON.parse(text);
  };
  const isStopped = async () => (await call('GET', `/sites/${siteId}`)).build_settings?.stop_builds === true;
  const setStop = (v) => call('PATCH', `/sites/${siteId}`, { build_settings: { stop_builds: v } });

  // Builds already on: the push itself builds, and a POST here would build twice.
  if (!(await isStopped())) return { ok: true, skipped: 'automatic builds are on; the push builds the site' };

  let build = null;
  let failure = null;
  try {
    await setStop(false);
    build = await call('POST', `/sites/${siteId}/builds`);
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  let restored = false;
  let restoreError = null;
  for (let attempt = 0; attempt < 3 && !restored; attempt++) {
    try {
      await setStop(true);
      restored = await isStopped();
    } catch (e) {
      restoreError = e instanceof Error ? e.message : String(e);
    }
  }
  if (!restored) {
    return { ok: false, restored: false, buildId: build?.id ?? null, error: `automatic builds are STILL ON (stop_builds not back to true${restoreError ? `: ${restoreError}` : ''})${failure ? `; the build also failed: ${failure}` : ''}` };
  }
  if (failure !== null) return { ok: false, restored: true, error: failure };
  return { ok: true, restored: true, buildId: build?.id ?? null, deployId: build?.deploy_id ?? null };
}

/**
 * The commit the site's PUBLISHED deploy was built from (Netlify records it for
 * every build it makes from Git). null commit = a deploy uploaded by hand, which
 * carries none -- such a site must report its version itself (build-info.json).
 */
export async function publishedCommit(siteId, token, f = fetch) {
  const r = await f(`${API}/sites/${siteId}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return { ok: false, error: `GET /sites/${siteId} answered ${r.status}` };
  const d = (await r.json())?.published_deploy;
  if (!d) return { ok: false, unpublished: true, error: 'the site has no published deploy' };
  const commit = typeof d.commit_ref === 'string' && /^[0-9a-f]{40}$/i.test(d.commit_ref) ? d.commit_ref : null;
  return { ok: true, commit, deployId: d.id ?? null, state: d.state ?? null };
}

export async function deployStatus(deployId, token, f = fetch) {
  const r = await f(`${API}/deploys/${deployId}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return { ok: false, error: `GET /deploys/${deployId} answered ${r.status}` };
  const deploy = await r.json();
  if (typeof deploy?.state !== 'string') return { ok: false, error: 'the deploy has no state' };
  return { ok: true, state: deploy.state, commit: deploy.commit_ref ?? null, errorMessage: deploy.error_message };
}

/** Waits until a deploy is published ("ready") or fails; a deploy still building at the deadline is a failure. */
export async function waitDeploy(deployId, token, f = fetch, { timeoutMs = 25 * 60_000, everyMs = 15_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const until = now() + timeoutMs;
  for (;;) {
    const d = await deployStatus(deployId, token, f);
    if (!d.ok) return d;
    if (d.state === 'ready') return { ok: true, state: 'ready', commit: d.commit };
    if (d.state === 'error' || d.state === 'rejected' || d.state === 'canceled' || d.state === 'cancelled') {
      return { ok: false, state: d.state, error: `the deploy ended ${d.state}: ${String(d.errorMessage ?? '').slice(0, 200)}` };
    }
    if (now() >= until) return { ok: false, state: d.state, error: `the deploy was still ${d.state} after ${Math.round(timeoutMs / 60_000)} min` };
    await sleep(everyMs);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  const steps = { published: publishedCommit, status: deployStatus, wait: waitDeploy };
  const step = Object.hasOwn(steps, process.argv[2]) ? steps[process.argv[2]] : startBuild;
  const site = (step === startBuild ? process.argv[2] : process.argv[3]) ?? '';
  const r = !token
    ? { ok: false, error: 'NETLIFY_AUTH_TOKEN is not set' }
    : !/^[0-9a-f-]{24,36}$/i.test(site)
      ? { ok: false, error: `not a Netlify id: ${site}` }
      : await step(site, token).catch((e) => ({ ok: false, error: String(e) }));
  console.log(JSON.stringify(r));
  process.exitCode = r.ok ? 0 : 1;
}
