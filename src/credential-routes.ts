/**
 * The credential and provider routes: `/api/accounts` (and a tool's
 * `/sign-in` / `/sign-out`), `/api/keys`, `/api/providers` and
 * `/api/providers/:id/(models|tiers|enabled)`.
 *
 * Moved out of daemon.ts on 2026-10-02 unchanged (pattern: profile-routes.ts).
 *
 * The daemon checks explicit owner authority before these handlers run.
 * The handlers validate the request and perform the authorised action.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { readAccounts, catalogue as accountCatalogue, startSignIn, runsFor } from './accounts.ts';
import { KeyStoreUnavailable, type KeyStore } from './keys.ts';
import { listModels } from './models.ts';
import type { Registry } from './registry.ts';
import type { Daemon } from './daemon.ts';
import { LocalSignIns } from './local-signin.ts';

/** One per daemon: a sign-in is a child process that outlives the request that started it. */
const localSignIns = new LocalSignIns();

export interface CredentialRouteDeps {
  readonly keys: KeyStore;
  readonly registry: Registry;
  /** Rebuild the router after a change; the error text, or null. Never throws. */
  readonly refreshQuietly: () => Promise<string | null>;
  readonly verifyProvider: (id: string, model: string, place: string) => Promise<{ ok: boolean; error?: string }>;
  /** The team server's own sign-in, started from this computer (hub-signin.ts): `start` answers the link, `code` its verdict. */
  readonly hubSignIn: (id: string, body: Record<string, unknown>) => Promise<{ ok: boolean; link?: string; error?: string }>;
  readonly providerStatus: () => ReturnType<Daemon['providerStatus']>;
  readonly retiredForPanel: () => { id: string; label: string; model: string; keyNames: readonly string[] }[];
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** Answers the request when it is a credential or provider route; false leaves it to the caller. */
export async function credentialRoute(path: string, req: IncomingMessage, res: ServerResponse, url: URL, d: CredentialRouteDeps): Promise<boolean> {
  /**
   * Who the owner is signed in as, per tool.
   *
   * Read fresh on every request and never cached: he signs in and out in his
   * own terminal while this daemon runs, so a cached row is wrong exactly
   * when it matters. Three short-lived status processes per screen open is
   * the cheaper of the two mistakes.
   *
   * Nothing here is recorded into a session's JSONL. An email and an
   * organisation are not a turn, and the transcript is replayed into model
   * context -- the one place this information has no business being.
   */
  if (path === '/api/accounts') {
    if (req.method === 'GET') {
      const rows = await readAccounts({
        // NAMES only. `list()` never returns a value, not even a fragment
        // (see the comment on /api/keys below), and nothing downstream of
        // here asks for one.
        keyNames: d.keys.list().map((k) => k.name),
        // The EFFECTIVE registry, not the compiled-in list: it is editable
        // at runtime, and a screen showing a ladder the daemon would not
        // actually call is a screen that lies quietly.
        providers: d.registry.effective().providers,
        // Switched-off providers keep their row, so they can be turned back on.
        retired: d.registry.effective().retired,
        // Senka takes a key from its own store OR from the environment
        // (providers.ts `resolveKeySource`). Reading only the store would
        // report "no key" for a provider launched through
        // `secrets.ps1 run -Keys ...` and working fine.
        inEnv: (name) => {
          const v = process.env[name];
          return v !== undefined && v !== '';
        },
      });
      // Two Claude logins exist once a team server runs Claude, and this row is only one of them:
      // said here, where "signed in" would otherwise read as "Claude works in Senka" (2026-11-25).
      const place = d.providerStatus().all.find((p) => p.id === 'claude')?.recoveryPlace;
      const told = place === undefined || place === 'local' ? rows : rows.map((r) => (r.id !== 'claude-code' ? r : {
        ...r,
        note: [r.note, `This is the sign-in of Claude Code on this computer. Senka runs Claude on the team server (${place}), which has a sign-in of its own -- the System list shows whether that one answers.`].filter(Boolean).join(' '),
      }));
      d.json(res, 200, { accounts: told });
      return true;
    }
    d.json(res, 405, { ok: false, error: 'GET only' });
    return true;
  }

  /**
   * Start a vendor's own sign-in, or its sign-out.
   *
   * The body carries a TOOL ID and nothing else -- never a command, a path,
   * a code or a credential. The command run is looked up from the fixed
   * catalogue in accounts.ts, so a request cannot name what gets executed.
   *
   * The child is detached and its output is IGNORED, not captured. A login
   * flow prints an authorisation URL and sometimes a device code; capturing
   * that stream to show progress would put both into the daemon, the panel
   * and any log that records them. Ignoring it is what makes the leak
   * impossible rather than filtered.
   *
   * Completion is observed by re-reading `/api/accounts`, never by waiting
   * on the process: the browser half of an OAuth flow outlives the child
   * that opened it, so exit 0 proves nothing about being signed in.
   */
  const verify = /^\/api\/providers\/([a-z-]+)\/verify$/.exec(path);
  if (verify) {
    if (req.method !== 'POST') d.json(res, 405, { ok: false, error: 'POST only' });
    else {
      const body = await d.body(req);
      const result = await d.verifyProvider(verify[1]!, String(body.model ?? ''), String(body.place ?? ''));
      d.json(res, result.ok ? 200 : 409, result);
    }
    return true;
  }
  /**
   * The team server's sign-in for a model that runs there. The answer to
   * `start` carries Anthropic's sign-in link and the body of `code` the code
   * from that page: both go to the panel and the server and nowhere else --
   * not a log line, not a session record.
   */
  const hubSign = /^\/api\/providers\/([a-z-]+)\/hub-sign-in$/.exec(path);
  if (hubSign) {
    if (req.method !== 'POST') d.json(res, 405, { ok: false, error: 'POST only' });
    else {
      const result = await d.hubSignIn(hubSign[1]!, await d.body(req));
      d.json(res, result.ok ? 200 : 409, result);
    }
    return true;
  }
  /**
   * This computer's own subscription sign-in, inside the app (local-signin.ts):
   * `start` answers the vendor's link (and codex's code), `code` hands the code
   * from claude's page to the CLI, `state` says whether it finished. Link and
   * code go to the panel only -- not a log line, not a session record.
   */
  const connect = /^\/api\/accounts\/([a-z-]+)\/connect$/.exec(path);
  if (connect) {
    if (req.method !== 'POST') {
      d.json(res, 405, { ok: false, error: 'POST only' });
      return true;
    }
    const spec = accountCatalogue().find((s) => s.id === connect[1]);
    const body = await d.body(req);
    const step = body['step'];
    if (spec === undefined || !existsSync(spec.bin)) d.json(res, 404, { ok: false, error: spec === undefined ? 'no such tool' : 'that tool is not installed on this machine' });
    else if (step === 'start') {
      const r = await localSignIns.start(spec);
      d.json(res, r.ok ? 200 : 409, r);
    } else if (step === 'code') {
      const r = localSignIns.code(spec.id, String(body['code'] ?? ''));
      d.json(res, r.ok ? 200 : 409, r);
    } else if (step === 'state') d.json(res, 200, { ok: true, ...localSignIns.state(spec.id) });
    else if (step === 'cancel') {
      localSignIns.cancel(spec.id);
      d.json(res, 200, { ok: true });
    } else d.json(res, 400, { ok: false, error: 'step is start, code, state or cancel' });
    return true;
  }
  const signMatch = /^\/api\/accounts\/([a-z-]+)\/(sign-in|sign-out)$/.exec(path);
  if (signMatch !== null) {
    if (req.method !== 'POST') {
      d.json(res, 405, { ok: false, error: 'POST only' });
      return true;
    }
    const [, id, action] = signMatch as unknown as [string, string, 'sign-in' | 'sign-out'];
    const spec = accountCatalogue().find((s) => s.id === id);
    if (spec === undefined) {
      d.json(res, 404, { ok: false, error: 'no such tool' });
      return true;
    }

    const command = action === 'sign-in' ? spec.signInCommand : spec.signOutCommand;

    /**
     * Permission comes from the LIVE row, not the static catalogue.
     *
     * `spec.canSignOut` only says the tool has a logout command at all. The
     * row adds the two conditions that actually matter -- installed, and
     * currently signed in -- and the route was checking neither. It would
     * open a console window running `claude auth logout` for a tool that is
     * not on this machine, or that is already signed out. Worse, the route
     * was LOOSER than the button it backs, which is the wrong way round for
     * the half that anyone can call directly.
     */
    const installed = existsSync(spec.bin);
    // Opening a login only needs the installed tool. Avoid waiting on unrelated vendors.
    const live = action !== 'sign-out' || !installed ? undefined : (
      await readAccounts({
        keyNames: d.keys.list().map((k) => k.name),
        // The EFFECTIVE registry, not the compiled-in list: it is editable
        // at runtime, and a screen showing a ladder the daemon would not
        // actually call is a screen that lies quietly.
        providers: d.registry.effective().providers,
        retired: d.registry.effective().retired,
        inEnv: (name) => {
          const v = process.env[name];
          return v !== undefined && v !== '';
        },
      })
    ).find((r) => r.id === id);

    const permitted = action === 'sign-in' ? installed && spec.canSignIn : live?.canSignOut === true;

    if (command === undefined || !permitted) {
      /**
       * Three different refusals, said apart.
       *
       * This used to answer with `spec.note` whatever the cause, so a tool
       * that was simply not installed got gemini's sentence about having no
       * logout command. Each of these is fixed by a different action, and a
       * message that names the wrong one is worse than a generic refusal.
       */
      const why =
        !installed || live?.state === 'not-installed'
          ? 'that tool is not installed on this machine'
          : command === undefined
            ? (spec.note ?? 'this tool does not offer that from the command line')
            : action === 'sign-out' && live?.state !== 'signed-in'
              ? 'you are not signed in to that tool'
              : (spec.note ?? 'this tool does not offer that from the command line');
      d.json(res, 409, { ok: false, error: why });
      return true;
    }

    const started = await startSignIn(spec, action);
    // 202: asked for, not finished. The panel polls /api/accounts and shows
    // the command if nothing changes -- a window opened by a service does
    // not reliably reach the owner's desktop, which is why the command is
    // returned here every time rather than only on failure.
    d.json(res, started.ok ? 202 : 500, {
      ok: started.ok,
      ...(started.ok ? {} : { error: started.why }),
      command,
      watch: '/api/accounts',
    });
    return true;
  }

  /**
   * The credential store, by NAME.
   *
   * GET returns names and dates. It returns no key value and no fragment of
   * one -- not a last-4, not a length. A UI that shows part of a secret trains
   * the person reading it to believe the rest is safe to display, and the next
   * change shows a bit more. Presence plus a date answers the only question a
   * settings panel actually has: is a key saved here, and how recently.
   *
   * PUT saves one. DELETE removes one. Both rebuild the router, so a key takes
   * effect on the next turn without a restart.
   */
  if (path === '/api/keys') {
    if (req.method === 'GET') {
      d.json(res, 200, {
        keys: d.keys.list().map((k) => ({ name: k.name, setAt: k.setAt })),
        // Named so the UI can offer the names providers actually look for,
        // rather than making the operator remember ANTROPHIC.
        wanted: [...new Set(d.registry.effective().providers.flatMap((p) => p.keyEnv))],
        unavailable: d.keys.reason(),
      });
      return true;
    }

    if (req.method === 'PUT') {
      const b = await d.body(req);
      const name = typeof b['name'] === 'string' ? b['name'] : '';
      const value = typeof b['value'] === 'string' ? b['value'] : '';
      if (name === '' || value === '') {
        d.json(res, 400, { ok: false, error: 'name and value are both required' });
        return true;
      }
      try {
        await d.keys.set(name, value);
      } catch (e) {
        // The store's own words: "unavailable" and "you typed a blank" are
        // different problems and the operator can only fix one of them.
        const why = e instanceof KeyStoreUnavailable ? e.cause_ : e instanceof Error ? e.message : String(e);
        d.json(res, 400, { ok: false, error: why });
        return true;
      }
      // The key is ALREADY on disk by this point. A throw from the rebuild
      // must not turn into a 500, because the panel reads that as "not saved"
      // and the operator retypes a key that is in fact stored. Reported as a
      // separate, non-fatal condition instead.
      const refreshError = await d.refreshQuietly();
      // The saved value is NOT echoed. The response says what changed and what
      // is now reachable, which is what the panel needs to redraw.
      d.json(res, 200, { ok: true, name, refreshError, providers: d.providerStatus().all });
      return true;
    }

    if (req.method === 'DELETE') {
      const name = url.searchParams.get('name') ?? '';
      if (name === '') {
        d.json(res, 400, { ok: false, error: 'name is required' });
        return true;
      }
      let removed: boolean;
      try {
        removed = await d.keys.delete(name);
      } catch (e) {
        const why = e instanceof KeyStoreUnavailable ? e.cause_ : e instanceof Error ? e.message : String(e);
        d.json(res, 400, { ok: false, error: why });
        return true;
      }
      const refreshError = await d.refreshQuietly();
      d.json(res, 200, { ok: true, removed, refreshError, providers: d.providerStatus().all });
      return true;
    }

    d.json(res, 405, { ok: false, error: 'GET, PUT or DELETE' });
    return true;
  }

  /**
   * One provider's models: which it offers now, and which runs at each rung.
   *
   * GET asks the vendor (models.ts) -- on the owner's click only, never on a
   * Settings open. PUT changes some rungs and is merged against the overlay
   * re-read from disk under a lock (Registry.editOne), so a panel holding an
   * old list cannot write it back, and a file that failed to load is refused
   * rather than overwritten. A small model is refused by the registry's validation, not by
   * the panel's filter: the filter is a convenience, this is the guard.
   */
  const provMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]*)\/(models|tiers|enabled)$/.exec(path);
  if (provMatch !== null) {
    const [, id, what] = provMatch as unknown as [string, string, 'models' | 'tiers' | 'enabled'];
    if (what === 'enabled') {
      if (req.method !== 'PUT') {
        d.json(res, 405, { ok: false, error: 'PUT only' });
        return true;
      }
      const b = await d.body(req);
      if (typeof b['enabled'] !== 'boolean') {
        d.json(res, 400, { ok: false, error: 'enabled must be true or false' });
        return true;
      }
      const known =
        d.registry.effective().providers.some((p) => p.id === id) || d.registry.effective().retired.some((r) => r.id === id);
      if (!known) {
        d.json(res, 404, { ok: false, error: 'no such provider' });
        return true;
      }
      const problems = await d.registry.setEnabled(id, b['enabled']);
      if (problems.length > 0) {
        d.json(res, 400, { ok: false, error: problems.map((p) => `${p.where}: ${p.why}`).join('; '), problems });
        return true;
      }
      const refreshError = await d.refreshQuietly();
      d.json(res, 200, { ok: true, refreshError, enabled: b['enabled'] });
      return true;
    }
    if (what === 'models') {
      if (req.method !== 'GET') {
        d.json(res, 405, { ok: false, error: 'GET only' });
        return true;
      }
      const cfg = d.registry.effective().providers.find((p) => p.id === id);
      if (cfg === undefined) {
        d.json(res, 404, { ok: false, error: 'no such provider (or it is switched off)' });
        return true;
      }
      d.json(res, 200, { ok: true, ...(await listModels(cfg)) });
      return true;
    }
    if (req.method !== 'PUT') {
      d.json(res, 405, { ok: false, error: 'PUT only' });
      return true;
    }
    // A provider switched off elsewhere would take the save and answer with
    // an empty ladder that the panel draws as "all Default, saved".
    if (d.registry.effective().retired.some((r) => r.id === id)) {
      d.json(res, 409, { ok: false, error: 'that provider is switched off -- switch it on before choosing its models' });
      return true;
    }
    if (!d.registry.effective().providers.some((p) => p.id === id)) {
      d.json(res, 404, { ok: false, error: 'no such provider' });
      return true;
    }
    const b = await d.body(req);
    const raw = b['tiers'];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      d.json(res, 400, { ok: false, error: 'tiers must be an object of rung -> model id' });
      return true;
    }
    const patch: Record<string, string> = {};
    for (const [rung, model] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof model !== 'string') {
        d.json(res, 400, { ok: false, error: `tiers.${rung} must be a string` });
        return true;
      }
      patch[rung] = model;
    }
    const problems = await d.registry.setTiers(id, patch);
    if (problems.length > 0) {
      d.json(res, 400, { ok: false, error: problems.map((p) => `${p.where}: ${p.why}`).join('; '), problems });
      return true;
    }
    const refreshError = await d.refreshQuietly();
    const now = d.registry.effective().providers.find((p) => p.id === id);
    d.json(res, 200, { ok: true, refreshError, tiers: now?.tiers ?? {}, runs: now === undefined ? {} : runsFor(now) });
    return true;
  }

  /**
   * The provider overlay: which workers exist, and what they point at.
   *
   * Key NAMES are edited here; key VALUES never are. That split is the whole
   * reason there are two files and two routes -- this one is ordinary
   * configuration, and mixing a secret into it would drag it behind the
   * encryption and out of view.
   */
  if (path === '/api/providers') {
    if (req.method === 'GET') {
      const status = d.providerStatus();
      d.json(res, 200, {
        // What the operator wrote, so the form can show exactly that.
        entries: d.registry.entries(),
        // What is actually in force after merging with the built-in defaults.
        effective: status.all,
        // Switched off, so absent from `effective`, but still drawn by the panel
        // so it can be switched back on. See RegistryResult.retired.
        retired: d.retiredForPanel(),
        problems: status.problems,
        wires: ['anthropic', 'openai-compat', 'gemini'],
      });
      return true;
    }

    if (req.method === 'PUT') {
      const b = await d.body(req);
      const entries = b['entries'];
      if (!Array.isArray(entries)) {
        d.json(res, 400, { ok: false, error: 'entries must be a list' });
        return true;
      }
      // Validation happens before the write, and a single bad entry refuses the
      // whole save: writing a file this daemon would reject on the next boot is
      // a silent failure wearing a success message.
      const problems = await d.registry.replace(entries);
      if (problems.length > 0) {
        // `error` beside `problems`: the panel's client throws on any non-2xx
        // with `body.error` as the message, so without it the owner read
        // "/api/providers -> 400" and never learned which field was wrong.
        const error = problems.map((p) => `${p.where}: ${p.why}`).join('; ');
        d.json(res, 400, { ok: false, error, problems });
        return true;
      }
      // Same reasoning as the key routes: `replace()` has already renamed the
      // file into place, so a failed rebuild is not a failed save.
      const refreshError = await d.refreshQuietly();
      d.json(res, 200, {
        ok: true,
        refreshError,
        effective: d.providerStatus().all,
        retired: d.retiredForPanel(),
      });
      return true;
    }

    d.json(res, 405, { ok: false, error: 'GET or PUT' });
    return true;
  }

  return false;
}
