/**
 * The client, shared by the browser and the editor panel.
 *
 * One file rather than two because every divergence between the two surfaces is
 * a bug that only shows up in one of them. The host supplies three things and
 * the rest is identical:
 *
 *   api(path, init)   how to reach the daemon
 *   blob(path)        the same, for bytes (pasted images) -- see showShot
 *   listen(id, cb)    how to follow its event stream
 *   openFile(path)    what a file link does -- absent in the browser
 *   settings          the settings module, INJECTED rather than imported
 *
 * That last one is not a style choice. The editor panel does not load this file
 * over the network -- the extension host fetches it, strips the `export`, and
 * inlines it into a webview whose origin is `vscode-webview://`, where a remote
 * ES import is refused outright. An `import` statement at the top of this file
 * would work in the browser and produce a blank panel in the editor, which is
 * the worst shape of bug: correct on the surface you tested.
 *
 * No framework: the whole thing is a few hundred lines of DOM, and a build step
 * would mean the editor panel could drift from the browser between builds.
 */

// A measured reach check takes precedence over discovery status.
function computerTone(entry) {
  if (entry?.enabled === false) return 'off';
  if (entry?.enabled !== true) return 'unknown';
  if (entry.reach?.ok === false) return 'bad';
  if (entry.reach?.ok === true) return 'ok';
  if (entry.online === false) return 'bad';
  if (entry.online === true) return 'ok';
  return 'unknown';
}

function computerAge(since) {
  const at = new Date(since).getTime();
  if (!since || !Number.isFinite(at)) return 'unknown';
  return `${Math.max(0, Math.floor((Date.now() - at) / 60000))} min ago`;
}

/**
 * Why a provider from the status list is not ready, short enough for a chip
 * or a picker option. A subscription CLI (no key names: Gemini's agy, codex)
 * has no key to be missing -- "no key" there hid the real answer ("not signed
 * in", "lists no Gemini model"), so its own `why` is shown. "no key" stays the
 * fallback for API-key providers and for an empty reason.
 */
function providerWhy(p, max = 80) {
  const why = typeof p.why === 'string' ? p.why.trim() : '';
  const cli = Array.isArray(p.keyNames) ? p.keyNames.length === 0 : p.check?.kind !== undefined && p.check.kind !== 'none';
  const text = p.state === 'cooling' || cli ? why || 'no key' : 'no key';
  const shown = /^HTTP 5\d\d$/i.test(text) ? 'service problem — try again' : text;
  return shown.length > max ? `${shown.slice(0, max - 1)}…` : shown;
}

/**
 * Where a subscription model's work runs and when that machine last REALLY
 * answered (the daemon's login-watch.ts). "ready" alone meant only "installed":
 * on 2026-11-25 it stayed green for 21 hours while the team server's Claude
 * sign-in was refused and this computer's own was fine. Null until the daemon
 * has a real answer or refusal -- the row then says what it always said.
 */
function providerLogin(p) {
  const facts = Array.isArray(p.logins) ? p.logins : [];
  if (facts.length === 0 || typeof p.recoveryPlace !== 'string') return null;
  const at = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const name = (place) => (place === 'local' ? 'this computer' : `the team server (${place})`);
  // Its work is meant for the team server, and this computer's own sign-in does it while that one waits.
  const fallback = p.runsOn === 'local' && p.recoveryPlace !== 'local';
  const runs = fallback ? 'local' : p.recoveryPlace;
  const here = facts.find((f) => f.place === runs);
  return {
    fallback,
    short: fallback ? 'this PC · server signed out' : here?.ok && here.answeredAt ? `${runs === 'local' ? 'this PC' : 'server'} · ${at(here.answeredAt)}` : null,
    full: [
      fallback ? `Runs on this computer for now: ${name(p.recoveryPlace)} waits for a new sign-in.` : `Runs on ${name(runs)}.`,
      ...facts.map((f) => `${name(f.place)}: ${f.ok ? `answered at ${at(f.answeredAt)}` : `sign-in refused since ${at(f.since)} — ${f.why || 'no reason given'}`}`),
      // Which kind of sign-in the team server holds: the long-lived one names its last day, an ordinary one can end without warning.
      ...(p.hubSignIn ? [`Team server sign-in: long-lived, ${p.hubSignIn.expiresAt ? `ends ${new Date(p.hubSignIn.expiresAt).toLocaleDateString()}` : 'its last day was not written down'}${p.hubSignIn.startProbe ? (p.hubSignIn.startProbe.ok ? '; it answered when the server started' : `; it FAILED when the server started: ${p.hubSignIn.startProbe.why || 'no reason given'}`) : ''}.`] : p.hubSignIn === null ? ['Team server sign-in: an ordinary login, which can end without warning.'] : []),
      ...(p.recoveryPlace !== 'local' && !fallback ? ['The sign-in on this computer is a separate one (Settings → Accounts); it takes over only if the team server loses its own.'] : []),
    ].join('\n'),
  };
}

/**
 * The words of the header's sign-in alert (renderLoginAlert): short for the
 * bar, long for its title. `tr(en, sr)` picks the panel's language.
 */
function loginAlertText(a, tr) {
  const hub = a.place !== 'local';
  const since = new Date(a.since).toLocaleString([], { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  // Not an outage: the long-lived sign-in still works, and its end is known ahead.
  if (typeof a.expiresInDays === 'number') {
    const n = Math.max(0, a.expiresInDays);
    return {
      short: tr(`${a.label}: server sign-in ends in ${n} day(s) — renew`, `${a.label}: prijava na serveru ističe za ${n} dana — obnovi`),
      long: tr(`The team server's long-lived ${a.label} sign-in ends in ${n} day(s). Click to renew it now; until it is renewed this notice stays.`, `Dugotrajna prijava za ${a.label} na timskom serveru ističe za ${n} dana. Klikni da je obnoviš sada; ostaje dok se ne obnovi.`),
    };
  }
  // Its work goes on from this computer: said as what it is, not as "down".
  if (a.fallback) {
    return {
      short: tr(`${a.label}: server sign-in expired — running on this PC`, `${a.label}: istekla prijava na serveru — radi sa ovog računara`),
      long: tr(`The team server's ${a.label} sign-in has been refused since ${since}. ${a.label} answers from this computer meanwhile. Click to sign in again on the server; this stays until the server really answers.`, `Prijava za ${a.label} na timskom serveru je odbijena od ${since}. ${a.label} za to vreme odgovara sa ovog računara. Klikni da se ponovo prijaviš na serveru; ostaje dok server stvarno ne odgovori.`),
    };
  }
  return {
    short: tr(`${a.label} is down — sign-in expired ${hub ? 'on the server' : 'on this PC'}`, `${a.label} ne radi — istekla prijava ${hub ? 'na serveru' : 'na računaru'}`),
    // One line: a Serbian literal sits on the line of its tr( (team-ui.test.ts).
    long: tr(`${a.label} has not answered since ${since}: ${a.why || 'sign-in refused'}. Click to sign in again. This stays until ${a.label} really answers.`, `${a.label} ne odgovara od ${since}: ${a.why || 'prijava je odbijena'}. Klikni da se prijaviš ponovo. Ostaje dok ${a.label} stvarno ne odgovori.`),
  };
}

/**
 * Match the refused account before offering its recovery action.
 */
function providerRecovery(p) {
  const why = typeof p.why === 'string' ? p.why : '';
  // Ready because this computer does its work -- the team server's sign-in still has to be restored.
  if (p.state === 'ready' && p.runsOn === 'local' && typeof p.recoveryPlace === 'string' && p.recoveryPlace !== 'local') return { account: 'hub', label: 'Team server account' };
  if (p.state === 'ready') return null;
  if (/Senka Cloud sign.in.*(?:expired|refused|invalid)|refused your Senka Cloud sign.in|sign in to Senka Cloud again/i.test(why))
    return { account: 'cloud', label: 'Sign in to Cloud' };
  if (/^HTTP 5\d\d$/i.test(why)) return { account: 'retry', label: 'Try again' };
  const billing = /^(payment required|subscription expired)$/i.test(why);
  const auth = /^(auth failed|no key: save one in Settings)|not (?:logged|signed) in|please sign in|not authenticated|invalid (?:api )?key|login expired/i.test(why);
  if (!billing && !auth) return null;
  // The refusal names its own machine when it can: this computer's Claude, doing the team server's work, is recovered here.
  if (!/on this computer/i.test(why) && (/login expired.*on the hub|on the hub again/i.test(why) || (p.recoveryPlace && p.recoveryPlace !== 'local'))) return { account: 'hub', label: 'Team server account' };
  if (billing) {
    const url = {
      claude: 'https://claude.ai/settings/billing',
      gpt: 'https://chatgpt.com/#settings/Account',
      gemini: 'https://one.google.com/plans',
      kimi: 'https://www.kimi.ai/code/console',
      deepseek: 'https://platform.deepseek.com/top_up',
    }[p.id];
    return url ? { account: 'billing', url, label: p.id === 'deepseek' ? 'Add funds' : 'Renew subscription' } : null;
  }
  if (p.id === 'kimi' || p.id === 'deepseek') return { account: 'key', label: 'Update API key' };
  const account = { claude: 'claude-code', gpt: 'codex', gemini: 'gemini' }[p.id];
  return account ? { account, label: 'Sign in again' } : null;
}

/**
 * What the branch bar's three steps can do right now, and the one next step.
 *
 * ONE decision, read by both the pills and the compass's NEXT row. Measured
 * 2026-09-25: the compass under a turn said "merge it when you are ready" while
 * the merge pill below it was grey -- the branch had been merged by another
 * session in between. The text was decided once, from what the turn measured
 * when it ended; the pill was decided live. Two decisions about one fact will
 * disagree the moment the fact moves, so there is now one.
 *
 * `info` is the daemon's /api/session/:id/branch answer, or null when there is
 * none yet: the steps stay pressable (dimming on a guess would hide a control
 * that works) and NEXT says nothing, because nothing was measured.
 *
 * Pure -- no DOM -- so the test runs it against real payload shapes. Reached
 * there as `mount.branchVerdict`, not as a second export: the editor panel
 * inlines this file by stripping exactly one (client.test.ts).
 */
/**
 * An English count: 1 file, 2 files.
 *
 * The UI chrome is English for everyone (colleagues are not Serbian); the
 * per-person reply language only steers what the model writes.
 */
function enCount(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function fanoutTraceText(event, tr) {
  const names = event.providers.join(', ');
  if (event.round === 'challenge') {
    return tr(`consensus · round 2: ${names} challenge each other's answers`, `Consensus · runda 2: ${names} osporavaju odgovore jedni drugima`);
  }
  if (event.round === 'break') {
    return tr(`consensus · round 3: nobody disputes the conclusion, so ${names} tries to break it`, `Consensus · runda 3: niko ne osporava zaključak, pa ${names} pokušava da ga obori`);
  }
  if (event.mode !== 'consensus') {
    return `${event.mode === 'scatter' ? 'scattering to' : event.mode === 'fanout' ? 'same task to' : 'asking'} ${event.providers.length} model${event.providers.length === 1 ? '' : 's'}: ${names}`;
  }
  const count = event.providers.length;
  const start = tr(`asking ${count} model${count === 1 ? '' : 's'}: ${names}`, `Pitam ${count} modela: ${names}`);
  return start + (event.judge
    ? tr(` · kept back to judge: ${event.judge}`, ` · sudija: ${event.judge}`)
    : tr(' · no judge (a model never judges its own answer)', ' · bez sudije (model ne sudi o svom odgovoru)'));
}

/**
 * The compass's row names and their marks.
 *
 * `say()` keeps the English key as the row's identity -- tests and the live
 * NEXT slot find rows by it -- and the face is the displayed word. The marks are
 * line icons drawn in `currentColor`, and the colour is the row's own, set in
 * app.css by its key (.fo-compass-row[data-key]): the owner asked for them in
 * colour, each its own, so a row is found at a glance (2026-10-08).
 */
/**
 * Session templates (owner, 2026-12-05). Older answers fold to their header
 * when a new question starts -- Senka's choice, asked to decide; false keeps
 * every answer open as before.
 */
const FOLD_OLDER_TURNS = true;

/**
 * The state chip in an answer's header, as [tone, English, Serbian]: what the
 * old label said in small print ("· proven", "· NOT verified", "· 2 plan
 * steps open"), said as a word. Pure, so a test can walk it.
 */
function outcomeChip(e, asked) {
  const open = Array.isArray(e?.openSteps) ? e.openSteps.length : 0;
  // A live outcome carries {kind}; a stored record the bare word.
  const proof = e?.proof?.kind ?? e?.proof;
  // Escaped: the Serbian half goes through tr() at the caller (team-ui.test.ts language guard).
  if (asked || e?.pending) return ['warn', 'Waiting for you', '\u010Ceka tebe'];
  if (e?.status === 'done') {
    if (e?.proposal) return ['warn', 'Review', 'Pregledaj'];
    if (open > 0) return ['warn', `${open} open`, `${open} otvoreno`];
    if (proof === 'pass') return ['ok', 'Done · proven', 'Gotovo · dokazano'];
    if (proof === 'unavailable') return ['warn', 'Not verified', 'Nije provereno'];
    if (proof === 'checking') return ['warn', 'Checking', 'Provera te\u010De'];
    if (proof === 'unverified') return ['warn', 'Not confirmed', 'Nije potvr\u0111eno'];
    return ['ok', 'Done', 'Gotovo'];
  }
  if (['accepted', 'merge-landed'].includes(e?.status)) return ['ok', 'Done', 'Gotovo'];
  if (['failed', 'interrupted', 'all_unavailable', 'no_eligible_worker', 'merge-failed', 'production-unconfirmed', 'rejected'].includes(e?.status)) {
    return ['bad', 'Failed', 'Nije uspelo'];
  }
  return ['warn', 'Stopped', 'Stalo'];
}

/**
 * The route strip's stops, from branchVerdict's `path` ({at, warn} or null):
 * reached stops are done, the last reached is now, uncommitted work waits on
 * the branch. Null (not measured) paints nothing rather than guess.
 */
function paintFlowPath(list, p) {
  const stops = [...list.children];
  for (const [i, li] of stops.entries()) {
    li.dataset['s'] = p === null ? '' : i < p.at ? 'done' : i === p.at ? 'now' : i === 0 && p.warn ? 'wait' : '';
  }
}

const COMPASS_ROWS = {
  WHERE: ['WHERE', '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>'],
  TURN: ['THIS TURN', '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'],
  FILES: ['FILES', '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'],
  OPEN: ['OPEN', '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>'],
  NEXT: ['NEXT', '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>'],
  STOPPED: ['OUTCOME', '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>'],
  WHO: ['WORKED', '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'],
  TOKENS: ['SPENT', '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>'],
  COST: ['COST', '<circle cx="12" cy="12" r="9"/><path d="M14.5 9.5A2.5 2.5 0 0 0 12 8c-1.4 0-2.5.8-2.5 2s1.1 1.6 2.5 2 2.5.8 2.5 2-1.1 2-2.5 2a2.5 2.5 0 0 1-2.5-1.5M12 6v2M12 16v2"/>'],
};

/**
 * A row's words. An array is a main line and a quieter second line under it --
 * WHERE says the place on the first and the state of the work on the second.
 */
function fillCompassValue(v, text) {
  const [main, sub] = Array.isArray(text) ? text : [text, null];
  v.replaceChildren(main);
  if (typeof sub === 'string' && sub !== '') {
    const s = document.createElement('span');
    s.className = 'fo-compass-sub';
    s.textContent = sub;
    v.append(s);
  }
}

/**
 * Turn endings that get the "Popravi ga" button (fixActions). `rejected` is not
 * here: it has its own three ways on (rejectedActions), and a fourth button
 * beside them would be a second answer to the same question.
 */
const FIXABLE = new Set(['failed', 'exhausted', 'interrupted', 'all_unavailable']);
/** How every fix brief begins (src/fix-it.ts FIX_MARK). */
const FIX_MARK_TEXT = '[popravi ga';

/**
 * One compass row: the key with its mark, then the words.
 *
 * The marks are 16px (owner, 2026-10-02: the 12px dim ones were too small to
 * read), each in its row's own colour (app.css, by data-key; 2026-10-08).
 */
function compassRow(box, key, text, cls) {
  const row = document.createElement('div');
  row.className = `fo-compass-row ${cls ?? ''}`.trim();
  row.dataset['key'] = key;
  const [face, icon] = COMPASS_ROWS[key] ?? [key, null];
  const k = document.createElement('span');
  k.className = 'fo-compass-key';
  if (icon !== null) {
    // A constant from the table above, never data: innerHTML is safe here.
    const mark = document.createElement('span');
    mark.className = 'fo-compass-icon';
    mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>`;
    k.append(mark);
  }
  const f = document.createElement('span');
  f.className = 'fo-compass-face';
  f.textContent = face;
  k.append(f);
  const v = document.createElement('span');
  v.className = 'fo-compass-val';
  fillCompassValue(v, text);
  row.append(k, v);
  box.append(row);
  return row;
}

/**
 * The folder the work is in, as the owner knows it: a worktree by its last two
 * path parts, the main checkout as "glavni folder". Which one it is comes from
 * the daemon's `worktree` flag, measured from git -- never from the folder's
 * name (an EnterWorktree folder lives under .claude/worktrees). Unknown: just
 * "folder". Null when the daemon sent no folder (an older daemon).
 */
function workFolder(dir, worktree) {
  if (typeof dir !== 'string' || dir === '') return null;
  const parts = dir.split(/[\\/]+/).filter((p) => p !== '');
  const name = parts.at(-1) ?? '';
  const parent = parts.at(-2) ?? '';
  if (name === '') return null;
  if (worktree === true) return `worktree ${parent === '' ? name : `${parent}/${name}`}`;
  if (worktree === false) return `main folder ${name}`;
  return `folder ${name}`;
}

/** A branch name as the narrow rail shows it: "development" is "dev"; others as they are. */
function shortBranch(name) {
  return name === 'development' ? 'dev' : String(name ?? '');
}

function branchVerdict(info, ctx) {
  const has = ctx?.has === true;
  const busy = ctx?.busy === true;
  // This session's last merge job, from the session list. A merge that FAILED
  // or stopped for the owner must be what NEXT says: measured 2026-10-01, the
  // rail read "merge failed" while the compass beside it said "merge into
  // main", as if nothing had been tried.
  const lastMerge = ctx?.lastMerge ?? null;
  const b = info ?? null;
  const target = b?.target ?? null;
  const dirty = typeof b?.dirty === 'number' ? b.dirty : null;
  const before = typeof b?.dirtyBefore === 'number' ? b.dirtyBefore : null;
  // A count that was never split -- `dirtyBefore` null, or absent from an older
  // daemon -- is the whole folder, and is called exactly that. Absent must not
  // read as "all of it is this session's": that was the "commit 19" defect.
  const unowned = dirty !== null && dirty > 0 && before === null;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const leftovers = before !== null && before > 0
    ? `${plural(before, 'file')} in this folder ${before === 1 ? 'was' : 'were'} already uncommitted before this session began and ${before === 1 ? 'is' : 'are'} not counted`
    : null;

  let commit;
  if (!has) commit = { enabled: false, reason: 'Commit works on a session; send a message first' };
  else if (busy) commit = { enabled: false, reason: 'Wait for the current turn to finish' };
  else if (b !== null && b.branch === null) commit = { enabled: false, reason: 'This folder is not a git repository' };
  else if (dirty === 0) commit = { enabled: false, reason: leftovers === null ? 'Nothing uncommitted in this folder' : `Nothing this session wrote is uncommitted; ${leftovers}` };
  else if (dirty === null) commit = { enabled: true, reason: "Ask the worker to commit this session's work" };
  else if (unowned) commit = { enabled: true, reason: `${plural(dirty, 'file')} uncommitted in this folder, not necessarily this session's; the worker commits only what belongs to the task` };
  else commit = { enabled: true, reason: `Ask the worker to commit the ${plural(dirty, 'file')} changed since this session began${leftovers === null ? '' : ` (${leftovers})`}` };

  let merge;
  if (!has) merge = { enabled: false, reason: 'Merge works on a session; send a message first' };
  else if (b === null) merge = { enabled: true, reason: "Merge this session's branch into the integration branch" };
  else if (b.branch === null || b.branch === 'detached') merge = { enabled: false, reason: 'This folder is not on a git branch' };
  // `why` is the same reason in the compass's language; `reason` stays the
  // pill's tooltip.
  else if (b.merged) merge = { enabled: false, merged: b.merged, reason: `${b.merged.branch} is already in ${b.merged.into}`, why: `${b.merged.branch} is already in ${b.merged.into}` };
  else if (typeof b.ahead === 'number' && b.ahead > 0) merge = { enabled: true, ready: true, reason: `Queue a merge of ${b.branch} (${plural(b.ahead, 'commit')}) into ${target}` };
  else if (b.ahead === 0 && b.inProduction === true && b.production) merge = { enabled: false, reason: `${b.branch} is already in ${b.production}`, why: `${b.branch} is already in ${b.production}` };
  else if (b.ahead === 0) merge = { enabled: false, reason: `${b.branch} has nothing ${target} does not already have`, why: `${b.branch} has nothing ${target} does not already have` };
  else merge = { enabled: true, reason: `Merge ${b.branch} into ${target}` };

  let ship;
  if (!has) ship = { enabled: false, reason: 'Ship it works on a session; send a message first' };
  else if (b !== null && b.canShip === false) ship = { enabled: false, reason: String(b.shipReason ?? 'ship it is not available here') };
  else ship = { enabled: true, reason: 'Choose which branches to publish to production' };

  // NEXT names a step only when its pill is pressable AND the fact behind it
  // was measured; otherwise it repeats the grey pill's own reason. The two
  // cannot say different things. It never proposes ship it: that is the
  // owner's word alone, and "a queue exists" is not "something is waiting".
  let next = null;
  if (has && b !== null && !busy && b.branch !== null && b.branch !== 'detached') {
    const onTarget = b.branch === target;
    const stuck = lastMerge !== null && (lastMerge.state === 'failed' || lastMerge.state === 'needs-owner');
    if (commit.enabled && dirty !== null && dirty > 0) {
      next = {
        step: 'commit',
        text: unowned
          ? `commit — ${enCount(dirty, 'uncommitted file', 'uncommitted files')} in this folder`
          : `commit the changes since the session began (${enCount(dirty, 'file', 'files')})`,
      };
    } else if (onTarget) {
      // `merged` here is the last merge into this branch by anyone, so it is
      // named as that, not as this session's work.
      const last = b.merged ? ` (last merge: ${b.merged.branch})` : '';
      next = { step: 'none', text: `nothing to merge — this is ${target}, the integration branch${last}` };
    } else if (stuck && merge.enabled) {
      // Before "merge it": it WAS tried, and the queue says how it ended.
      next = {
        step: 'merge',
        warn: true,
        text: lastMerge.state === 'failed'
          ? `merge into ${target} failed — see the reason in the merge queue, then try again`
          : `merge into ${target} is waiting for you — see the merge queue`,
      };
    } else if (merge.enabled && merge.ready) {
      next = { step: 'merge', text: `merge ${b.branch} into ${target}` };
    } else if (!merge.enabled) {
      next = { step: 'none', text: `nothing — ${merge.why ?? merge.reason}` };
    }
    // Merge pressable but `ahead` unmeasured: the pill stays usable, and NEXT
    // claims nothing it did not measure.
  }

  // WHERE and OPEN, about the BRANCH, from the same facts as the pills.
  //
  // Owner, 2026-10-02: "ništa nije upisano" and "otvoreno: ništa — ovaj potez
  // nije menjao fajlove" described one turn, so a branch holding unmerged
  // commits read as if everything were closed. These two rows say where the
  // work lives (branch, worktree) and whether it is committed and merged; what
  // the turn itself did is the turn's own row.
  let state = null;
  if (has && b !== null) {
    if (b.branch === null) {
      state = { where: ['not a git repository', null], open: { text: 'not measured — this is not a git repository', warn: false } };
    } else {
      const onTarget = b.branch === target;
      const stuck = lastMerge !== null && (lastMerge.state === 'failed' || lastMerge.state === 'needs-owner');
      const folder = workFolder(b.dir, b.worktree);
      const head = b.branch === 'detached' ? 'not on a branch (detached HEAD)' : `branch ${b.branch}`;
      const ahead = typeof b.ahead === 'number' ? b.ahead : null;
      // Shipped, measured by the daemon (branchFacts): the branch's commits are
      // also in the production branch. Owner, 2026-10-12: "piše merged into
      // development, ali to je laž -- prebačeno je na main".
      const prodName = typeof b.production === 'string' && b.production !== '' ? b.production : null;
      const shipped = prodName !== null && b.inProduction === true;
      const notShipped = prodName !== null && b.inProduction === false;

      const saved = dirty === null
        ? 'whether it is committed — not measured'
        : dirty === 0
          ? 'everything is committed'
          : unowned
            ? `${enCount(dirty, 'uncommitted file', 'uncommitted files')} in the folder`
            : `NOT committed: ${enCount(dirty, 'file', 'files')}`;
      const landed = target === null
        ? 'integration branch unknown'
        : onTarget
          ? `this is the integration branch ${target} itself`
          : ahead === null
            ? `whether it is merged into ${target} — not measured`
            : ahead > 0
              ? `NOT merged into ${target} (${enCount(ahead, 'commit', 'commits')})`
              // No commits ahead says nothing about files never committed.
              // Owner, 2026-10-10: "NIJE komitovano: 4 fajla, sve je već u
              // development" -- none of the four was in development.
              : dirty === null
                ? `commits are in ${target}, uncommitted not measured`
                : dirty > 0
                  ? `uncommitted work is NOT in ${target}`
                  : shipped
                    ? `everything is already in ${prodName}`
                    : notShipped
                      ? `everything is already in ${target}, not yet in ${prodName}`
                      : `everything is already in ${target}`;

      const open = [];
      if (dirty !== null && dirty > 0) {
        open.push(unowned
          ? `${enCount(dirty, 'uncommitted file', 'uncommitted files')} in the folder (not necessarily this session's)`
          : `${enCount(dirty, 'file', 'files')} not committed`);
      }
      if (!onTarget && target !== null && ahead !== null && ahead > 0) {
        open.push(`${enCount(ahead, 'commit', 'commits')} not merged into ${target}`);
      }
      if (stuck && !onTarget) open.push(lastMerge.state === 'failed' ? `merge into ${target} failed` : `merge into ${target} is waiting for you`);
      const measured = dirty !== null && (onTarget || ahead !== null);
      state = {
        // The route strip under the answer (owner, 2026-12-05): the last stop
        // reached on branch -> development -> main -> live, -1 when nothing is
        // committed yet. Live is never claimed: git sees the branch, not the site.
        path: !measured ? null
          : dirty > 0 ? { at: -1, warn: true }
            : onTarget ? { at: 1, warn: false }
              : ahead > 0 ? { at: 0, warn: false }
                : { at: shipped ? 2 : 1, warn: false },
        where: [folder === null ? head : `${head} · ${folder}`, `${saved}, ${landed}`],
        open: open.length > 0
          ? { text: open.join(' · '), warn: true }
          : measured
            ? {
              text: onTarget
                ? `nothing — no uncommitted files on ${target}`
                : shipped
                  // Not bare "nothing": git sees the production BRANCH, not
                  // whether it was deployed.
                  ? `nothing to merge — already in ${prodName}`
                  : notShipped
                    ? `nothing to merge — in ${target}, not yet in ${prodName} (waits for ship it)`
                    : `nothing — everything is committed and merged into ${target}`,
              warn: false,
            }
            : { text: 'not fully measured — see the WHERE row', warn: false },
      };
    }
  }

  // The daemon's single measured line wins wherever it exists. Older daemons
  // keep the derived fallback above; two live verdicts must never disagree.
  if (has && b !== null && typeof b.line?.text === 'string' && b.line.text !== '') {
    state = {
      ...(state ?? { where: [b.branch ?? 'branch', ''] }),
      ...(b.state === 'no-work' ? { path: null, where: [state?.where[0] ?? b.branch, ''] } : {}),
      open: { text: b.line.text, warn: b.line.warn === true },
    };
  }

  return { commit, merge, ship, next, state };
}

/**
 * A "done" that ended with plan steps still open, said on the outcome itself.
 *
 * Measured 2026-09-26: a GPT run changed 0 files, left 4 plan steps open, and
 * the panel showed a green "gpt · done" -- the open steps lived only in an
 * error line above it. Absent (an older record) and empty both say nothing.
 */
function openStepsLabel(steps) {
  const n = Array.isArray(steps) ? steps.length : 0;
  return n === 0 ? '' : ` · ${n} plan step${n === 1 ? '' : 's'} open`;
}

/**
 * The code check's word under an answer, as [state, English, Serbian]: still running, or one
 * of three ends. Null when no check ran. Pure, so a test can walk it.
 */
function checkWords(e) {
  const kind = e?.proof?.kind ?? e?.proof;
  const why = e?.proof?.why ?? e?.proofWhy;
  const step = e?.proof?.step ?? e?.proofStep;
  if (kind === 'checking') return ['run', 'Code check still running…', 'Provera koda jo\u0161 te\u010De…'];
  if (kind === 'pass') return ['ok', 'Code check: confirmed', 'Provera koda: potvr\u0111eno'];
  if (kind === 'fail') return ['bad', `Code check: failed${step ? ` (${step})` : ''} — fixing it`, `Provera koda: palo${step ? ` (${step})` : ''} — popravka ide dalje`];
  if (kind !== 'unverified') return null;
  const at = step ? ` (${step})` : '';
  const [en, sr] = {
    busy: ['the computer is busy, the check did not start', 'ra\u010Dunar je zauzet, provera nije krenula'],
    timeout: [`the computer is busy, the check did not finish in time${at}`, `ra\u010Dunar je zauzet, provera nije stigla do kraja${at}`],
    stopped: ['you stopped it', 'prekinuta je na tvoj zahtev'],
    message: ['your message cut it', 'prekinula ju je tvoja poruka'],
    restart: ['Senka restarted while it ran', 'Senka se ugasila dok je trajala'],
  }[why] ?? ['it gave no verdict', 'nije dala ishod'];
  return ['warn', `Code check: not confirmed \u2014 ${en}`, `Provera koda: nije potvr\u0111eno \u2014 ${sr}`];
}

function appendOpenSteps(box, steps) {
  if (!Array.isArray(steps) || steps.length === 0) return;
  const why = document.createElement('div');
  why.className = 'fo-hint fo-err';
  why.textContent = `not finished — still open: ${steps.join('; ')}`;
  box.append(why);
}

/**
 * Which of the reader's own messages the pinned copy stands for, from where
 * they are painted -- the whole rule, here so a test can walk it through a
 * scroll (pinned-user-message.test.ts).
 *
 * `bottoms` are the messages' bottom edges in document order and `top` the
 * log's top edge, in the same coordinates (getBoundingClientRect). The answer
 * is the index of the LAST message completely above that edge, or -1 when
 * none is: at the top of the conversation nothing is pinned, a message still
 * on screen by even a sliver is never the pinned one, and scrolling back up
 * to a message hands the place to the one before it. Nothing about the
 * direction of the scroll is remembered -- the same positions give the same
 * answer either way. Half a pixel of slack for fractional layout.
 */
function pickPinnedUser(bottoms, top) {
  let pick = -1;
  for (let i = 0; i < bottoms.length; i++) if (bottoms[i] <= top + 0.5) pick = i;
  return pick;
}

/**
 * Whether one of your messages is longer than the six lines it folds to
 * (data-long; .fo-user-text in app.css), from the height of its laid-out
 * words and their line height. Exactly six has nothing to open, and a
 * message of pictures alone has no words, so it is never long.
 */
function userMessageLong(scrollHeight, lineHeight) {
  return scrollHeight > lineHeight * 6 + 2;
}

/**
 * Whether one of your messages shows whole right now. The reader's own click
 * (data-open) wins; before one, the latest message is open -- the question the
 * work is about (owner, 2026-10-05) -- and older ones are folded. The CSS
 * folds exactly the states this calls closed (.fo-user-text in app.css).
 */
function userMessageOpen(data) {
  return data.open === undefined ? data.latest === 'yes' : data.open === 'yes';
}

/**
 * One live preview, painted in either Senka or a separate browser window.
 *
 * The URL and viewing preferences live in one same-origin store. Detaching
 * changes only the host that owns the iframe; it never starts or stops the
 * preview server. A BroadcastChannel keeps both windows in step, while the
 * storage event is the fallback for browsers without it.
 */
function livePreview(root, host) {
  const detachedRoute = (() => {
    try { return new URL(location.href).searchParams.get('preview') === 'detached'; } catch { return false; }
  })();
  const storageKey = `fo:${typeof location === 'undefined' ? 'unknown' : location.origin}:live-preview`;
  const defaults = { open: false, mode: 'docked', url: '', label: 'Preview', source: 'page', zoom: 100, device: 'responsive', history: [], index: -1 };
  const normal = (value) => {
    if (typeof value !== 'object' || value === null) return { ...defaults };
    const v = value;
    const url = typeof v.url === 'string' ? v.url : '';
    const history = Array.isArray(v.history) ? v.history.filter((x) => typeof x === 'string' && x !== '').slice(-50) : (url === '' ? [] : [url]);
    const index = Number.isInteger(v.index) && v.index >= 0 && v.index < history.length ? v.index : history.length - 1;
    return {
      open: v.open === true,
      mode: v.mode === 'detached' ? 'detached' : 'docked',
      url: history[index] ?? url,
      label: typeof v.label === 'string' && v.label !== '' ? v.label : 'Preview',
      source: v.source === 'server' ? 'server' : 'page',
      zoom: [75, 90, 100, 125].includes(Number(v.zoom)) ? Number(v.zoom) : 100,
      device: ['responsive', 'phone', 'tablet'].includes(v.device) ? v.device : 'responsive',
      history, index,
    };
  };
  const read = () => {
    try { return normal(JSON.parse(localStorage.getItem(storageKey) ?? 'null')); } catch { return { ...defaults }; }
  };
  let state = read();
  let bookmarks = [];
  let surface = null;
  const loadBookmarks = async () => {
    try {
      const r = await host.api('/api/me/personal');
      bookmarks = Array.isArray(r.bookmarks) ? r.bookmarks : [];
      paint();
    } catch {}
  };
  let detachedWindow = null;
  let closedPoll = 0;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(`${storageKey}:sync`) : null;

  const write = (patch) => {
    state = normal({ ...state, ...patch });
    // Either one reaching the other window is enough; both failing means the
    // other window will not follow, which is said in the console, not hidden.
    try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch (e) { console.warn('live preview: state not stored', e); }
    try { channel?.postMessage(state); } catch (e) { console.warn('live preview: state not broadcast', e); }
    paint();
  };

  /** A typed address is either an http(s) page or a path on this Senka. */
  const address = (raw) => {
    const text = String(raw ?? '').trim();
    if (text === '') return null;
    const candidate = text.startsWith('/') ? new URL(text, location.origin).toString() : (/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
    try {
      const parsed = new URL(candidate, location.href);
      return /^https?:$/.test(parsed.protocol) ? parsed.toString() : null;
    } catch { return null; }
  };
  const navigate = (url, label, source) => {
    const next = address(url);
    if (next === null) return false;
    const before = state.history.slice(0, state.index + 1);
    if (before.at(-1) !== next) before.push(next);
    const history = before.slice(-50);
    write({ open: true, url: next, label: label || 'Preview', source: source || 'page', history, index: history.length - 1 });
    return true;
  };
  const frameUrl = (url) => {
    try { return new URL(url, location.href).toString(); } catch { return url; }
  };
  /** Only a page served over http(s) can frame a page or open itself as a second window; the editor panel cannot. */
  const framable = () => typeof location !== 'undefined' && /^https?:$/.test(location.protocol);
  /**
   * Show `url` in a NEW frame, never by re-pointing the old one. Measured
   * 2026-10-29 in the desktop app: after the Stvorio preview, Open report set
   * the frame to the report but the frame kept showing Stvorio -- the page in
   * it may refuse to be left (beforeunload), and Electron honours that without
   * a word. A removed frame is gone whatever its page wants.
   */
  const swapFrame = (old, url) => {
    const frame = old.cloneNode(false);
    frame.dataset['url'] = url;
    frame.src = url === '' ? 'about:blank' : url;
    old.replaceWith(frame);
  };

  function paint() {
    if (surface === null) return;
    const active = state.open && state.url !== '' && (detachedRoute ? state.mode === 'detached' : state.mode === 'docked');
    surface.hidden = !active;
    const empty = detachedRoute ? root.querySelector('[data-live-preview-empty]') : null;
    if (empty !== null) empty.hidden = active;
    const frame0 = surface.querySelector('[data-live-preview-frame]');
    if (!active) {
      // One live frame at a time: the host that does not show the preview
      // drops its page, so two windows never run the same app side by side.
      if (frame0 !== null && frame0.dataset['url'] !== '') swapFrame(frame0, '');
      return;
    }
    const title = surface.querySelector('[data-live-preview-title]');
    const url = surface.querySelector('[data-live-preview-url]');
    const stage = surface.querySelector('[data-live-preview-stage]');
    const frame = surface.querySelector('[data-live-preview-frame]');
    const zoom = surface.querySelector('[data-live-preview-zoom]');
    const device = surface.querySelector('[data-live-preview-device]');
    const detach = surface.querySelector('[data-act="live-preview-detach"]');
    const dock = surface.querySelector('[data-act="live-preview-dock"]');
    title.textContent = state.label;
    url.value = state.url;
    url.title = state.url;
    const bookmark = bookmarks.find((b) => b.url === state.url);
    const bookmarkButton = surface.querySelector('[data-act="live-preview-bookmark"]');
    bookmarkButton.innerHTML = bookmark ? '&#9733;' : '&#9734;';
    bookmarkButton.title = bookmark ? 'Remove this bookmark' : 'Add bookmark';
    bookmarkButton.setAttribute('aria-label', bookmarkButton.title);
    const bookmarkList = surface.querySelector('[data-live-preview-bookmarks]');
    bookmarkList.replaceChildren(new Option('Bookmarks', ''), ...bookmarks.map((b) => new Option(b.label || b.url, b.url)));
    bookmarkList.value = '';
    surface.querySelector('[data-act="live-preview-back"]').disabled = state.index <= 0;
    surface.querySelector('[data-act="live-preview-forward"]').disabled = state.index < 0 || state.index >= state.history.length - 1;
    zoom.value = String(state.zoom);
    device.value = state.device;
    stage.dataset['device'] = state.device;
    stage.style.setProperty('--fo-preview-scale', String(state.zoom / 100));
    const wanted = frameUrl(state.url);
    surface.querySelector('[data-live-preview-tab]').href = wanted;
    if (frame.dataset['url'] !== wanted) swapFrame(frame, wanted);
    detach.hidden = detachedRoute;
    dock.hidden = !detachedRoute;
  }

  function mount(surfaceNode) {
    surface = surfaceNode;
    surface.innerHTML = `
      <div class="fo-live-preview-bar">
        <button type="button" class="fo-icon" data-act="live-preview-back" title="Back" aria-label="Back">&#8592;</button>
        <button type="button" class="fo-icon" data-act="live-preview-forward" title="Forward" aria-label="Forward">&#8594;</button>
        <button type="button" class="fo-icon" data-act="live-preview-reload" title="Reload preview" aria-label="Reload preview">&#8635;</button>
        <input class="fo-live-preview-url" data-live-preview-url type="url" spellcheck="false" aria-label="Page address" />
        <button type="button" class="fo-icon" data-act="live-preview-bookmark" title="Add bookmark" aria-label="Add bookmark">&#9734;</button>
        <select data-live-preview-bookmarks aria-label="Your bookmarks"><option value="">Bookmarks</option></select>
        <strong data-live-preview-title>Preview</strong>
        <select data-live-preview-device aria-label="Preview width">
          <option value="responsive">Responsive</option>
          <option value="phone">Phone</option>
          <option value="tablet">Tablet</option>
        </select>
        <select data-live-preview-zoom aria-label="Preview zoom">
          <option value="75">75%</option><option value="90">90%</option>
          <option value="100">100%</option><option value="125">125%</option>
        </select>
        <a class="fo-icon fo-live-preview-tab" data-live-preview-tab target="_blank" rel="noopener" title="Open in a browser tab (a page that refuses to be framed shows here)" aria-label="Open in a browser tab">&#8599;</a>
        <button type="button" class="fo-btn" data-act="live-preview-detach" title="Open the preview in its own Senka window" aria-label="Detach the preview into its own window">Detach</button>
        <button type="button" class="fo-btn" data-act="live-preview-dock" title="Put the preview back into the main Senka window" hidden>Dock</button>
        <button type="button" class="fo-icon" data-act="live-preview-fullscreen" title="Fullscreen" aria-label="Fullscreen">&#9974;</button>
        <button type="button" class="fo-icon" data-act="live-preview-close" title="Close preview" aria-label="Close preview">&#10005;</button>
      </div>
      <div class="fo-live-preview-stage" data-live-preview-stage>
        <div class="fo-live-preview-device"><iframe data-live-preview-frame title="Live preview"></iframe></div>
      </div>`;
    surface.querySelector('[data-live-preview-device]').onchange = (e) => write({ device: e.target.value });
    surface.querySelector('[data-live-preview-zoom]').onchange = (e) => write({ zoom: Number(e.target.value) });
    surface.querySelector('[data-act="live-preview-reload"]').onclick = () => {
      const frame = surface.querySelector('[data-live-preview-frame]');
      swapFrame(frame, frameUrl(state.url));
    };
    surface.querySelector('[data-act="live-preview-back"]').onclick = () => {
      if (state.index > 0) write({ url: state.history[state.index - 1], index: state.index - 1 });
    };
    surface.querySelector('[data-act="live-preview-forward"]').onclick = () => {
      if (state.index < state.history.length - 1) write({ url: state.history[state.index + 1], index: state.index + 1 });
    };
    const addressBox = surface.querySelector('[data-live-preview-url]');
    addressBox.onkeydown = (e) => {
      if (e.key === 'Escape') { addressBox.value = state.url; addressBox.blur(); }
      if (e.key === 'Enter') {
        if (!navigate(addressBox.value, addressBox.value, 'page')) addressBox.value = state.url;
        addressBox.blur();
      }
    };
    surface.querySelector('[data-live-preview-bookmarks]').onchange = (e) => {
      if (e.target.value !== '') navigate(e.target.value, e.target.selectedOptions[0]?.textContent || 'Bookmark', 'page');
    };
    surface.querySelector('[data-act="live-preview-bookmark"]').onclick = async () => {
      const found = bookmarks.find((b) => b.url === state.url);
      try {
        await host.api('/api/me/bookmarks', { method: 'POST', body: JSON.stringify(found ? { remove: found.id } : { url: state.url, label: state.label }) });
        await loadBookmarks();
      } catch (e) { console.warn('bookmark not saved:', e); }
    };
    surface.querySelector('[data-act="live-preview-close"]').onclick = () => {
      write({ open: false, mode: 'docked' });
      if (detachedRoute) window.close();
    };
    surface.querySelector('[data-act="live-preview-fullscreen"]').onclick = () => {
      if (document.fullscreenElement) void document.exitFullscreen();
      else void surface.requestFullscreen?.();
    };
    surface.querySelector('[data-act="live-preview-dock"]').onclick = () => {
      write({ mode: 'docked' });
      window.close();
    };
    surface.querySelector('[data-act="live-preview-detach"]').onclick = () => {
      if (!framable()) {
        if (host.openExternal) void host.openExternal(frameUrl(state.url));
        return;
      }
      write({ mode: 'detached' });
      const here = new URL(location.href);
      here.searchParams.set('preview', 'detached');
      detachedWindow = window.open(here.toString(), 'senka-live-preview', 'popup,width=1280,height=900,resizable=yes,scrollbars=yes');
      if (detachedWindow === null) {
        write({ mode: 'docked' });
        return;
      }
      clearInterval(closedPoll);
      closedPoll = setInterval(() => {
        if (detachedWindow !== null && detachedWindow.closed) {
          clearInterval(closedPoll);
          closedPoll = 0;
          detachedWindow = null;
          if (state.mode === 'detached') write({ mode: 'docked' });
        }
      }, 500);
    };
    paint();
    void loadBookmarks();
  }

  const receive = (next) => { state = normal(next); paint(); };
  /** Set when a detached window answers "who holds the preview" (see below). */
  let held = false;
  if (channel !== null) {
    channel.onmessage = (e) => {
      const d = e.data;
      if (d !== null && typeof d === 'object' && d.ask === 'holder') {
        if (detachedRoute && state.open && state.mode === 'detached') channel.postMessage({ ask: 'held' });
        return;
      }
      if (d !== null && typeof d === 'object' && d.ask === 'held') { held = true; return; }
      receive(d);
    };
  }
  window.addEventListener('storage', (e) => {
    if (e.key === storageKey && e.newValue !== null) {
      try { receive(JSON.parse(e.newValue)); } catch {}
    }
  });

  if (detachedRoute) {
    // This window IS the preview's host while it is open: a reload re-claims
    // it, and closing it with the window's own X hands it back to Senka --
    // the preview is never lost with the window.
    if (state.open && state.mode !== 'detached') write({ mode: 'detached' });
    window.addEventListener('pagehide', () => {
      if (state.open && state.mode === 'detached') write({ mode: 'docked' });
    });
  } else if (channel !== null && state.open && state.mode === 'detached') {
    // Senka opened while the store says a detached window holds the preview.
    // That window may be gone without a pagehide (a crash, a killed app): it
    // is asked, and a preview nobody holds comes back here instead of staying
    // hidden with no Dock button anywhere.
    channel.postMessage({ ask: 'holder' });
    setTimeout(() => {
      if (!held && state.open && state.mode === 'detached') write({ mode: 'docked' });
    }, 800);
  }

  return {
    detachedRoute,
    framable,
    mount,
    /** Show `url` docked in Senka (or in the detached window, if one holds the preview). False when this host cannot frame it. */
    open(url, label, source) {
      if (!framable()) return false;
      const keepDetached = state.open && state.mode === 'detached' && detachedWindow !== null && !detachedWindow.closed;
      write({ mode: keepDetached ? 'detached' : 'docked' });
      const opened = navigate(url, label, source);
      if (keepDetached) { try { detachedWindow.focus(); } catch {} }
      return opened;
    },
  };
}

/**
 * The fill colour of a plan-limit bar from how much of it is USED (0..100):
 * green while little is spent, through yellow and orange, red near the limit
 * (owner, 2026-10-11). One rule for every bar, so 5 hours and Weekly at the
 * same percentage are the same colour. Hue 130 (green) down to 0 (red).
 */
function usageColor(pct) {
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  return `hsl(${Math.round(130 * (1 - p / 100))} 70% 45%)`;
}

/**
 * A used-up subscription (owner, 2026-10-24): when a window reads 100% or
 * more, the whole card for that model turns red and an overlay says how long
 * until it reactivates -- the same in the folded one-line list and in the
 * unfolded cards. The threshold, the wording and the countdown are ONE rule
 * (usageLock), so the two views can never drift apart. A window with no reset
 * timestamp (or one already past) gets "restarts soon", never an invented
 * deadline; the countdown re-renders every few seconds off the live clock, so
 * a stale timestamp cannot pin the card red forever.
 */
function usageLock(row) {
  // Rounded as the bar and the folded line print it: a card that reads "100%" is locked.
  const hit = (Array.isArray(row?.windows) ? row.windows : []).find((w) => !w?.expired && Math.round(Number(w?.usedPercent)) >= 100);
  if (!hit) return null;
  return { resetsAt: Number.isFinite(hit.resetsAt) ? hit.resetsAt : null };
}

/** "2h 14m" / "3d 4h" / "9m": the minutes left until a reset, rounded up. */
function usageLeftText(msLeft) {
  const left = Math.max(0, Math.ceil(msLeft / 60000));
  const d = Math.floor(left / 1440), h = Math.floor((left % 1440) / 60), m = left % 60;
  return d > 0 ? d + 'd ' + h + 'h' : h > 0 ? h + 'h ' + m + 'm' : m + 'm';
}

/** The words on the red overlay: how long until the model reactivates. */
function usageLockText(lock) {
  if (!lock || !Number.isFinite(lock.resetsAt)) return 'Limit reached — restarts soon';
  const left = usageLeftText(lock.resetsAt * 1000 - Date.now());
  return left === '0m' ? 'Limit reached — restarts soon' : 'Active again in ' + left;
}

/** The red overlay over one card or line; it carries its reset time so the ticker can re-word it. */
function usageLockOverlay(lock) {
  const ov = document.createElement('span');
  ov.className = 'fo-usage-lock';
  ov.textContent = usageLockText(lock);
  if (lock.resetsAt !== null) ov.dataset['resetsAt'] = String(lock.resetsAt);
  return ov;
}

/**
 * The folded Subscription block: ONE line per subscription (owner,
 * 2026-10-16: "four lines for four models, not fifteen thinner ones"). A short
 * name, and each window as a short tag with its percentage -- "5h 61%",
 * "Wk 40%" -- so the fill of every limit reads at a glance; the bars, reset
 * times and full window names are what unfolding is for.
 * A subscription with no reading still gets its line, saying so.
 */
const USAGE_SHORT_NAME = { claude: 'Claude', codex: 'OpenAI', kimi: 'Kimi', gemini: 'Gemini', deepseek: 'DeepSeek' };
const USAGE_SHORT_WINDOW = { five_hour: '5h', seven_day: 'Wk', seven_day_overage_included: 'Fable', seven_day_opus: 'Opus', seven_day_sonnet: 'Sonnet' };
function usageSummary(row) {
  const name = USAGE_SHORT_NAME[row?.provider] || String(row?.label ?? '');
  const parts = (Array.isArray(row?.windows) ? row.windows : []).map((w) => ({
    tag: USAGE_SHORT_WINDOW[w.key] || String(w.label ?? w.key),
    text: w.expired ? '-' : Math.round(w.usedPercent) + '%',
    used: w.expired ? 0 : Math.max(0, Math.min(100, Number(w.usedPercent) || 0)),
  }));
  // The soonest reset of a live window (seconds), shown as a pill before the name
  // (owner, 2026-11-21); null when no window says when it resets -- never guessed.
  const resets = (Array.isArray(row?.windows) ? row.windows : [])
    .filter((w) => !w?.expired && Number.isFinite(w?.resetsAt) && w.resetsAt * 1000 > Date.now())
    .map((w) => w.resetsAt);
  const resetsAt = resets.length > 0 ? Math.min(...resets) : null;
  const input = Number(row?.usage?.input);
  const output = Number(row?.usage?.output);
  if (Number.isFinite(input) && Number.isFinite(output)) {
    const tokens = Math.max(0, input) + Math.max(0, output);
    return { name, parts: [{ tag: 'Tok', text: Math.round(tokens).toLocaleString(), used: null }], none: false, resetsAt };
  }
  return { name, parts, none: parts.length === 0, resetsAt };
}

/** How long a read (GET) may hold a connection before it is given up. */
const GET_TIMEOUT_MS = 60_000;
/** For the few reads that do real work (git across worktrees): fix, repair, ship-it waiting. */
const LONG_READ_MS = 300_000;

/**
 * The host, with every read bounded -- and given up for real, not only on
 * screen.
 *
 * Measured 2026-10-14, eight sessions running: the Senka app held all six
 * connections Chromium allows to one host, five of them open for over 45
 * minutes. Every click after that waited inside the app and never reached the
 * daemon, which answered curl in 1-4 s; the panel said "the daemon did not
 * answer in 20 s". A timeout that only rejects a promise leaves its fetch
 * running and its connection taken -- each one shrinks the six by one, for
 * good. Aborting the fetch is what hands the connection back.
 *
 * Reads only: a POST may be a turn, a merge or a payment, and cutting it off
 * here would leave the daemon working on something the panel calls failed.
 * `init.timeoutMs` sets a caller's own limit; a caller's own `signal` wins.
 */
function boundHost(host, timeoutMs = GET_TIMEOUT_MS) {
  if (host === null || typeof host !== 'object') return host;
  const out = { ...host };

  // One event stream per page, closed HERE rather than trusted to every
  // caller: each holds one of the six connections for as long as the page
  // lives, and EventSource reconnects by itself after a daemon restart, so a
  // stream replaced without close() is a connection lost until the window is
  // closed (measured 2026-10-14: six taken, one window).
  if (typeof host.listen === 'function') {
    const listen = host.listen;
    let current = null;
    out.listen = (id, onEvent) => {
      current?.close?.();
      current = listen(id, onEvent);
      return current;
    };
  }

  if (typeof host.api !== 'function') return out;
  if (typeof AbortSignal?.timeout !== 'function') {
    // Said, not silent: without it a hung read keeps its connection, and the
    // 15 s poll guard waits on it for the life of the page.
    console.warn('boundHost: AbortSignal.timeout is missing here -- reads to the daemon are NOT bounded');
    return out;
  }
  const api = host.api;
  return {
    ...out,
    api(path, init) {
      const method = String(init?.method ?? 'GET').toUpperCase();
      const { timeoutMs: own, ...rest } = init ?? {};
      if (method !== 'GET' || rest.signal !== undefined) return api(path, init === undefined ? init : rest);
      const ms = typeof own === 'number' && own > 0 ? own : timeoutMs;
      return api(path, { ...rest, signal: AbortSignal.timeout(ms) }).catch((e) => {
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
          // Not "the daemon did not answer": the clock starts at the call, so a
          // request still queued behind six busy connections times out here
          // without ever being sent -- the exact case this exists for, and the
          // one the daemon's own openRequests list cannot see.
          const err = new Error(
            `no answer in ${Math.round(ms / 1000)} s for ${String(path).split('?')[0]} -- the daemon is slow, or the request never left this window (all connections busy)`,
            { cause: e },
          );
          err.timedOut = true;
          throw err;
        }
        throw e;
      });
    },
  };
}

/**
 * The owner's question as a FORM: question by question, a choice (one or
 * several) and a free "other" answer -- the same window whichever model asks.
 *
 * Owner, 2026-10-30: questions came as text with numbered options answered
 * "by number"; he asked for a window like Claude Code's in VS Code, for every
 * model. Three sources, one shape:
 *   1. ask_owner with `questions` -- owner-tools.ts embeds them as JSON in a
 *      comment (ASK_FORM_OPEN), so nothing is guessed;
 *   2. an ask_owner card with plain `options` (and every card stored before);
 *   3. a model that asked in prose: a line ending in "?" followed by a list --
 *      which is what makes it work for a provider with weak tool calling.
 * Pure (no DOM): ask-form.test.ts lifts and runs it.
 */
function askForm(report) {
  const text = typeof report === 'string' ? report : '';
  const ITEM = /^\s*(?:\d{1,2}[.)]|[a-hA-H][.)]|[-*•])\s+(.+?)\s*$/;
  // A list item that is a heading ("1. **Šta se desilo:** ...") is a report point, not an option.
  const LABELLED = /^\*\*[^*]{1,60}:\*\*/;
  const clean = (s) => String(s).replace(/\*\*/g, '').trim();
  const shape = (q, i) => {
    if (q === null || typeof q !== 'object') return null;
    const t = typeof q.text === 'string' ? clean(q.text) : '';
    if (t === '') return null;
    const options = Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim() !== '').map(clean) : [];
    return { id: typeof q.id === 'string' && q.id !== '' ? q.id : `q${i + 1}`, text: t, options, multiSelect: q.multiSelect === true, allowOther: q.allowOther !== false };
  };
  // The card's publishing line (owner-tools.ts SHIP_IT_NOTE) is shown in the window too: the owner answers there (TODO -709).
  const note = /^\s*\*\*Publishing:\*\*\s*(.+)$/m.exec(text);
  const done = (qs) => {
    const questions = qs.map(shape).filter((q) => q !== null);
    if (questions.length === 0) return null;
    return note === null ? { questions } : { questions, note: clean(note[1]) };
  };
  if (text.trim() === '') return null;

  const open = '<!-- senka:form ';
  const at = text.indexOf(open);
  const end = at === -1 ? -1 : text.indexOf(' -->', at);
  if (end !== -1) {
    try {
      const raw = JSON.parse(text.slice(at + open.length, end));
      const got = done(Array.isArray(raw?.questions) ? raw.questions : []);
      if (got !== null) return got;
    } catch {
      // A broken form falls through to the words, which say the same thing.
    }
  }

  const lines = text.split('\n');
  if (text.startsWith('<!-- senka:ask -->')) {
    const q = [...lines].reverse().find((l) => /^\s*\*\*Question:\*\*/.test(l));
    if (q !== undefined) {
      const options = lines.map((l) => ITEM.exec(l)).filter((m) => m !== null && !LABELLED.test(m[1])).map((m) => m[1]);
      return done([{ text: q.replace(/^\s*\*\*Question:\*\*/, ''), options }]);
    }
  }

  // Prose. Strict on purpose: the five-point report numbers its points and may
  // end on a question, and must NOT become a form.
  const qs = [];
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].trim();
    if (!/[?？]$/.test(head) || ITEM.test(head)) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    const options = [];
    for (; j < lines.length; j++) {
      const m = ITEM.exec(lines[j]);
      if (m === null || LABELLED.test(m[1])) break;
      options.push(m[1]);
    }
    if (options.length >= 2) {
      qs.push({ text: head, options });
      i = j - 1;
    }
  }
  if (qs.length > 0) return done(qs);

  // A plan's own "Questions" section (owner, 2026-10-31): a heading that names
  // questions or decisions, then numbered items that each ask something -- each
  // one a free answer. The heading is required, so a five-point report that ends
  // on "...?" is still not a form.
  const HEAD = /^(?:#{1,6}\s+|\*\*)?[^\n]{0,40}\b(?:pitanj\w*|questions?|odluk\w*|decisions?)\b[^\n]{0,40}$/i;
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].trim();
    if (ITEM.test(head) || !HEAD.test(head)) continue;
    const found = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j].trim();
      if (l === '') continue;
      const m = ITEM.exec(l);
      if (m === null) break;
      if (/[?？][*_)"'»”\]]*$/u.test(m[1])) found.push({ text: m[1], options: [] });
    }
    if (found.length > 0) return done(found);
  }
  return null;
}

/**
 * Action buttons: a model offering a next step ends the line with a hidden
 * `<!-- senka:action {"label":"..","send":".."} -->`; a click sends `send` as
 * the owner's own message. Returns the text without the markers and at most
 * three buttons; a broken marker is dropped and the words stay. Pure (no DOM).
 */
function actionButtons(text) {
  const buttons = [];
  if (typeof text !== 'string') return { text: '', buttons };
  const out = text.replace(/[ \t]*<!-- senka:action (\{[\s\S]*?\}) -->/g, (_m, json) => {
    try {
      const o = JSON.parse(json);
      const label = typeof o?.label === 'string' ? o.label.trim().slice(0, 40) : '';
      const send = typeof o?.send === 'string' ? o.send.trim().slice(0, 500) : '';
      if (label !== '' && send !== '' && buttons.length < 3) buttons.push({ label, send });
    } catch {
      // Broken marker: no button, the text around it is untouched.
    }
    return '';
  });
  return { text: out, buttons };
}

/**
 * Interactive tables in an answer (like Apps in ChatGPT, list 2 item 1): a
 * hidden `<!-- senka:table {"title":"..","columns":[..],"rows":[[..]]} -->`
 * is drawn as a table whose columns sort on a click. Data only -- cells are
 * text or numbers, never HTML. At most 2 tables, 12 columns, 200 rows; a
 * broken marker is dropped. Pure (no DOM).
 */
function answerTables(text) {
  const tables = [];
  if (typeof text !== 'string') return { text: '', tables };
  const out = text.replace(/[ \t]*<!-- senka:table (\{[\s\S]*?\}) -->/g, (_m, json) => {
    try {
      const o = JSON.parse(json);
      const columns = Array.isArray(o?.columns) ? o.columns.slice(0, 12).map((c) => String(c).slice(0, 60)) : [];
      const cell = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : String(v ?? '').slice(0, 300));
      const rows = Array.isArray(o?.rows)
        ? o.rows.filter(Array.isArray).slice(0, 200).map((r) => columns.map((_c, i) => cell(r[i])))
        : [];
      const title = typeof o?.title === 'string' ? o.title.trim().slice(0, 80) : '';
      if (columns.length > 0 && rows.length > 0 && tables.length < 2) tables.push({ title, columns, rows });
    } catch {
      // Broken marker: no table, the text around it is untouched.
    }
    return '';
  });
  return { text: out, tables };
}

/** Rows sorted by one column: numbers as numbers, text in Serbian order. New array. */
function sortRows(rows, col, desc) {
  const key = (v) => (typeof v === 'number' ? v : Number.isFinite(Number(String(v).replace(',', '.'))) && String(v).trim() !== '' ? Number(String(v).replace(',', '.')) : null);
  return [...rows].sort((a, b) => {
    const x = key(a[col]);
    const y = key(b[col]);
    const c = x !== null && y !== null ? x - y : String(a[col]).localeCompare(String(b[col]), 'sr');
    return desc ? -c : c;
  });
}

/**
 * The owner's answers as the next message, in words a model reads with no
 * knowledge of the form. `answers[id] = { chosen: string[], other: string }`.
 * '' while any question is unanswered: the window never sends half.
 */
function answerText(form, answers) {
  const out = [];
  for (const [i, q] of form.questions.entries()) {
    const a = answers?.[q.id] ?? {};
    const chosen = Array.isArray(a.chosen) ? a.chosen.filter((c) => q.options.includes(c)) : [];
    const other = typeof a.other === 'string' ? a.other.trim() : '';
    if (chosen.length === 0 && other === '') return '';
    const parts = [...chosen, ...(other !== '' ? [q.options.length > 0 ? `Other: ${other}` : other] : [])];
    out.push(`${i + 1}. ${q.text}\n   Answer: ${parts.join('; ')}`);
  }
  return `My answers to your question${form.questions.length > 1 ? 's' : ''}:\n\n${out.join('\n\n')}`;
}

export function mount(root, host) {
  host = boundHost(host);
  const previewHost = livePreview(root, host);
  if (previewHost.detachedRoute) {
    // The same Senka page, showing nothing but the preview: an ordinary
    // browser window, so it moves to another monitor, maximizes, goes fullscreen.
    // A plain string, not a template: client-nan.test.ts reads the FIRST
    // template assigned to root.innerHTML as the main shell.
    root.innerHTML = '<div class="fo-shell fo-detached-shell">' +
      '<p class="fo-live-preview-empty" data-live-preview-empty>The preview is back in the main Senka window. You can close this one.</p>' +
      '<section class="fo-live-preview fo-live-preview-detached" data-live-preview hidden></section>' +
      '</div>';
    try {
      if (host.settings) host.settings.applyAppearance(root.querySelector('.fo-shell'), host.settings.load());
    } catch (e) { console.warn('live preview: appearance not applied, default theme shown', e); }
    document.title = 'Senka — preview';
    previewHost.mount(root.querySelector('[data-live-preview]'));
    return { prefill() {}, refresh() {}, newSession() {} };
  }
  /**
   * Settings, when the host supplied the module.
   *
   * Absent means the two composer toggles fall back to their own storage keys,
   * which is what the editor panel used before the settings panel existed. A
   * missing settings module must degrade to the old behaviour rather than to a
   * broken page.
   */
  const settings = host.settings ?? null;
  const prefs = settings !== null ? settings.load() : null;

  const daemonKey = (() => {
    // Namespacing localStorage: one browser can talk to multiple daemons.
    // If we reuse the same keys, a filter/done-state from daemon A can hide
    // every session in daemon B, which reads as data loss.
    try {
      const u = new URL(host.api('/api/status'));
      return `${u.protocol}//${u.host}`;
    } catch {
      return 'unknown-daemon';
    }
  })();

  const key = (name) => `fo:${daemonKey}:${name}`;

  /** The deferred branch-bar refresh; see working(). Declared before anything can call it. */
  let branchTimer = null;
  /** Bumped per branch-bar request, so an older answer cannot overwrite a newer one. */
  let branchSeq = 0;
  /**
   * The request number behind `state.branchInfo`. A NEXT slot drawn after
   * request N waits for an answer to a request newer than N: the facts already
   * held were measured before its turn ended, and would say "nothing to do"
   * about a turn that just wrote three files.
   */
  let branchFactsSeq = 0;
  /** The last failed branch read, as { id, text } for the session it was for; null when it answered. */
  let branchError = null;
  /** Merge jobs queued or claimed at the last look; see refreshJobs(). */
  let openMergeJobs = new Set();
  /**
   * Merge-job states that are over, and the timer that re-reads the list while
   * one is not. Up here with the rest of the state: renderSessions and
   * refreshJobs both read them, and a `const` read before its line has run
   * throws -- which would empty the rail.
   */
  const MERGE_DONE = new Set(['merged', 'already-merged', 'needs-owner', 'failed']);
  let jobsTimer = null;
  /** The daemon merge rows on screen, for "Clear all" and the hover card. */
  let shownMergeJobs = [];
  /** The merge job whose hover card is open, or null. */
  let jobPopFor = null;
  /** Counts sends, so only the latest one releases the Send/Stop slot. */
  let sendSeq = 0;

  const state = {
    workspaceMode: (() => {
      try { return localStorage.getItem(key('workspace-mode')) === 'creative' ? 'creative' : 'coding'; } catch { return 'coding'; }
    })(),
    sessionId: null,
    mediaKey: null,
    sessions: [],
    doneWrites: new Map(),
    doneConfirmed: new Map(),
    railPoll: 0,
    railPollApplied: 0,
    status: null,
    /**
     * The name this daemon knows you by, once it has said so.
     *
     * Used to tell your own turns from a colleague's on a shared session.
     * Null until /api/whoami answers, which is correct: before that nothing
     * can be attributed, and guessing would mislabel the first turns.
     */
    me: null,
    /** Ids the daemon reports as mid-turn, from any client. */
    running: new Set(),
    /**
     * Who is doing the work, per session id.
     *
     * { id, label, model } -- the label from the daemon's route record
     * ("Claude (subscription)"), the model from the usage events of the
     * worker RUNNING the turn ("claude-opus-5"), which is the answer when a
     * plan limit quietly downgraded what was planned. Filled from the event
     * stream and from replay; the rail has no second source of its own --
     * /api/status carries only which sessions are busy, and guessing a name
     * there would mislabel exactly the turns worth watching.
     */
    worker: new Map(),
    /**
     * Sessions ticked for deletion, by id.
     *
     * Ids rather than rows, because the rail is redrawn from scratch on every
     * status poll -- a selection held on the DOM would be wiped every fifteen
     * seconds, mid-decision, which reads as the tick box not working.
     *
     * Emptied after a batch, and pruned against the live list on each redraw:
     * an id someone else deleted must not keep counting towards "Delete 3".
     */
    selected: new Set(),
    /** Whether the rail is in multi-select mode (show per-row pick boxes). */
    selectMode: false,
    /** Last clicked session index (within the shown list) for shift-select. */
    lastPickIndex: null,
    /** The row whose delete is armed, and until when -- survives a redraw. */
    armedDelete: null,
    /** Every Playbook, as last fetched from /api/playbooks; see playbooks.ts. */
    playbooks: [],
    /** Why the Playbooks file is unusable, or null; surfaced instead of the tree. */
    playbooksProblem: null,
    /** The text in the Playbooks find box. */
    playbookFilter: '',
    /**
     * Category ids the owner OPENED in the Playbooks tree. Collapsed is the
     * default (owner's choice, 2026-10-14): every category starts closed when
     * the panel loads, and this set lives only in memory, so a restart or a
     * reload closes them all again.
     */
    playbookExpanded: new Set(),
    /**
     * Whether THIS session is in plan mode, as the DAEMON last reported it.
     *
     * Declared rather than left to appear on first use: undefined happens to
     * render as off, which is correct by accident. A guard's default should be
     * written down, not inferred from a missing property.
     */
    planOnly: false,
    /**
     * Commit by itself when a turn ends with work loose -- the daemon's value
     * for THIS session, ON unless it was switched to manual.
     */
    autoCommit: true,
    /** Queue the merge by itself once the work is committed. ON unless switched off for this session. */
    autoMerge: true,
    /** Carry the task to the end before answering. ON unless switched off for this session. */
    loop: true,
    /**
     * Whether the desktop switch is on for THIS session, as the daemon last
     * reported it. On by default (owner, 2026-10-11). Never set from a click
     * alone.
     */
    desktop: true,
    /** OTHER sessions running a turn with the desktop switch on. */
    desktopElsewhere: [],
    /** The current session's name, branch and cost, for the header line. */
    sessionTitle: null,
    branch: null,
    sessionCost: null,
    /**
     * The latest request in this session, for the header's centre -- NOT
     * the session's title (that stays fixed once set; this moves with every
     * message). Null with no session open, or before anything has been
     * asked in one that just opened.
     */
    sessionTask: null,
    /** The task line a rename record stored; wins over the mechanical cut. */
    sessionTaskStored: null,
    /** Whether THIS view's session is working. Separate from the set above. */
    busy: false,
    /** The in-flight send's token (0 = none) and its session; see send(). */
    sending: 0,
    sendingTo: null,
    /**
     * The branch bar's facts for the session on screen, as the daemon last
     * reported them (GET .../branch); null until it has answered, and for no
     * session. Null draws every step enabled -- the routes then speak for
     * themselves -- rather than dimming buttons on a guess.
     */
    branchInfo: null,
    /** Whether the preview server answered its last probe; null = not asked. */
    previewUp: null,
    stream: null,
    /**
     * Run recoverable git destruction without asking. On by default: measured
     * 2026-09-19, every approval prompt the owner saw was destruction and nearly
     * all of it was this kind, approved every time.
     *
     * It never covers irreversible deletion -- rm -r, DROP, DELETE FROM,
     * TRUNCATE stop for a human regardless. The daemon enforces that; this is
     * only the switch.
     *
     * Read once from browser storage, which can throw in a private window.
     */
    autoApprove:
      prefs !== null
        ? prefs.autoApprove
        : (() => {
            try {
              return localStorage.getItem(key('auto')) !== 'off';
            } catch {
              return true;
            }
          })(),
    /**
     * Make the worker prove its work before it may finish. On by default; a
     * repository with no proof command reports "not verified" rather than
     * passing, so this costs nothing where it cannot apply.
     */
    proveBeforeDone:
      prefs !== null
        ? prefs.proveBeforeDone
        : (() => {
            try {
              return localStorage.getItem(key('proof')) !== 'off';
            } catch {
              return true;
            }
          })(),
    /** Whether the settings panel is open, so the button can reflect it. */
    settingsOpen: null,
    /**
     * The folder the NEXT session will work in, once the owner has chosen one.
     *
     * `null` means "not chosen here", which is different from "the daemon's
     * folder": it lets the editor's own workspace stay the default while a
     * browser tab falls back to the daemon. Remembered per browser, because it
     * is a draft rather than a fact -- the facts live in the sessions.
     */
    repo: (() => {
      try {
        // 'fo-repo' is where chooseRepo wrote before 2026-10-01; read once so
        // a choice made then is not lost by the fix.
        const v = localStorage.getItem(key('repo')) ?? localStorage.getItem('fo-repo');
        return v === null || v === '' ? null : v;
      } catch {
        return null;
      }
    })(),
    /**
     * The folder the OPEN session belongs to, read from its snapshot.
     *
     * Separate from `repo`, which is a draft for the next one. Conflating them
     * would let opening a session quietly rewrite the owner's pending choice.
     */
    openRepo: null,
    /** Folders the picker offers. Filled from the daemon, never guessed. */
    repos: [],
    /** The daemon's own folder, so the picker can say what "." means. */
    repoCwd: '',
    /**
     * This person's own tags and bookmarks (src/personal.ts), read from the
     * daemon per caller -- never part of the shared session rows. `loaded`
     * stays false until the first read answers.
     */
    personal: { loaded: false, bookmarks: [], tags: {}, folders: [], folderBySession: {} },
    selectedFolder: null,
    chats: false,
    chatSession: false,
    folderRevision: 0,
    /** The word typed into the session filter. */
    filterWord: (() => {
      let word = '';
      try { word = localStorage.getItem(key('session-filter-word')) ?? ''; } catch {}
      // A bare e-mail here is a browser autofill saved before 2026-10-05 (see
      // isBrowserAutofill), not a word anyone typed to find a session.
      return /^\S+@\S+\.\S+$/.test(word) ? '' : word;
    })(),
    /** The repository chosen in the session filter, or '' for all of them. */
    // Starts on All until the daemon answers with the folder chosen on any device (owner, 2026-11-21; was 2026-11-17: never restored).
    filterRepo: '',
    /** True: the chosen folder is HIDDEN (everything else shows) instead of shown alone. */
    filterExclude: (() => {
      try { return localStorage.getItem(key('session-filter-exclude')) === '1'; } catch { return false; }
    })(),
    /** Where the work has got to: '' (anywhere), development, main, merging, stuck, none. */
    place: (() => {
      try {
        const v = localStorage.getItem(key('session-place')) ?? '';
        return ['', 'development', 'main', 'merging', 'stuck', 'none'].includes(v) ? v : '';
      } catch { return ''; }
    })(),
    /** How the rail orders sessions: 'newest' (daemon order), 'process', 'oldest', 'name'. */
    sortBy: (() => {
      try {
        const v = localStorage.getItem(key('session-sort')) ?? 'newest';
        return ['newest', 'process', 'oldest', 'name', 'manual'].includes(v) ? v : 'newest';
      } catch { return 'newest'; }
    })(),
    // shortcut: the hand-made order and the folded tasks live in this browser only (localStorage), like `parked`; upgrade through /api/me/rail if the owner wants them on every device.
    /** Main tasks in the order the owner dragged them to ('manual' sort). */
    order: (() => {
      try {
        const v = JSON.parse(localStorage.getItem(key('session-order')) ?? '[]');
        return Array.isArray(v) ? v.filter((id) => typeof id === 'string') : [];
      } catch { return []; }
    })(),
    /** Sessions whose sub-sessions are folded away. */
    collapsed: (() => {
      try {
        const saved = JSON.parse(localStorage.getItem(key('session-collapsed')) ?? '[]');
        return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : []);
      } catch { return new Set(); }
    })(),
    /** The Copilot section under the sessions: closed unless this browser opened it. */
    playbooksOpen: (() => {
      try { return localStorage.getItem(key('playbooks-open')) === '1'; } catch { return false; }
    })(),
    copilotOpen: (() => {
      try { return localStorage.getItem(key('copilot-open')) === '1'; } catch { return false; }
    })(),
    // shortcut: working Copilot threads are a personal rail arrangement, not a change to the Stvorio session.
    copilotWorking: (() => {
      try {
        const saved = JSON.parse(localStorage.getItem(key('copilot-working')) ?? '[]');
        return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : []);
      } catch { return new Set(); }
    })(),
    // shortcut: parked ids live in this browser only (localStorage), not on the daemon; upgrade if the owner wants them on every device.
    parked: (() => {
      try { return new Set(JSON.parse(localStorage.getItem(key('parked')) ?? '[]')); } catch { return new Set(); }
    })(),
    parkedOpen: (() => {
      try { return localStorage.getItem(key('parked-open')) === '1'; } catch { return false; }
    })(),
  };

  // The open session, readable by the modules loaded beside this one
  // (voice.js tells live voice which conversation it is joining). A getter,
  // read-only: one place instead of every assignment to state.sessionId, and
  // nothing outside can move the panel to another session through it.
  Object.defineProperty(root, 'senkaSessionId', { get: () => state.sessionId, configurable: true });
  root.senkaTr = tr;
  root.senkaVoiceSession = async (id) => {
    if (id === null) return null;
    const status = await host.api('/api/status');
    const row = status.sessions.find(r => r.id === id);
    const snapshot = status.snapshot?.parts?.sessions;
    // A stale rail can omit a session that the panel has just opened.
    if (snapshot && snapshot !== 'fresh') return row ?? { id };
    root.senkaReconcileTalks(status.sessions);
    if (!row || row.done) throw new Error('Voice session closed');
    return row;
  };
  async function confirmTalkEnd(ids) {
    const all = new Set(ids);
    const byId = new Map(state.sessions.map(s => [s.id, s]));
    for (const id of all) {
      for (const s of state.sessions) if (s.parent === id) all.add(s.id);
    }
    if (![...all].some(id => root.senkaHasTalk?.(id))) return true;
    const names = [...all].map(id => byId.get(id)?.title || id.slice(0, 8));
    const question = tr('Remove private voice history for these sessions?', 'Ukloniti privatni prepis glasa za ove sesije?') + '\n' + names.join('\n');
    return typeof host.confirm === 'function' ? host.confirm(question) : window.confirm(question);
  }

  root.innerHTML = `
    <div class="fo-shell" data-rail="closed">
      <header class="fo-head">
        <button class="fo-icon" data-act="rail" title="Sessions" aria-label="Sessions">
          &#9776;<span class="fo-badge" data-running hidden></span>
        </button>
        <div class="fo-brand">
          <span class="fo-dot" data-live="off"></span>
          <!--
            The mark, loaded as an image rather than inlined.

            One file, referenced everywhere, so there is a single drawing to
            change. It takes the header's colour through a CSS mask rather
            than by inheriting: an img is a separate document and inherits
            nothing, which is the same trap favicon.svg exists to work
            around. A mask paints OUR colour through the shape.

            (No backticks in this comment. It sits inside a template literal,
            so a backtick here ends the string and the rest of the markup is
            parsed as JavaScript -- which is exactly what happened, and the
            console said "Unexpected identifier" rather than anything about
            a comment.)
          -->
          <span class="fo-mark" role="img" aria-label="Senka"></span>
          <span class="fo-title">Senka</span>
          <!--
            Where you are, always visible: which session, which branch, what
            this conversation has cost.

            Beside the name rather than among the provider chips, because
            those describe the DAEMON and these describe the session in front
            of you. Ten sessions open and the provider list is identical in
            all of them; this line is the part that differs.
          -->
          <span class="fo-where" data-where hidden></span>
          <!--
            What this session is doing, centred in the header.

            A second line beside the name in .fo-where, but placed in the
            middle rather than the left: .fo-where sits beside the product
            name and is read as "which session"; this answers "what is it
            doing", and centring it is the position that says "look here"
            without displacing either side. Hidden with no session selected,
            and while there is one but nothing has been asked in it yet.
          -->
          <div class="fo-context" data-context hidden>
            <span class="fo-context-title" data-context-title dir="auto"></span>
            <span class="fo-context-task" data-context-task dir="auto"></span>
            <span class="fo-context-branch" data-context-branch hidden></span>
            <span class="fo-context-link" data-context-link hidden></span>
          </div>
        </div>
        <!--
          The daemon facts that once folded behind an icon here live in the
          Reporting window's System card (owner, 2026-11-21).
        -->
        <!--
          A newer Senka on GitHub, said in the header of every window rather
          than only in Settings -> This daemon (owner, 2026-10-22: "everyone
          gets a clear notice to refresh"). Filled by renderUpdate().
        -->
        <button type="button" class="fo-btn fo-update" data-update hidden></button>
        <!--
          A subscription sign-in refused where its work runs: said here, in
          every window, until that model really answers again (owner,
          2026-11-25: a day of work without knowing Claude was out). Filled
          by renderLoginAlert().
        -->
        <button type="button" class="fo-btn fo-login-alert" data-login-alert hidden></button>

        <!--
          Finding your own message again.

          A conversation here is mostly model output: the human's turns are
          short and rare, so "what did I ask" means scrolling past long answers
          to find a few lines. These two controls answer that directly rather
          than by guessing which answers are worth hiding -- folding is one
          class on the shell, and the arrows walk the user turns that are
          already in the DOM. Neither keeps state, so a reopened session
          behaves identically.
        -->
        <div class="fo-nav">
          <!-- Back to where the session began: the owner's first message (owner, 2026-11-21). -->
          <button type="button" class="fo-icon" data-act="first-q"
                  title="First message of the session" aria-label="First message of the session">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 4v16"></path><path d="m8.5 7.5 3.5-3.5 3.5 3.5"></path><path d="m8.5 16.5 3.5 3.5 3.5-3.5"></path>
            </svg>
          </button>
          <button type="button" class="fo-icon" data-act="prev-q"
                  title="Top of conversation" aria-label="Top of conversation">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M6 5.5h12"></path><path d="m8 12 4-4 4 4"></path><path d="m8 17 4-4 4 4"></path>
            </svg>
          </button>
          <button type="button" class="fo-icon" data-act="next-q"
                  title="Bottom of conversation" aria-label="Bottom of conversation">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M6 18.5h12"></path><path d="m8 7 4 4 4-4"></path><path d="m8 12 4 4 4-4"></path>
            </svg>
          </button>
          <button type="button" class="fo-icon" data-act="fold"
                  title="Collapse the answers" aria-label="Collapse the answers"
                  aria-pressed="false">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 6.5h14"></path><path d="M5 17.5h14"></path><path d="m9 10.5 3 3 3-3"></path>
            </svg>
          </button>
          <!--
            What the session's built-in browser is looking at, as a sheet over
            the conversation. Hidden until the daemon reports a browser on
            this machine at all (/api/status), and again with no session open:
            a sheet that can only ever say "nothing open" teaches the owner to
            stop pressing it.
          -->
          <!--
            Stop the daemon so its launcher starts a fresh one. Mostly for
            picking up new code without leaving the panel.

            HIDDEN until the daemon says something would start it again.
            Started by hand there is no launcher, so this would be a way to
            lose the server AND the page that could bring it back, in one
            click. It asks twice, for the same reason delete does.
          -->
          <!--
            The team chat, when this daemon has one (config/chat.json).

            The button opens the chat's own address. In the Senka window that
            is a column beside the conversation (app/main.js), in a browser a
            new tab -- the page asks the same thing in both and decides
            nothing. The count is the chat's unread messages; only the window
            knows it, so in a browser there is none.
          -->
          <button type="button" class="fo-icon fo-chat-btn" data-act="chat" hidden aria-pressed="false"
                  title="Open team chat" aria-label="Open team chat">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 5.5h14v10H10l-5 4v-14Z"></path><path d="M8.5 10.5h7"></path>
            </svg>
            <span class="fo-badge fo-badge-chat" data-chat-unread hidden></span>
          </button>
          <button type="button" class="fo-icon fo-restart" data-act="restart" hidden
                  title="Restart the daemon" aria-label="Restart the daemon"
                  data-armed="0">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M19 8a8 8 0 1 0 1 5"></path><path d="M19 4v4h-4"></path>
            </svg>
          </button>
          <!-- The panel button stands apart, right of Restart, last in the row (owner, 2026-11-21). -->
          <span class="fo-nav-sep" aria-hidden="true"></span>
          <button type="button" class="fo-icon fo-side-toggle" data-act="side-sheet"
                  title="Minimize panel" aria-label="Minimize panel" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect>
              <path d="M14 4.5v15"></path><path d="m17 9.5-2.5 2.5 2.5 2.5"></path>
            </svg>
          </button>
        </div>

      </header>

      <div class="fo-body">
        <div class="fo-scrim" data-scrim></div>

        <aside class="fo-rail" data-rail-panel data-workspace-mode="${state.workspaceMode}">
          <div class="fo-rail-grip" data-rail-grip role="separator" aria-orientation="vertical"
               aria-label="Resize the sessions rail" title="Drag to resize · double-click to reset" tabindex="0"></div>
          <div class="fo-isle fo-isle-sessions">
          <div class="fo-rail-head">
            <div class="fo-rail-mode-stack">
              <details class="fo-workspace-mode" data-workspace-picker>
                <summary aria-label="Workspace mode" data-workspace-summary title="Current mode: ${state.workspaceMode === 'creative' ? 'Creative' : 'Coding'} sessions -- click to switch">
                  <span class="fo-workspace-now">
                    <span class="fo-workspace-cap">Current mode</span>
                    <span class="fo-workspace-value" data-workspace-mode-now data-workspace-mode-name>${state.workspaceMode === 'creative' ? 'Creative' : 'Coding'} sessions</span>
                  </span>
                </summary>
                <div class="fo-workspace-options" role="group" aria-label="Workspace mode">
                  <button type="button" data-workspace-choice="creative">Creative</button>
                  <button type="button" data-workspace-choice="coding">Coding</button>
                </div>
              </details>
            </div>
            <button class="fo-icon fo-rail-ctl fo-rail-sq" data-act="new" title="New session" aria-label="New session">&#43;</button>
            <select class="fo-rail-repo fo-rail-ctl" data-session-repo aria-label="Show only one folder">
              <option value="">All</option>
            </select>
            <!--
              Two drawings, one shown at a time by aria-pressed: an open eye
              when completed sessions are on the list, a struck-through one
              when only the active ones are. One icon for both states made the
              button say nothing about which state it was in.
            -->
            <button class="fo-icon fo-rail-ctl fo-rail-sq fo-rail-eye" data-act="show-done"
                    title="Completed sessions hidden — click to show" aria-label="Show completed sessions" aria-pressed="false">
              <svg class="fo-eye-on" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                   stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"></path>
                <circle cx="12" cy="12" r="3"></circle>
              </svg>
              <svg class="fo-eye-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                   stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M9.9 5.7A10 10 0 0 1 12 5.5C18 5.5 21.5 12 21.5 12a17 17 0 0 1-2.6 3.4"></path>
                <path d="M6.6 6.6C3.9 8.4 2.5 12 2.5 12S6 18.5 12 18.5a9.6 9.6 0 0 0 5.4-1.6"></path>
                <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"></path>
                <path d="M3 3l18 18"></path>
              </svg>
            </button>
            <!--
              Order + where-it-landed, one button in the top row (owner,
              2026-10-12): the folder picker above shrank by this button's width,
              so the row costs no extra space and no extra line.
            -->
            <span class="fo-rail-view" data-view>
              <button class="fo-icon fo-rail-ctl fo-rail-sq" data-act="view" aria-haspopup="true" aria-expanded="false"
                      title="Order and filter sessions" aria-label="Order and filter sessions">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M4 5h16l-6 7.5V19l-4-2v-4.5z"></path>
                </svg>
              </button>
              <div class="fo-rail-pop" data-view-pop hidden>
                <label>Order
                  <select data-session-sort aria-label="Order of the sessions">
                    <option value="newest">Newest first</option>
                    <option value="process">By process (working → waiting → done)</option>
                    <option value="oldest">Oldest first</option>
                    <option value="name">Name A–Z</option>
                    <option value="manual">My order (drag ⋮⋮)</option>
                  </select>
                </label>
                <label>Where it is
                  <select data-session-place aria-label="Where the work has got to">
                    <option value="">Anywhere</option>
                    <option value="development">In development</option>
                    <option value="main">In main</option>
                    <option value="merging">Merging now</option>
                    <option value="stuck">Merge stopped</option>
                    <option value="none">Not merged</option>
                  </select>
                </label>
              </div>
            </span>
            <button class="fo-icon fo-rail-ctl fo-rail-sq fo-rail-sel" data-act="select"
                    title="Select sessions" aria-label="Select sessions" aria-pressed="false">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
                   stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="4.5" y="4.5" width="15" height="15" rx="2.2"></rect>
                <path d="M7.8 12.1l2.6 2.6 5.8-6.2"></path>
              </svg>
            </button>
          </div>
          <!--
            Two filters, above the list rather than inside the scroll: they
            decide what the scroll CONTAINS, so scrolling them out of sight
            would leave a short list with no visible reason for being short.

            Both narrow the same list and combine: a word AND a folder.
          -->
          <div class="fo-rail-filter">
            <!-- One row: Main Senka left, the voice's ear and the running work right (owner, 2026-12-25). -->
            <div class="fo-rail-main">
              <button class="fo-btn fo-main-senka-entry" type="button" data-main-senka-entry hidden></button>
              <div class="fo-voice-privacy" data-voice-privacy hidden>
                <button type="button" class="fo-btn" data-act="voice-mute" aria-pressed="true"></button>
                <span data-voice-jobs aria-live="polite"></span>
              </div>
            </div>
            <div class="fo-categories" data-categories role="group">
              <button type="button" data-kind="work"></button>
              <button type="button" data-kind="chat"></button>
            </div>
            <input class="fo-rail-find" data-session-find type="search" spellcheck="false"
                   name="senka-session-find" autocomplete="off"
                   placeholder="Find a session or a word in it" aria-label="Find a session by name or by what was said" />
            <div class="fo-rail-tags" data-rail-folders hidden></div>
            <div data-folder-status role="status"></div>
            <div class="fo-rail-tags" data-rail-tags hidden></div>
          </div>
          <div class="fo-rail-scroll">
            <!--
              The batch bar sits ABOVE the list and is hidden until something is
              ticked, so the rail looks exactly as it did for anyone who never
              selects anything. Its confirm button arms then commits, the same
              two-step the per-row ✕ uses -- a transcript does not come back.
            -->
            <div class="fo-batch" data-batch hidden>
              <span data-batch-count></span>
              <button type="button" class="fo-batch-go" data-act="batch-del"></button>
              <button type="button" class="fo-batch-clear" data-act="batch-clear">clear</button>
            </div>
            <div data-sessions></div>
          </div>

          <!--
            The app's Copilot sessions: one per folder, made by the
            Copilot bridge in Senka's own state folder. They used to sit in the
            list above, filed under Senka and usually ticked done, so the owner
            never found them (2026-10-12). Here they have a place of their own:
            closed by default -- they are rarely needed -- and opened with one
            click when something has to be fixed from this side. The open state
            is remembered per browser.
          -->
          <!--
            Sessions teammates shared with this person (owner, 2026-10-27):
            above Copilot, closed by default like it, with a coloured count of
            the ones not opened yet. A row continues the session here.
          -->
          <div class="fo-rail-stops-host" data-stops-host></div>

          <div class="fo-rail-copilot" data-parked-segment hidden>
            <button type="button" class="fo-rail-section fo-rail-copilot-head" data-act="parked-toggle"
                    aria-expanded="false" title="Sessions you set aside; still open, just out of the way">
              <span class="fo-rail-copilot-caret" aria-hidden="true">&#9656;</span>
              <span>Parked</span>
              <span class="fo-rail-copilot-count" data-parked-count></span>
            </button>
            <div class="fo-rail-copilot-list" data-parked-sessions hidden></div>
          </div>

          <div class="fo-rail-copilot" data-shared-segment hidden>
            <button type="button" class="fo-rail-section fo-rail-copilot-head" data-act="shared-toggle"
                    aria-expanded="false">
              <span class="fo-rail-copilot-caret" aria-hidden="true">&#9656;</span>
              <span>Shared</span>
              <span class="fo-rail-shared-new" data-shared-new hidden></span>
            </button>
            <div class="fo-rail-copilot-list" data-shared-list hidden></div>
          </div>

          <div class="fo-rail-copilot" data-copilot-segment hidden>
            <button type="button" class="fo-rail-section fo-rail-copilot-head" data-act="copilot-toggle"
                    aria-expanded="false">
              <span class="fo-rail-copilot-caret" aria-hidden="true">&#9656;</span>
              <span data-copilot-label>Copilot</span>
              <span class="fo-rail-copilot-count" data-copilot-count></span>
            </button>
            <div class="fo-rail-copilot-list" data-copilot-sessions hidden></div>
          </div>

          <!--
            Playbooks: under the Copilot, folded like it (owner, 2026-11-03):
            closed until this browser opens it, with its own + (a new
            playbook -- the + at the top makes a SESSION), search and scroll.
            The queue below it is the last, always open segment.
          -->
          <div class="fo-rail-playbooks fo-rail-copilot" data-playbooks-segment>
            <button type="button" class="fo-rail-section fo-rail-copilot-head" data-act="playbooks-toggle"
                    aria-expanded="false">
              <span class="fo-rail-copilot-caret" aria-hidden="true">&#9656;</span>
              <span>Playbooks</span>
            </button>
            <div data-playbooks-body hidden>
              <div class="fo-rail-filter fo-playbook-filter">
                <input class="fo-rail-find" data-playbook-find type="search" spellcheck="false"
                       name="senka-playbook-find" autocomplete="off"
                       placeholder="Find a playbook" aria-label="Find a playbook by name" />
                <button class="fo-icon fo-rail-ctl fo-rail-sq" data-act="new-playbook" title="New playbook" aria-label="New playbook">&#43;</button>
              </div>
              <div class="fo-rail-playbooks-list" data-playbooks></div>
            </div>
          </div>
          </div>

          <!--
            The merge queue: under the sessions, because it is the same question
            asked one step later -- what is running, and what is waiting to land.
            A segment of its own, like Playbooks below it, so a long session list
            never pushes it out of sight. It lived in the plan panel on the right
            from 2026-09-27; the owner asked for it back here 2026-09-28, leaving
            that panel to the plan alone.
          -->
          <!--
            Drag up to give the merge queue more room, down to give it back to
            the sessions (owner's ask 2026-10-07). Arrow keys move it too; a
            double-click returns to the default. The height is remembered.
          -->
          <div class="fo-rail-split" data-queue-split role="separator" aria-orientation="horizontal"
               aria-label="Resize the merge queue" title="Drag to resize · double-click to reset" tabindex="0"></div>
          <div class="fo-rail-queue" data-queue-segment>
            <!--
              Two pills left of the heading (owner's ask 2026-11-13): which
              repository this list is for, and a tick that lists the merges of
              every repository. Both are view only -- nothing is merged,
              stopped or moved; the tick only drops the session from the read.
            -->
            <div class="fo-rail-section fo-rail-section-row">
              <span class="fo-queue-head">
                <span class="fo-queue-pill fo-queue-repo" data-queue-repo title="The repository this merge list is for"></span>
                <label class="fo-queue-pill fo-queue-all" title="Show the merges of every repository at once (view only)">
                  <input type="checkbox" data-queue-all checked /> all
                </label>
                <span>Merge queue</span>
                <span class="fo-queue-count" data-queue-count title="Merges running or waiting now"></span>
              </span>
              <span class="fo-queue-actions">
                <button type="button" class="fo-rail-clear" data-act="queue-clear" hidden
                        title="Take every finished merge off this list (nothing in git changes)">Clear all</button>
                <button type="button" class="fo-queue-toggle" data-act="queue-toggle" aria-expanded="true"
                        aria-controls="merge-queue-list" title="Collapse merge queue"></button>
              </span>
            </div>
            <div class="fo-rail-queue-list" id="merge-queue-list" data-jobs></div>
          </div>

          <!--
            Who you are, and the way into settings, at the foot of the list.

            Down here rather than in the header because that is where a person
            looks for their own account, and because the header is read while
            working while this is read almost never.

            The name is read from the daemon, never from local storage: a
            self-asserted name would make attribution meaningless the moment
            this daemon is shared. The row is a plain div, not a button --
            nothing in this panel signs out, and a control that looks
            pressable and does nothing is worse than a line of text.

            No backtick may appear anywhere in this template: it is a
            template literal, and client-nan.test.ts reads the shell by
            slicing to the FIRST one, so a stray tick in a comment cuts the
            markup short and the test reports a missing element that is
            plainly there. Measured 2026-09-21.

            The gear is NOT hidden with the name: settings work whether or not
            anyone is enrolled, and an older daemon with no whoami route must
            still let someone open them.
          -->
          <div class="fo-rail-foot">
            <div class="fo-me" data-me hidden>
              <span class="fo-me-mark" data-me-mark></span>
              <span class="fo-me-who">
                <span class="fo-me-name" data-me-name></span>
                <span class="fo-me-role" data-me-role hidden></span>
              </span>
            </div>
            <!--
              Keyboard shortcuts, beside Pages and the gear (owner, 2026-10-26).
              Hover (or focus) shows the list above it; a click pins it open.
              The rows are drawn from SHORTCUTS in the script, the one registry
              the key handler also reads, so the list and the keys cannot drift.
              Hidden on touch screens, where there is no keyboard to press.
            -->
            <div class="fo-keys" data-keys>
              <button type="button" class="fo-icon" data-act="keys"
                      title="Keyboard shortcuts" aria-label="Keyboard shortcuts" aria-expanded="false">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="2.5" y="6" width="19" height="12" rx="2"></rect>
                  <path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M8 14h8"></path>
                </svg>
              </button>
              <div class="fo-keys-panel" data-keys-panel role="group" aria-label="Keyboard shortcuts">
                <div class="fo-keys-head">Keyboard shortcuts</div>
                <div class="fo-keys-list" data-keys-list></div>
              </div>
            </div>
            <button type="button" class="fo-icon" data-act="settings" title="Settings" aria-label="Settings">&#9881;</button>
          </div>
        </aside>

        <main class="fo-main">
          <!-- The latest question is echoed here only while its original is out of view. -->
          <div class="fo-pinned-user" data-pinned-user hidden aria-hidden="true"></div>
          <div class="fo-log" data-log>
            <div class="fo-empty" data-empty>${emptyMarkup()}</div>
          </div>

          <!-- The dock floats over the bottom of the log: text scrolls behind it. -->
          <div class="fo-dock" data-dock>
          <!-- Back to the newest line; shown only while the reader is away from it (syncToBottom). -->
          <button type="button" class="fo-tobottom" data-act="to-bottom" title="Bottom of conversation" aria-label="Bottom of conversation">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"></path></svg>
          </button>
          <!--
            The desktop switch, while it is on. Red and above the composer,
            not a dimmed word in a menu: for as long as it shows, the worker
            clicks and types on this machine without asking anyone.
          -->
          <div class="fo-desktop-bar" data-desktop-bar hidden role="status">
            <span data-desktop-text></span>
            <button type="button" class="fo-btn" data-act="desktop-off" title="Turn desktop control off now (Ctrl+Shift+X)">Turn off</button>
          </div>

          <!--
            Voice mode, while it is on: which part of the talk it is in --
            listening, thinking, speaking -- and the way out. Same idiom as
            the desktop bar: above the composer, so the conversation stays
            readable while talking. Wired by web/voice.js (data-voice-state
            is its one writer); the circle is the tap target: interrupt while
            Senka speaks, "send now" while listening, retry after an error.
          -->
          <div class="fo-voice-bar" data-voice-bar data-voice-state="idle" hidden role="status" aria-live="polite">
            <button type="button" class="fo-voice-orb" data-act="voice-orb" aria-label="Listen"></button>
            <span class="fo-voice-text">
              <span class="fo-voice-label" data-voice-label>Voice mode</span>
              <span class="fo-voice-detail" data-voice-detail hidden></span>
              <!--
                The task Senka understood and proposed, waiting for the
                owner's word. Nothing reaches the worker until "pošalji" is
                heard after it, or Send is tapped here (voice.js gateSend).
              -->
              <span class="fo-voice-pending" data-voice-pending hidden>
                <span class="fo-voice-pending-text" data-voice-pending-text></span>
                <button type="button" class="fo-btn" data-act="voice-send" title="Send this task to the worker">Send</button>
                <button type="button" class="fo-btn" data-act="voice-cancel" title="Drop this task">Cancel</button>
              </span>
            </span>
            <button type="button" class="fo-btn" data-act="voice-end" title="End voice mode (Esc)">End</button>
          </div>

          <!--
            Where this session's work stands, as a bar above the card: the
            branch, then the three steps finished work goes through, in the
            order it goes through them -- commit, merge, ship.

            Above the card and never inside it, the same idiom as the desktop
            bar: the card is about the message being written, and Send lives
            in it. Ship it reaches production, so it sits behind a rule of its
            own in a different row from Send on every width, including a
            phone. One slip from Send to ship is a slip that publishes.

            Each step reads its state from the daemon (GET .../branch): a
            count of loose files, whether anything is ahead of the integration
            branch, whether this repository has a production branch at all. A
            step with nothing to do is dimmed and says why on hover, rather
            than failing after the click.

            No backtick anywhere in here -- see the note in the rail above.
          -->
          <div class="fo-branch" data-branch>
            <!--
              The pills, in ONE row on every width (owner, 2026-10-11): on a
              phone the bar used to wrap into two or three ragged rows. Each
              pill keeps the width of its words, so a label never spills over
              its own border; when the row is still wider than the bar it
              scrolls sideways. A row of its own rather than the bar itself:
              a scrolling box clips what is positioned inside it, and the two
              panels below open upward out of the bar.
            -->
            <div class="fo-branch-row" data-branch-row>
            <span class="fo-branch-name" data-branch-name title="The branch this session's work is on">
              <span aria-hidden="true">&#9095;</span>
              <span class="fo-branch-label" data-branch-label>no session</span>
            </span>
            <button type="button" class="fo-pill fo-step" data-act="pill-commit" disabled
                    title="Commit this session's work">
              <span class="fo-step-dot" data-commit-dot aria-hidden="true"></span>
              <span data-face="commit" data-commit-label>commit</span><span class="fo-step-count" data-commit-count></span>
            </button>
            <button type="button" class="fo-pill fo-commit-mode" data-act="pill-commit-mode" data-on="yes"
                    title="Auto-commit is ON: when a turn ends with work loose, the worker commits it. Click for manual.">auto</button>
            <button type="button" class="fo-pill fo-step" data-act="pill-rewind" aria-label="Rewind"
                    title="Take the conversation and the files back to before one of your messages">&#8630;<span class="fo-step-long fo-step-extra"> rewind</span></button>
            <button type="button" class="fo-pill fo-step" data-act="pill-share"
                    aria-label="Share" title="Share this session: a read-only link, or send it to one teammate">&#9993;<span class="fo-step-long fo-step-extra"> share&hellip;</span></button>
            <span class="fo-step-sep" aria-hidden="true">&#9656;</span>
            <button type="button" class="fo-pill fo-step" data-act="pill-merge"
                    title="Merge this session's branch into the integration branch">
              <span class="fo-step-dot" data-merge-dot aria-hidden="true"></span>
              <span data-face="merge" data-merge-label>merge</span><span class="fo-step-long" data-merge-long></span>
            </button>
            <button type="button" class="fo-pill fo-commit-mode" data-act="pill-merge-mode" data-on="no"
                    title="Auto-merge is OFF: nothing is merged until you press merge. Click to turn it on for this session.">manual</button>
            <span class="fo-step-sep" aria-hidden="true">&#9656;</span>
            <span class="fo-branch-rule" aria-hidden="true"></span>
            <button type="button" class="fo-pill fo-pill-ship" data-act="pill-ship"
                    title="Publish ticked branches to production">
              <span class="fo-step-dot" data-ship-dot aria-hidden="true"></span> ship<span class="fo-step-long"> it&hellip;</span>
            </button>
            <!--
              Where this session's work stands, behind one mark.

              This used to be a WHERE / FILES / OPEN / NEXT panel standing in
              the log under every answer: measured under the newest answer, it
              repeated what the bar above and the chat already said, read once
              a week. Here it is one hover away, and the answer under a
              question is just the answer again.

              Hidden until a turn leaves a compass, and hidden again with the
              session: a mark that opens an empty panel, or one explaining a
              turn nobody can see, teaches the owner to stop pressing it.
            -->
            <!--
              The mark is a compass, not the flag it was (owner, 2026-10-13):
              the panel is "where are we", and the glyph says so. Drawn inline
              so the needle can carry its own colour; hover shows the panel,
              a click pins it until the next click.
            -->
            <button type="button" class="fo-pill fo-route-mark fo-compass-mark" data-act="compass-info" hidden
                    aria-expanded="false" aria-label="Where this session's work stands"
                    title="Where this session's work stands: branch, files changed, what is open, the next step. Hover to look, click to pin.">
              <svg class="fo-compass-glyph" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="9.2" fill="none" stroke="currentColor" stroke-width="1.7"/>
                <path class="fo-compass-needle-n" d="M12 4.6 L14.6 12 L9.4 12 Z"/>
                <path class="fo-compass-needle-s" d="M12 19.4 L9.4 12 L14.6 12 Z"/>
                <circle cx="12" cy="12" r="1.3" fill="var(--fo-bg)"/>
              </svg>
            </button>
            <!--
              "Where are we?" beside the compass (owner, 2026-10-26): it asks
              for the short status report the compass summarises, so it shows
              and hides with the compass mark (see .fo-status-eye in app.css).
            -->
            <button type="button" class="fo-pill fo-status-eye" data-act="status-eye"
                    title="Where are we? Asks for a short status report" aria-label="Ask for a short status report">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"></path>
                <circle cx="12" cy="12" r="3"></circle>
              </svg>
            </button>
            <!--
              How this task was routed, behind one mark.

              Who filed it, what Laya and the judges said, which model ran it,
              whether a supervisor was due. This used to be a row of five to
              nine chips standing in the log between every question and its
              answer: worth keeping, read once a week. Here it is one hover
              away, and the top of the conversation is the conversation again.

              Hidden until a routing record arrives, and hidden again with the
              session: a mark that opens an empty panel, or one explaining a
              task nobody can see, teaches the owner to stop pressing it.
            -->
            <button type="button" class="fo-pill fo-route-mark" data-act="route-info" hidden
                    aria-expanded="false" aria-label="How this task was routed"
                    title="How this task was routed: who classified it, which model ran it, whether a supervisor was due">
              <span aria-hidden="true">&#9432;</span>
            </button>
            <div class="fo-spacer"></div>
            <!--
              Loop: carry the task to the end -- check, redo, check -- and only
              then answer. On by default for every session (owner, 2026-09-28).
            -->
            <button type="button" class="fo-pill fo-commit-mode fo-pill-loop" data-act="pill-loop" data-on="yes" aria-label="Loop"
                    title="Loop is ON: once work starts it is checked and redone until it is finished; it stops early only to ask you something. Click to turn it off for this session.">&#8635;<span class="fo-step-long fo-step-extra"> loop</span></button>
            <button type="button" class="fo-pill fo-pill-preview" data-act="pill-preview"
                    title="Open the preview server in a new tab" aria-label="Open the preview">
              <span class="fo-preview-glyph" aria-hidden="true"></span>
              <span class="fo-preview-dot" data-preview-dot aria-hidden="true"></span>
            </button>
            <!-- Unhidden and wired by web/meeting.js, only where recording can work. -->
            <button type="button" class="fo-pill fo-pill-meet" data-meet="start" hidden
                    title="Record a meeting: transcript and summary" aria-label="Record a meeting: transcript and summary">
              <span class="fo-meet-glyph" aria-hidden="true"></span>
            </button>
            </div>
            <!--
              What the mark opens. Anchored to the whole bar, not to the mark:
              the strip can carry nine chips, and hung off a small button they
              would open off the side of a phone.
            -->
            <div class="fo-route-hold fo-compass-hold" data-compass-hold hidden></div>
            <div class="fo-route-hold" data-route-hold hidden></div>
          </div>

          <!-- Senka waits to restart: from the daemon's status (refreshStatus), never guessed here. -->
          <div class="fo-restart-wait" data-restart-wait role="status" hidden></div>
          <form class="fo-composer" data-composer>
            <!--
              Pasted images, above the text and inside the composer's border.

              Inside it because they are part of the message being written, not
              a separate thing sitting near it: the border is what says "this
              goes when you press send". Hidden until something is pasted, so
              an empty strip never takes height from the text.
            -->
            <div class="fo-attach" data-attach hidden></div>

            <!--
              The commands, offered while you type a slash.

              NO BACKTICKS IN THIS COMMENT. It lives inside a template
              literal, so one would END the string here: everything below
              becomes code, innerHTML gets a truncated shell, and mount()
              dies on the first element it cannot find. Measured 2026-09-20 --
              the page went white with a stray "NaN" on it, and the console
              blamed a line 1600 lines further down.

              A skill fires on its own name or on a phrase buried in its
              description, so without a list you have to REMEMBER which words
              trigger which behaviour -- and a skill nobody can name is a
              skill that never runs. This is the list, filtered as you type.

              Above the textarea rather than below it: the composer sits at
              the bottom of the window, and a menu opening downward would go
              off-screen on a phone.
            -->
            <div class="fo-cmds" data-cmds hidden role="listbox" aria-label="Commands"></div>

            <!--
              One line tall until there is more to hold. Three rows of empty
              box said "write an essay" to someone about to type "yes"; the
              box grows with the text up to eight lines (less on a short
              window) and then scrolls -- see grow() and the max-height in
              app.css.
            -->
            <textarea data-input rows="1" dir="auto" placeholder="Describe the task&hellip;"></textarea>

            <!--
              Dictation sits in the corner of the box you are writing in.

              It belongs to the text, not to the row of actions underneath:
              those decide what happens to a finished message, while this is
              another way of typing one. In the tool row it read as a fourth
              kind of send.
            -->
            <button type="button" class="fo-mic" data-act="mic" title="Dictate" aria-label="Dictate" hidden></button>

            <!--
              Voice mode, beside dictation: talk with Senka instead of typing
              to her (owner, 2026-10-13, "like ChatGPT"). Dictation writes one
              message; this one keeps the conversation going by voice until it
              is pressed again. Wired by web/voice.js, which also decides
              whether it is shown.
            -->
            <button type="button" class="fo-voice-btn" data-act="voice-mode" title="Voice mode: talk with Senka" aria-label="Voice mode" aria-pressed="false" hidden></button>

            <!--
              Attach an image or a video. Paste carries only pictures -- a
              clipboard does not hold a video -- so without a picker (and the
              drop on the box) a clip had no way in at all.
            -->
            <button type="button" class="fo-attach-btn" data-act="attach" title="Attach an image or video" aria-label="Attach an image or video"></button>
            <input type="file" data-attach-file accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,video/quicktime" multiple hidden>

            <div class="fo-tools">
              <!--
                Which repository the next session works in. First in the row,
                because it is the widest-reaching choice here: the model can be
                changed mid-conversation, the repository cannot.

                Before this existed, a plain browser tab sent no repository at
                all and every session silently landed in the daemon's own
                folder -- so the owner could not work on anything else from the
                browser, and nothing said so.

                A session already open shows ITS repository and cannot be
                retargeted: its worktrees, branches and running jobs were all
                resolved against that path, so changing it underneath would
                redirect a live conversation's shell commands mid-sentence.
              -->
              <details class="fo-menu fo-repo" name="fo-menu" data-menu="repo">
                <summary class="fo-btn fo-menu-face" data-repo-face title="Which folder the next session works in">
                  <svg class="fo-tool-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>
                  <span data-repo-name>…</span>
                </summary>
                <div class="fo-menu-panel" role="group" aria-label="Repository">
                  <div class="fo-repo-list" data-repo-list></div>
                  <button type="button" class="fo-btn fo-repo-add" data-act="repo-add">Add new…</button>
                  <button type="button" class="fo-btn" data-act="project-knowledge">${tr('Project knowledge', 'Fajlovi znanja')}</button>
                  <div class="fo-repo-new" data-repo-new hidden>
                    <label class="fo-repo-label" for="fo-repo-path">Full path to the folder, on the computer running Senka</label>
                    <input id="fo-repo-path" class="fo-row-name fo-repo-input" data-repo-path type="text" spellcheck="false"
                           placeholder="C:\\Users\\you\\projects\\thing" />
                    <div class="fo-repo-err" data-repo-err hidden></div>
                    <button type="button" class="fo-btn fo-primary" data-act="repo-use">Use this folder</button>
                  </div>
                </div>
              </details>
              <!--
                "Any model", not "Auto": the Mode menu beside it has its own
                Auto (auto-approve), and one row showing two different Autos
                read as one setting shown twice.
              -->
              <!--
                The model, as a menu of its own (owner, 2026-12-25, "kao ChatGPT"):
                a name with a line under it, and a tick on the chosen one. The three
                selects stay, out of sight, because they ARE the choice every send
                reads; a row only sets one of them and fires its change (renderPick).
              -->
              <details class="fo-menu fo-pick" name="fo-menu" data-menu="model">
                <summary class="fo-btn fo-menu-face" data-pick-face title="Which model answers">
                  <svg class="fo-tool-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"></rect><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"></path></svg>
                  <span data-pick-name>Any model</span>
                </summary>
                <div class="fo-menu-panel" role="menu" aria-label="Model" data-pick-panel></div>
              </details>
              <span hidden>
                <select data-model>
                  <option value="">Any model</option>
                </select>
                <select data-model-id>
                  <option value="">Auto for this message</option>
                </select>
                <select data-effort>
                  <option value="">auto</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                  <option value="max">max</option>
                </select>
              </span>
              <!--
                The three switches, folded into one control.

                Their STATE stays on the face: each name is dimmed when off
                and coloured when on, exactly as the buttons were, so the
                three answers are still readable without opening anything.
                What the fold removes is three full-size buttons, not three
                pieces of information.
              -->
              <details class="fo-menu" name="fo-menu" data-menu="mode">
                <summary class="fo-btn fo-menu-face" title="Auto-approve, proof, plan mode">
                  <span data-face="auto">Auto</span>
                  <span data-face="proof">Proof</span>
                  <span data-face="plan-mode">Plan</span>
                  <span data-face="desktop">Desktop</span>
                </summary>
                <!--
                  Two scopes in one menu, labelled, because they behave
                  differently and nothing else said so. Auto and Proof are
                  written into a session when it is CREATED (startSession), so
                  flipping them changes the next session only. Plan and Desktop
                  are POSTed to the open session (.../mode, .../desktop) and
                  change it now.
                -->
                <div class="fo-menu-panel" role="group" aria-label="Mode">
                  <div class="fo-menu-head">For new sessions</div>
                  <button type="button" class="fo-toggle" data-act="auto" title="">Auto</button>
                  <button type="button" class="fo-toggle" data-act="proof" title="">Proof</button>
                  <div class="fo-menu-head">This session</div>
                  <button type="button" class="fo-toggle" data-act="plan-mode" title="">Plan</button>
                  <button type="button" class="fo-toggle" data-act="desktop" title="">Desktop</button>
                  <!--
                    Voice out, wired up by web/voice.js -- NOT this file. app.js
                    stays at zero imports (the editor-panel inlining test in
                    client.test.ts enforces it), so voice.js is loaded by
                    index.html beside app.js, the same way push.js is, and finds
                    this button by its data-act after mount() returns. Hidden
                    until voice.js's own /api/status read decides at least one
                    speech backend is live. The hands-free switch that sat here
                    is now the voice button beside the microphone.
                  -->
                  <button type="button" class="fo-toggle" data-act="speak-toggle" title="Read the final answer aloud" hidden>Read aloud</button>
                  <!-- Wake word (web/wake.js): say "Senka" to start voice mode. Listens locally; nothing leaves the machine until the name is heard. -->
                  <button type="button" class="fo-toggle" data-act="wake-toggle" title="" hidden>Hey Senka</button>
                </div>
              </details>
              <div class="fo-spacer"></div>
              <!--
                How the next message goes out, in three groups (owner,
                2026-12-19): think -- nothing is changed; work -- several
                models write; check. A click SELECTS a mode for the next Send
                (the face then shows it); it does not fire -- see pickMulti in
                the script. Each mode's name and the one line under it (when it
                is the right one) are drawn by labelMulti(), in the person's
                language.
              -->
              <details class="fo-menu" name="fo-menu" data-menu="multi">
                <summary class="fo-btn fo-menu-face" data-multi-face title="How the next message goes out (Shift+Tab arms a mode for the next message)">Multi</summary>
                <div class="fo-menu-panel" role="group" aria-label="Modes">
                  <button type="button" class="fo-btn" data-act="multi-off" title="Back to an ordinary message to one model.">Multi (normal)</button>
                  <div class="fo-menu-head" data-multi-group="think"></div>
                  <button type="button" class="fo-btn fo-multi-item" data-act="light-chat"></button>
                  <button type="button" class="fo-btn fo-multi-item" data-act="plan-once"></button>
                  <button type="button" class="fo-btn fo-multi-item" data-act="light-research"></button>
                  <button type="button" class="fo-btn fo-multi-item" data-act="consensus"></button>
                  <div class="fo-menu-head" data-multi-group="work"></div>
                  <button type="button" class="fo-btn fo-multi-item" data-act="subtasks"></button>
                  <button type="button" class="fo-btn fo-multi-item" data-act="fan-out"></button>
                  <div class="fo-menu-head" data-multi-group="check"></div>
                  <button type="button" class="fo-btn fo-multi-item" data-act="light-review"></button>
                  <button type="button" class="fo-btn fo-multi-item" data-act="light-verify"></button>
                </div>
              </details>
              <!--
                An arrow, not the word "Send". The glyph is painted through a
                mask like the microphone beside it: an <img> is a separate
                document and inherits nothing, so it would keep its own colour
                while the button around it changed. The accessible name lives
                in aria-label, because there is no longer any text to read.

                Send and Stop are ONE slot, never two buttons side by side:
                idle shows the arrow, a running turn shows the square in the
                same place. Two buttons at once offered a Send that could not
                be pressed next to a Stop the eye had to go looking for.
              -->
              <button type="button" class="fo-btn fo-btw" data-act="btw" title="Ask aside: a short answer while the worker carries on, never part of its task" hidden>btw</button>
              <button type="submit" class="fo-btn fo-send" data-act="send" title="Send" aria-label="Send"></button>
              <button type="button" class="fo-btn fo-send fo-stop" data-act="stop" title="Stop" aria-label="Stop" hidden></button>
            </div>
          </form>
          </div>
        </main>

        <!--
          Where the work has got to, BESIDE the work.

          The step list used to sit inside the conversation: it appeared once,
          the turn went on above and below it, and it scrolled off the top
          while it was still being filled in. Here it is a column that stands
          still -- one card per plan, filling in as the steps change, so how
          far each thing has got is readable without hunting up the log.

          ALWAYS there, from the first second (owner, 2026-10-02). It used to
          ship hidden and arrive with the first plan, so it came and went --
          and a place that is there only sometimes is a place nobody learns to
          look at. Before a plan exists its head says who is on the task and
          that it is still being analysed; see setPhase.

          No backtick anywhere in here -- see the note in the rail above.
        -->
        <aside class="fo-side" data-side aria-label="Reporting window">
          <!--
            The panel's name, written where it can be read (owner, 2026-10-16:
            "it should have a title like every other section"), in the same
            type as "Sessions" over the rail. The tooltip and aria-label alone
            named it for nobody looking at the screen.
          -->
          <!--
            Cards on one ground, like the rail's islands (owner, 2026-11-21):
            Action, Planning, then System/MCP/Comp/Servers and the copilot link
            right above Subscription at the foot (owner, 2026-11-26).
          -->
          <section class="fo-side-sec fo-side-sec-action" aria-label="Action">
          <div class="fo-side-head"><span class="fo-side-title">Action</span></div>
          <!--
            The phase: one line that is never empty. Idle, analysing (who is
            on it, no plan yet), working through the plan, or how the last
            turn ended. The clock is hidden from screen readers: a live
            region that changes every second would be read out every second.
          -->
          <div class="fo-side-phase" data-side-phase role="status" aria-live="polite">
            <div class="fo-side-phase-label" data-side-phase-label></div>
            <div class="fo-side-phase-main" data-side-phase-main></div>
            <div class="fo-side-phase-sub"><span data-side-phase-why></span><span data-side-phase-clock aria-hidden="true"></span></div>
          </div>
          </section>
          <!--
            Compact by default: one line per step. The owner asked for this
            2026-09-28. This button (shown on hover) widens the column and
            shows every line. The merge queue is not here: it went back to the
            rail, under the sessions, the same day.
          -->
          <!--
            Minimize, not close (owner, 2026-10-11): an X read as "remove it".
            Minimized, the panel stays where it is as a narrow strip and this
            same button, pointing the other way, brings it back -- so there is
            always something on screen to click, not only Q or the header.
          -->
          <!--
            The plan as a document (plan-doc.ts): a link that opens it as a
            page -- it works on a phone -- and, while plan mode holds the
            worker back, the button that accepts it. Hidden until the daemon
            has written the page for THIS session.
          -->
          <section class="fo-side-sec fo-side-sec-plan" data-plan-sec data-ptab="plan" aria-label="Planning">
          <!-- Planning and Pages: two tabs of one card (owner, 2026-12-03). Pages opens by itself when the session has a page. -->
          <div class="fo-side-head fo-sys-head" role="tablist">
            <button type="button" class="fo-side-tab" role="tab" data-plan-tab="plan" aria-selected="true">Planning</button>
            <button type="button" class="fo-side-tab" role="tab" data-plan-tab="pages" aria-selected="false">Pages<span class="fo-pages-count" data-pages-count hidden></span></button>
            <!-- Media (owner, 2026-12-22): not a tab of this card -- it slides a rail in from the right with every made file of every session. Hidden while there is none. -->
            <button type="button" class="fo-side-tab" data-media-rail-btn aria-expanded="false" hidden>Media<span class="fo-pages-count" data-media-count></span></button>
          </div>
          <p class="fo-side-empty">No plan in this session yet.</p>
          <div class="fo-pages" data-pages-panel>
            <p class="fo-side-empty" data-pages-empty>No pages in this session yet.</p>
            <div class="fo-pages-list" data-pages-list></div>
          </div>
          <div class="fo-side-actions" data-side-actions hidden>
            <a class="fo-side-link" data-side-doc target="_blank" rel="noopener" hidden>Open plan</a>
            <!--
              The plan the person asked for, on a page of its own beside the
              report (owner, 2026-10-16: "treba da stoji report i treba da
              stoji page sa planom"). Hidden for a session that has no plan.
            -->
            <a class="fo-side-link" data-side-plan target="_blank" rel="noopener" hidden>Open plan</a>
            <!--
              The design page this session's worker published (publish_page),
              beside the plan (owner, 2026-10-14). The newest one only; hidden
              until the session has one.
            -->
            <a class="fo-side-link" data-side-page target="_blank" rel="noopener" hidden>Open page</a>
            <button type="button" class="fo-side-accept" data-act="plan-accept" hidden>Accept plan</button>
          </div>
          <div class="fo-side-scroll" data-side-scroll></div>
          </section>
          <section class="fo-side-sec fo-sys" data-sys aria-label="System">
            <!-- System and MCP are two tabs of one card (owner, 2026-11-22); MCP hides when the daemon has none for this person. -->
            <div class="fo-side-head fo-sys-head" role="tablist">
              <button type="button" class="fo-side-tab" role="tab" data-side-tab="sys" aria-selected="true">System</button>
              <button type="button" class="fo-side-tab" role="tab" data-side-tab="mcp" aria-selected="false">MCP</button>
              <button type="button" class="fo-side-tab" role="tab" data-side-tab="computers" aria-selected="false" title="Computers" aria-label="Computers">Comp<span class="fo-side-tab-alert" data-computers-alert hidden aria-label="Computer unavailable">!</span></button>
              <button type="button" class="fo-side-tab" role="tab" data-side-tab="servers" aria-selected="false">Servers</button>
            </div>
            <div class="fo-sys-list" data-sys-list></div>
            <div class="fo-comp" data-computers hidden></div>
            <!--
              MCP servers: the running ones with an x, the rest started on demand
              from the search field and + (renderMcp). Owner only.
            -->
            <div class="fo-mcp fo-srv" data-mcp hidden aria-label="MCP">
              <div class="fo-mcp-count" data-mcp-count></div>
              <div class="fo-srv-list" data-mcp-list></div>
              <form class="fo-mcp-add" data-mcp-add>
                <input type="search" list="fo-mcp-off" data-mcp-pick placeholder="Search MCP to start…" aria-label="MCP server to start" />
                <datalist id="fo-mcp-off" data-mcp-off></datalist>
                <button type="submit" class="fo-srv-btn fo-mcp-plus" title="Start this MCP server" aria-label="Start this MCP server">+</button>
              </form>
            </div>
            <div class="fo-srv" data-srv hidden aria-label="Servers">
              <div class="fo-srv-list" data-srv-list></div>
            </div>
          </section>
          <!-- The production link to the copilot app, apart so it is seen (renderLink). -->
          <section class="fo-side-sec fo-link" data-link aria-label="Copilot link">
            <div class="fo-sys-list" data-link-list></div>
          </section>
          <!--
            Plan limits, at the foot of THIS panel (owner, 2026-10-11: on the
            right, not under the sessions). One line per window, stacked:
            Claude 5h, Claude 7d, then Codex the same -- never side by side.
          -->
          <div class="fo-usage" data-usage hidden aria-label="Plan limits"></div>
        </aside>

        <!--
          The session's browser, as a sheet over the conversation: where its
          page is and what it looks like, refreshed while the sheet is open.

          A sheet rather than a third region in the grid: the browser is a
          glance, not a workspace -- the owner wants to SEE what the worker's
          page is doing (most often from a phone, where the grid has no third
          column to give). Over the conversation it works at every width, and
          the close button is the same shape as the rail's scrim tap.
        -->
        <div class="fo-browsheet" data-browsheet hidden role="dialog" aria-label="The session's browser">
          <div class="fo-browsheet-bar">
            <span class="fo-browsheet-url" data-browsheet-url></span>
            <button type="button" class="fo-icon" data-act="browsheet-refresh" title="Look again" aria-label="Look again">&#8635;</button>
            <button type="button" class="fo-icon" data-act="browsheet-close" title="Close" aria-label="Close">&#10005;</button>
          </div>
          <div class="fo-browsheet-body" data-browsheet-body></div>
        </div>
        <!--
          The live preview (livePreview above): the plan page or the preview
          server, framed INSIDE Senka over the conversation, with Detach to move
          it into its own window and back. Hidden until something is opened.
        -->
        <section class="fo-live-preview" data-live-preview hidden role="dialog" aria-label="Preview"></section>
      </div>
    </div>
  `;

  const $ = (sel) => root.querySelector(sel);

  const workspacePicker = $('[data-workspace-picker]');
  if (workspacePicker) {
    const choices = workspacePicker.querySelectorAll('[data-workspace-choice]');
    const markChoice = () => {
      for (const button of choices) button.setAttribute('aria-pressed', String(button.dataset.workspaceChoice === state.workspaceMode));
    };
    markChoice();
    const closePicker = () => {
      workspacePicker.open = false;
      workspacePicker.querySelector('summary').focus();
    };
    workspacePicker.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && workspacePicker.open) closePicker();
    });
    workspacePicker.addEventListener('focusout', (event) => {
      if (!workspacePicker.contains(event.relatedTarget)) workspacePicker.open = false;
    });
    for (const button of choices) button.onclick = () => {
      state.workspaceMode = button.dataset.workspaceChoice;
      try { localStorage.setItem(key('workspace-mode'), state.workspaceMode); } catch {}
      $('[data-rail-panel]').dataset.workspaceMode = state.workspaceMode;
      $('[data-workspace-mode-name]').textContent = `${button.textContent} sessions`;
      $('[data-workspace-mode-now]').textContent = `${button.textContent} sessions`;
      $('[data-workspace-summary]').title = `Current mode: ${button.textContent} sessions -- click to switch`;
      // A form opened by the other mode's + must not follow into this one.
      state.copilotNew = false;
      state.copilotForm = null;
      markChoice();
      closePicker();
      renderSessions();
      void renderServers();
    };
  }
  // Three tabs of one card; the card's own attribute says which is shown.
  const sysCard = $('[data-sys]');
  let computersTimer = null;
  for (const tab of root.querySelectorAll('[data-side-tab]')) {
    tab.onclick = () => {
      sysCard.dataset['tab'] = tab.dataset['sideTab'];
      clearInterval(computersTimer);
      computersTimer = null;
      if (tab.dataset['sideTab'] === 'computers') {
        void renderComputers();
        computersTimer = setInterval(() => { if (!document.hidden) void renderComputers(); }, 30000);
      }
      for (const t of root.querySelectorAll('[data-side-tab]')) t.setAttribute('aria-selected', String(t === tab));
    };
  }
  previewHost.mount($('[data-live-preview]'));
  const shell = $('.fo-shell');
  const log = $('[data-log]');
  // The plan panel beside the log, and the surface its cards live on. Looked
  // up once here, like every other element: a querySelector inside a render
  // path runs on every event for a node that never changes.
  const side = $('[data-side]');
  const sideScroll = $('[data-side-scroll]');
  // The panel's head -- the phase -- and the parts of it that change.
  const sidePhase = $('[data-side-phase]');
  const sidePhaseLabel = $('[data-side-phase-label]');
  const sidePhaseMain = $('[data-side-phase-main]');
  const sidePhaseWhy = $('[data-side-phase-why]');
  const sidePhaseClock = $('[data-side-phase-clock]');
  /**
   * The phase the open session's work is in. ONE field, set where the work
   * really changes phase (setPhase and its callers), never inferred from
   * whether a plan card happens to exist:
   *
   *   idle       nothing is running in this view
   *   loading    a session is being opened
   *   analysing  a turn began and no plan has come for it yet
   *   plan       a plan came and the turn is still running
   *   work       running, and nothing drawn said which phase
   *   system     the same task's follow-up: auto-commit, or a fix round
   *   ended      the last turn ended; tone and why say how
   *
   * since: when the task began (ms), null when not known. who: whoever THIS
   * task's route named, null until it has. soft: an end this tab inferred,
   * rather than one the daemon said -- the next sign of work takes it back.
   *
   * Declared up here, beside the elements it paints, and painted at once: a
   * let read before its line has run throws.
   */
  let phase = { kind: 'idle', since: null, who: null, many: false, by: null, tone: null, why: null, stopping: false, soft: false };
  /** When the open session was last heard from live; see phaseCheck. */
  let phaseTouched = 0;
  /** The clock under a live phase, ticking once a second; 0 when none runs. */
  let phaseClock = 0;
  paintPhase();
  // Open or folded away: one attribute on the SHELL, like the rail's -- the
  // same width as the rail. Closed it is MINIMIZED to a narrow strip that
  // keeps its restore button (owner, 2026-10-11), not gone. Remembered per
  // browser.
  // data-side-state, NOT data-side: the panel itself is found by [data-side],
  // and that attribute on the shell would make the shell match first.
  // The header's panel button is the one control: it minimizes and restores (the in-panel arrow is gone).
  const sheetBtn = $('[data-act="side-sheet"]');
  const paintSide = (open) => {
    shell.dataset['sideState'] = open ? 'open' : 'closed';
    sheetBtn.title = open ? 'Minimize panel (Q)' : 'Restore panel (Q)';
    sheetBtn.setAttribute('aria-label', open ? 'Minimize panel' : 'Restore panel');
    sheetBtn.setAttribute('aria-expanded', String(open));
  };
  const setSide = (open) => {
    paintSide(open);
    try { localStorage.setItem(key('side-open'), open ? '1' : '0'); } catch {}
  };
  paintSide((() => {
    try { return localStorage.getItem(key('side-open')) !== '0'; } catch { return true; }
  })());
  // Phone: the panel is a sheet over the whole page (data-sheet), not the
  // desktop minimize state; its own arrow closes the sheet.
  const isPhone = () => !window.matchMedia('(min-width: 720px)').matches;
  const setSheet = (open) => {
    shell.dataset['sheet'] = open ? 'open' : 'closed';
    sheetBtn.setAttribute('aria-expanded', String(open));
    if (open) shell.dataset['rail'] = 'closed';
  };
  setSheet(false);
  // Wider screens show this button too (a later .fo-icon rule wins), where a
  // sheet does nothing: there it opens and closes the panel itself.
  sheetBtn.onclick = () => (isPhone() ? setSheet(shell.dataset['sheet'] !== 'open') : setSide(shell.dataset['sideState'] !== 'open'));

  // ---------------------------------------------------------- the team chat
  //
  // Which chat, if any, comes with /api/status (`chat`). Whether its column is
  // open and how many messages are unread is the Senka window's to say
  // (window.senkaWindow, and a `senka-window` event when it changes); a
  // browser never says it, and the button is then just a link to the chat.
  const chatBtn = $('[data-act="chat"]');
  const chatUnread = $('[data-chat-unread]');
  chatBtn.onclick = () => {
    const chat = state.status?.chat;
    if (chat) window.open(chat.url, 'senka-chat');
  };
  function paintChat() {
    const chat = state.status?.chat ?? null;
    chatBtn.hidden = chat === null;
    if (chat === null) return;
    const column = window.senkaWindow?.chat ?? null;
    const unread = column?.unread ?? 0;
    chatBtn.title = `${chat.label} chat${unread > 0 ? ` -- ${unread} unread` : ''}`;
    chatBtn.setAttribute('aria-label', chatBtn.title);
    chatBtn.setAttribute('aria-pressed', String(column?.open === true));
    chatUnread.hidden = unread === 0;
    chatUnread.textContent = unread > 99 ? '99+' : String(unread);
  }
  window.addEventListener('senka-window', paintChat);

  // ------------------------------------------------- the plan as a document
  //
  // The daemon writes one page per session (src/plan-doc.ts) a moment after
  // the plan changes. Its link carries the page's share token, so it opens on
  // a phone as well; it is looked up in the page list rather than built here.
  const sideActions = $('[data-side-actions]');
  const sideDoc = $('[data-side-doc]');
  const planAcceptBtn = $('[data-act="plan-accept"]');
  /** The page id the daemon gives a session's plan; the same rule as planDocId in src/plan-doc.ts. */
  const planDocIdOf = (sessionId) => {
    const safe = sessionId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return ('plan-' + (safe === '' ? 'session' : safe)).slice(0, 64).replace(/-+$/, '');
  };
  let planDocTimer = 0;
  /** Whether the open session has a plan page to link to. */
  let planDocShare = null;
  /** The session the plan/report link above was looked up for. */
  let planDocSession = null;
  /**
   * Whether that page carries the finished turn's report above the plan. Read
   * from the page title the daemon gives it (REPORT_TITLE_PREFIX in
   * plan-doc.ts), so the link says what it opens.
   */
  let planDocIsReport = false;
  const REPORT_TITLE_PREFIX = 'Report — ';
  /** A plan-mode proposal the session waits on (PROPOSAL_TITLE_PREFIX in plan-doc.ts). */
  const PROPOSAL_TITLE_PREFIX = 'Proposal — ';
  let planDocIsProposal = false;
  /**
   * The session's Plan page (planPageId in src/plan-doc.ts): the plan alone.
   * When it exists, the steps-only session page is the work's STEPS, so the
   * two links never both say "Open plan".
   */
  const sidePlan = $('[data-side-plan]');
  const planPageIdOf = (sessionId) => {
    const safe = sessionId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return ('planpage-' + (safe === '' ? 'session' : safe)).slice(0, 64).replace(/-+$/, '');
  };
  let planPageShare = null;
  /** The session the Plan page above was looked up for. */
  let planPageSession = null;
  // A session with a prompt page: that page IS its document (owner, 2026-11-10: a prompt session shows the prompt, not the five-point report).
  const promptDoc = () => pageDocId.startsWith('prompt-') && pageDocShare !== null && pageDocSession === state.sessionId;
  const docShare = () => (promptDoc() ? pageDocShare : planDocShare);
  const planDocWord = () => (promptDoc() ? 'Prompt' : planDocIsProposal ? 'Proposal' : planDocIsReport ? 'Report' : planPageShare !== null ? 'Steps' : 'Plan');
  /**
   * The newest page this session's worker published (publish_page), found in
   * the same page list by the session of its CURRENT version (/api/pages
   * `session`). The session's own plan page is not one of them.
   */
  const sidePage = $('[data-side-page]');
  const planSec = $('[data-plan-sec]');
  const pagesList = $('[data-pages-list]');
  const pagesEmpty = $('[data-pages-empty]');
  const pagesCount = $('[data-pages-count]');
  const setPlanTab = (name) => {
    planSec.dataset['ptab'] = name;
    for (const t of planSec.querySelectorAll('[data-plan-tab]')) t.setAttribute('aria-selected', String(t.dataset['planTab'] === name));
  };
  for (const t of planSec.querySelectorAll('[data-plan-tab]')) t.onclick = () => setPlanTab(t.dataset['planTab']);
  /**
   * The Media rail (owner, 2026-12-22): every picture, clip, sound and 3D model the
   * sessions' answers showed (/api/media-rail), newest first, grouped by session, in
   * a rail that slides in from the right like Stvorio's. Drawn RAIL_STEP at a time so
   * hundreds of files cost nothing until asked for.
   */
  const mediaRailBtn = $('[data-media-rail-btn]');
  const mediaRailCount = $('[data-media-count]');
  const RAIL_STEP = 60;
  let mediaRail = null;
  let mediaRailItems = [];
  let mediaRailShown = RAIL_STEP;
  const mediaRailOpen = () => mediaRail !== null && mediaRail.classList.contains('open');
  // Only the open session's own files (owner, 2026-12-23): the daemon filters by ?session=.
  async function refreshMediaRail() {
    const sid = state.sessionId;
    const key = state.mediaKey;
    if (!sid || !key) {
      mediaRailItems = [];
    } else try {
      const r = await host.api('/api/media-rail?session=' + encodeURIComponent(sid) + '&key=' + encodeURIComponent(key));
      if (state.sessionId !== sid) return; // switched while it was asked: the newer call paints
      mediaRailItems = mediaList(r.items);
    } catch (e) {
      console.warn('media rail lookup failed: ' + String(e?.message ?? e));
      return;
    }
    mediaRailBtn.hidden = mediaRailItems.length === 0;
    mediaRailCount.textContent = String(mediaRailItems.length);
    if (mediaRailItems.length === 0) closeMediaRail();
    else if (mediaRailOpen()) paintMediaRail();
  }
  function paintMediaRail() {
    const body = mediaRail.querySelector('[data-mrail-body]');
    mediaRail.querySelector('[data-mrail-count]').textContent = String(mediaRailItems.length);
    const groups = new Map();
    for (const m of mediaRailItems.slice(0, mediaRailShown)) {
      if (!groups.has(m.session)) groups.set(m.session, []);
      groups.get(m.session).push(m);
    }
    const parts = [];
    for (const [id, list] of groups) {
      const sec = document.createElement('section');
      sec.className = 'fo-mrail-group';
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'fo-mrail-session';
      head.textContent = state.sessions.find((x) => x.id === id)?.title || id.slice(0, 8);
      head.title = tr('Open this session', 'Otvori ovu sesiju');
      head.onclick = () => void openSession(id);
      sec.append(head);
      const pics = list.filter((m) => m.kind === 'image' || m.kind === 'video');
      const rest = list.filter((m) => m.kind !== 'image' && m.kind !== 'video');
      if (pics.length > 0) sec.append(mediaGrid(pics));
      if (rest.length > 0) {
        const row = document.createElement('div');
        row.className = 'fo-media-cards';
        row.setAttribute('role', 'list');
        for (const m of rest) row.append(mediaCard(m));
        sec.append(row);
      }
      parts.push(sec);
    }
    if (mediaRailItems.length > mediaRailShown) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'fo-mrail-more';
      more.textContent = tr(`Show more (${mediaRailItems.length - mediaRailShown})`, `Prikaži još (${mediaRailItems.length - mediaRailShown})`);
      more.onclick = () => {
        mediaRailShown += RAIL_STEP;
        paintMediaRail();
      };
      parts.push(more);
    }
    body.replaceChildren(...parts);
  }
  function openMediaRail() {
    if (mediaRail === null) {
      mediaRail = document.createElement('aside');
      mediaRail.className = 'fo-mrail';
      mediaRail.setAttribute('aria-label', 'Media');
      mediaRail.innerHTML = '<div class="fo-mrail-head"><strong>Media</strong><span class="fo-pages-count" data-mrail-count></span><button type="button" class="fo-mrail-close" aria-label="Close" title="Close">×</button></div><div class="fo-mrail-body" data-mrail-body></div>';
      mediaRail.querySelector('.fo-mrail-close').onclick = closeMediaRail;
      mediaRail.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeMediaRail(); });
      // Inside the shell: its colours and type are variables set on .fo-shell.
      (root.querySelector('.fo-shell') ?? root).append(mediaRail);
    }
    mediaRailShown = RAIL_STEP;
    paintMediaRail();
    mediaRailBtn.setAttribute('aria-expanded', 'true');
    // A close that came in between (the list turned out empty) wins over the slide-in.
    requestAnimationFrame(() => { if (mediaRailBtn.getAttribute('aria-expanded') === 'true') mediaRail.classList.add('open'); });
    void refreshMediaRail();
  }
  function closeMediaRail() {
    mediaRail?.classList.remove('open');
    mediaRailBtn.setAttribute('aria-expanded', 'false');
  }
  mediaRailBtn.onclick = () => (mediaRailOpen() ? closeMediaRail() : openMediaRail());
  void refreshMediaRail();
  /** 03.12.2026 · 17:31, in the person's own time zone. */
  const pageStamp = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ' · ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  let pagesSeenSession = null;
  let pagesSeenCount = 0;
  /** All pages this session published, newest first: {id, title, share}. */
  let sessionPageList = [];
  let pageDocShare = null;
  let pageDocTitle = '';
  let pageDocId = '';
  /** The session the page above was looked up for. */
  let pageDocSession = null;
  /**
   * The pages the daemon lists for this session in the snapshot (planDocId /
   * planPageId / the newest design page): taken at once, so the links are
   * on screen the moment the session opens. `null` for a daemon that does not
   * list them yet: a lookup of the page list then still finds them.
   */
  function paintSessionPages(pages) {
    const id = state.sessionId;
    if (id === null || pages === undefined || pages === null) return;
    const doc = pages.find((p) => p.id === planDocIdOf(id));
    // Only the title can go stale here: the snapshot's pages are read BEFORE
    // the daemon's refreshSessionDoc catches the page up, so a legacy "Plan —
    // ..." title can reach a session whose records already carry the report.
    // The share link is the same either way (the token survives the rewrite),
    // so keep the link, take the newer title when the later lookup brings one.
    const docFresh = planDocSession === id && planDocShare !== null && doc !== undefined;
    planDocShare = doc === undefined ? (docFresh ? planDocShare : null) : doc.share;
    planDocIsReport = doc !== undefined
      ? String(doc.title ?? '').startsWith(REPORT_TITLE_PREFIX)
      : docFresh ? planDocIsReport : false;
    planDocIsProposal = doc !== undefined
      ? String(doc.title ?? '').startsWith(PROPOSAL_TITLE_PREFIX)
      : docFresh ? planDocIsProposal : false;
    planDocSession = id;
    const planPage = pages.find((p) => p.id === planPageIdOf(id));
    planPageShare = planPage === undefined ? null : planPage.share;
    planPageSession = id;
    const design = pages.find((p) => p.session === id && p.id !== planDocIdOf(id) && p.id !== planPageIdOf(id));
    pageDocShare = design === undefined ? null : design.share;
    pageDocTitle = design === undefined ? '' : String(design.title ?? '');
    pageDocId = design === undefined ? '' : String(design.id ?? '');
    pageDocSession = id;
    paintPlanActions();
  }
  function paintPlanActions() {
    const has = planDocShare !== null && state.sessionId !== null && planDocSession === state.sessionId;
    const hasPage = pageDocShare !== null && state.sessionId !== null && pageDocSession === state.sessionId;
    const hasPlan = planPageShare !== null && state.sessionId !== null && planPageSession === state.sessionId;
    const prompt = promptDoc();
    // pageDocSession: the list is the one looked up for THIS session, never the previous one's.
    const list = prompt || pageDocSession !== state.sessionId ? [] : sessionPageList;
    sideActions.hidden = !has && !hasPlan;
    // The report belongs with the plan it concludes: with a plan header on
    // screen the CSS leaves the report to that header's button. Without one
    // this is the only way to it (owner, 2026-11-29).
    sideDoc.hidden = !has && !prompt;
    sideDoc.dataset['report'] = planDocIsReport && !prompt ? 'yes' : 'no';
    sidePage.hidden = true; // replaced by the pinned list below
    // Newest first by the time of the last publish.
    const sorted = [...list].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    pagesEmpty.hidden = sorted.length > 0;
    pagesCount.hidden = sorted.length === 0;
    pagesCount.textContent = String(sorted.length);
    // Open Pages for a session that has pages, and again whenever one more arrives.
    if (pagesSeenSession !== state.sessionId) {
      pagesSeenSession = state.sessionId;
      mediaRailItems = [];
      void refreshMediaRail();
      setPlanTab(sorted.length > 0 ? 'pages' : 'plan');
    } else if (sorted.length > pagesSeenCount) setPlanTab('pages');
    pagesSeenCount = sorted.length;
    pagesList.replaceChildren(...sorted.map((pg) => {
      const a = document.createElement('a');
      a.className = 'fo-pg';
      a.href = pg.share;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = pg.title;
      const t = document.createElement('span');
      t.className = 'fo-pg-title';
      t.textContent = pg.title;
      const w = document.createElement('span');
      w.className = 'fo-pg-when';
      w.textContent = pageStamp(pg.updatedAt);
      a.append(t, w);
      a.onclick = (e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        if (previewHost.open(pg.share, pg.title || 'Page', 'page')) e.preventDefault();
      };
      if (pg.sel === null) return a;
      // A part of this page is marked for an edit: the badge opens the Pages
      // panel (web/pages-ui.js), where the instruction is typed and sent.
      const wrap = document.createElement('span');
      wrap.style.cssText = 'display:flex;align-items:center;gap:4px;min-width:0';
      const mark = document.createElement('button');
      mark.type = 'button';
      mark.textContent = '✎';
      mark.title = 'Marked part waits for an edit -- click to open Pages: ' + pg.sel.slice(0, 120);
      mark.setAttribute('aria-label', 'Marked part waits for an edit -- open Pages');
      mark.style.cssText = 'font:inherit;cursor:pointer;border:1px solid var(--fo-line, #3c3c3c);border-radius:var(--fo-r, 6px);background:transparent;color:inherit;padding:0 6px';
      mark.onclick = () => document.dispatchEvent(new CustomEvent('senka:open-pages'));
      wrap.append(a, mark);
      return wrap;
    }));
    sidePlan.hidden = !hasPlan;
    if (hasPlan) sidePlan.href = planPageShare;
    if (hasPage) {
      sidePage.href = pageDocShare;
      sidePage.title = pageDocTitle;
    }
    if (has || prompt) sideDoc.href = docShare();
    sideDoc.textContent = 'Open ' + planDocWord().toLowerCase();
    for (const report of sideScroll.querySelectorAll('[data-plan-report]')) {
      report.hidden = !(has && planDocIsReport);
    }
    // The steps below are a way into the same page (openPlanDoc): say so on hover.
    sideScroll.dataset['doc'] = has || prompt ? 'yes' : 'no';
    sideScroll.title = has || prompt ? 'Open the ' + planDocWord().toLowerCase() + ' page in Senka' : '';
    // Accepting only makes sense while plan mode holds the worker back.
    planAcceptBtn.hidden = !(has && state.planOnly === true);
    // Once accepted, the plan card in the log has nothing left to ask.
    if (state.planOnly !== true) log.querySelectorAll('.fo-plan-card').forEach((n) => n.remove());
  }
  // Otvori plan opens the page INSIDE Senka (owner, 2026-10-11: "da ne moramo
  // da izlazimo iz Senke"). Ctrl/middle click still opens the tab, and the
  // editor panel, which cannot frame it, keeps the link's own behaviour.
  sideDoc.onclick = (e) => {
    if (docShare() === null || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (previewHost.open(docShare(), planDocWord(), 'page')) e.preventDefault();
  };
  // The Plan page: inside Senka too, a modified click still opens the tab.
  sidePlan.onclick = (e) => {
    if (planPageShare === null || planPageSession !== state.sessionId || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (previewHost.open(planPageShare, 'Plan', 'page')) e.preventDefault();
  };
  // Same as the plan: inside Senka, a modified click still opens the tab.
  sidePage.onclick = (e) => {
    if (pageDocShare === null || pageDocSession !== state.sessionId || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (previewHost.open(pageDocShare, pageDocTitle || 'Page', 'page')) e.preventDefault();
  };
  /**
   * The plan is ALWAYS its page (owner, 2026-10-13: "hoću da mi plan uvek
   * bude taj open plan, strana pages, otvorena unutar Senke"): every way into
   * the plan -- the link at the top of the panel, the steps in the panel, the
   * plan card in the log -- opens the same Pages page in Senka's own preview.
   * A page the daemon has not looked up yet is asked for once more before
   * saying it is not there; `quiet` keeps a click on the steps from printing
   * that while the page is still being written.
   */
  async function openPlanDoc(quiet) {
    const id = state.sessionId;
    if (id === null) return;
    const failed = docShare() === null ? await loadPlanDoc() : null;
    // The person moved to another session meanwhile: nothing to say about this one.
    if (state.sessionId !== id) return;
    if (failed !== null) return void turn('trace', '', 'could not look up the plan page: ' + failed, 'fo-err');
    if (docShare() === null) {
      if (!quiet) turn('trace', '', 'the plan page is not written yet; try again in a moment', 'fo-err');
      return;
    }
    if (previewHost.open(docShare(), planDocWord(), 'page')) return;
    // A host that cannot frame a page (the editor panel) opens it its own way;
    // a webview there blocks window.open without a word.
    if (host.openExternal) await host.openExternal(new URL(docShare(), location.href).toString());
    else window.open(planDocShare, '_blank', 'noopener');
  }
  // The steps in the panel open the page too: the compact list is a glance,
  // the page is the plan. A link or button inside a card keeps its own click.
  sideScroll.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t instanceof Element) || t.closest('a, button, input, select, textarea') !== null) return;
    if (t.closest('.fo-side-card') === null) return;
    // Selecting a step's text to copy it is not a request to open the page.
    if (String(window.getSelection?.() ?? '') !== '') return;
    void openPlanDoc(true);
  });
  /** The session's Plan page, opened the way openPlanDoc opens the session page. */
  async function openPlanPage() {
    const id = state.sessionId;
    if (id === null) return;
    const have = () => planPageShare !== null && planPageSession === id;
    const failed = have() ? null : await loadPlanDoc();
    if (state.sessionId !== id) return;
    if (!have()) return void turn('trace', '', failed !== null ? 'could not look up the plan page: ' + failed : 'the plan page is not written yet; try again in a moment', 'fo-err');
    if (previewHost.open(planPageShare, 'Plan', 'page')) return;
    if (host.openExternal) await host.openExternal(new URL(planPageShare, location.href).toString());
    else window.open(planPageShare, '_blank', 'noopener');
  }
  /**
   * Look the session's page up. Returns why the lookup failed, or null when
   * it answered (with or without a page): a click that asked for the page
   * says THAT, rather than "not written yet" for a daemon that did not answer.
   */
  async function loadPlanDoc() {
    const id = state.sessionId;
    if (id === null) return null;
    let failed = null;
    // Fast path first: the session's report and plan page are two reads, so
    // their buttons show at once; the full list below (slow under load) only
    // adds the design page.
    try {
      const f = await host.api('/api/session/' + encodeURIComponent(id) + '/pages');
      if (state.sessionId === id) {
        const doc = (f.pages ?? []).find((p) => p.id === planDocIdOf(id));
        const plan = (f.pages ?? []).find((p) => p.id === planPageIdOf(id));
        if (doc !== undefined) {
          planDocShare = doc.share;
          planDocIsReport = String(doc.title ?? '').startsWith(REPORT_TITLE_PREFIX);
          planDocIsProposal = String(doc.title ?? '').startsWith(PROPOSAL_TITLE_PREFIX);
          planDocSession = id;
        }
        if (plan !== undefined) {
          planPageShare = plan.share;
          planPageSession = id;
        }
        paintPlanActions();
      }
    } catch (e) {
      console.warn('session pages lookup failed for ' + id + ': ' + String(e?.message ?? e));
    }
    try {
      const r = await host.api('/api/pages');
      if (state.sessionId !== id) return null;
      const page = (r.pages ?? []).find((p) => p.id === planDocIdOf(id));
      planDocShare = page === undefined ? null : page.share;
      planDocIsReport = page !== undefined && String(page.title ?? '').startsWith(REPORT_TITLE_PREFIX);
      planDocIsProposal = page !== undefined && String(page.title ?? '').startsWith(PROPOSAL_TITLE_PREFIX);
      planDocSession = id;
      const planPage = (r.pages ?? []).find((p) => p.id === planPageIdOf(id));
      planPageShare = planPage === undefined ? null : planPage.share;
      planPageSession = id;
      // The list is newest first, so the first match is the newest page.
      // Neither of the session's own pages (report, plan) is a design page.
      const design = (r.pages ?? []).find((p) => p.session === id && p.id !== planDocIdOf(id) && p.id !== planPageIdOf(id));
      pageDocShare = design === undefined ? null : design.share;
      pageDocTitle = design === undefined ? '' : String(design.title ?? '');
      pageDocId = design === undefined ? '' : String(design.id ?? '');
      pageDocSession = id;
      sessionPageList = (r.pages ?? [])
        .filter((p) => p.session === id && p.id !== planDocIdOf(id) && p.id !== planPageIdOf(id))
        .map((p) => ({ id: p.id, title: String(p.title ?? ''), share: p.share, updatedAt: String(p.updatedAt ?? ''), sel: p.selection != null ? String(p.selection.quote ?? '') : null }));
    } catch (e) {
      failed = String(e?.message ?? e);
      // A late failure for a session the person already left must not clear
      // the links of the one they are on now.
      if (state.sessionId !== id) return failed;
      // The link is a convenience: a failed background lookup leaves it
      // hidden, never an error on screen -- but a click gets the reason.
      planDocShare = null;
      planDocIsReport = false;
      planDocIsProposal = false;
      // The design page keeps its last good answer for this session: a
      // daemon restart or one failed GET must not take a working link away.
      console.warn('pages lookup failed for ' + id + ': ' + failed);
    }
    paintPlanActions();
    return failed;
  }
  /** A plan changed: look the page up again once the daemon has had time to write it. */
  function schedulePlanDoc() {
    clearTimeout(planDocTimer);
    planDocTimer = setTimeout(() => void loadPlanDoc(), 2200);
  }
  /**
   * A page was published: look the list up on a timer of its own. Not the
   * plan's, because forgetPlanDoc cancels that one at every new message -- a
   * message sent within the delay would otherwise lose the lookup.
   */
  let pageDocTimer = 0;
  function schedulePageDoc() {
    clearTimeout(pageDocTimer);
    pageDocTimer = setTimeout(() => void loadPlanDoc(), 1200);
  }
  function forgetPlanDoc() {
    clearTimeout(planDocTimer);
    planDocShare = null;
    planDocIsReport = false;
    planDocIsProposal = false;
    // The session's own pages are NOT forgotten here: clearPlans runs at every
    // new message, and the pages belong to the session, not to one turn. They
    // are tied to their session instead (planDocSession), so another session
    // never shows them.
    paintPlanActions();
  }
  // Accept = what the desktop already does in two steps: leave plan mode, then
  // tell the worker to go ahead. One button, so it works with a thumb.
  planAcceptBtn.onclick = async () => {
    const id = state.sessionId;
    if (id === null || state.busy) return;
    if (state.chatSession) {
      if (state.chatPlanAt) await send(false, 'sprovedi plan', state.chatPlanAt);
      return;
    }
    planAcceptBtn.disabled = true;
    try {
      const r = await host.api('/api/session/' + id + '/mode', { method: 'POST', body: JSON.stringify({ planOnly: false }) });
      if (r.planOnly === true) throw new Error('plan mode is still on');
      const text = 'Plan approved. Carry it out to the end.';
      // The approval still belongs to the session where it was clicked.
      if (state.sessionId !== id) {
        await host.api('/api/session/' + id + '/send', {
          method: 'POST',
          body: JSON.stringify({ text, detach: true }),
        });
        return;
      }
      state.planOnly = false;
      renderPlanMode();
      paintPlanActions();
      input.value = text;
      grow();
      await send();
    } catch (e) {
      turn('trace', '', 'could not accept the plan: ' + String(e), 'fo-err');
    } finally {
      planAcceptBtn.disabled = false;
    }
  };
  const input = $('[data-input]');
  const loginAlertBtn = $('[data-login-alert]');
  /**
   * The header's sign-in alert, from the daemon's loginAlerts: there for as
   * long as the outage, gone only when the daemon reports a real answer. A
   * click starts the recovery the System card offers for that model.
   */
  function renderLoginAlert(s) {
    if (!loginAlertBtn) return;
    const a = (s?.loginAlerts ?? [])[0];
    loginAlertBtn.hidden = !a;
    if (!a) return;
    const words = loginAlertText(a, tr);
    // One line in the header; every other outage is counted on it and spelled out in its title -- none is hidden behind the first.
    const more = (s.loginAlerts ?? []).slice(1);
    loginAlertBtn.textContent = more.length > 0 ? `${words.short} (+${more.length})` : words.short;
    loginAlertBtn.title = [words.long, ...more.map((x) => loginAlertText(x, tr).short)].join('\n');
    loginAlertBtn.dataset['kind'] = typeof a.expiresInDays === 'number' ? 'ends' : 'out';
    loginAlertBtn.onclick = () => {
      const pr = (s.all ?? []).find((p) => p.id === a.id);
      // A sign-in that still works but ends soon has no refusal to recover from: renewing it is the same sign-in on the server.
      const target = pr ? { ...pr, why: a.why, recoveryPlace: a.place } : null;
      const action = target ? providerRecovery(target) ?? (typeof a.expiresInDays === 'number' ? { account: 'hub', label: 'Renew server sign-in' } : null) : null;
      if (target && action) void beginRecovery(target, action);
    };
  }

  const updateBtn = $('[data-update]');
  /**
   * The header notice for a newer Senka, from the hourly GitHub check the
   * daemon already does (self-update.ts). Click runs the same /api/update as
   * Settings; once installed, the click reloads this window onto the new page.
   *
   * Also when the daemon now runs a different commit than the one this page
   * was loaded from: ship it moves the live folder and restarts Senka, but an
   * open window keeps its old app.js (2026-10-26: the red 100% overlay shipped,
   * a window open since the day before never drew it).
   */
  function renderUpdate(v) {
    if (!updateBtn) return;
    const sha = String(v?.running?.sha ?? '');
    const loaded = (updateBtn.dataset['loadedSha'] ||= sha);
    const stale = sha !== '' && sha !== loaded;
    const u = stale ? { state: 'installed', installed: { sha } } : v?.update ?? null;
    let text = '';
    let title = '';
    if (v?.updating) {
      text = 'Updating Senka…';
      title = `Updating ${v.updating}. Senka restarts by itself when nothing is running.`;
    } else if (u?.state === 'available') {
      text = 'New Senka version — update';
      title = `${u.behind} new change(s) on GitHub (${u.latest.sha}). Click to update; Senka restarts when nothing is running.`;
    } else if (u?.state === 'installed') {
      text = 'Senka updated — reload window';
      title = `Installed ${u.installed?.sha ?? 'the update'}. Click to reload this window onto it.`;
    }
    updateBtn.hidden = text === '';
    updateBtn.textContent = text;
    updateBtn.title = title;
    updateBtn.disabled = Boolean(v?.updating);
    updateBtn.dataset['state'] = v?.updating ? 'updating' : u?.state ?? '';
  }
  if (updateBtn) {
    updateBtn.onclick = async () => {
      if (updateBtn.dataset['state'] === 'installed') return location.reload();
      updateBtn.disabled = true;
      try {
        await host.api('/api/update', { method: 'POST' });
        updateBtn.textContent = 'Updating Senka…';
      } catch (e) {
        // The daemon's own words: "nothing to update: ..." or who may update.
        updateBtn.textContent = 'Update failed — hover for why';
        updateBtn.title = e instanceof Error ? e.message : String(e);
        updateBtn.disabled = false;
      }
    };
  }
  const where = $('[data-where]');
  const context = $('[data-context]');
  const contextTitle = $('[data-context-title]');
  const contextTask = $('[data-context-task]');
  const contextBranch = $('[data-context-branch]');

  /**
   * The header line for the CURRENT session: cost only.
   *
   * Neither the NAME nor the BRANCH live here any more. The name is shown
   * once, centred in the header -- a second copy on the left read as two
   * different facts about the same session. The branch is shown centred too,
   * as its own badge next to the task line (see renderContext); duplicating
   * it here produced two branch labels on one screen that could each lag the
   * other, since this line and the centred badge refresh on different
   * events -- exactly what the owner flagged from a live screenshot
   * (2026-10-01): "feat/route-mark" on the left, "fix/centered-session-
   * heading" in the centre badge, for the SAME session.
   *
   * Rebuilt from what the daemon last reported rather than from what this tab
   * did. A header showing a number this browser computed, while the daemon
   * holds another, is worse than no header -- it is read as fact.
   *
   * Hidden entirely when there is no session, rather than shown empty: an
   * empty slot in a header reads as something that failed to load.
   */
  function renderWhere() {
    const bits = [];
    // Tokens, not dollars (owner, 2026-10-01): most providers here are paid by
    // subscription, so a price reads $0 while real work is consumed. Tokens
    // are the one unit every model shares. Only once it is non-zero, and only
    // if it IS a number -- a NaN reaches the screen as the literal text "NaN".
    const tIn = Number.isFinite(state.sessionCost?.input) ? state.sessionCost.input : null;
    const tOut = Number.isFinite(state.sessionCost?.output) ? state.sessionCost.output : null;
    const spent = tIn !== null && tOut !== null ? tIn + tOut : null;
    if (spent !== null && spent > 0) bits.push(`${shortCount(spent)} tok`);

    if (bits.length === 0 || state.sessionId === null) {
      where.hidden = true;
      where.textContent = '';
      return;
    }

    where.hidden = false;
    where.replaceChildren();
    bits.forEach((b, i) => {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'fo-where-sep';
        sep.textContent = '·';
        sep.setAttribute('aria-hidden', 'true');
        where.append(sep);
      }
      const part = document.createElement('span');
      part.className = 'fo-where-part';
      part.textContent = b;
      where.append(part);
    });

    where.title =
      `${state.sessionTitle ?? 'this session'}` +
      (state.branch ? `\non branch ${state.branch}` : '\nnot in a git repository') +
      (spent !== null && spent > 0
        ? `\n${spent.toLocaleString()} tokens so far in THIS session` +
          `\n${tIn.toLocaleString()} in / ${tOut.toLocaleString()} out`
        : '');
  }
  /**
   * A short line for the header's centre: what is currently being asked.
   *
   * Same shape as the rail's derived title (session-title.ts's firstLine),
   * kept here rather than imported: this file may have no module graph at
   * all once it is inlined into the editor panel (see the file's own header
   * comment). The cap is shorter than a rail label because this sits beside
   * a name, not alone in a list row.
   */
  function shortTask(text) {
    const line = String(text ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
    const MAX = 70;
    if (line.length <= MAX) return line;
    const cut = line.slice(0, MAX);
    const space = cut.lastIndexOf(' ');
    return `${space > MAX / 2 ? cut.slice(0, space) : cut}…`.trim();
  }

  /**
   * The centre of the header: the session's name, and beside it what is
   * currently being asked -- NOT the session's stored/derived title again,
   * even though the two can start out as the same words. sessionTitle is
   * what the rail scans a session BY and stays fixed once set; sessionTask
   * is the latest request and moves with every message, so a long-running
   * session reads as "what is it doing right now" rather than repeating its
   * own name.
   *
   * Hidden with no session open, and while one is open but neither value is
   * known yet -- an empty centred box would read as a loading state that
   * never resolves.
   */
  /**
   * A short, EXPLAINED label for where this session's branch stands, read
   * for the badge beside the task description.
   *
   * A bare branch name says nothing to someone who does not already carry
   * this repository's conventions in their head -- "main" alone does not
   * say whether that is good news (nothing to do here) or bad news (work
   * should not be happening on it). Each case below answers the question a
   * glance is for: is this branch the integration branch already, does it
   * hold loose work, or is it finished and waiting to be merged.
   *
   * Reads the SAME facts the branch bar's pills already show (state.branchInfo,
   * through branchVerdict) rather than a second guess, so the badge and the
   * pills can never disagree about what is true right now.
   */
  function branchStatusText(st) {
    const b = st.branchInfo;
    if (st.sessionId === null || b === null) return null;
    if (b.branch === null) return null; // not a git repository
    // The daemon now sends one measured state line; use it when available.
    // It already says whether work is uncommitted, in development, on main,
    // or live in production, with warnings where needed.
    if (b.line && typeof b.line.text === 'string') {
      // Repositories at different stages: the warning colour, never a state's green.
      return { text: b.line.text, tone: b.line.warn ? 'dirty' : b.state === 'live' ? 'ready' : '', state: b.partial === true ? '' : b.state ?? '' };
    }
    // Fallback for older daemons that do not send `line` yet.
    const target = b.target ?? null;
    const dirty = typeof b.dirty === 'number' ? b.dirty : null;
    if (b.merged) return { text: `merged into ${b.merged.into}`, tone: 'ready' };
    if (target !== null && b.branch === target) return { text: `on ${target}`, tone: '' };
    if (dirty !== null && dirty > 0) {
      return { text: dirty === 1 ? '1 change, not committed' : `${dirty} changes, not committed`, tone: 'dirty' };
    }
    if (typeof b.ahead === 'number' && b.ahead > 0) return { text: `ready to merge into ${target ?? 'main'}`, tone: 'ready' };
    return { text: b.branch, tone: '' };
  }

  function renderContext() {
    // The stored task line (written by the worker through rename_session)
    // wins over the mechanical first-line cut: it was written by a reader
    // that understood the request, not by a string slice.
    const task = state.sessionTaskStored ?? state.sessionTask;
    if (state.sessionId === null || (!state.sessionTitle && !task)) {
      context.hidden = true;
      return;
    }
    context.hidden = false;
    contextTitle.hidden = !state.sessionTitle;
    contextTitle.textContent = state.sessionTitle ?? '';
    contextTask.hidden = !task;
    contextTask.textContent = task ?? '';
    const branchStatus = branchStatusText(state);
    contextBranch.hidden = branchStatus === null;
    contextBranch.textContent = branchStatus?.text ?? '';
    contextBranch.dataset['tone'] = branchStatus?.tone ?? '';
    contextBranch.dataset['state'] = branchStatus?.state ?? '';
    context.title = [state.sessionTitle, task, branchStatus?.text].filter(Boolean).join(' — ');
    renderLinkBar();
  }

  const form = $('[data-composer]');
  const modelSel = $('[data-model]');
  const modelIdSel = $('[data-model-id]');
  const effortSel = $('[data-effort]');
  const pickMenu = $('[data-menu="model"]');
  const pickPanel = $('[data-pick-panel]');
  /** The newest model list asked for: a slower answer for a vendor picked before it is dropped. */
  let modelIdsAsked = 0;
  const refreshModelIds = async () => {
    const mine = ++modelIdsAsked;
    const provider = modelSel.value;
    modelIdSel.replaceChildren();
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = 'Auto for this message';
    modelIdSel.append(auto);
    modelIdSel.disabled = provider !== '';
    if (provider === '') return;
    renderPick();
    try {
      const data = await host.api(`/api/providers/${encodeURIComponent(provider)}/models`);
      if (mine !== modelIdsAsked) return;
      for (const id of data.models ?? []) {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = id;
        modelIdSel.append(option);
      }
    } catch {
      // Auto remains available when this provider cannot list its models; the next pick asks again.
      if (mine === modelIdsAsked) listedFor = '';
    } finally {
      if (mine === modelIdsAsked) modelIdSel.disabled = false;
    }
  };
  /** Whose versions the list holds, and when it is filled. Asked once per vendor, so a repeat never empties it. */
  let listedFor = '';
  let listed = Promise.resolve();
  const listModelIds = () => {
    if (modelSel.value !== listedFor) {
      listedFor = modelSel.value;
      listed = refreshModelIds();
    }
    return listed;
  };
  /**
   * The model menu, drawn from the three selects. Redrawn only when its content changed: the
   * status poll rebuilds the selects every few seconds, and a row replaced under the pointer
   * would lose its hover and the keyboard its place.
   */
  let pickDrawn = '';
  const renderPick = () => {
    const vendor = (modelSel.selectedOptions[0]?.textContent ?? '').replace(/ [(—].*$/, '');
    $('[data-pick-name]').textContent = (modelIdSel.value || (modelSel.value === '' ? tr('Any model', 'Bilo koji model') : vendor))
      + (effortSel.value === '' ? '' : ` · ${effortSel.value}`);
    $('[data-pick-face]').dataset['on'] = modelSel.value === '' ? 'no' : 'yes';
    const groups = [{
      of: 'model', head: 'Model', rows: [...modelSel.options].map((o) => {
        if (o.value === '') return { value: '', name: tr('Any model', 'Bilo koji model'), note: tr('Senka picks the one that fits the task', 'Senka bira onaj koji odgovara zadatku') };
        // "Name — why it cannot be used" (refreshStatus); a ready one says which model it runs.
        const [name, why] = o.textContent.split(' — ');
        return { value: o.value, off: o.disabled, name, note: why ?? (state.status?.all ?? []).find((p) => p.id === o.value)?.model ?? '' };
      }),
    }];
    if (modelSel.value !== '') {
      groups.push({
        of: 'id', head: `${vendor}: ${tr('version', 'verzija')}`, wait: modelIdSel.disabled,
        rows: [...modelIdSel.options].map((o) => ({ value: o.value, name: o.value === '' ? tr('Auto for this message', 'Automatski za ovu poruku') : o.textContent })),
      });
    }
    if (modelIdSel.value !== '') {
      groups.push({ of: 'effort', head: tr('How long it thinks', 'Koliko dugo razmišlja'), rows: [...effortSel.options].map((o) => ({ value: o.value, name: o.textContent })) });
    }
    const picked = { model: modelSel.value, id: modelIdSel.value, effort: effortSel.value };
    const now = JSON.stringify([groups, picked]);
    if (now === pickDrawn) return;
    pickDrawn = now;
    const had = new Set([...pickPanel.children].map((g) => g.dataset['of']));
    const focused = pickPanel.contains(document.activeElement) ? { ...document.activeElement.dataset } : null;
    pickPanel.replaceChildren(...groups.map((g) => {
      const box = document.createElement('div');
      box.className = 'fo-pick-group';
      box.dataset['of'] = g.of;
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', g.head);
      // Only a group that was not there a moment ago slides in.
      if (had.size > 0 && !had.has(g.of)) box.classList.add('fo-pick-new');
      const head = document.createElement('div');
      head.className = 'fo-menu-head';
      head.textContent = g.head;
      box.append(head);
      for (const r of g.rows) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'fo-pick-row';
        row.dataset['pick'] = g.of;
        row.dataset['value'] = r.value;
        row.disabled = r.off === true;
        row.setAttribute('role', 'menuitemradio');
        row.setAttribute('aria-checked', String(picked[g.of] === r.value));
        const name = document.createElement('b');
        name.textContent = r.name;
        row.append(name);
        if (r.note) {
          const note = document.createElement('small');
          note.textContent = r.note;
          row.append(note);
        }
        box.append(row);
      }
      if (g.wait) {
        const wait = document.createElement('div');
        wait.className = 'fo-pick-wait';
        wait.textContent = tr('Reading the list…', 'Čitam spisak…');
        box.append(wait);
      }
      return box;
    }));
    if (focused) [...pickPanel.querySelectorAll('[data-pick]')].find((r) => r.dataset['pick'] === focused['pick'] && r.dataset['value'] === focused['value'])?.focus();
  };
  pickPanel.onclick = (ev) => {
    const row = ev.target.closest('[data-pick]');
    if (!row) return;
    if (row.getAttribute('aria-checked') === 'true') {
      pickMenu.open = false;
      return;
    }
    const sel = { model: modelSel, id: modelIdSel, effort: effortSel }[row.dataset['pick']];
    sel.value = row.dataset['value'];
    sel.dispatchEvent(new Event('change'));
    // Stays open while the choice offers another: a vendor its versions, a version how long it thinks.
    if (sel.value === '' || sel === effortSel) pickMenu.open = false;
  };
  const syncPick = () => {
    // Effort only makes sense for a named model; Auto returns to the class's own depth.
    if (modelIdSel.value === '') effortSel.value = '';
    renderPick();
  };
  renderPick();
  // The picker shows, and writes, the worker pinned to the open session (mode record `pick`).
  let pickTurn = 0;
  const applyPick = async (pick) => {
    const mine = ++pickTurn;
    state.pinned = pick ?? null;
    modelSel.value = pick?.provider ?? '';
    if (modelSel.value !== (pick?.provider ?? '')) modelSel.value = '';
    await listModelIds();
    // Another session was opened, or the person chose, while the list was on its way.
    if (mine !== pickTurn) return;
    modelIdSel.value = pick?.model ?? '';
    effortSel.value = pick?.model ? (pick.effort ?? '') : '';
    syncPick();
  };
  let picksSaving = 0;
  const savePick = () => {
    pickTurn++;
    if (state.sessionId === null) return;
    const pick =
      modelSel.value === ''
        ? null
        : { provider: modelSel.value, ...(modelIdSel.value ? { model: modelIdSel.value } : {}), ...(modelIdSel.value && effortSel.value ? { effort: effortSel.value } : {}) };
    state.pinned = pick;
    picksSaving++;
    host.api(`/api/session/${state.sessionId}/mode`, { method: 'POST', body: JSON.stringify({ pick }) }).catch((e) => turn('trace', '', `could not keep the model choice: ${String(e?.message ?? e)}`, 'fo-err')).finally(() => { picksSaving--; });
  };
  effortSel.onchange = () => {
    syncPick();
    savePick();
  };
  modelSel.onchange = () => {
    // A model this computer could use once its own subscription is signed in: choosing it starts that sign-in (local-signin.ts).
    const pr = (state.status?.all ?? []).find((p) => p.id === modelSel.value);
    const fix = pr && pr.state !== 'ready' ? providerRecovery(pr) : null;
    if (fix) {
      modelSel.value = '';
      void beginRecovery(pr, fix);
      return;
    }
    pickModel();
  };
  // Saved before the list arrives: later, the person may already be in another session.
  const pickModel = () => {
    const filled = listModelIds();
    modelIdSel.value = '';
    syncPick();
    savePick();
    void filled.then(renderPick);
  };
  modelIdSel.onchange = () => {
    syncPick();
    savePick();
  };
  const micBtn = $('[data-act="mic"]');
  const restartBtn = $('[data-act="restart"]');
  /** What a restart already planned is waiting for, from /api/status; null when none is. */
  let restartWaitingFor = null;
  const restartIdleTitle = () =>
    restartWaitingFor !== null && restartWaitingFor.length > 0
      ? `Restart waits for: ${restartWaitingFor.join(', ')} -- click twice to restart now`
      : 'Restart the daemon';
  const stopBtn = $('[data-act="stop"]');
  const sendBtn = $('[data-act="send"]');
  const btwBtn = $('[data-act="btw"]');
  const autoBtn = $('[data-act="auto"]');
  const proofBtn = $('[data-act="proof"]');
  const dot = $('.fo-dot');

  /**
   * Copy one switch's state onto the closed menu's face.
   *
   * The switches live inside a `<details>` now, so their own colour is only
   * visible once it is opened. Folding three buttons away must not fold away
   * the three answers, so the face mirrors `data-on` and the title.
   *
   * Read FROM the button rather than from `state`: the button is what the
   * three render functions already write to, so there is one source and the
   * face cannot drift from what the menu itself shows.
   */
  function syncMenuFace(btn) {
    const face = btn && root.querySelector(`[data-face="${btn.dataset['act']}"]`);
    if (!face) return;
    face.dataset['on'] = btn.dataset['on'] ?? 'no';
    face.title = btn.title;
  }
  let empty = $('[data-empty]');

  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 120;

  /**
   * The question being worked on, kept in sight -- as the owner described
   * 2026-10-05: while a message they wrote is scrolled out above the top of
   * the log, a copy of it folded to two lines stands at the top. Scrolling
   * down past the next one, that one takes the place; scrolling back up to a
   * message, it shows on its own spot and the copy above it is the one before
   * it. At the very top of the conversation nothing is pinned.
   *
   * One rule, derived from position, no memory of scroll direction: the
   * pinned copy is the last .fo-user whose box is completely above the log's
   * top edge -- pickPinnedUser, at the top of this file, where a test walks it
   * through a scroll. A message still on screen, even a sliver of it, is
   * never the pinned one.
   *
   * Read off the painted boxes, at most once a frame: when the log scrolls
   * (the reader, or pinLog following the tail while an answer arrives), when
   * the IntersectionObserver says a message crossed an edge for any other
   * reason, and when the list of messages changes. Never off the observer's
   * isIntersecting -- measured 2026-10-05, it read one frame behind a scroll.
   *
   * An overlay, not a row of the log: showing, hiding or swapping it moves no
   * layout, so it can neither nudge the tail-follow nor feed back into the
   * edge it is chosen against. Nothing the rule reads changes with its answer
   * either: which message runs unclamped (data-latest) is decided by order,
   * never by position. aria-hidden and pointer-events: none -- the original
   * stays the one copy a screen reader reads and a click reaches.
   */
  const pinnedUser = $('[data-pinned-user]');
  let pinnedUserOriginal = null;
  let pinnedUserObserver = null;
  /** The .fo-user elements as last listed, in document order. */
  let pinnedUsers = [];
  const pinnedCopies = new Map(); // .fo-user element -> its echo bubble, in document order
  let pinnedFrame = 0;

  /**
   * Whether each of your messages is longer than six lines (data-long, read by
   * the click handler and by app.css), measured from the laid-out words, never
   * guessed from a character count: 400 characters are one line in a wide
   * window and five on a phone. Read in a ResizeObserver, which reports after
   * layout -- the read costs no layout of its own -- and only for a message
   * that IS laid out: one off screen (`content-visibility`) is read when it
   * comes into view, not by laying out the whole log. Open or folded, the
   * words' scrollHeight is their full height, so the answer does not flip
   * with the click; a new window width re-wraps them and asks again.
   */
  let userLengthObserver = null;
  function measureUserLength(words) {
    const turnEl = words.closest('.fo-user');
    if (turnEl === null) return;
    const cs = getComputedStyle(words);
    const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.6 || 24;
    if (userMessageLong(words.scrollHeight, line)) turnEl.dataset['long'] = 'yes';
    else delete turnEl.dataset['long'];
  }

  /**
   * The log's scrollbar, as wide as it is drawn on this screen -- 10px here,
   * none on a phone or with overlay scrollbars. The pinned copy is inset by
   * it, so its column is the log's column (.fo-pinned-user in app.css).
   */
  let pinnedGutterPx = -1;
  function pinnedGutter() {
    const w = Math.max(0, log.offsetWidth - log.clientWidth);
    if (w === pinnedGutterPx) return;
    pinnedGutterPx = w;
    pinnedUser.style.setProperty('--fo-log-gutter', `${w}px`);
    $('[data-dock]')?.style.setProperty('--fo-log-gutter', `${w}px`);
  }

  function pinnedApply() {
    const users = [];
    for (const el of pinnedCopies.keys()) if (el.isConnected) users.push(el);
    const top = log.getBoundingClientRect().top;
    const i = pickPinnedUser(users.map((el) => el.getBoundingClientRect().bottom), top);
    const pick = i === -1 ? null : users[i];
    // Every time, not only on a change of message: the scrollbar comes and
    // goes as the log grows past one screen, and the copy's column follows it.
    pinnedGutter();
    if (pick === pinnedUserOriginal) return;
    pinnedUserOriginal = pick;
    if (pick === null) {
      pinnedUser.hidden = true;
      pinnedUser.replaceChildren();
      return;
    }
    pinnedUser.replaceChildren(pinnedCopies.get(pick));
    pinnedUser.hidden = false;
  }

  /** Once a frame, however many scroll events and changes ask for it. */
  function pinnedSoon() {
    if (typeof requestAnimationFrame !== 'function') return void pinnedApply();
    if (pinnedFrame !== 0) return;
    pinnedFrame = requestAnimationFrame(() => {
      pinnedFrame = 0;
      pinnedApply();
      syncToBottom();
    });
  }

  /** The round arrow over the composer: there only while the newest line is out of sight. */
  function syncToBottom() {
    $('[data-act="to-bottom"]').toggleAttribute('data-show', log.scrollHeight - log.scrollTop - log.clientHeight > 240);
  }

  function syncPinnedUser() {
    const users = [...log.querySelectorAll(':scope > .fo-user')];
    // Most changes to the log are an answer arriving: the same questions, so
    // nothing to remake -- only the positions to read again.
    const same = users.length === pinnedUsers.length && users.every((u, k) => u === pinnedUsers[k]);
    if (!same) {
      pinnedUsers = users;
      pinnedUserObserver?.disconnect();
      pinnedUserObserver = null;
      if (typeof IntersectionObserver === 'function') {
        // It says WHEN to read -- a message crossed an edge, whatever moved
        // it; the boxes say what (pinnedApply).
        pinnedUserObserver = new IntersectionObserver(() => pinnedApply(), { root: log, threshold: 0 });
        for (const u of users) pinnedUserObserver.observe(u);
      }
      // And how long each one is, read as it is laid out (measureUserLength).
      userLengthObserver?.disconnect();
      userLengthObserver = null;
      if (typeof ResizeObserver === 'function') {
        userLengthObserver = new ResizeObserver((entries) => {
          for (const en of entries) measureUserLength(en.target);
        });
        for (const u of users) {
          const words = u.querySelector('.fo-user-text');
          if (words !== null) userLengthObserver.observe(words);
        }
      }
      // The latest message -- the question the work is about -- runs at its
      // full height (app.css, .fo-user[data-latest]); older ones keep the
      // six-line clamp.
      users.forEach((u, k) => {
        if (k === users.length - 1) u.dataset['latest'] = 'yes';
        else delete u.dataset['latest'];
      });
      // (Re)make a copy per .fo-user: the words only, no copy button or images.
      // A message of pictures alone has no words to echo and is passed over.
      pinnedCopies.clear();
      for (const u of users) {
        const source = u.querySelector('.fo-bubble')?.cloneNode(true);
        if (!source) continue;
        for (const extra of source.querySelectorAll('.fo-copy, .fo-shots')) extra.remove();
        const text = (source.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text === '') continue;
        const bubble = document.createElement('div');
        bubble.className = 'fo-bubble';
        const words = document.createElement('div');
        words.className = 'fo-pinned-text';
        words.textContent = text;
        bubble.append(words);
        pinnedCopies.set(u, bubble);
      }
    }
    // On the next frame, not now: this runs while the log is being drawn --
    // a replay appends hundreds of turns -- and a box read here would lay out
    // the whole log once per batch, the cost `replaying` exists to avoid.
    pinnedSoon();
  }

  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncPinnedUser).observe(log, { childList: true });
  }
  log.addEventListener('scroll', pinnedSoon, { passive: true });
  syncPinnedUser();

  /**
   * Pin the log to its tail, right now.
   *
   * Never a plain `log.scrollTop = ...` at a call site: the log scrolls
   * smoothly for the reader (`scroll-behavior: smooth` in the CSS), so a bare
   * assignment is a SMOOTH scroll -- and a smooth scroll composed over turns
   * laid out at their estimated height (`content-visibility: auto`) never
   * lands. Measured live 2026-09-27 through CDP on a session with synthetic
   * turns: after `log.scrollTop = 4000` with smooth behavior active,
   * scrollTop read back 0 immediately and forever; the same write with
   * `scrollBehavior = 'auto'` read back 4000 at once. The app's follow-the-
   * tail was silently doing nothing, so new work drew below the viewport and
   * the reader wheeling up and down never saw the view snap anywhere --
   * reported as "the header is gone and scrolling behaves strangely".
   */
  const pinLog = () => {
    log.style.scrollBehavior = 'auto';
    log.scrollTop = log.scrollHeight;
    log.style.scrollBehavior = '';
  };

  /**
   * Nothing pins a sent message to the top of the log any more. From
   * 2026-10-13 to 2026-10-15 it went there, with the room under it kept blank
   * for the answer (a bottom padding the log grew by) -- and on a tall screen
   * that blank was most of the screen: "stalno je prazna sredina ... ceo ekran
   * je prazan" (owner, 2026-10-15). Sending now follows the tail like every
   * other turn: the screen stays full of what came before, the new work grows
   * at the bottom, and the pinned copy at the top (.fo-pinned-user) still
   * says what was asked once the message itself has scrolled away.
   */

  /**
   * How tall an open work card may be: the log's own height, less its padding
   * and the card's margin -- so an opened card fills the conversation and fits
   * in it whole (`--fo-log-room` in app.css; revealCard scrolls it in). It was
   * `70vh` of the WINDOW, taller than the log under the header and composer:
   * opened, the card's bottom sat below the fold. Kept current as the window
   * or the composer resizes the log.
   */
  if (typeof ResizeObserver === 'function') {
    // The dock floats over the log, so the log keeps its height as bottom padding.
    const dockEl = $('[data-dock]');
    if (dockEl) {
      new ResizeObserver(() => {
        log.style.setProperty('--fo-dock-h', `${Math.ceil(dockEl.offsetHeight)}px`);
      }).observe(dockEl);
    }
    new ResizeObserver(() => {
      const cs = getComputedStyle(log);
      const room = log.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 6;
      log.style.setProperty('--fo-log-room', `${Math.max(160, Math.floor(room))}px`);
      // A resized log re-wraps every message: the pinned one is read again.
      pinnedSoon();
    }).observe(log);
  }

  /**
   * True while `openSession` replays a stored transcript.
   *
   * `atBottom` reads `scrollHeight`, which forces the browser to lay out the
   * whole log -- and during a replay every `turn` has just appended to it, so
   * each read is a full layout of everything drawn so far. Measured 2026-09-24:
   * a 937-record session held the main thread for 9.4 s and a 1121-record one
   * for 9.6 s, 6 s of it inside `atBottom` alone. The whole tab froze and the
   * click looked like it did nothing.
   *
   * A replay has no reader to follow and nothing to pull away from, so while
   * it runs nothing is measured and nothing scrolls; `openSession` scrolls
   * once, after the last record.
   */
  let replaying = false;

  /** Bumped by every `openSession`; an open that finds it moved on is stale. */
  let openSeq = 0;
  const setRail = (open) => {
    shell.dataset['rail'] = open ? 'open' : 'closed';
    // The phone's plan sheet is full width, so the two never share the screen.
    if (open && shell.dataset['sheet'] === 'open') setSheet(false);
  };

  /**
   * The width at which the rail stops being an overlay and becomes a column.
   *
   * The same literal as the `@media (min-width: 720px)` block in app.css, and
   * it has to stay the same: one of them decides how the rail LOOKS and the
   * other decides whether choosing a session closes it, and a page where
   * those two disagree either hides the list you are reading or leaves a
   * scrim over the conversation.
   */
  const RAIL_DOCK_QUERY = '(min-width: 720px)';

  // Open on load wherever it docks beside the conversation -- the owner's
  // default, 2026-09-24. Below the breakpoint it would cover the conversation,
  // so a phone still opens on the conversation. Set here, synchronously in
  // mount, so the page never paints closed first.
  setRail(window.matchMedia(RAIL_DOCK_QUERY).matches);

  /**
   * FNV-1a, for turning a name into a stable picture.
   *
   * The same four lines as `fingerprintOf` in src/hooks.ts -- copied, not
   * imported, because this file may have no imports at all (it is inlined
   * into the editor panel, where a module graph does not exist). The two are
   * not required to agree about anything; they only happen to need the same
   * cheap, deterministic hash.
   */
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }

  /**
   * An avatar for someone who never set one.
   *
   * A 5x5 grid whose left three columns come from the hash and are mirrored
   * to the right, which is what makes these read as a FACE rather than as
   * noise, and one hue, also from the hash. The same name always draws the
   * same picture, so it becomes recognisable rather than decorative.
   *
   * Built as real SVG elements, not a `data:` URI and not styled cells: the
   * editor panel's CSP allows neither a per-person image fetch nor inline
   * `style`, while a `fill` attribute on a `<rect>` is presentation, not
   * style, and passes untouched.
   */
  /**
   * The mark for one person: their picture, or the drawing.
   *
   * `dataUri` is exactly what the daemon sent -- a `data:` URI, never a URL and
   * never a blob:. The editor webview's CSP is
   * `img-src ${webview.cspSource} data:` (measured 2026-09-21 in
   * extension/src/extension.ts), so a URL pointing at the daemon renders in
   * Electron and the browser and is REFUSED in the panel. `blob:` fails the
   * same way: it is listed for `media-src` there, not for `img-src`.
   *
   * The `onerror` swap is not decoration. A picture whose bytes went missing
   * would otherwise leave a broken-image box where a face belongs, and the
   * drawing is a better answer than a torn icon.
   */
  function markFor(dataUri, name) {
    if (typeof dataUri !== 'string' || !dataUri.startsWith('data:image/')) return identiconSvg(name);
    const img = document.createElement('img');
    img.className = 'fo-me-pic';
    img.alt = '';
    img.src = dataUri;
    img.onerror = () => {
      const mark = img.parentNode;
      if (mark) mark.replaceChildren(identiconSvg(name));
    };
    return img;
  }

  function identiconSvg(name) {
    const h = fnv1a(name || '?');
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 5 5');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    // Decorative: the name is right beside it, and a screen reader announcing
    // a hash would be noise.
    svg.setAttribute('aria-hidden', 'true');

    const fill = `hsl(${h % 360} 55% 52%)`;
    for (let col = 0; col < 3; col++) {
      for (let row = 0; row < 5; row++) {
        // One bit per cell of the left half, 15 in all.
        if (!((h >>> (col * 5 + row)) & 1)) continue;
        for (const x of col === 2 ? [2] : [col, 4 - col]) {
          const cell = document.createElementNS(NS, 'rect');
          cell.setAttribute('x', String(x));
          cell.setAttribute('y', String(row));
          cell.setAttribute('width', '1');
          cell.setAttribute('height', '1');
          cell.setAttribute('fill', fill);
          svg.append(cell);
        }
      }
    }
    return svg;
  }

  /**
   * Close the rail only where it is covering something.
   *
   * Docked, the rail is beside the conversation: opening a session is the
   * reason the list exists and closing it afterwards takes away the thing
   * that was just used. Narrow, it is over the conversation and has to go.
   */
  const closeRailIfOverlay = () => {
    if (!window.matchMedia(RAIL_DOCK_QUERY).matches) setRail(false);
  };

  /** The turns a person reads and may want to take elsewhere: theirs, the answer, the result. */
  const COPYABLE = new Set(['user', 'assistant', 'outcome']);

  /**
   * Put `text` on the clipboard; true when it got there.
   *
   * The clipboard API is refused outside a secure context, and this daemon is
   * reached over plain http from other machines. The old textarea route still
   * works there, so it is the fallback rather than giving up.
   */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      console.warn('[copy] clipboard API refused, using the textarea fallback', err);
      // The fallback moves focus; the composer gets it back afterwards.
      const had = document.activeElement;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
      document.body.append(ta);
      ta.focus();
      ta.setSelectionRange(0, text.length);
      let ok = false;
      try {
        // execCommand says the command ran, not that anything was selected --
        // an empty selection would report success and paste nothing.
        ok = ta.selectionEnd - ta.selectionStart === text.length && document.execCommand('copy');
      } catch (err2) {
        console.warn('[copy] textarea fallback failed', err2);
        ok = false;
      }
      ta.remove();
      if (had instanceof HTMLElement) had.focus({ preventScroll: true });
      return ok;
    }
  }

  /**
   * The copy button in a message's corner.
   *
   * It copies the text exactly as it arrived -- not what is drawn, so a path
   * turned into a link, a folded bubble or the button itself changes nothing.
   * A failure says so on the button: a copy that silently did not happen is
   * found out only when the paste comes up empty somewhere else.
   */
  function copyButton(text) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fo-copy';
    btn.title = 'Copy';
    btn.setAttribute('aria-label', 'Copy message');
    let reset = 0;
    btn.onclick = async (ev) => {
      // A folded bubble unfolds on click; copying is not asking to read it.
      ev.stopPropagation();
      const ok = await copyText(text);
      btn.dataset['state'] = ok ? 'done' : 'failed';
      btn.title = ok ? 'Copied' : 'Could not copy — select the text and copy it by hand';
      btn.setAttribute('aria-label', ok ? 'Copied' : 'Could not copy');
      clearTimeout(reset);
      reset = setTimeout(() => {
        delete btn.dataset['state'];
        btn.title = 'Copy';
        btn.setAttribute('aria-label', 'Copy message');
      }, ok ? 1400 : 3000);
    };
    return btn;
  }

  /**
   * Tokens reported before a task had its card, per place it will appear.
   *
   * A model's first step reports its usage before it has called any tool, so
   * there is no card yet to count it on. Held here and handed to the card when
   * it is made; a new user turn throws it away.
   */
  let pendingOut = new WeakMap();

  /** The words each prose block was drawn from, so an answer can be rebuilt from them. */
  const proseText = new WeakMap();
  /** Who starts a turn that is part of the owner's task, not a new question. */
  const SYSTEM_BY = new Set(['supervisor', 'auto-commit']);
  /** Set while such a turn runs: its outcome is folded into the task, not drawn as a new answer. */
  let systemTurn = null;
  /** Marks an ask_owner report (owner-tools.ts ASK_CARD_MARK). */
  const ASK_MARK = '<!-- senka:ask -->';

  /** The record time a replay is drawing, so a reopened card shows how long the work took. */
  let replayAt = null;
  /**
   * The route strip of the task in progress (routeStrip). Reset by every new
   * message, so a supervisor's word can only land on the strip of ITS task --
   * never on an earlier task's when this one has no strip (an older daemon, a
   * failed save).
   */
  let currentStrip = null;

  /** How many delegated sub-tasks are running; their tokens reach no `usage` event. */
  let delegating = 0;

  function traceTime() {
    return replaying && replayAt !== null ? Date.parse(replayAt) : Date.now();
  }

  /**
   * Older answers show only their header and first lines; a click opens any of
   * them again (owner, 2026-12-05, left to Senka: "kako misliš da je
   * najbolje"). Nothing is removed, only hidden by CSS ([data-fold]). An answer
   * whose approval still waits stays open: its button must not be buried.
   */
  function foldOlderTurns(target) {
    for (const el of target.querySelectorAll(':scope > .fo-outcome:not([data-fold], [data-prod-line])')) {
      if (el.querySelector('[data-approval] button:not(:disabled)') !== null) continue;
      el.dataset['fold'] = 'closed';
      const head = el.querySelector(':scope > .fo-who');
      if (head === null) continue;
      head.tabIndex = 0;
      head.setAttribute('role', 'button');
      head.setAttribute('aria-expanded', 'false');
      const toggle = () => {
        el.dataset['fold'] = el.dataset['fold'] === 'closed' ? 'open' : 'closed';
        head.setAttribute('aria-expanded', String(el.dataset['fold'] === 'open'));
      };
      head.onclick = toggle;
      head.onkeydown = (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); } };
      // A closed answer opens with a click anywhere on what still shows.
      el.querySelector(':scope > .fo-bubble')?.addEventListener('click', () => { if (el.dataset['fold'] === 'closed') toggle(); });
    }
  }

  /**
   * The work card of the task in progress in `target`, or null.
   *
   * Walks back from the end over what a task writes between its tool steps --
   * the model's narration and its plan -- and stops at anything else. A user
   * turn, an outcome or a fan-out block means the last card belongs to an
   * earlier task.
   */
  function taskCard(target) {
    // One card per question (owner, 2026-09-28: "jedan segment za rad, jedan
    // sa odgovorom"). Everything since the last user message -- narration,
    // an answer a fix round replaced, an error line, a supervisor's word --
    // belongs to that question's one card. Only a user message ends it.
    for (let n = target.lastElementChild; n !== null; n = n.previousElementSibling) {
      if (n.classList.contains('fo-work-card')) return n;
      if (n.classList.contains('fo-user') || n.classList.contains('fo-run')) return null;
    }
    return null;
  }

  /**
   * Move what a task wrote after its card INTO the card: narration, and any
   * answer box a later round replaced. Plans and the working dots stay where
   * they are. Returns the card's body.
   */
  function foldIntoCard(card) {
    const body = card.querySelector('.fo-work-body');
    for (let n = card.nextElementSibling; n !== null; ) {
      const next = n.nextElementSibling;
      // Prose only. An earlier ANSWER is folded by drawAnswer, and only once a
      // newer answer has succeeded: a fix round that fails must not bury the
      // good answer under its failure.
      if (n.classList.contains('fo-assistant')) {
        n.classList.add('fo-folded');
        // Words between steps are clamped like the steps: a long one was the
        // tallest thing left in an open card (560 px, measured 2026-10-01).
        const words = n.querySelector('.fo-bubble');
        if (words !== null) clampIfTall(words, words.textContent);
        // An old answer's compass belongs to the answer that replaces it.
        for (const c of n.querySelectorAll('.fo-flow, .fo-compass')) c.remove();
        body.append(n);
      }
      n = next;
    }
    return body;
  }

  /**
   * Move a work card without losing where its body is scrolled.
   *
   * A DOM move is a remove and an insert, and the browser drops the scroll
   * position of every box it re-inserts -- measured in Edge 2026-10-01: a body
   * at 200 read 0 after `append`, one pinned to its tail at 800 read 0 too. So
   * the position is read before and put back after: where the reader was, if
   * they scrolled up (followByReader), otherwise the tail. Not during a
   * replay: nobody has scrolled yet, and the read would be a layout per record.
   */
  function moveCard(card, move) {
    const body = card.querySelector('.fo-work-body');
    if (replaying || body === null) return void move();
    const top = body.scrollTop;
    move();
    body.scrollTop = body.dataset['follow'] === 'no' ? top : body.scrollHeight;
  }

  /**
   * Bring an opened work card wholly into the log's view, header first.
   *
   * An open card is at most the log's height (`--fo-log-room`), so it always
   * fits; this only scrolls the log by what is cut off -- the owner's rule,
   * 2026-10-01: opening a section must never leave him scrolling the
   * conversation to see the rest of it. Instant, like every scroll of the log:
   * a smooth one composed over `content-visibility` estimates never lands.
   */
  function revealCard(card) {
    const view = log.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const pad = 8;
    let by = 0;
    if (box.bottom > view.bottom - pad) by = box.bottom - view.bottom + pad;
    if (box.top - by < view.top + pad) by = box.top - view.top - pad;
    if (by === 0) return;
    log.style.scrollBehavior = 'auto';
    log.scrollTop += by;
    log.style.scrollBehavior = '';
  }

  /** 950 · 4.2k · 1.3M -- how the Claude Code terminal writes a token count. */
  function shortCount(n) {
    if (!Number.isFinite(n)) return '?';
    if (n < 1000) return String(n);
    if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
    return `${(n / 1_000_000).toFixed(1)}M`;
  }

  /** 42s · 3m 07s · 1h 12m */
  function shortSpan(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
  }

  /**
   * The card's header: "Working… 1m 23s · ↓ 4.2k tokens", or "Worked …" once
   * it stopped.
   *
   * Replaced a step count ("work trace · 6 steps"), which the owner never saw
   * in any other tool and could not read (2026-09-25). Time and tokens are
   * what the Claude Code terminal shows while it works. A figure that is not
   * known is left out, never shown as zero: a reopened session has no token
   * counts, because they are not stored.
   */
  function paintCard(card) {
    // Live only if THIS working period marked it (liveCards) and the view is
    // still working. The class alone is not enough: working(false) clears it
    // only on cards attached to the page, so a card that came back from the
    // view cache, or was marked by a step that arrived after the answer, kept
    // it -- and its clock ran on Date.now(). Measured 2026-10-02: a 23-minute
    // turn read "5h" five hours later.
    const live = liveCards.has(card) && state.busy === true;
    if (!live && card.classList.contains('fo-active')) card.classList.remove('fo-active');
    const label = card.querySelector('.fo-work-label');
    if (label) label.textContent = live ? 'Working…' : 'Worked';
    const stats = card.querySelector('.fo-work-steps');
    if (!stats) return;
    const bits = [];
    // WHO worked, in order, and how it ended when it did not end done. Until
    // 2026-10-01 the name lived only on the transient "X working" line, so a
    // finished card read "Worked 38m" over three providers and a stall, and
    // never said whose work it was.
    const workers = cardWorkers(card);
    const ended = card.dataset['status'];
    if (workers.length > 0) bits.push(workers.join(' → ') + (ended && ended !== 'done' ? ` · ${ended}` : ''));
    const start = Number(card.dataset['start']);
    const end = live ? Date.now() : Number(card.dataset['end']);
    if (Number.isFinite(start) && Number.isFinite(end) && end - start >= 1000) bits.push(shortSpan(end - start));
    const out = Number(card.dataset['out']);
    if (Number.isFinite(out) && out > 0) bits.push(`↓ ${shortCount(out)} tokens`);
    stats.textContent = bits.length > 0 ? ` ${bits.join(' · ')}` : '';
  }

  /** Who worked on the task in progress before its card existed; moved onto the card when it is made. */
  let pendingWorkers = [];
  /** Provider id -> the name the daemon gave it, learned from route and handoff events. */
  const workerLabels = new Map();

  function cardWorkers(card) {
    try {
      const list = JSON.parse(card.dataset['workers'] ?? '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  /**
   * Add a worker to the task's chain ("Claude → GPT → Gemini"), or hold it
   * until the task has a card. The same name twice in a row is one link: a
   * worker's second step is not a second worker.
   */
  function noteCardWorker(id, label) {
    if (typeof id !== 'string' || id === '') return;
    if (typeof label === 'string' && label !== '') workerLabels.set(id, label);
    const name = workerLabels.get(id) ?? id;
    const card = taskCard(log);
    const list = card === null ? pendingWorkers : cardWorkers(card);
    if (list[list.length - 1] !== name) list.push(name);
    if (card === null) return;
    card.dataset['workers'] = JSON.stringify(list);
    paintCard(card);
  }

  /**
   * Outcome "providers" that are not a worker: daemon notes, the owner's own
   * accept, "-" (no provider finished, interrupted) and a fan-out's summary.
   * Never a link in the chain -- "Claude → owner" names nobody who worked.
   */
  const NOT_A_WORKER = new Set(['auto-commit', 'auto-merge', 'merge', 'supervisor', '-', 'owner', 'fanout', 'scatter', 'consensus']);

  /**
   * An outcome on the task's card: its worker joins the chain, and -- unless
   * it is a commit turn's -- its status is how the task ended. Live and
   * replay both call this, so a reload draws the same header.
   */
  function noteOutcomeOnCard(e) {
    if (laneFor(e.provider) !== null || NOT_A_WORKER.has(e.provider) || e.status === 'accepted') return;
    noteCardWorker(e.provider);
    if (systemTurn !== 'auto-commit') {
      noteCardEnd(e.asked === true ? 'asked' : e.status);
      if (e.status !== 'done') closePlans(e.status);
      // "done" with steps still open (agent-loop.ts openSteps) is not a list
      // someone is still working through either: said at its head, so the
      // panel never reads as in progress beside a finished answer.
      else if (Array.isArray(e.openSteps) && e.openSteps.length > 0) closePlans('done', 'answered with steps still open');
    }
  }

  /** How the task's run ended, on its card -- only a run that did not end done says it. */
  function noteCardEnd(status) {
    const card = taskCard(log);
    if (card === null || typeof status !== 'string') return;
    card.dataset['status'] = status;
    paintCard(card);
  }

  /** Output tokens onto the task's card, or held until it has one. */
  function countTokens(target, out) {
    if (!Number.isFinite(out) || out <= 0) return;
    const card = taskCard(target);
    if (card === null) {
      pendingOut.set(target, (pendingOut.get(target) ?? 0) + out);
      return;
    }
    card.dataset['out'] = String((Number(card.dataset['out']) || 0) + out);
    paintCard(card);
  }

  /** The seconds on a working card move once a second, like the terminal's. */
  let cardClock = 0;
  /** The tool call still waiting for its answer, live only: { session, name, since, callId }. */
  let openCall = null;

  /**
   * The cards THIS working period marked live -- one per lane in a fan-out,
   * so a set. Emptied by working(false). paintCard trusts membership here,
   * never the `fo-active` class: a card that kept the class from an earlier
   * period (left in the view cache, or marked after its answer) would otherwise
   * run on Date.now() from its old start, even while a NEW turn is working.
   */
  const liveCards = new Set();

  /**
   * One turn in the conversation.
   *
   * `into` names where it goes. It defaults to the log, so every existing call
   * is unchanged; during a parallel run the caller passes that worker's lane
   * instead, which is the whole of the grouping mechanism. Anything with no
   * worker keeps landing in the log, where it belongs.
   */
  function turn(kind, who, text, extra = '', into = null, images = null, absorb = false, existing = null) {
    empty?.remove();
    empty = null;
    const stick = !replaying && atBottom();
    const target = into ?? log;

    // Temporarily remove the standalone working indicator so it stays at the very bottom
    const workingIndicator = target.querySelector(':scope > [data-working]');
    if (workingIndicator) workingIndicator.remove();

    // A new question starts a new task: token counts that arrived before its
    // first card belong to it, not to the one before.
    if (kind === 'user') {
      pendingOut = new WeakMap();
      pendingWorkers = [];
      delegating = 0;
      // The previous task is over: its strip is settled and no longer current.
      // Guarded like renderDesktop: one-work-card.test.ts runs turn() on its
      // own, where the rest of the page does not exist.
      if (typeof settleStrip === 'function') settleStrip();
      // And so are its plans. The replay cleared them on every user record,
      // but a message sent from this tab never did: the next task ran under
      // the last one's list -- "stopped (failed) · 0 of 4" beside a turn that
      // was working fine (2026-10-01).
      if (typeof clearPlans === 'function') clearPlans();
      // And someone is on it from this moment, before any plan exists: the
      // panel's head says so now, not when the first plan lands. Guarded for
      // the same test as clearPlans. A message sent while the supervisor
      // reads joins the running turn: the head keeps saying REVIEW (soft).
      if (typeof phaseStart === 'function') phaseStart(typeof phaseReviewing === 'function' && phaseReviewing());
      // Older answers fold to their header the moment a new question starts.
      if (typeof foldOlderTurns === 'function' && FOLD_OLDER_TURNS) foldOlderTurns(target);
    }

    let acts = [];
    let tables = [];
    if ((kind === 'outcome' || kind === 'assistant') && typeof answerTables === 'function') {
      const t = answerTables(text);
      text = t.text;
      tables = t.tables;
    }
    // Guarded: one-work-card.test.ts runs turn() alone, without the rest of the page.
    if ((kind === 'outcome' || kind === 'assistant') && typeof actionButtons === 'function') {
      const r = actionButtons(text);
      text = r.text.trimEnd();
      acts = r.buttons;
    }
    // An older offer is stale the moment the owner speaks (also on replay).
    if (kind === 'user') for (const o of log.querySelectorAll('[data-action-btn]')) o.disabled = true;

    let el;
    if (kind === 'trace') {
      // "Working" and the moving dots are a claim that something is running.
      // Made only while this view's session actually is -- a replayed trace
      // or any card written while idle reads "Worked" and sits still.
      const live = state.busy === true;
      const at = traceTime();
      let card = taskCard(target);

      // A commit turn works AFTER the answer: its steps join the card, and the
      // answer stays where it is (measured 2026-09-28: the commit's steps
      // folded the answer away and left the question with none).
      if (card !== null && absorb === true && systemTurn !== 'auto-commit') {
        // One task, one card (owner's rule, 2026-09-25: "sve ide jedna
        // kartica"). A tool step after narration proves it was not the final
        // word, so it moves into the card, in order, and the card comes back
        // to the bottom. An earlier answer stays out until a newer one
        // succeeds (drawAnswer).
        foldIntoCard(card);
        // Moved only when something now sits under it: see moveCard. Made on
        // every step, the move threw a reader of an open card back to the
        // first line of the task each time a new line arrived.
        if (target.lastElementChild !== card) moveCard(card, () => target.append(card));
      }
      // Anything else -- the answer to `done`, a supervisor's verdict, an
      // error, a fallback line -- goes INTO the same card and moves nothing:
      // prose after the card may be the answer, and it stays in view. Until
      // 2026-09-28 such a line opened a second card, and the owner read the
      // stack as several answers.

      if (card !== null && live) {
        card.classList.add('fo-active');
        liveCards.add(card);
      }

      if (card === null) {
        card = document.createElement('div');
        card.className = live ? 'fo-work-card fo-active' : 'fo-work-card';
        if (live) liveCards.add(card);
        card.dataset['start'] = String(at);
        card.dataset['out'] = String(pendingOut.get(target) ?? 0);
        pendingOut.delete(target);
        if (target === log && pendingWorkers.length > 0) {
          card.dataset['workers'] = JSON.stringify(pendingWorkers);
          pendingWorkers = [];
        }

        /**
         * Four lines of the tail in the flow; a click opens it all and a
         * second click folds it back -- no hover size (owner's rule,
         * 2026-09-28). All of that is CSS on `fo-open`, so this only flips the
         * class. Nothing opens by itself.
         */
        const header = document.createElement('div');
        header.className = 'fo-work-header';
        header.innerHTML = '<i></i><i></i><i></i><span class="fo-work-label"></span><em class="fo-work-steps"></em>';
        header.setAttribute('role', 'button');
        header.setAttribute('aria-expanded', 'false');
        header.tabIndex = 0;
        const flip = () => {
          const open = card.classList.toggle('fo-open');
          header.setAttribute('aria-expanded', open ? 'true' : 'false');
          // Opened or folded, it shows where the work is NOW -- the tail, not
          // how the task began (owner's rule, 2026-10-01: "mene ne interesuje
          // kako je posao počeo, nego gde smo trenutno"). Opening starts
          // following again; the reader scrolling up is what stops it.
          body.dataset['follow'] = 'yes';
          body.scrollTop = body.scrollHeight;
          // And all of it on screen, not half below the fold.
          if (open) revealCard(card);
        };
        header.onclick = flip;
        header.onkeydown = (ev) => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          ev.preventDefault();
          flip();
        };
        card.append(header);
        
        const body = document.createElement('div');
        body.className = 'fo-work-body';
        body.dataset['follow'] = 'yes';
        // Focusable by a click (not by Tab), so PageUp and the arrows reach
        // followByReader as the reader's own scroll.
        body.tabIndex = -1;
        followByReader(body);
        card.append(body);

        // The card goes ABOVE whatever this question already has -- prose,
        // an answer -- never under it: the work reads before the answer
        // (measured 2026-09-28: an answer with no steps, then the commit's
        // steps, drew the card under the answer).
        let first = null;
        for (let n = target.lastElementChild; n !== null && !n.classList.contains('fo-user'); n = n.previousElementSibling) {
          if (n.classList.contains('fo-assistant') || n.classList.contains('fo-outcome')) first = n;
        }
        if (first !== null) target.insertBefore(card, first);
        else target.append(card);
        // A tool step proves what was written before it was narration -- the
        // opening "Krećem da…" included -- so it folds in, and the card comes
        // to the bottom. Not for a commit turn, which works after the answer.
        if (first !== null && absorb === true && systemTurn !== 'auto-commit') {
          foldIntoCard(card);
          target.append(card);
        }
      }
      
      el = document.createElement('div');
      el.className = `fo-turn fo-${kind} ${extra}`.trim();
      
      if (who) {
        const w = document.createElement('div');
        w.className = 'fo-who';
        w.textContent = who;
        el.append(w);
      }
      
      const b = document.createElement('div');
      b.className = 'fo-bubble';
      el.append(b);
      renderTrace(b, text);

      // An ERROR after the answer stays in view, under it: folded into the
      // card above the answer it would be four lines out of sight, and the
      // next commit line would push it out altogether.
      let afterAnswer = false;
      // Only a standalone error line (absorb false): a failed tool or proof
      // result -- absorb true or 'join' -- is work in progress, card material.
      if (absorb === false && /\bfo-err\b/.test(String(extra ?? ''))) {
        for (let n = card.nextElementSibling; n !== null; n = n.nextElementSibling) {
          if (n.classList.contains('fo-outcome')) afterAnswer = true;
        }
      }
      if (afterAnswer) {
        target.append(el);
      } else {
      const body = card.querySelector('.fo-work-body');
      body.append(el);
      /**
       * Long enough to fold. Only a long card gets the fixed four-line height
       * and the fade at its top: a card of one line under
       * a fade drew that line -- a supervisor's "NOT reviewed", say -- half
       * transparent above empty space. Counted, not measured, so a replay of a
       * thousand cards costs no layout.
       */
      card.dataset['chars'] = String((Number(card.dataset['chars']) || 0) + (typeof text === 'string' ? text.length : 0));
      if (body.childElementCount >= 4 || Number(card.dataset['chars']) > 400) card.dataset['long'] = 'yes';
      card.dataset['end'] = String(at);
      paintCard(card);
      // The card keeps its tail in view, so what shows is what is running NOW.
      // Except under a reader who scrolled up inside an OPEN card -- pulling
      // the text away mid-read is worse than a missed line; a folded card
      // cannot be scrolled. Decided by the reader's flag (followByReader), not
      // by reading the scroll position: that read is a layout per record, and
      // a scroll position `content-visibility` reset to 0 read as "the reader
      // scrolled up" and stopped the follow for good. Never during a replay:
      // openSession scrolls once.
      if (!replaying && (body.dataset['follow'] !== 'no' || !card.classList.contains('fo-open'))) {
        body.scrollTop = body.scrollHeight;
      }
      }
    } else {
      el = existing ?? document.createElement('div');
      if (existing !== null) el.replaceChildren();
      el.className = `fo-turn fo-${kind} ${extra}`.trim();
      // Senka's own turns carry her name, like a chat: "Senka" on the left,
      // the worker and status beside it in the quieter .fo-who (owner,
      // 2026-10-15: "da imaju čet ime pored kao Senka"). A sibling, not a
      // child of .fo-who: recolour and holdForReview rewrite that label's
      // text whole, which would wipe a name kept inside it.
      if (kind === 'outcome' || kind === 'assistant') {
        const name = document.createElement('div');
        name.className = 'fo-name';
        name.textContent = 'Senka';
        el.append(name);
      }
      const w = document.createElement('div');
      w.className = 'fo-who';
      w.textContent = who;
      const b = document.createElement('div');
      b.className = 'fo-bubble';
      el.append(w, b);

      if (images !== null && images.length > 0) {
        const strip = document.createElement('div');
        strip.className = 'fo-shots';
        for (const img of images) {
          const src = `/api/image/${img.id}?session=${encodeURIComponent(state.sessionId ?? '')}`;
          if (isVideoType(img.mime)) {
            // Its first frame here; a click opens it big in the viewer, where it
            // plays and goes full screen (owner 2026-11-24: not in the chat column).
            const v = document.createElement('video');
            v.className = 'fo-shot fo-shot-video';
            v.muted = true;
            v.playsInline = true;
            v.preload = 'metadata';
            v.title = img.name ?? 'attached video';
            v.dataset['shot'] = src;
            showShot(v, src);
            strip.append(v);
            continue;
          }
          const a = document.createElement('img');
          a.className = 'fo-shot';
          a.loading = 'lazy';
          a.alt = img.name ?? 'pasted image';
          a.title = img.name ?? '';
          a.dataset['shot'] = src;
          showShot(a, src);
          strip.append(a);
        }
        // Every file in this message, so the viewer can step between them.
        const shots = [...strip.children];
        for (const [i, a] of shots.entries()) {
          viewable(a, () => openViewer(shots.map((s) => ({ src: s.src, name: s.title, kind: s.tagName === 'VIDEO' ? 'video' : 'image' })), i));
        }
        b.append(strip);
      }

      // Your own words go in a box of their own: the six-line fold sits on it
      // (.fo-user-text in app.css), so the bubble's frame and padding stay whole.
      if (kind === 'user') {
        const words = document.createElement('div');
        words.className = 'fo-user-text';
        b.append(words);
        renderText(words, text);
      } else if (kind === 'outcome' || kind === 'assistant') {
        if (!renderPoints(b, text)) renderAnswerText(b, text);
      } else {
        renderText(b, text);
      }
      if (COPYABLE.has(kind) && typeof text === 'string' && text.trim() !== '') b.append(copyButton(text));
      for (const t of tables) {
        const box = document.createElement('div');
        box.className = 'fo-answer-table';
        if (t.title !== '') {
          const cap = document.createElement('div');
          cap.className = 'fo-answer-table-title';
          cap.textContent = t.title;
          box.append(cap);
        }
        const tbl = document.createElement('table');
        const head = document.createElement('tr');
        const body = document.createElement('tbody');
        const fill = (rows) => {
          body.replaceChildren();
          for (const r of rows) {
            const tr = document.createElement('tr');
            for (const v of r) {
              const td = document.createElement('td');
              td.textContent = String(v);
              tr.append(td);
            }
            body.append(tr);
          }
        };
        let sorted = { col: -1, desc: false };
        t.columns.forEach((c, i) => {
          const th = document.createElement('th');
          th.textContent = c;
          th.tabIndex = 0;
          th.title = tr('Click to sort', 'Klikni za sortiranje');
          const sortBy = () => {
            sorted = { col: i, desc: sorted.col === i ? !sorted.desc : false };
            for (const h of head.children) h.removeAttribute('aria-sort');
            th.setAttribute('aria-sort', sorted.desc ? 'descending' : 'ascending');
            fill(sortRows(t.rows, i, sorted.desc));
          };
          th.onclick = sortBy;
          th.onkeydown = (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); sortBy(); } };
          head.append(th);
        });
        const thead = document.createElement('thead');
        thead.append(head);
        tbl.append(thead, body);
        fill(t.rows);
        box.append(tbl);
        b.append(box);
      }
      if (acts.length > 0) {
        const row = document.createElement('div');
        row.className = 'fo-actions';
        for (const a of acts) {
          const ab = document.createElement('button');
          ab.type = 'button';
          ab.className = 'fo-btn fo-action';
          ab.dataset['actionBtn'] = '';
          ab.textContent = a.label;
          ab.title = a.send;
          const risky = /ship it|produkc|obri[sš]|delete|push|github/i.test(a.send);
          ab.onclick = () => {
            // Second line of defence: a risky offer needs a second tap.
            if (risky && ab.dataset['sure'] !== '1') {
              ab.dataset['sure'] = '1';
              ab.textContent = 'Sigurno?';
              return;
            }
            for (const o of row.querySelectorAll('button')) o.disabled = true;
            ab.textContent = 'Poslato';
            input.value = a.send;
            void send();
          };
          row.append(ab);
        }
        b.append(row);
      }
      if (existing === null) target.append(el);
    }

    if (workingIndicator) target.append(workingIndicator);

    // Follow the tail only if the reader was already there: pulling the view away
    // mid-read is worse than a missed line. That holds for a QUESTION too: one
    // that lands while the reader is up the log reading -- a colleague's, a
    // Copilot user's, the daemon's own "Popravi ga" brief -- leaves the view
    // where it is. Until 2026-10-14 a live user turn always moved the view:
    // the daemon's retry brief yanked the log to itself mid-read ("snepuje i
    // poleti gore i preskoči deo teksta"). The reader's own message is the one
    // exception, and the composer (send, pillCommit) moves the view for it,
    // not this: sending is their act, so the view follows it wherever they were.
    if (stick) {
      if (target === log) {
        pinLog();
      } else {
        target.scrollTop = target.scrollHeight;
      }
    } else if (!replaying && target !== log && target.parentElement?.dataset?.['open'] === 'no') {
      // A folded lane keeps its tail in view for the hover peek, the same rule
      // as a folded work card.
      target.scrollTop = target.scrollHeight;
    }
    return el;
  }

  /**
   * The lanes of a parallel run.
   *
   * Null between runs. Held rather than read back out of the DOM because a
   * worker id is not a valid CSS selector on its own -- providers are named by
   * the vendor, not by us.
   */
  let run = null;

  /**
   * Open one block with a lane per worker.
   *
   * Every worker gets its lane up front, including ones that will never say
   * anything. A lane created on first output cannot show "waiting", and a
   * worker that dies before its first word would simply never appear -- which
   * is exactly the case the human needs to see.
   */
  function openRun(mode, providers, tasks, at, round) {
    dropPicks();
    empty?.remove();
    empty = null;

    const block = document.createElement('div');
    block.className = 'fo-run';
    block.dataset['mode'] = mode;
    if (at) block.dataset['fanoutAt'] = at;
    if (round) {
      // Consensus after round one: the same workers again, and why.
      block.dataset['round'] = round;
      const caption = document.createElement('p');
      caption.className = 'fo-lane-task';
      caption.textContent = round === 'challenge'
        ? tr('Round 2 · challenge: each reads the other answers, unnamed, and attacks them', 'Runda 2 · osporavanje: svako čita tuđe odgovore, bez imena, i napada ih')
        : tr('Round 3 · nobody disputes the conclusion, so one worker tries to break it', 'Runda 3 · niko ne spori zaključak, pa jedan model pokušava da ga obori');
      block.append(caption);
    }

    const lanes = new Map();
    providers.forEach((id, i) => {
      const lane = document.createElement('section');
      lane.className = 'fo-lane';
      lane.dataset['status'] = 'running';
      lane.dataset['worker'] = id;
      // Folded by default, like the work card: the header carries who, the
      // status pill and what it produced; the body is a hover or a click away.
      lane.dataset['open'] = 'no';

      /**
       * The header is the control.
       *
       * A button rather than a div with a click handler: this collapses and
       * expands a region, which is a thing keyboards and screen readers
       * already know how to operate. Making it a div would mean reimplementing
       * that, badly.
       */
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'fo-lane-head';
      head.setAttribute('aria-expanded', 'false');
      head.title = 'Expand this worker';

      const name = document.createElement('span');
      name.className = 'fo-lane-name';
      name.textContent = id;

      const pill = document.createElement('span');
      pill.className = 'fo-lane-pill';
      pill.textContent = 'working';

      head.append(name, pill);
      lane.append(head);

      // Collapsing one lane at a time is what makes five of them readable:
      // the ones you are not reading shrink to a header, and the one you are
      // keeps its full height.
      head.onclick = () => {
        const open = lane.dataset['open'] !== 'no';
        lane.dataset['open'] = open ? 'no' : 'yes';
        head.setAttribute('aria-expanded', open ? 'false' : 'true');
        head.title = open ? 'Expand this worker' : 'Collapse this worker';
      };

      // A Scatter run in an older session: each worker had a DIFFERENT task, and
      // which one it got is the first thing you need in order to read its output.
      if (tasks?.[i]) {
        const task = document.createElement('p');
        task.className = 'fo-lane-task';
        task.textContent = tasks[i];
        lane.append(task);
      }

      const body = document.createElement('div');
      body.className = 'fo-lane-body';
      lane.append(body);

      block.append(lane);
      lanes.set(id, { lane, body, pill });
    });

    log.append(block);
    if (!replaying && atBottom()) pinLog();
    run = { block, lanes, mode, at };
    return run;
  }

  /** Where this event belongs: its worker's lane, or the log. */
  function laneFor(worker) {
    if (worker === undefined || worker === null || run === null) return null;
    return run.lanes.get(worker)?.body ?? null;
  }

  /**
   * Mark one lane settled.
   *
   * The status is a WORD as well as a colour: five lanes distinguished only by
   * hue are unreadable to anyone who does not see colour, and unreadable to
   * everyone in a screenshot.
   */
  /**
   * What happened to a worker, in words rather than in vocabulary.
   *
   * `exhausted` is the one that cost a week: it means the worker used all its
   * steps, and it READS as failure. Measured on run mu9fjk8v -- three workers
   * reported that way, one of them having written more than anyone else.
   */
  function workerStatus(e) {
    if (e.ok === false) return 'failed';
    switch (e.status) {
      case 'done': return 'done';
      case 'exhausted': return 'out of steps';
      case 'stopped': return 'stopped';
      case 'blocked': return 'needs you';
      case 'review': return 'awaiting review';
      case 'failed': return 'failed';
      // Unreachable while the daemon has six statuses. Kept so a seventh shows
      // its raw name rather than nothing, which is how a new state goes unseen.
      default: return e.status ?? 'done';
    }
  }

  /**
   * The artefact: what this worker left behind, not how hard it tried.
   *
   * Returns an empty string when it wrote nothing, so a consensus worker --
   * which writes nothing by design -- says nothing rather than "0 lines".
   */
  function workSummary(e) {
    if (!e.files) return '';
    const lines = `${e.added} line${e.added === 1 ? '' : 's'}`;
    const files = `${e.files} file${e.files === 1 ? '' : 's'}`;
    const where = e.committed > 0
      ? `${e.committed} commit${e.committed === 1 ? '' : 's'}`
      : e.uncommitted
        ? 'uncommitted'
        : '';
    return `${lines} in ${files}${where ? ` · ${where}` : ''}`;
  }

  function settleLane(e) {
    const entry = run?.lanes.get(e.worker);
    if (entry === undefined) return;

    const failed = e.ok === false;
    entry.lane.dataset['status'] = failed ? 'failed' : (e.status ?? 'done');
    entry.pill.textContent = workerStatus(e);

    // What it produced, in the header rather than buried in the output. This
    // is the line that answers "did this worker do anything", which a step
    // count does not.
    const work = workSummary(e);
    if (work !== '') {
      const note = document.createElement('p');
      note.className = 'fo-lane-work';
      note.textContent = work;
      // `uncommitted` is the state that needs a human: the work exists only in
      // a directory, and nothing else on screen says so.
      if (e.uncommitted && !e.committed) note.dataset['warn'] = 'yes';
      entry.lane.insertBefore(note, entry.body);
    }

    // The reason a worker never started is the single most useful line in the
    // whole run, and it has no other place to appear.
    if (failed && e.why) turn('trace', '', e.why, 'fo-err', entry.body);
    else if (e.branch) turn('trace', '', `branch ${e.branch}`, '', entry.body);
  }

  /**
   * An answer written as "1. **Label** words" blocks (the five points) is drawn
   * as a heading and its words under it, no number and no asterisks (owner,
   * 2026-10-16, variant C of the preview page: heading in the green, words
   * indented against a thin line). Returns false for any other text, which is
   * drawn as before. Needs at least two such blocks, so a list that merely
   * starts with a bold word is left alone.
   */
  function renderPoints(node, text) {
    if (typeof text !== 'string') return false;
    const blocks = text.trim().split(/\n{2,}/);
    // ٠-٩: an Arabic answer may number its points in its own digits.
    const re = /^\s*[\d٠-٩]+\.\s+\*\*([^*\n]+?)\*\*\s*([\s\S]*)$/;
    const hits = blocks.filter((b) => re.test(b)).length;
    if (hits < 2) return false;
    node.classList.add('fo-points');
    for (const b of blocks) {
      const m = re.exec(b);
      const wrap = document.createElement('div');
      if (m === null) {
        wrap.className = 'fo-point-foot';
        // The closing line points at the session page: make it open that page (owner, 2026-10-22).
        if (/^(Dokazi su na stranici sesije\.|The evidence is on the session page\.)$/i.test(b.trim())) {
          const a = document.createElement('a');
          a.className = 'fo-ref';
          a.href = '#';
          a.textContent = b.trim();
          a.onclick = (e) => { e.preventDefault(); void openPlanDoc(false); };
          wrap.append(a);
        } else renderAnswerText(wrap, b.trim());
      } else {
        wrap.className = 'fo-point';
        wrap.dir = 'auto'; // the point's bar follows its text to the right in Arabic
        const h = document.createElement('div');
        h.className = 'fo-point-h';
        h.textContent = m[1].trim().replace(/[:\s]+$/, '');
        const p = document.createElement('div');
        p.className = 'fo-point-b';
        renderAnswerText(p, m[2].trim());
        linkPlanPhrase(p);
        wrap.append(h, p);
      }
      node.append(wrap);
    }
    return true;
  }

  /** "na stranici Plan" / "the Plan page" in an answer opens the session's Plan page in Senka. */
  function linkPlanPhrase(node) {
    const re = /(na stranici Plan|on the Plan page)/;
    for (const t of [...node.childNodes]) {
      if (t.nodeType !== 3) continue;
      const m = re.exec(t.textContent);
      if (m === null) continue;
      const after = t.splitText(m.index);
      after.textContent = after.textContent.slice(m[0].length);
      const a = document.createElement('a');
      a.className = 'fo-ref';
      a.href = '#';
      a.textContent = m[0];
      a.onclick = (e) => { e.preventDefault(); void openPlanPage(); };
      t.after(a);
      return;
    }
  }

  function renderAnswerText(node, text, headings = true) {
    const tokens = headings
      ? /^ {0,3}(```+|~~~+)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))|^ {0,3}(#{1,6})[ \t]+(.+)\n?|\*\*([^*\n]+)\*\*/gm
      : /\*\*([^*\n]+)\*\*/g;
    let last = 0;
    for (const match of text.matchAll(tokens)) {
      renderText(node, text.slice(last, match.index));
      if (headings && match[1]) {
        renderText(node, match[0]);
      } else if (headings && match[2]) {
        const heading = document.createElement(`h${Math.max(2, match[2].length)}`);
        heading.className = 'fo-point-h';
        renderAnswerText(heading, match[3].trim(), false);
        node.append(heading);
      } else {
        const strong = document.createElement('strong');
        renderText(strong, headings ? match[4] : match[1]);
        node.append(strong);
      }
      last = match.index + match[0].length;
    }
    renderText(node, text.slice(last));
  }

  /** Make path:line mentions clickable when the host can open them. */
  function renderText(node, text) {
    const re = /([\w./\\-]+\.[a-zA-Z0-9]{1,6})(?::(\d+))?/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) node.append(document.createTextNode(text.slice(last, m.index)));
      if (host.openFile) {
        const a = document.createElement('a');
        a.className = 'fo-ref';
        a.textContent = m[0];
        a.onclick = () => host.openFile(m[1], m[2] ? Number(m[2]) : 0);
        node.append(a);
      } else {
        node.append(document.createTextNode(m[0]));
      }
      last = m.index + m[0].length;
    }
    node.append(document.createTextNode(text.slice(last)));
  }

  /**
   * How much of one tool result a trace line draws before it is asked for more.
   *
   * A trace sits in a work card 120 px tall, so the reader sees a few lines of
   * it -- but the browser lays out ALL of it. Measured 2026-09-24: one session
   * held 5,044,882 characters of trace text (dozens of results at the daemon's
   * 60 KB cap), and the first layout after opening it took 5.3 s on its own,
   * with 1229 elements in the log. The text, not the element count, is the cost.
   */
  const TRACE_SHOWN = 2000;

  /**
   * Past this a step is drawn three lines tall in an open card, the way the
   * Claude Code terminal folds a long tool result; see clampIfTall.
   */
  const CLAMP_LINES = 3;
  const CLAMP_CHARS = 300;

  /**
   * Mark a step tall enough to clamp inside an OPEN card (`.fo-clamp` in
   * app.css); a click shows it whole. Counted from the text, never measured,
   * so a replay costs no layout. Measured 2026-10-01: a 174-step card was
   * 45,600 px tall in a 363 px view -- single results up to 1,100 px -- so a
   * few pixels on its scrollbar flew past hundreds of lines and landed on the
   * start of the task ("preskoči se deo i pošalje view na vrh").
   */
  function clampIfTall(node, text) {
    if (typeof text !== 'string') return;
    if (text.length <= CLAMP_CHARS && text.split('\n', CLAMP_LINES + 1).length <= CLAMP_LINES) return;
    node.classList.add('fo-clamp');
    node.title = 'Click to show all of it';
  }

  /**
   * How the next trace line fetches the rest of a result the daemon trimmed:
   * `{ total, load }`, set by the replay right before that line's `turn` and
   * consumed by `renderTrace`. Null everywhere else.
   */
  let nextTraceMore = null;

  /**
   * A trace line, drawn short when it is long, with the rest one click away.
   *
   * The full text stays in memory and is drawn on demand -- nothing is cut
   * from the transcript, only from the first layout.
   */
  function renderTrace(node, text) {
    // Tall enough to clamp inside an OPEN card (`.fo-clamp` in app.css): a
    // click shows it whole. Counted, not measured, so a replay costs no layout.
    // Measured 2026-10-01: a 174-step card was 45,600 px tall in a 363 px view
    // -- single results up to 1,100 px, one in ten over 700 -- so a few pixels
    // on its scrollbar flew past hundreds of lines and landed on the start of
    // the task ("preskoči se deo i pošalje view na vrh").
    clampIfTall(node, text);
    // A replayed result the daemon trimmed (`?slim=1`): the rest is on the
    // daemon, not in memory, and is fetched on the click. Taken here and
    // cleared at once, so it can never attach to the next trace line.
    const lazy = nextTraceMore;
    nextTraceMore = null;
    if (lazy !== null && typeof text === 'string') {
      renderText(node, text);
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'fo-trace-more';
      more.textContent = `… ${lazy.total - text.length} more characters — show all`;
      more.onclick = async (ev) => {
        ev.stopPropagation();
        more.disabled = true;
        more.textContent = 'loading…';
        try {
          const full = await lazy.load();
          node.replaceChildren();
          renderText(node, String(full.detail ?? ''));
          node.classList.add('fo-clamp-open');
        } catch (e) {
          // Said on the button, which stays clickable: a daemon restarting
          // is the likely cause, and a second click is the fix.
          more.disabled = false;
          more.textContent = `could not load the rest (${e?.message || 'error'}) — try again`;
        }
      };
      node.append(document.createTextNode('\n'), more);
      return;
    }
    if (typeof text !== 'string' || text.length <= TRACE_SHOWN) {
      renderText(node, text);
      return;
    }
    renderText(node, text.slice(0, TRACE_SHOWN));
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'fo-trace-more';
    more.textContent = `… ${text.length - TRACE_SHOWN} more characters — show all`;
    more.onclick = (ev) => {
      // The header toggles the card open; this click is only about the text.
      ev.stopPropagation();
      node.replaceChildren();
      renderText(node, text);
      // Asked for all of it: not six lines of it.
      node.classList.add('fo-clamp-open');
    };
    node.append(document.createTextNode('\n'), more);
  }

  function working(on) {
    root.querySelector('[data-working]')?.remove();
    
    clearInterval(cardClock);
    if (on) {
      cardClock = setInterval(() => {
        root.querySelectorAll('.fo-work-card.fo-active').forEach(paintCard);
        paintWorker();
      }, 1000);
    } else {
      openCall = null;
      // The period ends: no card stays live, attached to the page or not.
      liveCards.clear();
      root.querySelectorAll('.fo-work-card.fo-active').forEach(c => {
        c.classList.remove('fo-active');
        c.dataset['end'] = String(Date.now());
        paintCard(c);
      });
    }
    
    state.busy = on;
    // One slot: the arrow while idle, the square while a turn runs, and
    // a play button while the open session is paused -- one press resumes
    // it instead of making the owner type "nastavi" into the composer.
    stopBtn.hidden = !on;
    // The arrow is painted by updateResume: while a turn runs it takes the
    // square's place as soon as something is typed, because a message sent
    // then joins the running turn (daemon inbox) instead of waiting.
    sendBtn.disabled = false;
    updateResume();
    /**
     * The branch bar is re-read when a turn ENDS -- that is when files were
     * written or a commit landed. Deferred and cancelled by the next
     * working(true), because a streaming turn flips this off and straight back
     * on for every chunk of text it draws; without the delay each chunk would
     * cost the daemon four git calls.
     */
    clearTimeout(branchTimer);
    if (!on) branchTimer = setTimeout(() => void refreshBranch(), 600);
    renderBranch();
    if (!on) return;
    
    const el = document.createElement('div');
    el.className = 'fo-working';
    el.setAttribute('data-working', '');
    el.innerHTML = '<i></i><i></i><i></i><span></span>';
    paintWorker(el);
    log.append(el);
    if (atBottom()) pinLog();
  }

  /**
   * The words on the working line, and on this session's rail row: WHO is
   * doing the work, not just that someone is.
   *
   * "Claude (subscription) / claude-opus-5" when both are known, either half
   * alone when only one is, plain "working" when nothing has said yet --
   * never a guess. Updated from every event that learns more (usage-model,
   * route, provider-failed), so the name in front of you follows a fallback
   * or a plan-limit downgrade rather than freezing on what was planned.
   */
  function paintWorker(el) {
    const w = state.worker.get(state.sessionId);
    const who = w === undefined || (w.label === null && w.model === null)
      ? null
      : (w.label ?? w.id) + (w.model !== null ? ' / ' + w.model : '');
    const span = (el ?? root.querySelector('[data-working]'))?.querySelector('span');
    // How long the command now running has gone (owner, 2026-11-21): a 10-minute search must not look like thinking.
    const ran = openCall !== null && openCall.session === state.sessionId ? Date.now() - openCall.since : 0;
    const cmd = ran > 0 ? ` · ${openCall.name} running ${shortSpan(ran)}` : '';
    if (span) span.textContent = (who === null ? 'working' : who + ' working') + cmd;
    return who;
  }

  /**
   * Record who is doing the work on THIS session, and redraw.
   *
   * Every field merges over what is known rather than replacing it, except
   * model: a usage-model event is the last word on what ran. The rail reads
   * the same map, so one update reaches both places the name is shown.
   */
  function noteWorker(f) {
    if (state.sessionId === null) return;
    const prev = state.worker.get(state.sessionId);
    // Only the SAME worker keeps what was known: another one (a switch, a
    // failover) must not wear the last one's name or model.
    const old = prev !== undefined && prev.id === f.id ? prev : { id: f.id, label: null, model: null };
    state.worker.set(state.sessionId, {
      id: f.id,
      label: f.label ?? old.label,
      // A name without a model does not erase the one that already answered.
      model: f.model !== undefined ? f.model : old.model,
    });
    paintWorker(null);
    // The panel's head names the same worker -- for the task that is running.
    phaseWho();
    renderSessions();
  }

  /**
   * The strip at the top of a task: who classified it and what each said,
   * which model got it, and whether a supervisor was due. Stored by the daemon
   * as a `route` record, so a reopened session shows it too.
   *
   * Owner's request, 2026-09-25: "see visually that the supervisor fires and
   * that Laya works". Before this the same facts were one grey line folded
   * inside the work card, and gone after a reload.
   */
  function routeStrip(e) {
    const el = document.createElement('div');
    el.className = 'fo-route';
    const ms = (n) => (!Number.isFinite(n) ? '' : n >= 1000 ? ` ${(n / 1000).toFixed(1)} s` : ` ${n} ms`);
    const cell = (text, cls, title) => el.appendChild(chip(text, cls, title));

    // A record from before 2026-09-26, when a named model skipped the whole
    // pipeline. Newer explicit records carry a class and draw the full strip.
    if (e.explicit === true && !e.klass) {
      cell(`model: ${e.provider}`, 'ok', 'You named this model, so nothing classified the request');
      cell('no classification', 'muted', 'Laya and the judges are only asked when Senka picks the model');
      cell('supervisor: not used', 'muted', 'The supervisor is only called on hard and frontier auto turns');
      return el;
    }

    cell(e.klass ?? '?', e.klass === 'hard' || e.klass === 'frontier' ? 'warn' : 'ok', `This task was filed as ${e.klass}.\n${e.reason ?? ''}`);
    if (e.keyword) cell(`keywords: ${e.keyword.klass}`, 'muted', e.keyword.reason);

    const l = e.laya;
    if (l === null || l === undefined) {
      cell('Laya: not asked', 'muted', e.fixRound ? 'A supervisor fix round keeps the class of its task' : 'Laya is switched off');
    } else if (l.error) {
      cell(`Laya: ${String(l.error).split(':')[0]}`, 'bad', `Laya gave no answer: ${l.error}`);
    } else {
      cell(
        `Laya: ${l.klass}${ms(l.ms)}${l.raised ? ' ↑' : ''}${l.lowered ? ' ↓' : ''}`,
        'ok',
        l.raised ? 'Laya raised the class' : l.lowered ? 'Laya lowered the class' : 'Laya answered',
      );
    }

    // Three looks, never two: answered (green), not asked (muted, says why),
    // asked and failed (red, says why). A Stop is the person's doing, not a
    // fault, so it is muted too.
    for (const j of e.judges) {
      if (j.klass) cell(`${j.id}: ${j.klass}${ms(j.ms)}`, 'ok', `${j.id}${j.model ? ` / ${j.model}` : ''} answered${j.reason ? `: ${j.reason}` : ''}`);
      else if (j.skipped === true) cell(`${j.id}: not asked`, 'muted', `${j.id} was not asked: ${j.error ?? 'no reason given'}`);
      else if (j.error === 'stopped') cell(`${j.id}: stopped`, 'muted', 'You stopped the turn before this judge answered');
      else cell(`${j.id}: no vote`, 'bad', `${j.id} gave no class: ${j.error ?? 'no reason given'}`);
    }

    if (e.noWorker === true) cell('worker: none available', 'bad', 'The task was classified, but no model was available to run it');
    else cell(
      `worker: ${e.provider}${e.model ? ` / ${e.model}` : ''}${e.effort ? ` · ${e.effort}` : ''}${e.explicit === true ? ' (your choice)' : ''}`,
      'ok',
      e.explicit === true ? 'You named this model; the class chose its strength and depth' : 'The model doing the work',
    );

    const sup = !e.supervised
      ? cell(`supervisor: not needed (${e.klass})`, 'muted', 'The supervisor is only called on hard and frontier turns')
      : e.fixRound
        ? cell('supervisor: review after the fix', 'warn', `Fix round ${e.fixRound}: the direction is the original one; the supervisor reviews the result`)
        : cell('supervisor: asking…', 'warn', 'Hard and frontier turns get a supervisor: direction before, review after');
    sup.dataset['supervisor'] = e.supervised ? 'due' : 'no';
    return el;
  }

  /**
   * Put the strip behind the mark in the branch bar, not in the log.
   *
   * The same element routeStrip() builds; only its home changed. In the log it
   * stood permanently between the question and the answer -- the owner asked
   * for that row to be reachable, not resident.
   *
   * The newest task owns the mark (replaceChildren, not append), so a replayed
   * session ends holding the routing of the task on screen rather than a stack
   * of every strip it ever drew. The empty-state placeholder is NOT removed
   * here any more: nothing is put in the log, and the message that asked for
   * this task has already cleared it.
   */
  /**
   * The mark belongs to one session.
   *
   * While the compass lived in the log, log.replaceChildren() took it away
   * with everything else whenever a session was opened, started, or failed to
   * open. Outside the log it has to be cleared by name, or the previous
   * session's state is read under this session's name.
   */
  function clearCompass() {
    // The pin (data-compass="open") is the owner's choice, not this session's:
    // it stays, and the next session's compass opens pinned the moment it
    // arrives. Only the CONTENT belongs to the session.
    const hold = root.querySelector('[data-compass-hold]');
    const mark = root.querySelector('[data-act="compass-info"]');
    if (hold === null || mark === null) return;
    hold.replaceChildren();
    hold.hidden = true;
    mark.hidden = true;
  }

  /**
   * The routing strip stands in the conversation, centred, at the top of its
   * task -- where it is read at a glance: who classified the task, how hard,
   * whether a supervisor is on it.
   *
   * It spent 2026-09-26 behind a mark in the branch bar (cfeae39). The owner
   * wanted the opposite: THIS visible, the WHERE/NEXT compass behind a mark.
   * The compass keeps its mark; the strip is back in the log, and the route
   * mark is never shown.
   */
  function placeStrip(el) {
    empty?.remove();
    empty = null;
    const stick = !replaying && atBottom();
    const workingIndicator = log.querySelector(':scope > [data-working]');
    if (workingIndicator) workingIndicator.remove();
    log.append(el);
    if (workingIndicator) log.append(workingIndicator);
    if (stick) pinLog();
    currentStrip = el;
  }

  /**
   * The mark belongs to one task in one session.
   *
   * While the strip lived in the log, log.replaceChildren() took it away with
   * everything else whenever a session was opened, started, or failed to open.
   * Outside the log it has to be cleared by name, or the previous session's
   * routing is read under this session's name -- the kind of wrong fact
   * someone acts on.
   */
  function clearRouteStrip() {
    currentStrip = null;
    const bar = root.querySelector('[data-branch]');
    if (bar !== null) bar.dataset['route'] = 'shut';
    const hold = root.querySelector('[data-route-hold]');
    const mark = root.querySelector('[data-act="route-info"]');
    if (hold === null || mark === null) return;
    hold.replaceChildren();
    hold.hidden = true;
    mark.hidden = true;
    mark.setAttribute('aria-expanded', 'false');
  }

  /**
   * A supervisor that was due and never spoke must not read "asking…" forever:
   * called when the task is over (a new message, or a reopened session that is
   * not running), it turns the chip red and says so.
   */
  function settleStrip() {
    const c = currentStrip?.querySelector('[data-supervisor="due"]');
    if (c && c.dataset['said'] !== 'yes') {
      c.textContent = 'supervisor: no answer';
      c.className = 'fo-chip bad';
      c.title = 'A supervisor was due on this task and nothing was heard from it (stopped, or it never answered)';
    }
    currentStrip = null;
  }

  /** The supervisor's word lands on the strip of its own task. */
  function markSupervisor(e) {
    const c = currentStrip?.querySelector('[data-supervisor="due"]');
    if (!c) return;
    c.dataset['said'] = 'yes';
    const bad = e.verdict === 'UNAVAILABLE' || e.verdict === 'NONE' || e.stage === 'escalated' || e.verdict === 'SKIPPED' || e.verdict === 'FIX';
    const who = e.worker
      ? ` (work: ${e.worker}${e.provider ? ` · review: ${e.provider}` : ''})`
      : e.provider ? ` (${e.provider})` : '';
    c.textContent = `supervisor ${e.stage}: ${e.verdict}${who}`;
    c.className = `fo-chip ${bad ? 'bad' : 'ok'}`;
  }

  /**
   * The System card: one line per part, green when it works, red when it
   * does not -- read from /api/status as it is, never filled in. `s` null =
   * the daemon did not answer. A part the daemon does not report is left out.
   */
  const recoveries = new Map();

  function redrawRecovery() {
    renderSystem(state.status);
    drawPlanUsage();
  }

  async function verifyRecovery(flow) {
    if (flow.checking) throw new Error('An access check is already running.');
    if (recoveries.get(flow.id) !== flow) throw new Error('Open the current account warning to check again.');
    flow.cancelFocus?.();
    flow.checking = true;
    flow.detail = 'Checking access…';
    redrawRecovery();
    try {
      let result;
      if (flow.action.account === 'cloud') {
        const data = await host.api('/api/cloud');
        if (data.ok !== true || !data.cloud?.signedIn || data.cloud.recoveryUserId || !Array.isArray(data.teams))
          throw new Error(data.teamsError || 'Cloud access could not be confirmed.');
        if (!flow.cloudUser) throw new Error('Could not identify the original team account. Reopen the warning to check access.');
        if (data.cloud.userId !== flow.cloudUser) throw new Error('Sign in with the original team account.');
        result = { ok: true };
      }
      if (flow.id !== 'senka-cloud') {
        result = await host.api(`/api/providers/${encodeURIComponent(flow.id)}/verify`, {
          method: 'POST', body: JSON.stringify({ model: flow.model, place: flow.place }),
        });
      }
      if (result?.ok !== true) throw new Error(result?.error || 'Access was not confirmed.');
      flow.confirmed = true;
      flow.detail = 'Access confirmed at ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      await refreshStatus();
    } catch (e) {
      flow.detail = 'Access not confirmed: ' + String(e?.message || e);
      await refreshStatus();
      throw e;
    } finally {
      flow.checking = false;
      redrawRecovery();
    }
  }

  /** What the team server's owner does there by hand, when it cannot be started from this computer. */
  function hubByHand(pr, place) {
    return `The team server owner must restore ${pr.label} access on ${place}. ${pr.id === 'gpt' ? 'Run codex login there.' : pr.id === 'claude' ? 'Run claude auth login there.' : 'Update the provider account there.'} Then check access here.`;
  }

  /**
   * The team server's own Claude sign-in, started from here (the daemon's
   * hub-signin.ts): the sign-in page opens in the browser, and the code it
   * shows is typed into this row -- no terminal. From a computer that cannot
   * reach the server (a team member's) the daemon says so, and the sentence
   * for doing it by hand stands. `token` lasts about a year; `login` is the
   * ordinary one, offered when the first could not be made.
   */
  async function hubSignIn(flow, pr, kind) {
    flow.needsCode = false;
    flow.otherKind = null;
    flow.detail = 'Starting the sign-in on the team server…';
    redrawRecovery();
    let r;
    try {
      r = await host.api(`/api/providers/${encodeURIComponent(pr.id)}/hub-sign-in`, { method: 'POST', body: JSON.stringify({ step: 'start', kind }) });
    } catch (e) {
      r = { ok: false, error: String(e?.message || e) };
    }
    if (recoveries.get(pr.id) !== flow) return;
    if (r?.ok !== true || typeof r.link !== 'string') {
      flow.detail = `${r?.error || 'The sign-in could not be started from this computer'}. ${hubByHand(pr, flow.place)}`;
      return;
    }
    flow.kind = kind;
    flow.needsCode = true;
    flow.detail = 'Sign in on the page that opened, then paste the code it shows here.';
    // The code field lives in the System tab's row: show it and focus it, wherever the click came from (TODO -736).
    if (sysCard.dataset['tab'] !== 'sys') $('[data-side-tab="sys"]').click();
    redrawRecovery();
    const field = flow.codeInput;
    field?.scrollIntoView({ block: 'center' });
    field?.focus();
    if (host.openExternal) await host.openExternal(r.link);
    else window.open(r.link, '_blank', 'noopener,noreferrer');
  }

  /**
   * This computer's own subscription, signed in inside the app (local-signin.ts):
   * the vendor's page opens, the person types codex's code there or pastes
   * claude's code here, and the model answering confirms it. Never the team server.
   */
  async function localSignIn(flow, pr, account) {
    const connect = (body) => host.api(`/api/accounts/${encodeURIComponent(account)}/connect`, { method: 'POST', body: JSON.stringify(body) })
      .catch((e) => ({ ok: false, error: String(e?.message || e) }));
    flow.local = { account, connect };
    flow.needsCode = false;
    flow.detail = 'Starting the sign-in…';
    redrawRecovery();
    const r = await connect({ step: 'start' });
    if (recoveries.get(pr.id) !== flow) return;
    if (r?.ok !== true || typeof r.link !== 'string') {
      flow.detail = `${r?.error || 'The sign-in could not start'}.`;
      return;
    }
    flow.needsCode = r.needsCode === true;
    // The link is said too: a page opened by the app may not come to the front, or open at all.
    flow.detail = r.code ? `On the page that opened (${r.link}), sign in and enter this code: ${r.code}` : `Sign in on the page that opened (${r.link}), then paste the code it shows here.`;
    if (sysCard.dataset['tab'] !== 'sys') $('[data-side-tab="sys"]').click();
    redrawRecovery();
    flow.codeInput?.scrollIntoView({ block: 'center' });
    flow.codeInput?.focus();
    if (host.openExternal) await host.openExternal(r.link);
    else window.open(r.link, '_blank', 'noopener,noreferrer');
    const tick = async () => {
      if (recoveries.get(pr.id) !== flow || flow.confirmed) return;
      const s = await connect({ step: 'state' });
      if (s?.state === 'done') {
        flow.needsCode = false;
        flow.codeInput = null;
        await verifyRecovery(flow).catch(() => {});
      } else if (s?.state === 'waiting') setTimeout(tick, 3000);
      else {
        flow.needsCode = false;
        flow.detail = `The sign-in did not finish: ${s?.why || s?.error || 'no reason given'}. Press the button to start again.`;
        redrawRecovery();
      }
    };
    setTimeout(tick, 3000);
  }

  async function sendLocalCode(flow) {
    if (flow.checking) return;
    const r = await flow.local.connect({ step: 'code', code: flow.codeInput?.value ?? '' });
    flow.detail = r?.ok === true ? 'Finishing the sign-in…' : `The code was not taken: ${r?.error || 'no reason given'}`;
    if (r?.ok === true) { flow.needsCode = false; flow.codeInput = null; }
    redrawRecovery();
  }

  async function sendHubCode(flow, pr) {
    if (flow.local) return sendLocalCode(flow);
    if (flow.checking) return;
    flow.checking = true;
    flow.detail = 'Giving the code to the team server…';
    redrawRecovery();
    let r;
    try {
      r = await host.api(`/api/providers/${encodeURIComponent(pr.id)}/hub-sign-in`, { method: 'POST', body: JSON.stringify({ step: 'code', code: flow.codeInput?.value ?? '' }) });
    } catch (e) {
      r = { ok: false, error: String(e?.message || e) };
    }
    flow.checking = false;
    if (r?.ok !== true) {
      // The link is spent or the code was wrong: the first button gives a new one.
      // Signed in on the server but not yet confirmed by an answer is not a failed sign-in: said as it is.
      flow.detail = /^The sign-in finished/.test(r?.error ?? '') ? r.error : `The sign-in did not finish: ${r?.error || 'no reason given'}`;
      flow.otherKind = flow.kind === 'token' ? 'login' : null;
      redrawRecovery();
      return;
    }
    flow.needsCode = false;
    flow.codeInput = null;
    // The server says it is signed in; the model answering is what confirms it.
    await verifyRecovery(flow).catch(() => {});
  }

  async function beginRecovery(pr, action) {
    const old = recoveries.get(pr.id);
    old?.cancelFocus?.();
    const flow = { id: pr.id, model: pr.recoveryModel || pr.model, place: pr.recoveryPlace || 'local', action, detail: 'Waiting for ' + action.label.toLowerCase() };
    recoveries.set(pr.id, flow);
    const verify = () => verifyRecovery(flow);
    const onReturn = () => { void verify().catch(() => {}); }; // verifyRecovery displays a failed verdict.
    try {
      if (action.account === 'retry') { await verify(); return; }
      if (action.account === 'key' || action.account === 'cloud') {
        openSettingsPanel({ ...action, id: pr.id, verify, rememberUser: (id) => { flow.cloudUser = id; } });
      } else if (action.account === 'hub' && pr.id === 'claude') {
        await hubSignIn(flow, pr, 'token');
      } else if (action.account === 'hub') {
        flow.detail = hubByHand(pr, flow.place);
      } else if (action.account === 'codex' || action.account === 'claude-code') {
        await localSignIn(flow, pr, action.account);
      } else {
        let returned = false, opened = false;
        const focus = () => { returned = true; if (opened) onReturn(); };
        window.addEventListener('focus', focus, { once: true });
        flow.cancelFocus = () => window.removeEventListener('focus', focus);
        if (action.url) {
          if (host.openExternal) await host.openExternal(action.url);
          else window.open(action.url, '_blank', 'noopener,noreferrer');
        } else {
          const reply = await host.api(`/api/accounts/${encodeURIComponent(action.account)}/sign-in`, { method: 'POST' });
          if (reply?.ok !== true) throw new Error(reply?.error || 'Sign-in did not open.');
          if (reply.command) flow.detail = 'Waiting for sign-in. If no window appeared, run ' + reply.command;
        }
        opened = true;
        if (returned) onReturn();
      }
    } catch (e) {
      flow.cancelFocus?.();
      flow.detail = String(e?.message || e);
    }
    redrawRecovery();
  }

  function recoveryControls(pr) {
    let flow = recoveries.get(pr.id);
    if (flow?.confirmed && !flow.checking && pr.state !== 'ready') { recoveries.delete(pr.id); flow = null; }
    const action = providerRecovery(pr) ?? flow?.action;
    if (!action || flow?.confirmed) return [];
    const button = (label, click) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn fo-btn-quiet fo-sys-recovery';
      b.textContent = label;
      b.disabled = Boolean(flow?.checking);
      b.onclick = click;
      return b;
    };
    const buttons = [button(action.label, () => { void beginRecovery(pr, action); })];
    if (flow?.needsCode) {
      // Kept on the flow: the list is redrawn on every status poll, and a field made anew would lose what was typed.
      if (!flow.codeInput) {
        flow.codeInput = document.createElement('input');
        flow.codeInput.type = 'text';
        flow.codeInput.className = 'fo-sys-code';
        flow.codeInput.placeholder = 'code from the sign-in page';
        flow.codeInput.autocomplete = 'off';
        flow.codeInput.spellcheck = false;
      }
      flow.codeInput.disabled = Boolean(flow.checking);
      flow.codeInput.onkeydown = (e) => { if (e.key === 'Enter') void sendHubCode(flow, pr); };
      buttons.push(flow.codeInput, button('Send code', () => { void sendHubCode(flow, pr); }));
    }
    if (flow?.otherKind) buttons.push(button('Ordinary sign-in', () => { void hubSignIn(flow, pr, flow.otherKind).then(redrawRecovery); }));
    if (flow && action.account !== 'retry') buttons.push(button('Check now', () => { void verifyRecovery(flow).catch(() => {}); }));
    return buttons;
  }

  function renderSystem(s) {
    const list = $('[data-sys-list]');
    if (!list) return;
    // A redraw moves the row and takes the caret out of a code being typed or pasted: it waits for the field to be left.
    if (typeof document.activeElement === 'object' && document.activeElement?.className === 'fo-sys-code') return;
    const rows = [];
    const add = (name, tone, detail, title = '', controls = []) => rows.push({ name, tone, detail, title, controls });
    if (s === null) {
      add('Daemon', 'bad', 'unreachable');
    } else {
      const problems = s.startupProblems ?? [];
      add('Daemon', problems.length > 0 ? 'warn' : 'ok', problems.length > 0 ? `${problems.length} startup problem${problems.length === 1 ? '' : 's'}` : 'running', problems.join('\n'));
      if (s.laya) add('Laya', s.laya.ok ? 'ok' : 'bad', s.laya.ok ? `${s.laya.ms} ms` : 'down', s.laya.error ?? '');
      const providers = [...(s.all ?? [])];
      if (s.cloudNeedsSignIn || recoveries.has('senka-cloud')) {
        providers.push({ id: 'senka-cloud', label: 'Senka Cloud', state: s.cloudNeedsSignIn ? 'cooling' : 'ready', why: 'Senka Cloud sign-in expired' });
      }
      for (const pr of providers) {
        const controls = recoveryControls(pr);
        const flow = recoveries.get(pr.id);
        const login = providerLogin(pr);
        add(pr.label || pr.id, (flow && !flow.confirmed) || login?.fallback ? 'warn' : pr.state === 'ready' ? 'ok' : pr.state === 'cooling' ? 'warn' : 'bad',
          flow?.detail ?? (pr.state === 'ready' ? (login?.short ?? 'ready') : providerWhy(pr)), flow?.detail ?? [pr.why || pr.model, login?.full].filter(Boolean).join('\n'), controls);
      }
      if (s.knowledge) {
        const k = s.knowledge;
        add('Skills', k.problems?.length ? 'bad' : 'ok', `${k.skills}`, (k.problems ?? []).join('\n') || `${k.memoriesCounting ? 'counting memory files…' : k.memoryRepos === undefined ? `${k.memories} memories` : `${k.memories} memory files in ${k.memoryRepos} repositories`}, ${Math.round(k.rulesBytes / 1024)} KB of rules`);
      }
      // Tokens, not dollars (owner, 2026-10-01); each figure checked before it is formatted.
      const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      const tokSum = (p) => (fin(p?.input) !== null && fin(p?.output) !== null ? p.input + p.output : null);
      const totalTok = s.cost ? tokSum(s.cost.total) : null;
      if (totalTok !== null && totalTok > 0) {
        add('Tokens', 'off', shortCount(totalTok), `${totalTok.toLocaleString()} tokens since the daemon started\n` +
          (s.cost.byProvider ?? []).map((p) => { const n = tokSum(p); return `${p.id}: ${n === null ? 'not reported' : `${n.toLocaleString()} tok`}`; }).join('\n'));
      }
      // Only what runs is counted; a server not started (Unreal closed, a login, a key) is off, not a fault.
      if (s.mcp) add('MCP', 'ok', `${(s.mcp.connected ?? []).length} active`, `${s.mcp.tools} tools · ${(s.mcp.connected ?? []).join(', ') || 'none'}`);
    }
    renderLink(s);
    list.replaceChildren(...rows.map(sysRow));
  }

  function sysRow(r) {
    const row = document.createElement('div');
    row.className = 'fo-sys-row';
    row.dataset['tone'] = r.tone;
    if (r.title) row.title = r.title;
    const dot = document.createElement('span');
    dot.className = 'fo-sys-dot';
    const name = document.createElement('span');
    name.className = 'fo-sys-name';
    name.textContent = r.name;
    const det = document.createElement('span');
    det.className = 'fo-sys-detail';
    det.textContent = r.detail;
    row.append(dot, name, det);
    if (r.controls) row.append(...r.controls);
    return row;
  }

  /**
   * The production link to the copilot app, on a card of its own between
   * System and Action (owner, 2026-11-21) -- display only, the link itself
   * is the bridge's and is not touched here.
   */
  function renderLink(s) {
    const list = $('[data-link-list]');
    if (!list) return;
    const product = s && typeof s.copilotProduct === 'string' && s.copilotProduct !== '' ? s.copilotProduct : 'Copilot';
    const link = s?.copilotLink;
    const r = s === null ? { tone: 'off', detail: 'unknown', why: 'the daemon did not answer' }
      : link === undefined ? { tone: 'off', detail: 'not set up', why: '' }
      : { tone: link.state === 'up' ? 'ok' : link.state === 'down' ? 'bad' : 'off', detail: link.state === 'up' ? 'yes' : link.state === 'down' ? 'no' : 'checking…', why: link.why ?? '' };
    list.replaceChildren(sysRow({ name: `${product} connected`, tone: r.tone, detail: r.detail, title: r.why }));
  }

  /** The app's generator pages a session works in: its rows of the app's list, else the place recorded for it. */
  function generatorLinks(s, sessionId) {
    if (!s?.copilotPages || !sessionId) return [];
    let rows = (s.copilotSessions ?? []).filter((r) => r.sessionId === sessionId && r.folder?.id)
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      .map((r) => ({ generator: r.generator, folderId: r.folder.id, folder: r.folder.title }));
    if (rows.length === 0) {
      const place = (s.sessions ?? []).find((x) => x.id === sessionId)?.copilotPlace;
      if (place?.folderId) rows = [{ generator: place.generator, folderId: place.folderId, folder: place.folder }];
    }
    const links = new Map();
    for (const r of rows) {
      const page = s.copilotPages[r.generator];
      if (typeof page !== 'string' || !/^[0-9a-f-]{8,64}$/i.test(r.folderId)) continue;
      const url = page.replace('{folder}', r.folderId);
      if (!links.has(url)) links.set(url, { url, generator: r.generator, folder: r.folder || '' });
    }
    return [...links.values()];
  }

  /** On the selected rail row only: one button per generator of that session, straight to its page on the site. */
  function appendOpenInApp(row, sessionId) {
    if (!sessionId || sessionId !== state.sessionId) return;
    const links = generatorLinks(state.status, sessionId);
    if (links.length === 0) return;
    const product = state.status?.copilotProduct || 'Copilot';
    const names = { image: 'Image', video: 'Video', model: '3D', storyboard: 'Storyboard', audio: 'Audio' };
    // Beside the row's open button, never inside it: a link inside a button is not clickable everywhere.
    const box = document.createElement('div');
    box.className = 'fo-row-app';
    box.append(...links.map((l) => {
      const name = names[l.generator] ?? l.generator;
      const a = document.createElement('a');
      // A product the bridge names wears its own coloured icon (CSS, fo-app-<name>), so the way out is recognised at a glance.
      // shortcut: only one bridged product has an icon in app.css today; a newly bridged product needs its rule there too.
      const own = typeof state.status?.copilotProduct === 'string' && state.status.copilotProduct !== '';
      a.className = own ? `fo-btn fo-app-${product.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : 'fo-btn';
      a.href = l.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      // An icon the size of the row's other buttons, on the name's line: the words are in the tooltip.
      a.textContent = own ? '' : '↗';
      a.title = `Open in ${product}: this ${name} generator${l.folder ? ` (${l.folder})` : ''}`;
      a.setAttribute('aria-label', a.title);
      if (host.openExternal) a.onclick = (e) => { e.preventDefault(); void host.openExternal(l.url); };
      return a;
    }));
    row.append(box);
  }

  /**
   * The Servers card: every preview started once, up or down, until deleted.
   * Hover shows the controls: x stops a running one (only one Senka started,
   * the daemon refuses any other), a stopped one can be started or removed.
   */
  async function renderServers() {
    const sec = $('[data-srv]');
    const list = $('[data-srv-list]');
    if (!sec || !list) return;
    // Only the preview servers made for the repositories: MCP servers are their own tab in System.
    const [previews] = await Promise.allSettled([host.api('/api/servers')]);
    const unavailable = (result) => result.status === 'rejected' && /403|404|only the owner/.test(String(result.reason?.message ?? result.reason));
    sec.hidden = unavailable(previews);
    if (sec.hidden) return;

    const rows = Array.isArray(previews.value?.servers) ? previews.value.servers : [];
    const message = (text, error = false) => Object.assign(document.createElement('p'), {
      className: error ? 'fo-hint fo-err' : 'fo-side-empty fo-srv-empty', textContent: text,
    });
    const notices = [];
    if (previews.status === 'rejected' && !unavailable(previews)) notices.push(message('Preview servers could not be read.', true));
    if (rows.length === 0 && notices.length === 0) notices.push(message('No servers running.'));
    const act = async (btn, what, name) => {
      btn.disabled = true;
      btn.closest('.fo-srv-row')?.setAttribute('data-busy', '1');
      try {
        await host.api(`/api/servers/${what}`, { method: 'POST', body: JSON.stringify({ name }) });
      } catch (err) {
        turn('trace', '', `server ${name}: ${what} failed -- ${String(err?.message ?? err)}`, 'fo-err');
      }
      void renderServers();
    };
    list.replaceChildren(...rows.map((v) => {
      const row = document.createElement('div');
      row.className = 'fo-srv-row';
      row.dataset['up'] = v.up ? '1' : '0';
      row.title = v.error ? `${v.name}: ${v.error}` : `${v.name} — ${v.up ? 'running' : 'stopped'}`;
      const dot = document.createElement('span');
      dot.className = 'fo-sys-dot';
      const name = v.url ? document.createElement('a') : document.createElement('span');
      name.className = 'fo-srv-name';
      name.textContent = v.name;
      if (v.url) { name.href = v.url; name.target = '_blank'; name.rel = 'noopener'; }
      const where = document.createElement('span');
      where.className = 'fo-srv-url';
      where.textContent = v.url ? v.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : '';
      const ctl = document.createElement('span');
      ctl.className = 'fo-srv-ctl';
      const btn = (label, title, what) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fo-srv-btn';
        b.textContent = label;
        b.title = title;
        b.setAttribute('aria-label', `${title}: ${v.name}`);
        b.onclick = () => void act(b, what, v.name);
        return b;
      };
      if (v.up) ctl.append(btn('×', 'Stop this server', 'stop'));
      else {
        if (v.url) ctl.append(btn('▶', 'Start this server', 'start'));
        ctl.append(btn('×', 'Remove from this list', 'delete'));
      }
      row.append(dot, name, where, ctl);
      return row;
    }), ...notices);
  }
  if (typeof setInterval === 'function' && $('[data-srv]')) {
    void renderServers();
    setInterval(() => { if (!document.hidden) void renderServers(); }, 15000);
  }

  async function renderComputers() {
    const sec = $('[data-computers]');
    if (!sec) return;
    let data;
    try {
      data = await host.api('/api/computers');
      if (!data?.self || data.ok === false) throw new Error(data?.error || 'No computer data');
    } catch (e) {
      sec.hidden = true;
      $('[data-computers-alert]').hidden = true;
      clearInterval(computersTimer);
      computersTimer = null;
      if (sysCard.dataset['tab'] === 'computers') $('[data-side-tab="sys"]').click();
      // A hidden tab cannot be clicked, so nothing else would read again: one failure (a restart after ship it) hid it for good.
      // Only "not the owner" (403) stays hidden.
      if (e?.status !== 403) setTimeout(() => void renderComputers(), 30000);
      return;
    }
    const node = (tag, cls, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text });
    const row = (name, tone, details) => {
      const item = node('div', 'fo-comp-row');
      item.dataset.tone = tone;
      const heading = node('div', 'fo-sys-row');
      heading.append(node('span', 'fo-sys-dot'), node('span', 'fo-sys-name', name));
      item.append(heading, ...details.map((text) => node('div', 'fo-comp-detail', text)));
      return item;
    };
    const me = data.self;
    const holders = me.holders || [];
    const details = [`${holders.reduce((sum, h) => sum + h.threads, 0)} of ${me.budgetThreads} threads in use`];
    for (const h of holders) details.push(`${h.what || `process ${h.pid}`} — started ${computerAge(h.since)}`);
    if (me.waiting?.length) details.push(`${me.waiting.length} waiting`);
    const machines = Array.isArray(data.computers) ? data.computers : [];
    sec.replaceChildren(row(me.name, 'ok', details), ...machines.map((c) => {
      const tone = computerTone(c);
      const status = tone === 'off' ? 'turned off' : tone === 'ok' ? 'online' : tone === 'bad' ? c.reach?.why || 'offline' : 'unknown';
      const kind = { pc: 'PC', server: 'Server', 'linux-box': 'Linux box on this PC' }[c.kind] || 'Computer';
      return row(c.label || c.name, tone, [`${kind} — ${status}`, `last seen ${computerAge(c.reach?.at || c.checkedAt)}`]);
    }));
    $('[data-computers-alert]').hidden = !machines.some((c) => computerTone(c) === 'bad');
    sec.hidden = false;
  }
  void renderComputers();

  /**
   * "Connect <app>": the bridged app is named (status.copilotSetup) but its
   * Copilot does not run yet. Opens Settings on the app's key -- the ONE form
   * for it (settings-ui.js appKeySection), whichever way the person came in.
   */
  function appConnectHint(setup, product) {
    const wrap = document.createElement('div');
    wrap.className = 'fo-app-connect';
    const p = document.createElement('p');
    p.className = 'fo-hint';
    p.textContent = setup.keySource
      ? `${product} key saved; ${product} Copilot starts after Senka restarts.`
      : setup.canConnect ? `Connect your ${product} account in Settings.` : `Connect ${product}: make an MCP key in your ${product} account and paste it in Settings.`;
    wrap.append(p);
    if (settings) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn';
      b.dataset['act'] = 'app-key';
      b.textContent = setup.keySource ? `${product} settings` : setup.canConnect ? `Connect ${product}` : `Add ${product} key`;
      b.onclick = () => openSettingsPanel(undefined, 'app-key');
      wrap.append(b);
    }
    return wrap;
  }

  /**
   * The MCP card: the servers that run, each with an x that stops it (and
   * keeps it stopped across restarts), and every other one -- not running,
   * waiting for a login, stopped here -- offered in the search field, started
   * with +. A server switched off in config/mcp.json is not offered.
   */
  async function renderMcp() {
    const sec = $('[data-mcp]');
    const list = $('[data-mcp-list]');
    if (!sec || !list) return;
    let data;
    try {
      data = await host.api('/api/mcp');
    } catch (err) {
      if (/403|404|only the owner/.test(String(err?.message ?? err))) { sec.hidden = true; return; }
      sec.hidden = false;
      list.replaceChildren(Object.assign(document.createElement('p'), { className: 'fo-hint fo-err', textContent: `MCP could not be read: ${String(err?.message ?? err)}` }));
      return;
    }
    if (data?.enabled === false) { sec.hidden = true; return; }
    sec.hidden = false;
    const rows = Array.isArray(data?.scopes?.[0]?.rows) ? data.scopes[0].rows : [];
    const on = rows.filter((r) => r.status === 'connected' || r.status === 'connecting' || r.status === 'failed');
    const off = rows.filter((r) => !on.includes(r) && r.reason !== 'disabled in config/mcp.json');
    $('[data-mcp-count]').textContent = `${rows.filter((r) => r.status === 'connected').length} active`;
    const act = async (what, name) => {
      try {
        await host.api(`/api/mcp/${what}`, { method: 'POST', body: JSON.stringify({ name }) });
      } catch (err) {
        turn('trace', '', `MCP ${name}: ${what} failed -- ${String(err?.message ?? err)}`, 'fo-err');
      }
      void renderMcp();
    };
    // The bridged app's server waiting for its key: a row of its own whose button opens
    // Settings on that key (appKeySection), instead of a + that could only fail.
    const setup = state.status?.copilotSetup;
    const needsKey = (r) => Boolean(setup?.mcpServer) && r.name === setup.mcpServer && Array.isArray(r.missing) && r.missing.length > 0;
    const keyRows = off.filter(needsKey).map((r) => {
      const row = document.createElement('div');
      row.className = 'fo-srv-row';
      row.dataset['up'] = '0';
      row.dataset['tone'] = 'warn';
      row.title = `${r.name}: ${r.reason ?? 'needs a key'}`;
      const dot = document.createElement('span');
      dot.className = 'fo-sys-dot';
      const name = document.createElement('span');
      name.className = 'fo-srv-name';
      name.textContent = r.name;
      const det = document.createElement('span');
      det.className = 'fo-srv-url';
      det.textContent = 'needs your key';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn fo-mcp-key';
      b.dataset['act'] = 'mcp-app-key';
      b.textContent = 'Add key';
      b.title = `Open Settings on the ${state.status?.copilotProduct || r.name} MCP key`;
      b.onclick = () => openSettingsPanel(undefined, 'app-key');
      row.append(dot, name, det, ...(settings ? [b] : []));
      return row;
    });
    list.replaceChildren(...keyRows, ...(on.length === 0 && keyRows.length > 0 ? [] : on.length === 0
      ? [Object.assign(document.createElement('p'), { className: 'fo-side-empty fo-srv-empty', textContent: 'None running. Start one below when a task needs it.' })]
      : on.map((r) => {
        const row = document.createElement('div');
        row.className = 'fo-srv-row';
        row.dataset['up'] = r.status === 'connected' ? '1' : '0';
        row.dataset['tone'] = r.status === 'failed' ? 'bad' : r.status === 'connecting' ? 'warn' : 'ok';
        row.title = r.status === 'connected' ? `${r.name}: ${r.tools} tools` : `${r.name}: ${r.reason ?? r.status}`;
        const dot = document.createElement('span');
        dot.className = 'fo-sys-dot';
        const name = document.createElement('span');
        name.className = 'fo-srv-name';
        name.textContent = r.name;
        const det = document.createElement('span');
        det.className = 'fo-srv-url';
        det.textContent = r.status === 'connected' ? `${r.tools} tools` : r.status === 'connecting' ? 'starting…' : 'failed';
        const ctl = document.createElement('span');
        ctl.className = 'fo-srv-ctl';
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fo-srv-btn';
        b.textContent = '×';
        b.title = 'Stop this MCP server';
        b.setAttribute('aria-label', `Stop this MCP server: ${r.name}`);
        b.onclick = () => { b.disabled = true; void act('stop', r.name); };
        ctl.append(b);
        row.append(dot, name, det, ctl);
        return row;
      })));
    $('[data-mcp-off]').replaceChildren(...off.map((r) => Object.assign(document.createElement('option'), { value: r.name, label: r.reason ?? r.status })));
    const form = $('[data-mcp-add]');
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const pick = $('[data-mcp-pick]');
      const name = pick.value.trim();
      if (!off.some((r) => r.name === name)) { pick.setCustomValidity('Pick a server from the list'); pick.reportValidity(); return; }
      pick.setCustomValidity('');
      pick.value = '';
      // No silent jump to Settings: the "needs your key" row above is lit and its Add key button takes the focus.
      if (settings && off.some((r) => r.name === name && needsKey(r))) {
        const keyBtn = list.querySelector('[data-act="mcp-app-key"]');
        const keyRow = keyBtn?.closest('.fo-srv-row');
        if (keyRow) {
          keyRow.classList.remove('fo-mcp-flash');
          void keyRow.offsetWidth;
          keyRow.classList.add('fo-mcp-flash');
          keyRow.scrollIntoView({ block: 'nearest' });
          keyBtn.focus();
        } else openSettingsPanel(undefined, 'app-key');
        return;
      }
      void act('start', name);
    };
  }
  if (typeof setInterval === 'function' && $('[data-mcp]')) {
    void renderMcp();
    setInterval(() => { if (!document.hidden) void renderMcp(); }, 15000);
  }

  function chip(text, cls = '', title = '') {
    const c = document.createElement('span');
    c.className = `fo-chip ${cls}`.trim();
    c.textContent = text;
    if (title) c.title = title;
    return c;
  }

  // ------------------------------------------------------------------ status

  const mainSenkaEntry = $('[data-main-senka-entry]');
  let refreshMainSenka = null;
  let mainSenkaDialog = null;
  mainSenkaEntry.onclick = () => {
    if (mainSenkaDialog !== null) {
      mainSenkaDialog.showModal();
      void refreshMainSenka();
      return;
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'fo-main-senka';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-labelledby', 'fo-main-senka-title');
    dialog.innerHTML = `
      <header>
        <h2 id="fo-main-senka-title">${tr('Main Senka', 'Glavna Senka')}</h2>
        <button class="fo-btn" type="button" data-main-close>${tr('Close', 'Zatvori')}</button>
      </header>
      <p data-main-total role="status"></p>
      <p class="fo-main-senka-note">${tr('Shows your sessions, older ones too. Left out: sessions someone else opened, and Copilot sessions not confirmed as yours.', 'Prikazane su tvoje sesije, i starije. Izostavljene su sesije koje je otvorio neko drugi i Copilot sesije za koje nije potvrđeno da su tvoje.')}</p>
      <div class="fo-main-senka-rows" data-main-rows></div>
      <p data-main-error role="status"></p>
      <div class="fo-main-senka-chat" data-main-chat aria-live="polite"></div>
      <form>
        <input type="text" required maxlength="1000" aria-label="${tr('Ask Main Senka', 'Pitaj Glavnu Senku')}"
               placeholder="${tr('What is waiting for me?', 'Šta čeka mene?')}">
        <button class="fo-btn fo-primary" type="submit">${tr('Ask', 'Pitaj')}</button>
      </form>`;
    const part = (name) => dialog.querySelector(`[data-main-${name}]`);
    const rows = part('rows');
    const total = part('total');
    const error = part('error');
    const chat = part('chat');
    const form = dialog.querySelector('form');
    const input = form.querySelector('input');
    const ask = form.querySelector('button');
    let reading = false;
    let opening = false;
    let shown = '';
    const formatTime = (at) => new Date(at).toLocaleTimeString(state.lang === 'sr' ? 'sr-Latn' : 'en', { hour: '2-digit', minute: '2-digit' });
    const unavailable = () => tr('The source session is no longer available.', 'Izvorna sesija više nije dostupna.');
    const openSource = async (id) => {
      if (opening) return;
      error.textContent = '';
      opening = true;
      try {
        if (await openSession(id, { fromMainSenka: true })) dialog.close();
        else {
          error.textContent = unavailable();
          void refresh();
        }
      } finally {
        opening = false;
      }
    };
    const sourceButton = (id, label, name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn';
      b.dataset.sourceId = id;
      b.textContent = label;
      if (name) b.setAttribute('aria-label', name);
      b.onclick = () => void openSource(id);
      return b;
    };
    const statusName = (status) => ({
      running: tr('Running', 'Radi'), attention: tr('Needs attention', 'Traži pažnju'),
      question: tr('Waiting for an answer', 'Čeka odgovor'), paused: tr('Paused', 'Pauzirano'),
      exhausted: tr('Needs more steps', 'Traži još koraka'), done: tr('Finished', 'Završeno'),
      'done-open': tr('Open steps', 'Ima otvorenih koraka'), idle: tr('Idle', 'Miruje'),
    })[status] ?? status;
    const refresh = async () => {
      if (!dialog.open || reading) return;
      reading = true;
      try {
        const next = await host.api('/api/main-senka');
        if (!dialog.open) return;
        const measured = formatTime(next.at);
        total.textContent = tr(`${next.total} sessions · ${next.waiting} waiting · ${next.finishedToday} finished today · ${measured}`, `${next.total} sesija · ${next.waiting} čeka · ${next.finishedToday} završeno danas · ${measured}`);
        const mark = JSON.stringify(next.rows);
        if (mark === shown) return;
        shown = mark;
        const focusId = rows.contains(document.activeElement) ? document.activeElement.dataset.sourceId : undefined;
        const list = document.createDocumentFragment();
        for (const { row: r, depth } of nestSessions(next.rows)) {
          const item = document.createElement('section');
          item.className = 'fo-main-senka-row';
          item.style.setProperty('--main-depth', String(depth));
          const title = document.createElement('strong');
          title.textContent = r.title;
          const status = document.createElement('span');
          status.textContent = statusName(r.state);
          item.append(title, status);
          if (r.question) {
            const question = document.createElement('p');
            question.textContent = r.question;
            item.append(question);
          }
          const label = tr('Open source session', 'Otvori izvornu sesiju');
          item.append(sourceButton(r.id, label, `${label}: ${r.title}`));
          list.append(item);
        }
        if (!next.rows.length) list.append(tr('No sessions of yours yet.', 'Još nema tvojih sesija.'));
        rows.replaceChildren(list);
        if (focusId) [...rows.querySelectorAll('[data-source-id]')].find((b) => b.dataset.sourceId === focusId)?.focus();
      } catch {
        total.textContent = tr('Could not refresh. Retrying on the next poll.', 'Pregled trenutno nije osvežen. Pokušaću pri sledećem očitavanju.');
      } finally {
        reading = false;
      }
    };
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const question = input.value.trim();
      if (!question || ask.disabled) return;
      ask.disabled = true;
      error.textContent = '';
      const response = document.createElement('p');
      response.textContent = tr('Reading session status…', 'Čitam stanje sesija…');
      const asked = document.createElement('strong');
      asked.textContent = question;
      const entry = document.createElement('div');
      entry.append(asked, response);
      chat.append(entry);
      try {
        const result = await host.api('/api/main-senka', { method: 'POST', body: JSON.stringify({ text: question }) });
        response.textContent = `${result.answer} · ${formatTime(result.at)}`;
        const cited = new Set([...result.answer.matchAll(/#([1-9]\d*)\b/g)].map((m) => Number(m[1])));
        for (const ref of result.references) {
          if (cited.has(ref.number)) entry.append(sourceButton(ref.id, `#${ref.number} ${ref.title}`));
        }
        input.value = '';
      } catch (e) {
        response.textContent = e?.status === 503
          ? tr('No model is available right now.', 'Trenutno nema dostupnog modela.')
          : e?.status === 409
            ? tr('Main Senka is already answering.', 'Glavna Senka već odgovara na pitanje.')
            : tr('Main Senka could not answer. Try again.', 'Glavna Senka nije mogla da odgovori. Pokušaj ponovo.');
      } finally {
        ask.disabled = false;
      }
    };
    part('close').onclick = () => dialog.close();
    mainSenkaDialog = dialog;
    $('.fo-shell').append(dialog);
    dialog.showModal();
    refreshMainSenka = refresh;
    void refresh();
  };

  async function refreshStatus() {
    // When this poll was ASKED: its answer says nothing about a turn that
    // began after that. See phaseCheck.
    const askedAt = Date.now();
    const railPoll = state.railPoll = (state.railPoll ?? 0) + 1;
    let s;
    try {
      s = await host.api('/api/status');
    } catch {
      renderSystem(null);
      dot.dataset['live'] = 'off';
      return;
    }
    // A session the poll returns unchanged keeps its object, so the rail can
    // keep that row (and the handlers that hold the object) instead of redrawing it.
    const reuse = (prev, list, id) => {
      const before = new Map((Array.isArray(prev) ? prev : []).map((x) => [id(x), x]));
      return list.map((x) => {
        const was = before.get(id(x));
        return was !== undefined && JSON.stringify(was) === JSON.stringify(x) ? was : x;
      });
    };
    if (Array.isArray(s.copilotSessions)) s.copilotSessions = reuse(state.status?.copilotSessions, s.copilotSessions, (x) => x.threadId);
    // The MCP card draws the app's "Add key" row from this; the first status should not wait for its 15 s poll.
    const setupChanged = JSON.stringify(state.status?.copilotSetup) !== JSON.stringify(s.copilotSetup);
    state.status = s;
    if (setupChanged && typeof renderMcp === 'function' && $('[data-mcp]')) void renderMcp();
    state.lang = s.lang === 'sr' ? 'sr' : 'en';
    labelIconPills();
    labelMulti();
    labelEmpty();
    mainSenkaEntry.hidden = s.mainSenka !== true;
    mainSenkaEntry.textContent = tr('Main Senka', 'Glavna Senka');
    void refreshMainSenka?.();
    if (railPoll > (state.railPollApplied ?? 0)) {
      state.railPollApplied = railPoll;
      // An in-flight poll or a cached snapshot can still carry the pre-write flag.
      const rows = (s.sessions ?? []).map((row) => {
        const confirmed = state.doneConfirmed?.get(row.id);
        if (!confirmed) return row;
        const snapshot = s.snapshot?.parts?.sessions;
        if (railPoll <= confirmed.poll || (snapshot && snapshot !== 'fresh')) {
          return { ...row, done: confirmed.done };
        }
        state.doneConfirmed.delete(row.id);
        return row;
      });
      state.sessions = reuse(state.sessions, rows, (x) => x.id);
      const snapshot = s.snapshot?.parts?.sessions;
      if (!snapshot || snapshot === 'fresh') root.senkaReconcileTalks?.(rows);
    }
    state.running = new Set(s.running ?? []);
    if (typeof renderBrowserBtn === 'function') renderBrowserBtn();
    if (typeof paintChat === 'function') paintChat();
    // Every session whose desktop switch is on, not only the one on screen: a
    // switch left running in another session is still clicking.
    state.desktopElsewhere = (s.desktopOn ?? []).filter((id) => id !== state.sessionId);
    // Guarded because src/quiet-main.test.ts evaluates this function's body
    // on its own, where the rest of the page does not exist. In the page it is
    // a hoisted declaration and always present.
    if (typeof renderDesktop === 'function') renderDesktop();
    // The session's merge state arrives with this list, and the compass NEXT
    // reads it: redrawn here, a merge that failed after the turn ended is said
    // without waiting for the next message.
    if (typeof renderBranch === 'function') renderBranch();

    // Nothing from the daemon at large is written into the conversation area.
    // That area belongs to the open session; with none open it stays empty.
    // Owner's rule, 2026-09-24: "if a session is doing something, show it on
    // that session; if nothing is running, why am I looking at this?"
    //
    // Where each of the old announcements lives instead:
    //   - an interrupted turn: the daemon wrote an "interrupted" outcome INTO
    //     that session at startup (closeInterrupted), so opening it says so;
    //   - daemon startup problems: a red chip in the header, below;
    //   - left-over fan-out folders and history size: not the owner's to watch
    //     from a chat window -- still reported by /api/status for tooling.
    // A turn that finished in another tab -- or in the editor panel -- must
    // release this one's composer too, or the buttons stay disabled forever.
    // Not while this tab's own send is still in flight: the daemon lists the
    // session as running only once the turn has started, and a poll landing
    // before that would take Stop away the instant it appeared.
    const sendingHere = state.sending !== 0 && state.sendingTo === state.sessionId;
    // A view with NO session yet is never working either, unless its own
    // first send is creating one -- which `sendingHere` covers.
    if (state.busy && !sendingHere && (state.sessionId === null || !state.running.has(state.sessionId))) {
      working(false);
    }
    // And the panel's head: a turn whose end never reached this tab must not
    // go on saying someone is working. Guarded like renderDesktop above.
    if (typeof phaseCheck === 'function') phaseCheck(sendingHere, askedAt);

    if (typeof renderSystem === 'function') renderSystem(s);
    drawPlanUsage();
    if (typeof renderUpdate === 'function') renderUpdate(s.version);
    if (typeof renderLoginAlert === 'function') renderLoginAlert(s);
    const ready = (s.all ?? []).filter((p) => p.state === 'ready');
    dot.dataset['live'] = ready.length > 0 ? 'on' : 'off';


    // The picker lists everything, with unusable entries disabled and labelled --
    // a name missing from the list reads as "unsupported" when the truth is
    // almost always "no key under that name".
    const keep = modelSel.value;
    modelSel.replaceChildren();
    const auto = document.createElement('option');
    auto.value = '';
    // The same words as the template's first option -- see the note there on
    // why this is not "Auto".
    auto.textContent = 'Any model';
    modelSel.append(auto);
    for (const p of s.all ?? []) {
      const o = document.createElement('option');
      o.value = p.id;
      // Not ready, but its own sign-in would fix it: offered, and choosing it starts that sign-in (modelSel.onchange).
      const fix = p.state === 'ready' ? null : providerRecovery(p);
      const connect = fix?.account === 'codex' || fix?.account === 'claude-code';
      o.textContent = p.state === 'ready' ? p.label : connect ? `${p.label} — connect your subscription` : `${p.label} — ${providerWhy(p)}`;
      if (p.state !== 'ready' && p.why) o.title = p.why;
      o.disabled = p.state !== 'ready' && !connect;
      modelSel.append(o);
    }
    const kept = (s.all ?? []).find((p) => p.id === keep);
    modelSel.value = kept?.state === 'ready' ? keep : '';
    syncPick();

    micBtn.hidden = s.voice?.available !== true;
    // The reason travels WITH the button. Hidden, it says why on hover, and
    // Settings prints it in full. A control that vanishes without a word is
    // indistinguishable from one that was never built -- which is exactly how
    // dictation looked while the key was absent from the daemon (2026-09-26).
    micBtn.title = s.voice?.available === true ? 'dictate' : `dictation unavailable: ${s.voice?.why ?? 'reason not reported'}`;

    // Offered only where something would start the daemon again. A daemon
    // run by hand answers false, and the button stays away rather than
    // becoming a one-click way to lose the server and this page with it.
    restartBtn.hidden = s.restart?.available !== true;
    // A restart already waiting for running work: the button now offers the
    // one thing left, cutting that work off, and says what it would cut.
    restartWaitingFor = s.restart?.pending?.waitingFor ?? null;
    if (restartBtn.dataset['armed'] !== '1') restartBtn.title = restartIdleTitle();
    // Said above the composer while it lasts: a message sent now is kept and runs after the restart (daemon.ts holdForRestart).
    const restartWait = $('[data-restart-wait]');
    if (restartWait) {
      restartWait.hidden = !s.restart?.pending;
      // Guarded: quiet-main.test.ts runs refreshStatus alone, without tr().
      if (typeof tr === 'function') restartWait.textContent = tr('Senka is waiting to restart onto new code. A message you send now is saved and starts by itself when Senka is back.', 'Senka čeka restart da učita novi kod. Poruka koju sada pošalješ biće sačuvana i pokrenuće se sama čim se Senka vrati.');
    }

    // The count is on the rail button so it is visible with the rail closed --
    // otherwise you have to open the list to learn that anything is running.
    const badge = $('[data-running]');
    badge.hidden = state.running.size === 0;
    badge.textContent = String(state.running.size);

    renderSessions();
    void refreshJobs();
  }

  /**
   * Which ticked sessions are still deletable, and what the bar should say.
   *
   * Recomputed from the LIVE list on every redraw rather than trusted: a
   * session someone else deleted, or one that started a turn since it was
   * ticked, must stop counting towards "Delete 3" -- otherwise the batch
   * reports a number it cannot deliver.
   */
  function selectionState() {
    const live = new Set(state.sessions.map((s) => s.id));
    for (const id of [...state.selected]) if (!live.has(id)) state.selected.delete(id);

    const ids = [...state.selected].filter((id) => !state.running.has(id));
    // Ticked but now running. Counted so the bar can SAY they are being
    // skipped: silently deleting fewer than the number on the button is the
    // one outcome nobody could have predicted from the interface.
    const skipped = state.selected.size - ids.length;
    return { ids, skipped };
  }

  function renderBatch() {
    const bar = $('[data-batch]');
    const { ids, skipped } = selectionState();

    // A failure notice from the previous batch is cleared the moment the
    // person selects again -- it describes a run that is over.
    bar.classList.remove('fo-batch-bad');

    bar.hidden = state.selected.size === 0;
    if (bar.hidden) return;

    $('[data-batch-count]').textContent =
      `${state.selected.size} selected` + (skipped > 0 ? ` · ${skipped} running, kept` : '');

    const go = $('[data-act="batch-del"]');
    // Re-armed on every redraw. An armed button that survives a poll is a
    // confirm the person may have stopped looking at.
    go.dataset['armed'] = '0';
    go.disabled = ids.length === 0;
    go.textContent = ids.length === 0 ? 'nothing to delete' : `Delete ${ids.length}`;
  }

  /**
   * How many rows the rail draws at once.
   *
   * Named because the filters depend on WHERE it is applied: filtering has to
   * happen first, or a match at row 41 stays invisible while the box says it
   * found nothing -- which reads as the filter being broken rather than as a
   * cap doing its job.
   */
  const SESSION_ROWS = 40;
  // Named states of a Copilot turn (docs/PLAN-copilot-faza-a-poverenje.md A2), as the site's panel words them.
  const TURN_STATE_LABEL = {
    preparing: 'Preparing', answered: 'Answered', actions_applied: 'Setup applied',
    actions_partial: 'Setup partly applied', awaiting_run: 'Waiting for your Run', failed: 'Failed',
  };

  /**
   * The repository a session belongs to, as one comparable key.
   *
   * `repo` is the daemon's answer (src/session-repo.ts): the main checkout, so
   * every worktree of one repository shares it. An older daemon sends only
   * `workDir`, and then the folder is the best there is. Either way one path
   * spelled two ways -- slashes, a trailing slash, a drive letter's case -- is
   * one entry: measured 2026-09-28, `senka` was offered twice for exactly that.
   */
  function repoKey(s) {
    const p = s ? (s.repo ?? s.workDir ?? '') : '';
    return typeof p === 'string' ? p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
  }

  /** A session transferred into another repository (its worktree is a granted repo's) belongs to THAT repository. */
  function sessionRepo(snap) {
    const moved = snap.movedTo?.dir;
    const there = moved && Array.isArray(snap.repos) ? snap.repos.find((r) => repoKey({ repo: r.dir }) === repoKey({ repo: moved })) : undefined;
    if (there !== undefined && typeof there.repo === 'string') return there.repo;
    return typeof snap.workDir === 'string' ? snap.workDir : null;
  }

  /**
   * Which sessions survive the two filters.
   *
   * A pure function over a list, not a method over the DOM: it is the piece
   * worth testing, and a test that had to build a rail to ask "does the word
   * match" would be testing the rail.
   *
   * The word matches the NAME as shown, including a derived one -- the owner
   * is looking for the row they can see -- OR what was said in the session:
   * the daemon's answer for that same word (state.textSearch, filled by
   * openTextSearch from /api/sessions/search) adds its hits. They pass the
   * same done/repo rules as a name match, over the same rows.
   */
  /** A pasted PR or issue (#123, owner/repo#123, a github.com pull or issues link), as github-ref.ts reads it, or null. */
  function githubRefOf(text) {
    const t = String(text ?? '').trim();
    let m = /^#?(\d{1,9})$/.exec(t);
    if (m) return { repo: null, number: Number(m[1]) };
    m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,9})$/.exec(t);
    if (m) return { repo: m[1].toLowerCase(), number: Number(m[2]) };
    m = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(pull|issues)\/(\d{1,9})(?:[/?#].*)?$/.exec(t);
    return m ? { repo: m[1].toLowerCase(), number: Number(m[3]), kind: m[2] === 'pull' ? 'pr' : 'issue' } : null;
  }

  /** The sessions linked to a ref (docs/PLAN-github-pr-i-issue.md, part 14). */
  function githubLinked(sessions, ref) {
    return sessions.filter((s) => (s.github ?? []).some((g) => g.number === ref.number && (ref.repo === null || String(g.repo).toLowerCase() === ref.repo) && (ref.kind === undefined || g.kind === ref.kind)));
  }

  function filterSessions(sessions, word, repo, exclude = false) {
    const inRepo = (s) => repo === '' || (repoKey(s) === repoKey({ repo })) !== exclude;
    const w = word.trim().toLowerCase();
    // A pasted PR or issue finds the sessions linked to it; a bare "#123" no session links stays a tag search.
    const ref = w !== '' && typeof githubRefOf === 'function' ? githubRefOf(w) : null;
    if (ref !== null) {
      const linked = githubLinked(sessions, ref).filter(inRepo);
      const remote = state.githubSearch;
      if (remote?.word === w) {
        return sessions.filter((s) => (remote.ids.has(s.id) || linked.includes(s)) && inRepo(s));
      }
      if (linked.length > 0 || ref.repo !== null) return linked;
    }
    // Kept inside this pure filter because rail tests run the function alone.
    const matches = (name, tags) => {
      const words = w.split(/\s+/).filter((x) => x !== '');
      const n = name.toLowerCase();
      return words.every((x) => (x.startsWith('#') && x.length > 1
        ? tags.includes(x.slice(1))
        : n.includes(x) || tags.some((t) => t.includes(x.replace(/^#/, '')))));
    };
    const showDone = (() => {
      try { return localStorage.getItem(key('show-done')) === '1'; } catch { return false; }
    })();
    // `done` is a fact about the SESSION and lives on the daemon (TODO -167):
    // every device reads the same flag off the payload, so the rail matches
    // across 127.0.0.1, localhost and a phone. localStorage only keeps the
    // per-device eye (show-done) toggle above.
    return sessions.filter((s) => {
      if (!showDone && s.done === true && s.id !== state.sessionId) return false;
      if (!inRepo(s)) return false;
      if (w === '') return true;
      if (state.textSearch?.word === w && state.textSearch.hits?.has(s.id)) return true;
      return matches(s.title || s.id, [...(state.personal?.tags?.[s.id] ?? []), ...(s.autoTags ?? [])]);
    });
  }

  /** The conversation result for this session and the word still in the box. */
  function textHitOf(id) {
    const said = state.textSearch;
    if (!said || said.word !== String(state.filterWord ?? '').trim().toLowerCase()) return null;
    return said.hits?.get(id) ?? null;
  }

  /** Your tags, the most used first: the chips under the find box and the suggestions. */
  function allTags() {
    const count = new Map();
    for (const list of Object.values(state.personal.tags)) for (const t of list) count.set(t, (count.get(t) ?? 0) + 1);
    // Keep the rail short. Every topic is searchable, even outside the most common suggestions.
    const personal = new Set(count.keys());
    let showDone = false;
    try { showDone = localStorage.getItem(key('show-done')) === '1'; } catch {}
    for (const s of state.sessions) {
      if (s.done && s.id !== state.sessionId && !showDone) continue;
      for (const t of s.autoTags ?? []) {
        if (!state.personal.tags[s.id]?.includes(t)) count.set(t, (count.get(t) ?? 0) + 1);
      }
    }
    const sorted = [...count.keys()].sort((a, b) => count.get(b) - count.get(a) || a.localeCompare(b));
    return sorted.filter((t, i) => i < 8 || personal.has(t));
  }

  /** Puts `#tag` in the find box, or takes it out when it is already there. */
  function toggleFindTag(tag) {
    const words = state.filterWord.trim().split(/\s+/).filter((x) => x !== '');
    const mark = `#${tag}`;
    const next = words.includes(mark) ? words.filter((x) => x !== mark) : [...words, mark];
    state.filterWord = next.join(' ');
    const box = $('[data-session-find]');
    if (box) box.value = state.filterWord;
    try { localStorage.setItem(key('session-filter-word'), state.filterWord); } catch {}
    saveRail({ word: state.filterWord });
    renderSessions();
  }

  /** The chips under the find box: every tag you use, a click filters by it. */
  function renderTagChips() {
    const bar = $('[data-rail-tags]');
    if (!bar) return;
    const tags = allTags();
    bar.hidden = tags.length === 0;
    const on = new Set(state.filterWord.toLowerCase().split(/\s+/));
    bar.replaceChildren(...tags.map((t) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'fo-rail-tag';
      chip.textContent = `#${t}`;
      chip.setAttribute('aria-pressed', on.has(`#${t}`) ? 'true' : 'false');
      chip.onclick = () => toggleFindTag(t);
      return chip;
    }));
  }

  function sessionFolder(row, byId, membership) {
    const seen = new Set();
    let id = row.id;
    seen.add(id);
    // A linked session (session-links.ts) follows its main one, like a sub-session its task.
    for (let parent = row.parent ?? row.linkedTo; parent && !seen.has(parent); parent = byId.get(id)?.parent ?? byId.get(id)?.linkedTo) {
      seen.add(parent);
      id = parent;
    }
    return membership[id] ?? '';
  }

  function folderFor(row) {
    return sessionFolder(row, new Map(state.sessions.map((s) => [s.id, s])), state.personal.folderBySession);
  }

  function applyFolders(data) {
    state.personal.folders = data.folders ?? [];
    state.personal.folderBySession = data.folderBySession ?? {};
    if (state.selectedFolder && !state.personal.folders.some((f) => f.id === state.selectedFolder)) state.selectedFolder = null;
  }

  let folderWrites = Promise.resolve();
  function saveFolder(body) {
    const next = folderWrites.then(() => writeFolder(body));
    folderWrites = next.then(() => undefined, () => undefined);
    return next;
  }

  async function writeFolder(body) {
    const status = $('[data-folder-status]');
    status.textContent = '';
    try {
      const result = await host.api('/api/me/folders', { method: 'POST', body: JSON.stringify(body) });
      state.folderRevision++;
      applyFolders(result);
      renderSessions();
      return true;
    } catch (e) {
      status.textContent = tr('Folder change failed', 'Promena foldera nije uspela') + ' — ' + String(e);
      return false;
    }
  }

  function folderDialog(action, row = null) {
    const folder = state.personal.folders.find((f) => f.id === state.selectedFolder);
    const move = action === 'move';
    const title = move ? tr('Move to folder', 'Premesti u folder') :
      action === 'create' ? tr('New folder', 'Novi folder') : tr('Edit folder', 'Uredi folder');
    const dialog = document.createElement('dialog');
    dialog.className = 'fo-folder-dialog';
    dialog.setAttribute('aria-label', title);
    const form = document.createElement('form');
    const label = document.createElement('label');
    label.textContent = title;
    const field = document.createElement(move ? 'select' : 'input');
    if (move) {
      field.add(new Option(tr('No folder', 'Bez foldera'), ''));
      for (const f of state.personal.folders) field.add(new Option(f.name, f.id));
      field.value = folderFor(row);
    } else {
      field.required = true;
      field.maxLength = 80;
      field.value = action === 'rename' ? folder.name : '';
    }
    label.append(field);
    form.append(label);
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'fo-btn fo-primary';
    submit.textContent = move ? tr('Move', 'Premesti') : tr('Save', 'Sačuvaj');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'fo-btn';
    cancel.textContent = tr('Cancel', 'Otkaži');
    cancel.onclick = () => dialog.close();
    form.append(submit, cancel);
    if (move && row.chatSession === undefined && !row.parent) {
      const chat = document.createElement('button');
      chat.type = 'button';
      chat.className = 'fo-btn';
      chat.textContent = tr('Move to Chats', 'Premesti u Četove');
      chat.onclick = async () => {
        chat.disabled = true;
        try {
          await host.api('/api/session/' + row.id + '/mode', { method: 'POST', body: JSON.stringify({ chatSession: true }) });
          if (state.sessionId === row.id) setConversation(true);
          chooseCategory(true);
          dialog.close();
          await refreshStatus();
        } catch (e) { error.textContent = String(e); chat.disabled = false; }
      };
      form.append(chat);
    }
    const error = document.createElement('div');
    error.setAttribute('role', 'alert');
    const save = async (body) => {
      if (submit.disabled) return;
      for (const b of form.querySelectorAll('button')) b.disabled = true;
      if (await saveFolder(body)) dialog.close();
      else {
        error.textContent = $('[data-folder-status]').textContent;
        for (const b of form.querySelectorAll('button')) b.disabled = false;
      }
    };
    form.onsubmit = (ev) => {
      ev.preventDefault();
      if (move && folderFor(row) === field.value) return dialog.close();
      void save(move ? { action, session: row.id, folder: field.value } : { action, folder: folder?.id, name: field.value });
    };
    if (action === 'rename') {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'fo-btn fo-btn-danger';
      remove.textContent = tr('Remove folder', 'Ukloni folder');
      remove.onclick = () => void save({ action: 'remove', folder: folder.id });
      form.append(remove);
    }
    form.append(error);
    dialog.append(form);
    // Inside the shell: the colours and fonts are defined there.
    $('.fo-shell').append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    field.focus();
  }

  /** Link a session under a main one, or undo it with ''; the rail redraws from the daemon's answer (src/session-links.ts). */
  async function linkSession(s, main) {
    const status = $('[data-folder-status]');
    status.textContent = '';
    try {
      await host.api(`/api/session/${s.id}/link`, { method: 'POST', body: JSON.stringify({ main }) });
      await refreshStatus();
      return true;
    } catch (e) {
      status.textContent = tr('Linking failed', 'Vezivanje nije uspelo') + ' — ' + String(e);
      return false;
    }
  }

  /** Which main session a session is linked to, as a choice: what the drag does, for the keyboard and a phone. */
  function linkDialog(s) {
    const title = tr('Main session of', 'Glavna sesija za') + ` „${s.title || s.id.slice(0, 8)}“`;
    const dialog = document.createElement('dialog');
    dialog.className = 'fo-folder-dialog';
    dialog.setAttribute('aria-label', title);
    const form = document.createElement('form');
    const label = document.createElement('label');
    label.textContent = title;
    const field = document.createElement('select');
    field.add(new Option(tr('Not linked', 'Nije vezana'), ''));
    // One level: only a session that is neither linked nor a sub-session can be a main one.
    for (const m of state.sessions) {
      if (m.id !== s.id && !m.parent && !m.linkedTo && m.copilot !== true && (m.done !== true || m.id === s.linkedTo)) field.add(new Option(m.title || m.id.slice(0, 8), m.id));
    }
    field.value = s.linkedTo ?? '';
    label.append(field);
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'fo-btn fo-primary';
    submit.textContent = tr('Save', 'Sačuvaj');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'fo-btn';
    cancel.textContent = tr('Cancel', 'Otkaži');
    cancel.onclick = () => dialog.close();
    const error = document.createElement('div');
    error.setAttribute('role', 'alert');
    form.append(label, submit, cancel, error);
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (field.value === (s.linkedTo ?? '')) return dialog.close();
      submit.disabled = true;
      if (await linkSession(s, field.value)) dialog.close();
      else {
        error.textContent = $('[data-folder-status]').textContent;
        submit.disabled = false;
      }
    };
    dialog.append(form);
    $('.fo-shell').append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    field.focus();
  }

  /** What the two buttons send, as the person's own message; the worker answers with `main_card` (src/session-links.ts). */
  function cardCommands() {
    return {
      pull: {
        label: tr('Update this session from the main one', 'Ažuriraj ovu iz glavne'),
        prompt: tr('Update this session from the main one: read its state card with main_card (op read). Say what changed and what it means for this session.', 'Ažuriraj ovu sesiju iz glavne: pročitaj karton stanja glavne sesije alatom main_card (op read), pa reci šta se promenilo i šta to menja za posao u ovoj sesiji.'),
      },
      push: {
        label: tr('Update the main session from this one', 'Ažuriraj glavnu iz ove'),
        prompt: tr('Update the main session from this one: use main_card to read the state card, then update it with the current facts this session established. Say what was applied and what awaits my decision.', 'Ažuriraj glavnu iz ove sesije: pročitaj karton stanja alatom main_card (op read), pa upiši (op update) ono što je ova sesija utvrdila kao trenutno stanje. Reci šta je ušlo, a šta čeka moju odluku.'),
      },
      write: {
        label: tr('Write the card from this conversation', 'Napiši karton iz ovog razgovora'),
        prompt: tr('Write or update the state card from this conversation using main_card (op read, then op update). Keep current facts by section, one fact per line. Replace or remove facts that are no longer true.', 'Napiši ili dopuni karton stanja ove sesije iz ovog razgovora alatom main_card (op read, pa op update): samo trenutno stanje, jedna činjenica po redu, po odeljcima; ono što više ne važi zameni ili ukloni.'),
      },
    };
  }

  /**
   * The state card of the open session's group (src/session-links.ts): read it,
   * fix a line by hand, answer the changes that wait, go back a version, and
   * the commands that make a worker read or write it.
   */
  async function cardDialog() {
    const id = state.sessionId;
    if (id === null) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'fo-folder-dialog fo-card-dialog';
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };
    const btn = (text, run, cls = 'fo-btn') => {
      const b = el('button', cls, text);
      b.type = 'button';
      b.onclick = run;
      return b;
    };
    const error = el('div');
    error.setAttribute('role', 'alert');
    const body = el('div', 'fo-card-body');
    const draw = (r) => {
      const who = (from) => (from === 'owner' ? tr('you', 'ti') : r.names[from] ?? from.slice(0, 8));
      const { card } = r;
      const head = el('h3', '', `${tr('State card', 'Karton stanja')} — ${r.names[r.main] ?? ''}`);
      dialog.setAttribute('aria-label', head.textContent);
      const meta = el('p', 'fo-hint', card.version === 0
        ? tr('Empty. It holds what is true NOW, one fact per line; linked sessions read it instead of the whole conversation.', 'Prazan. U njemu piše šta je SADA tačno, jedna činjenica po redu; vezane sesije čitaju njega umesto celog razgovora.')
        : `${tr('version', 'verzija')} ${card.version} · ${card.lines.length} ${tr('lines', 'redova')} · ${tr('linked sessions', 'vezane sesije')}: ${r.linked.length}`);
      const save = async (change) => {
        error.textContent = '';
        try {
          draw(await host.api(`/api/session/${id}/card`, { method: 'POST', body: JSON.stringify({ ...change, expectedMain: r.main, expectedVersion: card.version }) }));
          void refreshStatus();
        } catch (e) {
          error.textContent = String(e);
          error.scrollIntoView({ block: 'nearest' });
        }
      };
      const parts = [head, meta];
      if (card.pending.length > 0) {
        parts.push(el('h4', '', tr('Waiting for your decision', 'Čeka tvoju odluku')));
        for (const p of card.pending) {
          const old = card.lines.find((l) => l.id === p.line);
          const item = el('div', 'fo-card-line fo-card-pending');
          item.append(
            el('span', '', `${who(p.from)}: „${old?.text ?? '—'}“ → ${p.text === null ? tr('remove', 'ukloniti') : `„${p.text}“`}`),
            btn(tr('Accept', 'Prihvati'), () => void save({ op: 'resolve', pending: p.id, accept: true }), 'fo-btn fo-primary'),
            btn(tr('Reject', 'Odbij'), () => void save({ op: 'resolve', pending: p.id, accept: false })),
          );
          parts.push(item);
        }
      }
      for (const section of [...new Set(card.lines.map((l) => l.section))]) {
        parts.push(el('h4', '', section));
        for (const l of card.lines.filter((x) => x.section === section)) {
          const item = el('div', 'fo-card-line');
          const text = el('span', '', l.text);
          const from = el('small', '', `${l.at.slice(0, 10)} · ${who(l.from)}`);
          const edit = btn('✎', () => {
            const field = el('input');
            field.value = l.text;
            field.maxLength = 400;
            field.setAttribute('aria-label', tr('Line text', 'Tekst reda'));
            field.onkeydown = (ev) => {
              if (ev.key === 'Enter') {
                ev.preventDefault();
                if (field.value.trim() !== '' && field.value !== l.text) void save({ op: 'change', set: [{ id: l.id, text: field.value }] });
                else field.replaceWith(text);
              } else if (ev.key === 'Escape') {
                ev.preventDefault();
                field.replaceWith(text);
              }
            };
            text.replaceWith(field);
            field.focus();
          });
          edit.title = tr('Edit this line', 'Ispravi ovaj red');
          edit.setAttribute('aria-label', `${edit.title}: ${l.text}`);
          const drop = btn('✕', () => void save({ op: 'change', remove: [l.id] }));
          drop.title = tr('Remove this line', 'Ukloni ovaj red');
          drop.setAttribute('aria-label', `${drop.title}: ${l.text}`);
          item.append(text, from, edit, drop);
          parts.push(item);
        }
      }
      // A new line by hand.
      const add = el('form', 'fo-card-add');
      const sec = el('input');
      sec.placeholder = tr('Section (Blender, Unreal, Measures…)', 'Odeljak (Blender, Unreal, Mere…)');
      sec.maxLength = 60;
      sec.setAttribute('aria-label', tr('Section', 'Odeljak'));
      const txt = el('input');
      txt.placeholder = tr('One fact that is true now', 'Jedna činjenica koja sada važi');
      txt.maxLength = 400;
      txt.setAttribute('aria-label', tr('New line', 'Novi red'));
      const go = el('button', 'fo-btn', tr('Add', 'Dodaj'));
      go.type = 'submit';
      add.append(sec, txt, go);
      add.onsubmit = (ev) => {
        ev.preventDefault();
        if (sec.value.trim() !== '' && txt.value.trim() !== '') void save({ op: 'change', set: [{ section: sec.value, text: txt.value }] });
      };
      parts.push(add);
      // The commands: sent as the person's message to the open session, which then works with the card.
      const commands = cardCommands();
      const run = (key) => btn(commands[key].label, () => {
        dialog.close();
        void send(false, commands[key].prompt);
      }, 'fo-btn fo-primary');
      const foot = el('div', 'fo-card-foot');
      foot.append(...(r.isMain ? [run('write')] : [run('pull'), run('push')]));
      if (card.versions.length > 1) {
        const back = el('select');
        back.setAttribute('aria-label', tr('Go back to a version', 'Vrati na verziju'));
        back.add(new Option(tr('Go back to a version…', 'Vrati na verziju…'), ''));
        for (const v of [...card.versions].reverse().slice(1)) back.add(new Option(`${v.version} · ${v.at.slice(0, 16).replace('T', ' ')} · ${who(v.from)}`, String(v.version)));
        back.onchange = () => { if (back.value !== '') void save({ op: 'restore', version: Number(back.value) }); };
        foot.append(back);
      }
      foot.append(btn(tr('Close', 'Zatvori'), () => dialog.close()));
      parts.push(foot);
      body.replaceChildren(...parts);
    };
    dialog.append(body, error);
    $('.fo-shell').append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    try {
      draw(await host.api(`/api/session/${id}/card`));
    } catch (e) {
      error.textContent = tr('The card could not be read', 'Karton nije pročitan') + ' — ' + String(e);
      body.replaceChildren(btn(tr('Close', 'Zatvori'), () => dialog.close()));
    }
  }

  /**
   * The open session's place in its group, in the header: a linked one names
   * its main session and has the two commands; a main one opens its card.
   */
  function renderLinkBar() {
    const bar = $('[data-context-link]');
    if (!bar) return;
    const s = state.sessions.find((x) => x.id === state.sessionId);
    const main = s?.linkedTo ? state.sessions.find((x) => x.id === s.linkedTo) : undefined;
    const signature = JSON.stringify([s?.id, s?.linkedTo, main?.title, s?.cardStale, s?.linked, s?.cardPending, s?.cardVersion, lang()]);
    if (bar.dataset.signature === signature) return;
    bar.dataset.signature = signature;
    bar.replaceChildren();
    bar.hidden = !(s?.linkedTo || s?.linked);
    if (bar.hidden) return;
    const button = (text, title, run) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-context-linkbtn';
      b.textContent = text;
      b.title = title;
      b.onclick = run;
      bar.append(b);
      return b;
    };
    if (s.linkedTo) {
      const name = main?.title || s.linkedTo.slice(0, 8);
      button(`↳ ${name}`, tr('Linked to this main session — open its state card', 'Vezana uz ovu glavnu sesiju — otvori njen karton stanja'), () => void cardDialog());
      // "Stale" sits on the button that cures it, so a long main name never cuts the word off.
      const commands = cardCommands();
      for (const [mark, key] of [[s.cardStale ? `↓ ${tr('stale', 'zastarela')}` : '↓', 'pull'], ['↑', 'push']]) {
        const { label, prompt } = commands[key];
        const b = button(mark, label, () => void send(false, prompt));
        b.setAttribute('aria-label', label);
        if (key === 'pull' && s.cardStale) b.dataset['kind'] = 'stale';
      }
    } else {
      const open = button(`${tr('Card', 'Karton')} · ${tr('linked', 'vezane')}: ${s.linked}${s.cardPending ? ` · ${tr('to decide', 'za odluku')}: ${s.cardPending}` : ''}`,
        tr('Main session — open its state card', 'Glavna sesija — otvori karton stanja'), () => void cardDialog());
      if (s.cardPending) open.dataset['kind'] = 'waits';
    }
  }

  /** The folder picked above the list; its chip takes the focus. */
  function selectFolder(id) {
    state.selectedFolder = id;
    renderSessions();
    [...($('[data-rail-folders]')?.children ?? [])].find((c) => c.getAttribute('aria-pressed') === 'true')?.focus();
  }

  function chooseCategory(chats) {
    state.chats = chats;
    try { localStorage.setItem(key('category'), chats ? 'chat' : 'work'); } catch {}
    if (state.sessionId === null && state.workspaceMode !== 'creative') setConversation(chats);
    renderSessions();
  }

  function setConversation(chat) {
    state.chatSession = chat;
    state.chatPlanAt = null;
    multiFor = chat ? state.sessionId : null;
    if (chat || multiNext === 'chat' || multiNext === 'subtasks') setMultiNext(chat ? 'chat' : null);
  }

  function renderCategories() {
    const bar = $('[data-categories]');
    bar.hidden = state.workspaceMode === 'creative';
    bar.setAttribute('aria-label', tr('Conversations', 'Razgovori'));
    $('[data-session-find]').placeholder = state.chats ? tr('Search chats', 'Pretraži četove') : tr('Find a session or a word in it', 'Pretraži sesije');
    const add = $('[data-act="new"]');
    add.title = state.chats && !bar.hidden ? tr('New chat', 'Novi čet') : tr('New session', 'Nova sesija');
    add.setAttribute('aria-label', add.title);
    for (const button of bar.children) {
      const chats = button.dataset.kind === 'chat';
      button.textContent = chats ? tr('Chat sessions', 'Četovi') : tr('Sessions', 'Sesije');
      button.setAttribute('aria-pressed', String(state.chats === chats));
      button.onclick = () => chooseCategory(chats);
    }
  }

  function renderFolderChips() {
    const bar = $('[data-rail-folders]');
    if (!bar) return;
    bar.hidden = !state.personal.loaded || state.workspaceMode === 'creative';
    if (bar.hidden) return;
    const { folders } = state.personal;
    const signature = JSON.stringify([folders, state.selectedFolder, state.filterExclude, state.chats, lang()]);
    if (bar.dataset.signature === signature) return;
    bar.dataset.signature = signature;
    bar.replaceChildren();
    const button = (label, run) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-rail-tag';
      b.textContent = label;
      b.onclick = run;
      bar.append(b);
      return b;
    };
    const choose = (id, name) => {
      const b = button(name, () => selectFolder(id));
      b.setAttribute('aria-pressed', String(id === state.selectedFolder));
      if (id !== null) b.dataset.folderTarget = id;
    };
    choose(null, state.chats ? tr('All chats', 'Svi četovi') : tr('All sessions', 'Sve sesije'));
    choose('', tr('No folder', 'Bez foldera'));
    for (const f of folders) choose(f.id, f.name);
    // Hides the chosen folder (and the repository chosen in the select) instead of showing only it.
    const ex = button('≠ ' + tr('Exclude', 'Izuzmi'), () => {
      state.filterExclude = !state.filterExclude;
      try { localStorage.setItem(key('session-filter-exclude'), state.filterExclude ? '1' : '0'); } catch {}
      renderSessions();
    });
    ex.dataset.sessionExclude = '';
    ex.setAttribute('aria-pressed', String(state.filterExclude));
    ex.title = tr('Show every session EXCEPT the chosen folder', 'Prikaži sve sesije OSIM izabranog foldera');
    button('+ Folder', () => folderDialog('create'));
    if (state.selectedFolder) button(tr('Edit folder', 'Uredi folder'), () => folderDialog('rename'));
  }

  /** Reads your tags and bookmarks from the daemon; a failure keeps the last ones and says so. */
  async function loadPersonal() {
    const revision = state.folderRevision;
    try {
      const r = await host.api('/api/me/personal');
      Object.assign(state.personal, { loaded: true, bookmarks: Array.isArray(r.bookmarks) ? r.bookmarks : [], tags: r.tags && typeof r.tags === 'object' ? r.tags : {} });
      if (revision === state.folderRevision) applyFolders(r);
      const status = $('[data-folder-status]');
      if (status) status.textContent = '';
      // Its failure keeps this device's own parked list and filters, and never the tags from drawing.
      await applyRailFromDaemon(r).catch((e) => console.warn('parked sessions and list setup not synced:', e));
    } catch (e) {
      const status = $('[data-folder-status]');
      if (status) status.textContent = tr('Could not load personal folders', 'Učitavanje ličnih foldera nije uspelo') + ' — ' + String(e);
      console.warn('tags and bookmarks not loaded:', e);
      return;
    }
    renderSessions();
  }

  /**
   * Parked sessions and the list setup (show completed, folder, find word) are
   * the person's, on the daemon (src/personal.ts), so the phone and the desktop
   * show the same rail (owner, 2026-11-21). localStorage stays as this
   * device's copy for the first paint.
   *
   * Carried over once, MERGED: parked ids this browser kept before are added
   * to the daemon's, never replaced by its empty list; a rail setup the daemon
   * has never seen is seeded from this device's values.
   */
  async function applyRailFromDaemon(r) {
    if (!Array.isArray(r.parked)) return; // an older daemon: keep this device's own
    const local = [...state.parked];
    let parked = r.parked;
    const missing = local.filter((id) => !parked.includes(id));
    let moved = false;
    try { moved = localStorage.getItem(key('parked-moved')) === '1'; } catch {}
    if (!moved && missing.length > 0) {
      const w = await host.api('/api/me/parked', { method: 'POST', body: JSON.stringify({ sessions: missing, parked: true }) });
      if (Array.isArray(w.parked)) parked = w.parked;
    }
    try { localStorage.setItem(key('parked-moved'), '1'); } catch {}
    state.parked = new Set(parked);
    try { localStorage.setItem(key('parked'), JSON.stringify(parked)); } catch {}

    if (r.rail === null || typeof r.rail !== 'object') {
      let showDone = false;
      try { showDone = localStorage.getItem(key('show-done')) === '1'; } catch {}
      await host.api('/api/me/rail', { method: 'POST', body: JSON.stringify({ showDone, repo: state.filterRepo, word: state.filterWord }) });
      return;
    }
    try { localStorage.setItem(key('show-done'), r.rail.showDone === true ? '1' : '0'); } catch {}
    paintShowDone(r.rail.showDone === true);
    // Not while this device is typing: its own word is on the way, and the daemon's would make the box jump.
    const findBox = $('[data-session-find]');
    if (railWordTimer === 0 && (findBox === null || document.activeElement !== findBox) && typeof r.rail.word === 'string') {
      state.filterWord = r.rail.word;
      if (findBox) findBox.value = state.filterWord;
      try { localStorage.setItem(key('session-filter-word'), state.filterWord); } catch {}
    }
    if (typeof r.rail.repo === 'string') {
      state.filterRepo = r.rail.repo;
      const sel = $('[data-session-repo]');
      if (sel) sel.value = state.filterRepo;
    }
  }

  /** This row only, so another device parking a different row is not undone. */
  function saveParked(id, on) {
    void host.api('/api/me/parked', { method: 'POST', body: JSON.stringify({ sessions: [id], parked: on }) })
      .catch((e) => console.warn('parked session not stored:', e));
  }

  let railWordTimer = 0;
  /** Sends one field of the list setup; the find word waits until typing pauses, so a phone does not get every key. */
  function saveRail(patch) {
    const send = (p) => void host.api('/api/me/rail', { method: 'POST', body: JSON.stringify(p) })
      .catch((e) => console.warn('list setup not stored:', e));
    if (patch.word === undefined) { send(patch); return; }
    clearTimeout(railWordTimer);
    railWordTimer = setTimeout(() => { railWordTimer = 0; send(patch); }, 700);
  }

  /** The eye's pressed state and its tooltip, which names the state the list is IN, then what a click does. */
  function paintShowDone(v) {
    const btn = $('[data-act="show-done"]');
    if (!btn) return;
    btn.setAttribute('aria-pressed', v ? 'true' : 'false');
    btn.title = v
      ? 'Completed sessions shown — click to hide'
      : 'Completed sessions hidden — click to show';
  }

  /**
   * The small icon in front of a session's name: what it is doing, and above
   * all whether it is waiting on the owner.
   *
   * The state is the DAEMON's call (src/session-state.ts), made from the log
   * and the live maps. An older daemon sends none, and then the only thing
   * this page knows for certain is the running set -- so that is all it draws.
   */
  function stateIcon(s, busy, onResume) {
    // Kept inside the function so the rail tests can lift it by name, whole.
    const STATE_ICONS = {
      running: {
        label: 'Working',
        svg: '<circle cx="8" cy="8" r="5.6" opacity=".25"/><path d="M8 2.4a5.6 5.6 0 0 1 5.6 5.6"/>',
      },
      question: {
        label: 'Asked you something — waiting for your answer',
        svg: '<path d="M3 3.2h10a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H7.4L4.6 14v-2.4H3a1.2 1.2 0 0 1-1.2-1.2v-6A1.2 1.2 0 0 1 3 3.2z"/>' +
          '<path d="M6.6 6.1a1.5 1.5 0 1 1 1.9 1.4c-.4.2-.5.4-.5.8"/><circle cx="8" cy="9.9" r=".35" fill="currentColor"/>',
      },
      attention: {
        label: 'Needs your attention',
        svg: '<path d="M8 1.9l6.4 11.2H1.6z"/><path d="M8 6.4v3"/><circle cx="8" cy="11.3" r=".35" fill="currentColor"/>',
      },
      done: {
        label: 'Done — delivered, nothing waiting',
        svg: '<circle cx="8" cy="8" r="6.2" opacity=".2"/><path d="M4.8 8.2l2.1 2.1 4.3-4.6"/>',
      },
      'done-open': {
        label: 'Done, but the plan still has open steps',
        svg: '<circle cx="8" cy="8" r="6.2" opacity=".2"/><path d="M4.8 8.2l2.1 2.1 4.3-4.6"/><circle cx="13.2" cy="3" r="1.7" fill="currentColor" stroke="none"/>',
      },
      paused: {
        label: 'Paused — stopped before it finished, waiting for you to resume',
        svg: '<circle cx="8" cy="8" r="5.9"/><path d="M6.5 5.8v4.4M9.5 5.8v4.4"/>',
      },
      exhausted: {
        label: 'Step limit reached — work is unfinished; Continue resumes at the next class',
        svg: '<circle cx="8" cy="8" r="5.9"/><path d="M6.5 5.8v4.4M9.5 5.8v4.4"/><path d="M8 0.6l1.2 2.1M8 0.6l-1.2 2.1"/>',
      },
      idle: {
        label: 'Idle — never started',
        svg: '<circle cx="8" cy="8" r="3.2"/>',
      },
    };
    // Drawn instead of the attention triangle when the reason is a failure: a
    // failed turn cannot move on its own, which is a different fact from
    // "waiting for your approval" and gets its own shape, not only a colour.
    const FAILED_SVG = '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>';
    const ATTENTION_WHY = {
      approval: 'Needs your approval before it can go on',
      review: 'A change is waiting for your review',
      failed: 'The last turn failed',
      supervisor: 'The supervisor did not accept the work after its fix rounds',
      'fix-skipped': 'The supervisor asked for a fix that did not run',
      merge: 'The work is done but its merge stopped -- see the Merge queue',
      'no-worker': 'No model could take the work -- a limit, a sign-in or the network',
    };

    // The live running set wins over the polled state: it is updated by the
    // event stream between polls, so a turn that just started shows at once.
    const st = busy ? 'running' : (STATE_ICONS[s.state] ? s.state : 'idle');
    const def = STATE_ICONS[st];
    const isFailedX = st === 'attention' && s.why === 'failed';
    const i = document.createElement('i');
    i.className = `fo-state fo-state-${st}` + (isFailedX ? ' fo-state-bad' : '');
    const label = st === 'attention' && ATTENTION_WHY[s.why] ? ATTENTION_WHY[s.why] : def.label;
    i.title = label;
    i.setAttribute('role', 'img');
    i.setAttribute('aria-label', label);
    i.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (isFailedX ? FAILED_SVG : def.svg) + '</svg>';

    // Paused and exhausted are the one state that ASKS for a click: the
    // session stopped mid-work and the owner resumes it with one press,
    // not by opening it and typing "nastavi". The icon becomes the button,
    // in the same spot, and swallows the click so it does not also open the
    // session underneath.
    if ((st === 'paused' || st === 'exhausted') && typeof onResume === 'function') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `fo-state fo-state-${st} fo-resume`;
      b.title = `${label} — click to resume`;
      b.setAttribute('aria-label', `${label} — click to resume`);
      b.innerHTML = i.innerHTML;
      b.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onResume(s.id);
      };
      return b;
    }
    return i;
  }

  /**
   * The ONE alert a stopped session shows in the rail: what stopped it and
   * what the owner does about it (owner, 2026-11-19: work that stops with
   * nothing on screen just waits). `s.stop` is the daemon's word for every
   * way work stops (src/session-state.ts StopKind); an older daemon sends
   * none, and then the two stops this page could always tell still show.
   * Pure: null when nothing waits. A row the owner marked done is dismissed.
   */
  function stopPill(s, busy) {
    // kind: [pill, tone, what stopped it and what to do]
    const STOPS = {
      approval: ['Approve', 'warn', 'Stopped: it needs your approval before it can go on. Open it and approve or refuse.'],
      review: ['Review', 'warn', 'Stopped: a change is held for your review. Open it and accept or reject the change.'],
      question: ['Answer', 'warn', 'Stopped: it asked you something. Open it and answer.'],
      plan: [s.chatSession ? tr('Plan waiting', 'Plan čeka') : 'Plan ready', 'warn', 'The plan is written and waits for your OK. Open it and accept the plan, or say what to change.'],
      production: ['Not live', 'warn', 'Merged, but the live site does not show this work yet. Open it to see what is missing.'],
      exhausted: ['Out of steps', 'warn', 'Stopped: it ran out of steps before finishing. Open it, or click the icon in front to continue.'],
      interrupted: ['Interrupted', 'warn', 'Stopped: Senka restarted in the middle of this work. Open it, or click the icon in front to continue.'],
      merge: ['Merge stopped', 'warn', 'The work is done but its merge stopped. See the Merge queue.'],
      failed: ['Failed', 'bad', 'Stopped: the last turn failed. Open it and press Fix it, or send a message.'],
      'no-worker': ['No model', 'bad', 'Stopped: no model could take the work (a limit, a sign-in or the network). Open it to see which, then send the message again.'],
      supervisor: ['Rejected', 'bad', 'Stopped: the reviewer did not accept the work after its fix rounds. Open it and choose what happens to it.'],
      'fix-skipped': ['Fix not run', 'bad', 'Stopped: the reviewer asked for a fix that never ran. Open it and send a message to continue.'],
      // His own doing: shown, never counted as an alarm.
      stopped: ['Stopped', 'calm', 'You stopped it before it finished. Open it, or click the icon in front to continue.'],
    };
    if (s.done === true) return null;
    if (busy || s.state === 'running') {
      // Still counted as working, but silent: said as that, never as "stopped".
      if (!busy || s.stop !== 'quiet') return null;
      const min = Number.isFinite(s.quietMin) ? s.quietMin : 15;
      return { kind: 'quiet', label: `Quiet ${min} min`, tone: 'warn', title: `Marked as working, but nothing has been heard from it for ${min} minutes: a tool or the model may be stuck. Open it; press Stop and continue if it does not move.` };
    }
    const kind = s.stop ?? (s.state === 'question' ? 'question' : s.state === 'attention' && s.why === 'approval' ? 'approval' : '');
    const d = STOPS[kind];
    return d ? { kind, label: d[0], tone: d[1], title: d[2] } : null;
  }

  /**
   * The order of the rail. Pure over a list, stable inside a group. `process`
   * puts what is moving or waiting on the owner on top and the finished at the
   * bottom; within one group the daemon's newest-first order stands.
   */
  function sortSessions(sessions, how, order = []) {
    if (how === 'newest' || !how) return sessions;
    if (how === 'manual') {
      // A session never dragged (new since) stays on top, newest first; the rest keep the dragged order.
      const at = new Map(order.map((id, i) => [id, i]));
      return sessions.map((s, i) => [s, i]).sort((a, b) => (at.get(a[0].id) ?? -1) - (at.get(b[0].id) ?? -1) || a[1] - b[1]).map((p) => p[0]);
    }
    const RANK = { running: 0, question: 1, attention: 2, 'done-open': 3, paused: 4, exhausted: 4, idle: 5, done: 6 };
    const rank = (s) => (s.done === true ? 7 : (RANK[s.state] ?? 5));
    const indexed = sessions.map((s, i) => [s, i]);
    if (how === 'process') indexed.sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]);
    else if (how === 'oldest') indexed.sort((a, b) => String(a[0].at ?? '').localeCompare(String(b[0].at ?? '')) || a[1] - b[1]);
    else if (how === 'name') indexed.sort((a, b) => (a[0].title || a[0].id).toLowerCase().localeCompare((b[0].title || b[0].id).toLowerCase()) || a[1] - b[1]);
    return indexed.map((p) => p[0]);
  }

  /**
   * Where a session's work has got to, from the merge job the daemon attaches:
   * the branch it landed in ('development', 'main'), 'merging', 'stuck' (the
   * merge stopped) or 'none' (no merge yet). Pure, so it is testable.
   */
  function sessionPlace(s) {
    const m = s.merge;
    if (!m) return 'none';
    if (m.state === 'merged' || m.state === 'already-merged') return String(m.target || 'none');
    if (m.state === 'needs-owner' || m.state === 'failed') return 'stuck';
    return 'merging';
  }

  // Map insertion order preserves the daemon's newest-first event/folder order.
  function groupCopilotSessions(rows) {
    const events = new Map();
    const labels = { image: 'Image', video: 'Video', model: '3D', storyboard: 'Storyboard', audio: 'Audio' };
    for (const row of rows) {
      const title = row.title || '';
      const split = title.indexOf(' / ');
      const place = row.copilotPlace ?? {
        event: split < 0 ? null : title.slice(0, split),
        folder: split < 0 ? title : title.slice(split + 3),
        generator: null,
        shared: true,
      };
      const event = place.event ?? null;
      const folder = place.folder ?? null;
      if (!events.has(event)) events.set(event, new Map());
      const folders = events.get(event);
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push({ row, badge: place.shared === true ? 'Shared' : (labels[place.generator] ?? '') });
    }
    return [...events].map(([event, folders]) => ({
      event, folders: [...folders].map(([folder, rows]) => ({ folder, rows })),
    }));
  }

  /** The tab a Copilot session of the app's list belongs to (docs/PLAN-copilot-sessions-rail.md). */
  function copilotTabOf(s) {
    if (s.access === 'team') return 'team';
    if (s.access === 'shared') return 'shared';
    return s.status === 'history' ? 'history' : 'active';
  }

  /** The owner's temporary working set, drawn with ordinary sessions at the top of the rail. */
  function renderWorkingCopilot(target, list) {
    if (!(state.copilotWorking instanceof Set)) {
      try {
        const saved = JSON.parse(localStorage.getItem(key('copilot-working')) ?? '[]');
        state.copilotWorking = new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : []);
      } catch { state.copilotWorking = new Set(); }
    }
    const working = list.filter((s) => state.copilotWorking.has(s.threadId) && s.access !== 'team');
    const known = new Set(list.map((s) => s.threadId));
    for (const id of [...state.copilotWorking]) if (!known.has(id)) state.copilotWorking.delete(id);
    if (working.length === 0) return state.copilotWorking;
    const head = document.createElement('div');
    head.className = 'fo-copilot-working-title';
    head.textContent = `Working Copilot sessions ${working.length}`;
    head._key = 'copilot-working-title';
    target.append(head);
    const labels = { image: 'Image', video: 'Video', model: '3D', storyboard: 'Storyboard', audio: 'Audio' };
    for (const s of working) {
      const row = document.createElement('div');
      row.className = `fo-row fo-copilot-row fo-copilot-working ${s.sessionId === state.sessionId ? 'fo-on' : ''}`.trim();
      // keepUnchanged keeps this row while the app returns the same item.
      row._key = `w:${s.threadId}`;
      row._s = s;
      const open = document.createElement('button');
      open.className = 'fo-row-open';
      const line = document.createElement('div');
      line.className = 'fo-row-line1';
      const name = document.createElement('span');
      name.textContent = s.title || 'New session';
      name.dir = 'auto';
      const pill = document.createElement('span');
      pill.className = 'fo-row-generator';
      pill.textContent = labels[s.generator] || s.generator;
      line.append(name, pill);
      open.append(line);
      open.title = s.sessionId ? 'Open this session' : 'Open it here';
      open.onclick = async () => {
        try {
          const sid = s.sessionId || (await host.api('/api/copilot/attach', { method: 'POST', body: JSON.stringify({ threadId: s.threadId }) })).session.sessionId;
          await openSession(sid);
          await refreshStatus();
        } catch (e) {
          turn('trace', '', `could not open the Copilot session: ${String(e)}`, 'fo-err');
        }
      };
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'fo-row-ren fo-row-working';
      back.textContent = '↓';
      back.title = 'Return to its Copilot group';
      back.onclick = (ev) => {
        ev.stopPropagation();
        state.copilotWorking.delete(s.threadId);
        try { localStorage.setItem(key('copilot-working'), JSON.stringify([...state.copilotWorking])); } catch {}
        renderSessions();
      };
      row.append(open, back);
      if (typeof appendOpenInApp === 'function') appendOpenInApp(row, s.sessionId);
      target.append(row);
    }
    return state.copilotWorking;
  }

  /**
   * The app's Copilot sessions in four tabs -- Active, History, Shared (with me), Team (a
   * member's, read only) -- grouped Event › Folder with the generator on each row, and "+"
   * that opens a new session on the site and here at once (owner, 2026-11-08).
   */
  function renderAppCopilot(cbox, list, drawSessionRow) {
    const labels = { image: 'Image', video: 'Video', model: '3D', storyboard: 'Storyboard', audio: 'Audio' };
    const creative = state.workspaceMode === 'creative';
    // Creative: Active (the open one) on top, then My Projects (all of mine), History, Shared, Team.
    const folds = [['active', creative ? 'My Projects' : 'Active'], ['history', 'History'], ['shared', 'Shared'], ['team', 'Team']];
    // Creative: the rail's top controls work on this list -- the find box, the eye (a linked
    // session marked done), Where it is and the order. Inside, so a test lifting this function has it.
    function creativeView(rows) {
      const words = String(state.filterWord ?? '').trim().toLowerCase().split(/\s+/).filter((x) => x !== '');
      let showDone = false;
      try { showDone = localStorage.getItem(key('show-done')) === '1'; } catch {}
      const linkedOf = (s) => (s.sessionId ? state.sessions.find((x) => x.id === s.sessionId) : undefined);
      const shown = rows.filter((s) => {
        const linked = linkedOf(s);
        if (!showDone && linked?.done === true && linked.id !== state.sessionId) return false;
        // shortcut: a Copilot session with no Senka session behind it has never been merged, so it is "Not merged".
        if (state.place && typeof sessionPlace === 'function' && (linked ? sessionPlace(linked) : 'none') !== state.place) return false;
        const text = `${s.title ?? ''} ${s.event?.title ?? ''} ${s.folder?.title ?? ''}`.toLowerCase();
        return words.every((w) => text.includes(w.replace(/^#/, '')));
      });
      const when = (s) => String(s.updatedAt ?? '');
      if (state.sortBy === 'name') return shown.sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? '')));
      if (state.sortBy === 'oldest') return shown.sort((a, b) => when(a).localeCompare(when(b)));
      return shown.sort((a, b) => when(b).localeCompare(when(a)));
    }
    const foldState = creative ? 'creativeCopilotFold' : 'copilotFold';
    const foldKey = creative ? 'creative-copilot-fold' : 'copilot-fold';
    if (state[foldState] === undefined) {
      try { state[foldState] = localStorage.getItem(key(foldKey)) || ''; } catch { state[foldState] = ''; }
    }
    if (!folds.some(([id]) => id === state[foldState])) state[foldState] = '';
    const bar = document.createElement('div');
    bar.className = 'fo-copilot-tabs';
    const displayed = creative ? creativeView(list) : list.filter((s) => !state.copilotWorking?.has(s.threadId));
    const activeRows = displayed.filter((s) => copilotTabOf(s) === 'active');
    if (creative) bar.append(Object.assign(document.createElement('span'), { className: 'fo-copilot-active-title', textContent: 'Active' }));
    const top = document.createElement('div');
    top.className = 'fo-copilot-opened';
    top._key = 'copilot-opened';
    top._box = true;
    // The list is read when the rail first needs it and on this button, never on a timer.
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'fo-icon fo-rail-sq fo-copilot-add';
    reload.textContent = '↻';
    reload.title = 'Read the site again: which session your browser has open, and the list';
    reload.setAttribute('aria-label', 'Refresh from the browser');
    reload.onclick = async () => {
      reload.disabled = true;
      try {
        await host.api('/api/copilot/refresh', { method: 'POST', body: '{}' });
        await refreshStatus();
      } catch (e) {
        turn('trace', '', `could not read the site again: ${String(e)}`, 'fo-err');
      } finally {
        reload.disabled = false;
      }
    };
    const tools = [reload];
    // Creative has the rail's own + at the top for this; a second one here would be the same button twice.
    if (!creative) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'fo-icon fo-rail-sq fo-copilot-add';
    add.textContent = '+';
    add.title = 'New Copilot session (on the site too)';
    add.setAttribute('aria-label', 'New Copilot session');
    add.onclick = () => { state.copilotNew = !state.copilotNew; state.copilotForm = null; renderSessions(); };
    tools.push(add);
    }
    // Coding has no line of its own for these: they go on the open session's (or the empty) line (owner, 2026-11-28).
    if (creative) bar.append(...tools);
    cbox.append(creative ? bar : top);
    // Kept across redraws: a status poll must not wipe what the person is picking.
    if (state.copilotNew) cbox.append(state.copilotForm ??= copilotNewForm(labels));
    if (typeof state.status?.copilotSessionsError === 'string') {
      const warn = document.createElement('p');
      warn.className = 'fo-hint fo-err';
      warn.textContent = `The site's list could not be read (${state.status.copilotSessionsError}); showing the last one.`;
      cbox.append(warn);
    }
    const drawRows = (target, rows, emptyText) => {
    if (rows.length === 0) {
      const p = document.createElement('p');
      p.className = 'fo-hint';
      p.textContent = emptyText;
      target.append(p);
      return;
    }
    // The restore and move-up buttons both kinds of row carry; `shift` clears the classic row's own buttons.
    const addExtras = (row, s) => {
      if (s.status === 'history' && s.access === 'mine') {
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'fo-row-ren fo-row-back';
        back.textContent = '↺';
        back.title = 'Back to active (the active one of its folder and generator goes to History)';
        back.onclick = async (ev) => {
          ev.stopPropagation();
          back.disabled = true;
          try {
            await host.api('/api/copilot/restore', { method: 'POST', body: JSON.stringify({ threadId: s.threadId }) });
            await refreshStatus();
          } catch (e) {
            back.disabled = false;
            turn('trace', '', `could not bring the session back: ${String(e)}`, 'fo-err');
          }
        };
        row.append(back);
      }
      if (s.access === 'mine' && !creative) {
        const work = document.createElement('button');
        work.type = 'button';
        work.className = 'fo-row-ren fo-row-working';
        work.textContent = '↑';
        work.title = 'Move to the top of the session list';
        work.onclick = (ev) => {
          ev.stopPropagation();
          state.copilotWorking.add(s.threadId);
          try { localStorage.setItem(key('copilot-working'), JSON.stringify([...state.copilotWorking])); } catch {}
          renderSessions();
        };
        row.append(work);
      }
    };
    // Under the name, like a classic row's worker line: Event › Folder, never a heading above the row.
    const placeLine = (s) => {
      const where = document.createElement('div');
      where.className = 'fo-row-worker';
      where.textContent = `${s.event ? s.event.title : 'No event'} › ${s.folder ? s.folder.title : 'No folder'}`;
      return where;
    };
    for (const [index, s] of rows.slice(0, SESSION_ROWS).entries()) {
      const live = s.live === true && s.status !== 'history';
      // A session with a Senka session behind it is drawn by the classic row: tokens, park, #tags, done.
      const linked = typeof drawSessionRow === 'function' && s.sessionId
        ? state.sessions.find((x) => x.id === s.sessionId) : undefined;
      if (linked) {
        drawSessionRow(target, rows, linked, index, labels[s.generator] || s.generator);
        const drawn = target.children[target.children.length - 1];
        if (drawn) {
          drawn.classList.add('fo-copilot-row');
          drawn.classList.add('fo-copilot-linked');
          if (live) drawn.classList.add('fo-copilot-live');
          const openBtn = [...drawn.children].find((c) => c.className === 'fo-row-open');
          // Linked to a Senka session that is not a Copilot one: the app's mirror of MCP work.
          if (linked.copilot !== true) {
            const mcp = document.createElement('span');
            mcp.className = 'fo-row-generator fo-row-mcp';
            mcp.textContent = 'MCP';
            mcp.title = 'Senka works this one through MCP';
            const line1 = [...(openBtn?.children ?? [])].find((c) => c.className === 'fo-row-line1');
            const end = [...(line1?.children ?? [])].find((c) => c.className === 'fo-row-end');
            if (end?.before) end.before(mcp); else line1?.append(mcp);
          }
          openBtn?.append(placeLine(s));
          addExtras(drawn, s);
        }
        continue;
      }
      const row = document.createElement('div');
      row.className = `fo-row fo-copilot-row ${live ? 'fo-copilot-live' : ''} ${s.sessionId && s.sessionId === state.sessionId ? 'fo-on' : ''}`.trim();
      // keepUnchanged keeps this row while the app returns the same item.
      row._key = `c:${s.threadId}`;
      row._s = s;
      const open = document.createElement('button');
      open.className = 'fo-row-open';
      const line = document.createElement('div');
      line.className = 'fo-row-line1';
      // The same columns as a classic row (owner, 2026-11-22: "zašto jedna ovako, druga onako"):
      // empty places where the done tick, the state icon and the colour sit, so every name and
      // date lines up whether or not a Senka session is behind it. Nothing is stored for it.
      const slot = (cls) => {
        const el = document.createElement('span');
        el.className = `fo-row-slot ${cls}`;
        el.setAttribute('aria-hidden', 'true');
        return el;
      };
      const name = document.createElement('span');
      name.textContent = s.title || 'New session';
      name.dir = 'auto';
      const pill = document.createElement('span');
      pill.className = 'fo-row-generator';
      pill.textContent = labels[s.generator] || s.generator;
      line.append(slot('fo-state'), slot('fo-row-color'), name, pill);
      // Linked to a Senka session that is not a Copilot one: the app's mirror of MCP work.
      if (s.sessionId && state.sessions.some((x) => x.id === s.sessionId && x.copilot !== true)) {
        const mcp = document.createElement('span');
        mcp.className = 'fo-row-generator fo-row-mcp';
        mcp.textContent = 'MCP';
        mcp.title = 'Senka works this one through MCP';
        line.append(mcp);
      }
      const end = document.createElement('span');
      end.className = 'fo-row-end';
      // Where the newest Copilot turn of this chat stands (same vocabulary as the site's panel).
      if (s.turnState && TURN_STATE_LABEL[s.turnState]) {
        const st = document.createElement('span');
        st.className = 'fo-row-meta';
        st.textContent = TURN_STATE_LABEL[s.turnState];
        end.append(st);
      }
      const who = live ? 'open in your browser' : s.access === 'shared' ? `shared by ${s.sharedBy || 'a teammate'}` : s.access === 'team' ? `${s.owner || 'member'} · read only` : '';
      // The date at the far right, where a classic row has it; who it belongs to goes under the name.
      const updated = new Date(s.updatedAt ?? '');
      if (!Number.isNaN(updated.getTime())) {
        const date = document.createElement('span');
        date.className = 'fo-row-meta';
        date.textContent = updated.toLocaleDateString();
        end.append(date);
      }
      line.append(end);
      const where = placeLine(s);
      if (who) where.textContent += ` · ${who}`;
      open.append(line, where);
      open.title = s.access === 'team' ? "A team member's session: read it on the site." : s.sessionId ? 'Open this session' : 'Open it here (a Senka session is made for it)';
      open.disabled = s.access === 'team';
      open.onclick = async () => {
        try {
          const sid = s.sessionId || (await host.api('/api/copilot/attach', { method: 'POST', body: JSON.stringify({ threadId: s.threadId }) })).session.sessionId;
          await openSession(sid);
          await refreshStatus();
        } catch (e) {
          turn('trace', '', `could not open the Copilot session: ${String(e)}`, 'fo-err');
        }
      };
      // The tick box of select mode, in its place: there is no Senka session to delete yet, so it is off.
      const pick = document.createElement('input');
      pick.type = 'checkbox';
      pick.className = 'fo-row-pick';
      pick.disabled = true;
      pick.hidden = !state.selectMode;
      pick.title = 'Nothing to delete here yet: open it first, then it has a Senka session';
      row.append(slot('fo-row-done'), pick, open);
      addExtras(row, s);
      if (s.access === 'mine') {
        const ren = document.createElement('button');
        ren.type = 'button';
        ren.className = 'fo-row-ren';
        ren.textContent = '✎';
        ren.title = 'Rename (on the site too)';
        ren.onclick = (ev) => {
          ev.stopPropagation();
          const input = document.createElement('input');
          input.className = 'fo-row-name';
          input.value = s.title || '';
          input.maxLength = 200;
          name.replaceWith(input);
          input.focus();
          let done = false;
          const finish = async (save) => {
            if (done) return;
            done = true;
            const t = input.value.trim();
            if (save && t && t !== s.title) {
              try {
                // Through the Senka session when there is one (its own name follows), else on the site only.
                if (s.sessionId) await host.api(`/api/session/${s.sessionId}/rename`, { method: 'POST', body: JSON.stringify({ title: t }) });
                else await host.api('/api/copilot/rename', { method: 'POST', body: JSON.stringify({ threadId: s.threadId, title: t }) });
                s.title = t;
                name.textContent = t;
              } catch (e) {
                turn('trace', '', `could not rename: ${String(e)}`, 'fo-err');
              }
            }
            input.replaceWith(name);
          };
          input.onkeydown = (e) => { if (e.key === 'Enter') void finish(true); else if (e.key === 'Escape') void finish(false); };
          input.onblur = () => void finish(true);
        };
        row.append(ren);
      }
      target.append(row);
    }
    };
    // Opened: the ONE session the browser has open now (the app's copilot_session_views), blue.
    const opened = activeRows.find((s) => s.live === true && s.access === 'mine');
    drawRows(top, opened ? [opened] : [], 'Nothing open in the browser');
    if (creative) cbox.append(top);
    else if (opened) {
      // Among the session's own buttons: shown and hidden with them.
      reload.className = 'fo-row-ren fo-row-reload';
      tools[1].className = 'fo-row-ren fo-row-new';
      top.children[0].append(...tools);
    } else {
      top.children[0].title = 'Open the Copilot on the site, then ↻.';
      top.append(...tools);
    }
    // The folds sit at the bottom of the section and stay in view: only the open one's list scrolls.
    const empties = { active: 'No active Copilot sessions.', history: 'No earlier sessions.', shared: 'Nobody shared a session with you.', team: 'No team member sessions to show.' };
    const bottom = document.createElement('div');
    bottom.className = 'fo-copilot-folds';
    bottom._key = 'copilot-folds';
    bottom._box = true;
    for (const [id, label] of folds) {
      const rows = displayed.filter((s) => copilotTabOf(s) === id);
      const open = state[foldState] === id;
      const head = document.createElement('button');
      head.type = 'button';
      // The same head as Parked, Shared and Copilot: caret, name, count.
      head.className = `fo-rail-section fo-rail-copilot-head fo-copilot-fold${open ? ' fo-on' : ''}`;
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      // Creative: the caret turns with its segment (.fo-rail-copilot-open), as in Coding's segments.
      const caret = Object.assign(document.createElement('span'), { className: 'fo-rail-copilot-caret', textContent: open && !creative ? '▾' : '▸' });
      caret.setAttribute('aria-hidden', 'true');
      head.append(caret, Object.assign(document.createElement('span'), { textContent: label }),
        Object.assign(document.createElement('span'), { className: 'fo-rail-copilot-count', textContent: String(rows.length) }));
      head._key = `fold-head:${id}`;
      head.onclick = () => {
        state[foldState] = open ? '' : id;
        try { localStorage.setItem(key(foldKey), state[foldState]); } catch {}
        renderSessions();
      };
      // Creative: each fold is a segment like Coding's Copilot and Playbooks (owner, 2026-11-22:
      // "tanko, nije dizajnirano identično"), pinned at the bottom of the list.
      let segment = bottom;
      if (creative) {
        segment = document.createElement('div');
        segment.className = `fo-rail-copilot${open ? ' fo-rail-copilot-open' : ''}`;
        segment._key = `fold:${id}:${open ? 'open' : 'closed'}`;
        segment._box = true;
        bottom.append(segment);
      }
      segment.append(head);
      if (open) {
        const body = document.createElement('div');
        body.className = 'fo-copilot-fold-body';
        body._key = `fold-body:${id}`;
        body._box = true;
        drawRows(body, rows, empties[id]);
        segment.append(body);
      }
    }
    cbox.append(bottom);
  }


  /** "+": generator, event, folder (and the storyboard, for Storyboard), name -- read from the site. */
  function copilotNewForm(labels) {
    const form = document.createElement('div');
    form.className = 'fo-copilot-new';
    const pick = (label, options) => {
      const sel = document.createElement('select');
      sel.className = 'fo-rail-ctl';
      sel.setAttribute('aria-label', label);
      for (const [value, text] of options) {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = text;
        sel.append(o);
      }
      return sel;
    };
    const gen = pick('Generator', Object.entries(labels));
    const ev = pick('Event', [['', 'Loading events…']]);
    const folder = pick('Folder', []);
    const board = pick('Storyboard', []);
    const name = document.createElement('input');
    name.className = 'fo-row-name';
    name.placeholder = 'name (default: the folder\'s)';
    name.maxLength = 200;
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'fo-btn';
    go.textContent = 'Create';
    go.disabled = true;
    form.append(gen, ev, folder, board, name, go);
    let places = { events: [], folders: [] };
    const groups = () => [...places.events.map((e) => ({ id: e.id, title: e.title, folders: e.folders })), { id: '', title: 'No event', folders: places.folders }];
    const fill = (sel, options) => {
      sel.replaceChildren();
      for (const [value, text] of options) {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = text;
        sel.append(o);
      }
    };
    const folderOf = () => groups().flatMap((g) => g.folders).find((f) => f.id === folder.value);
    const sync = () => {
      const g = groups().find((x) => x.id === ev.value) ?? groups()[0];
      if (document.activeElement !== folder) fill(folder, (g ? g.folders : []).map((f) => [f.id, f.title]));
      const f = folderOf();
      const boards = f ? f.storyboards : [];
      board.hidden = gen.value !== 'storyboard';
      fill(board, boards.length > 0 ? boards.map((b) => [b.id, b.title]) : [['', 'No storyboard in this folder']]);
      go.disabled = !f || (gen.value === 'storyboard' && boards.length === 0);
    };
    gen.onchange = sync;
    ev.onchange = () => { folder.replaceChildren(); sync(); };
    folder.onchange = sync;
    void host.api('/api/copilot/places').then((r) => {
      places = { events: Array.isArray(r.events) ? r.events : [], folders: Array.isArray(r.folders) ? r.folders : [] };
      fill(ev, groups().filter((g) => g.folders.length > 0).map((g) => [g.id, g.title]));
      sync();
    }).catch((e) => fill(ev, [['', `could not read the events: ${String(e)}`]]));
    go.onclick = async () => {
      go.disabled = true;
      try {
        const r = await host.api('/api/copilot/open', {
          method: 'POST',
          body: JSON.stringify({ generator: gen.value, projectId: folder.value, ...(name.value.trim() ? { title: name.value.trim() } : {}) }),
        });
        state.copilotNew = false;
        state.copilotForm = null;
        await openSession(r.session.sessionId);
        await refreshStatus();
      } catch (e) {
        go.disabled = false;
        turn('trace', '', `could not create the Copilot session: ${String(e)}`, 'fo-err');
      }
    };
    return form;
  }

  /**
   * Sub-sessions under their main task (src/subsessions.ts), and linked
   * sessions under their main session (src/session-links.ts): each row follows
   * its parent, in the order they were opened, with `depth` for the indent.
   * Filtered ancestors keep their visible descendants together. Pure.
   */
  function nestSessions(rows, all = rows) {
    const visible = new Set(rows.map((r) => r.id));
    const byId = new Map(all.map((r) => [r.id, r]));
    const tree = new Map();
    for (const row of rows) {
      if (!tree.has(row.id)) tree.set(row.id, row);
      for (let r = byId.get(row.parent ?? row.linkedTo); r && !visible.has(r.id) && !tree.has(r.id); r = byId.get(r.parent ?? r.linkedTo)) {
        tree.set(r.id, r);
      }
    }
    const kids = new Map();
    const roots = [];
    for (const r of tree.values()) {
      // A session linked to a main one (session-links.ts) sits under it like a sub-session.
      const up = r.parent ?? r.linkedTo;
      if (up !== r.id && tree.has(up)) {
        if (!kids.has(up)) kids.set(up, []);
        kids.get(up).push(r);
      } else roots.push(r);
    }
    const out = [];
    const seen = new Set();
    const walk = (r, depth, parent = null) => {
      if (seen.has(r.id)) return;
      seen.add(r.id);
      if (visible.has(r.id)) {
        out.push({ row: r, depth, parent });
        parent = r.id;
      }
      const list = (kids.get(r.id) || []).slice().sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
      for (const k of list) walk(k, depth + 1, parent);
    };
    for (const r of roots) walk(r, 0);
    // A loop of parents has no root: its rows still show, never vanish.
    for (const r of rows) walk(r, 0);
    return out;
  }

  /**
   * The nested list with folded tasks' sub-sessions taken out. Each entry gets
   * `kids`: whether a sub-session follows it, so its row knows to offer the fold. Pure.
   */
  function foldSessions(nested, collapsed) {
    const parents = new Set(nested.map((n) => n.parent));
    const hidden = new Set();
    const out = [];
    for (const n of nested) {
      if (hidden.has(n.parent) || collapsed.has(n.parent)) hidden.add(n.row.id);
      else out.push({ ...n, kids: parents.has(n.row.id) });
    }
    return out;
  }

  /**
   * The main tasks' order after `id` is moved onto `target` (before it, or
   * after it when `after`). Only the displayed tasks exchange positions;
   * filtered and off-screen sessions keep their slots in the full order.
   */
  function moveSession(shown, order, id, target, after) {
    const visible = new Set(shown);
    if (id === target || !visible.has(id) || !visible.has(target)) return order;
    const list = shown.filter((x) => x !== id);
    const at = list.indexOf(target);
    list.splice(after ? at + 1 : at, 0, id);
    let next = 0;
    return order.map((x) => visible.has(x) ? list[next++] : x);
  }

  /**
   * What a dragged rail row shows: a card at the pointer that says where the
   * drop would land, the row left behind dimmed, and the folder chips opened
   * into large targets (owner, 2026-11-30: the drag could not be seen).
   */
  function dragCue(row, s) {
    const bar = $('[data-rail-folders]');
    const home = folderFor(s);
    const card = document.createElement('div');
    card.className = 'fo-drag-card';
    card.setAttribute('aria-hidden', 'true');
    const name = document.createElement('strong');
    name.textContent = s.title || s.id.slice(0, 8);
    const hint = document.createElement('span');
    card.append(name, hint);
    $('.fo-shell').append(card);
    row.classList.add('fo-row-lifted');
    document.body.classList.add('fo-grabbing');
    bar?.classList.add('fo-folder-dragging');
    for (const chip of bar?.children ?? []) chip.classList.toggle('fo-folder-home', chip.dataset.folderTarget === home);
    return {
      move(event, target) {
        const folder = target?.folder;
        card.dataset.over = folder ? (folder.dataset.folderTarget === home ? 'home' : 'folder') : target?.onto ? 'link' : target?.unlink ? 'unlink' : target ? 'order' : '';
        hint.textContent = card.dataset.over === 'folder' ? `→ ${tr('Move to', 'Premesti u')}: ${folder.textContent}`
          : card.dataset.over === 'home' ? tr('Already here', 'Već je ovde')
            : card.dataset.over === 'link' ? `→ ${tr('Link under', 'Veži uz')}: ${target.task._s.title || target.task._s.id.slice(0, 8)}`
              : card.dataset.over === 'unlink' ? tr('Unlink from its main session', 'Odveži od glavne sesije')
                : card.dataset.over === 'order' ? tr('Change the order', 'Promeni redosled')
                  : s.linkedTo ? tr('Drag out to unlink, or onto another session', 'Izvuci napolje da odvežeš, ili prevuci na drugu sesiju')
                    : tr('Drag onto a folder, onto a session, or between tasks', 'Prevuci na folder, na sesiju ili između sesija');
        // Above a finger, which would cover it; beside and below a mouse pointer.
        const y = event.pointerType === 'touch' ? event.clientY - card.offsetHeight - 28 : event.clientY + 22;
        const x = Math.min(event.clientX + 14, window.innerWidth - card.offsetWidth - 8);
        card.style.translate = `${Math.max(8, x)}px ${Math.max(8, y)}px`;
      },
      end() {
        card.remove();
        row.classList.remove('fo-row-lifted');
        document.body.classList.remove('fo-grabbing');
        bar?.classList.remove('fo-folder-dragging');
        for (const chip of bar?.children ?? []) chip.classList.remove('fo-folder-home');
      },
    };
  }

  /** The folder chip that just took a session lights up once. */
  function flashFolder(id) {
    const chip = [...($('[data-rail-folders]')?.children ?? [])].find((c) => c.dataset.folderTarget === id);
    chip?.classList.add('fo-folder-landed');
    setTimeout(() => chip?.classList.remove('fo-folder-landed'), 900);
  }

  function renderSessions() {
    // The header's link bar reads the same rows. Guarded: the rail unit tests lift renderSessions alone.
    if (typeof renderLinkBar === 'function') renderLinkBar();
    // A redraw would swap the held row and drop the drag; it runs when the row is let go.
    if (state.dragRow?.isConnected) {
      state.dragMissed = true;
      return;
    }
    // Drawn off-screen, then only the rows that changed replace their old node
    // (keepUnchanged below). Rebuilding all of them on every status poll made
    // each new .fo-row replay its entrance animation, so the whole rail blinked
    // every 15 s and lost focus and hover (owner, 2026-11-20).
    const live = $('[data-sessions]');
    const box = offscreen(live);
    try {
    box.replaceChildren();
    renderBatch();
    renderRepoFilter();
    if (typeof scheduleTextSearch === 'function') scheduleTextSearch(false);
    // Guarded: the rail unit tests lift renderSessions alone.
    if (typeof renderTagChips === 'function') renderTagChips();
    if (typeof renderCategories === 'function') renderCategories();
    if (typeof renderFolderChips === 'function') renderFolderChips();
    // The composer resume button rides the same facts the rows do: a poll
    // (or the empty initial list) can flip the open session's state, and
    // the button must follow without a turn starting or ending. Guarded:
    // the rail unit test lifts this function without the composer, and a
    // missing button there must not break the rows.
    if (typeof updateResume === 'function') updateResume();

    if (state.workspaceMode === 'creative') {
      $('[data-stops-host]')?.replaceChildren();
      renderAppCopilot(box, state.status?.copilotSessions ?? [], drawRow);
      return;
    }

    // Every stop that waits on the owner, counted over ALL sessions and said on top: a row
    // can sit below the cap, behind a filter or inside a closed section, and a stop nobody
    // sees is work that waits. Guarded: the rail unit tests lift renderSessions alone.
    // shortcut: cleared alerts live in this browser only (localStorage), keyed by session + stop kind so a NEW stop on the same session shows again.
    if (!state.stopsCleared) {
      try { state.stopsCleared = new Set(JSON.parse(localStorage.getItem(key('stops-cleared')) ?? '[]')); } catch { state.stopsCleared = new Set(); }
    }
    const clearKey = (x) => `${x.s.id}:${x.pill.kind}`;
    const saveCleared = () => { try { localStorage.setItem(key('stops-cleared'), JSON.stringify([...state.stopsCleared])); } catch {} };
    const stops = typeof stopPill === 'function'
      ? state.sessions.map((s) => ({ s, pill: stopPill(s, state.running.has(s.id)) })).filter((x) => x.pill !== null && x.pill.tone !== 'calm' && !state.stopsCleared.has(clearKey(x)))
      : [];
    if (stops.length > 0) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-rail-stops';
      b.textContent = `${stops.length} stopped — waiting on you`;
      const wrap = document.createElement('div');
      wrap.className = 'fo-rail-stops-wrap';
      wrap._key = 'rail-stops';
      wrap.append(b);
      const setStopsOpen = (wrapper, button, open) => {
        state.stopsMenuPinned = open;
        wrapper.classList?.toggle('fo-rail-stops-pinned', open);
        button.setAttribute('aria-expanded', String(open));
      };
      setStopsOpen(wrap, b, Boolean(state.stopsMenuPinned));
      b.onclick = () => setStopsOpen(wrap, b, !state.stopsMenuPinned);
      // Pinned under the list, above Parked (owner, 2026-12-05); the unit tests have no host and keep it in the box.
      const stopsHost = $('[data-stops-host]');
      if (!stopsHost) box.append(wrap);
      // A click on the bar opens the list: click a row to open it, x clears it, Clear all clears every one.
      const menu = document.createElement('div');
      menu.className = 'fo-rail-stops-menu';
      for (const x of stops) {
        const row = document.createElement('div');
        row.className = 'fo-rail-stops-item';
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'fo-rail-stops-open';
        open.textContent = `${x.pill.label} · ${x.s.title || x.s.id.slice(0, 8)}`;
        open.title = x.pill.title;
        open.onclick = () => void openSession(x.s.id);
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'fo-rail-stops-clear';
        clear.textContent = '×';
        clear.title = 'Clear this alert (the session is not changed)';
        clear.onclick = (e) => { e?.stopPropagation?.(); state.stopsCleared.add(clearKey(x)); saveCleared(); renderSessions(); };
        row.append(open, clear);
        menu.append(row);
        // The question itself, answered here without leaving the open session (owner, 2026-11-28).
        if (x.s.pendingPrompt && typeof drawInlineResponder === 'function') menu.append(drawInlineResponder(x.s));
      }
      const all = document.createElement('button');
      all.type = 'button';
      all.className = 'fo-rail-stops-all';
      all.textContent = 'Clear all';
      all.onclick = () => { for (const x of stops) state.stopsCleared.add(clearKey(x)); saveCleared(); renderSessions(); };
      menu.append(all);
      wrap.append(menu);
      wrap.onkeydown = (ev) => {
        if (ev.key !== 'Escape' || !state.stopsMenuPinned) return;
        ev.stopPropagation();
        setStopsOpen(wrap, b, false);
        b.focus();
      };
      // Keep focus in the list when an unchanged poll renders it again.
      if (stopsHost && stopsHost.firstChild?.outerHTML !== wrap.outerHTML) stopsHost.replaceChildren(wrap);
      if (!state.stopsPinWatch && typeof document.addEventListener === 'function') {
        state.stopsPinWatch = true;
        document.addEventListener('pointerdown', (ev) => {
          const w = document.querySelector('.fo-rail-stops-wrap');
          if (state.stopsMenuPinned && w && !w.contains(ev.target)) setStopsOpen(w, w.firstElementChild, false);
        }, true);
      }
    } else { state.stopsMenuPinned = false; $('[data-stops-host]')?.replaceChildren(); }

    const app = state.status && Array.isArray(state.status.copilotSessions) ? state.status.copilotSessions : null;
    if (app !== null && !state.chats) renderWorkingCopilot(box, app);

    // The app's Copilot sessions (the daemon flags them `copilot: true`) live
    // in their own section under this list, never in it: drawn first, so the
    // early returns below (an empty or filtered-out list) cannot skip it.
    let notCopilot = state.sessions.filter((s) => s.copilot !== true && (s.chatSession === true) === (state.chats === true));
    if (state.selectedFolder != null) {
      const byId = new Map(state.sessions.map((s) => [s.id, s]));
      notCopilot = notCopilot.filter((s) => (sessionFolder(s, byId, state.personal.folderBySession) === state.selectedFolder) !== state.filterExclude);
    }
    const mine = notCopilot.filter((s) => !state.parked.has(s.id));
    const parkedRows = notCopilot.filter((s) => state.parked.has(s.id));
    const pseg = $('[data-parked-segment]');
    const pbox = $('[data-parked-sessions]');
    if (pseg && pbox) {
      // Always there, like Playbooks (owner, 2026-12-05): an empty Parked says so when opened.
      pseg.hidden = false;
      const popen = state.parkedOpen === true;
      const phead = $('[data-act="parked-toggle"]');
      const pcnt = $('[data-parked-count]');
      if (pcnt) pcnt.textContent = String(parkedRows.length);
      if (phead) {
        phead.setAttribute('aria-expanded', popen ? 'true' : 'false');
        phead.onclick = () => {
          state.parkedOpen = !state.parkedOpen;
          try { localStorage.setItem(key('parked-open'), state.parkedOpen ? '1' : '0'); } catch {}
          renderSessions();
        };
      }
      pseg.classList.toggle?.('fo-rail-copilot-open', popen);
      pbox.hidden = !popen;
      const pfresh = offscreen(pbox);
      pfresh.replaceChildren();
      if (popen) {
        const plimited = parkedRows.slice(0, SESSION_ROWS);
        for (const [index, s] of plimited.entries()) drawRow(pfresh, plimited, s, index);
        if (plimited.length === 0) {
          const p = document.createElement('p');
          p.className = 'fo-hint';
          p.textContent = 'Nothing parked. P on a session sets it aside here.';
          pfresh.append(p);
        }
      }
      keepUnchanged(pbox, pfresh);
    }
    const copilot = state.sessions.filter((s) => s.copilot === true);
    const cseg = $('[data-copilot-segment]');
    const cboxLive = $('[data-copilot-sessions]');
    // Drawn off-screen like the list above, then only changed rows are swapped in.
    const cbox = offscreen(cboxLive);
    if (cseg && cbox) {
      const product = state.status && typeof state.status.copilotProduct === 'string' && state.status.copilotProduct !== ''
        ? state.status.copilotProduct
        : '';
      // Shown once there is a bridge or anything of it to show; an install
      // with neither keeps the rail as it was.
      cseg.hidden = state.chats === true || (copilot.length === 0 && product === '');
      const open = state.copilotOpen === true;
      const head = $('[data-act="copilot-toggle"]');
      const lab = $('[data-copilot-label]');
      const cnt = $('[data-copilot-count]');
      if (lab) lab.textContent = product !== '' ? `${product} Copilot` : 'Copilot';
      if (cnt) cnt.textContent = String(copilot.length);
      if (head) {
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
        head.title = open ? 'Hide the Copilot sessions' : 'Show the sessions the app\'s Copilot ran here';
        head.onclick = () => {
          state.copilotOpen = !(state.copilotOpen === true);
          try { localStorage.setItem(key('copilot-open'), state.copilotOpen ? '1' : '0'); } catch {}
          renderSessions();
        };
      }
      cseg.classList.toggle?.('fo-rail-copilot-open', open);
      cboxLive.hidden = !open;
      cbox.replaceChildren();
      // The app is named but not connected yet: the way to connect comes first (owner, 2026-12-05).
      const setup = state.status?.copilotSetup;
      if (open && setup && !setup.bridge) cbox.append(appConnectHint(setup, product));
      // The app's own list (the daemon reads it through the bridge): the tabs and "+".
      // Without it -- no bridge yet, or an older daemon -- the local sessions below, as before.
      if (cnt && app !== null) cnt.textContent = String(app.filter((x) => x.access === 'mine' && x.status === 'active').length);
      // The app's list lays out as a column: Opened on top, the folds pinned to the bottom.
      cboxLive.classList?.toggle?.('fo-copilot-app', app !== null);
      if (open && app !== null) renderAppCopilot(cbox, app, drawRow);
      else if (open) {
        // Every one of them, done or not: this section exists to find them,
        // and the word and folder filters are about the list above.
        if (copilot.length === 0) {
          const p = document.createElement('p');
          p.className = 'fo-hint';
          p.textContent = 'No Copilot sessions yet.';
          cbox.append(p);
        }
        const groups = groupCopilotSessions(copilot.slice(0, SESSION_ROWS));
        let closed = new Set();
        try {
          const saved = JSON.parse(localStorage.getItem(key('copilot-group-closed')) || '[]');
          if (Array.isArray(saved)) closed = new Set(saved.filter((id) => typeof id === 'string'));
        } catch {}
        const eventId = (event) => `e:${event ?? ''}`;
        const folderId = (event, folder) => `f:${event ?? ''}/${folder ?? ''}`;
        // Shift-click ranges follow the visible grouped order, excluding folds.
        const visible = groups.flatMap((g) => closed.has(eventId(g.event)) ? [] :
          g.folders.flatMap((f) => closed.has(folderId(g.event, f.folder)) ? [] : f.rows.map((r) => r.row)));
        const header = (label, id, level) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = `fo-copilot-group fo-copilot-${level}`;
          button.textContent = label;
          button.title = label;
          button.setAttribute('aria-expanded', String(!closed.has(id)));
          button.onclick = () => {
            if (closed.has(id)) closed.delete(id);
            else closed.add(id);
            try { localStorage.setItem(key('copilot-group-closed'), JSON.stringify([...closed])); } catch {}
            renderSessions();
          };
          cbox.append(button);
        };
        let index = 0;
        for (const group of groups) {
          header(group.event ?? 'No event', eventId(group.event), 'event');
          if (closed.has(eventId(group.event))) continue;
          for (const folder of group.folders) {
            header(folder.folder ?? 'No folder', folderId(group.event, folder.folder), 'folder');
            if (closed.has(folderId(group.event, folder.folder))) continue;
            for (const entry of folder.rows) drawRow(cbox, visible, entry.row, index++, entry.badge);
          }
        }
      }
      keepUnchanged(cboxLive, cbox);
    }

    if (mine.length === 0) {
      const p = document.createElement('p');
      p.className = 'fo-hint';
      p.textContent = state.chats ? tr('Start a chat with +', 'Započni čet pomoću +') : state.selectedFolder != null ? tr('No sessions in this folder.', 'U ovom folderu nema sesija.') : 'No sessions yet.';
      box.append(p);
      return;
    }

    // FILTERED FIRST, then capped. The other order hides real matches behind
    // the cap and says "nothing found" about a list it never looked at.
    let shown = filterSessions(mine, state.filterWord, state.filterRepo, state.filterExclude && state.selectedFolder == null);

    // Safety: local-only filters must not look like data loss.
    // If we have sessions from the daemon but NONE survive filters, automatically
    // fall back to "All" so the rail never goes blank due to stale filter state.
    const githubRef = typeof githubRefOf === 'function' ? githubRefOf(state.filterWord) : null;
    // A word the daemon is searching (or has just searched) the conversations for is not stale.
    const searched = state.textSearch?.word === state.filterWord.trim().toLowerCase();
    if (shown.length === 0 && mine.length > 0 && state.selectedFolder == null && githubRef === null && !searched) {
      const hadWord = state.filterWord.trim() !== '';
      const hadRepo = state.filterRepo !== '';
      // A combination of tags can legitimately have no matches.
      if ((hadWord || hadRepo) && !state.filterWord.includes('#')) {
        state.filterWord = '';
        state.filterRepo = '';
        try { localStorage.setItem(key('session-filter-word'), ''); } catch {}
        try { localStorage.setItem(key('session-filter-repo'), ''); } catch {}
        // The daemon too, or its stale word would come back on the next read.
        if (typeof saveRail === 'function') saveRail({ word: '', repo: '' });
        shown = filterSessions(mine, state.filterWord, state.filterRepo, state.filterExclude && state.selectedFolder == null);
      }
    }

    if (shown.length === 0) {
      // Distinct from "No sessions yet.", and it says which filter is doing it,
      // because an empty rail with a full store otherwise reads as data loss.
      const p = document.createElement('p');
      p.className = 'fo-hint';
      p.textContent = searched && state.textSearch.pending
        ? tr('Searching what was said…', 'Tražim kroz razgovore…')
        : searched && state.textSearch.failed
          ? tr('Conversation search is unavailable. Press Enter to try again.', 'Pretraga razgovora trenutno nije dostupna. Pritisni Enter za novu probu.')
        : searched && state.textSearch.truncated
          ? tr('Search limit reached. Narrow your search.', 'Dostignuta je granica pretrage. Suzi pretragu.')
        : state.filterWord.trim() !== '' && state.filterRepo !== ''
          ? 'No sessions match that word in that folder.'
          : state.filterWord.trim() !== ''
            ? 'No sessions match that word.'
            : 'No sessions in that folder.';
      box.append(p);
      return;
    }

    // Ordered AFTER filtering and BEFORE the cap, so the cap keeps the top of
    // the chosen order. Guarded: the rail unit tests lift renderSessions alone.
    if (state.place !== '' && typeof sessionPlace === 'function') {
      const want = state.place;
      const before = shown;
      shown = shown.filter((s) => sessionPlace(s) === want);
      // A place that matches nothing must not blank the rail (same safety as the word/folder above).
      if (shown.length === 0 && before.length > 0) {
        state.place = '';
        try { localStorage.setItem(key('session-place'), ''); } catch {}
        const ps = $('[data-session-place]');
        if (ps) ps.value = '';
        shown = before;
      }
    }
    if (typeof sortSessions === 'function') shown = sortSessions(shown, state.sortBy, state.order ?? []);
    // Sub-sessions follow their main task. Guarded: the rail unit tests lift renderSessions alone.
    const depthOf = new Map();
    const kidsOf = new Set();
    if (typeof nestSessions === 'function') {
      let nested = nestSessions(shown, state.sessions);
      if (typeof foldSessions === 'function') nested = foldSessions(nested, state.collapsed ?? new Set());
      shown = nested.map((n) => n.row);
      for (const n of nested) {
        depthOf.set(n.row.id, n.depth);
        if (n.kids) kidsOf.add(n.row.id);
      }
    }
    const limited = shown.slice(0, SESSION_ROWS);
    // Only main tasks are dragged; their sub-sessions move with them.
    // Read by the handlers when they fire: a row kept across redraws must not act on an old order.
    state.railRoots = limited.filter((s) => (depthOf.get(s.id) ?? 0) === 0).map((s) => s.id);
    for (const [index, s] of limited.entries()) drawRow(box, limited, s, index, '', depthOf.get(s.id) ?? 0, { kids: kidsOf.has(s.id) });

    // Said only when it applies. Without it the list simply stops at 40 and
    // looks complete, so a session that exists reads as one that does not.
    if (searched && state.textSearch.truncated) {
      const hint = document.createElement('p');
      hint.className = 'fo-hint';
      hint.textContent = tr(`At least ${shown.length} sessions match. Narrow your search.`, `Broj pronađenih sesija je najmanje ${shown.length}. Suzi pretragu.`);
      box.append(hint);
    } else if (shown.length > SESSION_ROWS) {
      const more = document.createElement('p');
      more.className = 'fo-hint';
      more.textContent = `Showing ${SESSION_ROWS} of ${shown.length}. Narrow it with the box above.`;
      box.append(more);
    }

    /**
     * One session row into `box` -- the same row for the list above and for
     * the Copilot section, so the two never drift apart. `limited` is the list
     * that row belongs to, for shift-click ranges.
     */
    function drawRow(box, limited, s, index, badge = '', depth = 0, tree = null) {
      // One row per try. The box was emptied above, so a throw that escaped
      // here took this row AND every row below it off the rail, on every poll
      // -- which is exactly what "sessions keep disappearing" was (2026-09-24,
      // a stray `fin()` out of scope). A row that cannot be drawn is drawn
      // plainly and says so, and the rest of the rail survives it.
      try {
      const row = document.createElement('div');
      row.className = `fo-row ${s.id === state.sessionId ? 'fo-on' : ''}`.trim();
      // What its handlers close over, for keepUnchanged: a kept row must act on the same data.
      row._s = s;
      // A sub-session sits indented under its main task; the indent stops growing after three levels.
      if (depth > 0) {
        row.classList.add('fo-row-sub');
        row.style.marginLeft = `${Math.min(depth, 3) * 14}px`;
      }

      // The grip, far left on a main task: the ONLY place a drag starts, so a
      // click on the row still opens it. Arrow keys on it move the task too.
      const lead = [];
      if (tree !== null && (depth === 0 || s.linkedTo)) {
        const place = (id, target, after) => {
          const order = sortSessions(state.sessions, state.sortBy, state.order).map((session) => session.id);
          state.order = moveSession(state.railRoots, order, id, target, after);
          state.sortBy = 'manual';
          try {
            localStorage.setItem(key('session-order'), JSON.stringify(state.order));
            localStorage.setItem(key('session-sort'), 'manual');
          } catch {}
          const sel = $('[data-session-sort]');
          if (sel) sel.value = 'manual';
          state.lastPickIndex = null;
          renderSessions();
        };
        const grip = document.createElement('button');
        grip.type = 'button';
        grip.className = 'fo-row-grip';
        grip.textContent = '⋮⋮';
        grip.title = typeof tr === 'function' ? tr('Drag onto a folder, onto a session, or between tasks', 'Prevuci na folder, na sesiju ili između sesija') : 'Drag to move this task up or down';
        grip.setAttribute('aria-label', `Move ${s.title || s.id.slice(0, 8)}`);
        grip.onkeydown = (event) => {
          if (event.key === 'Escape' && pointer !== null) {
            grip.releasePointerCapture(pointer);
            letGo();
            return;
          }
          // A linked session keeps its place under its main one.
          if (s.linkedTo || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
          event.preventDefault();
          const roots = state.railRoots;
          const after = event.key === 'ArrowDown';
          const target = roots[roots.indexOf(s.id) + (after ? 1 : -1)];
          if (target) {
            place(s.id, target, after);
            restoreControlFocus('.fo-row-grip');
          }
        };

        let pointer = null;
        let marker = null;
        const clearMarker = () => {
          marker?.classList.remove('fo-row-drop-before', 'fo-row-drop-after', 'fo-row-drop-onto', 'fo-folder-drop');
          marker = null;
        };
        const targetAt = (event) => {
          const over = document.elementFromPoint(event.clientX, event.clientY);
          const folder = over?.closest('[data-folder-target]');
          // A linked session is filed with its main one, never on its own.
          if (folder && folder.parentElement === $('[data-rail-folders]')) return s.linkedTo ? null : { folder };
          const hit = over?.closest('.fo-row');
          // The empty part of the list is "out" too: a list that holds only the group has no other row.
          if (hit?.parentElement !== live) return s.linkedTo && !hit && live.parentElement.contains(over) ? { unlink: true } : null;
          let task = hit;
          while (task?.classList.contains('fo-row-sub')) task = task.previousElementSibling;
          if (task === row || !state.railRoots.includes(task?._s?.id)) return null;
          const rect = task.getBoundingClientRect();
          // The middle of a main task's own row links under it (session-links.ts). One level:
          // never a session that has linked ones itself, never a sub-session on either side.
          const y = (event.clientY - rect.top) / rect.height;
          if (hit === task && !s.linked && !s.parent && !task._s.parent && s.copilot !== true && task._s.id !== s.linkedTo && y > 0.25 && y < 0.75) return { task, onto: true };
          // Anywhere else in the list but its own group, a linked session comes loose.
          if (s.linkedTo) return task._s.id === s.linkedTo ? null : { task, unlink: true };
          return { task, after: hit !== task || event.clientY > rect.top + rect.height / 2 };
        };
        let from = null;
        let cue = null;
        const letGo = () => {
          pointer = null;
          clearMarker();
          cue?.end();
          cue = null;
          state.dragRow = null;
          if (state.dragMissed) {
            state.dragMissed = false;
            renderSessions();
          }
        };
        grip.onpointerdown = (event) => {
          if (!event.isPrimary || event.button !== 0 || pointer !== null) return;
          pointer = event.pointerId;
          from = { x: event.clientX, y: event.clientY };
          state.dragRow = row;
          grip.setPointerCapture(pointer);
        };
        grip.onpointermove = (event) => {
          if (pointer !== event.pointerId) return;
          // A press that barely moves is a click, not a drag.
          if (cue === null && Math.hypot(event.clientX - from.x, event.clientY - from.y) < 4) return;
          cue ??= dragCue(row, s);
          clearMarker();
          const target = targetAt(event);
          cue.move(event, target);
          if (!target || target.unlink) return;
          marker = target.folder ?? target.task;
          marker.classList.add(target.folder ? 'fo-folder-drop' : target.onto ? 'fo-row-drop-onto' : target.after ? 'fo-row-drop-after' : 'fo-row-drop-before');
        };
        const endDrag = (event) => {
          if (pointer === event.pointerId) letGo();
        };
        grip.onpointercancel = grip.onlostpointercapture = endDrag;
        grip.onpointerup = (event) => {
          if (pointer !== event.pointerId) return;
          const target = targetAt(event);
          endDrag(event);
          if (target?.folder) {
            const folder = target.folder.dataset.folderTarget;
            if (folder !== folderFor(s)) void saveFolder({ action: 'move', session: s.id, folder }).then((ok) => { if (ok) flashFolder(folder); });
          } else if (target?.onto || target?.unlink) {
            void linkSession(s, target.onto ? target.task._s.id : '');
          } else if (target) {
            place(s.id, target.task._s.id, target.after);
            restoreControlFocus('.fo-row-grip');
          }
        };
        lead.push(grip);
      }
      if (tree?.kids) {
        const folded = state.collapsed.has(s.id);
        const fold = document.createElement('button');
        fold.type = 'button';
        fold.className = 'fo-row-fold';
        fold.textContent = '›';
        fold.setAttribute('aria-expanded', String(!folded));
        fold.title = folded ? 'Show sub-sessions' : 'Hide sub-sessions';
        fold.setAttribute('aria-label', `${fold.title} of ${s.title || s.id.slice(0, 8)}`);
        fold.onclick = () => {
          if (folded) state.collapsed.delete(s.id);
          else state.collapsed.add(s.id);
          try { localStorage.setItem(key('session-collapsed'), JSON.stringify([...state.collapsed])); } catch {}
          state.lastPickIndex = null;
          renderSessions();
          restoreControlFocus('.fo-row-fold');
        };
        lead.push(fold);
      }
      function restoreControlFocus(selector) {
        const current = [...live.children].find((el) => el._s?.id === s.id);
        current?.querySelector(selector)?.focus({ preventScroll: true });
      }

      // Done toggle (to-do). The flag lives on the daemon (`s.done`); this row
      // reads it from the payload and writes it back through the route, so the
      // eye (show done) is the only per-device preference left.
      const isDone = s.done === true;
      const mark = document.createElement('button');
      mark.type = 'button';
      mark.className = 'fo-row-done ' + (isDone ? 'fo-is-done' : '');
      // Visuals are handled in CSS (square + checkmark). Keep only a11y strings.
      mark.textContent = '';
      mark.title = isDone ? 'Mark as to-do' : 'Mark as done';
      mark.setAttribute('aria-label', `Mark ${s.title || s.id.slice(0, 8)} as ${isDone ? 'to-do' : 'done'}`);
      const write = state.doneWrites?.get(s.id);
      if (write === true) {
        mark.disabled = true;
        mark.classList.add('fo-saving');
        mark.title = 'Saving…';
      } else if (typeof write === 'string') {
        mark.classList.add('fo-save-err');
        mark.title = `Could not save — ${write}. Click to try again.`;
        mark.setAttribute('aria-label', mark.title);
      }
      mark.onclick = async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        state.doneWrites ??= new Map();
        if (state.doneWrites.get(s.id) === true) return;
        const next = !isDone;
        if (next && !await confirmTalkEnd([s.id])) return;
        state.doneWrites.set(s.id, true);
        renderSessions();
        try {
          const r = await host.api(`/api/session/${s.id}/done`, { method: 'POST', body: JSON.stringify({ done: next }) });
          if (r?.ok !== true || r.done !== next) throw new Error(r?.error || 'the daemon did not confirm the save');
          state.doneWrites.delete(s.id);
          state.doneConfirmed ??= new Map();
          // `also`: the sub-sessions the daemon marked together with this one.
          for (const id of [s.id, ...(r.also ?? [])]) {
            if (next) root.senkaForgetTalk?.(id);
            state.doneConfirmed.set(id, { poll: state.railPoll ?? 0, done: next });
            const current = state.sessions.find((row) => row.id === id);
            if (current) current.done = next;
          }
        } catch (e) {
          state.doneWrites.set(s.id, String(e?.message || e));
        }
        renderSessions();
      };

      // The tick box. Disabled while that session is mid-turn: deleting one
      // row stops its turn on purpose, because the person is looking straight
      // at it, but a sweep is not aimed the same way and this machine keeps
      // ten sessions open. They can still delete it one row at a time.
      const pick = document.createElement('input');
      pick.type = 'checkbox';
      pick.className = 'fo-row-pick';
      pick.checked = state.selected.has(s.id);
      pick.disabled = state.running.has(s.id);
      pick.hidden = !state.selectMode;
      pick.title = state.running.has(s.id)
        ? 'running — delete this one on its own row if you mean it'
        : 'Select for deletion';
      pick.setAttribute('aria-label', `Select ${s.title || s.id.slice(0, 8)}`);
      pick.onclick = (ev) => {
        ev.stopPropagation();
        // The list as it stands NOW: a row kept by keepUnchanged was drawn
        // from an older list, where `limited` and `index` may be out of date.
        const shownNow = row.parentElement ? [...row.parentElement.children].filter((r) => r._s && r._key === undefined).map((r) => r._s) : limited;
        const here = row.parentElement ? shownNow.indexOf(s) : index;

        // Shift-click selects a range within the SHOWN list.
        if (ev.shiftKey && state.lastPickIndex !== null) {
          const a = state.lastPickIndex;
          const b = here;
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          const ids = shownNow.slice(lo, hi + 1).map((x) => x.id);
          // Apply the clicked state to the whole range.
          if (pick.checked) ids.forEach((id) => state.selected.add(id));
          else ids.forEach((id) => state.selected.delete(id));
          // Prune any ids that are not deletable (running) after a range op.
          for (const id of [...state.selected]) if (state.running.has(id)) state.selected.delete(id);
        } else {
          if (pick.checked) state.selected.add(s.id);
          else state.selected.delete(s.id);
        }

        state.lastPickIndex = here;
        // A range ticks rows other than this one: redraw so they show it now,
        // not at the next poll (only the changed rows are swapped).
        if (ev.shiftKey) renderSessions();
        else renderBatch();
      };

      const open = document.createElement('button');
      open.className = 'fo-row-open';
      // Line 1: state icon, name, badge, date. Line 2 (running only):
      // who is working, in small dim text under the name.
      const line1 = document.createElement('div');
      line1.className = 'fo-row-line1';
      // Every row carries its state in front of the name -- running, waiting
      // on an answer, wanting attention, paused, or idle -- not only the one on
      // screen. Running three things is only useful if you can see which of
      // the three is waiting on you.
      const busy = state.running.has(s.id);
      line1.append(stateIcon(s, busy, resumeSession));
      // The colour label: one small square, a click opens a picker with every colour. Stored on the daemon like `done`.
      const palette = ['', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'fo-row-color';
      if (s.color) swatch.dataset['color'] = s.color;
      swatch.title = s.color ? `Colour: ${s.color} (click to change)` : 'Give this session a colour';
      swatch.setAttribute('aria-label', `Colour of ${s.title || s.id.slice(0, 8)}`);
      swatch.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        document.querySelector('.fo-color-pop')?.remove();
        const pop = document.createElement('div');
        pop.className = 'fo-color-pop';
        const close = () => { pop.remove(); document.removeEventListener('mousedown', away, true); };
        const away = (e) => { if (!pop.contains(e.target)) close(); };
        for (const name of palette) {
          const o = document.createElement('button');
          o.type = 'button';
          o.className = 'fo-row-color fo-color-opt';
          if (name) o.dataset['color'] = name;
          o.title = name || 'No colour';
          o.setAttribute('aria-label', name || 'No colour');
          o.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            close();
            s.color = name === '' ? undefined : name;
            renderSessions();
            try {
              await host.api(`/api/session/${s.id}/color`, { method: 'POST', body: JSON.stringify({ color: name }) });
            } catch {}
          };
          pop.append(o);
        }
        document.body.append(pop);
        const r = swatch.getBoundingClientRect();
        pop.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - pop.offsetWidth - 4))}px`;
        pop.style.top = `${Math.min(r.bottom + 4, window.innerHeight - pop.offsetHeight - 4)}px`;
        document.addEventListener('mousedown', away, true);
      };
      line1.append(swatch);
      // Only on a session filed in a folder: shows it is filed, and one press picks that folder above the list.
      const filed = state.personal?.folders?.length && s.copilot !== true && state.workspaceMode !== 'creative' ? folderFor(s) : '';
      const inFolder = filed ? state.personal.folders.find((f) => f.id === filed) : undefined;
      if (inFolder) {
        const house = document.createElement('button');
        house.type = 'button';
        house.className = 'fo-row-infolder';
        house.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.7H13a1 1 0 0 1 1 1v5.3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/></svg>';
        house.dataset['folder'] = inFolder.id;
        house.title = tr('In folder', 'U folderu') + `: ${inFolder.name}`;
        house.setAttribute('aria-label', `${house.title} · ${s.title || s.id.slice(0, 8)}`);
        house.onclick = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          selectFolder(inFolder.id);
        };
        line1.append(house);
      }
      // A derived name is a GUESS the daemon made from the first message, not
      // something anyone chose. Shown dimmed and italic so the two are never
      // confused: a guess that looks stored is a guess nobody thinks to fix.
      const label = document.createElement('span');
      if (s.titleDerived) label.className = 'fo-derived';
      label.textContent = s.title || s.id.slice(0, 8);
      label.dir = 'auto'; // an Arabic name reads from the right
      line1.append(label);
      // Linked sessions (session-links.ts): a main one says how many hang under it and what waits
      // for the owner; a linked one says when the main's card moved on since it last read it.
      if (s.linked || (s.linkedTo && s.cardStale)) {
        const link = document.createElement('small');
        link.className = 'fo-row-link';
        link.dataset['kind'] = s.linked ? (s.cardPending ? 'waits' : 'main') : 'stale';
        // Short: the rail is narrow and the name must keep its room; the title says it in full.
        link.textContent = s.linked ? `⇄${s.linked}${s.cardPending ? `·${s.cardPending}?` : ''}` : '↻';
        link.title = s.linked
          ? tr(`Main session: ${s.linked} linked session(s), state card version ${s.cardVersion ?? 0}`, `Glavna sesija, vezane sesije: ${s.linked}, karton stanja verzija ${s.cardVersion ?? 0}`) +
            (s.cardPending ? ' — ' + tr(`${s.cardPending} change(s) wait for your decision`, `izmene koje čekaju tvoju odluku: ${s.cardPending}`) : '')
          : tr('Stale: the state card of the main session changed since this session last read it', 'Zastarela: karton stanja glavne sesije se promenio otkad ga je ova sesija poslednji put pročitala');
        link.setAttribute('aria-label', link.title);
        line1.append(link);
      }
      if (s.github?.length > 0) {
        const badge = document.createElement('small');
        badge.textContent = `#${s.github[0].number}`;
        badge.title = s.github.map((link) => `${link.repo}#${link.number}`).join(', ');
        line1.append(badge);
      }
      // The total is a session fact, so it stays beside the session name instead
      // of replacing the date only on hover.
      const tokens = Number.isFinite(s.treeTokens) ? s.treeTokens : Number.isFinite(s.tokens) ? s.tokens : 0;
      if (tokens >= 1000) {
        const count = document.createElement('span');
        count.className = 'fo-row-tokens';
        count.textContent = shortCount(tokens);
        count.title = `${tokens.toLocaleString()} tokens used in this session`;
        line1.append(count);
      }
      if (s.copilot === true) row.classList.add('fo-copilot-row');
      // The date and the state pills share one place at the right; the hover buttons take it over (owner, 2026-11-27).
      const end = document.createElement('span');
      end.className = 'fo-row-end';
      if (badge) {
        const pill = document.createElement('span');
        pill.className = 'fo-row-generator';
        pill.textContent = badge;
        line1.append(pill);
      }

      // The delivery badge comes only from the daemon's measured branch-state record.
      // It is never inferred from a worker's words or from a manually written field.
      // A finished session is never re-measured (daemon reportBranchState skips done ones),
      // so a merge newer than the measurement wins: the old "committed" must not hide "in dev".
      const delivery = s.delivery && !(s.merge && typeof s.merge.at === 'string' && typeof s.delivery.at === 'string' && s.merge.at > (s.delivery.checkedAt ?? s.delivery.at))
        ? s.delivery : null;
      if (delivery) {
        const d = document.createElement('span');
        const deliveryLandedButRunning = busy && ['live', 'on-main', 'in-development'].includes(delivery.state);
        const deliveryTone = deliveryLandedButRunning ? 'run' : delivery.state === 'live' ? 'ok'
          : delivery.state === 'on-main' || delivery.state === 'in-development' ? 'dev'
            : delivery.state === 'merging' ? 'run' : delivery.state === 'merge-stuck' ? 'bad' : 'warn';
        d.className = delivery.state === 'no-work' ? 'fo-row-merge' : `fo-row-merge fo-job-${deliveryTone}`;
        const deliveredText = delivery.state === 'live' ? '✓ in production'
          : delivery.state === 'on-main' ? 'in main · not live'
            : delivery.state === 'in-development' ? 'in development'
              : delivery.state === 'merging' ? '… merging'
                : delivery.state === 'unmeasured' ? 'not measured'
                  : delivery.state === 'no-work' ? tr('no changes to publish', 'nema izmena za objavu')
                    : String(delivery.state).replaceAll('-', ' ');
        d.textContent = deliveryLandedButRunning ? `${deliveredText.replace(/^✓ /, '')} · still running` : deliveredText;
        // The part a narrow rail hides (app.css .fo-row-checked): beside it the session's name had no room at all.
        const more = document.createElement('span');
        more.className = 'fo-row-checked';
        // Not checked lately: grey and said so, never shown as the present (daemon deliveryChecked).
        if (delivery.stale) {
          d.className = 'fo-row-merge fo-job-stale';
          more.textContent = ` · ${d.textContent}`;
          d.textContent = 'stale';
        }
        // When it was really last checked (the tooltip has the full date at every width).
        const checked = new Date(delivery.checkedAt ?? delivery.at);
        if (Number.isFinite(checked.getTime())) {
          const today = checked.toDateString() === new Date().toDateString();
          more.textContent += ` · ${today ? checked.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : checked.toLocaleDateString([], { day: '2-digit', month: '2-digit' })}`;
        }
        d.append(more);
        const checkedSaid = Number.isFinite(checked.getTime()) ? `checked ${checked.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}; ` : '';
        const evidence = delivery.evidence
          ? Object.entries(delivery.evidence).map(([name, proof]) => `${name}: ${proof.status === true ? 'yes' : proof.status === false ? 'no' : 'not measured'} (${proof.source})`).join('; ')
          : 'evidence fields are absent on this legacy measurement';
        d.title = `${checkedSaid}${delivery.text}; ${evidence}`;
        end.append(d);
      }

      // Where this session's work stands in the merge queue, on its own row:
      // merging, merged, or needs you. A landed mark stays, however old: it is
      // where the work IS ("in dev" / "in main"), and the owner reads every
      // session's place from it (2026-10-12; it used to vanish after a day).
      // A merge that STOPPED (needs you, failed) stays marked until a newer
      // one replaces it: its branch never landed.
      if (s.merge && !delivery) {
        const m = document.createElement('span');
        const tone = s.merge.state === 'merged' || s.merge.state === 'already-merged' ? 'ok' : s.merge.state === 'needs-owner' ? 'warn' : s.merge.state === 'failed' ? 'bad' : 'run';
        const landedButRunning = tone === 'ok' && busy;
        // Where the work IS now: production once git finds it there, by ship it
        // or any route (session-merge.ts ProductionTruthCache), else the
        // merge's target. Short names, the rail is narrow (owner, 2026-10-12).
        const lands = s.merge.production || s.merge.target;
        // The word AND the colour say WHICH place: 'in prod' is green, 'in dev'
        // is amber, so the two landings never read as the same state (owner,
        // 2026-10-26). While a turn runs the landing stays visible in the
        // running colour, never as a checkmark: the work after it is not
        // finished yet.
        // 'in prod' ONLY when the daemon measured production (the branch AND the repository's sites,
        // session-merge.ts measureProduction) -- never because a merge went into main (owner, 2026-10-29).
        const landedInProd = tone === 'ok' && typeof s.merge.production === 'string' && s.merge.production === lands;
        m.className = `fo-row-merge fo-job-${landedButRunning ? 'run' : landedInProd ? 'ok' : tone === 'ok' ? 'dev' : tone}`;
        m.textContent = landedButRunning ? `in ${shortBranch(lands)} · still running` : landedInProd ? '✓ in prod' : tone === 'ok' ? `✓ in ${shortBranch(lands)}` : tone === 'warn' ? '! merge needs you' : tone === 'bad' ? '✕ merge failed' : '… merging';
        // git's own answer when it contradicts the stored stop (session-merge.ts):
        // "branch gone" keeps the warning but says why.
        m.title = (s.merge.truthSays ? `${s.merge.truthSays} (${s.merge.target})` : `${s.merge.words} (${s.merge.target})`) +
          (tone === 'ok' && s.merge.production ? `; also in ${s.merge.production}` : '') +
          // In the production branch, but a site, an edge function or a migration is not live yet.
          (tone === 'ok' && s.merge.notLive ? `; NOT in production yet: ${s.merge.notLive}` : '') +
          (landedButRunning ? '; the session is still working -- not finished' : '');
        if (s.merge.truth === 'gone') m.textContent = '! merge: branch gone';
        end.append(m);
      }

      // The tree total covers this session and every sub-session.
      const kids = Number.isInteger(s.children) && s.children > 0 ? s.children : 0;

      // The date remains stable at the far right; tokens now live by the title.
      const meta = document.createElement('span');
      meta.className = 'fo-row-meta';
      const when = new Date(s.at);
      meta.textContent = when.toLocaleDateString();

      // Stopped and waiting on the owner: ONE pill beside the other pills, the same for
      // every way work stops, so it is seen and pressed without opening the session first
      // (owner, 2026-11-13; every stop 2026-11-19). A stopped merge already has its own mark.
      const stop = typeof stopPill === 'function' ? stopPill(s, busy) : null;
      if (stop !== null && !(stop.kind === 'merge' && (s.merge || delivery))) {
        const ask = document.createElement('span');
        ask.setAttribute('role', 'button');
        ask.className = 'fo-row-' + 'merge fo-row-ask' + (stop.tone === 'warn' ? '' : ` fo-row-ask-${stop.tone}`);
        ask.textContent = stop.label;
        ask.title = stop.title;
        // A question, plan or approval is answered under the row; every other stop opens the session.
        ask.onclick = (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          if (!s.pendingPrompt) { void openSession(s.id); return; }
          state.expandedAskSessionId = state.expandedAskSessionId === s.id ? null : s.id;
          renderSessions();
          box.querySelector?.('.fo-inline-ask-input, .fo-inline-ask .fo-btn')?.focus?.();
        };
        end.append(ask);
      }
      end.append(meta);
      line1.append(end);
      open.append(line1);
      // What it waits on, in one line, so the row says it without opening the session.
      if (s.pendingPrompt && !busy) {
        const pq = document.createElement('div');
        pq.className = 'fo-row-question-preview';
        pq.textContent = s.chatSession && s.pendingPrompt.kind === 'plan' && state.sessionId === s.id ? tr('Plan waiting for approval', 'Plan čeka odobrenje') : s.pendingPrompt.summary;
        open.append(pq);
      }
      // Found by what was said: the words around the newest hit, the hit marked. DOM nodes only, never HTML.
      const result = typeof textHitOf === 'function' ? textHitOf(s.id) : null;
      const said = result?.top?.[0];
      if (said != null) {
        const line = document.createElement('div');
        line.className = 'fo-row-said';
        if (Number.isInteger(result.hits) && result.hits > 0) {
          line.append(document.createTextNode(messageCount(result)));
        }
        let pos = 0;
        for (const [a, b] of said.mark) {
          if (a < pos) continue;
          line.append(document.createTextNode(said.snippet.slice(pos, a)));
          const m = document.createElement('mark');
          m.textContent = said.snippet.slice(a, b);
          line.append(m);
          pos = b;
        }
        line.append(document.createTextNode(said.snippet.slice(pos)));
        open.append(line);
      }

      // Who is working, on a running row: small dim second line.
      const wk = busy ? state.worker.get(s.id) : undefined;
      if (wk !== undefined && (wk.label !== null || wk.model !== null)) {
        const line2 = document.createElement('div');
        line2.className = 'fo-row-worker';
        line2.textContent = (wk.label ?? wk.id) + (wk.model !== null ? ' / ' + wk.model : '');
        open.append(line2);
      }

      // `tokens` is already guarded above, so both branches are safe to format.
      const used = tokens > 0
        ? `${tokens.toLocaleString()} tokens${kids > 0 ? ` with its ${kids} sub-session${kids === 1 ? '' : 's'}` : ''}`
        : '';
      open.title = busy
        ? `${new Date(s.at).toLocaleString()} — running now${used !== '' ? `, ${used} so far` : ''}`
        : `${new Date(s.at).toLocaleString()}${used !== '' ? ` — ${used}` : ''}`;
      open.onclick = () => {
        const hit = typeof textHitOf === 'function' ? textHitOf(s.id) : null;
        if (hit === null) void openSession(s.id);
        else void jumpToAt(s.id, hit.at);
      };

      // Two-step delete rather than a confirm dialog: the first click arms it,
      // the second does it. A transcript is not recoverable, and a single
      // misplaced click should not be enough.
      //
      // Armed, the button takes the whole width of both actions and says
      // "Delete" in full. It used to be a small "delete?" squeezed over the
      // pencil that vanished the moment the pointer left the row -- measured
      // 2026-09-24, the owner could not reliably reach it. Now it stays until
      // a click anywhere else, Escape, or five seconds pass.
      const del = document.createElement('button');
      del.className = 'fo-row-del';
      del.textContent = '✕';
      del.title = 'Delete this session';
      del.dataset['armed'] = '0';
      let disarmTimer = null;
      const onAway = (e) => {
        if (e.type === 'keydown' && e.key !== 'Escape') return;
        if (e.type === 'pointerdown' && del.contains(e.target)) return;
        disarm();
      };
      const disarm = () => {
        clearTimeout(disarmTimer);
        document.removeEventListener('pointerdown', onAway, true);
        document.removeEventListener('keydown', onAway, true);
        if (state.armedDelete?.id === s.id) state.armedDelete = null;
        if (!del.isConnected) return;
        del.dataset['armed'] = '0';
        del.textContent = '✕';
        del.title = 'Delete this session';
        row.classList.remove('fo-row-arming');
      };
      // Held in state, not only on the button: a status poll or a session
      // event redraws the whole rail, and an armed button that silently
      // disarms under the pointer is the exact complaint this replaces.
      const arm = (until) => {
        state.armedDelete = { id: s.id, until };
        del.dataset['armed'] = '1';
        del.textContent = 'Delete';
        del.title = 'Click again to delete this session for good';
        row.classList.add('fo-row-arming');
        disarmTimer = setTimeout(disarm, Math.max(0, until - Date.now()));
        document.addEventListener('pointerdown', onAway, true);
        document.addEventListener('keydown', onAway, true);
      };
      if (state.armedDelete?.id === s.id && state.armedDelete.until > Date.now()) {
        arm(state.armedDelete.until);
      }
      del.onclick = async (ev) => {
        ev.stopPropagation();
        if (del.dataset['armed'] !== '1') {
          arm(Date.now() + 5000);
          return;
        }
        disarm();
        // A main task takes its sub-sessions with it: asked once more, with the
        // number. The daemon deletes only if that number is still the true one.
        let tree = '';
        const below = s.deletes?.below ?? kids;
        const copies = s.deletes?.copies ?? 0;
        if (below > 0) {
          const ask = copies > 0
            ? tr(`Permanently delete this session and ${below} related sessions (${copies} copies)?`, `Trajno obrisati ovu sesiju i ${below} povezanih sesija, među njima ${copies} kopija?`)
            : `Delete this task and its ${below} sub-session${below === 1 ? '' : 's'}? All ${below + 1} conversations are deleted for good.`;
          if (!(typeof host.confirm === 'function' ? await host.confirm(ask) : window.confirm(ask))) return;
          tree = `?children=${below}`;
        }
        if (!await confirmTalkEnd([s.id])) return;
        del.disabled = true;
        try {
          await host.api(`/api/session/${s.id}${tree}`, { method: 'DELETE' });
          root.senkaForgetTalk?.(s.id);
        } catch (e) {
          turn('trace', '', `could not delete: ${String(e)}`, 'fo-err');
          return;
        }
        if (state.sessionId === s.id) newSession();
        await refreshStatus();
      };
      // Rename in place rather than through a dialog. The name is being read on
      // the row it sits in, so it should be edited there: a prompt() takes the
      // list away at the moment you need it to pick a name that distinguishes
      // this session from the others.
      const ren = document.createElement('button');
      ren.className = 'fo-row-ren';
      ren.textContent = '✎';
      ren.title = 'Rename this session';
      ren.onclick = (ev) => {
        ev.stopPropagation();
        const box2 = document.createElement('input');
        box2.className = 'fo-row-name';
        box2.value = s.title || '';
        box2.maxLength = 80;
        box2.placeholder = 'name this session';

        // Restore rather than re-render: renderSessions() is driven by
        // state.sessions, which still holds the OLD title until the next
        // status poll, so a re-render here would flash the previous name back.
        const restore = () => {
          box2.replaceWith(open);
          ren.hidden = false;
          del.hidden = false;
          park.hidden = false;
          tagBtn.hidden = false;
        };

        let done = false;
        const commit = async () => {
          if (done) return;
          done = true;
          const title = box2.value.trim();
          // Unchanged is a cancel only for a name that is already STORED. On a
          // DERIVED name, unchanged is the commonest answer -- "yes, that one"
          // -- and treating it as a cancel would make the daemon's guess
          // impossible to keep without first retyping it by hand.
          const keepingDerived = s.titleDerived === true && title !== '';
          if (title === '' || (title === s.title && !keepingDerived)) return restore();
          box2.disabled = true;
          try {
            await host.api(`/api/session/${s.id}/rename`, {
              method: 'POST',
              body: JSON.stringify({ title }),
            });
          } catch (e) {
            turn('trace', '', `could not rename: ${String(e)}`, 'fo-err');
            done = false;
            box2.disabled = false;
            return;
          }
          s.title = title;
          // The name is stored now, so it stops rendering as a guess. Cleared
          // HERE rather than waiting for the next poll: 15 seconds of italics
          // after a deliberate save reads as if the save did not take.
          s.titleDerived = false;
          if (s.id === state.sessionId) host.sessionTitle = title;
          restore();
          // Only the name changes. Rebuilding the button would drop the state
          // icon and the date pill until the next poll.
          label.className = '';
          label.textContent = title;
        };

        box2.onkeydown = (k) => {
          if (k.key === 'Enter') { k.preventDefault(); void commit(); }
          if (k.key === 'Escape') { done = true; restore(); }
        };
        box2.onblur = () => void commit();

        open.replaceWith(box2);
        ren.hidden = true;
        del.hidden = true;
        park.hidden = true;
        tagBtn.hidden = true;
        box2.focus();
        box2.select();
      };

      // Park / unpark: the session stays open and keeps working, it only moves
      // between the list and the Parked section (owner, 2026-11-02).
      const isParked = state.parked.has(s.id);
      const park = document.createElement('button');
      park.type = 'button';
      park.className = 'fo-row-park';
      park.textContent = isParked ? '\u21E7' : 'P';
      park.title = isParked ? 'Unpark this session' : 'Park this session (set it aside)';
      park.setAttribute('aria-label', `${isParked ? 'Unpark' : 'Park'} ${s.title || s.id.slice(0, 8)}`);
      park.onclick = (ev) => {
        ev.stopPropagation();
        if (isParked) state.parked.delete(s.id); else state.parked.add(s.id);
        try { localStorage.setItem(key('parked'), JSON.stringify([...state.parked])); } catch {}
        // Guarded: the rail unit tests lift renderSessions alone.
        if (typeof saveParked === 'function') saveParked(s.id, !isParked);
        renderSessions();
      };

      // Tags stay in the filter below Find sessions; this quiet button only
      // opens their editor for the current row.
      const tags = state.personal?.tags?.[s.id] ?? [];
      const tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      tagBtn.className = 'fo-row-tagbtn';
      tagBtn.textContent = '#';
      tagBtn.title = tags.length > 0 ? `Tags: ${tags.map((t) => `#${t}`).join(' ')} (click to change)` : 'Tag this session';
      tagBtn.setAttribute('aria-label', `Tags of ${s.title || s.id.slice(0, 8)}`);
      tagBtn.onclick = (ev) => {
        ev.stopPropagation();
        const box3 = document.createElement('input');
        box3.className = 'fo-row-name';
        box3.value = tags.map((t) => `#${t}`).join(' ');
        box3.placeholder = '#tag #another';
        let done = false;
        const restore = () => { box3.replaceWith(open); };
        const commit = async () => {
          if (done) return;
          done = true;
          const next = box3.value.split(/[\s,]+/).map((x) => x.replace(/^#+/, '')).filter((x) => x !== '');
          box3.disabled = true;
          try {
            await host.api('/api/me/tags', { method: 'POST', body: JSON.stringify({ session: s.id, tags: next }) });
          } catch (e) {
            turn('trace', '', `could not tag: ${String(e)}`, 'fo-err');
            return restore();
          }
          restore();
          await loadPersonal();
        };
        box3.onkeydown = (k) => {
          if (k.key === 'Enter') { k.preventDefault(); void commit(); }
          if (k.key === 'Escape') { done = true; restore(); }
        };
        box3.onblur = () => void commit();
        open.replaceWith(box3);
        box3.focus();
      };

      row.append(...lead, mark, pick, open, tagBtn, park, ren, del);
      if (state.personal?.loaded && s.copilot !== true && (state.personal.folders.length || (s.chatSession === undefined && !s.parent))) {
        const move = document.createElement('button');
        move.type = 'button';
        move.className = 'fo-row-tagbtn fo-row-folder';
        move.textContent = '↪';
        move.title = s.chatSession === undefined && !s.parent ? tr('Move to folder or Chats', 'Premesti u folder ili Četove') : tr('Move to folder', 'Premesti u folder');
        move.setAttribute('aria-label', move.title + ' · ' + (s.title || s.id));
        move.onclick = (ev) => { ev.stopPropagation(); folderDialog('move', s); };
        row.append(move);
      }
      // Linking without a drag (keyboard, touch): the same choice in a small window.
      if (s.copilot !== true && !s.parent && !s.linked && typeof linkDialog === 'function') {
        const chain = document.createElement('button');
        chain.type = 'button';
        chain.className = 'fo-row-tagbtn fo-row-linkbtn';
        chain.textContent = '⇄';
        chain.title = tr('Link to a main session', 'Veži uz glavnu sesiju');
        chain.setAttribute('aria-label', chain.title + ' · ' + (s.title || s.id));
        chain.onclick = (ev) => { ev.stopPropagation(); linkDialog(s); };
        row.append(chain);
      }
      if (typeof appendOpenInApp === 'function') appendOpenInApp(row, s.id);
      box.append(row);
      if (s.pendingPrompt && state.expandedAskSessionId === s.id && !busy && typeof drawInlineResponder === 'function') box.append(drawInlineResponder(s));
      } catch (e) {
        console.error(`rail: session ${s.id} could not be drawn --`, e);
        // Visibly broken, not a quieter copy of a normal row: a row missing its
        // buttons with no explanation is the same silent failure one step down.
        const row = document.createElement('div');
        row.className = `fo-row fo-row-broken ${s.id === state.sessionId ? 'fo-on' : ''}`.trim();
        const open = document.createElement('button');
        open.className = 'fo-row-open';
        const name = typeof s.title === 'string' && s.title !== '' ? s.title : String(s.id).slice(0, 8);
        open.textContent = `⚠ ${name} — row failed, see console`;
        open.title = `this row could not be drawn: ${String(e)}`;
        open.onclick = () => void openSession(s.id);
        row.append(open);
        box.append(row);
      }
    }
    } finally {
      keepUnchanged(live, box);
    }

    /** A detached twin to draw into. The rail tests' fake DOM has no insertBefore, so there it draws in place. */
    function offscreen(el) {
      return el && typeof el.insertBefore === 'function' ? document.createElement(el.tagName) : el;
    }

    /**
     * Move `fresh`'s children into `live`, keeping each old session row that
     * was drawn from the same session object and looks the same: its node --
     * with its focus, hover and handlers -- stays put. A row that did change
     * is swapped in without replaying the entrance animation;
     * a session new to the list still rises in. An element is matched by its
     * `_key` (the Copilot rows, headers and boxes) or its session id; a `_box`
     * is kept as a shell and matched inside, so the Copilot folds keep their
     * scroll. Unkeyed hints and the stop bar are simply replaced, as before.
     */
    function keepUnchanged(live, fresh) {
      if (live === fresh) return;
      // `checked` is a property the markup does not carry.
      const look = (el) => el.outerHTML + [...el.querySelectorAll('input')].map((i) => (i.checked ? 1 : 0)).join('');
      const keyOf = (el) => el._key ?? el._s?.id;
      const old = new Map();
      for (const el of live.children) if (keyOf(el) !== undefined) old.set(keyOf(el), el);
      const swapped = [];
      const next = [...fresh.children].map((el) => {
        const k = keyOf(el);
        const was = k === undefined ? undefined : old.get(k);
        if (was === undefined) return el;
        old.delete(k);
        if (el._box === true && was._box === true && was.cloneNode(false).outerHTML === el.cloneNode(false).outerHTML) {
          keepUnchanged(was, el);
          return was;
        }
        if (was._s === el._s && look(was) === look(el)) return was;
        swapped.push(el);
        return el;
      });
      // Drop what goes first, so the rows that stay never move (a move would
      // detach them and replay the animation all the same).
      const keep = new Set(next);
      for (const el of [...live.childNodes]) if (!keep.has(el)) el.remove();
      let at = live.firstChild;
      for (const el of next) {
        if (el === at) at = at.nextSibling;
        else live.insertBefore(el, at);
      }
      for (const el of swapped) for (const a of el.getAnimations?.() ?? []) if (a.animationName === 'fo-rise') a.finish();
    }
  }

  /**
   * The repositories the rail can filter by -- one entry each, never one per
   * worktree or per spelling of a path (repoKey above).
   *
   * Built from the sessions themselves, so it only ever offers a repository
   * that has something in it. Rebuilt on each render because sessions arrive by
   * poll -- but the SELECTION is preserved across rebuilds, or typing would be
   * undone by the next tick.
   */
  function renderRepoFilter() {
    const sel = $('[data-session-repo]');
    if (sel === null) return;

    // key -> the path shown for it, taken from the newest session that has it.
    const repos = new Map();
    for (const s of state.sessions) {
      const k = repoKey(s);
      if (k !== '' && !repos.has(k)) repos.set(k, s.repo ?? s.workDir);
    }
    const folders = [...repos.keys()];
    // Same order the picker uses: sessions are newest-first, so this is "most
    // recently worked in".
    const wanted = ['', ...folders];
    const have = [...sel.options].map((o) => o.value);
    // Rebuilt only when the set actually changed. Replacing the options on
    // every poll would close an open dropdown under the pointer.
    if (have.length === wanted.length && have.every((v, i) => v === wanted[i])) {
      sel.value = state.filterRepo;
      return;
    }

    sel.replaceChildren();
    const all = document.createElement('option');
    all.value = '';
    all.textContent = 'All';
    sel.append(all);
    for (const f of folders) {
      const shown = repos.get(f);
      const o = document.createElement('option');
      o.value = f;
      o.textContent = shortRepo(shown);
      o.title = shown === '.' ? state.repoCwd || '.' : shown;
      sel.append(o);
    }
    // A repository whose last session was just deleted is gone from the list; the
    // filter falls back to all rather than staying on a value with no option,
    // which would silently show an empty rail.
    sel.value = folders.includes(state.filterRepo) ? state.filterRepo : '';
    state.filterRepo = sel.value;
    try { localStorage.setItem(key('session-filter-repo'), state.filterRepo); } catch {}
  }

  /**
   * Delete every ticked session, one at a time.
   *
   * The existing per-session DELETE is reused rather than given a batch route:
   * that one route already stops the turn, drops held proposals, removes the
   * log AND removes the session's images, and a second route doing four things
   * slightly differently is how the two drift apart.
   *
   * Failures do not stop the run. One session that refuses to delete must not
   * strand the other nine, and the ids that failed are reported rather than
   * counted as done.
   */
  async function deleteSelected() {
    const { ids } = selectionState();
    if (ids.length === 0 || !await confirmTalkEnd(ids)) return;

    const go = $('[data-act="batch-del"]');
    go.disabled = true;
    go.textContent = `deleting ${ids.length}…`;

    const failed = [];
    const kept = [];
    for (const id of ids) {
      try {
        // `?ifIdle` -- the daemon REFUSES rather than stopping a turn.
        //
        // The running check above reads a status poll up to fifteen seconds
        // old, so a session that started a turn since it was ticked still
        // looks idle to this client. Only `this.busy` on the daemon knows,
        // and a deleted transcript is the one thing that does not come back.
        //
        // `host.api` throws on a non-ok response, which is what keeps both a
        // refusal and a failure out of the success count below. The
        // arithmetic depends on that: a host whose `api` returned instead of
        // throwing would turn every one of them into a silent success.
        await host.api(`/api/session/${id}?ifIdle`, { method: 'DELETE' });
        root.senkaForgetTalk?.(id);
        state.selected.delete(id);
      } catch (e) {
        // Matched on the daemon's MESSAGE, not on a status code: `host.api`
        // throws `body.error` when the response carries one, so the 409 never
        // reaches this catch as a number.
        if (String(e).includes('running a turn')) {
          // Kept, which is exactly what the bar promised -- not a failure.
          // Left ticked so it can be deleted once the turn ends.
          kept.push(id);
        } else {
          failed.push(id);
          turn('trace', '', `could not delete ${id.slice(0, 8)}: ${String(e)}`, 'fo-err');
        }
      }
    }

    // If the session on screen was among them, leave it rather than keep
    // showing a transcript that no longer exists on the daemon.
    if (
      state.sessionId !== null &&
      ids.includes(state.sessionId) &&
      !failed.includes(state.sessionId) &&
      !kept.includes(state.sessionId)
    ) {
      newSession();
    }

    // Read the rail back from the daemon rather than from what this client
    // believes it just did -- the whole point of a batch is that several
    // things changed, and one of them may have failed. This also redraws the
    // bar, so the outcome line below is written AFTER it and survives.
    await refreshStatus();

    const gone = ids.length - failed.length - kept.length;
    // Said on the BATCH BAR, not only in the transcript. Sweeping the rail is
    // something you do with no session open, and `turn()` writes into a log
    // pane that may be empty, hidden, or cleared by the newSession() above --
    // so a batch that did not fully land would read as fully done.
    //
    // A KEPT session is said too, and said separately: it is the promise being
    // honoured, not a fault, and a number lower than the button said needs a
    // reason next to it either way.
    const note =
      `deleted ${gone}` +
      (kept.length > 0 ? `, ${kept.length} started a turn and were kept` : '') +
      (failed.length > 0 ? `, ${failed.length} refused` : '');

    if (failed.length > 0 || kept.length > 0) {
      const bar = $('[data-batch]');
      bar.hidden = false;
      if (failed.length > 0) bar.classList.add('fo-batch-bad');
      $('[data-batch-count]').textContent = note;
      const go = $('[data-act="batch-del"]');
      go.disabled = true;
      go.textContent = failed.length > 0 ? 'see the log' : 'done';
    }
    turn('trace', '', note, failed.length > 0 ? 'fo-err' : '');
  }

  async function refreshJobs() {
    const box = $('[data-jobs]');
    try {
      // The queue is the session's repository's own; with no session there is none.
      // "all" ticked (view only): the daemon lists every repository's merges.
      const everyRepo = $('[data-queue-all]')?.checked === true;
      const q = state.sessionId ? `?session=${encodeURIComponent(state.sessionId)}${everyRepo ? '&all=1' : ''}` : everyRepo ? '?all=1' : '';
      const answer = await host.api(`/api/jobs${q}`);
      const qRepo = $('[data-queue-repo]');
      // No session, no repository: the pill empties (and hides) rather than keep the last one.
      if (qRepo) {
        qRepo.textContent = answer.repoName ?? '';
        qRepo.title = `The merge list is for this repository: ${answer.repoName ?? ''}`;
      }
      const { configured, error } = answer;
      /**
       * One row per branch: its newest merge. "Try again" makes a new job for
       * the same branch, and the stopped one it replaces is history -- listed
       * too, it offered its own "try again" beside the new attempt's.
       */
      const seen = new Set();
      const jobs = (answer.jobs ?? []).filter((j) => {
        if (!j.daemon) return true;
        // The target is part of it: feat/x into main and feat/x into
        // development are two merges, and one landing must not hide the
        // other stopping.
        const k = `${j.sessionId}\u0000${j.branch}\u0000${j.target}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      // The one line the folded queue shows: how many merges are running or waiting.
      const countEl = $('[data-queue-count]');
      if (countEl) {
        const active = jobs.filter((j) => !['merged', 'already-merged', 'needs-owner', 'failed', 'cancelled', 'dismissed'].includes(j.state)).length;
        countEl.textContent = `${active} active`;
        countEl.dataset['n'] = String(active);
      }
      // With no session open there is no repository to ask about its OWN
      // queue -- but the daemon's merges are still worth seeing: listed, with
      // the daemon's sentence above them rather than instead of them.
      // "All" ticked: the locks of the other repositories, each with its name.
      const otherLockLines = () => {
        for (const o of answer.otherLocks ?? []) {
          const p = document.createElement('p');
          p.className = o.lock?.error || (o.lock?.verdict !== undefined && o.lock.verdict !== 'ok') ? 'fo-hint fo-job-dismiss-err' : 'fo-hint';
          p.textContent = `Lock (${o.repoName}): ${o.lock?.error ?? o.lock?.words ?? ''}`;
          box.append(p);
        }
      };
      if (!configured && error && (jobs.length > 0 || (answer.otherLocks ?? []).length > 0)) {
        box.replaceChildren();
        const p = document.createElement('p');
        p.className = 'fo-hint';
        p.textContent = 'All merges (open a session to see its repository only).';
        box.append(p);
        otherLockLines();
        renderMergeList(box, jobs);
        showMergeRows(jobs);
        clearTimeout(jobsTimer);
        if (jobs.some((j) => j.daemon && !MERGE_DONE.has(j.state))) jobsTimer = setTimeout(() => void refreshJobs(), 3000);
        return;
      }
      // The daemon's own reason, when it has one: "git failed" and "no queue"
      // must not share a sentence.
      if (!configured && error) {
        box.replaceChildren();
        showMergeRows([]);
        const p = document.createElement('p');
        p.className = 'fo-hint';
        p.textContent = String(error);
        box.append(p);
        return;
      }
      box.replaceChildren();
      const note = (t) => {
        const p = document.createElement('p');
        p.className = 'fo-hint';
        p.textContent = t;
        box.append(p);
      };
      if (!configured) {
        showMergeRows([]);
        return note('This repository keeps no merge queue.');
      }

      /**
       * A merge job that was open last time and is not now has FINISHED --
       * and a green merge moves the preview server onto the new commit, so
       * this is the one moment its dot is worth re-asking about. The probe is
       * not put on the status tick itself: it waits up to three seconds.
       *
       * "Open" is simply "listed": the queue's listing names only jobs still
       * waiting or blocked, and its status column is not parsed reliably
       * (listJobs reads the branch there -- measured 2026-09-24 against
       * jobq.ps1's list format), so presence is the fact used.
       */
      // The repository queue's own reading: a failure to read it is said, so a
      // blank list never passes for an empty queue.
      const qinfo = answer.queue ?? null;

      // A queue job that stopped (blocked) has left the line: a fresh look at
      // the preview is worth it then too. A FAILED read is not a finish -- jobs
      // missing from a list that could not be read did not go anywhere.
      if (!qinfo?.error) {
        const open = new Set(jobs.filter((j) => j.type === 'merge' && j.state !== 'blocked').map((j) => j.id));
        const finished = [...openMergeJobs].some((id) => !open.has(id));
        openMergeJobs = open;
        if (finished) {
          void refreshPreviewDot();
          void refreshBranch();
        }
      }

      /**
       * The merge lock, always shown while someone holds it: whose, which
       * phase, how long, alive or not. Dead or hung is red with "Otključaj" --
       * the owner's click, never Senka's own decision. Owner's ask 2026-10-03:
       * no blind waiting; a stuck lock must be visible at once.
       */
      const lk = answer.lock ?? null;
      const lockLine = () => {
        otherLockLines();
        // No session: the pinned queue's own reading of a lock that is not fine.
        if (lk === null && qinfo?.abandonedLock) {
          const q = document.createElement('p');
          q.className = 'fo-hint fo-job-dismiss-err';
          q.textContent = `Lock: ${qinfo.abandonedLock}`;
          box.append(q);
          return;
        }
        if (lk === null) return;
        const p = document.createElement('p');
        if (lk.error) {
          p.className = 'fo-hint fo-job-dismiss-err';
          p.textContent = String(lk.error);
          box.append(p);
          return;
        }
        const bad = lk.verdict !== 'ok';
        // Breakable only when dead or hung; kept-for-a-person and unreadable
        // locks are said in the same colour but offer no button (the
        // orchestrator refuses to break them blind, and so does the daemon).
        // The daemon says whether a break can succeed (dead, or hung with a
        // recorded process); a button that can only fail is not shown.
        const breakable = lk.breakable === true;
        p.className = bad ? 'fo-hint fo-job-dismiss-err' : 'fo-hint';
        p.textContent = `Lock: ${lk.words}`;
        if (breakable && state.sessionId) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'fo-job-again';
          b.textContent = 'Unlock';
          b.title = 'Stop the stuck process and release the merge lock';
          b.onclick = async () => {
            b.disabled = true;
            try {
              const r = await host.api(`/api/merge-lock/break?session=${encodeURIComponent(state.sessionId)}`, {
                method: 'POST',
                headers: { 'x-senka-action': 'unlock-merge' },
              });
              turn('trace', '', r.ok ? `lock: ${r.output}` : `lock NOT released: ${r.error}`, r.ok ? '' : 'fo-err');
            } catch (e) {
              turn('trace', '', `lock NOT released: ${String(e?.message ?? e)}`, 'fo-err');
            }
            void refreshJobs();
          };
          p.append(' ', b);
        }
        box.append(p);
      };
      if (jobs.length === 0) {
        showMergeRows([]);
        lockLine();
        // A held lock is watched even with nothing of this session's waiting.
        if (lk !== null) {
          clearTimeout(jobsTimer);
          jobsTimer = setTimeout(() => void refreshJobs(), 5000);
        }
        if (qinfo?.olderBlocked > 0) note(`${qinfo.olderBlocked} older stopped queue job(s) not listed (scripts/jobq.ps1 list)`);
        if (qinfo?.error) {
          // Not "nothing merging": nothing could be READ. Look again soon.
          note(String(qinfo.error));
          clearTimeout(jobsTimer);
          jobsTimer = setTimeout(() => void refreshJobs(), 5000);
          return;
        }
        return note('Nothing merging. Press Merge on a session and it appears here.');
      }
      lockLine();
      renderMergeList(box, jobs);
      showMergeRows(jobs);
      if (qinfo?.error) note(String(qinfo.error));
      if (qinfo?.olderBlocked > 0) note(`${qinfo.olderBlocked} older stopped queue job(s) not listed (scripts/jobq.ps1 list)`);
      if (qinfo?.settledBlocked > 0) note(`${qinfo.settledBlocked} stopped queue job(s) already settled (merged, branch gone, or retried) — not listed`);

      // While anything is still moving, look again soon: a merge takes seconds
      // to minutes, and the 15-second status tick made it look stuck. Pushed
      // events (merge-job) refresh sooner still; this is the floor. The
      // repository queue pushes nothing, so its open jobs are polled too.
      clearTimeout(jobsTimer);
      if (jobs.some((j) => j.daemon && !MERGE_DONE.has(j.state))) jobsTimer = setTimeout(() => void refreshJobs(), 3000);
      else if (qinfo?.error || lk !== null || jobs.some((j) => !j.daemon && j.state !== 'blocked')) jobsTimer = setTimeout(() => void refreshJobs(), 5000);
    } catch (e) {
      // Said, not emptied: a list that silently goes blank mid-merge (a
      // daemon restart, one failed fetch) reads as the merge vanishing. The
      // rows already on screen stay; the line under them says why they are
      // not fresh, and it looks again soon.
      box.querySelector('.fo-job-stale')?.remove();
      const p = document.createElement('p');
      p.className = 'fo-hint fo-job-stale';
      p.textContent = `could not read the merge list just now (${String(e?.message ?? e)}); trying again`;
      box.append(p);
      clearTimeout(jobsTimer);
      jobsTimer = setTimeout(() => void refreshJobs(), 5000);
    }
  }

  /**
   * A row of the repository's own jobq.ps1 queue (Stvorio): its place in line,
   * the branch, and whether anything is moving it. The head line alone must
   * answer "is it moving?" -- the rail hides the lines under a running row.
   */
  function jobqRow(j) {
    const row = document.createElement('div');
    const tone = j.motion === 'stuck' ? 'bad' : j.motion === 'blocked' ? 'warn' : 'run';
    row.className = `fo-job fo-job-${tone}`;
    row.dataset.jobId = j.id;
    row.title = `${j.id} · ${j.status}${j.note ? `\n${j.note}` : ''}`;

    const head = document.createElement('div');
    head.className = 'fo-job-head';
    const mark = document.createElement('span');
    mark.className = 'fo-job-mark';
    mark.textContent = j.motion === 'moving' ? '▶' : j.motion === 'waiting' ? '…' : j.motion === 'stuck' ? '✕' : '!';
    mark.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'fo-job-name';
    name.textContent = (j.position ? `#${j.position} ${j.branch}` : j.branch) + (j.repoName ? ` · ${j.repoName}` : '');
    const when = document.createElement('span');
    when.className = 'fo-job-when';
    const ago = agoShort(j.since);
    when.textContent =
      j.motion === 'moving' ? `running ${ago}` : j.motion === 'waiting' ? 'waiting' : j.motion === 'stuck' ? 'stuck' : 'stopped';
    head.append(mark, name, when);
    row.append(head);

    const line = (text, cls) => {
      const p = document.createElement('div');
      p.className = cls;
      p.textContent = text;
      row.append(p);
    };
    line(`${j.status} · ${j.id}`, 'fo-job-words');
    if (j.note) line(j.note, j.motion === 'moving' || j.motion === 'waiting' ? 'fo-job-sub' : 'fo-job-reason');
    return row;
  }

  /**
   * The merge list in the ORDER WORK IS DONE (owner's ask 2026-10-07): the
   * running merge of each repository first, then the rest by their place in
   * line, then stopped ones, then landed ones. Newest-first had the merge that
   * will land LAST at the top, and read as the work order. Earlier stopped
   * attempts of a branch that has a newer job go into a folded group.
   */
  const STEP_ORDER = ['wait', 'check', 'resolve', 'lock', 'proof', 'done'];
  const STEP_LABEL = { wait: 'Waiting', check: 'Checking', resolve: 'Resolving', lock: 'Merge lock', proof: 'Proof', done: 'Done' };
  function orderMergeJobs(jobs) {
    const rank = (j) => {
      if (!j.daemon) return 3;
      if (j.superseded) return 4;
      if (typeof j.position === 'number') return 0;
      if (j.state === 'needs-owner' || j.state === 'failed') return 1;
      return 2;
    };
    return [...jobs].sort((a, b) => {
      const r = rank(a) - rank(b);
      if (r !== 0) return r;
      if (rank(a) === 0) return a.position - b.position || String(a.repoName).localeCompare(String(b.repoName));
      return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
    });
  }
  function renderMergeList(box, jobs) {
    const ordered = orderMergeJobs(jobs);
    const old = ordered.filter((j) => j.daemon && j.superseded);
    for (const j of ordered) if (!(j.daemon && j.superseded)) box.append(j.daemon ? mergeJobRow(j) : jobqRow(j));
    if (old.length > 0) {
      const d = document.createElement('details');
      d.className = 'fo-job-history';
      const s = document.createElement('summary');
      s.textContent = `Earlier attempts (${old.length})`;
      s.title = 'Stopped attempts of branches that have a newer merge in the queue';
      d.append(s);
      for (const j of old) d.append(mergeJobRow(j));
      box.append(d);
    }
  }
  const minutesSince = (iso) => (iso ? Math.max(0, (Date.now() - Date.parse(iso)) / 60000) : null);
  /**
   * The step track: six segments, the done ones filled, the current one
   * pulsing -- it IS the progress bar. Under it one line: where it is, and for
   * the running merge "X of usually Y min" with a time bar that turns amber
   * once it runs longer than usual. Waiting rows say their estimated start.
   */
  function stepTrack(j) {
    if (!j.step) return null;
    const at = STEP_ORDER.indexOf(j.step);
    const wrap = document.createElement('div');
    wrap.className = 'fo-job-progress';
    const track = document.createElement('div');
    track.className = 'fo-job-steps';
    track.setAttribute('role', 'img');
    track.setAttribute('aria-label', `Step ${at + 1} of ${STEP_ORDER.length}: ${STEP_LABEL[j.step]}`);
    STEP_ORDER.forEach((s, i) => {
      const seg = document.createElement('span');
      seg.className = 'fo-step' + (j.step === 'done' || i < at ? ' fo-step-done' : i === at ? ' fo-step-now' : '');
      seg.title = STEP_LABEL[s];
      track.append(seg);
    });
    wrap.append(track);
    const line = document.createElement('div');
    line.className = 'fo-job-progress-line';
    const elapsed = minutesSince(j.startedAt);
    const usual = typeof j.usualMin === 'number' ? j.usualMin : null;
    if (j.step === 'done') {
      line.textContent = 'Done';
    } else if (j.step === 'wait') {
      line.textContent = j.etaMin != null ? `Waiting · #${j.position} · starts in ~${Math.max(1, Math.round(j.etaMin - (usual ?? 0)))} min` : `Waiting · #${j.position ?? '?'}`;
    } else {
      const label = STEP_LABEL[j.step];
      line.textContent = elapsed !== null && usual !== null
        ? `${label} · ${Math.round(elapsed)} of usually ~${Math.round(usual)} min`
        : elapsed !== null ? `${label} · ${Math.round(elapsed)} min` : label;
      if (elapsed !== null && usual !== null) {
        const bar = document.createElement('div');
        bar.className = 'fo-job-time' + (elapsed > usual ? ' fo-job-time-over' : '');
        const fill = document.createElement('span');
        fill.style.width = `${Math.min(100, Math.round((elapsed / usual) * 100))}%`;
        bar.append(fill);
        wrap.append(bar);
        if (elapsed > usual) line.textContent += ' · slower than usual';
      }
    }
    wrap.append(line);
    return wrap;
  }

  /**
   * One merge, as the owner reads it: whose, where to, what it is doing now,
   * how long ago -- and, only when it stopped, why and a way to try again.
   * Clicking it opens the session it came from.
   */
  function mergeJobRow(j) {
    const row = document.createElement('div');
    const tone = j.state === 'merged' || j.state === 'already-merged' ? 'ok' : j.state === 'needs-owner' ? 'warn' : j.state === 'failed' ? 'bad' : 'run';
    row.className = `fo-job fo-job-${tone}`;
    row.dataset.jobId = j.id;
    // The rail shows only the head line; the whole story is in the hover card.
    row.addEventListener('mouseenter', () => jobPopShow(row, j));
    row.addEventListener('mouseleave', () => jobPopHide(j.id));
    row.addEventListener('focusin', () => jobPopShow(row, j));
    row.addEventListener('focusout', () => jobPopHide(j.id));

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'fo-job-head';
    const mark = document.createElement('span');
    mark.className = 'fo-job-mark';
    mark.textContent = tone === 'ok' ? '✓' : tone === 'warn' ? '!' : tone === 'bad' ? '✕' : '…';
    mark.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'fo-job-name';
    name.textContent = (typeof j.position === 'number' ? `#${j.position} ` : '') + (j.title || j.branch);
    const when = document.createElement('span');
    when.className = 'fo-job-when';
    // A place in line has a start estimate, a running merge its minutes so far;
    // only finished rows say how long ago -- "6 min" on every row read as a
    // countdown (measured 2026-10-07).
    const run = minutesSince(j.startedAt);
    when.textContent =
      j.step === 'wait' && j.etaMin != null ? `~${Math.max(1, Math.round(j.etaMin - (j.usualMin ?? 0)))}m`
        : typeof j.position === 'number' && run !== null ? `${Math.round(run)}m`
          : agoShort(j.updatedAt);
    head.append(mark, name);
    if (j.badge) {
      // Where it lands, left of the repository chip; blinks only while the job runs (laneBadge).
      const badge = document.createElement('span');
      badge.className = `fo-job-lane fo-job-lane-${j.badge.lane ?? 'none'}${j.badge.active ? ' fo-job-lane-live' : ''}`;
      badge.textContent = j.badge.label;
      badge.title = j.badge.active ? `${j.badge.label}: running now (${j.state})` : `${j.badge.label} (${j.state})`;
      head.append(badge);
    }
    if (j.repoName) {
      // Two repositories merge side by side, each with its own #1.
      const chip = document.createElement('span');
      chip.className = 'fo-job-repo';
      chip.textContent = String(j.repoName).split('-')[0];
      chip.title = j.repoName;
      head.append(chip);
    }
    head.append(when);
    if (j.sessionId && j.sessionId !== 'external') head.onclick = () => void openSession(j.sessionId);
    row.append(head);
    const prog = stepTrack(j);
    if (prog) row.append(prog);

    const line = (text, cls) => {
      const p = document.createElement('div');
      p.className = cls;
      p.textContent = text;
      row.append(p);
      return p;
    };
    // Which session this is, under the head so the head stays one line wide.
    const session = j.sessionId && j.sessionId !== 'external' ? state.sessions.find((x) => x.id === j.sessionId) : undefined;
    if (session?.title) line(session.title, 'fo-job-session').title = session.title;
    line(`${j.status} · ${j.branch} → ${j.target}`, 'fo-job-words');
    if (j.reason) line(j.reason, 'fo-job-reason');
    if (j.live) line(j.live, /NOT (moved|checked)/.test(j.live) ? 'fo-job-reason' : 'fo-job-sub');
    if (j.leftover) line(`left behind: ${j.leftover}`, 'fo-job-reason');
    // Redone under another branch that landed: "try again" would merge the
    // old code again (2026-10-12), so the row says so and the button says
    // what it really does.
    if (j.replacedBy) line(`this session later landed ${j.replacedBy} -- if that is this work redone, dismiss this one`, 'fo-job-sub');

    if (j.state === 'needs-owner' || j.state === 'failed') {
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'fo-job-again';
      again.textContent = j.replacedBy ? 'try anyway' : 'try again';
      if (j.replacedBy) again.title = `Merges ${j.branch} again even though ${j.replacedBy} already landed`;
      again.onclick = async (ev) => {
        ev.stopPropagation();
        again.disabled = true;
        try {
          const r = await host.api(`/api/merge-jobs/${encodeURIComponent(j.id)}/retry${j.replacedBy ? '?force=1' : ''}`, { method: 'POST' });
          // Already in the target, or the branch gone: git's answer, not a
          // failure -- said plainly, with the status correction if one was made.
          if (r.ok !== true) turn('trace', '', String(r.error ?? 'could not try again'), r.merged || r.truth === 'gone' ? undefined : 'fo-err');
          if (typeof r.settled === 'string') turn('trace', '', r.settled);
        } catch (e) {
          // host.api throws on any non-2xx with the daemon's own sentence, so
          // this is not always "unreachable" -- say what came back.
          turn('trace', '', `could not try again: ${String(e?.message ?? e)}`, 'fo-err');
        }
        void refreshJobs();
      };
      row.append(again);
    }

    // A finished merge can be taken off the list; a running one cannot.
    if (MERGE_DONE.has(j.state)) {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'fo-job-x';
      x.textContent = '✕';
      x.title = 'Remove from the list (nothing in git changes)';
      x.setAttribute('aria-label', `Remove ${j.title || j.branch} from the merge list`);
      x.onclick = async (ev) => {
        ev.stopPropagation();
        x.disabled = true;
        await dismissMergeJobs([j.id]);
      };
      row.append(x);
    }
    return row;
  }

  /** After a rebuild: what "Clear all" would remove, and the open hover card moved onto its new row. */
  function showMergeRows(jobs) {
    shownMergeJobs = jobs.filter((j) => j.daemon);
    const clear = $('[data-act="queue-clear"]');
    if (clear) {
      const landed = shownMergeJobs.filter((j) => j.state === 'merged' || j.state === 'already-merged');
      clear.hidden = landed.length === 0;
      clear.disabled = false;
      clear.onclick = async () => {
        clear.disabled = true;
        await dismissMergeJobs(landed.map((j) => j.id));
      };
    }
    // The rows were replaced, so no mouseleave will come for the old one.
    if (jobPopFor !== null) {
      const j = shownMergeJobs.find((x) => x.id === jobPopFor);
      const row = j && $(`.fo-job[data-job-id="${CSS.escape(j.id)}"]`);
      if (row && row.matches(':hover, :focus-within')) jobPopShow(row, j);
      else jobPopHide(jobPopFor);
    }
  }

  /**
   * Take merges off the list. A refusal is said under the list itself, where
   * the click was, never swallowed: a ✕ that does nothing reads as a broken
   * button. One line for the whole "Clear all", not one per row.
   */
  async function dismissMergeJobs(ids) {
    const failed = [];
    for (const id of ids) {
      try {
        const r = await host.api(`/api/merge-jobs/${encodeURIComponent(id)}/dismiss`, { method: 'POST' });
        if (r.ok !== true) failed.push(String(r.error ?? 'refused'));
      } catch (e) {
        // host.api throws on any non-2xx with the daemon's own sentence.
        failed.push(String(e?.message ?? e));
      }
    }
    if (ids.includes(jobPopFor)) jobPopHide(jobPopFor);
    await refreshJobs();
    if (failed.length > 0) {
      const box = $('.fo-rail-queue-list');
      box.querySelector('.fo-job-dismiss-err')?.remove();
      const p = document.createElement('p');
      p.className = 'fo-hint fo-job-dismiss-err';
      p.textContent =
        failed.length === 1
          ? `could not remove it from the list: ${failed[0]}`
          : `could not remove ${failed.length} of ${ids.length} from the list: ${failed[0]}`;
      box.append(p);
    }
  }

  /**
   * The hover card: everything a merge row used to show in full before the
   * rail made it one line (2026-09-28) -- what it is doing, where to, why it
   * stopped, what happened to the live folder, what was left behind. One card
   * for the page, fixed beside the rail and outside it, so the rail's own
   * scroll cannot clip it.
   */
  function jobPopShow(row, j) {
    let pop = document.querySelector('.fo-job-pop');
    if (!pop) {
      pop = document.createElement('div');
      pop.className = 'fo-job-pop';
      pop.setAttribute('role', 'tooltip');
      // Inside the shell: its colour and type tokens are set on .fo-shell, not :root.
      (document.querySelector('.fo-shell') ?? document.body).append(pop);
    }
    jobPopFor = j.id;
    pop.replaceChildren();
    const add = (text, cls) => {
      const d = document.createElement('div');
      d.className = cls;
      d.textContent = text;
      pop.append(d);
    };
    add(j.title || j.branch, 'fo-job-pop-title');
    add(j.status, 'fo-job-pop-status');
    add(`${j.branch} → ${j.target}`, 'fo-job-pop-line');
    if (j.landedAs && j.landedAs !== j.branch) add(`landed as ${j.landedAs}`, 'fo-job-pop-line');
    if (j.reason) add(j.reason, 'fo-job-pop-reason');
    if (j.live) add(j.live, /NOT (moved|checked)/.test(j.live) ? 'fo-job-pop-reason' : 'fo-job-pop-line');
    if (j.leftover) add(`left behind: ${j.leftover}`, 'fo-job-pop-reason');
    if (Array.isArray(j.files) && j.files.length > 0) {
      const shown = j.files.slice(0, 6).join(', ');
      add(`${plural(j.files.length, 'file')}: ${shown}${j.files.length > 6 ? ', …' : ''}`, 'fo-job-pop-line');
    }
    const at = (iso) => {
      const d = new Date(iso);
      return Number.isFinite(d.getTime()) ? d.toLocaleString() : '';
    };
    const times = [j.at && `queued ${at(j.at)}`, j.updatedAt && j.updatedAt !== j.at && `last change ${at(j.updatedAt)}`].filter(Boolean);
    if (times.length > 0) add(times.join(' · '), 'fo-job-pop-when');

    pop.hidden = false;
    const r = row.getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const left = r.right + 8 + w <= window.innerWidth ? r.right + 8 : Math.max(8, r.left - 8 - w);
    const top = Math.min(Math.max(8, r.top), window.innerHeight - h - 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(Math.max(8, top))}px`;
  }

  function jobPopHide(id) {
    if (jobPopFor !== id) return;
    jobPopFor = null;
    const pop = document.querySelector('.fo-job-pop');
    if (pop) pop.hidden = true;
  }

  /** "now", "3 min", "2 h", "yesterday" -- short enough for a rail row. */
  function agoShort(iso) {
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return '';
    const m = Math.round(ms / 60000);
    if (m < 1) return 'now';
    if (m < 60) return `${m} min`;
    const h = Math.round(m / 60);
    return h < 24 ? `${h} h` : 'yesterday';
  }

  // ----------------------------------------------------------------- session

  /**
   * Switch the view to another session.
   *
   * Only the VIEW moves. Closing this client's event stream does not touch the
   * turn on the daemon, so a session left mid-work keeps working and its
   * transcript is complete when you come back -- that is what makes running
   * several at once worth anything.
   *
   * Every failure of an open lands HERE, whether the fetch failed or a record
   * broke the replay halfway: before this wrapper both went to the console as
   * an unhandled rejection from `void openSession(...)`, and the owner saw an
   * empty or half-drawn view with nothing saying why.
   */
  async function openSession(id, opts = {}) {
    const seq = ++openSeq;
    // A sticky mode (Split work, Chat) belongs to the session it was sent in.
    if ((multiNext === 'subtasks' || multiNext === 'chat') && multiFor !== null && id !== multiFor) setMultiNext(null);
    try {
      await showSession(id, seq, opts);
      return seq === openSeq;
    } catch (e) {
      replaying = false;
      if (seq !== openSeq) {
        // A newer click owns the view; this failure must not paint over it,
        // but it is still kept where a failing session can be diagnosed.
        console.warn('a superseded session open failed', id, e);
        return;
      }
      console.error('opening the session failed', id, e);
      failOpen(e);
      return false;
    }
  }

  /**
   * Leave a failed open in a state that tells the truth.
   *
   * The open had already cleared the log, closed the previous stream and
   * pointed `state.sessionId` at the session it could not load. Left like
   * that, the header, plan-mode button, desktop bar and folder picker went on
   * showing the PREVIOUS session, while the composer would send to one with
   * no event stream attached -- a reply that never appears. So the view goes
   * back to "no session", with the reason on screen and the row to click to
   * retry.
   */
  function failOpen(e) {
    viewDone = false;
    state.stream?.close?.();
    state.stream = null;
    state.sessionId = null;
    renderBrowserBtn();
    state.planOnly = false;
    renderPlanMode();
    state.autoCommit = true;
    state.autoMerge = true;
    state.loop = true;
    // A session switch ends any commit turn this view was drawing.
    systemTurn = null;
    renderCommitMode();
    state.desktop = true;
    renderDesktop();
    state.sessionTitle = null;
    state.branch = null;
    state.sessionCost = null;
    renderWhere();
    state.openRepo = null;
    renderRepoFace();
    renderRepoList();
    state.branchInfo = null;
    working(false);

    state.sessionTask = null;
    state.sessionTaskStored = null;
    renderContext();
    const said = e instanceof TypeError && /fetch|load failed|network/i.test(e.message)
      ? 'the daemon is not answering -- is it running?'
      // An Error with an empty message stringifies to a bare "Error" --
      // measured with a daemon answering {"error":""} -- which says nothing.
      : (e?.message || (e instanceof Error ? 'the daemon returned an error without a message' : String(e)) || 'unknown error');
    const line = document.createElement('div');
    line.className = 'fo-working fo-loading fo-err';
    line.setAttribute('role', 'alert');
    line.textContent = `Could not open this session: ${said}. Click it again to retry.`;
    log.replaceChildren(line);
    clearRouteStrip();
    clearCompass();
    // The previous session's plans and phase are not this view's any more.
    clearPlans();
    empty = null;
    renderSessions();
  }

  /** How long an open waits for its snapshot before saying so. */
  const OPEN_TIMEOUT_MS = 20_000;

  /**
   * How much of a transcript an open draws: at least this many records from
   * the end, widened back to the message that began them. Everything before
   * is one click away ("Show N earlier messages"). The reader opens a session
   * to see where it is, and drawing a thousand records to show the last
   * twenty was most of the cost of a click. Measured 2026-09-26.
   */
  const TAIL_RECORDS = 200;

  /** Whether this browser says when skipped content comes into view (Chromium 108+, Safari 18+). */
  const CV_EVENTS = 'oncontentvisibilityautostatechange' in HTMLElement.prototype;

  /**
   * Where an open starts drawing, and whether that is a message boundary.
   *
   * A user message is the clean cut: it resets every piece of replay state
   * (`run`, the plans, the done echo), so what is drawn from it is exactly
   * what a full replay draws. One is taken if it lies within a few tails of
   * the end. A single task can run to a thousand records, though -- measured
   * 2026-09-26, one message began 800 -- so failing that, the cut is at the
   * start of a prose answer that is not inside a multi-worker run (whose
   * lanes are opened by a record before it).
   */
  function tailStart(records) {
    const want = records.length - TAIL_RECORDS;
    if (want <= 0) return { start: 0, clean: true };
    for (let i = want; i > 0 && i >= want - 2 * TAIL_RECORDS; i--) {
      if (records[i]?.t === 'user') return { start: i, clean: true };
    }
    let inRun = false;
    const open = new Array(records.length);
    for (let i = 0; i < records.length; i++) {
      const t = records[i]?.t;
      if (t === 'user') inRun = false;
      open[i] = inRun;
      if (t === 'fanout') inRun = true;
      else if (t === 'outcome') inRun = false;
    }
    for (let i = want; i > 0; i--) {
      if (records[i]?.t === 'assistant' && !open[i]) return { start: i, clean: false };
    }
    for (let i = want; i > 0; i--) {
      if (records[i]?.t === 'user') return { start: i, clean: true };
    }
    return { start: 0, clean: true };
  }

  /**
   * The last few sessions' drawn views, kept whole when you leave them, so
   * going back is a DOM move rather than a replay. Checked on arrival against
   * the daemon's record count: a session that moved on while away is drawn
   * again from its log, never shown as it was.
   */
  const VIEW_CACHE_MAX = 8;
  const viewCache = new Map();
  /** Whether `log` holds a finished view of `state.sessionId`, what it was drawn from, and whether all of it. */
  let viewDone = false;
  let viewCount = 0;
  let viewAll = false;

  /**
   * Where the reader is, in pixels up from the end, as of their last scroll.
   *
   * Kept from the scroll event rather than measured when a session is left:
   * leaving comes right after a click that re-rendered the rail, and reading
   * a height then forced a layout of the whole view being thrown away --
   * measured 2026-09-26, 313 ms of a 410 ms open. At a scroll event the
   * layout is already current, so the read is free.
   */
  let readerFromBottom = 0;
  log.addEventListener('scroll', () => {
    readerFromBottom = Math.max(0, log.scrollHeight - log.scrollTop - log.clientHeight);
  }, { passive: true });

  /** Keep the view being left, if it is a finished one. */
  function stashView() {
    const prev = state.sessionId;
    if (!viewDone || prev === null) return;
    viewDone = false;
    const fromBottom = readerFromBottom;
    const nodes = document.createDocumentFragment();
    nodes.append(...log.childNodes);
    // Not everything a session draws is in the log: its plans are cards in
    // the side panel, and its routing facts sit behind the mark in the branch
    // bar. Kept with the log, or a view put back would come without its plan.
    const sideNodes = document.createDocumentFragment();
    sideNodes.append(...sideScroll.childNodes);
    const bar = root.querySelector('[data-branch]');
    const hold = root.querySelector('[data-route-hold]');
    const mark = root.querySelector('[data-act="route-info"]');
    const holdNodes = document.createDocumentFragment();
    if (hold !== null) holdNodes.append(...hold.childNodes);
    // The compass too: it lives behind its own mark in the branch bar now.
    const cHold = root.querySelector('[data-compass-hold]');
    const cMark = root.querySelector('[data-act="compass-info"]');
    const compassNodes = document.createDocumentFragment();
    if (cHold !== null) compassNodes.append(...cHold.childNodes);
    viewCache.delete(prev);
    viewCache.set(prev, {
      count: viewCount,
      all: viewAll,
      nodes,
      side: { nodes: sideNodes, slots: new Map(sideSlots), phase: { ...phase }, touched: phaseTouched },
      route: {
        nodes: holdNodes,
        state: bar?.dataset['route'],
        holdHidden: hold?.hidden ?? true,
        markHidden: mark?.hidden ?? true,
      },
      compass: {
        nodes: compassNodes,
        holdHidden: cHold?.hidden ?? true,
        markHidden: cMark?.hidden ?? true,
      },
      fromBottom,
      run,
      strip: currentStrip,
      planEls: new Map(planEls),
      planCalls: new Set(planCalls),
      doneCalls: new Set(doneCalls),
    });
    while (viewCache.size > VIEW_CACHE_MAX) viewCache.delete(viewCache.keys().next().value);
  }

  /**
   * Put the log where the live view would have been: the tail of every work
   * card and, `fromBottom` pixels up from the end, the log itself.
   *
   * Every height is READ before any scroll is WRITTEN: a write dirties layout,
   * so alternating the two costs a full layout per card -- measured
   * 2026-09-24, 6.3 s for one session. And the jump is instant: the log
   * scrolls smoothly for the reader, and a smooth scroll here animated
   * through the whole transcript on every open.
   */
  function catchUpScroll(fromBottom, anchor = null) {
    // Where the browser reports a card coming into view, that is where its
    // tail is restored (the listener on `log`), and the cards are left alone
    // here: reading a height inside content the browser is skipping forces
    // that content's layout. Measured 2026-09-26: 382 ms of a 456 ms return
    // to a session was this loop undoing `content-visibility`.
    // Not a card the reader scrolled up in (followByReader): that one stays.
    const bodies = CV_EVENTS ? [] : [...log.querySelectorAll('.fo-work-body, .fo-lane-body')].filter((b) => b.dataset['follow'] !== 'no');
    const heights = bodies.map((b) => b.scrollHeight);
    const logHeight = log.scrollHeight;
    log.style.scrollBehavior = 'auto';
    bodies.forEach((b, i) => { b.scrollTop = heights[i]; });
    log.scrollTop = logHeight - log.clientHeight - fromBottom;
    log.style.scrollBehavior = '';
    // Known without waiting for the scroll event, which comes a frame later:
    // a session left before it would otherwise be kept at the previous one's
    // position.
    readerFromBottom = fromBottom;
    // Turns off screen are laid out at an estimated height until they are
    // seen (`content-visibility`), so a place computed now moves as the turns
    // around it render at their real size -- measured 2026-09-26: 400-5000 px
    // short of the end, and an anchor 1019 px off. The reader is held at the
    // end, or with `anchor` at that element, until it stops moving: two quiet
    // frames, at most 30, and never against a reader who has scrolled since.
    const target = anchor !== null
      ? () => log.scrollTop + anchor.el.getBoundingClientRect().top - log.getBoundingClientRect().top - anchor.offset
      : fromBottom === 0 ? () => log.scrollHeight : null;
    if (target === null) return;
    const id = state.sessionId;
    const since = readerActedAt;
    let quiet = 0;
    let frames = 0;
    const hold = () => {
      if (state.sessionId !== id || frames++ > 30) return;
      // The reader's own wheel, touch, key or click ends the hold. A change
      // in scrollTop does not: the browser moves it too (scroll anchoring) as
      // turns above render, and reading that as the reader stopped the hold
      // early -- measured 2026-09-26, 1000-2300 px off.
      if (readerActedAt !== since) return;
      const want = target();
      quiet = Math.abs(want - log.scrollTop) < 1 ? quiet + 1 : 0;
      log.style.scrollBehavior = 'auto';
      log.scrollTop = want;
      log.style.scrollBehavior = '';
      if (quiet < 2) requestAnimationFrame(hold);
    };
    hold();
  }

  /** When the reader last did something that scrolls the log themselves. */
  let readerActedAt = 0;
  for (const kind of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
    log.addEventListener(kind, () => { readerActedAt = performance.now(); }, { passive: true, capture: true });
  }

  async function showSession(id, seq, opts = {}) {
    replaying = false;
    // A replay that threw between setting this and drawing its line must not
    // hand one session's "show all" to another's first trace.
    nextTraceMore = null;
    state.stream?.close?.();
    /**
     * This session as it was last drawn, if kept -- taken out BEFORE the view
     * being left is put in. The other order let that put push the oldest view
     * out of the cache, and walking down the list the oldest is exactly the
     * one being opened: measured 2026-09-26, every return missed.
     */
    const kept = opts.all === true || opts.fromMainSenka === true ? undefined : viewCache.get(id);
    if (kept !== undefined) viewCache.delete(id);
    // The view being left is kept whole, for a quick way back.
    stashView();
    state.sessionId = id;
    state.mediaKey = null; // the new session's own key comes with its snapshot
    renderBrowserBtn();
    // The previous session's branch facts must not be drawn under this one's
    // name while its own are fetched. working(false) below schedules that
    // fetch; the preview dot is re-asked here, on load, and not on the tick.
    state.branchInfo = null;
    void refreshPreviewDot();
    log.replaceChildren();
    clearRouteStrip();
    clearCompass();
    empty = null;
    working(false);
    // The session on screen changed: whatever the previous one's resume
    // button said is about a different session now.
    updateResume();

    // Any run left open by the previous session must not capture this one's
    // output: `run` outlives replaceChildren(), which only clears the DOM.
    // The same is true of the plan elements, which would otherwise be updated
    // in place after being detached -- the list would simply stop appearing.
    run = null;
    // The plans live in the side panel now, not in the log, so clearing the
    // log does not take them; clearPlans empties the panel as well. The route
    // strip went with clearRouteStrip above.
    clearPlans();
    // The call ids go with them. They are per session, and carrying a previous
    // session's ids over would suppress a result here on a coincidence.
    planCalls.clear();
    doneCalls.clear();
    pageCalls.clear();

    /**
     * The kept view, put back at once -- before the daemon is even asked --
     * so a click back reads as instant. It counts as a finished view straight
     * away: left again before the check below returns, it is kept again
     * rather than lost.
     */
    if (kept !== undefined) {
      log.replaceChildren(kept.nodes);
      // A view kept while its "Show earlier" was loading comes back with the
      // button disabled on "Loading…" and nothing loading: that load belonged
      // to an open that has since been left, failed or been superseded.
      for (const b of log.querySelectorAll('[data-earlier]')) {
        b.disabled = false;
        if (b.dataset['label']) b.textContent = b.dataset['label'];
      }
      // The side panel and the route mark, as they were: see stashView.
      sideScroll.replaceChildren(kept.side.nodes);
      for (const [k, v] of kept.side.slots) sideSlots.set(k, v);
      // The phase as it was, and when it was last heard from -- so a phase
      // that went quiet while the view was away is not taken for a fresh one.
      setPhase(kept.side.phase);
      phaseTouched = kept.side.touched;
      const bar = root.querySelector('[data-branch]');
      const hold = root.querySelector('[data-route-hold]');
      const mark = root.querySelector('[data-act="route-info"]');
      if (bar !== null && kept.route.state !== undefined) bar.dataset['route'] = kept.route.state;
      if (hold !== null) {
        hold.replaceChildren(kept.route.nodes);
        hold.hidden = kept.route.holdHidden;
      }
      if (mark !== null) mark.hidden = kept.route.markHidden;
      const cHold = root.querySelector('[data-compass-hold]');
      const cMark = root.querySelector('[data-act="compass-info"]');
      if (cHold !== null) {
        cHold.replaceChildren(kept.compass.nodes);
        cHold.hidden = kept.compass.holdHidden;
      }
      if (cMark !== null) cMark.hidden = kept.compass.markHidden;
      run = kept.run;
      currentStrip = kept.strip;
      for (const [k, v] of kept.planEls) planEls.set(k, v);
      for (const c of kept.planCalls) planCalls.add(c);
      for (const c of kept.doneCalls) doneCalls.add(c);
      viewCount = kept.count;
      viewAll = kept.all;
      viewDone = true;
      catchUpScroll(kept.fromBottom);
    }

    /**
     * Worker records seen since the current run began, in the shape the
     * compass reads.
     *
     * Rebuilt from the log rather than carried over from the live view,
     * because a reopened session never saw the live view -- and that is the
     * moment the compass is most needed.
     */
    let settled = [];

    /**
     * Something on screen from the click onward, so a session that takes a
     * moment reads as loading rather than as a click that did nothing -- the
     * owner's words for the freeze fixed 2026-09-24 were "kao da blokira
     * sistem ceo". Drawn before the fetch; the replay's first append replaces
     * nothing, so it is removed explicitly once the snapshot is in.
     */
    // Centred in the conversation, with the same mark as an empty one, so it
    // reads as the screen's state rather than as a stray line in a corner --
    // the owner's call, 2026-09-24.
    const loading = document.createElement('div');
    loading.className = 'fo-working fo-loading';
    loading.setAttribute('role', 'status');
    loading.innerHTML = '<div class="fo-empty-mark"></div><div class="fo-loading-dots"><i></i><i></i><i></i></div>';
    const loadingText = document.createElement('span');
    loadingText.textContent = 'Loading session…';
    loading.append(loadingText);
    if (kept === undefined) log.append(loading);
    // The head says the same, rather than "nothing is running" about a
    // session that may well be running. The replay below sets the real phase.
    if (kept === undefined) setPhase({ kind: 'loading' });

    // Bounded: fetch has no timeout of its own, and a daemon that accepts the
    // connection but never answers would leave "Loading session…" up forever.
    // A failure is thrown to `openSession`, which puts it on screen.
    let timer;
    const snap = await Promise.race([
      // Slim: tool results trimmed to what a trace line draws first, tool
      // inputs dropped -- about 70% of a long session's bytes. The rest is
      // fetched per result on "show all"; see src/session-slim.ts.
      // Also given up for real at boundHost's read limit: a timed-out open
      // hands its connection back instead of keeping it for good.
      opts.fromMainSenka === true
        ? host.api(`/api/session/${id}?slim=1&from=main-senka`)
        : host.api(`/api/session/${id}?slim=1`),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the daemon did not answer in ${OPEN_TIMEOUT_MS / 1000} s`)),
          OPEN_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));

    // Another row was clicked while this one loaded. Its open already cleared
    // the log; drawing this one now would pour a second transcript into it.
    if (seq !== openSeq) return;
    if (snap === null || typeof snap !== 'object') throw new Error('the daemon sent an empty session');
    loading.remove();
    state.mediaKey = typeof snap.mediaKey === 'string' ? snap.mediaKey : null;

    // Page links are a convenience, not part of opening the conversation.
    // Look them up immediately but independently: listing published pages can
    // touch many files, and a slow disk must never keep the session snapshot
    // behind the 20-second open bound.
    void loadPlanDoc();

    // The mode belongs to the session, so it is read from the session rather
    // than carried over. Reopening a session left in plan mode must show the
    // guard as on -- otherwise the button says the worker may write while the
    // daemon refuses every attempt, and the refusals look like a bug.
    setConversation(snap.chatSession === true);
    chooseCategory(state.chatSession);
    state.planOnly = snap.planOnly === true;
    renderPlanMode();
    paintPlanActions();
    // The daemon's value; absent (an older daemon) reads as its default, on.
    state.autoCommit = snap.autoCommit !== false;
    state.autoMerge = snap.autoMerge === true;
    state.loop = snap.loop !== false;
    void applyPick(snap.pinned ?? null);
    systemTurn = null;
    renderCommitMode();
    // Same for the desktop switch: on unless the owner turned it off here.
    state.desktop = snap.desktopOn !== false;
    renderDesktop();

    // Where this session is, read from the daemon rather than assembled here.
    state.sessionTitle = snap.title ?? null;
    state.branch = snap.branch ?? null;
    state.sessionCost = snap.cost ?? null;
    renderWhere();

    // And which folder it belongs to. Read from the SNAPSHOT, not looked up in
    // the rail: the rail is a poll behind, and the picker claiming the wrong
    // folder for a live conversation is the one thing it must never do.
    state.openRepo = sessionRepo(snap);
    renderRepoFace();
    renderRepoList();

    const records = snap.records ?? [];

    // What is currently being asked, for the header's centre. Computed here,
    // before the branch below can return early on a kept view: that view
    // skips the replay loop entirely, and this must still be up to date.
    {
      let lastUserText;
      for (const r of records) if (r.t === 'user') lastUserText = r.text;
      state.sessionTask = lastUserText !== undefined ? shortTask(lastUserText) : null;
    }
    // A task line the worker stored through rename_session arrives with the
    // snapshot and wins over the mechanical cut above: it was written by a
    // reader that understood the request.
    state.sessionTaskStored = typeof snap.task === 'string' && snap.task.trim() !== '' ? snap.task : null;
    renderContext();

    // The kept view is the truth only if nothing was written since it was
    // drawn. The log is append-only, so the count says so.
    if (kept !== undefined && viewDone && viewCount === records.length) {
      finishOpen(id);
      return;
    }
    // Stale, or not kept: drawn from the log below. The kept view's plans and
    // route strip and compass were put back outside the log too, so they go
    // the same way.
    viewDone = false;
    log.replaceChildren();
    run = null;
    clearRouteStrip();
    clearCompass();
    clearPlans();
    planCalls.clear();
    doneCalls.clear();
    pageCalls.clear();

    // Which call ids belong to `plan`, gathered BEFORE the replay: a result
    // record comes after its call, but this loop has no `tool` branch to have
    // learned it from, and matching the answer on its prose instead would
    // swallow any real tool output that begins the same way.
    // Which outcome is still waiting for approval, gathered BEFORE the replay
    // for the same reason: the daemon writes the `approval` record AFTER the
    // blocked outcome, so the box is already drawn when the loop reaches it.
    // An approval later granted is no longer waiting, and gets no button.
    const pendingOf = new Map();
    const granted = new Set();
    let lastOutcome = null;
    // How the last turn ended, for "Popravi ga": a housekeeping row written
    // after it (auto-commit-skipped) is not its ending, and a message sent
    // after it means the owner has already moved on (src/fix-it.ts, same rule).
    let lastTurnEnd = null;
    // The answer whose code check is still running (state.ts answerBeingProven, same rule).
    let beingProven = null;
    early = null;
    for (const r of snap.records ?? []) {
      if (r.t === 'answer') beingProven = r;
      else if (['tool', 'result', 'assistant', 'outcome', 'flush'].includes(r.t) || (r.t === 'user' && r.midTurn !== true)) beingProven = null;
      if (r.t === 'tool' && r.name === 'plan' && r.callId) planCalls.add(r.callId);
      if (r.t === 'user' || r.t === 'flush') lastTurnEnd = null;
      if (r.t === 'outcome' && !String(r.status).endsWith('-skipped')) lastTurnEnd = r;
      if (r.t === 'outcome') lastOutcome = r;
      else if (r.t === 'approval' && r.granted === true) granted.add(r.fingerprint);
      else if (r.t === 'approval' && lastOutcome?.status === 'blocked') {
        pendingOf.set(lastOutcome, { fingerprint: r.fingerprint, reason: r.reason });
      }
    }

    /**
     * The report of the last `done` call, until its echo has been passed over.
     *
     * The daemon files a `done` call's report as an `assistant` record so the
     * model gets its answer back in history -- and the outcome after it carries
     * the same words. Live, the panel draws only the outcome box; replayed, it
     * drew both. Measured 2026-09-24 on a GPT answer that went straight to
     * `done`: two identical blocks, "GPT" and "GPT · DONE", on every reopen.
     *
     * Matched on the record AFTER the call, never before it: a model that spoke
     * the same words as prose first said them out loud, and that copy is the
     * one the live panel showed.
     */
    let doneEcho = null;
    // The last prose turn drawn in this replay; see the `outcome` branch.
    let replayProse = null;

    // Where drawing starts: about TAIL_RECORDS from the end; see tailStart.
    const { start, clean } = opts.all === true ? { start: 0, clean: true } : tailStart(records);
    viewAll = start === 0;
    if (start > 0) {
      const hidden = records.slice(0, start).filter((r) => r.t === 'user').length;
      const earlier = document.createElement('button');
      earlier.type = 'button';
      earlier.className = 'fo-earlier';
      earlier.dataset['earlier'] = '';
      const msgs = `${hidden} earlier message${hidden === 1 ? '' : 's'}`;
      earlier.textContent = clean ? `Show ${msgs}` : `Show the start of this task and ${msgs}`;
      earlier.dataset['label'] = earlier.textContent;
      earlier.onclick = () => {
        earlier.disabled = true;
        earlier.textContent = 'Loading earlier messages…';
        // Where the reader is: the first element on screen, counted from the
        // END -- the end is what both drawings share -- and how far below the
        // top of the log it sits. A pixel distance from the end is not enough:
        // turns not yet seen have estimated heights (`content-visibility`),
        // so the same distance lands somewhere else -- measured 2026-09-26,
        // 5400 px off. Read here, on a click, where layout is current.
        const fromBottom = Math.max(0, log.scrollHeight - log.scrollTop - log.clientHeight);
        const top = log.getBoundingClientRect().top;
        const seen = [...log.querySelectorAll(':scope > [data-rec]')].find((k) => k.getBoundingClientRect().bottom > top);
        const anchor = fromBottom === 0 || seen === undefined
          ? null
          : { rec: seen.dataset['rec'], offset: seen.getBoundingClientRect().top - top };
        void openSession(id, { all: true, fromBottom, anchor });
      };
      log.append(earlier);
    }
    const drawn = start === 0 ? records : records.slice(start);

    /**
     * Which record drew each element of the log, as `data-rec`: its index in
     * the whole log, the same in a tail drawing and a full one. "Show earlier"
     * finds the reader's place again by it -- counting elements from the end
     * does not hold, because a full drawing can add one after the reader's
     * place (a compass over workers from before the cut).
     */
    let stampRec = -1;
    const stamp = () => {
      const last = log.lastElementChild;
      if (stampRec >= 0 && last !== null && last.dataset['rec'] === undefined) last.dataset['rec'] = String(stampRec);
    };

    // See `replaying`. Cleared right after the loop; a record that throws
    // leaves it set only until the next open, which clears it at the top.
    replaying = true;
    let replayQuestion = '';
    for (const [j, r] of drawn.entries()) {
      stamp();
      stampRec = start + j;
      replayAt = typeof r.at === 'string' ? r.at : null;
      if (r.t === 'user') {
        replayQuestion = r.text;
        doneEcho = null;
        replayProse = null;
      }
      // A new turn's start (not a fix round's, not a message taken in mid-turn):
      // the previous turn's review, if it never came, will not come now.
      if ((r.t === 'user' && !SYSTEM_BY.has(r.by) && r.midTurn !== true) || r.t === 'flush') abandonReview();
      if (r.t === 'tool' && r.callId && r.name !== 'plan' && r.name !== 'done') {
        openCall = { session: id, name: r.name, since: Date.parse(r.at), callId: r.callId };
      }
      if (r.t === 'outcome' || r.t === 'flush') openCall = null;
      if (r.t === 'tool' && r.name === 'done') {
        doneEcho = typeof r.input?.report === 'string' ? r.input.report.trim() : null;
        if (r.callId) doneCalls.add(r.callId);
      }
      if (r.t === 'assistant' && doneEcho !== null && typeof r.text === 'string' && r.text.trim() === doneEcho) {
        doneEcho = null;
        continue;
      }

      if (r.t === 'user') dropPicks();
      if (r.t === 'user' && SYSTEM_BY.has(r.by)) {
        // Same as live: part of the task above, a line in its card.
        systemTurn = r.by;
        phaseSystem(r.by);
        turn('trace', '', systemLine(r.by, r.text), '', null, null, 'join');
      } else if (r.t === 'user') {
        systemTurn = null;
        // A user turn ends the previous run: a run always begins with one.
        run = null;
        // And it ends the previous plans. Without this the next task's first
        // update would overwrite the last task's list, so the finished work
        // would appear to un-finish itself.
        clearPlans();
        // Named when it was someone else, so a shared transcript reads as a
        // conversation rather than as one person talking to themselves.
        const mine = r.by === undefined || r.by === state.me;
        // A Copilot turn's `shown` is what the person typed; `text` is the worker's whole brief.
        const uel = turn('user', mine ? 'you' : r.by, shownText(r), '', null, r.images ?? null);
        // Where a conversation-search hit lands (jumpToAt).
        if (uel) uel.dataset.at = r.at;
      } else if (r.t === 'dropped' && Array.isArray(r.ats) && r.ats.length > 0) {
        // Same words as live (daemon.ts stop): the message above stays drawn,
        // and this says the worker never got it.
        const n = r.ats.length;
        turn('trace', '', `stopped: ${n} message${n === 1 ? '' : 's'} sent while the worker ran ${n === 1 ? 'was' : 'were'} not handed to it -- send again to run ${n === 1 ? 'it' : 'them'}`, 'fo-err');
      } else if (r.t === 'pick' || (r.t === 'moved' && r.choice)) {
        const choice = r.choice ?? r;
        markPick(choice.fanoutAt, choice.provider);
        notePickFiles(choice);
      } else if (r.t === 'branch-state') {
        drawBranchState(r);
      } else if (r.t === 'fanout') {
        // A carried-on consensus run (its questions answered, or a later round) belongs to the run it continues.
        openRun(r.mode, r.providers, r.tasks, r.continues ?? r.at, r.round);
        phaseMany(r.providers);
      } else if (r.t === 'worker') {
        // Kept for the compass below, in the shape it reads: `work` is nested
        // in the live event and flat in the record, and translating once here
        // is better than teaching the compass two shapes.
        settled.push({
          provider: r.provider,
          branch: r.branch,
          // `fileCount` rather than a `files` array: the record stores a
          // number, and faking an array of that length to satisfy a `.length`
          // would be a lie the next reader has to unpick.
          fileCount: r.files,
          added: r.added,
          committed: r.committed,
          uncommitted: r.uncommitted,
        });

        // The measurement rides on the record, so a reopened session shows the
        // same line as the live one. Recomputing it here would need the
        // worktree, which may be gone.
        settleLane({
          worker: r.provider,
          ok: r.ok,
          status: r.status,
          why: r.why,
          branch: r.branch,
          files: r.files,
          added: r.added,
          committed: r.committed,
          uncommitted: r.uncommitted,
        });
      } else if (r.t === 'assistant' && r.text && systemTurn === 'auto-commit' && laneFor(r.provider) === null) {
        // Same as live: the commit turn's words are work, not a second answer.
        turn('trace', '', r.text, '', null, null, 'join');
      } else if (r.t === 'assistant' && r.text) {
        const into = laneFor(r.provider);
        const el = turn('assistant', into === null ? r.provider : '', r.text, '', into);
        proseText.set(el, r.text);
        if (el) el.dataset.at = r.at;
        if (into === null) replayProse = el;
      } else if (r.t === 'answer') {
        if (r === beingProven) {
          showEarly(r, replayProse);
          replayProse = null;
        }
      } else if (r.t === 'outcome') {
        // The outcome closes the run and sits under it, as the summary of the
        // whole thing rather than as one more worker's output.
        //
        // The compass is drawn HERE as well as live, from the worker records
        // rather than from the finished run: measured 2026-09-20, it was only
        // ever drawn on `fanout-done`, so reopening a session the next day --
        // exactly when the question "what did these five do" gets asked --
        // showed lanes and no verdict at all.
        if (run !== null && settled.length > 0) {
          log.append(compass({ mode: 'fanout', results: settled }));
        }
        noteOutcomeOnCard(r);
        phaseEnd(r);
        settled = [];
        offerPick(run);
        run = null;
        const waitingEarly = pendingOf.get(r);
        // Same rules as `renderOutcome`: a commit is a line in the task's
        // card (and a skipped auto-commit note is one too), not a new answer.
        if ((systemTurn === 'auto-commit' || r.provider === 'auto-commit') && waitingEarly === undefined) {
          replayProse?.remove();
          replayProse = null;
          if (commitOutcome(r)) continue;
        }
        const proven = r.proof === 'pass' ? ' · proven' : r.proof === 'unavailable' ? ' · NOT verified' : r.proof === 'unverified' ? ' · not confirmed' : '';
        // Same as live (renderOutcome): a plan answer never takes in the
        // work's narration.
        if (typeof r.plan === 'string' && r.plan.trim() !== '' && replayProse) {
          if (r.reportWasStreamed === true) replayProse.remove();
          replayProse = null;
        }
        const fv = failureView(`${r.provider} · ${r.status}${proven}${openStepsLabel(r.openSteps)}`, withPlan(r.report, r.plan), r.status, r.brief);
        const box = drawAnswer(fv.label, fv.report, r.status, replayProse, r.reportWasStreamed, r);
        replayProse = null;
        if (box?.dataset) box.dataset.at = r.at;
        appendFailureDetail(box, fv.detail);
        appendOpenSteps(box, r.openSteps);
        appendApps(box, r.apps);
        appendMedia(box, r.media);
        appendSessionPages(box, r);
        if (r.chat && !r.plan && replayQuestion) chatActions(box, replayQuestion);
        if (r.status === 'done') drawCheck(box, r);
        if (r.reviewDue === true) holdForReview(box);
        const waiting = pendingOf.get(r);
        const pending = waiting !== undefined && !granted.has(waiting.fingerprint) ? waiting : null;
        if (pending !== null) box.append(approvalActions(pending));
        paintChip(box, pending === null ? r : { ...r, pending });
        // Only while it is still the last word: once the owner accepted or
        // sent something after it, the choice has been made.
        if (r.status === 'rejected') closeSentBack();
        if (r.status === 'rejected' && r === lastOutcome && !rejectionGoesOn()) box.append(rejectedActions(r.report));
        if (FIXABLE.has(r.status) && r === lastTurnEnd) box.append(fixActions());
        // The compass, from what was measured when the turn ended. A record
        // older than the field has none, and gets none: absent is not zero.
        // Since 2026-10-01 the compass belongs to the STOP, not to the fields
        // a record happens to carry: every outcome gets one, and what the
        // record does not hold is said as "not recorded" (turnCompass).
        // Either way this answer is now the present, so an older answer's live
        // NEXT row goes -- turnCompass does that too, but is not always called.
        for (const old of log.querySelectorAll('[data-compass-next]')) old.remove();
        answerCompass(box, pending === null ? r : { ...r, pending });
      } else if (r.t === 'plan') {
        // Every stored update is replayed through the same in-place renderer,
        // so a reopened session shows the FINAL list rather than every version
        // of it -- and a step left pending when the turn ended is still
        // visibly pending, which is the thing worth finding afterwards.
        // Replayed into the same card the live event uses, so a reopened
        // session shows the plan where it was being watched rather than
        // somewhere up the log. Each record redraws the card, so what remains
        // at the end of the replay is the newest plan -- which is the one the
        // panel exists to answer for.
        // Named only in a fan-out, same as live (where the key is the lane's
        // worker). Keyed by `r.provider` alone, a single worker's plan was
        // labelled with whoever WROTE it -- "CLAUDE · 0 of 4" over a task that
        // Gemini was running when it stalled (2026-10-01).
        const planKey = laneFor(r.provider) !== null ? r.provider : undefined;
        phasePlan();
        renderPlan(r.steps, planHost(planKey));
        schedulePlanDoc();
      } else if (r.t === 'result' && r.detail) {
        if (openCall !== null && openCall.callId === r.callId) openCall = null;
        // Same suppression as the live path: the plan's answer is drawn as the
        // list, and repeating it as a trace line would double every update on
        // reopen -- where the transcript is already long.
        if (r.ok !== false && r.callId && planCalls.has(r.callId)) continue;
        if (typeof r.detailLength === 'number' && Number.isInteger(r.n)) {
          const n = r.n;
          nextTraceMore = { total: r.detailLength, load: () => host.api(`/api/session/${id}/detail?n=${n}`) };
        }
        turn('trace', '', r.detail, r.ok === false ? 'fo-err' : '', null, null, r.callId && doneCalls.has(r.callId) ? 'join' : true);
        nextTraceMore = null;
      } else if (r.t === 'notice' && (r.source === 'interruption' || r.source === 'subtask-held')) {
        onEvent({ type: 'interruption', detail: r.detail });
      } else if (r.t === 'bg') {
        onEvent({ type: 'bg', event: r.event, detail: r.detail });
      } else if (r.t === 'supervisor') {
        // Same line as live, from the stored record: after a reload "nobody
        // reviewed this" must still read differently from "passed".
        onEvent({ type: 'supervisor', ...r });
      } else if (r.t === 'aside') {
        onEvent({ type: 'aside', ...r });
      } else if (r.t === 'rewind' && (r.mode === 'files' || r.mode === 'conversation')) {
        // Files only keeps the messages above it: the line says the disk no longer holds what they wrote.
        turn('trace', '', r.mode === 'files'
          ? tr(`files rewound to before ${String(r.toAt).replace('T', ' ').slice(0, 16)}: ${[...(r.restored ?? []), ...(r.removed ?? [])].join(', ') || 'none'} (conversation kept)`, `fajlovi vraćeni na stanje pre ${String(r.toAt).replace('T', ' ').slice(0, 16)}: ${[...(r.restored ?? []), ...(r.removed ?? [])].join(', ') || 'nijedan'} (razgovor ostaje)`)
          : tr('conversation rewound here; files on disk were kept', 'razgovor vraćen ovde; fajlovi na disku su zadržani'));
      } else if (r.t === 'copied') {
        // Where a conversation copy came from and the code it starts from, said before its first message.
        const left = r.uncommittedLeft === null
          ? tr('Not measured whether the original had unsaved changes.', 'Nije izmereno da li original ima nesačuvane izmene.')
          : r.uncommittedLeft > 0
            ? tr(`Unsaved (uncommitted) changes of the original were not carried over: ${r.uncommittedLeft} file(s).`, `Nesačuvane (nekomitovane) izmene originala nisu prenete u kopiju: ${r.uncommittedLeft} fajlova.`)
            : '';
        turn('trace', '', `${tr('Copy of', 'Kopija od')}: ${String(r.fromSession).slice(0, 8)} · ${tr('message of', 'poruka od')} ${String(r.fromAt).replace('T', ' ').slice(0, 16)}. ${tr('Code starts from', 'Kod kreće od')}: ${r.startSha || r.startRef || '—'} (${r.startWhy}).${left ? `\n${left}` : ''}`, left ? 'fo-copied fo-err' : 'fo-copied');
      } else if (r.t === 'route') {
        // The strip, from the stored record: after a reload who classified the
        // task, and what Laya said, must still be there.
        onEvent({ type: 'route', ...r });
      } else if (r.t === 'provider' && r.event === 'handoff' && typeof r.next === 'string') {
        // A failover, from the record written when it happened: the same line
        // and the same chain as live. Before 2026-10-01 it was broadcast only,
        // so a reload lost who had worked before the provider that answered.
        onEvent({ type: 'provider-failed', failed: r.id, next: r.next, failedLabel: r.label ?? null, nextLabel: r.nextLabel ?? null, reason: r.reason ?? null });
      } else if (r.t === 'provider' && r.event === 'switch' && typeof r.next === 'string') {
        onEvent({ type: 'model-switched', from: r.id, to: r.next, fromLabel: r.label ?? null, toLabel: r.nextLabel ?? null, fromModel: r.model ?? null, toModel: r.nextModel ?? null });
      } else if (r.t === 'outcome' && typeof r.model === 'string' && r.model !== '') {
        // The model that actually ran the turn, from its stored outcome, so a
        // REOPENED session still running names its worker instead of falling
        // back to plain "working".
        noteWorker({ id: r.provider, model: r.model });
      }
    }
    // A reopened session that is not running has no task in progress: its last
    // strip is settled too. One that IS running keeps "asking…" -- it may be.
    stamp();
    if (!(state.sessionId !== null && state.running?.has?.(state.sessionId))) settleStrip();
    replaying = false;
    replayAt = null;
    // A question still unanswered when the session is reopened (a reload, a
    // restart) opens its window again: the work is waiting on it.
    reopenUnansweredAsk();

    // The one scroll the replay skipped, to where the live view would have
    // followed; see catchUpScroll. After "Show earlier", back to the element
    // the reader was looking at instead (see the button's handler).
    const anchorEl = opts.anchor ? log.querySelector(`:scope > [data-rec="${opts.anchor.rec}"]`) : null;
    catchUpScroll(
      typeof opts.fromBottom === 'number' ? opts.fromBottom : 0,
      anchorEl !== null ? { el: anchorEl, offset: opts.anchor.offset } : null,
    );
    viewCount = records.length;
    viewDone = true;

    finishOpen(id);
  }

  /** What every open ends with, drawn from the log or put back from the cache. */
  function finishOpen(id) {
    state.stream = host.listen(id, onEvent);
    // The session page (report, proposal or plan) is looked up on EVERY open,
    // and only here, after the replay: a lookup scheduled before the replay
    // was cancelled by the replay's own clearPlans() at each user record, so
    // a session whose last turn reported with no plan after it never showed
    // its link (measured 2026-10-12 on "Senka Copilot izveštaj": page
    // "Report — ..." existed, link stayed hidden). The kept-view path skips
    // the replay entirely and lands here too.
    schedulePlanDoc();
    // Reopening a session that is still working must show it as working, or the
    // composer looks idle while the daemon is mid-turn.
    if (state.running.has(id)) working(true);
    // The head, for a running session whose drawn part never said what it is
    // doing -- a view cut in the middle of a long task.
    if (state.running.has(id) && phase.kind === 'idle') setPhase({ kind: 'work', who: whoWorks() });
    // And for one the replay left live while the last poll -- up to fifteen
    // seconds old -- did not list it as running: asked again, not guessed.
    else if (phaseLive() && !state.running.has(id)) void refreshStatus();
    renderSessions();
    closeRailIfOverlay();
  }

  /**
   * One session, however many callers ask at once.
   *
   * Pasting four images calls this four times in the same instant, and each
   * call used to see "no session yet" and create its own -- measured
   * 2026-09-25: five sessions within a minute, three of them 3 ms apart, each
   * image uploaded into a different one, and the message sent on only one.
   * The creation in flight is shared, so every caller gets the same id.
   */
  let sessionInFlight = null;
  async function ensureSession() {
    if (state.sessionId) return state.sessionId;
    if (sessionInFlight !== null) return sessionInFlight;
    const mineInFlight = createSession();
    sessionInFlight = mineInFlight;
    try {
      return await mineInFlight;
    } finally {
      // Only its own: New session may already have started another.
      if (sessionInFlight === mineInFlight) sessionInFlight = null;
    }
  }

  async function createSession() {
    /**
     * The folder is refused HERE or nowhere.
     *
     * There is one check on a path and it runs inside `POST /api/session`, so a
     * folder that does not exist arrives as a 400 carrying the daemon's own
     * sentence -- which names the path and what was wrong with it.
     *
     * Caught in this one place rather than at each of the three call sites:
     * only here is it known that the failure is about a FOLDER, and a message
     * that says "could not start a session" while the real answer is "there is
     * no folder at C:\typo" is the failure this whole picker exists to remove.
     * The error is still rethrown, so every caller behaves exactly as before.
     */
    /**
     * The picker wins where the owner has used it, the embedder supplies the
     * default, and the daemon's own folder is the last resort.
     *
     * That order matters in both directions. In the editor `host.workDir` is
     * the open workspace and is right until the owner says otherwise -- so it
     * is the default, not an override. In a browser tab there is no
     * `host.workDir` at all (measured), which is why every session there used
     * to land in the daemon's folder with nothing saying so.
     *
     * The daemon's folder is NOT a safe last resort: the scheduled task starts
     * it in C:\Windows\System32 (measured 2026-10-01), so a browser tab with
     * nothing picked opened sessions there. A folder the owner added comes
     * first; `.` only when the list is empty. One function, so the face and
     * the request cannot disagree.
     */
    const wanted = nextRepo();
    const folder = state.filterExclude ? null : state.selectedFolder;
    // Which view asked. If the owner pressed New session or opened another
    // one while this was in flight, the answer must not take that view over.
    const askedIn = openSeq;
    let created;
    try {
      created = await startSession(wanted);
    } catch (e) {
      const said = String(e?.message ?? e);
      // The daemon's refusals about a path all name it. Anything else is a
      // different failure and is left to read as itself.
      if (said.includes(wanted) || /folder/i.test(said)) {
        turn('trace', '', said, 'fo-err');
        // Back to changeable, with the panel open on the field that was wrong:
        // a refusal the owner cannot act on is worse than no message.
        repoMenu().open = true;
        repoNew().hidden = false;
        const err = repoErr();
        err.textContent = said;
        err.hidden = false;
        // So send() does not print the same refusal a second time.
        if (e !== null && typeof e === 'object') e.shown = true;
      }
      throw e;
    }

    const id = created.id;
    if (openSeq !== askedIn) {
      throw new Error(`the view changed while session ${id} was being created -- it is in the list; nothing was attached or sent to it`);
    }
    state.sessionId = id;
    if (folder) void saveFolder({ action: 'move', session: id, folder });
    renderBrowserBtn();
    // The other path that creates a session. A session is born with no `mode`
    // record, so the daemon holds plan mode off; the button must say the same
    // thing the daemon does, or it claims a guard nobody has.
    state.planOnly = false;
    renderPlanMode();
    // ...and with auto-commit on, the daemon's default for a fresh log.
    state.autoCommit = true;
    state.autoMerge = true;
    state.loop = true;
    // A session switch ends any commit turn this view was drawing.
    systemTurn = null;
    renderCommitMode();
    // A new session is born with the desktop switch on.
    state.desktop = true;
    renderDesktop();
    // The session now HAS a folder, and it is the one just sent. The picker
    // locks onto it: from here the choice is a fact about a live conversation,
    // not a draft, and offering to change it would offer something the daemon
    // will not do.
    state.openRepo = wanted;
    renderRepoFace();
    renderRepoList();
    state.stream = host.listen(id, onEvent);
    void refreshStatus();
    // A brand-new session now has a folder and a branch to report, and a
    // repository the preview either belongs to or does not.
    state.branchInfo = null;
    void refreshBranch();
    void refreshPreviewDot();
    return id;
  }

  /** The request itself, kept apart so the folder failure above reads clearly. */
  async function startSession(workDir) {
    const seedMessage = input?.value ?? '';
    return await host.api('/api/session', {
      method: 'POST',
      body: JSON.stringify({
        // Always the default, so the daemon derives the name from the first
        // message (resolveTitleFrom) and the worker may still rename it. Never
        // host.sessionTitle: every rename of the OPEN session writes it, so a
        // new session inherited the previous one's name -- measured 2026-10-02,
        // "Profil na tabove" named a storyboard fix opened after it -- and the
        // editor host seeds it with the workspace name, which blocked
        // derivation for every session opened there. A name that is not a
        // default counts as chosen.
        title: 'session',
        chatSession: state.chatSession === true,
        // A pasted first image creates its session before it uploads. Do not
        // pretend an empty composer is a text task: the daemon only needs a
        // contract once there is a first message to describe.
        ...(seedMessage === '' ? {} : {
          // Used once: lets the daemon persist a deterministic derived title
          // at creation time instead of only displaying it as a transient guess.
          seedMessage,
          goal: seedMessage,
          doneWhen: 'The requested outcome is complete, relevant checks pass, and delivery state is measured.',
        }),
        workDir,
        scope: [],
        // The host's own setting wins where it has one -- the editor panel
        // ships with review on and that is its decision to make. Otherwise the
        // settings panel decides.
        reviewWrites: host.reviewWrites === true || (prefs?.reviewWrites ?? false),
        // Recoverable git destruction runs unattended; irreversible deletion
        // still stops for a human whatever this says.
        autoApprove: state.autoApprove,
        // The worker runs this repository's proof before it may say "done". A
        // repository without one reports that plainly rather than passing.
        proveBeforeDone: state.proveBeforeDone,
      }),
    });
  }

  // -------------------------------------------------------------- playbooks

  /** Direct children of `parentId` (null = roots), in the order the daemon sent them. */
  function playbookChildren(parentId) {
    return state.playbooks.filter((p) => p.parent === parentId);
  }

  /**
   * The nearest folder set on this Playbook or an ancestor, or null -- the
   * same walk the daemon's resolvePlaybook does (leaf wins, cycles stop).
   */
  function playbookFolder(id) {
    const seen = new Set();
    let cur = state.playbooks.find((p) => p.id === id);
    while (cur !== undefined && !seen.has(cur.id)) {
      if (typeof cur.workDir === 'string' && cur.workDir !== '') return cur.workDir;
      seen.add(cur.id);
      const parent = cur.parent;
      cur = parent === null ? undefined : state.playbooks.find((p) => p.id === parent);
    }
    return null;
  }

  /** A Playbook matches if its own name does, or any descendant's does. */
  function playbookMatchesFilter(p, q) {
    if (q === '') return true;
    if (p.name.toLowerCase().includes(q)) return true;
    return playbookChildren(p.id).some((c) => playbookMatchesFilter(c, q));
  }

  function renderPlaybooks() {
    const treeHost = $('[data-playbooks]');
    if (!treeHost) return;
    const pbHead = $('[data-act="playbooks-toggle"]');
    const pbBody = $('[data-playbooks-body]');
    const pbSeg = $('[data-playbooks-segment]');
    if (pbHead && pbBody) {
      const open = state.playbooksOpen === true;
      pbHead.setAttribute('aria-expanded', open ? 'true' : 'false');
      pbBody.hidden = !open;
      pbSeg?.classList?.toggle?.('fo-rail-copilot-open', open);
      pbHead.onclick = () => {
        state.playbooksOpen = !(state.playbooksOpen === true);
        try { localStorage.setItem(key('playbooks-open'), state.playbooksOpen ? '1' : '0'); } catch {}
        renderPlaybooks();
      };
    }
    treeHost.replaceChildren();

    if (state.playbooksProblem) {
      const err = document.createElement('div');
      err.className = 'fo-playbook-err';
      err.textContent = state.playbooksProblem;
      treeHost.append(err);
      if (state.playbooks.length === 0) return;
    }

    const q = (state.playbookFilter ?? '').trim().toLowerCase();
    let any = false;

    const renderNode = (p, depth) => {
      if (!playbookMatchesFilter(p, q)) return;
      any = true;
      const kids = playbookChildren(p.id);
      // Closed unless opened -- but a search opens every category that holds
      // a match, or the matches would sit hidden inside closed categories.
      const collapsed = q === '' ? !state.playbookExpanded.has(p.id) : false;
      const toggle = () => {
        if (state.playbookExpanded.has(p.id)) state.playbookExpanded.delete(p.id);
        else state.playbookExpanded.add(p.id);
        renderPlaybooks();
      };

      const row = document.createElement('div');
      row.className = 'fo-playbook-row';
      row.style.paddingLeft = `${8 + depth * 16}px`;

      const arrow = document.createElement('span');
      if (kids.length > 0) {
        arrow.className = 'fo-playbook-arrow';
        arrow.textContent = collapsed ? '▸' : '▾';
        arrow.onclick = (ev) => {
          ev.stopPropagation();
          toggle();
        };
      } else {
        arrow.className = 'fo-playbook-arrow fo-playbook-arrow-empty';
      }
      row.append(arrow);

      const label = document.createElement('span');
      label.className = 'fo-playbook-name';
      label.textContent = p.name;
      row.append(label);

      // A Playbook with its OWN workDir opens a session, and so does a leaf
      // with none: a Playbook about a kind of work rather than one repository
      // (the To-do list) runs in the folder the picker shows. Only a category
      // -- children, no folder of its own -- toggles instead, same as its arrow.
      // See playbooks.ts's own comment on why this is not a separate shape.
      const ownFolder = p.workDir !== undefined && p.workDir !== '';
      const clickable = ownFolder || kids.length === 0;
      if (clickable) {
        row.classList.add('fo-playbook-clickable');
        const folder = playbookFolder(p.id);
        const where = folder ?? pickedRepo();
        row.title =
          folder === null
            ? `Open a new session for "${p.name}" in the folder the picker shows:\n${where === '.' ? state.repoCwd || '.' : where}\n\nPick another folder first to run it there.`
            : `Open a new session for "${p.name}" in:\n${folder}`;
        row.onclick = () => openPlaybookRow(p.id);
      } else if (kids.length > 0) {
        row.classList.add('fo-playbook-clickable');
        row.onclick = toggle;
      }

      const addChild = document.createElement('button');
      addChild.type = 'button';
      addChild.className = 'fo-playbook-add';
      addChild.title = 'New sub-playbook here';
      addChild.setAttribute('aria-label', `New sub-playbook under ${p.name}`);
      addChild.textContent = '+';
      addChild.onclick = (ev) => {
        ev.stopPropagation();
        void newPlaybook(p.id);
      };
      row.append(addChild);

      treeHost.append(row);
      if (!collapsed) for (const kid of kids) renderNode(kid, depth + 1);
    };

    for (const root of playbookChildren(null)) renderNode(root, 0);

    if (!any) {
      const empty = document.createElement('div');
      empty.className = 'fo-playbook-empty';
      empty.textContent = q === '' ? 'No playbooks yet — click + to make one.' : 'No matches.';
      treeHost.append(empty);
    }
  }

  async function loadPlaybooks() {
    try {
      const { playbooks, problem } = await host.api('/api/playbooks');
      state.playbooks = Array.isArray(playbooks) ? playbooks : [];
      state.playbooksProblem = problem ?? null;
    } catch (e) {
      state.playbooks = [];
      state.playbooksProblem = String(e?.message ?? e);
    }
    renderPlaybooks();
  }

  /**
   * Add one Playbook, through a small form in the Playbooks segment. `parent`
   * is the category it was made under, or null for a root -- set by which
   * row's own "+" was clicked, never guessed from what happens to be expanded.
   *
   * A form rather than window.prompt: the editor panel is a VS Code webview,
   * where prompt() is not supported and returns nothing -- the "+" did nothing
   * there, with no error anywhere. A failure is said in the form itself, not
   * in the conversation, which may not even be on screen.
   */
  function newPlaybook(parent) {
    const seg = root.querySelector('[data-playbooks-segment]');
    const list = root.querySelector('[data-playbooks]');
    if (seg === null || list === null) return;
    seg.querySelector('.fo-playbook-form')?.remove();

    const form = document.createElement('form');
    form.className = 'fo-playbook-form';
    const field = (label, el) => {
      const l = document.createElement('label');
      l.className = 'fo-playbook-field';
      const s = document.createElement('span');
      s.textContent = label;
      l.append(s, el);
      return l;
    };
    const name = document.createElement('input');
    name.className = 'fo-rail-find';
    name.required = true;
    name.placeholder = parent ? 'Sub-playbook name' : 'Playbook name';
    const folder = document.createElement('input');
    folder.className = 'fo-rail-find';
    folder.value = state.repo ?? '';
    folder.placeholder = 'empty: inherit from its category';
    const brief = document.createElement('textarea');
    brief.className = 'fo-rail-find fo-playbook-brief';
    brief.rows = 3;
    brief.placeholder = 'What should a session opened from here already know? (optional)';
    const said = document.createElement('div');
    said.className = 'fo-playbook-err';
    said.hidden = true;
    const actions = document.createElement('div');
    actions.className = 'fo-playbook-actions';
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.className = 'fo-pill';
    ok.textContent = 'Create';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'fo-pill';
    cancel.textContent = 'Cancel';
    cancel.onclick = () => form.remove();
    actions.append(ok, cancel);
    // The run's form and result format (docs/PLAN-playbook-obrazac-i-format.md), as JSON for now.
    // shortcut: JSON only; the field-tree editor the plan asks for is the next step.
    const more = document.createElement('details');
    more.className = 'fo-playbook-more';
    const moreHead = document.createElement('summary');
    moreHead.textContent = tr('Form fields and result format (JSON)', 'Polja obrasca i format rezultata (JSON)');
    const paramsBox = document.createElement('textarea');
    paramsBox.className = 'fo-rail-find fo-playbook-brief';
    paramsBox.rows = 3;
    paramsBox.placeholder = '[{"key":"projekat","label":"Projekat","inputType":"select","requirement":"required","description":"Za koji projekat","optionsFrom":"repos"}]';
    const resultBox = document.createElement('textarea');
    resultBox.className = 'fo-rail-find fo-playbook-brief';
    resultBox.rows = 3;
    resultBox.placeholder = '{"type":"object","required":["nalazi"],"properties":{"nalazi":{"type":"array","items":{"type":"string"}}}}';
    more.append(moreHead, field(tr('Form fields', 'Polja obrasca'), paramsBox), field(tr('Result format', 'Format rezultata'), resultBox));
    form.append(field('Name', name), field('Folder', folder), field('Brief', brief), more, said, actions);
    form.onkeydown = (ev) => { if (ev.key === 'Escape') form.remove(); };
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (name.value.trim() === '') {
        // Spaces pass `required`; say why nothing happened rather than nothing.
        said.textContent = 'A playbook needs a name.';
        said.hidden = false;
        name.focus();
        return;
      }
      const json = (box, what) => {
        if (box.value.trim() === '') return undefined;
        try { return JSON.parse(box.value); } catch { throw new Error(tr(`${what} is not valid JSON`, `${what} nije ispravan JSON`)); }
      };
      let extra;
      try {
        extra = { parameters: json(paramsBox, tr('Form fields', 'Polja obrasca')), result: json(resultBox, tr('Result format', 'Format rezultata')) };
      } catch (e) {
        said.textContent = e.message;
        said.hidden = false;
        return;
      }
      ok.disabled = true;
      said.hidden = true;
      try {
        await host.api('/api/playbooks', {
          method: 'POST',
          body: JSON.stringify({
            name: name.value.trim(),
            parent: parent ?? null,
            workDir: folder.value.trim() !== '' ? folder.value.trim() : undefined,
            brief: brief.value.trim() !== '' ? brief.value.trim() : undefined,
            ...(extra.parameters !== undefined ? { parameters: extra.parameters } : {}),
            ...(extra.result !== undefined ? { result: extra.result } : {}),
          }),
        });
        form.remove();
        // Categories start closed; open the one just added to, or the new
        // sub-playbook would land out of sight.
        if (parent) state.playbookExpanded.add(parent);
        await loadPlaybooks();
      } catch (e) {
        ok.disabled = false;
        said.textContent = `Could not create it${e?.field ? ` (${e.field})` : ''}: ${e?.message || 'the daemon did not say why'}`;
        said.hidden = false;
      }
    };
    seg.insertBefore(form, list);
    name.focus();
  }

  /** The request itself, kept apart so a Playbook without its own folder still opens. */
  async function startSessionFromPlaybook(playbookId, picked, params) {
    return await host.api('/api/session', {
      method: 'POST',
      body: JSON.stringify({
        scope: [],
        playbookId,
        goal: `Run Playbook ${playbookId}`,
        doneWhen: 'The Playbook outcome is complete, relevant checks pass, and delivery state is measured.',
        // Used by the daemon only when the Playbook has no folder anywhere in
        // its chain; a Playbook that names its own repository keeps it.
        pickedWorkDir: picked,
        ...(params ? { params } : {}),
        reviewWrites: host.reviewWrites === true || (prefs?.reviewWrites ?? false),
        autoApprove: state.autoApprove,
        proveBeforeDone: state.proveBeforeDone,
      }),
    });
  }

  /**
   * The first turn, sent once the view is listening. A Playbook that opens
   * but never runs is an empty row nobody asked for -- the click must start
   * the work, not just create a session.
   */
  async function startPlaybookTurn(id, playbookPath, params) {
    working(true);
    try {
      await host.api(`/api/session/${id}/send`, {
        method: 'POST',
        body: JSON.stringify({ text: `Start the Playbook "${playbookPath}" now.${params ? ` (${Object.entries(params).map(([k, v]) => `${k} = ${v}`).join(', ')})` : ''}`, detach: true }),
      });
    } catch (e) {
      working(false);
      turn('trace', '', `could not start the Playbook: ${String(e?.message ?? e)}`, 'fo-err');
      phaseFinish('bad', `Playbook did not start — ${String(e?.message ?? e)}`, true);
    }
  }

  /** Mirrors createSession(), but lets the daemon resolve the folder from the Playbook. */
  async function createSessionFromPlaybook(playbookId, picked, params) {
    const askedIn = openSeq;
    const created = await startSessionFromPlaybook(playbookId, picked, params);
    const id = created.id;
    if (openSeq !== askedIn) {
      throw new Error(`the view changed while session ${id} was being created -- it is in the list; nothing was attached or sent to it`);
    }
    state.sessionId = id;
    state.planOnly = false;
    renderPlanMode();
    state.desktop = true;
    renderDesktop();
    if (typeof created.workDir === 'string' && created.workDir !== '') {
      state.openRepo = created.workDir;
      renderRepoFace();
      renderRepoList();
    }
    renderSessions();
    closeRailIfOverlay();
    state.stream = host.listen(id, onEvent);
    void refreshStatus();
    state.branchInfo = null;
    void refreshBranch();
    void refreshPreviewDot();
    // The session is born; now make it work -- but only once the view is
    // listening, or its first events are lost before anyone can see them.
    startPlaybookTurn(id, created.playbookPath ?? '', params).catch(() => {});
    return id;
  }

  /**
   * The view sequence of a Playbook that is opening, or null.
   *
   * Measured 2026-09-29: with the daemon answering seconds late, a click
   * showed nothing, so the owner clicked again. Both clicks created a
   * session; the second click moved `openSeq`, so the first was abandoned as
   * "the view changed" -- and neither was ever sent its first message. The
   * owner saw a click that did nothing, and two empty rows appeared.
   */
  let playbookOpening = null;

  /** True when this Playbook or an ancestor has a form to fill before a run. */
  function playbookHasForm(playbookId) {
    const seen = new Set();
    for (let p = state.playbooks.find((x) => x.id === playbookId); p && !seen.has(p.id); p = state.playbooks.find((x) => x.id === p.parent)) {
      seen.add(p.id);
      if (Array.isArray(p.parameters) && p.parameters.length > 0) return true;
    }
    return false;
  }

  /**
   * The run's form (docs/PLAN-playbook-obrazac-i-format.md): required fields
   * marked, optional ones already filled, nothing opens until a required one
   * is there. The daemon checks again; its `field` is shown under that field.
   */
  function playbookForm(playbookId, picked, form, seq) {
    const box = document.createElement('form');
    box.className = 'fo-playbook-form fo-playbook-run';
    const head = document.createElement('div');
    head.className = 'fo-playbook-run-head';
    head.textContent = form.path;
    box.append(head);
    const inputs = new Map();
    const errs = new Map();
    for (const p of form.parameters) {
      const row = document.createElement('label');
      row.className = 'fo-playbook-run-field';
      const name = document.createElement('span');
      name.textContent = (p.label || p.key) + (p.requirement === 'required' ? ' *' : '');
      let el;
      if (p.inputType === 'select' || p.inputType === 'boolean') {
        el = document.createElement('select');
        const opts = p.inputType === 'boolean' ? [['true', tr('Yes', 'Da')], ['false', tr('No', 'Ne')]] : (p.options ?? []).map((o) => [o, o.split(/[\/]/).filter(Boolean).pop() || o]);
        if (p.requirement === 'required') opts.unshift(['', '—']);
        for (const [v, l] of opts) { const o = document.createElement('option'); o.value = v; o.textContent = l; el.append(o); }
      } else {
        el = document.createElement('input');
        el.type = p.inputType === 'number' ? 'number' : 'text';
      }
      el.value = p.default ?? '';
      if (p.requirement === 'required') el.setAttribute('aria-required', 'true');
      const help = document.createElement('small');
      help.textContent = p.description;
      const err = document.createElement('div');
      err.className = 'fo-playbook-run-err';
      row.append(name, el, help, err);
      box.append(row);
      inputs.set(p.key, el);
      errs.set(p.key, err);
    }
    const actions = document.createElement('div');
    actions.className = 'fo-playbook-run-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'fo-btn';
    cancel.textContent = tr('Cancel', 'Otkaži');
    cancel.onclick = () => {
      if (go.disabled) return;
      box.remove();
      if (playbookOpening === seq) playbookOpening = null;
    };
    const go = document.createElement('button');
    go.type = 'submit';
    go.className = 'fo-btn fo-primary';
    go.textContent = tr('Run', 'Pokreni');
    actions.append(cancel, go);
    box.append(actions);
    box.onkeydown = (ev) => { if (ev.key === 'Escape') cancel.onclick(); };
    box.onsubmit = (ev) => {
      ev.preventDefault();
      if (go.disabled || openSeq !== seq) return;
      for (const e of errs.values()) e.textContent = '';
      const params = {};
      for (const p of form.parameters) {
        const v = String(inputs.get(p.key).value ?? '').trim();
        if (v === '' && p.requirement === 'required') {
          errs.get(p.key).textContent = tr('This field is required.', 'Ovo polje je obavezno.');
          inputs.get(p.key).focus();
          return;
        }
        if (v !== '') params[p.key] = v;
      }
      go.disabled = true;
      createSessionFromPlaybook(playbookId, picked, params)
        .then(() => {
          box.remove();
          if (playbookOpening === seq) playbookOpening = null;
        })
        .catch((e) => {
          if (openSeq !== seq) {
            console.warn('a superseded Playbook run failed', playbookId, e);
            return;
          }
          go.disabled = false;
          const field = e?.body?.field ?? e?.field;
          if (field && errs.has(field)) { errs.get(field).textContent = String(e?.message ?? e); inputs.get(field).focus(); } else {
            playbookOpening = null;
            failOpen(e);
          }
        });
    };
    return box;
  }

  function openPlaybookRow(playbookId) {
    // Keep one Playbook form or creation request in this view at a time.
    // A second click returns focus to the active form so its values are kept.
    if (playbookOpening === openSeq) {
      log.querySelector?.('.fo-playbook-run input, .fo-playbook-run select')?.focus?.();
      return;
    }
    // Read BEFORE the view is cleared below: with the session gone the face
    // would fall back to the next-session folder, not the one on screen.
    const picked = pickedRepo();
    const seq = ++openSeq;
    state.stream?.close?.();
    state.stream = null;
    state.sessionId = null;
    renderBrowserBtn();
    sessionInFlight = null;
    working(false);
    log.replaceChildren();
    // The panel too: the previous session's plans and phase are not this one's.
    clearPlans();
    empty = null;
    // Said at once, so a slow daemon reads as "working on it", not as a
    // click that was ignored.
    const name = state.playbooks.find((p) => p.id === playbookId)?.name ?? 'the Playbook';
    turn('trace', '', `opening "${name}" in ${picked === '.' ? state.repoCwd || '.' : picked} …`);
    playbookOpening = seq;
    if (playbookHasForm(playbookId)) {
      host.api(`/api/playbooks/${encodeURIComponent(playbookId)}/form`)
        .then((form) => {
          if (openSeq !== seq) return;
          const f = playbookForm(playbookId, picked, form, seq);
          log.append(f);
          f.querySelector('input, select')?.focus();
        })
        .catch((e) => {
          if (openSeq !== seq) {
            console.warn('a superseded Playbook form failed to load', playbookId, e);
            return;
          }
          playbookOpening = null;
          failOpen(e);
        });
      return;
    }
    createSessionFromPlaybook(playbookId, picked)
      .catch((e) => {
        if (openSeq === seq) failOpen(e);
        else console.warn('a superseded Playbook run failed', playbookId, e);
      })
      .finally(() => { if (playbookOpening === seq) playbookOpening = null; });
  }

  function newSession() {
    // An open still loading must not take this view over when it lands.
    openSeq++;
    state.stream?.close?.();
    state.stream = null;
    state.sessionId = null;
    updateResume();
    renderBrowserBtn();
    // A creation still in flight belongs to the view being left; the next
    // paste or send here must start its own (createSession checks openSeq).
    sessionInFlight = null;
    setConversation(state.chats && state.workspaceMode !== 'creative');
    // A new session is not working. Left on, the previous session's running
    // turn kept Send disabled and Enter dead here until it finished -- which
    // read as "only one session can work at a time" (measured 2026-09-25).
    // showSession() already did this; the new-session path never did.
    working(false);
    // A new session has no `mode` record, so the daemon will hold plan mode
    // OFF. Left as it was, the button would keep showing an amber "Plan ✓" on
    // a session where the worker may write, run the shell and submit merges --
    // and a guard that is trusted while being wrong in the permissive
    // direction is worse than no guard on the screen at all.
    state.planOnly = false;
    renderPlanMode();
    state.autoCommit = true;
    state.autoMerge = true;
    state.loop = true;
    // A session switch ends any commit turn this view was drawing.
    systemTurn = null;
    renderCommitMode();
    state.desktop = true;
    renderDesktop();
    // No session, so no session folder. The picker goes back to showing what
    // the NEXT one would use, and becomes changeable again.
    state.openRepo = null;
    renderRepoFace();
    renderRepoList();
    clearPlans();
    planCalls.clear();
    doneCalls.clear();
    pageCalls.clear();
    state.sessionTask = null;
    state.sessionTaskStored = null;
    // A new session has no name, no branch read yet and no cost. Carrying the
    // previous one's header over would put the last session's price on this
    // one, which is the kind of wrong number people act on.
    state.sessionTitle = null;
    state.branch = null;
    state.sessionCost = null;
    renderWhere();
    // No session, no branch: the bar goes back to "no session" at once.
    state.branchInfo = null;
    void refreshBranch();
    void refreshPreviewDot();
    log.replaceChildren();
    clearRouteStrip();
    clearCompass();
    const e = document.createElement('div');
    e.className = 'fo-empty';
    e.innerHTML = emptyMarkup();
    log.append(e);
    empty = e;
    closeRailIfOverlay();
    renderSessions();
  }

  // ------------------------------------------------------------------ events

  function onEvent(e) {
    // During a fan-out several workers talk at once, so every line carries who
    // said it. Without this the log reads as one confused model contradicting
    // itself.
    const who = e.worker ? `${e.worker} › ` : '';

    /**
     * Where this event goes, and whether it still needs its name printed.
     *
     * Inside a lane the worker's name is already the lane's header, so
     * repeating it on every line is noise. Outside one -- an old session with
     * no lanes, or a worker not in this run -- the prefix is the only thing
     * that says who spoke, so it stays.
     */
    const into = laneFor(e.worker);
    const tag = into === null ? who : '';

    // Heard from, live: what phaseCheck weighs a quiet status poll against.
    if (!replaying) {
      phaseTouched = Date.now();
      // An end this tab only inferred -- a send whose request failed, a poll
      // that stopped hearing from it -- is taken back by the next sign of work.
      if (phase.kind === 'ended' && phase.soft === true && (e.type === 'text' || e.type === 'tool' || e.type === 'route')) {
        setPhase({ kind: 'work', who: whoWorks() });
      }
    }

    switch (e.type) {
      case 'branch-state':
        // Where the work stands moved: a line in the conversation, and the
        // branch badge re-reads the same measurement.
        drawBranchState(e);
        void refreshBranch();
        void refreshStatus();
        return;
      case 'merge-job':
        // A merge of this session moved a step: the list and the branch bar
        // say so now, not on the next tick.
        void refreshJobs();
        if (e.job && MERGE_DONE.has(e.job.state)) {
          void refreshBranch();
          void refreshStatus();
          // A landed merge can move the preview onto a new commit.
          if (e.job.state === 'merged') void refreshPreviewDot();
        }
        return;
      case 'aside':
        // A side question and its answer (docs/PLAN-usputno-pitanje.md): marked apart, never part of the worker's conversation.
        settleAside(asideBox(e.question), e.provider, e.answer, e.failed === true);
        asideOpen = null;
        return;
      case 'aside-delta': {
        // Its answer while the model writes it; 'aside' replaces the whole of it.
        if (replaying) return;
        const stick = atBottom();
        const el = asideBox(e.question);
        el.querySelector('.fo-who').textContent = e.provider;
        el.dataset['text'] = `${el.dataset['text'] ?? ''}${String(e.text ?? '')}`;
        el.querySelector('.fo-aside').textContent = el.dataset['text'];
        if (stick) pinLog();
        return;
      }
      case 'queued-turn':
        // Messages added after the last step of the previous turn start a turn
        // of their own. They are on screen already; only the turn begins.
        // The previous turn -- its review included -- is over by now.
        abandonReview();
        systemTurn = null;
        settleRejectedChoice();
        phaseStart(true);
        working(true);
        return;
      case 'user':
        dropPicks();
        // Your own message is already on screen -- the composer put it there.
        // A COLLEAGUE'S is not, and on a shared daemon their turn would
        // otherwise never appear: answers would arrive to a question nobody
        // in this tab can see being asked.
        // A commit or a supervisor's fix round is part of the SAME task: a line
        // in its card, not a new question with a second answer under it.
        if (SYSTEM_BY.has(e.by)) {
          systemTurn = e.by;
          phaseSystem(e.by);
          turn('trace', '', systemLine(e.by, e.text), '', null, null, 'join');
          return;
        }
        // Added to a turn that is already running (daemon inbox): no new
        // phase begins. Drawn only when this tab did not send it.
        if (e.queued === true) {
          if (e.by !== undefined && e.by !== state.me) {
            turn('user', e.by, typeof e.shown === 'string' ? e.shown : e.text, '', null, e.images ?? null);
            working(true);
          }
          return;
        }
        // A person's message that starts a turn answers the supervisor's last
        // "no" by itself. Not a queued one: Stop may still drop it.
        settleRejectedChoice();
        // A turn starts only after the previous one ended, review included: a
        // word still awaited for it will not come.
        abandonReview();
        systemTurn = null;
        // A "Popravi ga" brief is written by the daemon, so the composer never
        // drew it: drawn from here even when it is the owner's own click.
        if (String(e.text ?? '').startsWith(FIX_MARK_TEXT) || (e.by !== undefined && e.by !== state.me)) {
          turn('user', e.by === undefined || e.by === state.me ? 'you' : e.by, typeof e.shown === 'string' ? e.shown : e.text, '', null, e.images ?? null);
          // The mechanical cut updates only while nothing better exists:
          // a stored description from rename_session stays on the header.
          if (state.sessionTaskStored === null) {
            state.sessionTask = shortTask(e.text);
            renderContext();
          }
        } else {
          // Your own. Sent from this tab it is on screen already, and the
          // click started the phase. Sent by a button that draws no message
          // -- resume, a Playbook -- or from another tab of yours, this is
          // where the turn is seen to begin.
          phaseStart(true);
        }
        return;
      case 'chat-retry':
        if (chatDraft) {
          chatDraft.classList.remove('fo-draft');
          chatDraft.append(document.createTextNode(tr('Interrupted', 'Odgovor je prekinut')));
          chatDraft = null;
        }
        return;
      case 'chat-started':
        setConversation(false);
        state.planOnly = false;
        renderPlanMode();
        chooseCategory(false);
        void refreshStatus();
        return;
      case 'delta': {
        // Chat only: the answer while the model writes it, as plain text. The
        // step's own text, a tool line or the outcome replaces it (dropDraft).
        if (replaying) return;
        const stick = atBottom();
        if (chatDraft === null || !chatDraft.isConnected) {
          // Still running: the composer must know it, or a second question is refused and Stop is gone.
          chatDraft = turn('assistant', e.provider, '', 'fo-draft', into);
          chatDraft.querySelector('.fo-bubble').style.whiteSpace = 'pre-wrap';
          chatDraft.dataset['text'] = '';
        }
        chatDraft.dataset['text'] += String(e.text ?? '');
        if (chatDraft.dataset['text'].trim()) chatPaint(false);
        chatDraft.querySelector('.fo-bubble').textContent = chatDraft.dataset['text'];
        if (stick) pinLog();
        return;
      }
      case 'text': {
        dropDraft();
        // The commit turn's own words are work, not a second answer.
        if (systemTurn === 'auto-commit' && into === null) return void turn('trace', '', e.detail, '', null, null, 'join');
        working(false);
        const el = turn('assistant', into === null ? e.worker || e.provider : '', e.detail, '', into);
        proseText.set(el, String(e.detail ?? ''));
        // Only the conversation's own prose can become its final answer; a
        // fan-out lane's text belongs to that lane.
        if (into === null) lastProse = el;
        working(true);
        return;
      }
      case 'tool':
        // The plan's own call and answer are DRAWN, as the list below, so the
        // trace lines for them would be the same information twice -- once as
        // a list you can read and once as "plan 3 steps" and five lines of
        // what is left. The pair is still persisted; only the display is
        // suppressed. A REFUSED plan is not suppressed: it has no list to draw
        // and its reason is the only thing that explains what happened.
        //
        // Remembered by CALL ID, so the answer below can be matched to the
        // call that produced it.
        if (e.toolName === 'plan') {
          if (e.callId) planCalls.add(e.callId);
          return;
        }
        // `done` is the answer being handed in, not a step: its report is the
        // outcome box below. Drawn as a step it would pull the prose just
        // written -- the answer itself -- into the folded card.
        if (e.toolName === 'done') {
          if (e.callId) doneCalls.add(e.callId);
          return;
        }
        dropDraft();
        if (e.toolName === 'publish_page' && e.callId && !replaying) pageCalls.add(e.callId);
        if (!replaying) openCall = { session: state.sessionId, name: e.toolName, since: Date.now(), callId: e.callId ?? null };
        return void turn('trace', '', tag + e.detail, '', into, null, true);
      case 'usage':
        return void countTokens(into ?? log, Number(e.outputTokens));
      case 'usage-model':
        // Live only (never stored -- see the daemon's onEvent wrapper). The
        // model id off the usage record, attached to the worker running THIS
        // turn: what RAN, which differs from what was planned on a downgrade.
        noteWorker({ id: e.provider, model: e.model });
        return;
      case 'model-switched': {
        // The person picked another model while the turn ran, and the daemon
        // applied it at a step boundary. The models are the tunings the
        // router runs, not the menu; the usage-model of the next answer then
        // confirms (or corrects) the name on the working line.
        const name = (label, id, model) => (label ?? id) + (model ? ' / ' + model : '');
        noteCardWorker(e.to, e.toLabel ?? null);
        // On replay too: a reopened session still running must name the worker it switched to, not the route's.
        noteWorker({ id: e.to, label: e.toLabel ?? null, model: e.toModel ?? null });
        return void turn('trace', '', 'model changed: ' + name(e.fromLabel, e.from, e.fromModel) + ' -> ' + name(e.toLabel, e.to, e.toModel), 'fo-switch');
      }
      case 'provider-failed':
        // A worker died mid-turn and another took over. Trace it, and move
        // the "who is working" name at once rather than on the next event.
        // Both join the card's chain: the one that failed did work too.
        noteCardWorker(e.failed, e.failedLabel ?? null);
        noteCardWorker(e.next, e.nextLabel ?? null);
        if (!replaying) noteWorker({ id: e.next, label: e.nextLabel ?? null, model: null });
        return void turn('trace', '', (e.failedLabel ?? e.failed) + ' failed' + (e.reason ? ' (' + e.reason + ')' : '') + ' -- ' + (e.nextLabel ?? e.next) + ' takes over', 'fo-err');
      case 'result':
        // Matched on the call, never on the prose. A regex over result text
        // ("3 steps left: …") also swallows any REAL tool output that happens
        // to begin the same way -- a shell result, a delegate's report, a file
        // whose first line reads like that -- and a suppressed line leaves no
        // mark, so the call appears to have produced nothing at all.
        if (openCall !== null && (openCall.callId === null || openCall.callId === e.callId)) openCall = null;
        if (e.ok === true && e.callId && planCalls.has(e.callId)) return;
        // Any answer, not only ok: a publish that stored the page but failed
        // the online step answers ok:false, and the page is still there.
        if (e.callId && pageCalls.delete(e.callId)) schedulePageDoc();
        return void turn('trace', '', tag + e.detail, String(e.detail).startsWith('ERROR') ? 'fo-err' : '', into, null, e.callId && doneCalls.has(e.callId) ? 'join' : true);
      case 'bg':
        // A background process's watch, or its unwatched failure (background.ts): said in the session.
        return e.event === 'exit'
          ? void turn('notice', 'Senka', `Background job ${e.detail.split('\n')[0]}`, 'fo-trace fo-err')
          : void turn('trace', '', `background ${e.detail}`);
      case 'worker-done':
        return void settleLane(e);
      case 'split-planning':
        // Split work: a model turn before any subtask starts -- said, or the run looks stuck.
        return void turn('trace', '', `${e.provider} is splitting this into tasks…`);
      case 'interruption':
        return void turn('notice', 'Senka', e.detail, 'fo-trace fo-err');
      case 'error':
        return void turn('trace', '', e.detail, 'fo-err');
      case 'stopping':
        // Not "after this step" any more: the step in progress is cancelled.
        phaseStopping();
        return void turn('trace', '', 'stopping…');
      case 'plan':
        // Not `into`: a plan goes beside the work, never into the lane or the
        // log the work is scrolling through.
        phasePlan();
        renderPlan(e.steps, planHost(e.worker));
        schedulePlanDoc();
        return;
      case 'comparing':
        // Said while it happens, because reading every round takes a model as
        // long as answering did. Without it the run looks finished and then
        // something else appears, which reads as a stray message.
        return void turn(
          'trace',
          '',
          tr(`${e.provider} is judging: it did not answer, it reads every round and checks what is still disputed…`, `Sudi ${e.provider}: nije učestvovao u odgovaranju, čita svaku rundu i proverava šta je još sporno…`),
        );
      case 'comparison':
        // Rendered as an answer rather than a trace: it is the thing the
        // person asked several models in order to get, and a grey monospace
        // line is where it would go unread. `judged: false` = nobody judged
        // (two models or one, or the judge failed), and the text says why.
        return void turn('assistant', e.judged === false ? 'Consensus · no judge' : `${e.provider} · judge`, e.detail);
      case 'consensus-questions':
        dropPicks();
        // The workers' questions, by name: the next message answers them.
        return void turn('assistant', 'Consensus · questions', e.detail);
      case 'picked':
        markPick(e.fanoutAt, e.provider);
        return;
      case 'pick':
        // Another tab, the phone or a /model command changed the session's worker. While this tab's own
        // choice is on its way, the news is only its echo, and an older one would undo the newer click.
        if (picksSaving === 0) void applyPick(e.pick ?? null);
        return;
      case 'mode':
        // Broadcast, so a colleague's tab on the same session sees the guard
        // go on. Otherwise their button says the worker may write while every
        // attempt is being refused, and the refusals read as a broken daemon.
        state.planOnly = e.planOnly === true;
        renderPlanMode();
        paintPlanActions();
        if (typeof e.autoMerge === 'boolean') state.autoMerge = e.autoMerge;
        if (typeof e.loop === 'boolean') {
          state.loop = e.loop;
          renderCommitMode();
        }
        if (typeof e.autoCommit === 'boolean') {
          state.autoCommit = e.autoCommit;
          renderCommitMode();
        }
        return;
      case 'desktop':
        // Broadcast by the daemon on every change, so every tab shows the
        // switch the daemon holds, not the one this tab last clicked.
        state.desktop = e.on === true;
        renderDesktop();
        // An off the daemon could not save lasts only until it restarts --
        // the one thing about this switch the owner must be told.
        if (e.persisted === false) turn('trace', '', `desktop control: ${String(e.error ?? 'off, but not saved')}`, 'fo-err');
        return;
      case 'desktop-action':
        // Each unattended action, as a line in the conversation. The before and
        // after screenshots are stored with the session.
        return void turn(
          'trace',
          '',
          `desktop · ${e.tool} · ${e.ok ? 'done' : 'failed'} — ${String(e.detail ?? '').slice(0, 200)}`,
          e.ok ? undefined : 'fo-err',
        );
      case 'renamed': {
        // Broadcast rather than local-only, because a shared daemon can have
        // this session open in someone else's tab, where the rail would keep
        // showing a name that no longer exists anywhere else.
        const row = state.sessions.find((x) => x.id === state.sessionId);
        if (row) row.title = e.title;
        host.sessionTitle = e.title;
        state.sessionTitle = e.title;
        // A rename through the pencil carries no task and must not erase
        // the worker's stored description; only a rename that BRINGS one
        // replaces it.
        if (typeof e.task === 'string' && e.task.trim() !== '') state.sessionTaskStored = e.task;
        renderWhere();
        renderContext();
        renderSessions();
        return;
      }
      case 'route':
        // The planned worker, for the "who is working" line. The model here
        // is what the router MEANT to run; a usage-model event naming another
        // one replaces it, because what ran is the truth.
        if (e.noWorker !== true && typeof e.provider === 'string' && e.provider !== '') {
          noteWorker({ id: e.provider, label: typeof e.workerLabel === 'string' ? e.workerLabel : null, model: typeof e.model === 'string' ? e.model : null });
          noteCardWorker(e.provider, typeof e.workerLabel === 'string' ? e.workerLabel : null);
        }
        // An older daemon sends only the one-line reason; it keeps its line.
        if (!Array.isArray(e.judges)) {
          return void turn(
            'trace',
            '',
            `auto → ${e.provider}${e.model ? ` / ${e.model}` : ''}${e.effort ? ` · ${e.effort}` : ''} (${e.klass}: ${e.reason})`,
          );
        }
        return void placeStrip(routeStrip(e));
      case 'supervisor': {
        // The supervisor's word, before the work (direction) and after it
        // (verdict). Red when it could not be reached or will not accept: the
        // difference between "reviewed and passed" and "nobody looked" must
        // never be a shade of grey.
        // Both names, always: a line naming only the reviewer read as "the
        // reviewer did the work" (owner, 2026-09-27: Kimi worked, the line said
        // Claude). Older records carry no worker and keep the old wording.
        const reviewer = e.provider ? `${e.provider}${e.model ? ` / ${e.model}` : ''}` : '';
        const who = e.worker
          ? ` · work by ${e.worker}${reviewer ? ` · reviewed by ${reviewer}` : ''}`
          : reviewer ? ` ${reviewer}` : '';
        const round = typeof e.round === 'number' && e.round > 0 ? ` (fix round ${e.round})` : '';
        const bad = e.verdict === 'UNAVAILABLE' || e.verdict === 'NONE' || e.stage === 'escalated' || e.verdict === 'SKIPPED';
        markSupervisor(e);
        settleReview(e);
        phaseReviewed(e);
        return void turn(
          'trace',
          '',
          e.worker
            ? `supervisor ${e.stage}: ${e.verdict}${round}${who}${e.text ? `\n${String(e.text).slice(0, 1200)}` : ''}`
            : `supervisor ${e.stage}${who}: ${e.verdict}${round}${e.text ? `\n${String(e.text).slice(0, 1200)}` : ''}`,
          bad ? 'fo-err' : undefined,
        );
      }
      case 'context': {
        const bits = [];
        if (e.skills?.length) bits.push(`skills: ${e.skills.join(', ')}`);
        if (e.memories?.length) bits.push(`${e.memories.length} memories`);
        if (e.projectSources?.length) bits.push(`${tr('Project knowledge', 'Fajlovi znanja')}: ${e.projectSources.join(', ')}`);
        bits.push(`${Math.round(e.bytes / 1024)} KB`);
        if (e.warnings?.length) bits.push(`⚠ ${e.warnings.join('; ')}`);
        return void turn('trace', '', bits.join(' · '), e.warnings?.length ? 'fo-err' : '');
      }
      case 'compacted':
        return void turn('trace', '', `folded ${e.dropped} earlier messages`);
      case 'cost': {
        // Every figure is checked before it is formatted.
        //
        // `=== null` alone let NaN through, and NaN formats as the literal
        // text "NaN" -- which is exactly what was reported on screen. The
        // daemon no longer produces one, but a display that trusts its input
        // is a display that will show the next one too, and this is the last
        // place before a person reads it.
        const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

        const inTok = num(e.input);
        const outTok = num(e.output);
        const tok =
          inTok === null || outTok === null
            ? 'token count not reported'
            : `${inTok.toLocaleString()} in / ${outTok.toLocaleString()} out`;

        // Tokens only, no price (owner, 2026-10-01). The daemon still sends
        // `usd` so a dollar view can be added later; it is not drawn.
        const runIn = num(e.sessionTotal?.input);
        const runOut = num(e.sessionTotal?.output);
        const running = runIn !== null && runOut !== null ? runIn + runOut : null;
        const total = running !== null && running > 0 ? ` · session ${running.toLocaleString()} tok` : '';

        // The header follows the running total, so the cost of the
        // conversation in front of you moves while it happens rather than
        // only on reopen.
        if (e.sessionTotal) {
          state.sessionCost = e.sessionTotal;
          renderWhere();
        }

        /**
         * On the card, not as a line of its own.
         *
         * The turn's own cost arrives AFTER its answer, so as a trace line it
         * opened a fresh card under the answer on every turn. The tokens are
         * already on the card from the `usage` events; a delegated sub-task
         * sends none, so its count is added here. The price is on the header's
         * tooltip.
         */
        // Only THIS task's card. A turn that used no tool has none, and the
        // previous task's card is the wrong place for its price; the session
        // total in the header still moves.
        const card = taskCard(into ?? log);
        if (delegating > 0 && outTok !== null) countTokens(into ?? log, outTok);
        const head = card?.querySelector('.fo-work-header');
        // Added to, never replaced: a delegate's cost and then the turn's own
        // both belong on the card.
        if (head) head.title = `${head.title ? `${head.title}\n` : ''}${e.model} · ${tok}${total}`;
        return;
      }
      case 'delegate-start':
        // Shown because the caller goes quiet while a sub-task runs, and a
        // silent gap reads as the model having stalled.
        delegating++;
        return void turn('trace', '', `↳ asked ${e.provider}: ${e.task}`, '', null, null, true);
      case 'delegate-done':
        delegating = Math.max(0, delegating - 1);
        return void turn('trace', '', `↳ ${e.provider} answered in ${e.steps} step${e.steps === 1 ? '' : 's'}`, '', null, null, true);
      case 'fanout-start':
        working(true);
        turn(
          'trace',
          '',
          fanoutTraceText(e, tr),
        );
        openRun(e.mode, e.providers, e.tasks, e.at, e.round);
        phaseMany(e.providers);
        return;
      case 'fanout-done':
        working(false);
        // Any lane still marked running here never reported settling. Saying
        // "unknown" is the honest reading: the alternative is a lane that spins
        // forever, which looks like work still happening.
        if (run !== null) {
          for (const [, entry] of run.lanes) {
            if (entry.lane.dataset['status'] === 'running') {
              entry.lane.dataset['status'] = 'unknown';
              entry.pill.textContent = 'no result';
            }
          }
          if (!e.results?.some((worker) => worker.asked === true)) offerPick(run);
          run = null;
        }
        renderFanout(e);
        // A fan-out has no outcome event of its own: this is its end.
        phaseFinish(e.answered === 0 ? 'bad' : 'ok', `answered: ${e.answered} of ${e.asked}`);
        void refreshStatus();
        return;
      case 'proposal-resolved':
        return void turn('trace', '', `${e.accepted ? 'applied' : 'rejected'} ${e.path}${e.ok === false ? ` — ${e.detail}` : ''}`, e.ok === false ? 'fo-err' : '');
      case 'answer':
        if (e.worker || systemTurn === 'auto-commit' || typeof e.answer?.report !== 'string') return;
        dropDraft();
        showEarly({ provider: e.provider, ...e.answer }, lastProse);
        lastProse = null;
        return;
      case 'check':
        if (early === null) return;
        drawCheck(early.el, { proof: 'fail', proofStep: e.detail });
        early.el.dataset['tone'] = 'bad';
        early.el.dataset['chip'] = tr('Check failed', 'Provera pala');
        early = null;
        return;
      case 'outcome':
        dropDraft();
        delegating = 0;
        working(false);
        noteOutcomeOnCard(e);
        phaseEnd(e);
        renderOutcome(e);
        // The daemon writes the turn's report onto the session page now; look
        // the page up again so the link at the top of the panel opens it.
        if (e.status === 'done') schedulePlanDoc();
        if (e.chat) chatPaint(true, e);
        if (Array.isArray(e.media) && e.media.length > 0) void refreshMediaRail();
        // The ONLY hook voice.js gets into a finished turn. A CustomEvent
        // rather than an import -- app.js stays at zero imports (see the
        // registration comment on the toggle buttons above) -- carrying
        // exactly what voice.js needs to speak the answer and nothing about
        // how the answer was rendered.
        window.dispatchEvent(new CustomEvent('senka:outcome', { detail: e }));
        void refreshStatus();
        return;
    }
  }

  /**
   * Several answers, side by side.
   *
   * The workers that did NOT answer are listed first and by name. Three good
   * answers at the top with two failures below reads as agreement, which is the
   * exact misreading that makes a consensus of two dangerous.
   */
  function renderFanout(e) {
    // Subtasks: no lanes here -- the subtasks are sessions of their own in the rail; the report names them.
    if (e.mode === 'subtasks') return void turn('outcome', `subtasks · ${e.answered}`, e.report || '', e.answered > 0 ? 'done' : 'failed');
    const el = turn(
      'outcome',
      `${e.mode === 'scatter' ? 'scatter' : e.mode === 'fanout' ? 'same task to all' : 'consensus'}${e.round === 'challenge' ? tr(' · round 2 (challenge)', ' · runda 2 (osporavanje)') : e.round === 'break' ? tr(' · round 3 (breaking the agreement)', ' · runda 3 (pokušaj obaranja)') : ''} · ${tr(`${e.answered} of ${e.asked}`, `${e.answered} od ${e.asked}`)}`,
      '',
      e.answered === 0 ? 'failed' : 'done',
    );

    const missing = (e.results || []).filter((r) => !r.ok);
    const got = (e.results || []).filter((r) => r.ok);

    // Nothing was asked at all (an older Scatter whose plan failed): the report is
    // the only place the reason lives, and "0 of 0" alone reads as done.
    if (e.asked === 0 && e.report) {
      const why = document.createElement('div');
      why.className = 'fo-err';
      why.textContent = e.report;
      el.append(why);
    }

    if (missing.length) {
      const box = document.createElement('div');
      box.className = 'fo-missing';
      for (const m of missing) {
        const row = document.createElement('div');
        row.className = 'fo-err';
        // '-' is a scatter task no worker ever took: the reason says it all.
        // A retried attempt is not lost work -- another worker took the task.
        const which = m.task ? ` (task ${m.task.n})` : '';
        row.textContent = m.provider === '-'
          ? m.why
          : m.retried
            ? `${m.provider}${which} could not run it, handed to another worker — ${m.why}`
            : `${m.provider}${which} did not answer — ${m.why}`;
        box.append(row);
      }
      el.append(box);
    }

    for (const g of got) {
      const card = document.createElement('div');
      card.className = 'fo-answer';

      const head = document.createElement('div');
      head.className = 'fo-answer-head';
      const which = g.task ? ` · task ${g.task.n}: ${g.task.text}` : '';
      head.textContent = (g.branch ? `${g.provider} · ${g.branch}` : g.provider) + which;
      card.append(head);

      const body = document.createElement('div');
      body.className = 'fo-answer-body';
      body.textContent = g.report;
      card.append(body);

      if (g.status !== 'done') {
        const warn = document.createElement('div');
        warn.className = 'fo-hint fo-err';
        // An exhausted worker has NOT finished; presenting its partial answer
        // beside a finished one without saying so is the silent failure.
        warn.textContent = `stopped as "${g.status}" — this answer is incomplete`;
        card.append(warn);
      }
      el.append(card);
    }

    if (e.mode === 'fanout' || e.mode === 'scatter') el.append(compass(e));
  }

  /**
   * Where the run left things, and what to do about it.
   *
   * A parallel run ends with several directories holding work nobody has read.
   * Until now the closing line was "read the branches and merge the one you
   * want", which names no branch, no file and no command -- and measured on
   * run mu9fjk8v, 594 lines then sat unread for a week because the report
   * counted STEPS and the work was invisible.
   *
   * So this states the three things a compass has to: where the work is, what
   * is unfinished, and the single next action.
   */
  /**
   * The worker's step list, redrawn IN PLACE.
   *
   * One element per turn, updated each time the plan changes, rather than a
   * new block per update. A ten-step task sends the list ten times, and ten
   * copies scrolling past is how a list stops being read -- which defeats the
   * only thing it is for.
   *
   * ONE ELEMENT PER LANE, keyed by the element it lives in.
   *
   * A single shared element looks right until a fan-out: `onEvent` runs for
   * every worker, so the second worker's list would be drawn into the FIRST
   * worker's box, replacing it. The two would then overwrite each other for
   * the whole run -- one lane showing a list that flickers between two sets of
   * steps, the other showing none, and whichever worker emitted last owning
   * the result. A worker that left a step pending would have that evidence
   * overwritten by one that finished cleanly, which is the precise failure
   * this feature exists to make visible.
   */
  const planEls = new Map();
  /** The newest plan of the conversation itself (not a fan-out lane): what the plan card in the log shows. */
  let lastPlanSteps = null;

  /** One card per plan in the panel, keyed by worker ('' outside a fan-out). */
  const sideSlots = new Map();

  /**
   * Where a plan is drawn: its card in the panel, made on first use.
   *
   * The step list is not part of the conversation -- it is where the
   * conversation has GOT to -- so it is drawn BESIDE the log rather than in
   * it. Inline it appeared once, the turn went on above and below it, and the
   * thing being filled in was the first thing off the top of the screen.
   *
   * The card is REUSED: the next plan call from the same worker redraws its
   * own card instead of stacking another underneath, so the panel always
   * shows where things stand rather than a history of where they stood.
   *
   * Which side of the screen the panel occupies is left entirely to CSS -- a
   * column above 1440px, a strip above the log below it. Choosing here with
   * matchMedia was tried and rejected: a plan already drawn does not move, so
   * widening the window stranded it in the log and narrowing it hid it
   * outright.
   *
   * This picks an element and nothing else. `renderPlan` is still the only
   * reader of a step list, and the daemon is still the only thing that says
   * what the list contains -- the panel keeps no step state of its own.
   */
  function planHost(worker) {
    const key = worker === undefined || worker === null ? '' : String(worker);
    let slot = sideSlots.get(key);
    if (slot === undefined || !slot.isConnected) {
      slot = document.createElement('div');
      slot.className = 'fo-side-card';
      if (key !== '') {
        // In a fan-out the name is the only thing telling two identical step
        // lists apart. Outside one it would be a label over a single card.
        const who = document.createElement('div');
        who.className = 'fo-side-who';
        who.textContent = key;
        slot.append(who);
      }
      sideScroll.append(slot);
      sideSlots.set(key, slot);
    }
    // The panel itself is always on screen (see its markup): a plan only adds
    // a card under the phase. It holds the plan alone -- the merge queue is
    // in the rail.
    return slot;
  }

  /**
   * A run ended without finishing: every single-worker plan on screen says so
   * at its head, instead of standing as a list someone is still working
   * through. The steps themselves stay as the worker last set them.
   * `label` replaces "stopped (status)" for a run that did end done, but with
   * steps open -- "stopped" beside a done answer reads as a contradiction.
   */
  function closePlans(status, label) {
    const slot = sideSlots.get('');
    const head = slot?.querySelector('.fo-plan-head');
    if (!head || head.dataset['closed'] === 'yes') return;
    head.dataset['closed'] = 'yes';
    const progress = head.querySelector('[data-plan-progress]');
    if (progress) progress.textContent = `${label ?? `stopped (${status})`} · ${progress.textContent}`;
  }

  /** Forget every plan on screen -- the panel's cards and the boxes in them. */
  function clearPlans() {
    planEls.clear();
    lastPlanSteps = null;
    log.querySelectorAll('.fo-plan-card').forEach((n) => n.remove());
    sideSlots.clear();
    sideScroll.replaceChildren();
    forgetPlanDoc();
    // The panel itself stays: only what was in it goes, and its head goes
    // back to idle. A new question starts its phase straight after this
    // (phaseStart); a switch, a new session or a failed open leave it idle
    // until the session says otherwise.
    setPhase({ kind: 'idle' });
  }

  // ------------------------------------------------------------- the phase
  //
  // The head of the panel, and the reason the panel is always there (owner,
  // 2026-10-02): with the panel coming and going there was no habit of
  // looking at it, and while a task was being analysed nothing said so. A
  // wrong phase is worse than none, so every live phase has a way out that
  // does not depend on the event that normally ends it -- see phaseCheck.

  /** Whether the head says someone is working right now. */
  function phaseLive() {
    return phase.kind === 'analysing' || phase.kind === 'plan' || phase.kind === 'work' || phase.kind === 'system';
  }

  /** Now -- or, while a stored session is replayed, the time of the record being drawn. */
  function phaseNow() {
    const t = replaying && typeof replayAt === 'string' ? Date.parse(replayAt) : NaN;
    return Number.isFinite(t) ? t : Date.now();
  }

  /**
   * The ONE way the phase is replaced. A field not given goes back to its
   * default, so nothing from the phase before leaks into the next one.
   */
  function setPhase(next) {
    phase = { kind: 'idle', since: null, who: null, many: false, by: null, tone: null, why: null, stopping: false, soft: false, ...next };
    phaseTouched = phaseNow();
    paintPhase();
  }

  /** The same phase, with something learned about it. */
  function phaseSet(fields) {
    phase = { ...phase, ...fields };
    phaseTouched = phaseNow();
    paintPhase();
  }

  /** Who works on THIS session, by name (no model), or null when nothing has said. */
  function whoWorks() {
    const w = state.worker.get(state.sessionId);
    return w === undefined ? null : (w.label ?? w.id ?? null);
  }

  /**
   * A turn began. Someone is on it from this moment, before any plan exists.
   *
   * soft: the daemon's echo of a message this tab already started a phase
   * for, on the click -- it must not reset the clock. The worker is never
   * carried over: until THIS task's route names one, the name on the session
   * is the last task's, a guess that is wrong whenever the router picks
   * someone else.
   */
  function phaseStart(soft) {
    if (soft === true && phaseLive()) return;
    setPhase({ kind: 'analysing', since: phaseNow() });
  }

  /** The route, a fallback or the model that answered named who is on it. */
  function phaseWho() {
    // A fan-out's head names every worker; one lane's usage must not narrow it.
    if (!phaseLive() || phase.many) return;
    phaseSet({ who: whoWorks() });
  }

  /** Several workers at once: the head names them all. */
  function phaseMany(providers) {
    if (!phaseLive()) return;
    phaseSet({ many: true, who: Array.isArray(providers) && providers.length > 0 ? providers.join(', ') : null });
  }

  /** A plan came for the running task. */
  function phasePlan() {
    // A commit or a fix round keeps its own words: a plan written there is part of it.
    if (phase.kind === 'system' || phase.kind === 'plan') return;
    if (phaseLive()) return void phaseSet({ kind: 'plan' });
    // A plan with no start seen before it: a view drawn from the middle of a
    // long task, or a turn whose start this tab missed.
    setPhase({ kind: 'plan', who: whoWorks() });
  }

  /** The same task's follow-up: the auto-commit, or the supervisor's fix round. */
  function phaseSystem(by) {
    setPhase({ kind: 'system', by, since: phaseNow(), who: phase.who });
  }

  /**
   * A review-stage word moves the head (the box: settleReview; both read
   * reviewWord).
   *
   *   PASS still to be verified -> stays REVIEW until the test's word
   *   FIX / VERIFY FAILED       -> stays REVIEW, marked sent back; the fix
   *                                round's own message takes the head
   *   accepting word            -> the end phaseEnd worked out for the outcome
   *                                (plan card, open-steps tone, its reason)
   *   anything else             -> ended, amber, saying why
   *
   * Also from an end a review gave: a fault after a PASS takes DONE back.
   */
  function phaseReviewed(e) {
    // The chain ended without the fix round a FIX promised (escalated): said
    // like a SKIPPED after a FIX, never as done.
    if (e.stage === 'escalated' && phaseReviewing() && phase.sentBack === true) {
      reviewAfter = null;
      return void setPhase({ kind: 'ended', tone: 'warn', why: reviewWord({ verdict: 'SKIPPED' }, true).said, who: phase.who, fromReview: true });
    }
    if (e.stage !== 'review') return;
    const inReview = phaseReviewing();
    const afterReview = phase.kind === 'ended' && phase.fromReview === true;
    if (!inReview && !afterReview) return;
    const w = reviewWord(e, phase.sentBack === true);
    if (!w.final) return void (inReview ? phaseSet({ verifying: true }) : undefined);
    if (w.sentBack) {
      reviewAfter = null;
      return void (inReview ? phaseSet({ sentBack: true }) : setPhase({ kind: 'system', by: 'review', since: phaseNow(), who: phase.who, sentBack: true }));
    }
    const after = reviewAfter;
    reviewAfter = null;
    if (w.accepted && inReview && after !== null) {
      if (after.planned && lastPlanSteps !== null) drawPlanCard(lastPlanSteps);
      return void setPhase({ ...after.end, by: after.end.by === 'auto-commit' ? 'auto-commit' : null, fromReview: true, why: after.planned ? after.end.why : `${w.said} — ${after.end.why}` });
    }
    setPhase({ kind: 'ended', tone: w.accepted ? 'ok' : 'warn', why: w.said, who: phase.who, fromReview: true });
  }

  /** The head says a supervisor's review (or its independent test) is running. */
  function phaseReviewing() {
    return phase.kind === 'system' && phase.by === 'review';
  }

  /** Stop was pressed: the turn is ending, not ended. */
  function phaseStopping() {
    if (phaseLive()) phaseSet({ stopping: true });
  }

  /** An end with no outcome to read it from: a refused send, a fan-out, a turn that went quiet. */
  function phaseFinish(tone, why, soft) {
    setPhase({ kind: 'ended', tone, why, who: phase.who, by: phase.kind === 'system' ? phase.by : null, soft: soft === true });
  }

  /**
   * How a turn ended, from its outcome. Live and replay both call this, so a
   * reopened session says the same as the tab that watched it end.
   */
  function phaseEnd(e) {
    // A lane's own end is not the run's: a fan-out ends on fanout-done.
    if (laneFor(e.provider) !== null) return;
    // A merge that did not run is a note about the branch AFTER the work
    // ended; how the work ended stays on screen.
    if (e.provider === 'auto-merge') return;
    // A question stays the head after a note that its loose files were not
    // committed: what the owner must do next is answer it.
    if (e.status === 'auto-commit-skipped' && phase.kind === 'ended' && phase.tone === 'wait') return;
    // A rejected review waits on the owner too: the page offers three ways on, and choosing is theirs.
    const waits = e.asked === true || String(e.report ?? '').startsWith(ASK_MARK) || Boolean(e.pending) || Boolean(e.proposal) || e.status === 'review' || (e.status === 'rejected' && !rejectionGoesOn());
    const open = Array.isArray(e.openSteps) ? e.openSteps.length : 0;
    // In plan mode a finished turn is a plan nobody has said yes to yet.
    const planned = !waits && e.status === 'done' && open === 0 && state.planOnly === true;
    const tone = waits || planned ? 'wait'
      : e.status === 'done' ? (open > 0 ? 'warn' : 'ok')
        : e.status === 'accepted' || e.status === 'merge-landed' ? 'ok'
          : e.status === 'stopped' ? 'stopped'
            : e.status === 'auto-commit-skipped' || e.status === 'fix-skipped' ? 'warn'
              : 'bad';
    const end = {
      kind: 'ended',
      tone,
      why: planned ? 'the plan is ready — waiting for your decision (plan mode is on)' : stopReason(e),
      who: phase.who ?? (typeof e.provider === 'string' && !NOT_A_WORKER.has(e.provider) ? e.provider : null),
      by: phase.kind === 'system' ? phase.by : e.provider === 'auto-commit' ? 'auto-commit' : null,
    };
    // A "done" the supervisor has yet to read is not the end: the head says
    // the review is running, and the end worked out here -- the plan card, the
    // open-steps tone, the reason -- waits for an accepting word
    // (phaseReviewed). Worked out NOW, from this outcome, not again later.
    if (e.reviewDue === true && e.status === 'done') {
      reviewAfter = { end, planned };
      return void setPhase({ kind: 'system', by: 'review', since: phaseNow(), who: phase.who });
    }
    reviewAfter = null;
    if (planned && lastPlanSteps !== null) drawPlanCard(lastPlanSteps);
    setPhase(end);
  }

  /** The end a held "done" will have once the supervisor accepts it (phaseEnd). */
  let reviewAfter = null;

  /**
   * The plan as its own card at the foot of the conversation (owner,
   * 2026-10-12: a plan buried in the answer's prose is easy to miss). Drawn
   * once a plan-mode turn ends; it holds the steps, a way to open the plan as
   * a page, and the accept button. One at a time: a newer plan replaces it.
   */
  function drawPlanCard(steps) {
    // Whether the reader was at the tail, read before anything moves: the card
    // is brought into view only then -- the rule every turn follows (see
    // `turn`). It used to scroll itself into view unconditionally, and a reader
    // up the log was pulled down to the card the moment the plan arrived.
    const stick = !replaying && atBottom();
    log.querySelectorAll('.fo-plan-card').forEach((n) => n.remove());
    const card = document.createElement('section');
    card.className = 'fo-plan-card';
    card.setAttribute('aria-label', 'Proposed plan');
    const head = document.createElement('div');
    head.className = 'fo-plan-card-head';
    head.textContent = tr(`Plan · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`, `Plan · ${steps.length} ${steps.length === 1 ? 'korak' : 'koraka'}`);
    // The template's header chip: a proposed plan waits for the owner.
    card.dataset['chip'] = tr('Waiting for approval', 'Čeka odobrenje');
    const list = document.createElement('ol');
    list.className = 'fo-plan-card-list';
    for (const s of steps) {
      const li = document.createElement('li');
      const t = document.createElement('span');
      t.className = 'fo-plan-card-text';
      t.textContent = s.text;
      li.append(t);
      if (s.note) {
        const n = document.createElement('span');
        n.className = 'fo-plan-card-note';
        n.textContent = s.note;
        li.append(n);
      }
      list.append(li);
    }
    const bar = document.createElement('div');
    bar.className = 'fo-plan-card-actions';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'fo-side-link';
    open.textContent = tr('Open plan', 'Otvori plan');
    open.onclick = () => void openPlanDoc(false);
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = 'fo-side-accept';
    accept.textContent = tr('Accept plan', 'Prihvati plan');
    accept.onclick = () => planAcceptBtn.onclick();
    bar.append(open, accept);
    card.append(head, list, bar);
    log.append(card);
    if (stick) pinLog();
  }

  /**
   * The status poll's word on a head that still says someone is working.
   *
   * A turn whose end never reached this tab -- a dropped stream, a daemon
   * that died mid-turn -- would otherwise say "analysing" for ever. Ended
   * only when the daemon does not list the session as running, this tab is
   * not mid-send, AND nothing live was heard for three seconds before the
   * poll was asked: the answer to a poll asked just before a turn was
   * claimed must not end the turn begun meanwhile. Soft: the next sign of
   * work takes it back (onEvent), and so does a later poll that lists the
   * session as running.
   */
  function phaseCheck(sendingHere, askedAt) {
    const runs = state.sessionId !== null && state.running.has(state.sessionId);
    // An end this tab only inferred -- a refused send, a quiet poll -- that a
    // poll asked AFTER it contradicts: the daemon is running the session after
    // all, so the head says so instead of "stopped" over work that goes on.
    if (phase.kind === 'ended' && phase.soft === true && runs && askedAt > phaseTouched) {
      return void setPhase({ kind: 'work', who: whoWorks() });
    }
    if (!phaseLive() || sendingHere === true) return;
    if (runs) return;
    if (!(askedAt - phaseTouched >= 3000)) return;
    // An answer held for a review that never came (the daemon stopped between
    // the outcome and the verdict) is not left saying "waiting" for ever.
    abandonReview();
    phaseFinish('unknown', 'no longer working, and the end of the turn never reached this window — reopen the session for the exact outcome', true);
  }

  /** The head, from the phase. English, like the rest of the chrome. */
  function paintPhase() {
    const k = phase.kind;
    const who = phase.who;
    const many = phase.many === true;
    let label;
    let main;
    let why = '';
    if (k === 'loading') {
      label = 'LOADING';
      main = 'Opening the session…';
    } else if (k === 'analysing') {
      label = 'ANALYSING';
      main = who === null ? 'Senka is choosing who works' : `${who} ${many ? 'are analysing' : 'is analysing'} the task`;
      why = 'no plan yet';
    } else if (k === 'plan') {
      label = 'ON PLAN';
      main = who === null ? 'Working to the plan' : `${who} ${many ? 'are working' : 'is working'} to the plan`;
    } else if (k === 'work') {
      label = 'WORKING';
      main = who === null ? 'Working' : `${who} ${many ? 'are working' : 'is working'}`;
    } else if (k === 'system') {
      label = phase.by === 'auto-commit' ? 'COMMIT' : phase.by === 'review' ? 'REVIEW' : 'FIX';
      main = phase.by === 'auto-commit' ? 'Committing the finished work'
        : phase.by !== 'review' ? 'Fix round after review'
          : phase.sentBack === true ? 'Sent back by the supervisor'
            : phase.verifying === true ? 'An independent test is checking the work'
              : 'The supervisor is reading the work';
      why = phase.by !== 'review' ? who ?? '' : phase.sentBack === true ? 'not accepted — a fix round follows' : 'not accepted yet';
    } else if (k === 'ended') {
      const t = phase.tone;
      label = t === 'ok' ? 'DONE' : t === 'wait' ? 'WAITING FOR YOU' : t === 'warn' ? 'CHECK' : t === 'stopped' ? 'STOPPED' : t === 'unknown' ? 'NOT RUNNING' : 'HALTED';
      main = phase.by === 'auto-commit' ? 'Commit of the finished work' : who ?? 'Last turn';
      why = phase.why ?? '';
    } else {
      label = 'IDLE';
      main = 'Nothing running';
      why = state.sessionId === null ? 'send a task — you will see here who is working and how far they got' : 'waiting for your message';
    }
    const live = phaseLive();
    if (live && phase.stopping === true) why = 'stopping…';
    sidePhase.dataset['phase'] = k;
    sidePhase.dataset['tone'] = live ? 'live' : k === 'ended' ? (phase.tone ?? 'bad') : 'idle';
    sidePhaseLabel.textContent = label;
    sidePhaseMain.textContent = main;
    sidePhaseWhy.textContent = why;
    sidePhase.title = [label, main, why].filter((s) => s !== '').join(' · ');
    paintPhaseClock();
    const tick = live && phase.since !== null;
    if (tick && phaseClock === 0) phaseClock = setInterval(paintPhaseClock, 1000);
    else if (!tick && phaseClock !== 0) {
      clearInterval(phaseClock);
      phaseClock = 0;
    }
  }

  /** How long the live phase's task has been going; nothing once it is not live. */
  function paintPhaseClock() {
    const on = phaseLive() && phase.since !== null;
    const span = on ? shortSpan(Math.max(0, Date.now() - phase.since)) : '';
    sidePhaseClock.textContent = span === '' ? '' : sidePhaseWhy.textContent === '' ? span : ` · ${span}`;
  }

  /**
   * Call ids belonging to `plan`, so its answer can be suppressed by identity.
   *
   * Cleared with the plans themselves. Unbounded it would hold one short
   * string per plan call for the life of the tab, which is nothing -- but a
   * set that is never cleared is also a set nobody can reason about.
   */
  const planCalls = new Set();

  /** Call ids belonging to `done`, so its result joins the card without taking the answer in. */
  const doneCalls = new Set();

  /**
   * Call ids belonging to `publish_page`: a successful answer looks the page
   * list up again, so "Open page" appears while the session is still open. A
   * replay does not need it -- finishOpen looks the list up after the replay.
   * Each id is dropped once its answer arrives.
   */
  const pageCalls = new Set();

  /**
   * The last prose turn this conversation drew live, so the outcome can take
   * it back when its report is the same words. See `renderOutcome`.
   */
  let lastProse = null;
  /** Chat's answer while it streams ('delta' events); never stored, gone once the real text arrives. */
  let chatDraft = null;
  const dropDraft = () => {
    chatDraft?.remove();
    chatDraft = null;
  };

  /** The side question being answered now, as drawn when it was sent. */
  let asideOpen = null;
  /**
   * The box of one side question: the words asked, then the answer. NOT turn('user'):
   * that starts a new task -- it clears the running turn's plan and its card -- and
   * not .fo-assistant, which the next tool step folds into the work card.
   */
  function asideBox(question) {
    if (!replaying && asideOpen !== null && asideOpen.isConnected && asideOpen.dataset['question'] === question) return asideOpen;
    empty?.remove();
    empty = null;
    const stick = !replaying && atBottom();
    const el = document.createElement('div');
    el.className = 'fo-turn fo-side-chat';
    el.dataset['question'] = question;
    const asked = document.createElement('div');
    asked.className = 'fo-bubble fo-side-asked';
    asked.textContent = question;
    const who = document.createElement('div');
    who.className = 'fo-who';
    const words = document.createElement('div');
    words.className = 'fo-bubble fo-aside';
    words.textContent = '…';
    el.append(asked, who, words);
    const dots = log.querySelector(':scope > [data-working]');
    if (dots) log.insertBefore(el, dots);
    else log.append(el);
    if (!replaying) asideOpen = el;
    if (stick) pinLog();
    return el;
  }
  function settleAside(el, who, answer, failed) {
    el.querySelector('.fo-who').textContent = who;
    const words = el.querySelector('.fo-aside');
    words.classList.toggle('fo-err', failed);
    words.replaceChildren();
    renderText(words, answer);
  }

  function renderPlan(steps, into) {
    const list = Array.isArray(steps) ? steps : [];
    if (list.length === 0) {
      // `parse` guarantees at least one step, so an empty list means a stored
      // record is corrupt or truncated. Returning quietly would leave NO trace
      // of the call at all -- its tool and result lines are both suppressed
      // below, so the turn would read as one where the model never planned.
      turn('trace', '', 'a plan record arrived with no steps (the stored record may be truncated)', 'fo-err');
      return;
    }

    const host = into ?? log;
    // The plan card (drawPlanCard) draws the single worker's plan. Every plan
    // is drawn into the side panel's card (planHost), never with `into` null,
    // so the old `into === null` test never held and the card -- with its
    // "Open plan" button -- was never drawn (measured 2026-10-13 in a real
    // Electron window: a finished plan-mode turn showed no card).
    if (into === null || into === undefined || into === sideSlots.get('')) lastPlanSteps = list;
    const held = planEls.get(host);
    const fresh = held === undefined || !held.isConnected;
    const box = fresh ? document.createElement('div') : held;
    box.className = 'fo-plan';
    box.replaceChildren();

    const done = list.filter((s) => s.state === 'done').length;

    const head = document.createElement('div');
    head.className = 'fo-plan-head';
    const progress = document.createElement('span');
    progress.dataset['planProgress'] = '';
    progress.textContent = `${done} of ${list.length} done`;
    const report = document.createElement('button');
    report.type = 'button';
    report.className = 'fo-plan-report';
    report.dataset['planReport'] = '';
    report.textContent = 'Report';
    report.title = 'Open report';
    report.hidden = !(planDocShare !== null && planDocIsReport && planDocSession === state.sessionId);
    report.onclick = () => void openPlanDoc(false);
    head.append(progress, report);
    box.append(head);

    for (const s of list) {
      const row = document.createElement('div');
      row.className = `fo-plan-row fo-plan-${s.state}`;

      const mark = document.createElement('span');
      mark.className = 'fo-plan-mark';
      // Three marks for three states, and a running step is the only one that
      // moves: a list where nothing moves reads as a list nobody is working
      // through.
      mark.textContent = s.state === 'done' ? '✓' : s.state === 'running' ? '▸' : '·';
      mark.setAttribute('aria-hidden', 'true');

      const text = document.createElement('span');
      text.className = 'fo-plan-text';
      text.textContent = s.text;

      row.append(mark, text);

      if (s.note) {
        const note = document.createElement('span');
        note.className = 'fo-plan-note';
        note.textContent = s.note;
        row.append(note);
      }

      // Announced to a screen reader as a list of states, not as three
      // punctuation marks -- the mark itself is hidden above.
      row.setAttribute('aria-label', `${s.state}: ${s.text}${s.note ? `, ${s.note}` : ''}`);
      // The compact panel cuts the step to one line; the whole of it on hover.
      row.title = s.note ? `${s.text}\n${s.note}` : s.text;
      box.append(row);
    }

    if (fresh) {
      host.append(box);
      planEls.set(host, box);
      // Instant, not smooth: `box` can land directly inside `.fo-log`
      // (`host = into ?? log`), which scrolls smoothly for the reader (CSS),
      // and a smooth scroll composed over turns laid out at their estimated
      // height (`content-visibility: auto`) never lands -- see `pinLog`
      // above. A plan box appearing mid-work is exactly this case: the
      // scroll silently does nothing, and the reader wheeling up and down
      // afterward is fighting the browser's own scroll anchoring against a
      // scrollTop that was never actually moved.
      if (!replaying) box.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    }
  }

  function compass(e) {
    const box = document.createElement('div');
    box.className = 'fo-compass';

    /**
     * One shape, read from two.
     *
     * A live result nests the measurement under `work`; a replayed record
     * stores it flat, because JSONL keeps a number rather than a file list.
     * Normalising once here is what lets everything below read one shape --
     * and the alternative, teaching each reader both, is how one of them ends
     * up handling only the shape its author happened to test.
     */
    const all = (e.results ?? []).map((r) => ({
      provider: r.provider,
      branch: r.branch,
      added: r.work?.added ?? r.added ?? 0,
      files: r.work?.files?.length ?? r.fileCount ?? 0,
      committed: r.work?.committed ?? r.committed ?? 0,
      uncommitted: (r.work?.uncommitted ?? r.uncommitted) === true,
    }));
    const wrote = all.filter((r) => r.files > 0);
    const lines = wrote.reduce((n, r) => n + r.added, 0);
    const loose = wrote.filter((r) => r.uncommitted && !r.committed);

    const say = (label, text, cls) => compassRow(box, label, text, cls);

    if (wrote.length === 0) {
      say('WHERE', 'nobody wrote anything');
      say('NEXT', 'nothing to review');
      return box;
    }

    say('WHERE', `${wrote.length} of ${all.length} workers wrote ${enCount(lines, 'line', 'lines')}`);
    // Uncommitted work is the thing that disappears. Naming the count and the
    // branches is what makes it recoverable a week later.
    say(
      'OPEN',
      loose.length === 0
        ? 'everything is committed'
        : `uncommitted work in ${enCount(loose.length, 'worktree', 'worktrees')}: ${loose.map((r) => r.provider).join(', ')}`,
      loose.length > 0 ? 'fo-warn' : '',
    );

    // The biggest piece of work first: it is the one most worth reading, and
    // on mu9fjk8v it was the one reported as "exhausted".
    const biggest = [...wrote].sort((a, b) => (b.added ?? 0) - (a.added ?? 0))[0];
    say('NEXT', `review ${biggest.provider} (${enCount(biggest.added, 'line', 'lines')}), then decide what goes on the branch`);

    const acts = document.createElement('div');
    acts.className = 'fo-compass-acts';
    for (const r of wrote) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn';
      b.textContent = `${r.provider} · ${enCount(r.added, 'line', 'lines')}`;
      b.title = r.branch ? `Show what ${r.provider} changed on ${r.branch}` : `Show what ${r.provider} changed`;
      b.onclick = () => void showWork(r, b);
      acts.append(b);
    }
    box.append(acts);
    return box;
  }

  /**
   * What one worker changed, fetched when asked for.
   *
   * Not rendered up front: five diffs at once is the wall of text this panel
   * exists to avoid, and the daemon would have to read five worktrees to draw
   * a screen nobody has looked at yet.
   */
  async function showWork(r, btn) {
    /**
     * The panel goes AFTER the button row, not after the button.
     *
     * `.fo-compass-acts` is a flex row: a panel inserted between two buttons
     * becomes a third flex item and lands beside them, squeezed to nothing.
     * Measured -- the panel was in the DOM, sized 0, and read as "the button
     * does nothing". Anchoring it to the row puts it on its own line.
     */
    const row = btn.parentElement;
    const existing = row.nextElementSibling?.classList?.contains('fo-work')
      ? row.nextElementSibling
      : null;

    // A second click on the SAME worker closes it; on a different worker it
    // replaces the panel, rather than stacking five of them.
    if (existing !== null) {
      const same = existing.dataset['for'] === r.provider;
      existing.remove();
      if (same) return;
    }

    btn.disabled = true;
    try {
      /**
       * `host.api` THROWS on any non-2xx, so this needs a catch of its own.
       *
       * Measured: without one the rejection escaped, `finally` re-enabled the
       * button, and the click produced nothing at all -- no panel, no message,
       * no clue. A silent button is worse than an error, because it reads as
       * a feature that does not exist.
       */
      let d;
      try {
        d = await host.api(
          `/api/work?branch=${encodeURIComponent(r.branch ?? '')}&session=${encodeURIComponent(state.sessionId ?? '')}`,
        );
      } catch (err) {
        d = { ok: false, error: String(err?.message ?? err) };
      }

      const box = document.createElement('div');
      box.className = 'fo-work';
      box.dataset['for'] = r.provider;

      if (!d?.ok) {
        // Said rather than left blank: an empty panel reads as "no changes",
        // which is the opposite of what a failed lookup means.
        box.className = 'fo-work fo-err';
        box.textContent = d?.error ?? 'could not read that worktree';
      } else {
        for (const f of d.files ?? []) {
          const row = document.createElement('div');
          row.className = 'fo-work-row';
          const n = document.createElement('span');
          n.className = 'fo-work-path';
          n.textContent = f.path;
          const c = document.createElement('span');
          c.className = 'fo-work-count';
          c.textContent = f.isNew ? `new, ${f.added}` : `+${f.added} −${f.removed}`;
          row.append(n, c);
          box.append(row);
        }
      }
      row.after(box);
    } finally {
      btn.disabled = false;
    }
  }

  /** Live and replay share one "Gde je rad" line per conversation, at the latest measurement. */
  function drawBranchState(r) {
    log.querySelector('.fo-branch-state')?.remove();
    const el = document.createElement('div');
    el.className = 'fo-branch-state';
    el.dataset['state'] = String(r.state ?? '');
    if (r.partial === true) el.dataset['partial'] = '1';
    const t = new Date(r.at);
    const when = Number.isFinite(t.getTime()) ? ` (izmereno ${t.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })})` : '';
    el.textContent = `Gde je rad${when}: ${String(r.text ?? '')}`;
    log.append(el);
  }

  /**
   * What a user record shows: `shown` (a Copilot turn's own words) when the daemon stored it.
   * A Copilot record written before `shown` existed ends with the brief's own last block,
   * "Message:" after the generator state (copilot-bridge.ts copilotMessage), so it is cut there.
   */
  function shownText(r) {
    if (typeof r.shown === 'string') return r.shown;
    const text = String(r.text ?? '');
    const copilot = state.sessions.some((s) => s.id === state.sessionId && s.copilot === true);
    const stateAt = copilot ? text.indexOf('\nCurrent generator state (JSON):\n') : -1;
    const msgAt = stateAt < 0 ? -1 : text.indexOf('\n\nMessage:\n', stateAt);
    return msgAt < 0 ? text : text.slice(msgAt + '\n\nMessage:\n'.length);
  }

  /** The one line a system turn's instruction becomes inside the task's card. */
  function systemLine(by, text) {
    if (by === 'auto-commit') return 'auto-commit — committing this work';
    const first = String(text ?? '').split('\n').find((l) => l.trim() !== '') ?? '';
    return `${by} — ${first.slice(0, 240)}`;
  }

  /**
   * A Copilot answer is a JSON envelope ({reply, summary, actions, followUps}).
   * Shown raw it is a wall of braces; this turns it into the reply, then the
   * changes it made and the next steps as lists. Any other text passes through.
   */
  function copilotEnvelopeText(text) {
    const fence = text.match(/```json\s*([\s\S]*?)```\s*$/);
    const at = text.lastIndexOf('{"reply"');
    const raw = fence !== null ? fence[1] : at >= 0 ? text.slice(at).replace(/```\s*$/, '') : '';
    if (raw.trim() === '') return text;
    let o;
    try { o = JSON.parse(raw); } catch { return text; }
    if (o === null || typeof o !== 'object' || typeof o.reply !== 'string' || o.reply === '') return text;
    const lead = text.slice(0, fence !== null ? fence.index : at).trim();
    const parts = [lead, o.reply.trim()];
    const bullet = (a) => {
      const what = typeof a?.text === 'string' ? `: ${a.text}` : typeof a?.name === 'string' ? `: ${a.name}` : '';
      return `- \`${String(a?.type ?? 'action')}\`${what}`;
    };
    if (Array.isArray(o.actions) && o.actions.length > 0) parts.push(`**Changes made**\n${o.actions.map(bullet).join('\n')}`);
    const next = Array.isArray(o.followUps) ? o.followUps.filter((f) => typeof f === 'string') : [];
    if (next.length > 0) parts.push(`**Next steps**\n${next.map((f) => `- ${f}`).join('\n')}`);
    return parts.filter((p) => p !== '').join('\n\n');
  }

  /**
   * Under a Copilot answer: the images and reference videos the question carried,
   * copied from the last user message, each tagged (#image1, #video1) as the
   * answer's text names them.
   */
  function copilotShots(el) {
    const users = log.querySelectorAll('.fo-user');
    const strip = users[users.length - 1]?.querySelector('.fo-shots');
    const bubble = el?.querySelector('.fo-bubble');
    if (!strip || !bubble) return;
    const box = document.createElement('div');
    box.className = 'fo-shots fo-copilot-shots';
    let images = 0;
    let videos = 0;
    // Each copy fetches its own bytes: cloning the original copied an empty src on a
    // replay (the blob is still in flight) and dropped the click handler.
    const copies = [];
    for (const c of strip.children) {
      const fig = document.createElement('figure');
      fig.className = 'fo-shot-tagged';
      const cap = document.createElement('figcaption');
      cap.textContent = c.tagName === 'VIDEO' ? `#video${++videos}` : `#image${++images}`;
      const copy = document.createElement(c.tagName === 'VIDEO' ? 'video' : 'img');
      copy.className = c.className;
      copy.title = c.title;
      if (copy.tagName === 'VIDEO') {
        copy.muted = true;
        copy.playsInline = true;
        copy.preload = 'metadata';
      } else {
        copy.alt = c.alt;
        copy.loading = 'lazy';
      }
      showShot(copy, c.dataset['shot'] ?? '');
      copies.push(copy);
      fig.append(copy, cap);
      box.append(fig);
    }
    for (const [i, a] of copies.entries()) {
      viewable(a, () => openViewer(copies.map((s) => ({ src: s.src, name: s.title, kind: s.tagName === 'VIDEO' ? 'video' : 'image' })), i));
    }
    bubble.append(box);
  }

  /**
   * The ONE answer of a task, drawn at the end.
   *
   * Everything the task wrote before it -- narration, fallback models' prose,
   * an answer a fix round replaced -- goes into the task's card first, so the
   * log reads: question, one work card, one answer with its compass
   * (owner, 2026-09-28). The words come from the report; when the model's own
   * last prose carries the substance and the report is only a short sign-off,
   * both are kept, prose first, so the answer is never a bare "done".
   */
  function drawAnswer(label, report, status, prose, streamed, outcome) {
    const said = prose !== null && prose !== undefined ? (proseText.get(prose) ?? '') : '';
    let text = typeof report === 'string' ? report : '';
    // A question is recognised FIRST, from the report alone, and never has
    // prose merged into it: the card is the question, the prose was work.
    const asked = text.startsWith(ASK_MARK);
    if (asked) text = text.slice(ASK_MARK.length).trimStart();
    // The form is for the window; a `done` answer carries it at its end (owner-tools.ts withQuestionForm).
    text = text.replace(/\s*<!-- senka:form [\s\S]*? -->\s*/, '\n\n').trim();
    // Guarded: the answer tests run drawAnswer() alone, without its sibling helpers.
    const plainText = text;
    if (typeof copilotEnvelopeText === 'function') text = copilotEnvelopeText(text);
    const isEnvelope = text !== plainText;
    if (prose && !asked) {
      if (streamed === true || text.trim() === '') {
        if (text.trim() === '') text = said;
        prose.remove();
      } else if (said.trim() !== '' && text.length < 200 && said.length > text.length && !said.includes(text.trim())) {
        text = `${said}\n\n${text}`;
        prose.remove();
      } else if (said.trim() !== '' && said.includes(text.trim())) {
        text = said;
        prose.remove();
      }
    }
    const card = taskCard(log);
    if (card !== null) {
      foldIntoCard(card);
      // The answer this one REPLACES -- only when this one is a real answer
      // (done, or the owner's question). A failure is drawn under the good
      // answer instead, so the owner still has it.
      if (status === 'done' || asked) {
        const body = card.querySelector('.fo-work-body');
        for (const old of questionAnswers()) {
          old.classList.add('fo-folded');
          for (const c of old.querySelectorAll('.fo-flow, .fo-compass')) c.remove();
          body.append(old);
        }
      }
    }
    const production = outcome !== undefined && isProductionOutcome(outcome);
    const row = production ? log.querySelector('[data-prod-line]') : null;
    const el = turn('outcome', asked ? 'question for you' : label, text, `${status}${asked ? ' fo-ask' : ''}`, null, null, false, row);
    if (production) el.dataset.prodLine = '';
    if (production && status === 'merge-landed') {
      const scope = document.createElement('p');
      scope.className = 'fo-hint';
      scope.dataset.shipScope = '';
      showShipScope(scope);
      el.append(scope);
    }
    if (isEnvelope && typeof copilotShots === 'function') copilotShots(el);
    // Guarded: the answer tests run drawAnswer() alone, without the window.
    if ((status === 'done' || asked) && typeof attachAskForm === 'function') attachAskForm(el, report);
    return el;
  }

  /**
   * The question window. The turn has already ENDED on the question (ask_owner
   * returns, or the model's last words asked), so nothing runs on until the
   * owner sends -- the answers are the next message, like a typed reply, which
   * is why a restart or another model loses nothing.
   */
  let askOpen = null;
  function attachAskForm(el, report) {
    const form = askForm(report);
    if (form === null || el === null || el === undefined) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fo-btn fo-primary fo-ask-open';
    btn.dataset['askForm'] = '';
    btn.textContent = form.questions.length > 1 ? `Answer ${form.questions.length} questions` : 'Answer';
    btn.onclick = () => openAskForm(form, btn);
    btn.__askForm = form;
    el.append(btn);
    if (!replaying) openAskForm(form, btn);
  }

  /** The last question in the log with no message of the owner's after it. */
  function reopenUnansweredAsk() {
    const btns = log.querySelectorAll('[data-ask-form]:not(:disabled)');
    const btn = btns[btns.length - 1];
    if (btn === undefined || btn.closest('.fo-folded') !== null) return;
    const users = log.querySelectorAll('.fo-user');
    const lastUser = users[users.length - 1];
    if (lastUser !== undefined && (btn.compareDocumentPosition(lastUser) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return;
    if (state.sessionId !== null && state.running?.has?.(state.sessionId)) return;
    openAskForm(btn.__askForm, btn);
  }

  function openAskForm(form, btn) {
    askOpen?.remove();
    const answers = {};
    let at = 0;
    const wrap = document.createElement('div');
    wrap.className = 'fo-askform';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Senka asks');
    const box = document.createElement('div');
    box.className = 'fo-askform-box';
    wrap.append(box);
    (root.querySelector('.fo-shell') ?? root).append(wrap);
    askOpen = wrap;
    const close = () => {
      wrap.remove();
      if (askOpen === wrap) askOpen = null;
    };
    wrap.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') close();
    });

    const draw = () => {
      const q = form.questions[at];
      const a = (answers[q.id] ??= { chosen: [], other: '' });
      box.replaceChildren();
      const head = document.createElement('div');
      head.className = 'fo-askform-head';
      head.textContent = form.questions.length > 1 ? `Senka asks · ${at + 1} of ${form.questions.length}` : 'Senka asks';
      const text = document.createElement('p');
      text.className = 'fo-askform-q';
      text.textContent = q.text;
      box.append(head, text);
      if (typeof form.note === 'string') {
        const note = document.createElement('div');
        note.className = 'fo-askform-hint';
        note.textContent = form.note;
        box.append(note);
      }
      if (q.multiSelect && q.options.length > 0) {
        const hint = document.createElement('div');
        hint.className = 'fo-askform-hint';
        hint.textContent = 'Tick every one that applies';
        box.append(hint);
      }
      const list = document.createElement('div');
      list.className = 'fo-askform-options';
      for (const o of q.options) {
        const row = document.createElement('label');
        row.className = 'fo-askform-option';
        const inp = document.createElement('input');
        inp.type = q.multiSelect ? 'checkbox' : 'radio';
        inp.name = `ask-${q.id}`;
        inp.checked = a.chosen.includes(o);
        inp.onchange = () => {
          if (q.multiSelect) a.chosen = inp.checked ? [...a.chosen, o] : a.chosen.filter((c) => c !== o);
          else a.chosen = inp.checked ? [o] : [];
          sync();
        };
        const span = document.createElement('span');
        span.textContent = o;
        row.append(inp, span);
        list.append(row);
      }
      box.append(list);
      let other = null;
      if (q.allowOther || q.options.length === 0) {
        other = document.createElement('textarea');
        other.className = 'fo-askform-other';
        other.rows = 2;
        other.placeholder = q.options.length > 0 ? 'Something else? Write it here' : 'Your answer';
        other.value = a.other;
        other.oninput = () => {
          a.other = other.value;
          sync();
        };
        other.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' && !ev.shiftKey && !next.disabled) {
            ev.preventDefault();
            next.click();
          }
        });
        box.append(other);
      }
      const bar = document.createElement('div');
      bar.className = 'fo-askform-bar';
      const later = document.createElement('button');
      later.type = 'button';
      later.className = 'fo-btn';
      later.textContent = 'Later';
      later.title = 'Close; the work keeps waiting for your answer';
      later.onclick = close;
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'fo-btn';
      back.textContent = 'Back';
      back.disabled = at === 0;
      back.onclick = () => {
        at--;
        draw();
      };
      const last = at === form.questions.length - 1;
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'fo-btn fo-primary';
      next.textContent = last ? 'Send answers' : 'Next';
      next.onclick = () => {
        if (!last) {
          at++;
          draw();
          return;
        }
        const msg = answerText(form, answers);
        if (msg === '') return;
        close();
        btn.disabled = true;
        btn.textContent = 'Answered';
        input.value = msg;
        void send();
      };
      const sync = () => {
        next.disabled = a.chosen.length === 0 && a.other.trim() === '';
      };
      sync();
      bar.append(later, back, next);
      box.append(bar);
      (box.querySelector('input') ?? other ?? next).focus();
    };
    draw();
  }

  /**
   * An answer the supervisor has yet to read is not the final answer.
   *
   * Owner, 2026-10-14: a supervised turn's "done" was drawn as the green final
   * box, the supervisor then sent the work back, and the green box stayed green
   * over a fix round that ran for another half hour under it -- "kako može da
   * mi da odgovor ako i dalje radi?". The daemon now says on the outcome that a
   * supervisor's word follows (`reviewDue`, session-state.ts reviewPlan); until
   * that word comes the box is amber and says it is waiting, and the word
   * decides its colour: PASS green, FIX amber and "sent back".
   */
  let reviewWait = null;

  /**
   * What one review-stage word means, for the answer box AND the head -- one
   * table, so the two can never tell different stories.
   *
   *   final     the review is over (false only for a PASS an independent test
   *             still has to confirm: the daemon marks it `verifying`)
   *   accepted  the work stands
   *   sentBack  a fix round follows (FIX, VERIFY FAILED)
   *
   * `sentBack` (the argument) is what the head remembers: a SKIPPED after a
   * FIX is "the fix round did not run", never "done".
   */
  function reviewWord(e, sentBack) {
    const v = e.verdict;
    if (v === 'PASS' && e.verifying === true) return { tone: 'review', said: 'accepted by the supervisor — an independent test is running', final: false, accepted: false, sentBack: false };
    if (v === 'PASS') return { tone: 'done', said: 'accepted by the supervisor', final: true, accepted: true, sentBack: false };
    if (v === 'VERIFIED') return { tone: 'done', said: 'accepted by the supervisor, verified by an independent test', final: true, accepted: true, sentBack: false };
    if (v === 'NOT VERIFIED') return { tone: 'done', said: 'accepted by the supervisor, not verified', final: true, accepted: true, sentBack: false };
    if (v === 'FIX') return { tone: 'review', said: 'sent back by the supervisor — not accepted, the work goes on', final: true, accepted: false, sentBack: true };
    if (v === 'VERIFY FAILED') return { tone: 'review', said: 'an independent test failed — not accepted, the work goes on', final: true, accepted: false, sentBack: true };
    if (v === 'SKIPPED') {
      return sentBack === true
        ? { tone: 'review', said: 'sent back by the supervisor — the fix round did not run, not accepted', final: true, accepted: false, sentBack: false }
        : { tone: 'done', said: 'not reviewed', final: true, accepted: true, sentBack: false };
    }
    if (v === 'NO CHANGES') return { tone: 'done', said: 'changed no files — nothing to review', final: true, accepted: true, sentBack: false };
    if (v === 'NEVER CAME') return { tone: 'review', said: 'the supervisor\'s review never came — not accepted', final: true, accepted: false, sentBack: false };
    if (v === 'OUT OF ROUNDS') return { tone: 'review', said: 'sent back by the supervisor — no fix rounds left, the choice is yours', final: true, accepted: false, sentBack: false };
    return { tone: 'review', said: 'the supervisor could not review it — not accepted', final: true, accepted: false, sentBack: false };
  }

  /** The box's colour and its label's tail, from one word. */
  function recolour(el, w) {
    const who = el.querySelector(':scope > .fo-who');
    const label = el.dataset['label'] ?? who?.textContent ?? '';
    el.classList.remove('done', 'review');
    el.classList.add(w.tone);
    el.dataset['label'] = label;
    if (who) who.textContent = `${label} · ${w.said}`;
  }

  /**
   * The answer the review chain is about, until the next turn begins
   * (abandonReview). Not looked up through questionAnswers(): a message sent
   * while the supervisor reads -- it joins the running turn -- draws a new
   * question boundary between the answer and the verdict, and a lookup bounded
   * by it found nothing and left the answer "waiting" for good.
   */
  let reviewSubject = null;

  function onScreen(el) {
    return el !== null && el.isConnected !== false ? el : null;
  }

  function holdForReview(el) {
    if (!el.classList.contains('done')) return;
    const who = el.querySelector(':scope > .fo-who');
    el.dataset['label'] = who?.textContent ?? '';
    el.classList.replace('done', 'review');
    if (who) who.textContent = `${el.dataset['label']} · waiting for the supervisor's review`;
    reviewWait = el;
    reviewSubject = el;
  }

  /** The supervisor's review-stage (or escalated) word recolours the answer it was about. */
  function settleReview(e) {
    if (e.stage !== 'review' && e.stage !== 'escalated') return;
    const held = onScreen(reviewWait);
    const subject = onScreen(reviewSubject);
    const sentBack = subject !== null && subject.dataset['sentBack'] === 'yes';
    // The chain ended without the fix round it promised: "the work goes on"
    // on the sent-back answer is no longer true.
    if (e.stage === 'escalated') {
      if (sentBack) settleSentBack(subject, reviewWord({ verdict: 'SKIPPED' }, true));
      return;
    }
    // A word that takes the green off reaches the answer even when none is
    // held: the independent test's verdict after a PASS, a fault after it, or
    // a FIX on a record written before `reviewDue` existed -- the newest
    // answer then, so an older session reads right on reopen too. A PASS or
    // SKIPPED with nothing held changes nothing, except a SKIPPED that ends a
    // sent-back chain.
    const later = e.verdict !== 'PASS' && e.verdict !== 'SKIPPED' && e.verdict !== 'NO CHANGES' && e.verdict !== 'NEVER CAME';
    let el = held;
    if (el === null && sentBack && e.verdict === 'SKIPPED') el = subject;
    if (el === null && later) el = subject ?? ([...questionAnswers()].reverse().find((n) => n.classList.contains('done') || n.classList.contains('review')) ?? null);
    const w = reviewWord(e, el !== null && el === subject && sentBack);
    // A PASS still to be verified keeps the answer held for the test's word.
    reviewWait = w.final ? null : held;
    if (el === null) return;
    recolour(el, w);
    if (w.sentBack) el.dataset['sentBack'] = 'yes';
    else delete el.dataset['sentBack'];
  }

  function settleSentBack(el, w) {
    recolour(el, w);
    delete el.dataset['sentBack'];
  }

  /**
   * The supervisor sent the work back for the last time: a `rejected` outcome
   * follows, and the sent-back answer stops promising a fix round.
   */
  function closeSentBack() {
    const subject = onScreen(reviewSubject);
    if (subject !== null && subject.dataset['sentBack'] === 'yes') settleSentBack(subject, reviewWord({ verdict: 'OUT OF ROUNDS' }, true));
  }

  /**
   * The held answer's review can no longer come: the daemon stopped running
   * the session (phaseCheck), or the next turn began. Settled with a terminal
   * word, never left "waiting" for ever -- and the head stops saying the
   * supervisor is reading. Not bounded by questionAnswers(): the new question
   * may already be on screen.
   */
  function abandonReview() {
    const el = onScreen(reviewWait);
    reviewWait = null;
    reviewSubject = null;
    const never = reviewWord({ verdict: 'NEVER CAME' }, false);
    if (el !== null) recolour(el, never);
    if (typeof phaseReviewing === 'function' && phaseReviewing()) phaseFinish('warn', never.said);
  }

  /** The answer boxes the current question already has (since the last user message). */
  function questionAnswers() {
    const out = [];
    for (let n = log.lastElementChild; n !== null && !n.classList.contains('fo-user'); n = n.previousElementSibling) {
      if (n.classList.contains('fo-outcome') && n.dataset.prodLine === undefined) out.unshift(n);
    }
    return out;
  }

  /**
   * A commit turn's outcome. A commit that worked is a line in the task's
   * card and a compass redrawn from what it measured. One that did NOT work
   * is said under the answer, where it is seen -- the work is still loose --
   * and a question it raised goes through as the question card.
   */
  function commitOutcome(e) {
    const report = String(e.report ?? '');
    // A merge or a ship that ends after the commit turn is its own news, not a commit that failed.
    if (report.startsWith(ASK_MARK) || e.provider === 'merge' || e.provider === 'auto-merge') return false;
    const answer = questionAnswers().pop() ?? null;
    foldSystemOutcome(e, e.status);
    if (e.status !== 'done') {
      const why = document.createElement('div');
      why.className = 'fo-hint fo-err';
      why.textContent = `auto-commit did not finish (${e.status}) — the work is not committed. ${report.split('\n').find((l) => l.trim() !== '') ?? ''}`.trim();
      if (answer !== null) answer.append(why);
      else log.append(why);
    }
    // The commit is a stop, and where it landed is the thing to see: the
    // compass behind the bar's mark is redrawn from what it measured.
    // An open draws only the tail (tailStart): the answer may lie above the cut.
    if (answer === null || e.work !== undefined) answerCompass(answer ?? log, e);
    return true;
  }

  /**
   * The compass of the answer `el`, placed behind the bar's compass mark ONLY.
   *
   * Every stop still gets one, whatever the worker wrote (owner, 2026-10-01):
   * no turn may stop without saying where it is, why it stopped, who worked
   * and what it cost -- and a worker's own 📍 block never replaces it.
   *
   * It no longer stands under the answer as well (owner, 2026-10-13): the
   * copy in the log took the conversation's room and scrolled away with it,
   * while the one behind the mark stays at the bottom, always the present.
   * `el` is kept so the callers still name the answer the compass is of.
   */
  /** The template's header chip and the tone of its left bar, live and replayed alike. */
  function paintChip(el, e) {
    const [tone, chipEn, chipSr] = outcomeChip(e, typeof e.report === 'string' && e.report.startsWith(ASK_MARK));
    el.dataset['tone'] = tone;
    el.dataset['chip'] = tr(chipEn, chipSr);
  }

  function answerCompass(el, e) {
    const box = turnCompass(e);
    // A Chat answer is only words: no Workflow strip (branch, development, main, live) under it.
    if (e.chat === true) return box;
    // Under the answer, folded to its route strip; a click opens the rows
    // (owner, 2026-12-05: "skupljen na traku puta, otvara se klikom").
    const flow = document.createElement('details');
    flow.className = 'fo-flow';
    const sum = document.createElement('summary');
    sum.className = 'fo-flow-sum';
    const kicker = document.createElement('span');
    kicker.className = 'fo-flow-kicker';
    kicker.textContent = tr('Workflow', 'Tok rada');
    const path = document.createElement('ol');
    path.className = 'fo-flow-path';
    path.dataset['flowPath'] = '';
    path.dataset['born'] = replaying ? '0' : String(branchSeq);
    for (const name of [tr('Branch', 'Grana'), 'Development', 'Main', tr('Live', 'Uživo')]) {
      const li = document.createElement('li');
      li.textContent = name;
      path.append(li);
    }
    sum.append(kicker, path);
    flow.append(sum, box);
    el.append(flow);
    return box;
  }

  /** A system turn's (auto-commit) outcome: one line in the task's card, not a second answer. */
  function foldSystemOutcome(e, status) {
    const first = String(e.report ?? '').split('\n').find((l) => l.trim() !== '') ?? '';
    turn('trace', '', `${e.provider} · ${status}${first ? ` — ${first.slice(0, 240)}` : ''}`, status === 'done' ? '' : 'fo-err', null, null, 'join');
  }

  /**
   * The answer as the chat shows it: the report, and under it the plan the
   * person asked for (done's `plan`, owner 2026-10-16) -- the same words the
   * Plan page shows alone. The same rule as withPlan in src/plan-doc.ts.
   */
  function withPlan(report, plan) {
    const r = typeof report === 'string' ? report : '';
    if (typeof plan !== 'string' || plan.trim() === '') return r;
    return r.trim() === '' ? plan : r + '\n\n' + plan;
  }

  /**
   * "Nije dobro -- preradi": fills the composer with a template and focuses it,
   * so the owner can dictate what is wrong from the phone (owner, 2026-10-16).
   * No new API: the message goes the way every message goes.
   */
  function addRedoButton(box) {
    const row = document.createElement('div');
    row.className = 'fo-actions';
    const b = document.createElement('button');
    b.className = 'fo-btn';
    b.textContent = tr('Not good — redo', 'Nije dobro — preradi');
    b.onclick = () => {
      const ta = document.querySelector('[data-input]');
      if (!ta) return;
      if (ta.value.trim() === '') ta.value = tr('Not good, redo it. What is wrong: ', 'Nije dobro, preradi. Šta ne valja: ');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    };
    row.append(b);
    box.append(row);
  }

  /**
   * "Ispravi ovo": the composer gets the chosen file's context -- what it is,
   * its address and the prompt that made it -- and the focus, the way the
   * redo button does it. The message goes the way every message goes.
   */
  function editMedia(m) {
    const ta = document.querySelector('[data-input]');
    if (!ta) return;
    const what = m.kind === 'video' ? tr('this video', 'ovaj video') : tr('this image', 'ovu sliku');
    const prompt = m.prompt ? `\n${tr('Its prompt was', 'Prompt je bio')}: "${m.prompt.length > 600 ? `${m.prompt.slice(0, 600)}…` : m.prompt}"` : '';
    const lead = `${tr('Change', 'Ispravi')} ${what}: ${m.url}${m.model ? ` (${m.model})` : ''}${prompt}\n${tr('What to change', 'Šta da promenim')}: `;
    ta.value = ta.value.trim() === '' ? lead : `${ta.value}\n\n${lead}`;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  /** Only what the gallery can draw: an https address and a known kind. Anything else is dropped. */
  function mediaList(media) {
    if (!Array.isArray(media)) return [];
    return media.filter((m) => m && typeof m.url === 'string' && /^https?:\/\/\S+$/.test(m.url) && MEDIA_LABEL[m.kind] !== undefined);
  }

  /** Every kind Media draws (media-links.ts MediaKind), as its badge reads. */
  const MEDIA_LABEL = {
    image: ['Image', 'Slika'], video: ['Video', 'Video'], audio: ['Audio', 'Zvuk'], file: ['File', 'Fajl'],
    model: ['3D model', '3D model'], page: ['Page', 'Stranica'], link: ['Link', 'Link'],
  };

  /**
   * A file, page or link in Media: a card that opens with one click -- a page in
   * Senka's side panel, everything else in a new tab -- and a sound that plays
   * in place. Pictures and video are tiles (appendMedia).
   */
  function mediaCard(m) {
    let host = '';
    let tail = '';
    try {
      const u = new URL(m.url);
      host = u.host;
      tail = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    } catch {}
    const card = document.createElement('div');
    card.className = 'fo-tile fo-card';
    card.setAttribute('role', 'listitem');
    const a = document.createElement('a');
    a.className = 'fo-card-open';
    a.href = m.url;
    a.target = '_blank';
    a.rel = 'noopener';
    if (m.kind === 'page') a.onclick = (ev) => { if (previewHost.open(m.url, m.title || tr('Page', 'Stranica'), 'page')) ev.preventDefault(); };
    const badge = document.createElement('span');
    badge.className = 'fo-card-kind';
    badge.textContent = tr(...MEDIA_LABEL[m.kind]);
    const name = document.createElement('span');
    name.className = 'fo-card-name';
    name.textContent = m.title || (m.kind === 'link' || m.kind === 'page' ? host : tail) || host;
    const where = document.createElement('span');
    // A page's card reads as the button it is (owner, 2026-11-29).
    where.className = m.kind === 'page' ? 'fo-card-go' : 'fo-card-host';
    where.textContent = m.kind === 'page' ? tr('Open page', 'Otvori stranicu') : m.kind === 'link' ? m.url.replace(/^https?:\/\//, '') : host;
    a.append(badge, name, where);
    card.append(a);
    if (m.kind === 'audio') {
      const au = document.createElement('audio');
      au.controls = true;
      au.preload = 'none';
      au.src = m.url;
      card.append(au);
    }
    return card;
  }

  /**
   * An MCP App stays inside an opaque iframe: its HTML cannot inspect Senka,
   * navigate the parent, open a popup or reach the network. The structured
   * result is available before its inline script starts and once more as a
   * same-frame message, which is enough for a compact table/filter/detail app.
   */
  function appendApps(box, apps) {
    if (!Array.isArray(apps)) return;
    for (const app of apps) {
      if (!app || typeof app.uri !== 'string' || !app.uri.startsWith('ui://') || typeof app.html !== 'string' || app.html.length > 262144) continue;
      let data;
      try {
        data = JSON.stringify(app.data).replace(/</g, '\\u003c');
      } catch {
        continue;
      }
      if (data.length > 262144) continue;
      const wrap = document.createElement('section');
      wrap.className = 'fo-mcp-app';
      const frame = document.createElement('iframe');
      frame.className = 'fo-mcp-app-frame';
      frame.title = 'Interactive MCP app';
      frame.sandbox = 'allow-scripts';
      frame.referrerPolicy = 'no-referrer';
      const doc = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; font-src data:">' +
        '<script>window.__SENKA_MCP_APP_DATA__=' + data + ';</script>' + app.html;
      frame.addEventListener('load', () => frame.contentWindow?.postMessage({ type: 'senka:mcp-app-result', data: app.data }, '*'));
      wrap.append(frame);
      box.append(wrap);
      // Opened once, when the card first comes into view (owner, 2026-12-03): no
      // srcdoc until then, so an answer below the fold runs nothing.
      const open = () => { if (!frame.srcdoc) frame.srcdoc = doc; };
      if (typeof IntersectionObserver !== 'function') { open(); continue; }
      const seen = new IntersectionObserver((entries) => {
        if (!entries.some((x) => x.isIntersecting)) return;
        seen.disconnect();
        open();
      });
      seen.observe(wrap);
    }
  }

  /**
   * The session's own pages an answer points at -- the session page with its
   * evidence, and the Plan page -- as buttons under it (owner, 2026-11-29).
   */
  function appendSessionPages(box, o) {
    const offered = [];
    if (/(Dokazi su na stranici sesije\.|The evidence is on the session page\.)/i.test(o.report ?? '')) {
      offered.push([tr('Open session page', 'Otvori stranicu sesije'), () => void openPlanDoc(false)]);
    }
    if (typeof o.plan === 'string' && o.plan.trim() !== '') offered.push([tr('Open Plan page', 'Otvori stranicu Plan'), () => void openPlanPage()]);
    const hasPlan = typeof o.plan === 'string' && o.plan.trim() !== '';
    if (offered.length === 0 && !hasPlan) return;
    const row = document.createElement('div');
    row.className = 'fo-answer-pages';
    for (const [label, open] of offered) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-side-link';
      b.textContent = label;
      b.onclick = open;
      row.append(b);
    }
    box.append(row);
    // Every plan answer ends with a one-tap "Run plan" (owner, 2026-12-05):
    // no need to type it. Goes stale like any offer once the owner speaks.
    if (hasPlan && box.querySelector('[data-action-btn]') === null) {
      const run = document.createElement('div');
      run.className = 'fo-actions';
      const rb = document.createElement('button');
      rb.type = 'button';
      rb.className = 'fo-btn fo-action';
      rb.dataset['actionBtn'] = '';
      rb.textContent = tr('Run plan', 'Pokreni plan');
      const origin = state.sessionId;
      const chatPlan = state.chatSession;
      if (chatPlan && o.at) state.chatPlanAt = o.at;
      rb.onclick = () => {
        if (state.busy || state.sessionId !== origin) return;
        if (chatPlan) {
          if (!state.chatSession || !o.at) return;
          rb.disabled = true;
          void send(false, 'sprovedi plan', o.at).then(ok => { rb.disabled = !!ok; });
          return;
        }
        rb.disabled = true;
        rb.textContent = tr('Sent', 'Poslato');
        input.value = 'Pokreni plan. Izvedi ga ceo, fazu po fazu, do kraja.';
        void send();
      };
      run.append(rb);
      box.append(run);
    }
  }

  /**
   * The files the turn made in Stvorio, as a gallery under the report (owner
   * 2026-11-12): same-size tiles that show each file whole in its own
   * proportions, a shimmer while it loads, a plain "could not load" with the
   * original's link when it fails, and a click that opens it big -- a video
   * plays there -- without leaving Senka. A video tile loads only its
   * metadata and first frame (preload=metadata), never the whole file.
   */
  function appendMedia(box, media) {
    const all = mediaList(media);
    if (all.length === 0) return;
    const pics = all.filter((m) => m.kind === 'image' || m.kind === 'video');
    const cards = all.filter((m) => m.kind !== 'image' && m.kind !== 'video');
    // Earlier answers' pictures, newest first, read from the log itself: they leave with it on a session switch.
    const earlier = [...log.querySelectorAll('.fo-gallery')].filter((g) => g.senkaPics).reverse();
    // A picture an earlier answer showed (opened again to compare) is that turn's, not this one's --
    // unless this answer has nothing else (owner, 2026-12-10: each turn shows its own).
    const key = (m) => m.url.replace(/^https?:\/\/[^/]+(?=\/dl\/)/, '');
    const shown = new Set(earlier.flatMap((g) => g.senkaPics.map(key)));
    const fresh = pics.filter((m) => !shown.has(key(m)));
    const list = fresh.length > 0 ? fresh : pics;
    const wrap = document.createElement('div');
    wrap.className = 'fo-gallery';
    const head = document.createElement(list.length > 0 ? 'button' : 'div');
    head.className = 'fo-gallery-head';
    const parts = Object.keys(MEDIA_LABEL)
      .map((k) => [k, [...cards, ...list].filter((m) => m.kind === k).length])
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${n} × ${tr(...MEDIA_LABEL[k]).toLowerCase()}`);
    head.textContent = `${tr('Media', 'Mediji')} · ${parts.join(' · ')}`;
    wrap.append(head);
    if (cards.length > 0) {
      const row = document.createElement('div');
      row.className = 'fo-media-cards';
      row.setAttribute('role', 'list');
      for (const m of cards) row.append(mediaCard(m));
      wrap.append(row);
    }
    if (list.length === 0) {
      box.append(wrap);
      return;
    }
    // Only the newest gallery stands open; its tabs call the earlier turns' pictures down here.
    for (const g of earlier) g.senkaFold();
    const sets = [list, ...earlier.map((g) => g.senkaPics)];
    const body = document.createElement('div');
    const tabs = document.createElement('div');
    tabs.className = 'fo-gallery-tabs';
    const show = (k) => {
      [...tabs.children].forEach((b, i) => b.setAttribute('aria-pressed', String(i === k)));
      wrap.dataset.count = String(Math.min(sets[k].length, 3));
      body.replaceChildren(mediaGrid(sets[k]));
    };
    if (sets.length > 1) {
      sets.forEach((set, k) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fo-gallery-tab';
        const label = k === 0 ? tr('Latest', 'Poslednje') : k === 1 ? tr('Previous', 'Prethodne') : tr(`${k} back`, `Pre ${k}`);
        b.textContent = `${label} · ${set.length}`;
        b.onclick = () => show(k);
        tabs.append(b);
      });
    }
    const open = (on) => {
      head.setAttribute('aria-expanded', String(on));
      tabs.hidden = !on;
      if (on) show(0);
      else body.replaceChildren();
    };
    head.type = 'button';
    head.onclick = () => open(head.getAttribute('aria-expanded') !== 'true');
    wrap.senkaPics = list;
    wrap.senkaFold = () => {
      // An older answer keeps only its own pictures, behind its heading.
      sets.length = 1;
      tabs.replaceChildren();
      open(false);
    };
    wrap.append(tabs, body);
    open(true);
    box.append(wrap);
  }

  /** The tiles of one turn's pictures and clips; the viewer pages through these only. */
  function mediaGrid(list) {
    const grid = document.createElement('div');
    grid.className = 'fo-gallery-grid';
    grid.setAttribute('role', 'list');
    const items = list.map((m) => ({ src: m.url, kind: m.kind, name: m.prompt ? m.prompt.split('\n')[0].slice(0, 120) : m.url.split('/').pop(), href: m.url, edit: () => editMedia(m) }));
    list.forEach((m, i) => {
      const tile = document.createElement('figure');
      tile.className = 'fo-tile fo-tile-loading';
      tile.setAttribute('role', 'listitem');
      const frame = document.createElement('div');
      frame.className = 'fo-tile-frame';
      frame.title = items[i].name;
      let el;
      if (m.kind === 'video') {
        el = document.createElement('video');
        el.muted = true;
        el.playsInline = true;
        el.preload = 'metadata';
        if (m.poster) el.poster = m.poster;
        // #t= asks for the first frame to be drawn, without playing anything.
        el.src = `${m.url}#t=0.1`;
        el.addEventListener('loadeddata', () => ready(el.videoWidth, el.videoHeight), { once: true });
        if (m.poster) el.addEventListener('loadedmetadata', () => ready(el.videoWidth, el.videoHeight), { once: true });
        const play = document.createElement('span');
        play.className = 'fo-tile-play';
        play.setAttribute('aria-hidden', 'true');
        frame.append(el, play);
      } else {
        el = document.createElement('img');
        el.alt = items[i].name;
        el.loading = 'lazy';
        el.decoding = 'async';
        el.src = m.url;
        el.addEventListener('load', () => ready(el.naturalWidth, el.naturalHeight), { once: true });
        frame.append(el);
      }
      el.className = 'fo-tile-media';
      el.addEventListener('error', () => {
        tile.classList.remove('fo-tile-loading');
        tile.classList.add('fo-tile-failed');
        const why = document.createElement('div');
        why.className = 'fo-tile-error';
        why.textContent = tr('Could not load', 'Nije moguće učitati');
        const link = document.createElement('a');
        link.href = m.url;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = tr('Open original', 'Otvori original');
        link.onclick = (ev) => ev.stopPropagation();
        why.append(document.createElement('br'), link);
        frame.append(why);
      }, { once: true });
      const badge = document.createElement('span');
      badge.className = 'fo-tile-badge';
      badge.textContent = m.kind === 'video' ? 'Video' : tr('Image', 'Slika');
      frame.append(badge);
      function ready(w, h) {
        tile.classList.remove('fo-tile-loading');
        if (w > 0 && h > 0) {
          // The nearest common shape (854x480 reads as 16:9, not 427:240); else the plain ratio.
          const shape = ['16:9', '9:16', '4:3', '3:4', '1:1', '3:2', '2:3', '4:5', '5:4', '21:9'].find((s) => {
            const [a, b] = s.split(':').map(Number);
            return Math.abs(w / h / (a / b) - 1) < 0.02;
          });
          badge.textContent = `${badge.textContent} · ${shape ?? `${(w / h).toFixed(2)}:1`}`;
        }
      }
      viewable(frame, () => openViewer(items, i));
      frame.setAttribute('aria-label', `${tr('Open', 'Otvori')} ${badge.textContent}: ${items[i].name}`);
      const cap = document.createElement('figcaption');
      cap.className = 'fo-tile-cap';
      const text = document.createElement('div');
      text.className = 'fo-tile-details';
      const model = document.createElement('div');
      model.textContent = `${tr('Model', 'Model')}: ${m.model || tr('not recorded', 'nije zabeležen')}`;
      const prompt = document.createElement('div');
      prompt.className = 'fo-tile-prompt';
      prompt.textContent = `${tr('Description', 'Opis')}: ${m.prompt || m.title || tr('not recorded', 'nije zabeležen')}`;
      // Two lines on the tile (owner, 2026-12-17); the whole text is on hover.
      prompt.title = m.prompt || m.title || '';
      text.append(model, prompt);
      const actions = document.createElement('div');
      actions.className = 'fo-tile-actions';
      if (m.prompt) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'fo-btn fo-tile-edit';
        copy.textContent = tr('Copy prompt', 'Kopiraj prompt');
        copy.onclick = async () => {
          copy.textContent = (await copyText(m.prompt)) ? tr('Copied', 'Kopirano') : tr('Could not copy', 'Nije kopirano');
          setTimeout(() => { copy.textContent = tr('Copy prompt', 'Kopiraj prompt'); }, 2000);
        };
        actions.append(copy);
      }
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'fo-btn fo-tile-edit';
      edit.textContent = tr('Change', 'Ispravi');
      edit.onclick = () => editMedia(m);
      actions.append(edit);
      cap.append(text, actions);
      tile.append(frame, cap);
      grid.append(tile);
    });
    return grid;
  }

  /** The answer on screen while its code check still runs: {el, text, prose}. The outcome takes the same box over. */
  let early = null;
  function showEarly(a, prose) {
    const text = withPlan(a.report, a.plan);
    const el = drawAnswer(`${a.provider} \u00B7 done`, text, 'done', prose, a.streamed);
    paintChip(el, { status: 'done', report: a.report, proof: 'checking' });
    drawCheck(el, { proof: 'checking' });
    early = { el, text, prose };
  }

  function drawCheck(el, e) {
    const words = checkWords(e);
    if (words === null) return;
    let line = el.querySelector(':scope > .fo-check');
    if (line === null) {
      line = document.createElement('div');
      line.className = 'fo-check';
      line.setAttribute('role', 'status');
      el.append(line);
    }
    line.dataset['s'] = words[0];
    line.textContent = tr(words[1], words[2]);
  }

  /** The box showEarly drew, when this outcome is the same answer; otherwise that box goes and null. */
  function takeEarly(text, status) {
    const was = early;
    early = null;
    if (was === null) return null;
    if (status === 'done' && was.text === text && was.el.isConnected) return was.el;
    was.el.remove();
    lastProse ??= was.prose;
    return null;
  }

  function isProductionOutcome(e) {
    return e.provider === 'merge' && (e.status === 'production-unmeasured' || e.status === 'production-unconfirmed' ||
      (e.status === 'merge-landed' && String(e.report ?? '').startsWith('Ship it succeeded')));
  }

  function renderOutcome(e) {
    // "done" and "done, and it builds" are different claims. Saying only the
    // first when the second is what was checked is the flattening this whole
    // gate exists to prevent -- and saying nothing when NOTHING was checked is
    // the same error in the other direction.
    const proofLabel =
      e.proof?.kind === 'pass'
        ? ' · proven'
        : e.proof?.kind === 'unavailable'
          ? ' · NOT verified'
          : e.proof?.kind === 'unverified'
            ? ' · not confirmed'
            : '';
    /**
     * The final answer lives INSIDE this box, once.
     *
     * A model that replies in prose has its words drawn as they arrive, through
     * the `text` event, and the same words come back here as the report. Drawn
     * in both places, every plain answer appeared twice (2026-09-22). Drawn
     * only as prose, the owner saw a grey answer and under it an empty green
     * box (2026-09-24) -- and asked for the opposite: one green "done" box with
     * the answer in it, so it is plain which words were the final ones.
     *
     * So the streamed copy is taken back and the report goes in the box.
     */
    if (systemTurn === 'auto-commit' && !e.pending && !e.proposal) {
      lastProse?.remove();
      lastProse = null;
      if (commitOutcome(e)) return;
    }
    // A plan answer is the lead-in and the plan, nothing else (owner,
    // 2026-10-16): the work's earlier narration must not be pulled into the
    // box by drawAnswer's short-answer merge. A streamed copy of the lead-in
    // is still taken back; other narration stays where it was, as work.
    if (typeof e.plan === 'string' && e.plan.trim() !== '' && lastProse) {
      if (e.reportWasStreamed === true) lastProse.remove();
      lastProse = null;
    }
    const fv = failureView(`${e.provider} · ${e.status}${proofLabel}${openStepsLabel(e.openSteps)}`, withPlan(e.report, e.plan), e.status, e.brief);
    const el = takeEarly(fv.report, e.status) ?? drawAnswer(fv.label, fv.report, e.status, lastProse, e.reportWasStreamed, e);
    lastProse = null;
    if (typeof e.at === 'string') el.dataset.at = e.at;
    paintChip(el, e);
    if (e.status === 'done') drawCheck(el, e);
    appendFailureDetail(el, fv.detail);
    appendOpenSteps(el, e.openSteps);
    appendApps(el, e.apps);
    appendMedia(el, e.media);
    appendSessionPages(el, e);
    if (e.chat && !e.plan && chatClock?.id === state.sessionId) chatActions(el, chatClock.text);
    if (e.reviewDue === true) holdForReview(el);
    if (e.status === 'done' && e.reviewDue !== true && e.chat !== true && !(typeof e.report === 'string' && e.report.startsWith(ASK_MARK))) addRedoButton(el);

    if (e.proof?.kind === 'unavailable') {
      const why = document.createElement('div');
      why.className = 'fo-hint fo-err';
      why.textContent = `nothing was verified — ${e.proof.why}`;
      el.append(why);
    }

    if (e.proposal) {
      const box = document.createElement('div');
      box.className = 'fo-actions';
      const b = document.createElement('button');
      b.className = 'fo-btn fo-primary';
      b.textContent = 'Review the diff';
      b.onclick = () => void reviewDiff(e.proposal, el, b);
      const where = document.createElement('span');
      where.className = 'fo-hint';
      where.textContent = e.proposal.path;
      box.append(b, where);
      el.append(box);
    }

    if (e.pending) el.append(approvalActions(e.pending));
    if (e.status === 'rejected') {
      closeSentBack();
      if (!rejectionGoesOn()) el.append(rejectedActions(e.report));
    }
    if (FIXABLE.has(e.status)) el.append(fixActions());

    answerCompass(el, e);
  }

  /**
   * A message sent for the owner, without eating the draft or the pictures in
   * the composer: those are set aside, and put back whatever happens. Throws
   * when nothing was sent, so the caller's buttons stay for another try.
   */
  async function sayForOwner(text) {
    if (state.busy) throw new Error('this session is still working; try again when it finishes');
    const draft = input.value;
    const chips = attached.splice(0);
    renderAttachments();
    input.value = text;
    let sent = false;
    try {
      sent = await send();
    } finally {
      input.value = draft;
      attached.push(...chips);
      renderAttachments();
      grow();
    }
    if (!sent) throw new Error('the message was not sent');
  }

  /**
   * "Popravi ga" -- continue a turn that fell over (src/fix-it.ts).
   *
   * Asked for by the owner 2026-10-02, after a Gemini turn was ended by the
   * stall check and the only way on was to work out why and type a follow-up.
   * The daemon decides everything: who continues (never the vendor that
   * failed, when another is up), the recovery brief, and the limit of two
   * fixes in a row. The button only NAMES that decision before the click, so
   * nobody presses a button without knowing who it hands the work to.
   *
   * Past the limit the button is not drawn; the reason is, in its place.
   */
  function fixActions() {
    // Only the newest failure is fixable (the daemon refuses an older one), so
    // an older answer's button goes rather than inviting a click that fails.
    for (const old of log.querySelectorAll('[data-fix-actions]')) old.remove();
    const box = document.createElement('div');
    box.className = 'fo-actions';
    box.dataset['fixActions'] = '';
    const hint = document.createElement('span');
    hint.className = 'fo-hint';
    hint.textContent = 'checking who can take over…';
    box.append(hint);
    const id = state.sessionId;
    void (async () => {
      let plan;
      try {
        // Long: these reads measure git across worktrees and may outlast the default.
        plan = await host.api(`/api/session/${id}/fix`, { timeoutMs: LONG_READ_MS });
      } catch (err) {
        hint.textContent = `fix not available: ${String(err?.message ?? err)}`;
        return;
      }
      if (!plan || plan.ok !== true) {
        hint.textContent = String(plan?.error ?? 'fix not available');
        return;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn fo-primary';
      b.dataset['act'] = 'fix-it';
      b.textContent = `Fix it → ${plan.label}`;
      // `same`: the fixer is the vendor that failed, one class higher (fix-it.ts
      // fixClass). `permanent`: the click also opens a session that fixes the
      // cause in Senka itself (daemon openPermanentFix).
      const who = plan.same ? `${plan.label} continues one tier up` : `${plan.label} continues instead of ${plan.failedLabel}`;
      const ready = `${who} · attempt ${plan.attempt}/${plan.limit}${plan.permanent ? ' · the cause gets a permanent fix in its own session' : ''}`;
      hint.textContent = ready;
      b.onclick = async () => {
        if (state.sessionId !== id) {
          turn('trace', '', 'this fix belongs to another session', 'fo-err');
          return;
        }
        if (state.busy) {
          turn('trace', '', 'this session is still working — the fix waits until it finishes', 'fo-err');
          return;
        }
        b.remove();
        hint.textContent = `sent — ${plan.label} continues`;
        // The brief itself is drawn from the daemon's 'user' broadcast, not
        // from here: what appears is what was recorded, and a refused click
        // leaves nothing behind in the transcript.
        working(true);
        try {
          // The worker and attempt this button showed: the daemon refuses if
          // either has changed, rather than hand the work to someone unseen.
          const r = await host.api(`/api/session/${id}/fix`, {
            method: 'POST',
            body: JSON.stringify({ prefer: plan.prefer, attempt: plan.attempt }),
          });
          const pf = r?.permanentFix;
          if (pf && pf.ok === true) {
            const by = pf.reused ? '' : pf.worker ? ` · ${pf.worker} works on it` : ' · Claude unavailable, routed';
            turn('trace', '', `permanent fix: ${pf.reused ? 'already open' : 'opened'} — "${pf.title}"${by}${pf.warning ? ` · ${pf.warning}` : ''}`);
          }
          else if (pf && pf.ok === false) turn('trace', '', `permanent fix not opened: ${String(pf.error)}`, 'fo-err');
          if (r && r.ok === false) throw new Error(String(r.error ?? 'the fix did not start'));
        } catch (err) {
          // The button does NOT come back: a refusal would only repeat, and a
          // fix that started and then broke must not be offered as unstarted.
          // The reason stands in its place; reopening the session asks afresh.
          hint.textContent = String(err?.message ?? err);
          turn('trace', '', `fix: ${String(err?.message ?? err)}`, 'fo-err');
        } finally {
          working(false);
          void refreshStatus();
        }
      };
      box.prepend(b);
    })();
    return box;
  }

  /**
   * A message that starts a turn after the supervisor's last "no" IS the
   * decision: the three buttons under it go. Measured 2026-10-13: "ajde 347,
   * popravi" was already running as a new turn while the card still asked
   * Accept / Do what it asks / Implement, and read as Senka asking again. The replay draws the
   * card only while the rejection is the last word (paintRecords); this is
   * the live page doing the same. A card whose button was pressed already
   * says what was sent and is left alone.
   */
  function settleRejectedChoice() {
    for (const box of log.querySelectorAll('[data-rejected-actions]')) {
      const buttons = box.querySelectorAll('button');
      if (buttons.length === 0) continue;
      for (const b of buttons) b.remove();
      const said = document.createElement('span');
      said.className = 'fo-hint';
      said.textContent = 'Answered by your newer message.';
      box.append(said);
    }
  }

  /**
   * The three ways on after the supervisor's last "no".
   *
   * Measured 2026-09-25: a plan the owner asked for ended "supervisor ·
   * rejected" with the same four items printed three times and nothing to
   * press -- the session simply sat there. The owner is the one who decides
   * what happens next, so the page offers exactly that decision:
   *
   *   Accept as it is   the owner overrules the supervisor; nothing runs
   *   Do what it asks   one more turn with the supervisor's items as the task
   *   Implement it      one more turn that carries the plan through to code
   */
  function rejectedActions(report) {
    const box = document.createElement('div');
    box.className = 'fo-actions';
    box.dataset['rejectedActions'] = '';
    const items = String(report ?? '').replace(/^[^\n]*What it wants:\n?/, '').trim();
    const buttons = [];
    const done = (text) => {
      for (const b of buttons) b.remove();
      // The message this click sent may have settled the card already.
      for (const h of box.querySelectorAll('.fo-hint')) h.remove();
      const said = document.createElement('span');
      said.className = 'fo-hint';
      said.textContent = text;
      box.append(said);
    };
    const button = (label, cls, act) => {
      const b = document.createElement('button');
      b.className = `fo-btn ${cls}`.trim();
      b.textContent = label;
      b.onclick = async () => {
        for (const x of buttons) x.disabled = true;
        try {
          await act();
        } catch (err) {
          for (const x of buttons) x.disabled = false;
          turn('trace', '', `not done: ${err instanceof Error ? err.message : String(err)}`, 'fo-err');
        }
      };
      buttons.push(b);
      return b;
    };
    const say = sayForOwner;
    box.append(
      button('Accept as it is', 'fo-primary', async () => {
        await host.api(`/api/session/${state.sessionId}/accept-review`, { method: 'POST', body: '{}' });
        done('Accepted by you. Nothing else will run.');
        void refreshStatus();
      }),
      button('Do what it asks', '', async () => {
        await say(`Do what the supervisor asked, and only that:\n${items}`);
        done('Sent as a new turn.');
      }),
      button('Implement it', '', async () => {
        await say('Implement what your previous answer proposes, all the way through: code, proof, commit.');
        done('Sent as a new turn.');
      }),
    );
    return box;
  }

  /**
   * The Approve button under a blocked turn.
   *
   * One function for the live outcome AND the replay. Measured 2026-09-25: a
   * turn blocked on a desktop screenshot showed "GPT · BLOCKED" with no button
   * and "NEXT: send another message" once the session was reopened -- the
   * replay drew the box from the outcome record and never looked at the
   * approval record written beside it, so the one action the turn waited for
   * could not be taken.
   */
  function approvalActions(pending) {
    const box = document.createElement('div');
    box.className = 'fo-actions';
    box.dataset['approval'] = '';
    const yes = document.createElement('button');
    yes.className = 'fo-btn fo-primary';
    const card = pending.card;
    yes.textContent = card ? tr('Approve', 'Odobri') : 'Approve this exact action';
    // Saving the approval does not wake the worker: the turn already ended
    // blocked, and only a new message starts another. Measured 2026-09-26:
    // the old button text asked for a message by hand and the owner, reading it as
    // done, watched a session that would never move. So the page sends that
    // message itself; the approved fingerprint lets the retried call through.
    const resume = async (sid) => {
      // Both waits before this (the confirm, the approve POST) are long enough
      // to open another session, and the nudge must not land there: session B
      // would be told to run A's action while A stayed blocked.
      if (state.sessionId !== sid) {
        yes.textContent = 'Approved — open that session and send a message to continue';
        turn('trace', '', 'approved, but not resumed: another session is open now', 'fo-err');
        return;
      }
      yes.disabled = true;
      yes.textContent = 'Approved — continuing…';
      try {
        // "Exact" is spelled out: the approval is bound to the call's text, and
        // a model that re-words it (adds a check, swaps rm for Remove-Item)
        // asks for a NEW approval -- measured 2026-10-10, ten approvals for
        // one delete. A check or listing goes in its own call.
        await sayForOwner(`Approved: ${pending.reason}. Send the blocked call again unchanged, character for character -- the approval covers only that exact text, and any change to it (an added check, a different command) asks again. Put any check in a separate call, then carry on with the task. If that same job has meanwhile been done another way inside the session folder, do NOT send the call and do not mention it in your answer to me: note it in the evidence of done, and carry on -- replaying a stale call can damage the result.`);
        yes.textContent = 'Approved — resumed';
      } catch (err) {
        // The approval IS saved, so only the nudge is missing. The button comes
        // back as a retry of the nudge alone -- the approval is not posted twice.
        yes.textContent = 'Approved — retry continuing';
        yes.disabled = false;
        yes.onclick = () => void resume(sid);
        turn('trace', '', `approved, but the session did not resume (${err instanceof Error ? err.message : String(err)}); press the button again or send any message`, 'fo-err');
      }
    };
    yes.onclick = async () => {
      // Taken before any wait: the session is the one this card belongs to,
      // not whichever is open when the network answers.
      const sid = state.sessionId;
      // A destructive command deserves a deliberate confirmation, and the
      // editor has a modal that cannot be missed. The browser has no
      // equivalent worth using -- window.confirm is easy to dismiss by reflex
      // -- so there the button press IS the deliberate act.
      if (host.confirm) {
        const ok = await host.confirm(pending.reason);
        if (!ok) {
          turn('trace', '', `left unapproved: ${pending.reason}`);
          return;
        }
      }
      yes.disabled = true;
      try {
        await host.api(`/api/session/${sid}/approve`, {
          method: 'POST',
          body: JSON.stringify({ fingerprint: pending.fingerprint, reason: pending.reason }),
        });
      } catch (err) {
        // Not saved means not approved. Said, and the button given back:
        // disabled with no word, it looked approved and could not be retried.
        yes.disabled = false;
        turn('trace', '', `approval not saved: ${err instanceof Error ? err.message : String(err)}`, 'fo-err');
        return;
      }
      await resume(sid);
    };
    if (!card) {
      // A record written before cards existed: shown as it always was.
      const why = document.createElement('span');
      why.className = 'fo-hint';
      why.textContent = pending.reason;
      box.append(yes, why);
      return box;
    }
    // Approve is the only button (owner, 2026-12-05: "Ne, samo Odobri"): a no is any message in the composer.
    box.append(stopCardEl(card), yes);
    return box;
  }

  /**
   * A failed stop, said for a person (owner, 2026-10-15: the green frame and
   * the raw git/proof text read as success and meant nothing). The card gets a
   * cross, "Nije uspelo", and one plain sentence; the daemon's own words are
   * kept whole in `detail`, folded, and copyable. Anything not listed here
   * passes through unchanged. Kept out of drawAnswer, which the tests run alone.
   */
  const FAILURE_WORDS = {
    en: {
      'merge-failed': ['Merging the branch failed.', 'Senka tries again by itself when something else lands on the same branch, or press “Try again” in the Merge panel.'],
      'production-unconfirmed': ['The branch was sent, but production is not confirmed.', 'Open the details below to see where the live check stopped.'],
      all_unavailable: ['No model was available, so the work was not done.', 'Try again in a few minutes; Fix below sends the same task again.'],
      no_eligible_worker: ['No model can do this task.', 'Check that the model it needs is switched on in Settings.'],
      failed: ['The model could not finish the task.', 'Fix below sends the same task again.'],
      rejected: ['The reviewer rejected the work.', 'Below are three ways to go on.'],
      interrupted: ['The work stopped before the end and may be half done.', 'Fix below continues from where it stopped.'],
    },
    sr: {
      'merge-failed': ['Spajanje grane nije uspelo.', 'Senka pokušava ponovo sama kad se u istu granu spoji nešto drugo, ili pritisnite „Try again“ u panelu Merge.'],
      'production-unconfirmed': ['Grana je poslata, ali produkcija nije potvrđena.', 'Otvorite detalje ispod da vidite gde je provera živog stanja stala.'],
      all_unavailable: ['Nijedan model nije bio dostupan, pa posao nije urađen.', 'Pokušajte ponovo za nekoliko minuta; Fix ispod šalje isti zadatak iznova.'],
      no_eligible_worker: ['Nijedan model ne može da uradi ovaj zadatak.', 'Proverite da li je potreban model uključen u podešavanjima.'],
      failed: ['Model nije uspeo da završi zadatak.', 'Fix ispod šalje isti zadatak iznova.'],
      rejected: ['Recenzent je odbio rad.', 'Ispod su tri načina da nastavite.'],
      interrupted: ['Rad je prekinut pre kraja i može biti napola urađen.', 'Fix ispod nastavlja od mesta prekida.'],
    },
  };
  const REJECTED_GOES_ON = { en: 'The supervisor did not accept the work, and it still goes to development because auto-merge is on; the merge queue runs every test first.', sr: 'Supervizor nije prihvatio rad, a rad ipak ide u development jer je automatsko spajanje uključeno; pre toga red za spajanje pokreće sve testove.' };
  /** The person's language from Settings -> Profile (/api/status `lang`); English until it is read. */
  function lang() {
    return state.lang === 'sr' ? 'sr' : 'en';
  }
  /** One piece of the panel's own copy, in the person's language. */
  function tr(en, sr) {
    return lang() === 'sr' ? sr : en;
  }
  /** The first screen, before anything was asked. */
  function emptyMarkup() {
    return '<div class="fo-empty-mark"></div>'
      + `<p>${tr('What are we working on?', 'Na čemu radimo?')}</p>`
      + `<p><kbd>Enter</kbd> ${tr('sends', 'šalje')} &middot; <kbd>Shift</kbd>+<kbd>Enter</kbd> ${tr('new line', 'novi red')}</p>`;
  }
  /** Drawn before the first status said which language to use, so said again when it changes. */
  function labelEmpty() {
    const el = log.querySelector('.fo-empty');
    if (el === null || el.dataset['lang'] === lang()) return;
    el.dataset['lang'] = lang();
    el.innerHTML = emptyMarkup();
  }
  /** Auto-merge lands rejected work anyway (review-gate.ts mergeHold), so nothing waits on the owner. */
  function rejectionGoesOn() {
    return state.autoMerge === true;
  }
  function failureView(label, report, status, brief) {
    const words = FAILURE_WORDS[lang()][status];
    const raw = typeof report === 'string' ? report : '';
    if (words === undefined || raw.startsWith(ASK_MARK)) return { label, report, detail: '' };
    const who = label.split(' · ')[0];
    // What was made before the stop (render-attempts.ts attemptsText) is for the person, not a technical record.
    const cut = raw.search(/(?:^|\n\n)\*\*(?:Dokle smo stigli sa slikama i videom|Where the pictures and videos stand):\*\*/);
    const standing = cut === -1 ? '' : `\n\n${raw.slice(cut).trim()}`;
    const detail = (cut === -1 ? raw : raw.slice(0, cut)).trim();
    // Owner 2026-10-23: with auto-merge on a rejection is news, not a decision -- one line, the review folded below.
    if (status === 'rejected' && rejectionGoesOn()) {
      return { label: `${tr('Supervisor did not accept', 'Supervizor nije prihvatio')} · ${who}`, report: REJECTED_GOES_ON[lang()] + standing, detail };
    }
    const told = status === 'rejected' ? rejectBriefText(brief) : '';
    return { label: `✕ ${tr('Failed', 'Nije uspelo')} · ${who}`, report: (told !== '' ? told : `${words[0]} ${words[1]}`) + standing, detail };
  }

  /**
   * The reviewer's last "no" in five points (src/reject-brief.ts, owner
   * 2026-10-18): what was done, the core of the problem, why, a proposal, the
   * question -- drawn by renderPoints like any five-point answer, above the
   * folded raw items and the three buttons, which stay as they were. A record
   * from before the brief existed, or one missing a line, gets '' and the
   * card's old two sentences.
   */
  function rejectBriefText(brief) {
    if (brief === null || typeof brief !== 'object') return '';
    const rows = [
      [tr('What was done:', 'Šta je urađeno:'), brief.done],
      [tr('What the problem is:', 'Koji je problem:'), brief.problem],
      [tr('Why it was rejected:', 'Zašto je odbijeno:'), brief.why],
      [tr('Proposal:', 'Predlog:'), brief.proposal],
      [tr('How we go on:', 'Kako nastavljamo:'), brief.question],
    ];
    if (rows.some(([, t]) => typeof t !== 'string' || t.trim() === '')) return '';
    return rows.map(([h, t], i) => `${i + 1}. **${h}** ${t.trim()}`).join('\n\n');
  }

  /** The folded technical record under a failed answer, with a Copy button. */
  function appendFailureDetail(el, detail) {
    if (detail === '') return;
    const d = document.createElement('details');
    d.className = 'fo-detail';
    const sum = document.createElement('summary');
    sum.textContent = tr('Show details', 'Prikaži detalje');
    const pre = document.createElement('pre');
    pre.textContent = detail;
    const copy = document.createElement('button');
    copy.className = 'fo-btn';
    copy.textContent = tr('Copy', 'Kopiraj');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(detail);
        copy.textContent = tr('Copied', 'Kopirano');
      } catch {
        copy.textContent = tr('Copy failed', 'Kopiranje nije uspelo');
      }
    };
    d.append(sum, pre, copy);
    el.append(d);
  }

  /** One stop card (src/stop-card.ts): four labelled rows, the exact text folded. */
  function stopCardEl(card) {
    const el = document.createElement('div');
    el.className = 'fo-stopcard';
    const rows = [
      [tr('WHY I STOPPED', 'ZAŠTO STOJIM'), card.why],
      [tr('WHERE WE ARE', 'GDE SMO'), card.where],
      [tr('WHAT I NEED FROM YOU', 'ŠTA TRAŽIM OD TEBE'), card.ask],
      [tr('IF YES / IF NO', 'AKO DA / AKO NE'), `${card.ifYes} · ${card.ifNo}`],
    ];
    for (const [label, text] of rows) {
      const row = document.createElement('div');
      const b = document.createElement('strong');
      b.textContent = `${label}: `;
      row.append(b, document.createTextNode(String(text)));
      el.append(row);
    }
    if (card.exact) {
      const d = document.createElement('details');
      const sm = document.createElement('summary');
      sm.textContent = card.exactLabel || tr('Exact command', 'Tačna komanda');
      const pre = document.createElement('pre');
      pre.textContent = card.exact;
      d.append(sm, pre);
      el.append(d);
    }
    return el;
  }

  /** Why a turn stopped, in one line, from its outcome. */
  function stopReason(e) {
    const first = String(e.report ?? '').replace(ASK_MARK, '').split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
    const steps = Array.isArray(e.openSteps) ? e.openSteps.length : 0;
    if (e.pending) return e.pending.card ? e.pending.card.why : `waiting for your approval — ${e.pending.reason}`;
    if (e.proposal) return 'holding a diff for your review';
    if (String(e.report ?? '').startsWith(ASK_MARK)) return 'asked you a question';
    switch (e.status) {
      // "Finished the TURN", not "the work is done": whether it landed is the
      // NEXT row's claim, measured live from the branch and the merge queue.
      case 'done':
        return steps > 0 ? `said it was done, but still open: ${enCount(steps, 'plan step', 'plan steps')}` : 'answered in full — waiting for your next message';
      case 'failed': return first === '' ? 'failed' : `failed — ${first.slice(0, 200)}`;
      case 'exhausted': return 'ran out of steps before the end';
      case 'stopped': return 'stopped at your request';
      case 'blocked': return first === '' ? 'blocked' : `blocked — ${first.slice(0, 200)}`;
      case 'review': return 'waiting for review';
      case 'rejected': return first === '' ? 'the reviewer rejected the work' : `the reviewer rejected the work — ${first.slice(0, 200)}`;
      case 'accepted': return 'you accepted the work';
      case 'interrupted': return 'interrupted — the daemon stopped mid-turn';
      case 'fix-skipped': return 'the fix round was skipped';
      case 'merge-failed': return first === '' ? 'merge failed' : first.slice(0, 240);
      case 'merge-landed': return first === '' ? 'merged' : first.slice(0, 240);
      case 'no_eligible_worker': return first === '' ? 'no worker can do this' : `no worker can do this — ${first.slice(0, 200)}`;
      case 'all_unavailable': return first === '' ? 'no worker was available' : `no worker was available — ${first.slice(0, 200)}`;
      default: return first === '' ? String(e.status ?? 'unknown') : `${String(e.status ?? 'unknown')} — ${first.slice(0, 200)}`;
    }
  }

  /**
   * Where a single turn left things, behind the compass mark in the bar.
   *
   * The fan-out compass below answers "which of five workers wrote what". This
   * one answers the question a single conversation leaves behind, which the
   * panel never answered at all: is any of this on disk, is it committed, why
   * did it stop, who worked, and what does it cost.
   *
   * Everything here is MEASURED by the daemon from git, against where the
   * repository stood before the turn -- never taken from what the model said it
   * did. A run that claims to have fixed something and wrote nothing reads
   * differently here, which is the entire point.
   *
   * Absent measurements are absent rows, not zeroes. "0 files changed" and "I
   * could not look" are different claims and must not render the same.
   */
  function turnCompass(e) {
    // A newer answer is the present now: an older one's live NEXT goes, even
    // when this answer's own NEXT is about the turn (an approval, a diff).
    for (const old of log.querySelectorAll('[data-compass-next]')) old.remove();
    // Same for OPEN, a present-tense claim. An older WHERE keeps the branch it
    // named and stops following the live facts.
    for (const old of log.querySelectorAll('[data-compass-open]')) old.remove();
    for (const old of log.querySelectorAll('[data-compass-where]')) delete old.dataset['compassWhere'];
    for (const old of log.querySelectorAll('[data-flow-path]')) delete old.dataset['flowPath'];
    const box = document.createElement('div');
    box.className = 'fo-compass';

    const say = (label, text, cls) => compassRow(box, label, text, cls);

    const w = e.work ?? null;
    const branch = typeof e.branch === 'string' && e.branch !== '' ? e.branch : null;

    // WHERE -- the branch and its folder, and whether the work on it is
    // committed and merged. That is the BRANCH's state, so the row is a live
    // slot filled by renderLiveNext from the same facts as the pills (owner,
    // 2026-10-02: "wip/session-… — ništa nije upisano" did not say where the
    // work is or what state it is in). Until those facts arrive -- and on an
    // older answer, whose present has passed -- it names the branch the turn
    // ended on and nothing more.
    say('WHERE', branch === null ? 'branch not recorded' : `branch ${branch}`);
    const whereRow = box.lastElementChild;
    whereRow.dataset['compassWhere'] = '';
    whereRow.dataset['born'] = replaying ? '0' : String(branchSeq);

    // TURN -- what THIS turn did. Two kinds of fact, kept visibly apart:
    //
    //   - what it did or answered, in one or two sentences (owner, 2026-10-02:
    //     "samo je odgovorio" told him nothing; "šta si odgovorio?"). The
    //     WORKER's words, from the daemon's `summary` (turn-summary.ts), so it
    //     is drawn in quotes, and marked when it was taken from the answer's
    //     opening rather than written as the worker's own URAĐENO line.
    //   - what it did to the files, measured from git against where the
    //     repository stood before it. Never the model's description. Under the
    //     quote when there is one, on its own when there is not.
    const said = typeof e.summary === 'string' && e.summary !== ''
      ? `“${e.summary}”${e.summarySource === 'derived' ? ' (from the answer)' : ''}`
      : null;
    // Under a quote, a warning ("NIŠTA nije komitovano") is said FIRST: the
    // worker's words above it may claim the opposite.
    const turnRow = (measured, cls) => say('TURN', said === null ? measured : [said, Array.isArray(measured) ? (cls === 'fo-warn' ? [...measured].reverse() : measured).join(' · ') : measured], cls);
    if (e.provider === '-') {
      // No worker ran, so nothing measured the folder. Not "not a git
      // repository": that would be a claim about a folder nobody looked at.
      turnRow('no worker ran — changes not measured');
    } else if (e.work === undefined) {
      // A record that never carried a measurement (older than the field, or
      // an outcome the daemon writes without one): not "not a repository".
      turnRow('no changes recorded for this turn');
    } else if (w === null) {
      // Not a repository, or git could not be read. Said plainly rather than
      // shown as "nothing changed", which would be a claim nobody measured.
      turnRow(branch === null ? 'not a git repository — changes not measured' : 'git did not answer — changes not measured');
    } else if (w.files === 0) {
      turnRow(said === null ? 'only answered — no file changed' : 'no file changed');
    } else {
      const files = enCount(w.files, 'file', 'files');
      const lines = `+${w.added} −${w.removed}`;
      const commits = enCount(w.committed, 'commit', 'commits');
      // Uncommitted work is the thing that disappears, so it is said first.
      if (w.uncommitted && w.committed === 0) {
        turnRow([`changed ${files} (${lines})`, 'NOTHING is committed — it exists only in the working folder'], 'fo-warn');
      } else if (w.uncommitted) {
        turnRow([`changed ${files} (${lines})`, `${commits}, but part is still UNCOMMITTED`], 'fo-warn');
      } else {
        turnRow([`changed ${files} (${lines})`, `all committed (${commits})`]);
      }
      if (w.names.length > 0) {
        const shown = w.names.join(', ');
        say('FILES', w.files > w.names.length ? `${shown} and ${w.files - w.names.length} more` : shown);
      }
    }

    // OPEN -- what is done but not yet landed: uncommitted files, commits not
    // in the integration branch, plan steps left. The row reads OTVORENO, so
    // its first word answers "is anything open?" -- and "ništa" is said only
    // when the BRANCH has nothing open. Until 2026-10-02 it said "ništa — ovaj
    // potez nije menjao fajlove" on a branch with unmerged commits.
    //
    // The branch part is live (renderLiveNext); the plan steps are the turn's
    // and travel on the row. Hidden until the facts arrive: a guess here would
    // be exactly the false "ništa" this row was rebuilt to stop.
    const steps = Array.isArray(e.openSteps) ? e.openSteps.length : 0;
    say('OPEN', '');
    const openRow = box.lastElementChild;
    openRow.dataset['compassOpen'] = '';
    openRow.dataset['steps'] = String(steps);
    openRow.dataset['born'] = replaying ? '0' : String(branchSeq);
    openRow.hidden = true;

    // NEXT -- one step, named. Never a list.
    //
    // What the TURN left open is said here, from the turn. What the BRANCH
    // needs is not: that row is a slot filled by renderLiveNext from the same
    // verdict as the pills, and redrawn every time they are. Decided here, from
    // what the turn measured when it ended, it said "merge it when you are
    // ready" under a grey merge pill once another session had merged the work.
    if (e.pending) say('NEXT', e.pending.card ? e.pending.card.ask : 'approve the action above');
    else if (e.proposal) say('NEXT', 'review the diff above');
    else if (FIXABLE.has(e.status)) say('NEXT', 'click “Fix it” under the answer — or send a new message');
    else if (e.status !== 'done') say('NEXT', 'send a new message to continue');
    else {
      say('NEXT', '');
      const row = box.lastElementChild;
      row.dataset['compassNext'] = '';
      // Live, the slot waits for facts newer than this turn. Replayed, the turn
      // ended long ago and any facts at all are newer: the open-time fetch can
      // be issued before the replay draws this, and must still count.
      row.dataset['born'] = replaying ? '0' : String(branchSeq);
      row.lastElementChild.dataset['compassNextText'] = '';
      row.hidden = true;
    }

    // STOPPED -- why the turn ended here (owner, 2026-10-01: every stop says
    // why). Read from the outcome, never left blank: a status this does not
    // know is shown by its raw name rather than hidden.
    const finished = e.status === 'done' && !e.pending && !e.proposal && !(Array.isArray(e.openSteps) && e.openSteps.length > 0);
    say('STOPPED', stopReason(e), finished ? '' : 'fo-warn');

    // WHO -- the worker that produced this answer, and its model, said as a
    // sentence rather than as "kimi / k3-256k".
    const named = typeof e.provider === 'string' && e.provider !== '' && e.provider !== '-';
    const who = named
      ? `${e.provider.charAt(0).toUpperCase()}${e.provider.slice(1)}${typeof e.model === 'string' && e.model !== '' ? ` (model ${e.model})` : ''}`
      : 'no worker finished this turn';
    say('WHO', who);

    // TOKENS -- always, including small ones (owner, 2026-10-01). Tokens, not
    // dollars: subscription providers price at $0. An answer from a daemon
    // that did not send the count says so, rather than showing 0.
    const tokenWord = e.tokens === 1 ? 'token' : 'tokens';
    say('TOKENS', Number.isFinite(e.tokens) ? `${e.tokens.toLocaleString('en-US')} ${tokenWord} so far in this session` : 'not measured');

    // Its home is under the answer, inside the route strip (answerCompass).
    return box;
  }

  async function reviewDiff(proposal, el, btn) {
    btn.disabled = true;
    // The editor host shows a real diff; the browser falls back to an inline one.
    if (host.showDiff) {
      await host.showDiff(proposal.id, proposal.path);
      return;
    }
    const p = await host.api(`/api/proposal/${proposal.id}`);
    const pre = document.createElement('pre');
    pre.className = 'fo-diff';
    pre.append(...diffLines(p.before, p.after));
    el.append(pre);

    const act = document.createElement('div');
    act.className = 'fo-actions';
    for (const [label, accept, cls] of [['Apply', true, 'fo-primary'], ['Reject', false, '']]) {
      const b = document.createElement('button');
      b.className = `fo-btn ${cls}`.trim();
      b.textContent = label;
      b.onclick = async () => {
        act.querySelectorAll('button').forEach((x) => { x.disabled = true; });
        await host.api(`/api/proposal/${proposal.id}/${accept ? 'accept' : 'reject'}`, { method: 'POST' });
      };
      act.append(b);
    }
    el.append(act);
  }

  /** A line diff. The editor host replaces this with the real thing. */
  function diffLines(before, after) {
    const a = before.split('\n');
    const b = after.split('\n');
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

    const line = (text, kind) => {
      const s = document.createElement('span');
      s.className = `fo-${kind}`;
      s.textContent = `${kind === 'del' ? '-' : kind === 'add' ? '+' : ' '} ${text}\n`;
      return s;
    };

    const out = [];
    for (let i = Math.max(0, head - 2); i < head; i++) out.push(line(a[i], 'ctx'));
    for (let i = head; i < a.length - tail; i++) out.push(line(a[i], 'del'));
    for (let i = head; i < b.length - tail; i++) out.push(line(b[i], 'add'));
    for (let i = a.length - tail; i < Math.min(a.length, a.length - tail + 2); i++) out.push(line(a[i], 'ctx'));
    if (out.length === 0) out.push(line('(no textual change)', 'ctx'));
    return out;
  }

  // -------------------------------------------------------- pasted images

  /**
   * Images waiting to go with the next message.
   *
   * Uploaded on paste rather than on send: the bytes are already in the page,
   * the session already exists, and doing it now means a failure is reported
   * while the human is still looking at the thing they pasted rather than
   * halfway through sending.
   */
  const attached = [];
  const attachStrip = $('[data-attach]');

  function clearAttachments() {
    attached.length = 0;
    renderAttachments();
  }

  function renderAttachments() {
    attachStrip.replaceChildren();
    // Hidden rather than empty: an empty strip still takes its padding, and
    // a composer that changes height when nothing happened reads as a glitch.
    attachStrip.hidden = attached.length === 0;

    for (const a of attached) {
      const chip = document.createElement('span');
      chip.className = 'fo-shot-chip';

      const video = isVideoType(a.mime);
      const thumb = document.createElement(video ? 'video' : 'img');
      thumb.className = 'fo-shot-thumb';
      thumb.src = a.preview;
      if (video) {
        // Its first frame, still: a 22px clip playing in the composer is noise.
        thumb.muted = true;
        thumb.preload = 'metadata';
      } else {
        thumb.alt = '';
      }
      chip.append(thumb);

      const label = document.createElement('span');
      label.className = 'fo-shot-name';
      // Dimensions, not bytes: the reference behaviour the human asked for,
      // and the thing they can actually check against what they pasted. A
      // video has none to read, so its size says which clip it is.
      label.textContent = video
        ? (Number.isFinite(a.bytes) ? `${a.name} ${(a.bytes / 1_000_000).toFixed(1)} MB` : a.name)
        : a.width ? `${a.name} ${a.width}×${a.height}` : a.name;
      chip.append(label);

      // The thumbnail is 22px: checking WHICH screenshot this is means seeing
      // it. The viewer shows pictures, and plays a clip big.
      if (video) {
        const play = () => openViewer([{ src: a.preview, name: a.name, kind: 'video' }], 0);
        viewable(thumb, play);
        viewable(label, play);
      } else {
        const stills = attached.filter((x) => !isVideoType(x.mime));
        const at = stills.indexOf(a);
        const open = () => openViewer(stills.map((x) => ({ src: x.preview, name: x.name })), at);
        viewable(thumb, open);
        viewable(label, open);
      }

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'fo-shot-x';
      del.title = `Remove ${a.name}`;
      del.setAttribute('aria-label', `Remove ${a.name}`);
      del.textContent = '×';
      del.onclick = () => {
        const i = attached.indexOf(a);
        if (i >= 0) attached.splice(i, 1);
        URL.revokeObjectURL(a.preview);
        renderAttachments();
      };
      chip.append(del);

      attachStrip.append(chip);
    }
  }

  /**
   * Put a stored image into `el`, fetched the way every other daemon call is.
   *
   * A bare `<img src="/api/image/...">` worked only in a browser on this
   * machine (measured 2026-09-25): the request carries no token, so from a
   * phone or over Tailscale it is a 401; and in the editor panel the relative
   * path resolves against `vscode-webview://`, not the daemon, and the panel's
   * CSP refuses the daemon as an image source anyway. The bytes come through
   * the host instead and are shown from a blob: URL. A failure is shown on the
   * image, never left as a blank square.
   */
  function showShot(el, path) {
    if (typeof host.blob !== 'function') {
      el.src = path;
      return;
    }
    host.blob(path)
      .then((b) => {
        el.src = URL.createObjectURL(b);
      })
      .catch((err) => {
        // With no src, the browser draws the alt text in the image's place;
        // a video has no alt, so it says it on hover.
        el.alt = `${el.alt} -- could not load: ${String(err?.message ?? err)}`;
        if (el.tagName === 'VIDEO') el.title = `${el.title} -- could not load: ${String(err?.message ?? err)}`;
      });
  }

  /** Make `el` open the viewer on click, Enter or Space. */
  function viewable(el, open) {
    el.classList.add('fo-viewable');
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `View ${el.title || el.textContent || 'image'} full size`);
    el.addEventListener('click', (e) => {
      e.preventDefault();
      open();
    });
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      open();
    });
  }

  /**
   * Full-size viewer for pasted and sent images.
   *
   * Opens fitted to the window, never enlarged past 100% on open: a small
   * screenshot blown up to fill the screen reads as blurry, not as zoomed.
   * Wheel zooms around the pointer (the point under it stays put), drag pans,
   * double-click toggles fit / 100%, + - 0 1 on the keyboard, arrows step
   * between the images of one message, Escape or a click beside the image
   * closes. One element, built on first use and reused.
   *
   * It shows the src the thumbnail already holds -- a blob: URL fetched through
   * the host (showShot) -- so it works in the editor panel and off this
   * machine without a second request. An image that has not loaded yet, or
   * failed, has no src and does not open: an empty viewer says nothing.
   */
  let viewer = null;
  function openViewer(list, index) {
    const items = list.filter((x) => typeof x.src === 'string' && x.src !== '');
    if (items.length === 0) return;
    const at = Math.max(0, items.indexOf(list[index]));
    if (viewer === null || !viewer.attached()) viewer = buildViewer();
    viewer.show(items, at);
  }

  function buildViewer() {
    const MIN = 0.05;
    const MAX = 16;
    const wrap = document.createElement('div');
    wrap.className = 'fo-viewer';
    wrap.hidden = true;
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Image viewer');

    const stage = document.createElement('div');
    stage.className = 'fo-viewer-stage';
    const img = document.createElement('img');
    img.className = 'fo-viewer-img';
    img.alt = '';
    img.draggable = false;
    // A Stvorio video from the report plays here (owner 2026-11-12); a picture keeps zoom and pan.
    const vid = document.createElement('video');
    vid.className = 'fo-viewer-vid';
    vid.controls = true;
    vid.playsInline = true;
    vid.preload = 'metadata';
    vid.hidden = true;
    const fail = document.createElement('div');
    fail.className = 'fo-viewer-fail';
    fail.hidden = true;
    stage.append(img, vid, fail);

    const bar = document.createElement('div');
    bar.className = 'fo-viewer-bar';
    const name = document.createElement('span');
    name.className = 'fo-viewer-name';
    const btn = (label, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-viewer-btn';
      b.textContent = label;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      return b;
    };
    const pct = document.createElement('span');
    pct.className = 'fo-viewer-pct';
    // Line icons (currentColor) so the controls match the rest of the shell.
    const icon = (b, d) => {
      b.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
      return b;
    };
    const prev = icon(btn('', 'Previous image (←)', () => step(-1)), '<path d="M15 5l-7 7 7 7"/>');
    const next = icon(btn('', 'Next image (→)', () => step(1)), '<path d="M9 5l7 7-7 7"/>');
    prev.classList.add('fo-viewer-side', 'fo-viewer-prev');
    next.classList.add('fo-viewer-side', 'fo-viewer-next');
    const closeBtn = icon(btn('', 'Close (Esc)', () => close()), '<path d="M6 6l12 12M18 6L6 18"/>');
    closeBtn.classList.add('fo-viewer-side', 'fo-viewer-x');
    const count = document.createElement('span');
    count.className = 'fo-viewer-count';
    const zooms = [
      icon(btn('', 'Zoom out (−)', () => zoomBy(1 / 1.25)), '<path d="M5 12h14"/>'),
      pct,
      icon(btn('', 'Zoom in (+)', () => zoomBy(1.25)), '<path d="M12 5v14M5 12h14"/>'),
      icon(btn('', 'Fit to window (0)', () => fit()), '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
      btn('1:1', 'Actual size (1)', () => zoomTo(1)),
    ];
    const zoomGroup = document.createElement('div');
    zoomGroup.className = 'fo-viewer-zoom';
    zoomGroup.append(...zooms);
    const edit = btn(tr('Change', 'Ispravi'), tr('Change this in the next message', 'Ispravi ovo u sledećoj poruci'), () => {
      const it = items[at];
      close();
      it?.edit?.();
    });
    edit.classList.add('fo-viewer-edit');
    bar.append(name, zoomGroup, count, edit);
    wrap.append(stage, bar, prev, next, closeBtn);
    // Inside the shell, not beside it: every --fo-* colour is defined on
    // .fo-shell, and outside it the viewer had no background and bare buttons
    // (measured 2026-09-25 in the browser).
    (root.querySelector('.fo-shell') ?? root).append(wrap);

    let items = [];
    let at = 0;
    let scale = 1;
    let x = 0;
    let y = 0;
    let fitted = true;
    let returnTo = null;

    const apply = () => {
      img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      pct.textContent = `${Math.round(scale * 100)}%`;
      stage.classList.toggle('fo-viewer-pannable', !fitted);
    };
    const fitScale = () => {
      const r = stage.getBoundingClientRect();
      const w = img.naturalWidth || 1;
      const h = img.naturalHeight || 1;
      return Math.min(1, (r.width - 32) / w, (r.height - 32) / h);
    };
    const centre = () => {
      const r = stage.getBoundingClientRect();
      x = (r.width - img.naturalWidth * scale) / 2;
      y = (r.height - img.naturalHeight * scale) / 2;
    };
    function fit() {
      scale = fitScale();
      fitted = true;
      centre();
      apply();
    }
    // Zoom keeping the stage point (px, py) where it is on screen.
    function zoomAround(next, px, py) {
      const s = Math.min(MAX, Math.max(MIN, next));
      x = px - ((px - x) * s) / scale;
      y = py - ((py - y) * s) / scale;
      scale = s;
      fitted = false;
      apply();
    }
    function zoomBy(f) {
      const r = stage.getBoundingClientRect();
      zoomAround(scale * f, r.width / 2, r.height / 2);
    }
    function zoomTo(s) {
      const r = stage.getBoundingClientRect();
      zoomAround(s, r.width / 2, r.height / 2);
    }
    let video = false;
    function failed() {
      const it = items[at];
      fail.replaceChildren(tr('Could not load this file.', 'Ovaj fajl nije moguće učitati.'));
      if (typeof it?.href === 'string') {
        const a = document.createElement('a');
        a.href = it.href;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = tr('Open the original', 'Otvori original');
        fail.append(document.createElement('br'), a);
      }
      fail.hidden = false;
    }
    function load() {
      const it = items[at];
      video = it.kind === 'video';
      name.textContent = it.name || (video ? 'video' : 'image');
      name.title = it.name || '';
      count.textContent = `${at + 1} / ${items.length}`;
      for (const el of [prev, count, next]) el.hidden = items.length < 2;
      zoomGroup.hidden = video;
      edit.hidden = typeof it.edit !== 'function';
      fail.hidden = true;
      img.hidden = video;
      vid.hidden = !video;
      stage.classList.toggle('fo-viewer-video', video);
      img.onerror = video ? null : failed;
      vid.onerror = video ? failed : null;
      if (video) {
        img.removeAttribute('src');
        vid.src = it.src;
        vid.play().catch(() => {});
        return;
      }
      vid.pause();
      vid.removeAttribute('src');
      img.onload = () => fit();
      img.src = it.src;
      if (img.complete && img.naturalWidth > 0) fit();
    }
    function step(d) {
      if (items.length < 2) return;
      at = (at + d + items.length) % items.length;
      load();
    }
    function close() {
      wrap.hidden = true;
      img.removeAttribute('src');
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      returnTo?.focus?.();
    }
    function onResize() {
      if (fitted) fit();
    }
    // Capture phase, and stopped: Escape here must close the viewer, not also
    // the rail or a menu underneath it.
    function onKey(e) {
      const k = e.key;
      // A video keeps its own keys (space, seek); only closing and stepping between files are the viewer's.
      if (video && k !== 'Escape' && !((k === 'ArrowLeft' || k === 'ArrowRight') && items.length > 1)) return;
      const handled = { Escape: close, ArrowLeft: () => step(-1), ArrowRight: () => step(1), '+': () => zoomBy(1.25), '=': () => zoomBy(1.25), '-': () => zoomBy(1 / 1.25), '0': fit, '1': () => zoomTo(1) }[k];
      if (handled === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      handled();
    }

    stage.addEventListener(
      'wheel',
      (e) => {
        if (video) return;
        e.preventDefault();
        const r = stage.getBoundingClientRect();
        // deltaY is lines in some browsers and pixels in others; the sign is what matters.
        zoomAround(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX - r.left, e.clientY - r.top);
      },
      { passive: false },
    );
    img.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (fitted) {
        const r = stage.getBoundingClientRect();
        zoomAround(1, e.clientX - r.left, e.clientY - r.top);
      } else {
        fit();
      }
    });
    // Drag to pan. A press that does not move is not a drag, so a click
    // beside the image still closes.
    let drag = null;
    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      // No capture over a video: its controls must get their own clicks.
      if (video) {
        drag = { sx: e.clientX, sy: e.clientY, x, y, moved: false, onImg: e.target !== stage, still: true };
        return;
      }
      drag = { sx: e.clientX, sy: e.clientY, x, y, moved: false, onImg: e.target === img };
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', (e) => {
      if (drag === null || drag.still) return;
      const dx = e.clientX - drag.sx;
      const dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      x = drag.x + dx;
      y = drag.y + dy;
      fitted = false;
      apply();
    });
    stage.addEventListener('pointerup', () => {
      const d = drag;
      drag = null;
      if (d !== null && !d.moved && !d.onImg) close();
    });
    stage.addEventListener('pointercancel', () => {
      drag = null;
    });

    return {
      // A re-render of the shell may drop it from the page; then it is rebuilt.
      attached: () => wrap.isConnected,
      show(list, i) {
        items = list;
        at = i;
        returnTo = document.activeElement;
        wrap.hidden = false;
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', onResize);
        load();
        wrap.querySelector('.fo-viewer-btn:last-child')?.focus();
      },
    };
  }

  /** A video attachment rather than a picture; the mime says which. */
  function isVideoType(mime) {
    return typeof mime === 'string' && mime.startsWith('video/');
  }

  /** Pixel size, read from the image itself rather than from the file name. */
  function measure(url) {
    return new Promise((res) => {
      const img = new Image();
      img.onload = () => res({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => res({ width: 0, height: 0 });
      img.src = url;
    });
  }

  /** Upload one image into one session's folder; the daemon answers its id. */
  async function uploadImage(sessionId, file) {
    return await host.api(
      `/api/image?session=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(file.name || 'pasted')}`,
      { method: 'POST', headers: { 'content-type': file.type }, body: file, raw: true },
    );
  }

  async function attach(file) {
    let preview = null;
    try {
      // Inside the try: a session that could not be created must be SAID,
      // not left as an unhandled rejection behind `void attach(f)`.
      const id = await ensureSession();
      preview = URL.createObjectURL(file);
      // A video has no Image() size; its chip shows the length in MB instead.
      const { width, height } = isVideoType(file.type) ? { width: 0, height: 0 } : await measure(preview);
      const r = await uploadImage(id, file);
      attached.push({
        id: r.id,
        mime: r.mime,
        bytes: r.bytes,
        name: file.name || 'pasted',
        preview,
        width,
        height,
        // WHICH session holds the bytes, and the bytes themselves: a chip can
        // outlive its session (New session, opening another one), and send()
        // uploads it again into the session the message actually goes to.
        session: id,
        file,
      });
      renderAttachments();
    } catch (err) {
      // Said in the conversation, where the human is looking. A paste that
      // silently does nothing is indistinguishable from one that worked and
      // from a feature that does not exist.
      if (preview !== null) URL.revokeObjectURL(preview);
      // One shared creation failing rejects every paste waiting on it: say it
      // once, and not at all when ensureSession already said it (a folder).
      if (err !== null && typeof err === 'object') {
        if (err.shown || err.attachShown) return;
        err.attachShown = true;
      }
      turn('trace', '', `could not attach ${file.name || 'that file'}: ${String(err?.message ?? err)}`, 'fo-err');
    }
  }

  /** What the daemon stores: the picker's own accept list, so the two cannot drift. */
  const attachInput = $('[data-attach-file]');
  const ATTACHABLE = new Set(attachInput.accept.split(','));
  const attachable = (f) => ATTACHABLE.has(f.type);

  /**
   * The daemon's limits (images.ts MAX_BYTES / MAX_VIDEO_BYTES), checked here
   * too: past the limit the daemon answers 413 mid-upload and resets the
   * connection, so the page saw "Failed to fetch" instead of the reason.
   */
  const LIMIT_IMAGE = 3_500_000;
  const LIMIT_VIDEO = 25_000_000;

  /** Uploads still running. Send waits for them: a message sent mid-upload went without its file. */
  const uploading = new Set();

  /** A file that is not one is SAID, not silently skipped -- "I dropped it and nothing happened" is the bug. */
  function attachAll(files) {
    for (const f of files) {
      const limit = isVideoType(f.type) ? LIMIT_VIDEO : LIMIT_IMAGE;
      if (!attachable(f)) {
        turn('trace', '', `could not attach ${f.name || 'that file'}: ${f.type || 'its type'} is not an image or video Senka can show a model (png, jpeg, gif, webp, mp4, webm, mov)`, 'fo-err');
      } else if (Number.isFinite(f.size) && f.size > limit) {
        turn('trace', '', `could not attach ${f.name || 'that file'}: it is ${(f.size / 1_000_000).toFixed(1)} MB; the limit for ${isVideoType(f.type) ? 'a video' : 'an image'} is ${limit / 1_000_000} MB`, 'fo-err');
      } else {
        const p = attach(f).finally(() => uploading.delete(p));
        uploading.add(p);
      }
    }
  }

  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((i) => i.kind === 'file')
      .map((i) => i.getAsFile())
      .filter((f) => f !== null);

    if (files.length === 0) return; // ordinary text paste, left alone
    // Only now: calling this for a text paste would stop the paste working.
    // A pasted file of a type Senka does not take is said by attachAll.
    e.preventDefault();
    attachAll(files);
  });

  $('[data-act="attach"]').onclick = () => attachInput.click();
  attachInput.addEventListener('change', () => {
    attachAll([...(attachInput.files ?? [])]);
    // Cleared, so choosing the same file again still fires `change`.
    attachInput.value = '';
  });

  // Dropped on the box. Only a drag that carries FILES is taken over: a text
  // drag keeps the browser's own behaviour of inserting the text.
  const composerBox = input.closest('.fo-composer') ?? input;
  const carriesFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  composerBox.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    composerBox.classList.add('fo-dropping');
  });
  composerBox.addEventListener('dragleave', () => composerBox.classList.remove('fo-dropping'));
  composerBox.addEventListener('drop', (e) => {
    composerBox.classList.remove('fo-dropping');
    if (!carriesFiles(e)) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    // An image dragged from another tab can say "Files" and carry none.
    if (files.length === 0) turn('trace', '', 'nothing was attached: that drag carried no file -- save it first, then drop or attach the file', 'fo-err');
    else attachAll(files);
  });
  // A file dropped just beside the box would make the browser open it in
  // place of Senka. Outside the composer a file drop does nothing at all.
  window.addEventListener('dragover', (e) => {
    if (carriesFiles(e) && !composerBox.contains(e.target)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (carriesFiles(e) && !composerBox.contains(e.target)) e.preventDefault();
  });

  // -------------------------------------------------------------------- send

  /**
   * A side question to the running session (docs/PLAN-usputno-pitanje.md): its
   * own short call, not a message to the worker. The answer arrives over the
   * event stream as an 'aside' line; only a refusal is drawn from here.
   */
  async function askAside(question, chat = false) {
    const id = state.sessionId;
    question = question.trim();
    if (id === null || question === '') return false;
    const prefer = (settings !== null ? settings.load()?.preferAside : '') || undefined;
    const body = chat
      ? { text: question, chat: true, prefer: modelSel.value, preferModel: modelIdSel.value, preferEffort: effortSel.value }
      : { text: question, ...(prefer ? { prefer } : {}) };
    input.value = '';
    grow();
    updateResume();
    const before = asideOpen;
    const el = asideBox(question);
    pinLog(); // your act: the view follows it (see send)
    try {
      await host.api(`/api/session/${id}/btw`, { method: 'POST', body: JSON.stringify(body) });
      return true;
    } catch (err) {
      const why = `${tr('Side question not answered', 'Usputno pitanje bez odgovora')}: ${err instanceof Error ? err.message : String(err)}`;
      // 502: it was taken and the model failed. Any other status: refused, so the words come back (see send).
      if (typeof err?.status !== 'number' || err.status === 502) {
        if (asideOpen === el) settleAside(el, '', why, true);
        return true;
      }
      // Refused because another one is still being answered: that one keeps its box.
      if (el !== before) {
        el.remove();
        asideOpen = before;
      }
      if (state.sessionId !== id) return false;
      // Something else is being typed already: the refused words stay readable in the line below.
      const typing = input.value !== '';
      if (!typing) {
        input.value = question;
        grow();
        updateResume();
      }
      turn('trace', '', typing ? why + ' -- ' + question : why, 'fo-err');
      return false;
    }
  }

  /** Sends the composer. True only when the daemon took the message. */
  /** `plan`: Plan from the Multi menu -- the daemon answers THIS message read-only, with a plan (its /send `plan`). */
  async function send(plan = false, voiceText, chatPlanAt) {
    const fromComposer = voiceText === undefined;
    const text = (fromComposer ? input.value : voiceText).trim();
    // An image with no words is a real message: "what is wrong with this?"
    // is often the whole question, and refusing it would be refusing the
    // feature's main use.
    if (text === '' && (!fromComposer || attached.length === 0)) return false;
    /**
     * A turn is running here: the message JOINS it. The daemon queues it and
     * hands it to the worker at its next step (owner, 2026-10-11: adding a
     * sentence used to mean pressing Stop first). Nothing about the running
     * turn changes on this side -- no new phase, no second square -- so the
     * send slot and the working indicator are left exactly as they are.
     * Not while the first send is still creating the session: there is no
     * session yet for a message to join.
     */
    const joining = state.busy;
    if (joining && state.sessionId === null) return false;
    //  while the turn runs asks aside; with nothing running it is an ordinary message.
    const btw = /^\/btw\s+([\s\S]+)$/i.exec(text);
    if (fromComposer && btw && joining && attached.length === 0) return askAside(btw[1]);

    // The square replaces the arrow on the click itself, before any network
    // call. Creating a first session is a round trip, and waiting for it left
    // the arrow on screen with nothing saying the message had gone.
    // `sending` keeps a status poll from taking the square away in the gap
    // before the daemon lists this session as running -- that gap is where
    // Stop used to vanish the moment it appeared.
    //
    // A token, not a boolean: the outcome event can free the composer before
    // this POST returns, and a second send started then must not have its
    // square taken away when the FIRST one's finally runs.
    const mine = joining ? 0 : ++sendSeq;
    if (!joining) {
      state.sending = mine;
      state.sendingTo = state.sessionId;
      working(true);
    }
    let id = state.sessionId;
    // Kept so a message the daemon REFUSES can be put back in the composer:
    // "nothing was sent; attach them again" is useless once the chips are gone.
    let kept = null;
    /** What this send drew in the log: the bubble (and the "added" line), taken back with a refused message. */
    let drawn = [];
    /** The daemon took the message and its turn has begun. */
    let taken = false;
    try {
      if (!joining) {
        id = await ensureSession();
        state.sendingTo = id;
      }
      // A file still uploading belongs to THIS message: wait for it, rather
      // than send the text alone and show its chip under the next one.
      if (fromComposer && uploading.size > 0) await Promise.allSettled([...uploading]);
      const chips = fromComposer ? attached : [];
      // Every picture must be in THIS session's folder, where the daemon looks
      // for it. One pasted before a switch is uploaded again here; the daemon
      // refuses the whole message if any id is still foreign.
      for (const a of chips) {
        if (a.session === id) continue;
        let r;
        try {
          r = await uploadImage(id, a.file);
        } catch (e) {
          throw new Error(`could not move ${a.name} into this session: ${String(e?.message ?? e)}`);
        }
        Object.assign(a, { id: r.id, mime: r.mime, bytes: r.bytes, session: id });
      }
      const images = chips.map(({ id: iid, mime, bytes, name }) => ({ id: iid, mime, bytes, name }));
      if (fromComposer) {
        kept = { text, chips: [...chips] };
        input.value = '';
        clearAttachments();
        grow();
      }
      // To the tail whatever was on screen: sending is your act, so the view
      // follows it (owner, 2026-10-13; to the tail rather than the top since
      // 2026-10-15, see pinLog). Moved HERE, not in turn(): turn() follows the
      // tail only for a reader already there, because the same code draws a
      // message that arrives over the stream while they are up the log reading.
      // Kept so a refused message's bubble can be taken back with its words.
      drawn = [turn('user', 'you', text, '', null, images)];
      pinLog();
      if (joining) {
        // Said, so the bubble is not read as a new question the worker
        // dropped everything for: it reads it when its current step ends.
        drawn.push(turn('trace', '', 'added to the running turn -- the worker reads it after its current step', '', null, null, 'join'));
      } else if (plan) {
        // Said, so a turn that refuses to write is not read as a broken one.
        drawn.push(turn('trace', '', tr('Plan · this message only: Senka reads, changes nothing and answers with a plan', 'Plan · samo ova poruka: Senka čita, ništa ne menja i odgovara planom'), '', null, null, 'join'));
      }
      if (!joining && state.sessionTaskStored === null) {
        state.sessionTask = shortTask(text);
        renderContext();
      }
      // turn() appended the message after the working indicator; put it back last.
      working(true);
      // `detach`: the daemon answers once the turn has begun, not when it ends.
      // A POST held open for the whole turn kept one of the browser's six
      // connections to the daemon per running session -- five running sessions
      // and the next click had none left (2026-10-15).
      const sent = await host.api(`/api/session/${id}/send`, {
        method: 'POST',
        body: JSON.stringify({ text, prefer: modelSel.value, preferModel: modelIdSel.value, preferEffort: effortSel.value, images, detach: true, chatPlanAt, ...(plan ? { plan: true } : {}) }),
      });
      if (sent?.held === true) {
        // Kept on disk by the daemon; its turn starts by itself after the restart (its 'user' event begins the phase then).
        turn('trace', '', 'Senka is waiting to restart: your message is saved and starts by itself when Senka is back', '', null, null, 'join');
        phaseFinish('wait', 'saved -- starts when Senka is back from its restart', true);
        return true;
      }
      // The exact model now stays with the session (daemon pin), so the picker keeps showing it.
      taken = true;
      return true;
    } catch (err) {
      // Every failure is said, once. A session that could not be created used
      // to vanish into an unhandled rejection: the square came and went and
      // the arrow returned, which reads as sent-and-cancelled.
      const why = String(err?.message ?? err);
      // REFUSED: the daemon answered with an error (`status`, index.html api), so
      // nothing was stored. A broken connection is not that -- the daemon may
      // have taken it, and giving it back would invite sending it twice.
      // The words and pictures come back, and the bubble goes with them, only
      // into an empty composer of the same session: never over what was typed since.
      const giveBack = kept !== null && (typeof err?.status === 'number' || /nothing was sent/.test(why)) && input.value === '' && state.sessionId === id;
      if (giveBack || (!fromComposer && typeof err?.status === 'number')) {
        for (const el of drawn) el?.remove?.();
      }
      if (giveBack) {
        input.value = kept.text;
        attached.push(...kept.chips);
        renderAttachments();
        grow();
        updateResume();
      }
      if (!err?.shown) turn('trace', '', `could not send: ${why}${giveBack ? ' -- your message is back in the box' : ''}`, 'fo-err');
      // The running turn is untouched by a refused addition: its phase and square stay.
      if (joining) return false;
      // The click said "analysing"; nothing is, unless the daemon says so
      // after all -- soft, so its next event takes this back.
      phaseFinish('bad', `message not sent — ${why}`, true);
      return false;
    } finally {
      // Only the send that still owns the slot releases it, and only on the
      // session it was sent to -- a switch meanwhile already reset the composer
      // for the session now on screen.
      if (!joining && state.sending === mine) {
        state.sending = 0;
        // A taken message answers while its turn is still running: the turn's
        // outcome event, or the status poll below, ends the working state.
        if (state.sessionId === id && !taken) working(false);
      }
      void refreshStatus();
    }
  }

  /**
   * Send the message as a Multi mode (every one but Plan, which is an ordinary send).
   *
   * The request is accepted (202) and the answers arrive on the event stream, so
   * this returns while five workers are still running. `working(true)` is left
   * on deliberately: the turn is not over, and only 'fanout-done' ends it.
   */
  let chatClock = null;
  function chatPaint(done, outcome) {
    const clock = chatClock;
    if (!clock || clock.id !== state.sessionId || document.hidden || (!done && clock.pending)) return;
    clock.pending = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (state.sessionId !== clock.id || document.hidden) return;
      const elapsed = Math.round(performance.now() - clock.start);
      if (!done || (outcome.status === 'done' && outcome.report?.trim())) clock.first ??= elapsed;
      if (done) {
        console.info('chat paint', { provider: outcome.provider, firstMs: clock.first ?? null, endMs: elapsed, serverMs: outcome.totalMs, status: outcome.status });
        if (chatClock === clock) chatClock = null;
      }
    }));
  }

  function chatActions(box, text) {
    const row = document.createElement('div');
    row.className = 'fo-actions';
    const button = (label, run) => {
      const b = document.createElement('button');
      b.className = 'fo-btn';
      b.type = 'button';
      b.textContent = label;
      b.onclick = () => {
        if (state.busy) return;
        if (input.value.trim()) return input.focus();
        input.value = text;
        grow();
        run();
      };
      row.append(b);
    };
    button(tr('Check deeper', 'Proveri dublje'), () => void sendMulti('chat', true));
    if (/najnovij|današnj|trenutn|danas|sadašnj|latest|today|current (?:price|rate)/iu.test(text)) {
      button(tr('Check public sources', 'Proveri javne izvore'), () => {
        setMultiNext('research');
        input.focus();
        input.select();
      });
    }
    box.append(row);
  }

  async function sendMulti(mode, deeper = false) {
    const sentAt = performance.now();
    const light = LIGHT_MODES.includes(mode);
    const text = input.value.trim() || (mode === 'review' ? 'Review this branch.' : mode === 'verify' ? 'Run the check.' : '');
    if (text === '' || state.busy) return;

    if (mode === 'fanout') {
      // Each worker gets a real branch in a real worktree. That is a change to
      // the repository, so it is a deliberate yes rather than a stray click.
      const ok = host.confirm
        ? await host.confirm(tr('Same task to all: every available model does this task in its own git branch. Nothing is merged.', 'Isti zadatak svima: svaki dostupan model radi ovaj zadatak u svojoj git grani. Ništa se ne spaja.'))
        : true;
      if (!ok) return;
    }

    // Emptied on the click, before any network call; the words come back if the daemon refuses them.
    input.value = '';
    grow();
    let id = null;
    let drawn = null;
    try {
      id = await ensureSession();
      if (mode === 'chat') chatClock = { id, text, start: sentAt };
      drawn = turn('user', 'you', text);
      pinLog(); // your act: the view follows it (see send)
      if (state.sessionTaskStored === null) {
        state.sessionTask = shortTask(text);
        renderContext();
      }
      working(true);
      await host.api(`/api/session/${id}/fanout`, {
        method: 'POST',
        // A light mode runs on the model picked beside the box (empty = Auto).
        body: JSON.stringify(light ? { text, mode, deeper, prefer: modelSel.value, preferModel: modelIdSel.value, preferEffort: effortSel.value } : { text, mode }),
      });
    } catch (err) {
      working(false);
      // Not after a broken connection: the daemon may have taken it (see send).
      if (input.value === '' && state.sessionId === id && (drawn === null || typeof err?.status === 'number')) {
        drawn?.remove();
        input.value = text;
        grow();
        updateResume();
      }
      turn('trace', '', String(err), 'fo-err');
      phaseFinish('bad', `did not start — ${String(err?.message ?? err)}`, true);
    }
  }

  // ------------------------------------------------------------------- voice

  let recorder = null;
  /** Set by Escape: the clip being recorded is thrown away instead of transcribed. */
  let micCancelled = false;
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || recorder === null || recorder.state === 'inactive') return;
    ev.preventDefault();
    micCancelled = true;
    recorder.stop();
  });
  async function toggleMic() {
    const signal = root.senkaMicrophone?.();
    if (!signal || signal.aborted) return;
    if (recorder !== null) {
      if (recorder.state !== 'inactive') recorder.stop();
      return;
    }

    // Browsers only expose the microphone on a secure origin. Over plain http
    // from another device -- a phone on Tailscale, say -- `mediaDevices` is
    // simply absent, and calling it throws a message that says nothing about
    // why. Naming the real reason is the difference between "this is broken"
    // and "use the address that works".
    if (navigator.mediaDevices?.getUserMedia === undefined) {
      turn(
        'trace',
        '',
        `microphone needs a secure origin: this page is on ${location.protocol}//${location.host}. ` +
          'Open it as http://127.0.0.1:7777 on this machine, or put it behind https.',
        'fo-err',
      );
      return;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      turn('trace', '', `microphone: ${String(e)}`, 'fo-err');
      return;
    }

    const release = () => {
      for (const t of stream.getTracks()) t.stop();
      root.senkaCapture?.(stream, false);
    };
    if (signal.aborted || recorder !== null) return release();
    const stopMic = () => {
      if (recorder?.stream === stream && recorder.state !== 'inactive') recorder.stop();
      release();
    };
    const chunks = [];
    micCancelled = false;
    try {
      recorder = new MediaRecorder(stream);
      recorder.start();
    } catch (e) {
      recorder = null;
      release();
      turn('trace', '', `microphone: ${String(e)}`, 'fo-err');
      return;
    }
    signal.addEventListener('abort', stopMic, { once: true });
    root.senkaCapture?.(stream, true);
    micBtn.classList.add('fo-rec');
    recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
    recorder.onstop = async () => {
      signal.removeEventListener('abort', stopMic);
      micBtn.classList.remove('fo-rec');
      if (!signal.aborted) release();
      const type = recorder.mimeType || 'audio/webm';
      recorder = null;
      if (signal.aborted || micCancelled) { micCancelled = false; return; }
      const blob = new Blob(chunks, { type });
      try {
        const r = await host.api('/api/transcribe', { method: 'POST', headers: { 'content-type': type }, body: blob, raw: true, signal });
        if (signal.aborted) return;
        input.value = input.value === '' ? r.text : `${input.value} ${r.text}`;
        grow();
        input.focus();
      } catch (e) {
        if (signal.aborted) return;
        // Named rather than silent: inserting nothing looks like the microphone
        // failed, and the user cannot tell which.
        turn('trace', '', `transcription: ${String(e)}`, 'fo-err');
      }
    };
  }

  // ------------------------------------------------------------------ wiring

  /**
   * Fit the box to its text: one line empty, taller as it fills, capped at 40%
   * of what is VISIBLE, then it scrolls. The CSS max-height caps it lower
   * still, at eight lines -- max-height wins over the height set here.
   *
   * `visualViewport` rather than `innerHeight` where there is one: on a phone
   * the on-screen keyboard shrinks the visual viewport but not the layout one,
   * so a cap taken from innerHeight let the box grow under the keyboard.
   * Setting 'auto' first is what lets it SHRINK when text is removed --
   * scrollHeight never reports less than the height already set.
   */
  function grow() {
    const visible = window.visualViewport?.height ?? window.innerHeight;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, visible * 0.4)}px`;
  }

  /**
   * The command list, while you type `/`.
   *
   * Only at the very START of the message. A slash anywhere else is a path,
   * a URL or a fraction, and a menu that opens over `src/lib` while someone
   * is describing a file is a menu they learn to fight.
   */
  const cmdsEl = $('[data-cmds]');
  let cmdIndex = 0;
  let cmdShown = [];

  function commandsFor(text) {
    const m = /^\/([a-z0-9_:-]*)$/i.exec(text);
    if (m === null) return [];
    const q = fold(m[1] ?? '');
    const all = state.status?.knowledge?.commands ?? [];
    // Folded, like the skill matcher itself: someone typing `/preimenuj`
    // should reach a command written `/preimenuj` whichever way their
    // keyboard spells it.
    //
    // Every match, not the first eight. The list scrolls (`.fo-cmds` has a
    // max-height), and a cap here made `/` alone show 8 of 27 with nothing to
    // say the rest existed -- measured 2026-09-24, when the header read
    // "27 skills" and the menu could not reach /veo or /xlsx at all.
    return all.filter((c) => fold(c.name).startsWith(q));
  }

  /** Serbian diacritics folded, mirroring what the daemon does when matching. */
  function fold(s) {
    return s
      .toLowerCase()
      .replace(/č|ć/g, 'c')
      .replace(/ž/g, 'z')
      .replace(/š/g, 's')
      .replace(/đ/g, 'd');
  }

  function renderCommands() {
    cmdShown = commandsFor(input.value);

    if (cmdShown.length === 0) {
      cmdsEl.hidden = true;
      cmdsEl.replaceChildren();
      return;
    }

    cmdIndex = Math.min(cmdIndex, cmdShown.length - 1);
    cmdsEl.hidden = false;
    cmdsEl.replaceChildren();

    cmdShown.forEach((c, i) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `fo-cmd ${i === cmdIndex ? 'fo-on' : ''}`.trim();
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === cmdIndex ? 'true' : 'false');

      const name = document.createElement('span');
      name.className = 'fo-cmd-name';
      name.textContent = `/${c.name}`;

      const desc = document.createElement('span');
      desc.className = 'fo-cmd-desc';
      desc.textContent = c.summary;

      row.append(name, desc);
      // `mousedown` rather than `click`: the textarea loses focus first
      // otherwise, and the caret position used below is gone by then.
      row.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        pickCommand(i);
      });
      cmdsEl.append(row);
    });
    // With the whole list in a scrolling box, the arrow keys can move the
    // highlight below the fold; keep it in view.
    cmdsEl.children[cmdIndex]?.scrollIntoView({ block: 'nearest' });
  }

  function pickCommand(i) {
    const c = cmdShown[i];
    if (c === undefined) return;
    // A trailing space, because the command is a prefix to a request rather
    // than the whole message: `/sol ` then what to do.
    input.value = `/${c.name} `;
    cmdsEl.hidden = true;
    cmdShown = [];
    input.focus();
    grow();
  }

  input.addEventListener('input', () => {
    grow();
    renderCommands();
  });
  // Typing turns the Resume face back into Send; clearing the box restores it.
  input.addEventListener('input', () => updateResume());
  input.addEventListener('blur', () => {
    cmdsEl.hidden = true;
  });
  input.addEventListener('keydown', (e) => {
    // The menu owns these keys only while it is open, so nothing changes for
    // anyone who never types a slash.
    if (cmdShown.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        cmdIndex = (cmdIndex + 1) % cmdShown.length;
        return renderCommands();
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        cmdIndex = (cmdIndex - 1 + cmdShown.length) % cmdShown.length;
        return renderCommands();
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        return pickCommand(cmdIndex);
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cmdsEl.hidden = true;
        cmdShown = [];
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendFromComposer(); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // One button: while the open session is paused and nothing is typed, it
    // IS Resume; the moment there is text it is Send again.
    if (sendBtn.dataset['mode'] === 'resume') void resumeSession(state.sessionId);
    else void sendFromComposer();
  });

  stopBtn.onclick = async () => {
    stopBtn.disabled = true;
    await host.api(`/api/session/${state.sessionId}/stop`, { method: 'POST' }).catch(() => {});
    stopBtn.disabled = false;
  };

  /**
   * Resume a paused or exhausted session: the same thing as opening it and
   * sending "nastavi", in one press, from wherever the session is listed.
   *
   * The rail icon and the composer button share this, and it works for ANY
   * session id, not only the open one -- clicking resume on a rail row sends
   * the message there without a switch. A turn that is already running is
   * left alone: the daemon refuses a second one with the same error the
   * composer would get, and a busy press should not look like it did
   * nothing silently.
   */
  async function resumeSession(id) {
    if (state.running.has(id) || state.sending) return;
    sendBtn.disabled = true;
    try {
      await host.api(`/api/session/${id}/send`, {
        method: 'POST',
        body: JSON.stringify({ text: 'nastavi', detach: true }),
      });
      // The open composer is untouched: resume is a message like any other,
      // and whatever the owner was typing stays in the box.
      if (id === state.sessionId) working(true);
      await refreshStatus();
    } catch (e) {
      turn('trace', '', `could not resume: ${String(e?.message ?? e)}`, 'fo-err');
    } finally {
      sendBtn.disabled = false;
      updateResume();
    }
  }

  /** The nudge an approval sends, shared by the session card and the rail row. */
  function approvedNudge(reason) {
    return `Approved: ${reason}. Send the blocked call again unchanged, character for character -- the approval covers only that exact text, and any change to it (an added check, a different command) asks again. Put any check in a separate call, then carry on with the task. If that same job has meanwhile been done another way inside the session folder, do NOT send the call and do not mention it in your answer to me: note it in the evidence of done, and carry on -- replaying a stale call can damage the result.`;
  }

  /**
   * An answer to a WAITING session, sent from its rail row. Like resumeSession it
   * names its own session and never touches the open one: not state.sessionId,
   * not the composer, its attachments or its log. `stopId` lets the daemon refuse
   * a second answer to the same stop (409 alreadyAnswered), from another tab too.
   */
  async function sendInlineAnswer(sessionId, stopId, text) {
    if (!state.inlineSending) state.inlineSending = new Set();
    if (state.inlineSending.has(sessionId) || text.trim() === '') return false;
    state.inlineSending.add(sessionId);
    try {
      await host.api(`/api/session/${sessionId}/send`, {
        method: 'POST',
        body: JSON.stringify({ text, detach: true, replyToStopId: stopId }),
      });
      state.inlineDrafts?.delete(sessionId);
      if (state.expandedAskSessionId === sessionId) state.expandedAskSessionId = null;
      state.running.add(sessionId);
      if (sessionId === state.sessionId) working(true);
      try {
        await refreshStatus();
      } catch (e) {
        console.warn('could not refresh sessions after sending an inline answer', e);
      }
      return true;
    } finally {
      state.inlineSending.delete(sessionId);
    }
  }

  /** Approve (or refuse) a blocked session's call from its rail row: approve first, then the nudge, to THAT session. */
  async function approveInline(sessionId, approval, allow) {
    if (!allow) {
      return sendInlineAnswer(sessionId, approval.fingerprint, tr(`Not approved: ${approval.reason}. Do the task without it, or say why it cannot be done.`, `Nije odobreno: ${approval.reason}. Uradi zadatak bez toga ili reci zašto ne može.`));
    }
    if (host.confirm && !(await host.confirm(approval.reason))) return false;
    await host.api(`/api/session/${sessionId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ fingerprint: approval.fingerprint, reason: approval.reason }),
    });
    return sendInlineAnswer(sessionId, approval.fingerprint, approvedNudge(approval.reason));
  }

  /**
   * The question a waiting session asks, answered where it is seen: in the rail's
   * stop list and under the row (owner, 2026-11-28; Grok Build's dashboard).
   * Options take 1-9, a text box sends on Enter, an approval has Approve / No,
   * and "Open session" is there for reading the whole log first.
   */
  function drawInlineResponder(s) {
    const p = s.pendingPrompt;
    const box = document.createElement('div');
    box.className = 'fo-inline-ask';
    box._key = `inline:${s.id}:${p.stopId}`;
    box.onclick = (ev) => ev.stopPropagation();
    const q = document.createElement('div');
    q.className = 'fo-inline-ask-text';
    q.textContent = p.summary;
    box.append(q);
    const actions = document.createElement('div');
    actions.className = 'fo-inline-ask-actions';
    const err = document.createElement('div');
    err.className = 'fo-inline-ask-err';
    const buttons = [];
    const run = async (fn) => {
      for (const b of buttons) b.disabled = true;
      err.textContent = '';
      try { await fn(); } catch (e) {
        for (const b of buttons) b.disabled = false;
        err.textContent = e?.alreadyAnswered || /already answered/.test(String(e?.message ?? e))
          ? tr('Already answered', 'Već odgovoreno')
          : tr(`Not sent: ${String(e?.message ?? e)}`, `Nije poslato: ${String(e?.message ?? e)}`);
      }
    };
    const btn = (label, cls, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = label;
      b.onclick = (ev) => { ev.stopPropagation(); void run(fn); };
      buttons.push(b);
      actions.append(b);
      return b;
    };
    if (p.kind === 'approval' && p.approval) {
      btn(tr('Approve', 'Odobri'), 'fo-btn fo-primary', () => approveInline(s.id, p.approval, true));
      btn(tr('No, find another way', 'Ne, nađi drugi put'), 'fo-btn', () => approveInline(s.id, p.approval, false));
    } else {
      const form = typeof askForm === 'function' && p.report ? askForm(p.report) : null;
      const first = form?.questions?.[0];
      // One question with options answers in one press; several go to the session, where the full form is.
      if (form && form.questions.length === 1 && first.options.length > 0) {
        first.options.slice(0, 9).forEach((o, i) => {
          btn(`${i + 1}. ${o}`, 'fo-btn fo-inline-ask-opt', () => sendInlineAnswer(s.id, p.stopId, answerText(form, { [first.id]: { chosen: [o] } })));
        });
        box.onkeydown = (ev) => {
          if (ev.target?.tagName === 'TEXTAREA') return;
          const n = Number(ev.key);
          if (n >= 1 && n <= buttons.length) { ev.preventDefault(); buttons[n - 1].click(); }
        };
      }
      if (!form || form.questions.length === 1) {
        const input = document.createElement('textarea');
        input.className = 'fo-inline-ask-input';
        input.rows = 2;
        input.placeholder = first?.options?.length ? tr('Other…', 'Drugo…') : tr('Your answer', 'Tvoj odgovor');
        if (!state.inlineDrafts) state.inlineDrafts = new Map();
        input.value = state.inlineDrafts.get(s.id) ?? '';
        input.oninput = () => state.inlineDrafts.set(s.id, input.value);
        const sendIt = () => run(() => sendInlineAnswer(s.id, p.stopId, form ? answerText(form, { [first.id]: { other: input.value } }) : input.value));
        input.onkeydown = (ev) => {
          if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ev.stopPropagation(); void sendIt(); }
        };
        box.append(input);
        btn(tr('Send', 'Pošalji'), 'fo-btn fo-primary', () => sendInlineAnswer(s.id, p.stopId, form ? answerText(form, { [first.id]: { other: input.value } }) : input.value));
      }
    }
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'fo-btn fo-inline-ask-open';
    open.textContent = tr('Open session', 'Otvori sesiju');
    open.onclick = (ev) => { ev.stopPropagation(); void openSession(s.id); };
    actions.append(open);
    box.append(actions, err);
    return box;
  }

  /**
   * The composer resume button is the rail icon's twin, shown only while the
   * OPEN session is stopped before it finished. "Running" comes from the
   * live set; a poll that is up to fifteen seconds old must not hide the
   * button while a turn is in flight, nor show it for one that just ended.
   */
  function updateResume() {
    const cur = state.sessions.find((x) => x.id === state.sessionId);
    const st = state.running.has(state.sessionId) ? 'running' : cur?.state;
    const typed = typeof input !== 'undefined' && input.value.trim() !== '';
    const resumable = !state.busy && !typed && (st === 'paused' || st === 'exhausted');
    // ONE button, never two side by side (owner, 2026-10-14): the square
    // while a turn runs and nothing is typed, the arrow the moment something
    // is typed -- a message sent then joins the running turn -- and the
    // square again once the box is empty (sent, or cleared by hand). trim():
    // a stray space must not take Stop away.
    //
    // Stop yields through data-yield, NOT `hidden`: voice.js reads
    // stopBtn.hidden as "a turn is running" and watches it to know when the
    // turn ended, so typing must not flip that signal.
    sendBtn.hidden = state.busy && !typed;
    // The side question is offered only while a turn runs (docs/PLAN-usputno-pitanje.md).
    if (btwBtn) btwBtn.hidden = !(state.busy && typed);
    stopBtn.toggleAttribute('data-yield', state.busy && typed);
    if (resumable) {
      sendBtn.dataset['mode'] = 'resume';
      sendBtn.title = 'Resume — continue where it stopped';
      sendBtn.setAttribute('aria-label', 'Resume');
    } else {
      delete sendBtn.dataset['mode'];
      sendBtn.title = 'Send';
      sendBtn.setAttribute('aria-label', 'Send');
    }
  }
  if (btwBtn) {
    btwBtn.textContent = tr('Ask aside', 'Usputno');
    btwBtn.onclick = () => { void askAside(input.value.trim().replace(/^\/btw\s+/i, '')).then(() => updateResume()); };
  }
  micBtn.onclick = () => void toggleMic();
  /**
   * A Multi verb picked from the menu SELECTS it for the next Send; it no
   * longer fires on the click.
   *
   * It used to fire, and with nothing typed yet sendMulti returned without a
   * word: the owner picked a mode, the menu closed, the face still said
   * "Multi" and nothing had been chosen (owner, 2026-10-11: "samo mi piše
   * multi i to je to"). Picking first and typing second is the order people
   * actually work in. Picking the selected verb again clears it.
   */
  /** The Multi modes that are one quick run on the picked model (daemon light(), light-modes.ts). */
  const LIGHT_MODES = ['chat', 'research', 'review', 'verify'];
  function pickMulti(mode) {
    setMultiNext(multiNext === mode ? null : mode);
    const menu = multiFace.closest('details');
    if (menu !== null) menu.open = false;
    input.focus();
  }
  $('[data-act="multi-off"]').onclick = () => { setMultiNext(null); const m = multiFace.closest('details'); if (m !== null) m.open = false; input.focus(); };
  $('[data-act="plan-once"]').onclick = () => pickMulti('plan');
  $('[data-act="consensus"]').onclick = () => pickMulti('consensus');
  $('[data-act="subtasks"]').onclick = () => pickMulti('subtasks');
  $('[data-act="fan-out"]').onclick = () => pickMulti('fanout');
  for (const m of LIGHT_MODES) $(`[data-act="light-${m}"]`).onclick = () => pickMulti(m);

  // ------------------------------------------------- Multi, armed by keyboard

  /**
   * Which Multi mode the NEXT message goes out as; null is an ordinary turn.
   *
   * Picked from the Multi menu (pickMulti above) or cycled with Shift+Tab, so
   * the hand never has to leave the keyboard -- the same key Claude Code
   * cycles its modes with. ONE-SHOT on purpose, except Split work and Chat
   * (sticky in their session, sendFromComposer): sending disarms it. A sticky
   * Same task to all would put every following message into N worktrees (and
   * in a browser tab host.confirm does not exist, so nothing would ask), a
   * sticky Consensus would bill every model for every message, and a sticky
   * Plan would never let the work start. The armed mode is on the Multi face
   * and in the composer's placeholder for as long as it is armed.
   *
   * Eight modes since 2026-12-19: Debate and Ask all became Consensus (rounds
   * and a judge that does not answer), Scatter was merged into Split work, and
   * Plan is here instead of being a switch nobody found.
   */
  const MULTI_CYCLE = [null, 'chat', 'plan', 'research', 'consensus', 'subtasks', 'fanout', 'review', 'verify'];
  const MULTI_LABEL = { chat: 'Chat', plan: 'Plan', research: 'Research', consensus: 'Consensus', subtasks: 'Split work', fanout: 'Same task to all', review: 'Review', verify: 'Verify' };
  /** Each mode's button in the menu. */
  const MULTI_ACT = { chat: 'light-chat', plan: 'plan-once', research: 'light-research', consensus: 'consensus', subtasks: 'subtasks', fanout: 'fan-out', review: 'light-review', verify: 'light-verify' };
  /** One sentence per mode: when it is the right one. Under its name in the menu, and in the box while it is armed. */
  function multiWhen(mode) {
    switch (mode) {
      case 'chat':
        return tr('A quick question to the picked model, also while this session works; no tools, nothing is changed.', 'Brzo pitanje izabranom modelu, i dok sesija radi; bez alata, ništa se ne menja.');
      case 'plan':
        return tr('Before any work: Senka reads, changes nothing and returns a plan with questions and a Run plan button.', 'Pre bilo kakvog posla: Senka čita, ništa ne menja i vraća plan sa pitanjima i dugmetom Pokreni plan.');
      case 'research':
        return tr('When the answer is on the internet: up to 15 minutes of reading sources, then a conclusion, the reasoning and a detailed plan.', 'Kad je odgovor na internetu: do 15 minuta čitanja izvora, pa zaključak, obrazloženje i detaljan plan.');
      case 'consensus':
        return tr('When you want the truth and not one opinion: several models answer alone, challenge each other, and a model that did not answer judges.', 'Kad hoćeš istinu, a ne jedno mišljenje: više modela odgovara samostalno, osporavaju jedni druge, a sudi model koji nije odgovarao.');
      case 'subtasks':
        return tr('For a big job with independent parts: it is split into at most 10 subtasks on different models, and their work comes back into this branch.', 'Za veliki posao sa nezavisnim delovima: deli se na najviše 10 podzadataka na različitim modelima, a njihov rad se vraća u ovu granu.');
      case 'fanout':
        return tr('When you want several versions to choose from: every model does the same task in its own branch, and nothing is merged.', 'Kad hoćeš više verzija da biraš: svaki model radi isti zadatak u svojoj grani, i ništa se ne spaja.');
      case 'review':
        return tr('After the work: a model of another vendor reads this session\x27s changes and lists what is wrong, changing nothing.', 'Posle posla: model drugog proizvođača čita izmene ove sesije i navodi šta ne valja, ništa ne menja.');
      case 'verify':
        return tr('To see what is green and what is red: runs this repository\x27s own check (types, tests, build), changing nothing.', 'Da vidiš šta je zeleno, a šta crveno: pokreće proveru ovog repozitorijuma (tipovi, testovi, build), ništa ne menja.');
      default:
        return '';
    }
  }
  /** What the box says while a mode is armed. */
  function multiHint(mode) {
    if (mode === 'chat' && state.chatSession) return tr('Ask a question or switch to Multi → Plan.', 'Postavi pitanje ili izaberi Multi → Plan.');
    const empty = mode === 'review' || mode === 'verify' ? tr(' Send works with an empty box.', ' Slanje radi i sa praznim poljem.') : '';
    return `${MULTI_LABEL[mode]}: ${multiWhen(mode)}${empty}`;
  }
  /** The menu in the person's language: the three group names, and each mode's name with its one line. */
  function labelMulti() {
    const groups = {
      think: tr('Think · nothing is changed', 'Razmišljanje · ništa se ne menja'),
      work: tr('Work · several models write', 'Rad · više modela piše'),
      check: tr('Check', 'Provera'),
    };
    for (const [key, text] of Object.entries(groups)) $(`[data-multi-group="${key}"]`).textContent = text;
    for (const [mode, act] of Object.entries(MULTI_ACT)) {
      const name = document.createElement('b');
      name.textContent = MULTI_LABEL[mode];
      const when = document.createElement('span');
      when.textContent = multiWhen(mode);
      $(`[data-act="${act}"]`).replaceChildren(name, when);
    }
  }
  // English until the status brings the person's language (refreshStatus calls it again).
  labelMulti();
  const multiFace = $('[data-multi-face]');
  const inputHint = input.getAttribute('placeholder') ?? '';
  let multiNext = null;
  /** The session a sticky mode (Split work, Chat) was sent in; null until one was. */
  let multiFor = null;
  function setMultiNext(mode) {
    multiNext = mode;
    multiFace.textContent = mode === null ? 'Multi' : MULTI_LABEL[mode];
    multiFace.toggleAttribute('data-armed', mode !== null);
    input.setAttribute('placeholder', mode === null ? inputHint : multiHint(mode));
  }
  function cycleMulti() {
    const i = MULTI_CYCLE.indexOf(multiNext);
    setMultiNext(MULTI_CYCLE[(i + 1) % MULTI_CYCLE.length]);
  }
  /** Enter and the Send button: an ordinary turn, or the armed Multi mode. */
  async function sendFromComposer() {
    if (state.chatSession && (multiNext === 'chat' || multiNext === null)) {
      if (state.busy) return false;
      const message = input.value.trim();
      if (/^(?:prebaci|pređi|predji) (?:se )?na multi\s*plan(?: i kreni)?[.!]?$/iu.test(message) || /^My answers to your questions?:/i.test(message)) setMultiNext('plan');
      if (/^(?:sprovedi|pokreni|izvedi|izvrši|primeni|implementiraj) (?:ovaj |taj |ceo )?plan[.!]?$/iu.test(message)) return send();
      if (multiNext === null) setMultiNext('chat');
    }
    if (multiNext === null) return send();
    // Chat while a turn runs is answered at once, beside it (askAside): it used to stay in the box with no word.
    if (multiNext === 'chat' && state.busy && state.sessionId !== null) {
      multiFor = state.sessionId;
      return askAside(input.value, true);
    }
    // Nothing to send yet, or a turn running: stay armed, as the daemon would
    // refuse it anyway and the owner has not changed their mind.
    if ((input.value.trim() === '' && multiNext !== 'review' && multiNext !== 'verify') || state.busy) return false;
    const mode = multiNext;
    // Plan is an ordinary message the daemon answers read-only, and it is for
    // ONE message: it switches itself off here. A message given back to the box
    // (refused) is still a Plan question -- sent again unarmed it would be work.
    if (mode === 'plan') {
      setMultiNext(null);
      const sent = await send(true);
      if (!sent && multiNext === null) setMultiNext('plan');
      else if (state.chatSession && multiNext === null) setMultiNext('chat');
      return sent;
    }
    // Split work stays armed for this session (owner, 2026-10-23: the picked
    // mode must not fall back after one message) -- it splits only when the
    // message asks for the work; opening another session disarms it
    // (openSession). Chat stays the same way. The rest are one-shot -- see above.
    const sticky = mode === 'subtasks' || mode === 'chat';
    if (!sticky) setMultiNext(null);
    await sendMulti(mode);
    if (state.chatSession && multiNext === null) setMultiNext('chat');
    multiFor = sticky || state.chatSession ? state.sessionId : null;
    return true;
  }

  // ------------------------------------------------------- keyboard shortcuts

  /**
   * Every page-wide keyboard shortcut, in ONE list.
   *
   * The help icon in the header draws its rows from this list and the
   * handler below matches keys against it, so a shortcut added here is both
   * live and documented, and one removed disappears from both. An entry with
   * no `run` is listed only: its key is handled where it lives (the composer
   * for Enter, the desktop bar for Ctrl+Shift+X), and moving those here would
   * be churn without a benefit.
   *
   * `fields` says where a key may fire while focus is in a text field:
   *   'never'    bare keys (Tab, Q) -- typing a q must type a q
   *   'composer' also inside the composer, where a mode is chosen while writing
   */
  const SHORTCUTS = [
    {
      keys: ['Tab'], label: 'Sessions panel (left): show / hide', fields: 'never',
      match: (ev) => ev.key === 'Tab' && !ev.shiftKey,
      run: () => setRail(shell.dataset['rail'] !== 'open'),
    },
    {
      keys: ['Q'], label: 'Plan panel (right): minimize / restore', fields: 'never',
      // By position as well as by letter, so a Cyrillic layout still has it.
      match: (ev) => !ev.shiftKey && (ev.code === 'KeyQ' || ev.key === 'q' || ev.key === 'Q'),
      run: () => setSide(shell.dataset['sideState'] !== 'open'),
    },
    {
      keys: ['Shift', 'Tab'], label: 'Mode for the next message: off → Chat → Plan → Research → Consensus → Split work → … → Verify', fields: 'composer',
      match: (ev) => ev.key === 'Tab' && ev.shiftKey,
      run: cycleMulti,
    },
    { keys: ['Enter'], label: 'Send' },
    { keys: ['Shift', 'Enter'], label: 'New line in the message' },
    { keys: ['Ctrl', 'Shift', 'X'], label: 'Turn desktop control off, everywhere' },
    { keys: ['Ctrl', 'Space'], label: 'Dictate: start / stop the microphone' },
  ];

  /** Focus is somewhere a key press is text: a bare Q there must stay a q. */
  function typingIn(el) {
    if (!(el instanceof Element)) return false;
    if (el instanceof HTMLElement && el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
    if (el.tagName !== 'INPUT') return false;
    const t = (el.getAttribute('type') ?? 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(t);
  }

  /** Something over the page owns the keyboard: a dialog, or an open menu. */
  function keysOwnedElsewhere() {
    return document.querySelector('[role="dialog"]:not([hidden])') !== null
      || root.querySelector('details.fo-menu[open]') !== null;
  }

  const keysBox = $('[data-keys]');
  const keysBtn = $('[data-act="keys"]');
  function pinKeys(open) {
    keysBox.toggleAttribute('data-pinned', open);
    keysBtn.setAttribute('aria-expanded', String(open));
  }
  $('[data-keys-list]').replaceChildren(...SHORTCUTS.map((s) => {
    const row = document.createElement('div');
    row.className = 'fo-keys-row';
    const what = document.createElement('span');
    what.className = 'fo-keys-what';
    what.textContent = s.label;
    const keys = document.createElement('span');
    keys.className = 'fo-keys-keys';
    s.keys.forEach((k, i) => {
      if (i > 0) keys.append('+');
      const kbd = document.createElement('kbd');
      kbd.textContent = k;
      keys.append(kbd);
    });
    row.append(what, keys);
    return row;
  }));
  keysBtn.onclick = () => pinKeys(!keysBox.hasAttribute('data-pinned'));

  // The eye: sends "where are we?" as an ordinary message (it joins a running
  // turn like any other). A half-written draft is put back after the send.
  $('[data-act="status-eye"]').onclick = async () => {
    const draft = input.value;
    input.value = tr('Give me a short report on where we are right now.', 'Daj mi kratak izveštaj gde se trenutno nalazimo.');
    try {
      await send();
    } finally {
      if (input.value === '') input.value = draft;
    }
  };
  document.addEventListener('pointerdown', (ev) => {
    if (keysBox.hasAttribute('data-pinned') && !keysBox.contains(ev.target)) pinKeys(false);
  });

  // Ctrl+Space dictates, from anywhere, also inside the composer. Listed in
  // SHORTCUTS for the help; handled here because the generic handler below
  // leaves every Ctrl combination to its owner.
  document.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || ev.isComposing || !ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
    if (ev.code !== 'Space' && ev.key !== ' ') return;
    if (micBtn.hidden || state.settingsOpen || keysOwnedElsewhere()) return;
    ev.preventDefault();
    if (ev.repeat) return;
    void toggleMic();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && keysBox.hasAttribute('data-pinned')) { pinKeys(false); return; }
    // Already handled (the composer's command list owns Tab while it is
    // open), mid-composition in an IME, or a combination someone else owns.
    if (ev.defaultPrevented || ev.isComposing || ev.ctrlKey || ev.altKey || ev.metaKey) return;
    const s = SHORTCUTS.find((x) => x.run !== undefined && x.match(ev));
    if (s === undefined) return;
    if (typingIn(ev.target) && !(s.fields === 'composer' && ev.target === input)) return;
    // Focus inside a dialog keeps Tab for moving between its controls, and
    // the settings panel owns every key while it is open.
    if (ev.target instanceof Element && ev.target.closest('[role="dialog"]') !== null) return;
    if (state.settingsOpen || keysOwnedElsewhere()) return;
    ev.preventDefault();
    // A held key toggles once, not thirty times a second.
    if (ev.repeat) return;
    s.run();
  });

  // -------------------------------------------------------------- branch bar

  /**
   * Ask the daemon where this session's work stands, and redraw the bar.
   *
   * The answer is bound to the session it was asked FOR. Switching sessions
   * while a request is out is ordinary, and a late answer painted over the new
   * session would show one branch's state under another's name -- the kind of
   * wrong fact the owner acts on. `branchSeq` covers the other race: two
   * requests for the same session answering out of order.
   */
  async function refreshBranch() {
    const id = state.sessionId;
    const seq = ++branchSeq;
    if (!id) {
      state.branchInfo = null;
      renderBranch();
      return;
    }
    let r = null;
    let failed = null;
    try {
      r = await host.api(`/api/session/${id}/branch`);
    } catch (e) {
      // Kept out of the conversation: this runs on a timer, and a daemon blip
      // would otherwise print a red line every fifteen seconds. It is not
      // silent -- the bar itself says "branch state unavailable", with the
      // reason on hover, instead of an ellipsis that reads as still loading.
      console.warn('branch bar: could not read the branch state', e);
      failed = String(e?.message ?? e);
    }
    if (state.sessionId !== id || seq !== branchSeq) return;
    if (failed === null && (r === null || typeof r !== 'object' || r.ok !== true)) {
      failed = String(r?.error ?? 'the daemon gave no branch state');
    }
    // git failing inside the folder is also "unavailable", not a fact: the
    // steps stay pressable (branchInfo null) and the routes speak for themselves.
    if (failed === null && typeof r.gitError === 'string') failed = r.gitError;
    state.branchInfo = failed === null ? r : null;
    branchFactsSeq = seq;
    branchError = failed === null ? null : { id, text: failed };
    renderBranch();
  }

  /**
   * Draw the bar from `state.branchInfo`.
   *
   * Each step says what it would do, or -- dimmed -- why there is nothing for
   * it to do. Unknown (no answer yet, an older daemon) leaves the steps
   * enabled: dimming on a guess would hide a control that works.
   */
  function renderBranch() {
    const bar = root.querySelector('[data-branch]');
    if (!bar) return;
    const b = state.branchInfo;
    const has = state.sessionId !== null;
    const q = (sel) => bar.querySelector(sel);
    const commitBtn = q('[data-act="pill-commit"]');
    const mergeBtn = q('[data-act="pill-merge"]');
    const shipBtn = q('[data-act="pill-ship"]');
    const label = q('[data-branch-label]');

    // An error belongs to the session it was read for; a stale one from the
    // previous session is not shown under this one's name.
    const err = has && branchError !== null && branchError.id === state.sessionId ? branchError.text : null;
    label.textContent = !has
      ? 'no session'
      : err !== null
        ? 'branch state unavailable'
        : b === null
          ? '…'
          : (b.branch ?? 'no git repository');
    q('[data-branch-name]').title = err !== null
      ? err
      : b?.branch
        ? `This session's work is on ${b.branch}`
        : 'The branch this session\'s work is on';

    // Commit: how many files are loose, or that nothing is.
    const count = q('[data-commit-count]');
    const commitFace = q('[data-commit-label]');
    const dot = q('[data-commit-dot]');
    const dirty = typeof b?.dirty === 'number' ? b.dirty : null;
    count.textContent = dirty !== null && dirty > 0 ? String(dirty) : '';
    commitFace.textContent = dirty === 0 ? 'saved' : 'commit';
    commitFace.dataset['on'] = dirty !== null && dirty > 0 ? 'yes' : 'no';
    // The daemon's dots come from the one measured state (branch-state.ts stepDots); older daemons send none.
    const dots = b?.dots ?? null;
    dot.dataset['tone'] = dots !== null ? dots.commit : dirty !== null && dirty > 0 ? 'warn' : 'off';
    q('[data-merge-dot]').dataset['tone'] = dots?.merge ?? 'off';
    q('[data-ship-dot]').dataset['tone'] = dots?.ship ?? 'off';
    const said = { off: 'nothing to do yet', warn: 'waiting', run: 'Senka is on it', ok: 'done' };
    for (const [sel, k] of [['[data-commit-dot]', 'commit'], ['[data-merge-dot]', 'merge'], ['[data-ship-dot]', 'ship']]) {
      const el = q(sel);
      el.title = dots !== null ? `${k}: ${said[dots[k]] ?? dots[k]}` : '';
    }

    // Every enabled/title below comes from branchVerdict, the same call that
    // writes the compass's NEXT row -- see renderLiveNext.
    const lastMerge = has ? (state.sessions.find((x) => x.id === state.sessionId)?.merge ?? null) : null;
    const v = branchVerdict(b, { has, busy: state.busy, lastMerge });
    commitBtn.disabled = !v.commit.enabled;
    commitBtn.title = v.commit.reason;

    // Merge: the target by name, or that the work is already in it.
    const mergeFace = q('[data-merge-label]');
    const mergeLong = q('[data-merge-long]');
    const target = b?.target ?? null;
    mergeFace.textContent = 'merge';
    mergeLong.textContent = target !== null ? ` → ${target}` : '';
    mergeFace.dataset['on'] = v.merge.ready ? 'yes' : 'no';
    // Merged: "merged -> development", the same length as "merge ->
    // development", so the pill does not grow and push ship it out of the row.
    // A narrow bar shows "merged" alone; when it happened is on hover.
    const mergedAgo = v.merge.merged ? (agoSuffix(v.merge.merged.at) || ' earlier') : '';
    if (v.merge.merged) {
      mergeFace.textContent = 'merged';
      mergeLong.textContent = ` → ${v.merge.merged.into}`;
    }
    mergeBtn.disabled = !v.merge.enabled;
    mergeBtn.title = v.merge.merged ? `${v.merge.reason} (merged${mergedAgo})` : v.merge.reason;

    shipBtn.disabled = !v.ship.enabled;
    shipBtn.title = v.ship.reason;

    const scope = log.querySelector('[data-ship-scope]');
    if (scope !== null) showShipScope(scope);
    renderLiveNext(v.next, v.state);
    renderContext();
  }

  function showShipScope(scope) {
    scope.textContent = state.branchInfo?.state === 'committed'
      ? tr('Previous version published. Newer changes have yet to reach the integration branch.', 'Objavljena je prethodna verzija. Novije izmene još čekaju spajanje.')
      : tr('Confirmation for the version published at the time.', 'Potvrda za verziju objavljenu u tom trenutku.');
  }

  /**
   * The compass's NEXT row, under the LATEST answer only, redrawn with the bar.
   *
   * "Next" is a present-tense claim and there is one present: older answers
   * keep what they measured (WHERE, FILES, OPEN) and carry no NEXT. Written
   * from the verdict the pills were just drawn from, so the row never tells
   * the owner to press a grey button.
   */
  function renderLiveNext(next, state) {
    // One home since 2026-10-13: the bar's compass mark (the copy under the
    // answer is gone). The log is still swept, so a row left there by an older
    // panel build can never claim the present. The latest row stays.
    const hold = root.querySelector('[data-compass-hold]');
    const newest = (rows) => {
      const latest = rows.pop() ?? null;
      for (const r of rows) r.remove();
      return latest;
    };
    const latestOf = (sel) => [
      newest(hold === null ? [] : [...hold.querySelectorAll(sel)]),
      newest([...log.querySelectorAll(sel)]),
    ].filter((r) => r !== null);
    // Facts from before the turn ended describe the branch before the turn.
    const stale = (row) => branchFactsSeq <= Number(row.dataset['born'] ?? 0);

    for (const latest of latestOf('[data-compass-next]')) {
      if (next === null || stale(latest)) {
        latest.hidden = true;
        continue;
      }
      latest.hidden = false;
      latest.dataset['step'] = next.step;
      latest.classList.toggle('fo-warn', next.step === 'commit' || next.warn === true);
      const v = latest.querySelector('[data-compass-next-text]');
      if (v !== null) v.textContent = next.text;
    }

    // The route strip: the newest answer's follows the branch, older ones keep theirs.
    const flowPath = log.querySelector('[data-flow-path]');
    if (flowPath !== null && state !== null && !stale(flowPath)) paintFlowPath(flowPath, state.path ?? null);

    // WHERE keeps the branch name it was drawn with until there are facts:
    // a name is better than an empty row.
    for (const latest of latestOf('[data-compass-where]')) {
      if (state === null || stale(latest)) continue;
      const v = latest.querySelector('.fo-compass-val');
      if (v !== null) fillCompassValue(v, state.where);
    }

    // OPEN: the branch's open items plus the turn's own open plan steps.
    for (const latest of latestOf('[data-compass-open]')) {
      if (state === null || stale(latest)) {
        latest.hidden = true;
        continue;
      }
      const steps = Number(latest.dataset['steps'] ?? 0);
      const plan = steps > 0 ? `${enCount(steps, 'plan step', 'plan steps')} not done` : null;
      const text = plan === null
        ? state.open.text
        : state.open.warn ? `${state.open.text} · ${plan}` : plan;
      latest.hidden = false;
      latest.classList.toggle('fo-warn', state.open.warn || plan !== null);
      const v = latest.querySelector('.fo-compass-val');
      if (v !== null) fillCompassValue(v, text);
    }
  }

  /**
   * Ask whether the preview server is up, for the dot on its pill.
   *
   * Only on session load and after a merge job finishes -- NOT on the status
   * tick: the daemon answers by probing the server with a HEAD request that
   * may wait three seconds, and doing that every fifteen for a dot is waste.
   */
  async function refreshPreviewDot() {
    // Three answers, three looks: up (green), down or not configured (grey,
    // filled), and "could not even ask" (hollow). A failed ask drawn as "down"
    // would state something nobody measured.
    let tone = 'unknown';
    let why = 'could not ask the daemon about the preview';
    let foreign = null;
    // Bound to the session it was asked for: a late answer about the previous
    // session must not re-enable the pill under this one.
    const asked = state.sessionId;
    try {
      const r = await host.api(previewPath());
      tone = r?.url && r.up === true ? 'ok' : 'off';
      why = !r?.url ? String(r?.error ?? 'no preview server configured') : r.up === true ? `${r.url} is answering` : `${r.url} is not answering`;
      if (r?.foreign === true) foreign = String(r.error ?? 'this repository has no preview server');
      state.previewUp = tone === 'ok';
    } catch (e) {
      state.previewUp = null;
      why = `${why}: ${String(e?.message ?? e)}`;
    }
    if (state.sessionId !== asked) return;
    setPreviewDot(tone, why);
    setPreviewForeign(foreign);
  }

  /**
   * The preview address for THIS session: the daemon compares the session's
   * repository with the one the preview shows, and answers "none here" for any
   * other. Without the session it cannot compare, and falls back to the
   * machine-wide answer.
   */
  function previewPath() {
    const sid = state.sessionId;
    return sid ? `/api/preview?session=${encodeURIComponent(sid)}` : '/api/preview';
  }

  /** The same, for a press: open it, starting it first when it is down. */
  function previewOpenPath() {
    return previewPath().replace(/preview(?=\?|$)/, 'preview/open');
  }

  function setPreviewDot(tone, why) {
    const d = root.querySelector('[data-preview-dot]');
    if (!d) return;
    d.dataset['tone'] = tone;
    d.title = why;
  }

  /**
   * Dim the preview pill in a repository that has no preview, and say why on
   * hover -- measured 2026-09-24, in a Senka session it opened Stvorio's 8080.
   * A dimmed button that explains itself beats one that opens the wrong site.
   */
  function setPreviewForeign(reason) {
    const btn = root.querySelector('[data-act="pill-preview"]');
    if (!btn) return;
    btn.disabled = reason !== null;
    btn.title = reason ?? tr('Open the preview in the browser', 'Otvori preview u browseru');
  }

  /** The two icon pills have no words: their hover text is all that names them. */
  function labelIconPills() {
    const name = (sel, text) => {
      const btn = root.querySelector(sel);
      // A dimmed preview keeps its reason on hover.
      if (!btn || btn.disabled) return;
      btn.title = text;
      btn.setAttribute('aria-label', text);
    };
    name('[data-act="pill-preview"]', tr('Open the preview in the browser', 'Otvori preview u browseru'));
    name('[data-meet="start"]', tr('Record a meeting: transcript and summary', 'Snimi sastanak: zapis i sažetak'));
  }

  /**
   * Commit, from the bar: one fixed instruction through the ordinary send path.
   *
   * The daemon holds the wording (COMMIT_INSTRUCTION in src/daemon.ts) and
   * records it as the user turn; the same words are drawn here so the live
   * view and a reopened one match. src/composer-branch.test.ts holds the two
   * copies equal.
   */
  const COMMIT_TEXT =
    'Commit the work on this branch. Stage each file by name (never git add -A / . / -u, never ' +
    'commit -a), only files that belong to this task, write a short commit message saying what ' +
    'changed and why, then report the commit hash and the files in it. Do not merge, do not push. ' +
    'For any disposable untracked file you deliberately leave, call the scratch tool with its path ' +
    'and reason. Never call it for tracked edits or source files; those must remain uncommitted warnings.';

  async function pillCommit() {
    // The same rule as send(): one turn at a time.
    if (!state.sessionId || state.busy) return;
    const id = state.sessionId;
    turn('user', 'you', COMMIT_TEXT);
    pinLog(); // your click: the view follows it (see send)
    working(true);
    try {
      const r = await host.api(`/api/session/${id}/commit`, {
        method: 'POST',
        body: JSON.stringify({ prefer: modelSel.value }),
      });
      if (r && r.ok === false) {
        turn('trace', '', String(r.error ?? 'the commit was not started'), 'fo-err');
        // No reason given is said as such, never as a dash with nothing after it.
        phaseFinish('bad', r.error ? `commit did not start — ${String(r.error)}` : 'commit did not start', true);
      }
    } catch (err) {
      turn('trace', '', `could not ask for a commit: ${String(err)}`, 'fo-err');
      phaseFinish('bad', `commit did not start — ${String(err?.message ?? err)}`, true);
    } finally {
      working(false);
      void refreshStatus();
    }
  }

  /**
   * Merge this session's branch, without typing its name.
   *
   * Nothing is asked for: which branch this session has been working on is a
   * fact about its folder, and the daemon reads it there. That is the whole
   * point -- the owner keeps several sessions and should not have to remember
   * which branch each one is on, nor retype it correctly.
   *
   * Queued rather than performed. The reply names the branch it queued, because
   * "merged" without saying WHAT is the sentence that lets the wrong branch go
   * unnoticed.
   */
  async function pillMerge() {
    const btn = $('[data-act="pill-merge"]');
    if (!state.sessionId) {
      turn('trace', '', 'merge works on a session; send a message first', 'fo-err');
      return;
    }
    btn.disabled = true;
    try {
      const result = await requestSessionMerge(state.sessionId);
      turn('trace', '', result.words, result.kind === 'error' ? 'fo-err' : undefined);
      for (const note of result.notes) turn('trace', '', note.text, note.error ? 'fo-err' : undefined);
    } finally {
      btn.disabled = false;
    }
  }

  /** One request and one interpretation for the session pill and sheet rows. */
  async function requestSessionMerge(sid) {
    try {
      const r = await host.api(`/api/session/${sid}/merge`, { method: 'POST' });
      if (r.ok === true) {
        // The destination is the DAEMON'S answer, read from the repository.
        // "development" was hard-coded here and is false in any repo that does
        // not have one -- Senka's own, measured 2026-09-23, where main is both
        // the integration and the production branch.
        // A repository with its own queue answers with a job; one without
        // merges directly through mq.ps1 and answers with the outcome.
        const into = r.target ?? 'the integration branch';
        const queued = Boolean(r.queued || r.jobId);
        void refreshJobs();
        return {
          kind: queued ? 'queued' : 'merged',
          words: r.queued
            ? `merging ${r.branch} into ${into} — it finishes on its own, conflicts included; follow it in the Merge list`
            : r.jobId
              ? `queued a merge of ${r.branch} into ${into} — job ${r.jobId}`
              : `merged ${r.branch} into ${into}`,
          inline: queued ? `queued into ${into} — follow it in the Merge list` : `merged into ${into}`,
          notes: typeof r.live === 'string' ? [{ text: r.live, error: /NOT (moved|checked)/.test(r.live) }] : [],
        };
      } else if (r.merged) {
        /**
         * Already merged is FINISHED WORK, not a refusal, and must not look
         * like one.
         *
         * Measured 2026-09-23: a session merged its own branch, which is what
         * left the folder on development, and pressing the button then answered
         * "there is nothing to merge from" in the error colour. The work was
         * safely in; the message read as the button failing.
         *
         * Plain, not red, and it says when -- because "a minute ago" is what
         * turns a confusing refusal into an answer.
         */
        void refreshJobs();
        return {
          kind: 'merged',
          words: `${r.merged.branch} is already in ${r.merged.into}${agoSuffix(r.merged.at)}.`,
          inline: `already in ${r.merged.into}`,
          notes: typeof r.settled === 'string' ? [{ text: r.settled, error: false }] : [],
        };
      } else {
        const error = String(r.error ?? 'the merge was not queued');
        return { kind: 'error', words: error, inline: error, notes: [] };
      }
    } catch (e) {
      const error = `could not reach the daemon to queue a merge: ${String(e)}`;
      return { kind: 'error', words: error, inline: error, notes: [] };
    } finally {
      // A sheet row can belong to another session; refresh the open bar only
      // when it describes the same one.
      if (state.sessionId === sid) void refreshBranch();
    }
  }

  /**
   * Ship it: the production chain, on a deliberate press.
   *
   * It ALWAYS asks first, and the question names what the chain does rather
   * than asking whether the owner is sure. "Are you sure?" is a question people
   * learn to answer yes to; a list of what is about to happen to production is
   * one they read.
   *
   * WHAT goes is the owner's to tick. Until 2026-09-24 this submitted a job
   * naming no branch and the worker published everything in development --
   * the over-promotion his rule of 2026-09-14 forbids (one promotion carried
   * 14 branches that day). So it first shows what is waiting, as an in-page
   * sheet: the editor's webview has no usable window.confirm, and a list
   * needs more than a yes/no box anyway.
   *
   * After the ticking, the editor's own modal still asks once more, naming
   * the chain. A browser tab has nothing worth using there -- window.confirm
   * is dismissed by reflex -- so the sheet's final button is the deliberate
   * act, exactly as the fan-out buttons already decided.
   */
  async function pillShipIt() {
    const btn = $('[data-act="pill-ship"]');
    // Bound to a session, because the chain belongs to ONE repository and the
    // daemon refuses to publish a different one than the session works in.
    if (!state.sessionId) {
      turn('trace', '', 'ship it works on a session; send a message first', 'fo-err');
      return;
    }
    const sid = state.sessionId;
    btn.disabled = true;
    try {
      let w;
      try {
        w = await host.api(`/api/session/${sid}/ship-it/waiting`, { timeoutMs: LONG_READ_MS });
      } catch (e) {
        turn('trace', '', `could not ask the daemon what is waiting to ship: ${String(e)}`, 'fo-err');
        return;
      }
      // Asking what is waiting also re-measured this session's merge status;
      // a stale "merge needs you" corrected on the way is said here.
      if (typeof w?.settled === 'string') turn('trace', '', w.settled);

      // A task in several repositories ships as one: this session's work in each, no ticking (src/session-ship.ts).
      if (Array.isArray(w?.session) && w.session.length > 1) {
        await shipSession(sid, w.session);
        return;
      }

      // One section per repository of the task (own + `repos`, shipped through its own chain); more than one busy asks which.
      const sections = [];
      if (w?.ok === true) sections.push({ label: 'this session\'s repository', w, repo: undefined });
      for (const s of Array.isArray(w?.repos) ? w.repos : []) {
        const name = String(s?.repo ?? '').split(/[\\/]/).filter(Boolean).pop() ?? 'other repository';
        if (s?.ok === true) sections.push({ label: name, w: { ...s, via: s.via ?? 'queue', mergeWaiting: [] }, repo: s.index });
        else if (s) turn('trace', '', `${name}: ${String(s.error ?? 'could not read what is waiting')}`);
      }
      const busy = sections.filter((s) => (Array.isArray(s.w.waiting) && s.w.waiting.length > 0) || (Array.isArray(s.w.mergeWaiting) && s.w.mergeWaiting.length > 0));
      const section = busy.length === 1 ? busy[0] : busy.length === 0 ? sections[0] : await openRepoChoice(busy);
      if (section === null) {
        turn('trace', '', 'not shipped');
        return;
      }
      if (section === undefined) {
        turn('trace', '', String(w?.error ?? 'could not read what is waiting to ship'), 'fo-err');
        return;
      }
      const repo = section.repo;
      w = section.w;

      // One branch is both integration and production: nothing to tick, it all goes to GitHub.
      if (w.single === true) {
        const ahead = Number(w.aheadCount) || 0;
        const redeploy = typeof w.redeploy === 'string' ? w.redeploy : null;
        if (ahead === 0 && redeploy === null) {
          turn('trace', '', `Already published: GitHub and the site hold everything on ${w.integration}, so there is nothing new to ship.`);
          return;
        }
        const ok = !host.confirm || await host.confirm(
          ahead === 0
            ? `Ship it publishes to PRODUCTION: ${redeploy}. Nothing is pushed; the site is built again from ${w.integration} ` +
              'and checked live. None of it is undone by pressing this again.'
            : `Ship it publishes to PRODUCTION: ${w.integration} is the only branch here, so it pushes ${w.integration} ` +
              `(${ahead} commit${ahead === 1 ? '' : 's'} GitHub does not have yet) to GitHub, builds the site from it ` +
              'and checks that the live site serves it. None of it is undone by pressing this again.',
        );
        if (!ok) {
          turn('trace', '', 'not shipped');
          return;
        }
        const r = await host.api(`/api/session/${sid}/ship-it`, { method: 'POST', body: JSON.stringify({ branches: [] }) });
        if (r.ok === true) turn('trace', '', `ship it: ${String(r.said ?? 'pushed')}`);
        else {
          turn('trace', '', String(r.error ?? 'ship it was not done'), 'fo-err');
          showShipRefusal(String(r.error ?? 'ship it was not done'));
        }
        return;
      }

      // No "Ship only this" submenu any more (owner, 2026-11-16): a ticked branch that conflicts
      // with production is combined through integration by the queue (src/ship-heal.ts).
      const only = false;
      let picked;
      // Exactly one thing waiting: it ships, no list (owner's rule, 2026-09-14).
      const waitingNow = Array.isArray(w.waiting) ? w.waiting : [];
      if (picked === undefined && waitingNow.length === 1 && !(Array.isArray(w.mergeWaiting) && w.mergeWaiting.length > 0)) picked = [String(waitingNow[0].branch)];
      if (picked === undefined) picked = await openShipSheet(w);
      if (picked === null || picked.length === 0) {
        turn('trace', '', 'not shipped');
        return;
      }

      // No second confirmation (owner, 2026-11-16): the press, or the ticks, were the decision.
      const payload = { branches: picked, ...(only ? { only: true } : {}), ...(repo !== undefined ? { repo } : {}) };
      const r = await postShip(sid, payload);
      if (r === null) {
        turn('trace', '', 'ship it is waiting for the owner\'s answer');
        return;
      }
      if (r.ok === true) {
        turn('trace', '', `ship it is queued for ${picked.join(', ')}${only ? ' (its own commits only)' : ''} — job ${r.jobId}. Watch it in the merge queue.`);
        void refreshJobs();
      } else {
        turn('trace', '', String(r.error ?? 'ship it was not queued'), 'fo-err');
        showShipRefusal(String(r.error ?? 'ship it was not queued'));
      }
    } catch (e) {
      turn('trace', '', `could not reach the daemon to ship: ${String(e)}`, 'fo-err');
      showShipRefusal(`could not reach the daemon to ship: ${String(e)}`);
    } finally {
      btn.disabled = false;
      void refreshBranch();
    }
  }

  /** POST one ship, pausing on any owner card before the exact same request continues. */
  async function postShip(sid, payload) {
    for (;;) {
      const r = await host.api(`/api/session/${sid}/ship-it`, { method: 'POST', body: JSON.stringify(payload) });
      if (r?.needsShipPackage === true) {
        const approved = await openShipPackage(r.packagePlan, String(r.error ?? ''));
        if (approved === null) return null;
        payload.packageBranches = approved;
        continue;
      }
      if (r?.needsDestructiveApproval !== true) return r;
      const approved = await openDestructiveApproval(r.deletionPlan, String(r.error ?? ''));
      if (approved === null) return null;
      payload.destructiveApproval = { planId: String(r.deletionPlan?.id ?? ''), items: approved };
    }
  }

  /**
   * Ship it for a task in several repositories (owner, 2026-11-14): only this
   * session's branches, in every repository; a repository that is not ready is
   * named and the owner decides whether to go on; the order is asked each time.
   * A ship that fails stops the rest, so nothing ships out of the asked order.
   */
  async function shipSession(sid, items) {
    const ready = items.filter((x) => x?.state === 'ready');
    const notReady = items.filter((x) => x?.state === 'not-ready');
    if (notReady.length > 0) {
      const said = notReady.map((x) => `${x.label}: ${x.why}`).join('; ');
      if (ready.length === 0) {
        showShipRefusal(`Not ready -- ${said}`);
        return;
      }
      // Not a question (owner, 2026-11-16): the ready ones ship, the rest is said and waits.
      turn('trace', '', `Not ready, left waiting -- ${said}`);
    }
    if (ready.length === 0) {
      turn('trace', '', "Nothing of this session's work is waiting to ship in any of its repositories.");
      return;
    }
    // A fixed order (owner, 2026-11-16): the other repositories first, the session's own last --
    // shipping Senka restarts it, so it must not cut the rest short.
    const order = [...ready.filter((x) => x.repo !== undefined), ...ready.filter((x) => x.repo === undefined)];
    turn('trace', '', `ship it: ${order.map((x, i) => `${i + 1}. ${x.label}`).join(', ')}`);
    for (const x of order) {
      if (x.note) turn('trace', '', `${x.label} (${x.branches.join(', ')}): ${x.note}`);
      const r = await postShip(sid, { branches: x.branches, ...(x.only ? { only: true } : {}), ...(x.repo !== undefined ? { repo: x.repo } : {}) });
      const rest = order.slice(order.indexOf(x) + 1).map((y) => y.label);
      const stop = (why) => {
        const tail = rest.length > 0 ? ` -- ${rest.join(', ')} NOT shipped` : '';
        turn('trace', '', `${x.label}: ${why}${tail}`, 'fo-err');
        showShipRefusal(`${x.label}: ${why}${tail}`);
      };
      if (r === null) return stop('waiting for the owner\'s answer');
      if (r.ok !== true) return stop(String(r.error ?? 'ship it was not queued'));
      turn('trace', '', `ship it is queued for ${x.label}${x.branches.length > 0 ? ` (${x.branches.join(', ')})` : ''}${r.jobId ? ` -- job ${r.jobId}` : ''}${r.said ? ` -- ${r.said}` : ''}.`);
    }
    void refreshJobs();
  }

  /**
   * A selected work item that cannot stand on production alone never starts a
   * merge. Senka offers the verified dependency package and waits for the
   * owner's explicit answer.
   */
  function openShipPackage(plan, error = '') {
    return new Promise((resolve) => {
      const branches = Array.isArray(plan?.branches) ? plan.branches.map(String) : [];
      if (branches.length < 2) return resolve(null);
      const mountPoint = root.querySelector('.fo-shell') ?? root;
      const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      };
      const scrim = make('div', 'fo-set-scrim');
      const panel = make('div', 'fo-set-panel fo-ship-panel');
      panel.setAttribute('role', 'alertdialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', 'Ship dependency package');
      const head = make('div', 'fo-set-bar');
      head.append(make('h2', 'fo-set-heading', 'This work needs a package'));
      const body = make('div', 'fo-set-body');
      body.append(make('p', '', `Nothing was shipped. ${String(plan.selected ?? branches.at(-1))} cannot run on production without the unpublished work below.`));
      if (error) body.append(make('p', 'fo-err', error));
      const list = make('ol', 'fo-ship-package-list');
      for (const branch of branches) list.append(make('li', '', branch));
      body.append(list, make('p', 'fo-ship-meta', 'Senka proved this exact order on a copy of production. It will not add anything unless you choose Ship together.'));
      const bar = make('div', 'fo-askform-bar');
      const later = make('button', 'fo-btn', 'Later');
      later.type = 'button';
      const ship = make('button', 'fo-btn fo-primary', 'Ship together');
      ship.type = 'button';
      const finish = (value) => {
        scrim.remove();
        document.removeEventListener('keydown', onKey);
        resolve(value);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(null);
      };
      later.onclick = () => finish(null);
      ship.onclick = () => finish(branches);
      bar.append(later, ship);
      panel.append(head, body, bar);
      scrim.append(panel);
      mountPoint.append(scrim);
      document.addEventListener('keydown', onKey);
      ship.focus();
    });
  }

  /**
   * One approval card for the exact deletion set measured before production.
   * Required migrations stay ticked; optional removals may be left deployed.
   */
  function openDestructiveApproval(plan, error = '') {
    return new Promise((resolve) => {
      const items = Array.isArray(plan?.items) ? plan.items : [];
      if (items.length === 0) return resolve([]);
      const mountPoint = root.querySelector('.fo-shell') ?? root;
      const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      };
      const scrim = make('div', 'fo-set-scrim');
      const panel = make('div', 'fo-set-panel fo-ship-panel');
      panel.setAttribute('role', 'alertdialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', 'Approve production deletions');
      const head = make('div', 'fo-set-bar');
      head.append(make('h2', 'fo-set-heading', 'Approve production deletions'));
      const body = make('div', 'fo-set-body');
      body.append(make('p', 'fo-ship-delete-intro', 'Ship it found irreversible deletions. Tick exactly what may be deleted; the approval is recorded before the same ship continues.'));
      if (error) body.append(make('p', 'fo-err', error));
      const chosen = new Set();
      for (const item of items) {
        const row = make('label', 'fo-askform-option fo-ship-delete');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = item.required === true;
        input.disabled = item.required === true;
        if (input.checked) chosen.add(String(item.id));
        input.onchange = () => {
          if (input.checked) chosen.add(String(item.id));
          else chosen.delete(String(item.id));
          sync();
        };
        const copy = make('span', 'fo-ship-delete-copy');
        copy.append(
          make('strong', '', String(item.path ?? item.id ?? 'Deletion')),
          make('span', 'fo-ship-delete-reason', String(item.reason ?? 'Deletes production data')),
          make('span', 'fo-ship-delete-source', `Source: ${String(item.source ?? 'ship plan')}${item.required === true ? ' · required for this ship' : ' · optional'}`),
        );
        row.append(input, copy);
        body.append(row);
      }
      const bar = make('div', 'fo-askform-bar');
      const later = make('button', 'fo-btn', 'Later');
      later.type = 'button';
      const approve = make('button', 'fo-btn fo-primary', 'Approve and continue');
      approve.type = 'button';
      const finish = (value) => {
        scrim.remove();
        document.removeEventListener('keydown', onKey);
        resolve(value);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(null);
      };
      later.onclick = () => finish(null);
      approve.onclick = () => {
        approve.disabled = true;
        finish([...chosen].sort());
      };
      const sync = () => {
        const required = items.filter((x) => x.required === true).map((x) => String(x.id));
        approve.disabled = required.some((id) => !chosen.has(id));
        approve.textContent = chosen.size === 0 ? 'Continue without deleting' : 'Approve and continue';
      };
      sync();
      bar.append(later, approve);
      panel.append(head, body, bar);
      scrim.append(panel);
      mountPoint.append(scrim);
      document.addEventListener('keydown', onKey);
      (body.querySelector('input:not(:disabled)') ?? approve).focus();
    });
  }

  /**
   * A refused Ship it, said where it cannot be missed. Owner, 2026-10-30: he
   * pressed Ship it in several sessions, nothing went out, and the only word
   * of it was one red trace line -- so the rail kept "in dev" with no reason.
   */
  function showShipRefusal(error) {
    const mountPoint = root.querySelector('.fo-shell') ?? root;
    const scrim = document.createElement('div');
    scrim.className = 'fo-set-scrim';
    const panel = document.createElement('div');
    panel.className = 'fo-set-panel fo-ship-panel';
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-label', 'Ship it: nothing was shipped');
    const head = document.createElement('div');
    head.className = 'fo-set-bar';
    const h = document.createElement('h2');
    h.className = 'fo-set-heading';
    h.textContent = 'Ship it: NOTHING was shipped';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'fo-icon';
    close.textContent = '✕';
    close.title = 'Close';
    head.append(h, close);
    const body = document.createElement('div');
    body.className = 'fo-set-body';
    const why = document.createElement('p');
    why.className = 'fo-err';
    why.textContent = error;
    body.append(why);
    panel.append(head, body);
    scrim.append(panel);
    mountPoint.append(scrim);
    const finish = () => {
      scrim.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') finish();
    };
    close.onclick = finish;
    scrim.onclick = (e) => {
      if (e.target === scrim) finish();
    };
    document.addEventListener('keydown', onKey);
  }

  /**
   * Which repository to ship when more than one of this task's repositories
   * has work waiting. Resolves the chosen section, or null when closed.
   */
  function openRepoChoice(sections, heading = 'Which repository to ship?') {
    return new Promise((resolve) => {
      const mountPoint = root.querySelector('.fo-shell') ?? root;
      const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      };
      const scrim = make('div', 'fo-set-scrim');
      const panel = make('div', 'fo-set-panel fo-ship-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Ship it');
      const head = make('div', 'fo-set-bar');
      head.append(make('h2', 'fo-set-heading', heading));
      const close = make('button', 'fo-icon', '✕');
      close.type = 'button';
      close.title = 'Close without shipping';
      head.append(close);
      const body = make('div', 'fo-set-body');
      for (const s of sections) {
        const n = Array.isArray(s.w?.waiting) ? s.w.waiting.length : 0;
        const b = make('button', 'fo-btn', s.label);
        b.type = 'button';
        b.onclick = () => finish(s);
        const wrap = make('div', 'fo-ship-row');
        wrap.append(b, make('span', 'fo-ship-meta', s.meta ?? `${n} branch${n === 1 ? '' : 'es'} waiting in ${String(s.w.integration)} for ${String(s.w.production)}`));
        body.append(wrap);
      }
      panel.append(head, body);
      scrim.append(panel);
      mountPoint.append(scrim);
      const finish = (v) => {
        scrim.remove();
        document.removeEventListener('keydown', onKey);
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(null);
      };
      close.onclick = () => finish(null);
      scrim.onclick = (e) => {
        if (e.target === scrim) finish(null);
      };
      document.addEventListener('keydown', onKey);
    });
  }

  /**
   * The first step of Ship it when this session's branch carries other
   * waiting branches: ship only its own commits, or open the full sheet.
   * Resolves 'only', 'choose', or null when closed.
   */
  function openShipChoice(row, production, waiting) {
    return new Promise((resolve) => {
      const mountPoint = root.querySelector('.fo-shell') ?? root;
      const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      };
      const scrim = make('div', 'fo-set-scrim');
      const panel = make('div', 'fo-set-panel fo-ship-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Ship it');
      const head = make('div', 'fo-set-bar');
      head.append(make('h2', 'fo-set-heading', `Ship to ${production}`));
      const close = make('button', 'fo-icon', '✕');
      close.type = 'button';
      close.title = 'Close without shipping';
      head.append(close);
      const body = make('div', 'fo-set-body');
      // A branch said with its session's name when the daemon knows it: "balance coffee AR (wip/session-1a2b3c4d)".
      const titleOf = new Map(waiting.filter((r) => typeof r?.sessionTitle === 'string').map((r) => [String(r.branch), r.sessionTitle]));
      const named = (b) => (titleOf.has(b) ? `"${titleOf.get(b)}" (${b})` : b);
      const carried = row.carries.map(String).map(named);
      const item = (label, hint, value, primary) => {
        const b = make('button', primary ? 'fo-btn fo-ship-go' : 'fo-btn', label);
        b.type = 'button';
        b.onclick = () => finish(value);
        const wrap = make('div', 'fo-ship-row');
        wrap.append(b, make('span', 'fo-ship-meta', hint));
        return wrap;
      };
      body.append(
        item(
          'Ship only this',
          `Only ${named(String(row.branch))}'s own commits go to ${production}. ${carried.length} other waiting branch${carried.length === 1 ? '' : 'es'} it was built on stay behind (${carried.join(', ')}); if it needs them, it is refused before anything ships.`,
          'only',
          true,
        ),
        item('Choose what to ship…', 'Open the full list and tick the branches yourself.', 'choose', false),
      );
      panel.append(head, body);
      scrim.append(panel);
      mountPoint.append(scrim);
      const finish = (v) => {
        scrim.remove();
        document.removeEventListener('keydown', onKey);
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(null);
      };
      close.onclick = () => finish(null);
      scrim.onclick = (e) => {
        if (e.target === scrim) finish(null);
      };
      document.addEventListener('keydown', onKey);
    });
  }

  /**
   * The ship sheet: one row per branch waiting in the integration branch.
   *
   * Built like the settings panel (a scrim over the shell, a centred panel)
   * and for the same reason -- it has to work inside the editor's webview,
   * where there is no dialog to borrow. What is ticked for the owner: this
   * session's own rows (green, owner 2026-10-15), or the only row when there
   * is exactly one -- then the choice is already made, and making him tick it
   * would be ceremony. Every other row waits unticked, in yellow. Every name is drawn with textContent; branch
   * names and merge subjects come from git and are never markup.
   *
   * Resolves the ticked names, or null when closed without shipping.
   */
  function openShipSheet(w) {
    return new Promise((resolve) => {
      const mountPoint = root.querySelector('.fo-shell') ?? root;
      const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      };
      const waiting = Array.isArray(w.waiting) ? w.waiting : [];

      const scrim = make('div', 'fo-set-scrim');
      const panel = make('div', 'fo-set-panel fo-ship-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Ship it');

      const head = make('div', 'fo-set-bar');
      head.append(make('h2', 'fo-set-heading', `Ship to ${w.production}`));
      const close = make('button', 'fo-icon', '✕');
      close.type = 'button';
      close.title = 'Close without shipping';
      head.append(close);
      panel.append(head);

      const body = make('div', 'fo-set-body');
      const foot = make('div', 'fo-ship-foot');
      const cancel = make('button', 'fo-btn', 'Close');
      cancel.type = 'button';
      foot.append(cancel);

      const boxes = [];
      let go = null;

      const mergeWaiting = Array.isArray(w.mergeWaiting) ? w.mergeWaiting : [];
      if (mergeWaiting.length > 0) {
        body.append(make('h3', 'fo-ship-group', `Not in ${w.integration} yet`));
        const list = make('div', 'fo-ship-list');
        const reasons = {
          rejected: 'The supervisor did not accept this work. You can merge it anyway.',
          'fix-skipped': 'Requested fixes were skipped. You can merge this work anyway.',
          stopped: 'The previous merge stopped.',
          'not-merged': 'This work has not been merged yet.',
        };
        for (const row of mergeWaiting) {
          const item = make('div', 'fo-ship-row fo-merge-waiting-row');
          const text = make('div', 'fo-ship-text');
          text.append(make('span', 'fo-merge-waiting-title', String(row.title ?? row.branch)));
          text.append(make('span', 'fo-ship-branch', String(row.branch)));
          const reason = Object.hasOwn(reasons, String(row.why)) ? reasons[String(row.why)] : reasons['not-merged'];
          text.append(make('span', 'fo-ship-meta', reason + (row.words ? ` ${String(row.words)}` : '')));
          const status = make('span', 'fo-ship-meta');
          status.setAttribute('role', 'status');
          status.setAttribute('aria-live', 'polite');
          text.append(status);
          const merge = make('button', 'fo-btn', 'Merge');
          merge.type = 'button';
          merge.setAttribute('aria-label', `Merge ${String(row.title ?? row.branch)} into ${w.integration}`);
          merge.onclick = async () => {
            if (merge.disabled) return;
            merge.disabled = true;
            merge.textContent = 'Merging…';
            status.className = 'fo-ship-meta';
            status.textContent = '';
            const result = await requestSessionMerge(String(row.sessionId));
            status.textContent = result.inline;
            for (const note of result.notes) {
              status.append(make('span', note.error ? 'fo-err' : '', ` ${note.text}`));
            }
            if (result.kind === 'error') {
              status.className = 'fo-ship-meta fo-err';
              merge.disabled = false;
              merge.textContent = 'Merge';
            } else {
              merge.textContent = result.kind === 'queued' ? 'Queued' : 'Merged';
            }
          };
          item.append(text, merge);
          list.append(item);
        }
        body.append(list);
      }

      /**
       * Work the list cannot name. A merge git did not word, or commits that
       * reached the integration branch without a merge, are waiting too --
       * and "nothing is waiting" over them would be false. Said plainly, with
       * where to go instead.
       */
      const ahead = Number(w.aheadCount) || 0;
      const skipped = Number(w.skippedMerges) || 0;
      const unnamed =
        waiting.length === 0 && ahead > 0
          ? `${ahead} commit${ahead === 1 ? '' : 's'} in ${w.integration} ${ahead === 1 ? 'is' : 'are'} not named by a merge commit and cannot be ticked here — use ship it in a session.`
          : skipped > 0
            ? `${skipped} merge${skipped === 1 ? '' : 's'} in ${w.integration} ${skipped === 1 ? 'does' : 'do'} not name a branch and cannot be ticked here — use ship it in a session.`
            : null;

      if (waiting.length === 0) {
        body.append(make('p', 'fo-set-note', unnamed ?? `Already published, or not merged yet: nothing new is waiting in ${w.integration}.`));
      } else {
        if (unnamed !== null) body.append(make('p', 'fo-set-help fo-ship-warn', unnamed));
        body.append(
          make(
            'p',
            'fo-set-help fo-ship-warn',
            `Ticked branches are promoted to ${w.production} one by one, then pending migrations, ` +
              'changed edge functions and the frontend go to PRODUCTION. None of it is undone by ' +
              'pressing again. Nothing is ever deleted.',
          ),
        );
        /**
         * Ancestor drag, shown before it happens. Promoting a branch promotes
         * everything its tip holds, so a row that carries others ticks and
         * LOCKS them, with the reason under each -- the owner sees exactly
         * what will go. Unticking the carrier releases them back to whatever
         * he had chosen for them himself. The daemon refuses a request that
         * carries an unticked branch anyway; this makes that refusal rare.
         */
        /**
         * This session's own rows (the daemon's `origin: 'current'`, decided
         * from recorded merges and the session's own worktree -- never from a
         * name) come first, green and TICKED: pressing Ship without touching
         * anything ships exactly the work this session was about. Every other
         * row is yellow, unticked, under "Also offered" -- added only by a
         * deliberate tick. The words say it too, not only the colour.
         */
        const isOwn = (row) => row?.origin === 'current';
        const ownRows = waiting.filter(isOwn);
        const otherRows = waiting.filter((r) => !isOwn(r));
        const explicit = new Set(
          waiting.length === 1 ? [String(waiting[0].branch)] : ownRows.map((r) => String(r.branch)),
        );
        if (ownRows.length === 0 && otherRows.length > 0) {
          body.append(make('p', 'fo-set-note', 'Nothing from this session is waiting: its work is already published (or not merged yet). Below are branches of other sessions.'));
        }
        const rows = [];
        const list = make('div', 'fo-ship-list');
        const groups =
          ownRows.length > 0
            ? [
                ['From this session — ticked', ownRows],
                ['Also offered — tick to add', otherRows],
              ]
            : [[null, otherRows]];
        for (const [title, group] of groups) {
          if (group.length === 0) continue;
          if (title !== null) list.append(make('div', `fo-ship-group ${group === ownRows ? 'fo-ship-group-own' : 'fo-ship-group-other'}`, title));
        for (const row of group) {
          const name = String(row.branch);
          const own = isOwn(row);
          const carries = Array.isArray(row.carries) ? row.carries.map(String) : [];
          const label = make('label', `fo-ship-row ${own ? 'fo-ship-own' : 'fo-ship-other'}`);
          const box = make('input');
          box.type = 'checkbox';
          box.value = name;
          const text = make('span', 'fo-ship-text');
          const line = make('span', 'fo-ship-line');
          line.append(make('span', 'fo-ship-branch', name));
          line.append(make('span', `fo-ship-tag ${own ? 'fo-ship-tag-own' : 'fo-ship-tag-other'}`, own ? 'this session' : 'offered'));
          text.append(line);
          // The session this branch came from, in words (daemon: from merge records, never the branch name).
          if (typeof row.sessionTitle === 'string' && row.sessionTitle !== '') {
            text.append(make('span', 'fo-ship-session', row.sessionTitle));
          }
          text.append(
            make(
              'span',
              'fo-ship-meta',
              `${String(row.subject ?? '')}${agoSuffix(row.at) ? ` ·${agoSuffix(row.at)}` : ''}` +
                (row.unverified === true ? ' (could not check whether this already shipped)' : ''),
            ),
          );
          if (carries.length > 0) text.append(make('span', 'fo-ship-meta', `also carries: ${carries.join(', ')}`));
          const why = make('span', 'fo-ship-meta fo-ship-locked');
          why.hidden = true;
          text.append(why);
          label.append(box, text);
          list.append(label);
          boxes.push(box);
          rows.push({ name, carries, box, why });
          box.addEventListener('change', () => {
            if (box.checked) explicit.add(name);
            else explicit.delete(name);
            paint();
          });
        }
        }
        body.append(list);

        // Work done on several branches at once needs all of them: one press ticks every row.
        if (rows.length > 1) {
          const all = make('button', 'fo-btn', 'Tick all');
          all.type = 'button';
          all.onclick = () => {
            const every = rows.every((r) => explicit.has(r.name));
            for (const r of rows) {
              if (every) explicit.delete(r.name);
              else explicit.add(r.name);
            }
            all.textContent = every ? 'Tick all' : 'Untick all';
            paint();
          };
          body.insertBefore(all, list);
        }

        go = make('button', 'fo-btn fo-ship-go');
        go.type = 'button';
        function paint() {
          const carriedBy = new Map();
          for (const r of rows) {
            if (!explicit.has(r.name)) continue;
            for (const c of r.carries) if (!carriedBy.has(c)) carriedBy.set(c, r.name);
          }
          for (const r of rows) {
            const by = carriedBy.get(r.name);
            r.box.checked = explicit.has(r.name) || by !== undefined;
            r.box.disabled = by !== undefined;
            r.why.hidden = by === undefined;
            r.why.textContent = by === undefined ? '' : `ticked because ${by} carries it — promoting ${by} promotes this too`;
          }
          const n = boxes.filter((b) => b.checked).length;
          go.textContent = `Ship ${n} branch${n === 1 ? '' : 'es'}`;
          go.disabled = n === 0;
        }
        paint();
        foot.append(go);
      }

      panel.append(body, foot);
      scrim.append(panel);
      mountPoint.append(scrim);

      const finish = (value) => {
        scrim.remove();
        document.removeEventListener('keydown', onKey);
        resolve(value);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(null);
      };
      close.onclick = () => finish(null);
      cancel.onclick = () => finish(null);
      scrim.onclick = (e) => {
        if (e.target === scrim) finish(null);
      };
      // In the daemon's own order, not the sheet's: own rows are drawn first,
      // and drawing them first must not change the order they are promoted in.
      const order = waiting.map((r) => String(r.branch));
      if (go !== null) {
        go.onclick = () =>
          finish(
            boxes
              .filter((b) => b.checked)
              .map((b) => b.value)
              .sort((a, b) => order.indexOf(a) - order.indexOf(b)),
          );
      }
      document.addEventListener('keydown', onKey);
      (go ?? cancel).focus();
    });
  }

  /**
   * How long ago, in words, or nothing at all.
   *
   * " a minute ago" is what turns "already merged" from a puzzling refusal into
   * an answer. An unreadable or future timestamp yields an empty string rather
   * than a wrong one: a confident "in 3 minutes" is worse than no time at all.
   */
  function agoSuffix(iso) {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) return '';
    const secs = Math.round((Date.now() - t) / 1000);
    if (secs < 0) return '';
    if (secs < 90) return ' just now';
    const mins = Math.round(secs / 60);
    if (mins < 60) return ` ${mins} minutes ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return ` ${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.round(hours / 24);
    return ` ${days} day${days === 1 ? '' : 's'} ago`;
  }

  /**
   * Open the preview server in a new tab.
   *
   * The preview shows every active branch merged together, and the merge queue
   * already moves it onto the new commit after a green development merge --
   * measured 2026-09-23, the preview worktree and `development` were on the
   * same commit with nobody having touched it. So the owner never has to
   * refresh anything; he only has to be able to REACH it, which until now meant
   * remembering a port.
   *
   * Which address, is the daemon's answer rather than a guess here: a port
   * typed into the panel is a port that goes stale silently.
   */
  async function pillPreview() {
    const btn = $('[data-act="pill-preview"]');
    btn.disabled = true;
    let foreign = null;
    try {
      // The press is the request to SEE it: the daemon starts the preview when
      // it is down (config/previews.json says how, per repository), so the
      // answer may take as long as a server start. Said while it waits.
      setPreviewDot('off', 'opening the preview…');
      const slow = setTimeout(() => turn('trace', '', 'the preview is not running — starting it now…'), 1500);
      let r;
      try {
        r = await host.api(previewOpenPath(), { method: 'POST', body: '{}' });
      } finally {
        clearTimeout(slow);
      }
      // The press just probed the server; the dot says what it found.
      setPreviewDot(r.url && r.up === true ? 'ok' : 'off', r.url ? `${r.url} is ${r.up === true ? '' : 'not '}answering` : String(r.error ?? 'no preview server configured'));
      if (r.started === true) turn('trace', '', `started the ${r.name ?? ''} preview`.replace('  ', ' '));
      if (typeof r.moved === 'string' && r.moved !== '') turn('trace', '', `preview folder ${r.moved}`);
      for (const n of Array.isArray(r.notes) ? r.notes : []) turn('trace', '', String(n), 'fo-err');
      if (r.foreign === true) {
        // Not an error: this repository simply has no preview. Said plainly,
        // and the pill stays dimmed with the same sentence on hover.
        foreign = String(r.error ?? 'this repository has no preview server');
        turn('trace', '', foreign);
        return;
      }
      if (r.url === undefined || r.url === null || r.url === '') {
        turn('trace', '', String(r.error ?? 'this machine has no preview server configured'), 'fo-err');
        return;
      }
      if (r.up !== true) {
        // The daemon TRIED to start it and could not: said with its reason,
        // rather than opened. A new tab onto a dead port is a browser error
        // page, which reads as the button being broken.
        turn('trace', '', `the preview at ${r.url} is not answering: ${String(r.error ?? 'it could not be started')}`, 'fo-err');
        return;
      }
      // Inside Senka first (the live preview, which can be detached into its
      // own window). The editor panel cannot frame a page; it keeps its own
      // way of opening a link, and a browser tab without one has window.open.
      if (previewHost.open(r.url, 'Preview server', 'server')) turn('trace', '', `opened the preview in Senka: ${r.url}`);
      else {
        if (host.openExternal) await host.openExternal(r.url);
        else window.open(r.url, '_blank', 'noopener');
        turn('trace', '', `opened the preview: ${r.url}`);
      }
    } catch (e) {
      turn('trace', '', `could not ask the daemon where the preview is: ${String(e)}`, 'fo-err');
    } finally {
      btn.disabled = false;
      setPreviewForeign(foreign);
    }
  }

  $('[data-act="pill-preview"]').onclick = () => void pillPreview();
  $('[data-act="pill-merge"]').onclick = () => void pillMerge();
  $('[data-act="pill-ship"]').onclick = () => void pillShipIt();
  $('[data-act="pill-commit"]').onclick = () => void pillCommit();
  $('[data-act="pill-rewind"]').onclick = () => void pillRewind();
  $('[data-act="pill-share"]').onclick = () => void pillShare();

  /**
   * The public read-only link (src/public-link.ts). Create stays off until the
   * preview was shown, and goes off again when anything changes: the daemon is
   * sent the preview's digest, so only what was looked at is published.
   */
  async function publicLinkSection(menu, id, old) {
    const box = document.createElement('div');
    box.className = 'fo-share-public';
    box.dataset['publicLink'] = '';
    if (old) old.replaceWith(box);
    else menu.append(box);
    const line = (text, cls = 'fo-rewind-note') => {
      const d = document.createElement('div');
      d.className = cls;
      d.textContent = text;
      return d;
    };
    const route = `/api/session/${id}/public-link`;
    let state0;
    try {
      state0 = await host.api(route);
    } catch (err) {
      box.append(line(`${tr('Public link is not available', 'Javni link nije dostupan')}: ${String(err?.message ?? err)}`));
      return;
    }
    const link = state0?.link ?? null;
    const button = (label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-rewind-row';
      b.textContent = label;
      return b;
    };
    const select = (options, chosen) => {
      const sel = document.createElement('select');
      sel.className = 'fo-set-select';
      for (const [value, label] of options) {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = label;
        sel.append(o);
      }
      if (options.some(([value]) => value === chosen)) sel.value = chosen;
      return sel;
    };
    const scope = select(
      [['', tr('Whole conversation', 'Ceo razgovor')], ...(state0?.messages ?? []).map((m) => [m.at, `${tr('Up to', 'Do poruke')}: ${m.text}`])],
      link?.untilAt ?? '',
    );
    const days = select(
      [
        ...(link ? [['keep', tr('Keep the current end', 'Rok ostaje isti')]] : []),
        ['0', tr('Until turned off', 'Dok ga ne ugasim')],
        ['7', tr('7 days', '7 dana')],
        ['30', tr('30 days', '30 dana')],
      ],
      link ? 'keep' : '0',
    );
    const online = document.createElement('input');
    online.type = 'checkbox';
    online.checked = Boolean(link?.online);
    online.disabled = Boolean(link?.online);
    const onlineRow = document.createElement('label');
    onlineRow.className = 'fo-rewind-note';
    onlineRow.append(online, ` ${tr('Also online, on the team web host (anyone with the link can open it)', 'I online, na timskom serveru (otvara ga svako ko ima link)')}`);
    if (state0?.team !== true) onlineRow.hidden = true;
    const summary = line('');
    const frame = document.createElement('iframe');
    frame.className = 'fo-share-preview';
    frame.setAttribute('sandbox', '');
    frame.title = tr('Preview of the public page', 'Pregled javne stranice');
    frame.hidden = true;
    const previewBtn = button(tr('Preview the public page', 'Pregledaj javnu stranicu'));
    const createBtn = button(link ? tr('Update snapshot', 'Osveži snimak') : tr('Create link', 'Napravi link'));
    const saveBtn = button(tr('Download .html', 'Preuzmi .html'));
    createBtn.disabled = true;
    saveBtn.disabled = true;
    let seen = null;
    const stale = () => {
      seen = null;
      createBtn.disabled = true;
      saveBtn.disabled = true;
      frame.hidden = true;
      summary.textContent = '';
    };
    scope.onchange = stale;
    const ask = (more) =>
      host.api(route, { method: 'POST', body: JSON.stringify({ ...(scope.value ? { untilAt: scope.value } : {}), ...more }) });
    const redraw = () => void publicLinkSection(menu, id, box);
    previewBtn.onclick = async () => {
      stale();
      try {
        const p = await ask({});
        if (p?.preview !== true || typeof p.html !== 'string') {
          summary.textContent = tr('The daemon did not return a preview', 'Senka nije vratila pregled');
          return;
        }
        seen = p;
        frame.srcdoc = p.html;
        frame.hidden = false;
        summary.textContent = `${tr('Records', 'Zapisa')}: ${p.records} · ${Number.isFinite(p.bytes) ? (p.bytes / 1024).toFixed(1) : '?'} KB · ${tr('hidden details', 'sakrivenih podataka')}: ${p.redactedCount}`;
        createBtn.disabled = false;
        saveBtn.disabled = false;
      } catch (err) {
        summary.textContent = String(err?.message ?? err);
      }
    };
    createBtn.onclick = async () => {
      if (!seen) return;
      createBtn.disabled = true;
      summary.textContent = tr('Publishing…', 'Objavljujem…');
      try {
        const r = await ask({
          confirm: true,
          digest: seen.digest,
          ...(days.value === 'keep' ? {} : { days: Number(days.value) }),
          ...(online.checked ? { online: true } : {}),
        });
        if (typeof r?.link?.share !== 'string') {
          summary.textContent = tr('The daemon did not confirm the link', 'Senka nije potvrdila link');
          return;
        }
        if (r.deployError || r.saveError) turn('trace', '', `${tr('Public link saved, with a warning', 'Javni link je sačuvan, uz upozorenje')}: ${r.saveError ?? r.deployError}`, 'fo-err');
        redraw();
      } catch (err) {
        summary.textContent = String(err?.message ?? err);
      }
    };
    saveBtn.onclick = () => {
      if (!seen) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([seen.html], { type: 'text/html' }));
      a.download = 'razgovor-iz-senke.html';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    box.append(
      line(tr('Public link, read-only', 'Javni link, samo za čitanje'), 'fo-share-title'),
      line(tr('Your messages, the answers and the plan. No tool output; keys, paths and e-mails are hidden. Names and numbers in the text are not: look at the preview.', 'Tvoje poruke, odgovori i plan. Bez ispisa alata; ključevi, putanje i e-mail adrese su sakriveni. Imena i brojevi u tekstu nisu: pogledaj pregled.')),
    );
    if (state0?.team !== true) box.append(line(tr('Without a team: a local link and the .html file; nothing is sent to a server.', 'Bez tima: lokalni link i .html fajl; ništa se ne šalje na server.')));
    if (link) {
      const url = new URL(link.share, location.origin).toString();
      const copy = (label, value) => {
        const b = button(label);
        b.onclick = async () => {
          try {
            await navigator.clipboard.writeText(value);
            b.textContent = tr('Copied', 'Kopirano');
          } catch {
            window.prompt(label, value);
          }
        };
        return b;
      };
      if (link.turningOff) box.append(line(tr('Being turned off: the web host has not dropped it yet.', 'Gasi se: server ga još nije uklonio.')));
      box.append(line(link.expired ? tr('The link has ended.', 'Link je istekao.') : link.expiresAt ? `${tr('Active until', 'Aktivan do')} ${new Date(link.expiresAt).toLocaleDateString()}` : tr('Active until you turn it off.', 'Aktivan dok ga ne ugasiš.')));
      box.append(copy(tr('Copy local link', 'Kopiraj lokalni link'), url));
      if (link.online) {
        box.append(copy(tr('Copy online link', 'Kopiraj online link'), link.online.url));
        if (!link.online.live) box.append(line(tr('The site has not picked it up yet.', 'Sajt ga još nije preuzeo.')));
      }
      const off = button(tr('Turn off link', 'Ugasi link'));
      off.onclick = async () => {
        off.disabled = true;
        try {
          const r = await host.api(route, { method: 'DELETE' });
          if (r?.offline === false) turn('trace', '', `${tr('Turned off here; the site is still updating', 'Ugašen ovde; sajt se još osvežava')}: ${r.deployError ?? ''}`, 'fo-err');
          redraw();
        } catch (err) {
          summary.textContent = String(err?.message ?? err);
          off.disabled = false;
        }
      };
      box.append(off);
    }
    box.append(scope, days, onlineRow, previewBtn, summary, frame, createBtn, saveBtn);
  }

  /**
   * Share this session: a public read-only link (above), or with one teammate (src/team-routes.ts).
   *
   * Preview first, always: the daemon redacts the session and answers what
   * WOULD be sent -- records, bytes, how many secrets it replaced -- and
   * uploads nothing. Upload is enabled only after a preview, and disabled
   * again the moment the teammate or the note changes, so what the person
   * approved is exactly what leaves. Over 1 MB the daemon refuses (413) and
   * says to rewind or share a shorter session; nothing is trimmed.
   *
   * Same menu idiom as rewind, under the branch bar.
   */
  async function pillShare() {
    const old = root.querySelector('[data-share-menu]');
    if (old) {
      old.remove();
      return;
    }
    if (!state.sessionId) return;
    const id = state.sessionId;
    const menu = document.createElement('div');
    menu.className = 'fo-rewind-menu';
    menu.dataset['shareMenu'] = '';
    root.querySelector('[data-branch]')?.after(menu);
    void publicLinkSection(menu, id);
    // The teammate half says why it is unavailable under the public link, which needs no team.
    const cannot = (why) => {
      const n = document.createElement('div');
      n.className = 'fo-rewind-note';
      n.textContent = `cannot send to a teammate: ${why}`;
      menu.append(n);
    };
    let shares;
    let roster;
    try {
      shares = await host.api('/api/cloud/shares');
      if (shares?.available === false) {
        const why =
          shares.reason === 'schema'
            ? 'sharing needs a Senka Cloud update'
            : shares.reason === 'offline'
              ? 'the team cloud cannot be reached (offline)'
              : shares.reason === 'no-team-selected'
                ? 'this Senka has no team selected -- pick one in Settings → Team'
                : 'sharing needs a team -- join or create one in Settings → Team';
        cannot(why);
        return;
      }
      roster = (await host.api('/api/cloud/members'))?.members ?? [];
    } catch (err) {
      cannot(String(err?.message ?? err));
      return;
    }
    const me = shares?.cloud?.userId ?? null;
    const mates = roster.filter((m) => m.user_id !== me);
    if (mates.length === 0) {
      cannot('nobody else is on your team yet');
      return;
    }

    const note = document.createElement('div');
    note.className = 'fo-rewind-note';
    note.textContent = 'Redacted before it leaves (titles, folders, keys, long tool output). Goes to one teammate, expires in 7 days, revocable in Settings → Team.';
    const pick = document.createElement('select');
    pick.className = 'fo-set-select';
    for (const m of mates) {
      const o = document.createElement('option');
      o.value = m.user_id;
      o.textContent = m.display_name || m.email || m.user_id;
      pick.append(o);
    }
    const msg = document.createElement('input');
    msg.className = 'fo-set-text';
    msg.placeholder = 'Note for them (optional, 200 characters)';
    msg.maxLength = 200;
    const summary = document.createElement('div');
    summary.className = 'fo-rewind-note';
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'fo-rewind-row';
    previewBtn.textContent = 'Preview what will be sent';
    const uploadBtn = document.createElement('button');
    uploadBtn.type = 'button';
    uploadBtn.className = 'fo-rewind-row';
    uploadBtn.textContent = 'Upload';
    // One click sends: the daemon redacts the same way for both answers, and
    // the success line says what went (records, size, secrets redacted, to whom).
    const stale = () => {
      summary.textContent = '';
    };
    pick.onchange = stale;
    msg.oninput = stale;

    // A size the daemon did not send must read as unknown, never as "NaN KB".
    const kbOf = (b) => (typeof b === 'number' && Number.isFinite(b) ? `${(b / 1024).toFixed(1)} KB` : 'size unknown');
    const ask = (confirm) =>
      host.api('/api/cloud/shares', {
        method: 'POST',
        body: JSON.stringify({ sessionId: id, toUser: pick.value, note: msg.value, confirm }),
      });
    previewBtn.onclick = async () => {
      stale();
      try {
        const p = await ask(false);
        if (p?.preview !== true) {
          summary.textContent = 'cannot share: the daemon did not return a preview';
          return;
        }
        summary.textContent =
          `${p.records} records · ${kbOf(p.bytes)} · ${p.redactedCount} secret${p.redactedCount === 1 ? '' : 's'} redacted` +
          ` · note: ${p.note ? `“${p.note}”` : '(none)'} · to ${pick.selectedOptions[0]?.textContent ?? ''}`;
        uploadBtn.disabled = false;
      } catch (err) {
        // A 413 lands here with the daemon's own words: rewind or share a shorter session.
        summary.textContent = `cannot share: ${String(err?.message ?? err)}`;
      }
    };
    uploadBtn.onclick = async () => {
      if (uploadBtn.disabled) return;
      uploadBtn.disabled = true;
      summary.textContent = 'Uploading…';
      try {
        const r = await ask(true);
        // Only an answer carrying the new share's id is a share that exists.
        if (typeof r?.shareId !== 'string' || r.shareId === '') {
          summary.textContent = 'upload failed: the daemon did not confirm the share';
          return;
        }
        menu.remove();
        turn('trace', '', `shared with ${pick.selectedOptions[0]?.textContent ?? 'your teammate'} (${kbOf(r.bytes)}, ${r.redactedCount} redacted); expires in 7 days`);
      } catch (err) {
        // The 502 "the send may have reached the cloud" keeps Upload disabled:
        // a second click could make a second share -- a look at Sent first.
        const why = String(err?.message ?? err);
        summary.textContent = `upload failed: ${why}`;
        if (/may have reached/.test(why)) return;
      }
      uploadBtn.disabled = false;
    };
    menu.append(note, pick, msg, previewBtn, summary, uploadBtn);
  }

  /**
   * Rewind: pick one of your messages, and the files and the conversation go
   * back to before it (src/checkpoints.ts). A small list under the bar, newest
   * first, each turn saying how many files it would put back -- counted from
   * that turn on, because that is what the rewind touches.
   *
   * A file someone else changed since is refused by the daemon, nothing
   * touched; the refusal names the files and only a second, explicit yes
   * overwrites them.
   */
  async function pillRewind() {
    const old = root.querySelector('[data-rewind-menu]');
    if (old) {
      old.remove();
      return;
    }
    if (!state.sessionId || state.busy) return;
    const id = state.sessionId;
    let r;
    try {
      r = await host.api(`/api/session/${id}/checkpoints`);
    } catch (err) {
      turn('trace', '', `could not list turns to rewind: ${String(err?.message ?? err)}`, 'fo-err');
      return;
    }
    const turns = Array.isArray(r?.turns) ? r.turns : [];
    if (turns.length === 0) {
      turn('trace', '', 'nothing to rewind: this session has no messages yet', 'fo-err');
      return;
    }
    const menu = document.createElement('div');
    menu.className = 'fo-rewind-menu';
    menu.dataset['rewindMenu'] = '';
    const note = document.createElement('div');
    note.className = 'fo-rewind-note';
    note.textContent = String(r.shellNote ?? '');
    menu.append(note);
    // From each turn to the end: what a rewind to it would put back -- counted
    // by the daemon, each file once however many turns touched it.
    const rows = [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-rewind-row';
      const files = Number(t.fromHere) || 0;
      b.textContent = `${String(t.text).replace(/\s+/g, ' ').slice(0, 70)} — ${files} file${files === 1 ? '' : 's'}`;
      b.title = t.at;
      // Choosing a mode that touches files asks for confirmation before sending the rewind.
      b.onclick = () => showModes(t, files);
      // The second action on the same message: a copy up to it, the original untouched (docs/PLAN-grananje-razgovora.md).
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'fo-rewind-row fo-rewind-copy';
      c.textContent = tr('↳ Try another idea from here', '↳ Isprobaj drugu ideju odavde');
      c.title = tr('A copy of the conversation before this message, in its own folder; this session stays as it is.', 'Kopija razgovora pre ove poruke, u svom folderu; ova sesija ostaje kakva jeste.');
      c.onclick = () => {
        menu.remove();
        void copyFrom(id, t);
      };
      rows.push(b, c);
    }
    const showTurns = () => menu.replaceChildren(note, ...rows.slice(0, 40));
    const showModes = (t, files) => {
      const head = document.createElement('div');
      head.className = 'fo-rewind-note';
      head.textContent = String(t.text).replace(/\s+/g, ' ').slice(0, 120);
      const choice = (label, mode, disabled) => {
        const c = document.createElement('button');
        c.type = 'button';
        c.className = 'fo-rewind-row';
        c.textContent = label;
        c.disabled = disabled;
        c.onclick = () => { menu.remove(); void doRewind(id, t, mode); };
        return c;
      };
      const n = `${files} ${tr(files === 1 ? 'file' : 'files', 'fajl(ova)')}`;
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'fo-rewind-row';
      back.textContent = tr('← Back to messages', '← Nazad na poruke');
      back.onclick = showTurns;
      menu.replaceChildren(
        head,
        choice(tr(`Restore files and conversation (${n})`, `Vrati fajlove i razgovor (${n})`), 'both', false),
        choice(tr('Restore conversation only (keep files on disk)', 'Vrati samo razgovor (fajlovi ostaju)'), 'conversation', false),
        choice(tr(`Restore files only (${n}, keep conversation)`, `Vrati samo fajlove (${n}, razgovor ostaje)`), 'files', files === 0),
        back,
      );
    };
    showTurns();
    root.querySelector('[data-branch]')?.after(menu);
  }

  /** Opens the copy, its message back in the box to change and send; where its code starts is drawn from its `copied` record. */
  async function copyFrom(id, t) {
    try {
      const r = await host.api(`/api/session/${id}/copy`, { method: 'POST', body: JSON.stringify({ toAt: t.at }) });
      await openSession(r.id);
      input.value = String(r.text ?? '');
      grow();
      input.focus();
    } catch (err) {
      turn('trace', '', `${tr('copy not made', 'kopija nije napravljena')}: ${String(err?.message ?? err)}`, 'fo-err');
    }
  }

  function offerPick(done) {
    // An older Scatter run gave each worker another task: there is no one answer to choose.
    if (done === null || done.mode === 'scatter' || !done.at) return;
    const lanes = [...log.querySelectorAll('.fo-run')]
      // Not the break round: what a worker wrote when set to break the agreement is an attack, not its answer.
      .filter((block) => block.dataset['fanoutAt'] === done.at && block.dataset['round'] !== 'break')
      .flatMap((block) => [...block.querySelectorAll('.fo-lane')]);
    for (const lane of lanes) {
      const worker = lane.dataset['worker'];
      if (!worker || !['done', 'exhausted'].includes(lane.dataset['status'])) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-lane-pick';
      b.textContent = tr('Go on from this answer', 'Nastavi od ovog');
      b.onclick = () => void doPick(done.at, worker, b);
      lane.querySelector('.fo-lane-head')?.after(b);
    }
  }

  async function doPick(fanoutAt, provider, button) {
    const id = state.sessionId;
    button.disabled = true;
    try {
      const r = await host.api(`/api/session/${id}/pick`, { method: 'POST', body: JSON.stringify({ fanoutAt, provider }) });
      if (r?.ok !== true) throw new Error(r?.error ?? tr('The chosen answer was not saved', 'Izbor odgovora nije sačuvan'));
      if (state.sessionId !== id) return;
      markPick(r.fanoutAt, r.provider);
      if (r.unchanged === true) return;
      notePickFiles(r);
      if (r.branch !== undefined) {
        turn('trace', '', tr(`going on from ${provider}'s answer, on branch ${r.branch}`, `nastavak od odgovora koji je dao ${provider}, na grani ${r.branch}`));
        void refreshBranch();
      }
    } catch (err) {
      turn('trace', '', `${tr('could not choose this answer', 'izbor nije uspeo')}: ${String(err?.message ?? err)}`, 'fo-err');
    } finally {
      button.disabled = false;
    }
  }

  function notePickFiles(pick) {
    if (pick.leftFrom === undefined || pick.uncommittedLeft === 0) return;
    const folder = pick.leftFrom === 'worker';
    const source = folder ? 'the worker’s folder' : 'the previous folder';
    const where = folder ? 'folderu radnika' : 'prethodnom folderu';
    const message = typeof pick.uncommittedLeft === 'number'
      ? tr(`Changed files left without a commit in ${source} • ${pick.uncommittedLeft}`, `U ${where} ostali su fajlovi sa nesačuvanim izmenama (${pick.uncommittedLeft}).`)
      : tr(`Could not check unsaved changes in ${source}.`, `Nisam mogla da proverim nesačuvane izmene u ${where}.`);
    turn('trace', '', message);
  }

  /** A turn that ran after a run closed its choice (the daemon refuses it too). */
  function dropPicks() {
    for (const b of log.querySelectorAll('.fo-lane-pick')) b.remove();
  }

  /** Says on each lane of that run which answer was chosen; the others stay, marked as kept. */
  function markPick(fanoutAt, provider) {
    for (const block of log.querySelectorAll('.fo-run')) {
      if (block.dataset['fanoutAt'] !== fanoutAt) continue;
      for (const lane of block.querySelectorAll('.fo-lane')) {
        const chosen = lane.dataset['worker'] === provider;
        lane.dataset['picked'] = chosen ? 'yes' : 'no';
        let mark = lane.querySelector('.fo-lane-mark');
        if (mark === null) {
          mark = document.createElement('p');
          mark.className = 'fo-lane-mark';
          lane.querySelector('.fo-lane-head')?.after(mark);
        }
        mark.textContent = chosen ? tr('chosen', 'izabrano') : tr('kept, not chosen', 'sačuvano, nije izabrano');
      }
    }
  }

  async function doRewind(id, t, mode = 'both', force = false) {
    try {
      if (!force && mode !== 'conversation') {
        const english = `Restore files to before “${t.text}”? This can remove files created after that message.`;
        const confirmed = await host.confirm(tr(english, `Vrati fajlove na stanje pre „${t.text}“? Ovo može da ukloni fajlove nastale posle te poruke.`));
        if (!confirmed) return;
      }
      const r = await host.api(`/api/session/${id}/rewind`, { method: 'POST', body: JSON.stringify({ toAt: t.at, mode, force }) });
      const n = (r.restored?.length ?? 0) + (r.removed?.length ?? 0);
      await openSession(id);
      // The message comes back to be changed and sent again, unless it is still in the conversation.
      if (mode !== 'files' && input.value.trim() === '') {
        input.value = String(t.fullText ?? t.text);
        grow();
        input.focus();
      }
      const said = mode === 'conversation'
        ? tr('rewound the conversation only (files on disk kept as they are)', 'vraćen samo razgovor (fajlovi na disku ostali kakvi jesu)')
        : mode === 'files'
          ? tr(`rewound files only: ${n} file(s) put back; conversation kept`, `vraćeni samo fajlovi: ${n} fajl(ova) vraćeno; razgovor ostaje`)
          : `rewound: ${n} file${n === 1 ? '' : 's'} put back.`;
      turn('trace', '', `${said} ${String(r.shellNote ?? '')}`);
      // Said separately and loudly: these files did NOT go back, or went back
      // over someone else's change. A rewind that hid either would leave the
      // files and the conversation telling two different stories.
      const kept = Array.isArray(r.notRestored) ? r.notRestored : [];
      if (kept.length > 0) {
        turn('trace', '', `NOT put back (still hold the rewound turn's content): ${kept.map((c) => `${c.path} — ${c.why}`).join('; ')}`, 'fo-err');
      }
      const over = Array.isArray(r.forced) ? r.forced : [];
      if (over.length > 0) {
        turn('trace', '', `overwrote changes made outside this session: ${over.map((c) => c.path).join(', ')}`, 'fo-err');
      }
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (!force && msg.startsWith('files changed since the session wrote them')) {
        const ok = await host.confirm(`${msg}\n\nOverwrite those changes and rewind anyway?`);
        if (ok) await doRewind(id, t, mode, true);
        return;
      }
      turn('trace', '', `rewind failed: ${msg}`, 'fo-err');
    } finally {
      void refreshStatus();
    }
  }

  /**
   * The routing mark opens on hover, on focus AND on a click.
   *
   * Hover alone is a control a keyboard and a phone cannot reach, and "why did
   * THAT model get this" is exactly the question asked after an answer nobody
   * expected. The click LATCHES it open, so each chip's own title can be
   * hovered without the panel closing under the pointer.
   */
  const routeBar = $('[data-branch]');
  const routeMark = $('[data-act="route-info"]');
  const showRoute = (open) => {
    routeBar.dataset['route'] = open ? 'open' : 'shut';
    routeMark.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  routeMark.onclick = () => showRoute(routeBar.dataset['route'] !== 'open');
  // Escape closes it and leaves focus on the mark: losing your place in the
  // tab order is how a keyboard user gets stranded.
  routeMark.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || routeBar.dataset['route'] !== 'open') return;
    ev.stopPropagation();
    showRoute(false);
  });
  document.addEventListener('pointerdown', (ev) => {
    if (routeBar.dataset['route'] === 'open' && !routeBar.contains(ev.target)) showRoute(false);
  });

  /**
   * The compass mark opens on hover, on focus AND on a click -- the same
   * idiom as the routing mark beside it, for the same reason: hover alone is
   * a control a keyboard and a phone cannot reach, and the click LATCHES the
   * panel open so its own text can be selected and read without it closing
   * under the pointer.
   */
  //
  // Pinned means pinned (owner, 2026-10-13): "klikom ga prikazuje trajno,
  // ponovni klik ga sakriva". So a pinned compass does NOT close on a click
  // elsewhere, survives a session switch (clearCompass leaves the latch) and a
  // reload (fo-compass), and closes only on its own mark or on Escape there.
  // On a touch screen, with no hover, the click alone opens and closes it.
  const compassMark = $('[data-act="compass-info"]');
  const showCompass = (open) => {
    routeBar.dataset['compass'] = open ? 'open' : 'shut';
    compassMark.setAttribute('aria-expanded', open ? 'true' : 'false');
    try { localStorage.setItem('fo-compass', open ? 'pinned' : 'shut'); } catch { /* private mode: the pin lasts this page */ }
  };
  {
    let pinned = false;
    try { pinned = localStorage.getItem('fo-compass') === 'pinned'; } catch { /* private mode: start unpinned */ }
    routeBar.dataset['compass'] = pinned ? 'open' : 'shut';
    compassMark.setAttribute('aria-expanded', pinned ? 'true' : 'false');
  }
  compassMark.onclick = () => showCompass(routeBar.dataset['compass'] !== 'open');
  compassMark.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || routeBar.dataset['compass'] !== 'open') return;
    ev.stopPropagation();
    showCompass(false);
  });

  renderBranch();
  void refreshPreviewDot();

  /**
   * The two folded groups: close on an outside click, on Escape, and after a
   * pick in Multi.
   *
   * `<details>` handles opening on its own; what it does NOT do is close when
   * attention moves elsewhere, and a menu left hanging over the conversation
   * is the thing that would make this fold worse than the row it replaced.
   *
   * Mode is deliberately LEFT OPEN after a click -- three switches, and
   * someone flipping one often flips another. Multi closes, because each of
   * its items starts a run and the menu has nothing left to offer.
   */
  const menus = [...root.querySelectorAll('.fo-menu')];

  function closeMenus(except = null) {
    for (const m of menus) if (m !== except) m.open = false;
  }

  for (const m of menus) {
    // `name` gives native mutual exclusion, but only from Chromium 120 on,
    // and this page is also served to whatever browser the owner points at
    // the daemon. Doing it here too costs one line and cannot disagree with
    // the attribute: both say "only one open".
    m.addEventListener('toggle', () => {
      if (m.open) closeMenus(m);
    });
  }

  // pointerdown, not click: the menu must be gone before whatever was clicked
  // reacts, otherwise it sits over the answer for one frame.
  document.addEventListener('pointerdown', (ev) => {
    if (!menus.some((m) => m.open)) return;
    if (menus.some((m) => m.contains(ev.target))) return;
    closeMenus();
  });

  root.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const open = menus.find((m) => m.open);
    if (!open) return;
    ev.stopPropagation();
    open.open = false;
    // Focus goes back to the control that opened it, not to the document:
    // losing your place in the tab order is how a keyboard user gets stranded.
    open.querySelector('summary')?.focus();
  });

  // Up and Down walk the rows, as in any menu; on a closed face they open it.
  root.addEventListener('keydown', (ev) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    const menu = ev.target.closest?.('.fo-menu');
    if (!step || !menu || ev.target.matches('input, select, textarea')) return;
    ev.preventDefault();
    menu.open = true;
    const rows = [...menu.querySelectorAll('.fo-menu-panel button:not(:disabled)')].filter((b) => b.offsetParent !== null);
    if (rows.length === 0) return;
    const at = rows.indexOf(document.activeElement);
    rows.at(at === -1 ? (step === 1 ? 0 : -1) : (at + step) % rows.length).focus();
  });

  // After the existing handler has run, so the action starts and the menu
  // gets out of the way. Mode is excluded above by its own [data-menu].
  root.querySelector('[data-menu="multi"]')?.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-act]')) closeMenus();
  });

  /**
   * The switch reads the same whether it is on or off.
   *
   * It says what it DOES ("runs git cleanup unattended"), not how safe it is,
   * and both states name the boundary it never crosses -- a control whose label
   * only appears when something is disabled teaches nothing about the case that
   * matters.
   *
   * Changing it only affects the NEXT session: the flag is written into the
   * session record at creation and the daemon reads it from there, so saying
   * otherwise would be a lie the UI tells about the daemon's behaviour.
   */
  function renderAuto() {
    autoBtn.dataset['on'] = state.autoApprove ? 'yes' : 'no';
    autoBtn.textContent = state.autoApprove ? 'Auto ✓' : 'Auto ✗';
    autoBtn.title = state.autoApprove
      ? 'Runs git cleanup (reset --hard, clean -f, stash, checkout .) unattended.\nDeleting files or database rows still stops and asks.\nApplies to sessions started from now on.'
      : 'Asks before every destructive command.\nApplies to sessions started from now on.';
    syncMenuFace(autoBtn);
  }

  autoBtn.onclick = () => {
    state.autoApprove = !state.autoApprove;
    try {
      localStorage.setItem('fo-auto', state.autoApprove ? 'on' : 'off');
    } catch {
      // A private window forgets the preference; the session still honours it.
    }
    renderAuto();
    turn(
      'trace',
      '',
      state.autoApprove
        ? 'auto-approve ON for new sessions — git cleanup runs unattended; deleting files or rows still asks'
        : 'auto-approve OFF for new sessions — every destructive command asks',
    );
  };
  renderAuto();

  /**
   * The proof gate, as a switch that says what it does in both states.
   *
   * Off is a real choice -- a conversation, or a directory with nothing to
   * build -- but it is the choice that lets a worker claim work nobody checked,
   * so the off label says exactly that rather than sounding neutral.
   */
  function renderProof() {
    proofBtn.dataset['on'] = state.proveBeforeDone ? 'yes' : 'no';
    proofBtn.textContent = state.proveBeforeDone ? 'Proof ✓' : 'Proof ✗';
    proofBtn.title = state.proveBeforeDone
      ? "The worker runs this repository's proof before it may finish.\nA failing proof sends it back to fix the error instead of ending the turn.\nApplies to sessions started from now on."
      : 'The worker may finish without running anything -- EXCEPT while the session\'s loop switch is on: then the proof still runs after any change.\nApplies to sessions started from now on.';
    syncMenuFace(proofBtn);
  }

  proofBtn.onclick = () => {
    state.proveBeforeDone = !state.proveBeforeDone;
    try {
      localStorage.setItem('fo-proof', state.proveBeforeDone ? 'on' : 'off');
    } catch {
      // A private window forgets the preference; the session still honours it.
    }
    renderProof();
    turn(
      'trace',
      '',
      state.proveBeforeDone
        ? 'proof gate ON for new sessions — a worker must pass the repository proof before it can finish'
        : 'proof gate OFF for new sessions — "done" will not be checked against anything',
    );
  };
  renderProof();

  /**
   * Plan mode, as a switch on the CURRENT session.
   *
   * Unlike the proof gate beside it, this is not a preference for sessions
   * started later -- it is the state of this one, held by the daemon, stored
   * in its log and read back on reopen. So the button reflects the server
   * rather than a local variable: a switch that shows what this browser last
   * clicked, while the daemon holds something else, is worse than no switch.
   */
  const planBtn = $('[data-act="plan-mode"]');

  function renderPlanMode() {
    const on = state.planOnly === true;
    planBtn.dataset['on'] = on ? 'yes' : 'no';
    planBtn.textContent = on ? 'Plan ✓' : 'Plan';
    planBtn.title = on
      ? 'Plan mode is ON for this session.\nThe worker may read, search and fetch. Writing, editing, the shell and merges are refused by the system.\nIt comes back with a proposal; you apply it by turning this off.'
      : 'Plan mode is OFF.\nThe worker may change files, run commands and submit merges, subject to the usual gates.';
    syncMenuFace(planBtn);
  }

  planBtn.onclick = async () => {
    const id = state.sessionId;
    if (!id) {
      // Nothing to toggle: the mode lives on a session, and there is not one
      // yet. Said out loud rather than silently ignored -- a button that does
      // nothing without saying why reads as broken.
      turn('trace', '', 'plan mode applies to a session; send a message first, then turn it on');
      return;
    }

    const want = !(state.planOnly === true);
    planBtn.disabled = true;
    try {
      const r = await host.api(`/api/session/${id}/mode`, {
        method: 'POST',
        body: JSON.stringify({ planOnly: want }),
      });
      // Read back what the DAEMON decided, never what was asked for. The
      // button must not show a guard that is not actually on.
      state.planOnly = r.planOnly === true;
    } catch (e) {
      turn('trace', '', `could not change plan mode: ${String(e)}`, 'fo-err');
      return;
    } finally {
      planBtn.disabled = false;
      renderPlanMode();
    }

    turn(
      'trace',
      '',
      state.planOnly
        ? 'plan mode ON — the worker may look; anything that would change something is refused'
        : 'plan mode OFF — the worker may change files and run commands again',
    );
  };
  renderPlanMode();

  /**
   * Auto / manual commit, beside the commit step, on the CURRENT session.
   *
   * Asked for by the owner 2026-09-26: commit is AUTO by default -- when a turn
   * ends with this session's work loose, the daemon has the worker commit it --
   * and one click switches this session to manual, where only the commit step
   * does it. Like plan mode it shows what the DAEMON holds, read back from the
   * answer, never what was clicked.
   *
   * A declaration, looked up by selector, because openSession far above calls
   * it before any const down here exists.
   */
  function renderCommitMode() {
    // The merge switch beside it is drawn here too: every place that learns
    // this session's commit mode learns its merge mode in the same breath.
    const m = document.querySelector('[data-act="pill-merge-mode"]');
    if (m) {
      const onM = state.autoMerge === true;
      m.dataset['on'] = onM ? 'yes' : 'no';
      m.textContent = onM ? 'auto' : 'manual';
      m.title = onM
        ? 'Auto-merge is ON: once the work is committed, this branch goes to the merge queue by itself (conflicts are resolved and checked; the Merge list shows every step).\nClick to switch this session to manual.'
        : 'Auto-merge is OFF: nothing is merged until you press merge.\nClick to turn it on for this session.';
    }
    const l = document.querySelector('[data-act="pill-loop"]');
    if (l) {
      const onL = state.loop !== false;
      l.dataset['on'] = onL ? 'yes' : 'no';
      l.title = onL
        ? 'Loop is ON: once work starts it is checked and redone until it is finished; it stops early only to ask you something.\nClick to turn it off for this session.'
        : 'Loop is OFF: the worker may stop and report before the task is finished.\nClick to turn it back on for this session.';
    }
    const btn = document.querySelector('[data-act="pill-commit-mode"]');
    if (!btn) return;
    const on = state.autoCommit !== false;
    btn.dataset['on'] = on ? 'yes' : 'no';
    btn.textContent = on ? 'auto' : 'manual';
    btn.title = on
      ? 'Auto-commit is ON: when a turn ends with work loose, the worker commits it (never on the integration branch).\nClick to switch this session to manual.'
      : 'Manual commit: nothing is committed until you press commit.\nClick to switch this session back to auto.';
  }

  $('[data-act="pill-loop"]').onclick = async () => {
    const id = state.sessionId;
    if (!id) {
      turn('trace', '', 'loop applies to a session; send a message first (new sessions start with loop on)');
      return;
    }
    const btn = $('[data-act="pill-loop"]');
    const want = state.loop === false;
    btn.disabled = true;
    try {
      const r = await host.api(`/api/session/${id}/mode`, { method: 'POST', body: JSON.stringify({ loop: want }) });
      if (r && r.ok === false) {
        turn('trace', '', `could not change loop: ${String(r.error ?? 'refused')}`, 'fo-err');
        return;
      }
      // What the daemon holds, never what was asked.
      if (typeof r?.loop !== 'boolean') {
        turn('trace', '', 'loop: the daemon did not say which it holds; reload to see', 'fo-err');
        return;
      }
      state.loop = r.loop;
    } catch (e) {
      turn('trace', '', `could not change loop: ${String(e?.message ?? e)}`, 'fo-err');
      return;
    } finally {
      btn.disabled = false;
      renderCommitMode();
    }
  };

  $('[data-act="pill-merge-mode"]').onclick = async () => {
    const id = state.sessionId;
    if (!id) {
      turn('trace', '', 'auto-merge applies to a session; send a message first');
      return;
    }
    const btn = $('[data-act="pill-merge-mode"]');
    const want = state.autoMerge !== true;
    btn.disabled = true;
    try {
      const r = await host.api(`/api/session/${id}/mode`, { method: 'POST', body: JSON.stringify({ autoMerge: want }) });
      if (r && r.ok === false) {
        turn('trace', '', `could not change auto-merge: ${String(r.error ?? 'refused')}`, 'fo-err');
        return;
      }
      // What the daemon holds, never what was asked.
      if (typeof r?.autoMerge !== 'boolean') {
        turn('trace', '', 'auto-merge: the daemon did not say which it holds; reload to see', 'fo-err');
        return;
      }
      state.autoMerge = r.autoMerge;
      if (state.autoMerge !== want) {
        turn('trace', '', `auto-merge: asked for ${want ? 'auto' : 'manual'}, the daemon holds ${state.autoMerge ? 'auto' : 'manual'}`, 'fo-err');
        return;
      }
    } catch (e) {
      turn('trace', '', `could not change auto-merge: ${String(e?.message ?? e)}`, 'fo-err');
      return;
    } finally {
      btn.disabled = false;
      renderCommitMode();
    }
    turn(
      'trace',
      '',
      state.autoMerge
        ? 'auto-merge ON — once the work is committed, this branch goes to the merge queue by itself'
        : 'auto-merge OFF — nothing is merged until you press merge',
    );
    void refreshJobs();
  };

  // "all" beside the Merge queue heading: only re-reads the list (view only).
  $('[data-queue-all]')?.addEventListener('change', () => void refreshJobs());

  // The merge queue can get out of the way without changing its contents.
  (() => {
    const queue = $('[data-queue-segment]');
    const split = $('[data-queue-split]');
    const toggle = $('[data-act="queue-toggle"]');
    if (!queue || !split || !toggle) return;
    const KEY = 'senka.queueCollapsed';
    const apply = (collapsed) => {
      queue.classList.toggle('fo-rail-queue-collapsed', collapsed);
      split.hidden = collapsed;
      toggle.setAttribute('aria-expanded', String(!collapsed));
      // Closed points up (it opens upward), open points down (owner, 2026-11-21); an svg so it sits centred.
      toggle.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${collapsed ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'}"></path></svg>`;
      toggle.title = collapsed ? 'Expand merge queue' : 'Collapse merge queue';
    };
    try { apply(localStorage.getItem(KEY) === 'true'); } catch { apply(false); }
    toggle.onclick = () => {
      const collapsed = !queue.classList.contains('fo-rail-queue-collapsed');
      apply(collapsed);
      try { localStorage.setItem(KEY, String(collapsed)); } catch {}
    };
  })();

  /**
   * The splitter between the sessions and the merge queue: drag (or arrow
   * keys) sets the queue's height; the session list takes the rest. Kept in
   * localStorage per browser -- a convenience, so a failure to read or write
   * it is ignored and the default height stands.
   */
  (() => {
    const split = $('[data-queue-split]');
    const queue = $('[data-queue-segment]');
    if (!split || !queue) return;
    const KEY = 'senka.queueHeight';
    const MIN = 72;
    const maxH = () => {
      const rail = queue.parentElement;
      const playbooks = $('[data-playbooks-segment]');
      const foot = queue.nextElementSibling;
      // Keep three session rows, the currently visible Playbooks height and the
      // rail foot. Playbooks now sits above this queue and may be expanded.
      const reserve = 120
        + (playbooks?.getBoundingClientRect().height ?? 0)
        + (foot?.getBoundingClientRect().height ?? 0);
      return Math.max(MIN, (rail ? rail.clientHeight : 600) - reserve);
    };
    const apply = (h) => {
      if (h === null) {
        queue.style.removeProperty('height');
        queue.style.removeProperty('max-height');
        split.setAttribute('aria-valuenow', '');
        return;
      }
      const v = Math.round(Math.min(maxH(), Math.max(MIN, h)));
      queue.style.height = `${v}px`;
      queue.style.maxHeight = 'none';
      split.setAttribute('aria-valuenow', String(v));
    };
    const save = () => {
      try {
        if (queue.style.height) localStorage.setItem(KEY, queue.style.height.replace('px', ''));
        else localStorage.removeItem(KEY);
      } catch { /* storage unavailable: the height lasts this page only */ }
    };
    try {
      const saved = Number(localStorage.getItem(KEY));
      if (saved > 0) apply(saved);
    } catch { /* storage unavailable: default height */ }
    let startY = 0;
    let startH = 0;
    split.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startY = e.clientY;
      startH = queue.getBoundingClientRect().height;
      split.setPointerCapture(e.pointerId);
      split.classList.add('fo-rail-split-drag');
    });
    split.addEventListener('pointermove', (e) => {
      if (!split.hasPointerCapture(e.pointerId)) return;
      // The splitter sits ABOVE the queue: moving it up makes the queue taller.
      apply(startH + (startY - e.clientY));
    });
    const end = (e) => {
      if (!split.hasPointerCapture(e.pointerId)) return;
      split.releasePointerCapture(e.pointerId);
      split.classList.remove('fo-rail-split-drag');
      save();
    };
    split.addEventListener('pointerup', end);
    split.addEventListener('pointercancel', end);
    split.addEventListener('dblclick', () => {
      apply(null);
      save();
    });
    split.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const h = queue.getBoundingClientRect().height;
      apply(h + (e.key === 'ArrowUp' ? 24 : -24));
      save();
    });
  })();

  $('[data-act="pill-commit-mode"]').onclick = async () => {
    const id = state.sessionId;
    if (!id) {
      turn('trace', '', 'auto-commit applies to a session; send a message first');
      return;
    }
    const btn = $('[data-act="pill-commit-mode"]');
    const want = !(state.autoCommit !== false);
    btn.disabled = true;
    try {
      const r = await host.api(`/api/session/${id}/mode`, {
        method: 'POST',
        body: JSON.stringify({ autoCommit: want }),
      });
      if (r && r.ok === false) {
        turn('trace', '', `could not change auto-commit: ${String(r.error ?? 'refused')}`, 'fo-err');
        return;
      }
      // What the daemon holds, never what was asked -- and said when the two
      // differ, including a reply that does not carry the field at all.
      if (typeof r?.autoCommit !== 'boolean') {
        turn('trace', '', 'auto-commit: the daemon did not say which it holds; reload to see', 'fo-err');
        return;
      }
      state.autoCommit = r.autoCommit;
      if (state.autoCommit !== want) {
        turn('trace', '', `auto-commit: asked for ${want ? 'auto' : 'manual'}, the daemon holds ${state.autoCommit ? 'auto' : 'manual'}`, 'fo-err');
        return;
      }
    } catch (e) {
      turn('trace', '', `could not change auto-commit: ${String(e)}`, 'fo-err');
      return;
    } finally {
      btn.disabled = false;
      renderCommitMode();
    }
    turn(
      'trace',
      '',
      state.autoCommit
        ? 'auto-commit ON — when a turn ends with work loose, the worker commits it'
        : 'auto-commit OFF — nothing is committed until you press commit',
    );
  };
  renderCommitMode();

  /**
   * The desktop switch, on the CURRENT session: the worker's desktop actions
   * (click, type, keys, scroll, windows) run without asking.
   *
   * Like plan mode, it shows what the DAEMON holds, never what was clicked.
   * ON by default and with no end (owner, 2026-10-11), shown only as the
   * coloured "Desktop" on the mode menu -- no bar, no notice: the owner asked
   * not to be told every time. Ctrl+Shift+X still stops every worker that is
   * clicking, from anywhere on the page. Deleting files or rows and reading
   * secrets still ask, and are refused while a worker is clicking.
   *
   * Looked up by function, not held in consts, because `openSession` -- a
   * hoisted declaration far above -- calls renderDesktop, and a const here
   * would still be in its temporal dead zone (see the repo picker note below).
   */
  const desktopEls = () => ({
    btn: root.querySelector('[data-act="desktop"]'),
    bar: root.querySelector('[data-desktop-bar]'),
    text: root.querySelector('[data-desktop-text]'),
  });

  function desktopOn() {
    return state.desktop === true;
  }

  function renderDesktop() {
    const { btn, bar, text } = desktopEls();
    if (!btn || !bar || !text) return;
    const on = desktopOn();
    btn.dataset['on'] = on ? 'yes' : 'no';
    btn.textContent = on ? 'Desktop ✓' : 'Desktop';
    btn.title = on
      ? 'Desktop control is ON (the default).\nThe worker clicks, types and presses keys on this computer without asking, and prefers ways that need no screen (PowerShell, APIs, the built-in browser) so you can keep working. Every action is recorded with a screenshot before and after.\nDeleting files or rows still asks you, and reading secrets is refused; typing such a command into a window is refused too.\nScreenshots see whatever is on screen.\nClick to turn it off for this session; Ctrl+Shift+X stops every worker that is clicking.'
      : 'Desktop control is OFF for this session.\nEach click, keystroke or screenshot the worker wants asks you first.\nClick to turn it back on.';
    syncMenuFace(btn);
    // No bar: on is the normal state, and the owner asked not to be told.
    bar.hidden = true;
    text.textContent = '';
  }

  /** The emergency brake: the switch off in every session that is running a turn. */
  async function stopAllDesktop() {
    try {
      // This session goes off even when idle, so its next turn does not start
      // clicking; other idle sessions keep their switch.
      const r = await host.api('/api/desktop/off', { method: 'POST', body: JSON.stringify(state.sessionId ? { sessionId: state.sessionId } : {}) });
      state.desktopElsewhere = [];
      if (Array.isArray(r.stopped) && r.stopped.includes(state.sessionId)) state.desktop = false;
      const n = (r.stopped ?? []).length;
      turn(
        'trace',
        '',
        r.ok === false
          ? `desktop control OFF (${n}) — ${String(r.error ?? 'not saved')}`
          : `desktop control OFF here and in every running session (${n} stopped); idle sessions unchanged`,
        r.ok === false ? 'fo-err' : undefined,
      );
    } catch (e) {
      turn('trace', '', `could not stop desktop control: ${String(e)}`, 'fo-err');
    } finally {
      renderDesktop();
    }
  }

  async function setDesktop(want) {
    const id = state.sessionId;
    if (!id) {
      turn('trace', '', 'desktop control applies to a session; send a message first, then turn it on');
      return;
    }
    const { btn } = desktopEls();
    if (btn) btn.disabled = true;
    try {
      const r = await host.api(`/api/session/${id}/desktop`, {
        method: 'POST',
        body: JSON.stringify({ on: want }),
      });
      // What the DAEMON decided, never what was asked for.
      state.desktop = r.on === true;
    } catch (e) {
      turn('trace', '', `could not change desktop control: ${String(e)}`, 'fo-err');
      return;
    } finally {
      if (btn) btn.disabled = false;
      renderDesktop();
    }
    turn(
      'trace',
      '',
      desktopOn()
        ? 'desktop control ON — clicks and typing run without asking; deleting still asks, secrets stay locked'
        : 'desktop control OFF for this session — every desktop action asks again',
    );
  }

  desktopEls().btn.onclick = () => setDesktop(!desktopOn());
  // The bar's button, and the shortcut, stop EVERY switch: the bar may be
  // showing one running in a session that is not on screen.
  root.querySelector('[data-act="desktop-off"]').onclick = () => void stopAllDesktop();
  document.addEventListener('keydown', (ev) => {
    // The emergency brake: from anywhere on the page, no menu to open.
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'X' || ev.key === 'x') && (desktopOn() || (state.desktopElsewhere ?? []).length > 0)) {
      ev.preventDefault();
      void stopAllDesktop();
    }
  });
  renderDesktop();

  /**
   * The repository picker.
   *
   * Two jobs, and they are not the same one: SAY which folder the next session
   * will work in, and let the owner change it. The saying matters more -- a
   * browser tab used to send no folder at all, so every session landed in the
   * daemon's own directory and nothing on screen said so.
   */
  /**
   * Looked up on each use rather than held in a `const` up here.
   *
   * MEASURED, not stylistic: `renderRepoFace` runs from `openSession` and from
   * `newSession`, both of which are defined ABOVE this point. A `const` is in
   * its temporal dead zone until this line executes, so a function declaration
   * -- which IS hoisted -- reaching for one would throw
   * `ReferenceError: Cannot access 'repoMenu' before initialization` the first
   * time a session was opened. Reproduced in node before changing this.
   *
   * The markup exists from `root.innerHTML` far above, so every one of these
   * resolves on the first call.
   */
  function repoMenu() { return $('[data-menu="repo"]'); }
  function repoName() { return $('[data-repo-name]'); }
  function repoList() { return $('[data-repo-list]'); }
  function repoNew() { return $('[data-repo-new]'); }
  function repoPath() { return $('[data-repo-path]'); }
  function repoErr() { return $('[data-repo-err]'); }

  /** The last segment, which is what the owner recognises. `.` says its name. */
  function shortRepo(p) {
    if (typeof p !== 'string' || p.trim() === '') return 'unknown';
    const t = p.trim();
    if (t === '.') return state.repoCwd === '' ? 'here' : shortRepo(state.repoCwd);
    const parts = t.split(/[\\/]/).filter((s) => s !== '');
    return parts.length === 0 ? t : parts[parts.length - 1];
  }

  /** What the NEXT session would use, in the order ensureSession() resolves it. */
  function nextRepo() {
    return state.repo ?? host.workDir ?? state.repos[0] ?? '.';
  }

  function renderRepoFace() {
    // An open session shows ITS folder and cannot be retargeted; a fresh one
    // shows what the next session would use. Saying "senka" on the face while
    // the conversation runs somewhere else is the failure worth avoiding here.
    // The open session's own folder, read from its snapshot when it was opened
    // rather than from the polled rail, which lags a tick behind.
    const open = state.sessionId ? state.openRepo : null;
    const shown = open ?? nextRepo();

    repoName().textContent = shortRepo(shown);
    repoMenu().dataset['locked'] = open === null ? 'no' : 'yes';
    $('[data-repo-face]').title =
      open === null
        ? `The next session will work in:\n${shown === '.' ? state.repoCwd || '.' : shown}\n\nClick to change it.`
        : `This session works in:\n${open === '.' ? state.repoCwd || '.' : open}\n\nA session cannot be moved: its branches and running jobs belong to this folder.\nStart a new session to work somewhere else.`;
    // A Playbook without a folder of its own opens in the folder shown here,
    // so its rows name that folder -- redrawn whenever this face changes.
    renderPlaybooks();
  }

  /**
   * The folder a click on a Playbook with no folder of its own opens in: the
   * one the picker face shows right now, open session or not. What the owner
   * sees on the face is what the Playbook gets.
   */
  function pickedRepo() {
    const open = state.sessionId ? state.openRepo : null;
    return open ?? nextRepo();
  }

  /**
   * True when the browser, not the owner, put the value in this box.
   *
   * Measured 2026-10-05: the playbook list showed "No matches." with the
   * owner's e-mail in the search box. Chromium's password manager took the
   * search field for a login's username, filled it, and fired `input` -- so
   * the e-mail became the filter. `autocomplete="off"` is ignored for saved
   * logins, hence this check as well. Either pseudo-class may be unknown to a
   * given engine; an unknown one throws, which reads as "not autofilled".
   */
  function isBrowserAutofill(el) {
    for (const sel of [':autofill', ':-webkit-autofill']) {
      try { if (el.matches(sel)) return true; } catch {}
    }
    return false;
  }

  // Bound once. These two used to sit INSIDE renderRepoFace (a merge put them
  // there), rebinding on every redraw of the picker.
  const playbookFindInput = $('[data-playbook-find]');
  if (playbookFindInput) {
    playbookFindInput.oninput = () => {
      if (isBrowserAutofill(playbookFindInput)) { playbookFindInput.value = ''; return; }
      state.playbookFilter = playbookFindInput.value;
      renderPlaybooks();
    };
  }
  const newPlaybookBtn = $('[data-act="new-playbook"]');
  if (newPlaybookBtn) {
    newPlaybookBtn.onclick = (ev) => {
      ev.preventDefault();
      void newPlaybook(null);
    };
  }

  function renderRepoList() {
    const list = repoList();
    list.replaceChildren();

    const open = state.sessionId !== null && state.sessionId !== undefined;
    if (open) {
      // Not a disabled button with no explanation: the reason is the whole
      // message, and without it this reads as broken.
      //
      // The folders are still listed underneath. Until 2026-10-01 the list
      // stopped here while "Add new…" stayed live, so a typed folder was
      // quietly stored for some later session and the face kept showing this
      // one's -- measured as "it ignores me". Picking now opens a NEW session
      // in that folder (chooseRepo); the open one is never retargeted.
      const p = document.createElement('p');
      p.className = 'fo-repo-note';
      p.textContent = 'Picking a folder below starts a new session there, unless you tick the box: then THIS session moves there with its commits.';
      list.append(p);
      const lab = document.createElement('label');
      lab.className = 'fo-repo-note';
      const tick = document.createElement('input');
      tick.type = 'checkbox';
      tick.checked = state.transferTick === true;
      tick.onchange = () => { state.transferTick = tick.checked; };
      lab.append(tick, ' Transfer this session (its files move there in one commit; the old worktree is removed after)');
      list.append(lab);
    }

    if (state.repos.length === 0) {
      const p = document.createElement('p');
      p.className = 'fo-repo-note';
      p.textContent = 'No folders yet. Add one below.';
      list.append(p);
      return;
    }

    const current = open ? state.openRepo : nextRepo();
    for (const r of state.repos) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fo-btn fo-repo-item';
      // Compared as folders, not strings: a choice remembered as `c:\x\` is
      // the listed `C:\x` (recent-repos.ts canonicalRepo).
      if (repoKey({ repo: r }) === repoKey({ repo: current })) b.dataset['on'] = 'yes';
      // The name reads, the full path is there for the two folders that share
      // a name -- which is the normal case with worktrees.
      b.textContent = shortRepo(r);
      b.title = r === '.' ? state.repoCwd || '.' : r;
      const full = document.createElement('span');
      full.className = 'fo-repo-full';
      // Wrapped in LEFT-TO-RIGHT MARKs. The span is `direction: rtl` so the
      // ellipsis eats the START of a long path; without the marks a trailing
      // `\` is a neutral character and is drawn at the LEFT -- `\c:\Users…`,
      // which the owner read as a folder that cannot exist (2026-10-01).
      full.textContent = `\u200E${r === '.' ? state.repoCwd || '.' : r}\u200E`;
      b.append(full);
      b.onclick = () => void chooseRepo(r);
      list.append(b);
    }
  }

  /** Ask the daemon which folders it knows. Never guessed from the client. */
  async function refreshRepos() {
    try {
      const r = await host.api('/api/repos');
      state.repos = Array.isArray(r.repos) ? r.repos : [];
      state.repoCwd = typeof r.cwd === 'string' ? r.cwd : '';
    } catch {
      // The picker still works: the owner can type a path. Saying nothing is
      // right here -- a failed convenience fetch is not worth a line in the
      // conversation, and the empty list says it plainly enough.
      state.repos = [];
    }
    renderRepoFace();
    renderRepoList();
  }

  function chooseRepo(p) {
    state.repo = p;
    try {
      // The same key `state.repo` is read from at load. It was 'fo-repo'
      // until 2026-10-01, so every reload forgot the choice and the next
      // session fell back to the daemon's folder (System32).
      localStorage.setItem(key('repo'), p);
    } catch {
      // A private window forgets the choice; this session still honours it.
    }
    repoMenu().open = false;
    repoNew().hidden = true;
    // An open session keeps its folder; the choice is for a new one, so open
    // that new one now -- otherwise the face keeps naming the old folder and
    // the pick looks ignored. newSession() redraws the face and the list.
    if (state.sessionId !== null && state.sessionId !== undefined && state.transferTick === true) {
      state.transferTick = false;
      host.api(`/api/session/${state.sessionId}/transfer`, { method: 'POST', body: JSON.stringify({ repo: p }) })
        .then((r) => {
          if (r.ok) {
            // The face names the new repository at once, not after the next reopen.
            if (typeof r.repo === 'string') state.openRepo = r.repo;
            if (typeof r.branch === 'string') { state.branch = r.branch; renderWhere(); }
            renderRepoFace();
            renderRepoList();
          }
          turn('trace', '', r.ok
            ? `session moved to ${r.dir}: ${r.files} file(s) in one commit${Array.isArray(r.renamed) && r.renamed.length > 0 ? `; kept both for ${r.renamed.map((x) => `${x.from} -> ${x.to}`).join(', ')}` : ''}. ${r.leftover ? `${r.leftover}. ` : r.oldRemoved ? 'Old worktree and branch removed. ' : ''}${r.deps || ''}`
            : `transfer refused, nothing changed: ${r.error}`);
        })
        .catch((e) => turn('trace', '', `transfer failed: ${String(e)}`));
      renderRepoList();
      return;
    }
    if (state.sessionId !== null && state.sessionId !== undefined) {
      newSession();
    } else {
      renderRepoFace();
      renderRepoList();
    }
    turn('trace', '', `next session will work in ${p === '.' ? state.repoCwd || '.' : p}`);
  }

  let repoRegistration = Promise.resolve();

  async function openProjectKnowledge() {
    const trigger = $('[data-act="project-knowledge"]');
    const folder = pickedRepo();
    const url = '/api/project-knowledge?folder=' + encodeURIComponent(folder);
    const title = tr('Project knowledge', 'Fajlovi znanja');
    const dialog = document.createElement('dialog');
    dialog.className = 'fo-folder-dialog fo-knowledge';
    dialog.setAttribute('aria-labelledby', 'fo-knowledge-title');
    dialog.setAttribute('aria-describedby', 'fo-knowledge-description');
    dialog.innerHTML = `
      <header class="fo-knowledge-head">
        <div><h2 id="fo-knowledge-title">${title}</h2><p data-knowledge-project></p></div>
        <button type="button" class="fo-btn" data-knowledge-close autofocus>${tr('Close', 'Zatvori')}</button>
      </header>
      <p id="fo-knowledge-description">${tr('The model receives the base file and relevant excerpts in this project’s conversations. Leave credentials out.', 'Model dobija osnovni fajl i relevantne odlomke u razgovorima ovog projekta. Izostavite tajne i ključeve.')}</p>
      <p data-knowledge-summary role="status">${tr('Opening project…', 'Otvaram projekat…')}</p>
      <ul data-knowledge-list class="fo-knowledge-list" aria-label="${tr('Knowledge files', 'Fajlovi znanja')}"></ul>
      <form data-knowledge-form hidden>
        <label data-knowledge-preview-label hidden>${tr('File preview', 'Pregled fajla')}<textarea class="fo-knowledge-preview" data-knowledge-preview readonly rows="4"></textarea></label>
        <label>${tr('Add or replace a file', 'Dodaj ili zameni fajl')}<input data-knowledge-upload type="file" accept=".md,.txt,text/plain,text/markdown"></label>
        <label class="fo-knowledge-base"><input type="checkbox" data-knowledge-base> ${tr('Use as base file (up to 2 KiB)', 'Koristi kao osnovni fajl (do 2 KiB)')}</label>
        <div class="fo-knowledge-actions">
          <button type="submit" class="fo-btn fo-primary" data-knowledge-save>${tr('Add file', 'Dodaj fajl')}</button>
          <button type="button" class="fo-btn" data-knowledge-new hidden>${tr('New file', 'Novi fajl')}</button>
          <button type="button" class="fo-btn fo-btn-danger" data-knowledge-remove hidden>${tr('Remove', 'Ukloni')}</button>
        </div>
      </form>
      <p data-knowledge-error role="alert"></p>
      <button type="button" class="fo-btn" data-knowledge-reload hidden>${tr('Refresh files', 'Osveži fajlove')}</button>`;
    const get = (name) => dialog.querySelector(`[data-knowledge-${name}]`);
    const form = get('form');
    const list = get('list');
    const summary = get('summary');
    const upload = get('upload');
    const base = get('base');
    const save = get('save');
    const add = get('new');
    const remove = get('remove');
    const error = get('error');
    const reload = get('reload');
    let data;
    let current = null;
    let armed = false;
    let busy = false;
    const size = (n) => {
      if (!Number.isFinite(n) || n < 0) return '—';
      return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`;
    };

    function select(file) {
      current = file;
      armed = false;
      upload.value = '';
      base.checked = file?.base === true;
      get('preview-label').hidden = file === null;
      get('preview').value = file?.text ?? '';
      add.hidden = remove.hidden = file === null;
      remove.textContent = tr('Remove', 'Ukloni');
      save.textContent = file === null ? tr('Add file', 'Dodaj fajl') : tr('Save changes', 'Sačuvaj izmene');
      for (const row of list.querySelectorAll('button')) row.setAttribute('aria-pressed', String(row.dataset.id === file?.id));
    }

    function render(result) {
      data = result;
      get('project').textContent = result.name;
      const count = result.files.length;
      const total = result.files.reduce((n, file) => n + file.bytes, 0);
      summary.textContent = count === 0
        ? tr('No files yet. Add a Markdown or text file.', 'Još nema fajlova. Dodajte Markdown ili tekstualni fajl.')
        : tr(`${count} of 16 files · ${size(total)}`, `${count} od 16 fajlova · ${size(total)}`);
      list.replaceChildren();
      for (const file of result.files) {
        const item = document.createElement('li');
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'fo-btn fo-knowledge-row';
        row.dataset.id = file.id;
        const name = document.createElement('span');
        name.textContent = file.name;
        const details = document.createElement('span');
        details.textContent = file.base ? `${tr('Base file', 'Osnovni fajl')} · ${size(file.bytes)}` : size(file.bytes);
        row.append(name, details);
        row.onclick = () => void act(async () => {
          const response = await host.api(url + '&id=' + encodeURIComponent(file.id));
          render(response);
          select(response.file);
          list.querySelector('button[aria-pressed="true"]')?.focus();
        });
        item.append(row);
        list.append(item);
      }
      select(null);
      form.hidden = false;
    }

    async function act(action) {
      if (busy) return;
      busy = true;
      error.textContent = '';
      reload.hidden = true;
      dialog.setAttribute('aria-busy', 'true');
      for (const control of form.elements) control.disabled = true;
      try {
        await action();
      } catch (e) {
        error.textContent = e.message || String(e);
        if (data === undefined) summary.textContent = '';
        reload.hidden = data !== undefined && e.status !== 409;
      } finally {
        busy = false;
        dialog.removeAttribute('aria-busy');
        for (const control of form.elements) control.disabled = false;
      }
    }

    async function refresh() {
      await repoRegistration;
      render(await host.api(url));
    }

    async function saveChange(change) {
      render(await host.api(url, {
        method: 'POST',
        body: JSON.stringify({ project: data.project, revision: data.revision, ...change }),
      }));
    }

    form.onsubmit = (ev) => {
      ev.preventDefault();
      void act(async () => {
        const chosen = upload.files[0];
        if (!chosen && current === null) throw new Error(tr('Choose a Markdown or text file.', 'Izaberite Markdown ili tekstualni fajl.'));
        if (chosen && chosen.size > (base.checked ? 2048 : 65536)) {
          throw new Error(tr('The file is too large.', 'Fajl je prevelik.'));
        }
        let text = current?.text;
        if (chosen) {
          const input = await chosen.arrayBuffer();
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(input); }
          catch { throw new Error(tr('The file must be valid UTF-8.', 'Fajl mora biti u važećem UTF-8 formatu.')); }
        }
        await saveChange({ id: current?.id, name: chosen?.name ?? current?.name, text, base: base.checked });
        summary.focus();
      });
    };
    add.onclick = () => { select(null); upload.focus(); };
    remove.onclick = () => {
      if (current === null || busy) return;
      if (!armed) {
        armed = true;
        remove.textContent = tr('Confirm removal', 'Potvrdi uklanjanje');
        return;
      }
      const id = current.id;
      void act(async () => { await saveChange({ id, remove: true }); summary.focus(); });
    };
    summary.tabIndex = -1;
    reload.onclick = () => void act(refresh);
    get('close').onclick = () => dialog.close();
    dialog.onclose = () => {
      dialog.remove();
      $('[data-repo-face]').focus();
    };
    trigger.closest('details').open = false;
    $('.fo-shell').append(dialog);
    dialog.showModal();
    await act(refresh);
  }

  $('[data-act="project-knowledge"]').onclick = () => void openProjectKnowledge();

  $('[data-act="repo-add"]').onclick = () => {
    const box = repoNew();
    box.hidden = !box.hidden;
    repoErr().hidden = true;
    if (!box.hidden) repoPath().focus();
  };

  /**
   * Accept a typed folder.
   *
   * There is ONE check on a folder, and it lives where the folder is used:
   * inside `POST /api/session`. This does not ask a second time first.
   *
   * A pre-flight question would have been friendlier by a second or two -- the
   * typo would surface on click rather than on send -- and it was deliberately
   * rejected, for two reasons that outlast the convenience. It would answer
   * about a filesystem that can change before the session is created, so the
   * answer is a promise nothing keeps; and it would put a second route that
   * takes a path from a client into a daemon that runs shell commands, to say
   * something the existing route already says.
   *
   * So the path is accepted here and REFUSED at creation, where the refusal is
   * real: `ensureSession` surfaces the daemon's own sentence, which names the
   * path and what was wrong with it.
   */
  function useTypedRepo() {
    const field = repoPath();
    const err = repoErr();
    const p = field.value.trim();
    if (p === '') return;

    err.hidden = true;
    field.value = '';
    chooseRepo(p);
    // Remember it for next time. Fire-and-forget: the picker already shows it,
    // and a failed save is a convenience lost, not a session refused.
    repoRegistration = host.api('/api/repos', { method: 'POST', body: JSON.stringify({ repo: p }) }).catch(() => {});
  }

  $('[data-act="repo-use"]').onclick = () => void useTypedRepo();
  repoPath().onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void useTypedRepo();
    }
  };

  renderRepoFace();
  void refreshRepos();
  // Your tags and bookmarks; read again when the window comes back, since another device may have changed them.
  void loadPersonal();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void loadPersonal(); });

  /**
   * The two filters over the rail.
   *
   * Neither touches the conversation or the picker: narrowing a list is a way
   * of LOOKING, and a filter that changed where the next session would run
   * would be the kind of surprise nobody could predict from the control.
   *
   * Not persisted, on purpose. A filter left on from yesterday would hide most
   * of the rail on open, and the reason would be a word in a box nobody is
   * looking at any more -- the failure mode of every sticky filter.
   */
  $('[data-session-find]').oninput = (e) => {
    if (isBrowserAutofill(e.target)) { e.target.value = ''; return; }
    state.filterWord = e.target.value;
    state.githubSearch = null;
    try { localStorage.setItem(key('session-filter-word'), state.filterWord); } catch {}
    saveRail({ word: state.filterWord });
    // Before the draw: a word being searched must not be cleared as stale by renderSessions.
    scheduleTextSearch(false);
    renderSessions();
    if (e.inputType === 'insertFromPaste') void openGithubSearch();
  };
  $('[data-session-find]').onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (githubRefOf(state.filterWord) !== null) void openGithubSearch();
    else scheduleTextSearch(true);
  };

  function messageCount(result) {
    const n = result.hits;
    return result.capped
      ? tr(`Matching messages: at least ${n} · `, `Pronađene poruke: najmanje ${n} · `)
      : tr(`Matching messages: ${n} · `, `Pronađene poruke: ${n} · `);
  }

  /**
   * The conversation search behind the find box (session-search.ts): asked
   * 350 ms after the last key, or at once on Enter. A redraw starts a
   * new search only when the word or effective repository scope changes.
   */
  function scheduleTextSearch(now) {
    const word = state.filterWord.trim().toLowerCase();
    const repo = repoKey({ repo: state.filterRepo });
    const exclude = repo !== '' && state.filterExclude && state.selectedFolder == null;
    const previous = state.textSearch;
    const same = previous?.word === word && previous.repo === repo && previous.exclude === exclude;
    if (same && !now) return;
    if (previous?.timer != null) clearTimeout(previous.timer);
    if (word.length < 2 || word.length > 200 || word.includes('#') || githubRefOf(word) !== null) {
      state.textSearch = null;
      return;
    }
    const request = { word, repo, exclude, hits: same ? previous.hits : new Map(), pending: true, timer: null };
    state.textSearch = request;
    request.timer = setTimeout(() => void openTextSearch(request), now ? 0 : 350);
  }

  async function openTextSearch(request) {
    request.timer = null;
    if (state.textSearch !== request) return;
    const query = new URLSearchParams({ q: request.word });
    if (request.repo !== '') {
      query.set('repo', request.repo);
      if (request.exclude) query.set('exclude', '1');
    }
    try {
      const result = await host.api(`/api/sessions/search?${query}`);
      if (state.textSearch !== request) return;
      request.hits = new Map(result.sessions.map((x) => [x.id, x]));
      request.truncated = result.truncated;
    } catch (err) {
      if (state.textSearch !== request) return;
      request.failed = true;
      turn('trace', '', `${tr('Conversation search failed', 'Pretraga razgovora nije uspela')}: ${String(err?.message ?? err)}`, 'fo-err');
    }
    request.pending = false;
    renderSessions();
  }

  async function openGithubSearch() {
    const word = state.filterWord;
    const repo = state.filterRepo;
    const exclude = state.filterExclude && state.selectedFolder == null;
    const ref = githubRefOf(word);
    if (ref === null) return;
    try {
      const result = await host.api(`/api/sessions/github?ref=${encodeURIComponent(word.trim())}`);
      if (state.filterWord !== word || state.filterRepo !== repo || (state.filterExclude && state.selectedFolder == null) !== exclude) return;
      const ids = new Set(result.sessions.map((session) => session.id));
      if (ref.kind === 'pr') {
        state.githubSearch = { word: word.trim().toLowerCase(), ids };
        renderSessions();
      }
      if (result.branchError) turn('trace', '', tr('GitHub branch search', 'GitHub pretraga po grani') + ': ' + result.branchError, 'fo-err');
      const linked = state.sessions.filter((session) => ids.has(session.id) && (repo === '' || (repoKey(session) === repoKey({ repo })) !== exclude));
      if (linked.length === 1 && linked[0].id !== state.sessionId) void openSession(linked[0].id);
      else if (ids.size === 0 && !result.branchError) {
        const label = ref.repo === null ? `#${ref.number}` : `${ref.repo}#${ref.number}`;
        turn('trace', '', tr(`No session is linked to ${label}`, `Nijedna sesija nije vezana za ${label}`));
      }
    } catch (err) {
      if (state.filterWord === word) turn('trace', '', `${tr('GitHub search failed', 'GitHub pretraga nije uspela')}: ${String(err?.message ?? err)}`, 'fo-err');
    }
  }
  $('[data-session-repo]').onchange = (e) => {
    state.filterRepo = e.target.value;
    try { localStorage.setItem(key('session-filter-repo'), state.filterRepo); } catch {}
    saveRail({ repo: state.filterRepo });
    renderSessions();
  };

  /**
   * Settings.
   *
   * Appearance is applied on mount as well as on change: a preference that only
   * takes effect after you open the panel is a preference that appears not to
   * have been saved.
   *
   * The two composer toggles are re-read from the panel's values rather than
   * kept separately, so there is one source of truth for each -- two would
   * disagree the first time someone used the other control.
   */
  const settingsBtn = $('[data-act="settings"]');
  if (settings === null) {
    settingsBtn.hidden = true;
  } else {
    settings.applyAppearance(shell, prefs);

    settingsBtn.onclick = () => state.settingsOpen ? state.settingsOpen.close() : openSettingsPanel();
  }

  // `focus: 'app-key'`: straight to the bridged app's MCP key (the rail's MCP card and Copilot section).
  function openSettingsPanel(recovery, focus) {
    if (!settings) throw new Error('Open Settings in the Senka app to access this account.');
    state.settingsOpen?.close();
    state.settingsOpen = settings.open(root, {
      recovery,
      ...(focus ? { focus } : {}),
      // The panel's daemon-backed sections call through this, never a bare
      // fetch: only `host.api` carries the token, and in the editor webview
      // only it knows the daemon's origin.
      host,
      status: state.status,
      onApply: (values) => {
        settings.applyAppearance(shell, values);
        // Session-scoped values are mirrored into the composer toggles, so
        // the two controls never show different things.
        state.autoApprove = values.autoApprove;
        state.proveBeforeDone = values.proveBeforeDone;
        renderAuto();
        renderProof();
      },
      onClose: () => {
        state.settingsOpen = null;
      },
      // "Continue" on a session a teammate shared: the panel closes and the
      // imported session opens, the same way a rail click would.
      openSession: (id) => {
        state.settingsOpen?.close();
        void openSession(id);
      },
    });
  }

  const placeSel = $('[data-session-place]');
  const viewBtn = $('[data-act="view"]');
  const viewPop = $('[data-view-pop]');
  const paintView = () => {
    if (viewBtn) viewBtn.setAttribute('aria-pressed', (state.sortBy !== 'newest' || state.place !== '') ? 'true' : 'false');
  };
  if (placeSel) {
    placeSel.value = state.place;
    placeSel.onchange = () => {
      state.place = placeSel.value;
      try { localStorage.setItem(key('session-place'), state.place); } catch {}
      paintView();
      renderSessions();
    };
  }
  if (viewBtn && viewPop) {
    const setOpen = (v) => { viewPop.hidden = !v; viewBtn.setAttribute('aria-expanded', v ? 'true' : 'false'); };
    viewBtn.onclick = (ev) => { ev.stopPropagation(); setOpen(viewPop.hidden); };
    document.addEventListener('click', (ev) => { if (!viewPop.hidden && !viewPop.contains(ev.target)) setOpen(false); });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !viewPop.hidden) setOpen(false); });
  }
  paintView();
  const sortSel = $('[data-session-sort]');
  if (sortSel) {
    sortSel.value = state.sortBy;
    sortSel.onchange = () => {
      state.sortBy = sortSel.value;
      try { localStorage.setItem(key('session-sort'), state.sortBy); } catch {}
      paintView();
      renderSessions();
    };
  }

  /** Drag the rail's right edge to widen or narrow it; remembered per browser. */
  (() => {
    const grip = $('[data-rail-grip]');
    const rail = $('[data-rail-panel]');
    if (!grip || !rail) return;
    const KEY = 'senka.railWidth';
    const MIN = 220;
    const maxW = () => Math.max(MIN, Math.min(640, window.innerWidth - 360));
    // A dragged width is for the docked column only. On a phone the inline
    // width beat the full-width sheet rule and left the rail at 220 of 390 px.
    const docked = window.matchMedia(RAIL_DOCK_QUERY);
    const apply = (w) => {
      if (w === null || !docked.matches) { rail.style.removeProperty('width'); rail.style.removeProperty('max-width'); return; }
      const v = Math.round(Math.min(maxW(), Math.max(MIN, w)));
      rail.style.width = `${v}px`;
      rail.style.maxWidth = 'none';
    };
    const save = () => {
      try {
        if (rail.style.width) localStorage.setItem(KEY, rail.style.width.replace('px', ''));
        else localStorage.removeItem(KEY);
      } catch {}
    };
    const restore = () => {
      let saved = 0;
      try { saved = Number(localStorage.getItem(KEY)); } catch {}
      apply(saved > 0 ? saved : null);
    };
    restore();
    docked.addEventListener('change', restore);
    let startX = 0;
    let startW = 0;
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !docked.matches) return;
      e.preventDefault();
      startX = e.clientX;
      startW = rail.getBoundingClientRect().width;
      grip.setPointerCapture(e.pointerId);
      grip.classList.add('fo-rail-grip-drag');
    });
    grip.addEventListener('pointermove', (e) => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      apply(startW + (e.clientX - startX));
    });
    const end = (e) => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      grip.releasePointerCapture(e.pointerId);
      grip.classList.remove('fo-rail-grip-drag');
      save();
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('dblclick', () => { if (docked.matches) { apply(null); save(); } });
    grip.addEventListener('keydown', (e) => {
      if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || !docked.matches) return;
      e.preventDefault();
      apply(rail.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 24 : -24));
      save();
    });
  })();

  $('[data-act="rail"]').onclick = () => setRail(shell.dataset['rail'] !== 'open');
  // Tab and Q live in SHORTCUTS (keyboard shortcuts, above): one handler, so
  // a key press folds a panel once, not twice.
  $('[data-scrim]').onclick = () => setRail(false);

  // Phone swipes: from the left edge opens the sessions rail, from the right
  // edge opens the plan sheet; a swipe the other way closes whichever is open.
  // shortcut: closing swipes also fire over horizontally scrolling content.
  {
    let t0 = null;
    const EDGE = 28, MIN = 60;
    shell.addEventListener('touchstart', (e) => {
      const p = e.touches[0];
      t0 = e.touches.length === 1 && isPhone() ? { x: p.clientX, y: p.clientY } : null;
    }, { passive: true });
    shell.addEventListener('touchend', (e) => {
      if (t0 === null) return;
      const p = e.changedTouches[0];
      const dx = p.clientX - t0.x, dy = p.clientY - t0.y;
      const fromX = t0.x;
      t0 = null;
      if (Math.abs(dx) < MIN || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      const railOpen = shell.dataset['rail'] === 'open';
      const sheetOpen = shell.dataset['sheet'] === 'open';
      if (dx > 0) {
        if (sheetOpen) setSheet(false);
        else if (!railOpen && fromX <= EDGE) setRail(true);
      } else if (railOpen) setRail(false);
      else if (!sheetOpen && fromX >= window.innerWidth - EDGE) setSheet(true);
    }, { passive: true });
  }
  // Creative's list is the app's Copilot sessions, so its + opens a new one of those (the same form as before).
  try { if (localStorage.getItem(key('category')) === 'chat' && state.workspaceMode !== 'creative') chooseCategory(true); } catch {}
  $('[data-act="new"]').onclick = () => {
    if (state.workspaceMode !== 'creative') return newSession();
    state.copilotNew = !state.copilotNew;
    state.copilotForm = null;
    renderSessions();
  };

  // Show/hide completed sessions (the eye). Stored per daemon (key('show-done')).
  const showDoneBtn = $('[data-act="show-done"]');
  if (showDoneBtn) {
    const read = () => {
      try { return localStorage.getItem(key('show-done')) === '1'; } catch { return false; }
    };
    const write = (v) => {
      try { localStorage.setItem(key('show-done'), v ? '1' : '0'); } catch {}
      paintShowDone(v);
    };
    write(read());
    showDoneBtn.onclick = (ev) => {
      ev.preventDefault();
      const next = !read();
      write(next);
      saveRail({ showDone: next });
      renderSessions();
    };
  }

  const selectBtn = $('[data-act="select"]');
  if (selectBtn) {
    selectBtn.setAttribute('aria-pressed', state.selectMode ? 'true' : 'false');
    selectBtn.onclick = (ev) => {
      ev.preventDefault();
      state.selectMode = !state.selectMode;
      selectBtn.setAttribute('aria-pressed', state.selectMode ? 'true' : 'false');
      if (!state.selectMode) {
        state.selected.clear();
        state.lastPickIndex = null;
      }
      renderSessions();
    };
  }

  // Arm, then commit -- the same two clicks the per-row ✕ takes, for the same
  // reason, and more so: this one takes several transcripts at once and none
  // of them comes back. Disarms on a redraw and when the rail is left.
  $('[data-act="batch-del"]').onclick = (ev) => {
    const go = ev.currentTarget;
    const { ids } = selectionState();
    if (ids.length === 0) return;

    if (go.dataset['armed'] !== '1') {
      go.dataset['armed'] = '1';
      go.textContent = `delete ${ids.length}?`;
      setTimeout(() => {
        if (!go.isConnected || go.dataset['armed'] !== '1') return;
        renderBatch();
      }, 3000);
      return;
    }
    void deleteSelected();
  };

  $('[data-act="batch-clear"]').onclick = () => {
    state.selected.clear();
    renderBatch();
  };

  /**
   * Folding, as one attribute on the shell.
   *
   * Everything about which turns collapse lives in the stylesheet, so folding
   * costs a single attribute write no matter how long the conversation is, and
   * a turn rendered after the fold is folded too -- without any code running
   * for it. Doing this per element would mean walking the log on every toggle
   * and remembering to fold each new arrival, which is the version that
   * quietly stops working halfway down a long run.
   */
  /**
   * Who the daemon says you are.
   *
   * Asked once, and only shown when this daemon actually knows people. A
   * single-operator daemon has nothing to display and the chip stays hidden,
   * rather than showing a made-up "owner" badge that means nothing.
   *
   * Never read from local storage: a name the page chose for itself would make
   * every attribution in the transcript worthless.
   */
  async function showIdentity() {
    const meRow = $('[data-me]');
    try {
      const me = await host.api('/api/whoami');
      state.me = me?.name ?? null;

      /**
       * Shown when anyone is enrolled OR when this person filled anything in.
       *
       * It used to return unless `named`, which left the owner -- who has no
       * people.json record and never will -- looking at nothing. A profile they
       * just typed must appear whether or not anyone has been invited; that is
       * the whole reason the row exists for them.
       */
      const filledIn = Boolean(me?.displayName || me?.role || me?.avatar);
      if (!me?.named && !filledIn) return;

      // The chosen name if there is one, the authentication name otherwise.
      // textContent throughout -- a person's own words never build markup.
      const shown = me.displayName || me.name;
      $('[data-me-name]').textContent = shown;

      const roleEl = $('[data-me-role]');
      if (roleEl) {
        roleEl.textContent = me.role || '';
        roleEl.hidden = !me.role;
      }

      // The picture if there is one, the drawing otherwise. `replaceChildren`
      // rather than appending, so a second call cannot stack two of them.
      $('[data-me-mark]').replaceChildren(markFor(me.avatar, shown));

      meRow.title = me.role ? `${shown} -- ${me.role}` : `Signed in as ${shown}`;
      meRow.hidden = false;
    } catch {
      // An older daemon has no such route. The chip stays hidden and every
      // other part of the page works exactly as before.
    }
  }
  void showIdentity();

  /**
   * Plan limits at the foot of the plan panel: for each subscription, how full its
   * 5-hour and weekly window is (/api/plan-usage). Numbers come from the last
   * run of each tool, so a bar says how old it is on hover; an expired window
   * (its reset time passed) shows a dash, never the old percentage.
   * textContent only -- nothing from the reply builds markup.
   */
  // The last reply, so folding redraws at once instead of waiting on a fetch.
  let planUsageRows = [];
  // Held here, saved when the browser lets it: a refused write must not make
  // the button do nothing.
  let usageFold = (() => {
    try { return localStorage.getItem('senka.usageFold') !== '0'; } catch { return true; }
  })();
  const usageFolded = () => usageFold;

  async function showPlanUsage() {
    const box = $('[data-usage]');
    if (!box) return;
    try {
      const snap = await host.api('/api/plan-usage');
      planUsageRows = Array.isArray(snap?.rows) ? snap.rows : [];
    } catch {
      // An older daemon has no such route: the block stays hidden.
      return;
    }
    drawPlanUsage();
  }

  const usageProvider = (row) => state.status?.all?.find((p) => p.id === (row.provider === 'codex' ? 'gpt' : row.provider));

  function drawPlanUsage() {
    const box = $('[data-usage]');
    if (!box) return;
    const rows = planUsageRows;
    box.replaceChildren();
    box.hidden = rows.length === 0;
    if (!rows.length) return;
    const folded = usageFolded();
    if (folded) box.dataset['fold'] = 'on'; else delete box.dataset['fold'];
    // The head: the section's name, like "Sessions" over the rail, and the
    // fold button beside it -- the button, not the name, says which way it goes.
    const head = document.createElement('div');
    head.className = 'fo-usage-head';
    const title = document.createElement('span');
    title.className = 'fo-usage-title';
    title.textContent = 'Subscription';
    const fold = document.createElement('button');
    fold.type = 'button';
    fold.className = 'fo-usage-fold';
    fold.setAttribute('aria-expanded', folded ? 'false' : 'true');
    fold.setAttribute('aria-label', folded ? 'Show subscription details' : 'One line per subscription');
    fold.title = folded ? 'Show the 5 hour and weekly details' : 'One line per subscription';
    fold.textContent = folded ? '▸' : '▾';
    fold.onclick = () => {
      usageFold = !folded;
      try { localStorage.setItem('senka.usageFold', usageFold ? '1' : '0'); } catch { /* storage refused: folds for this page only */ }
      drawPlanUsage();
      box.querySelector('.fo-usage-fold')?.focus();
    };
    head.append(title, fold);
    box.append(head);
    if (folded) {
      for (const r of rows) {
        const s = usageSummary(r);
        const line = document.createElement('div');
        line.className = 'fo-usage-line';
        const name = document.createElement('span');
        name.className = 'fo-usage-line-name';
        name.textContent = s.name;
        const when = document.createElement('span');
        when.className = 'fo-usage-when';
        if (s.resetsAt !== null) {
          when.dataset['resetsAt'] = String(s.resetsAt);
          when.textContent = usageLeftText(s.resetsAt * 1000 - Date.now());
          when.title = 'Resets in ' + when.textContent;
        } else {
          when.textContent = '—';
          when.classList.add('fo-usage-when-none');
          when.title = 'No reset time reported';
        }
        line.append(when, name);
        const sum = document.createElement('span');
        sum.className = 'fo-usage-line-sum';
        if (s.none) {
          sum.textContent = 'no reading';
          sum.classList.add('fo-usage-none');
        }
        const lock = usageLock(r);
        if (lock) line.classList.add('fo-usage-locked');
        for (const p of s.parts) {
          const part = document.createElement('span');
          part.className = 'fo-usage-part';
          const tag = document.createElement('span');
          tag.className = 'fo-usage-tag';
          tag.textContent = p.tag;
          const pct = document.createElement('span');
          pct.className = 'fo-usage-pct';
          pct.textContent = p.text;
          if (p.used !== null) pct.style.color = usageColor(p.used);
          part.append(tag, pct);
          sum.append(part);
        }
        line.append(sum);
        line.title = r.label + (s.none ? ': no reading -- ' + (r.note || 'none yet') : ': ' + (r.windows || []).map((w) => w.label + ' ' + (w.expired ? 'reset' : Math.round(w.usedPercent) + '%')).join(', '));
        if (lock) line.append(usageLockOverlay(lock));
        const pr = usageProvider(r);
        // The one code field stays in the System row: appended here too, it would be moved out of it (one node, TODO -736).
        if (pr) line.append(...recoveryControls(pr).filter((c) => c.className !== 'fo-sys-code'));
        box.append(line);
      }
      return;
    }
    {
      for (const r of rows) {
        const row = document.createElement('div');
        row.className = 'fo-usage-row';
        const lock = usageLock(r);
        if (lock) row.classList.add('fo-usage-locked');
        const name = document.createElement('span');
        name.className = 'fo-usage-name';
        name.textContent = r.label;
        row.append(name);
        const age = Math.max(0, Math.round((Date.now() - r.seenAt) / 60000));
        if (r.stale) {
          // plan-usage.ts HUB_STALE_MS: the team's server missed its reads; the figure is kept, said as old.
          const old = document.createElement('span');
          old.className = 'fo-usage-none';
          old.textContent = 'old reading: the team server read it ' + age + ' min ago';
          row.append(old);
        }
        for (const w of r.windows || []) {
          const cell = document.createElement('span');
          cell.className = 'fo-usage-win';
          const bar = document.createElement('span');
          bar.className = 'fo-usage-bar';
          const fill = document.createElement('span');
          const used = w.expired ? 0 : Math.max(0, Math.min(100, w.usedPercent));
          fill.style.width = used + '%';
          fill.style.background = usageColor(used);
          bar.append(fill);
          // The label above the bar's left edge, the percentage above its
          // right edge: one row as wide as the bar, so both line up with it.
          const txt = document.createElement('span');
          txt.className = 'fo-usage-txt';
          const lab = document.createElement('span');
          lab.className = 'fo-usage-label';
          lab.textContent = w.label;
          const val = document.createElement('span');
          val.className = 'fo-usage-pct';
          val.textContent = w.expired ? '-' : Math.round(w.usedPercent) + '%';
          txt.append(lab, val);
          cell.append(txt, bar);
          if (!w.expired && Number.isFinite(w.resetsAt)) {
            const rs = document.createElement('span');
            rs.className = 'fo-usage-reset';
            rs.textContent = 'resets in ' + usageLeftText(w.resetsAt * 1000 - Date.now());
            cell.append(rs);
          }
          const resets = new Date(w.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
          cell.title = r.label + ' ' + w.label + (w.expired ? ': window reset, reading is old' : ': ' + w.usedPercent + '% used, resets ' + resets) + ' (read ' + age + ' min ago)';
          row.append(cell);
        }
        const usage = r.usage;
        if (usage && Number.isFinite(usage.input) && Number.isFinite(usage.output)) {
          const tokens = Math.max(0, usage.input) + Math.max(0, usage.output);
          const spent = document.createElement('span');
          spent.className = 'fo-usage-none';
          const dollars = Number.isFinite(usage.usd) ? ' · $' + usage.usd.toFixed(4) : usage.unpriced > 0 ? ' · price unavailable' : '';
          spent.textContent = tokens === 0
            ? 'No DeepSeek usage since the daemon started'
            : tokens.toLocaleString() + ' tokens since the daemon started (' + Math.max(0, usage.input).toLocaleString() + ' input · ' + Math.max(0, usage.output).toLocaleString() + ' output)' + dollars;
          // The account's balance (plan-usage.ts refreshDeepSeek): DeepSeek's own word on whether a call can be paid.
          const bal = r.balance;
          if (bal && Number.isFinite(bal.total)) {
            const amount = bal.total.toFixed(2) + ' ' + bal.currency;
            const balance = bal.stale === true
              ? tr('Last known balance ', 'Poslednje poznato stanje ') + amount + ' (' + new Date(bal.seenAt).toLocaleString() + ')'
              : (bal.available ? tr('Balance ', 'Stanje ') : tr('Balance unavailable for new requests: ', 'Stanje ne pokriva nove zahteve: ')) + amount;
            spent.textContent = balance + ' · ' + spent.textContent;
          }
          row.append(spent);
        } else if (!(r.windows || []).length) {
          // Kept on the list with no bars (plan-usage.ts): said, not left blank.
          const none = document.createElement('span');
          none.className = 'fo-usage-none';
          none.textContent = 'No reading: ' + (r.note || 'none yet');
          row.append(none);
        }
        if (lock) row.append(usageLockOverlay(lock));
        const pr = usageProvider(r);
        if (pr) row.append(...recoveryControls(pr).filter((c) => c.className !== 'fo-sys-code'));
        box.append(row);
      }
    }
  }
  void showPlanUsage();
  setInterval(() => { if (!document.hidden) void showPlanUsage(); }, 60000);

  /**
   * The rail's Shared section: sessions teammates sent to this person, with a
   * coloured count of the ones not opened yet (unseen, from the daemon; null
   * when the cloud cannot tell, and then no count is drawn). Hidden when the
   * person is on no team or nothing was ever shared with them.
   */
  let sharedOpen = false;
  async function loadShared() {
    const seg = $('[data-shared-segment]');
    const list = $('[data-shared-list]');
    const badge = $('[data-shared-new]');
    const head = $('[data-act="shared-toggle"]');
    if (!seg || !list || !badge || !head) return;
    let data;
    let names = new Map();
    try {
      data = await host.api('/api/cloud/shares');
      if (data?.available !== false && (data?.inbox ?? []).length > 0) {
        const roster = (await host.api('/api/cloud/members').catch(() => null))?.members ?? [];
        names = new Map(roster.map((m) => [m.user_id, m.display_name || m.email || m.user_id]));
      }
    } catch (err) {
      // Said once in the section, never as a stream of errors from a 60 s poll.
      seg.hidden = false;
      list.replaceChildren(Object.assign(document.createElement('p'), { className: 'fo-hint fo-err', textContent: `Shared sessions could not be loaded: ${String(err?.message ?? err)}` }));
      return;
    }
    const inbox = data?.available === false ? [] : (data?.inbox ?? []);
    seg.hidden = inbox.length === 0;
    const unseen = typeof data?.unseen === 'number' ? data.unseen : 0;
    badge.hidden = unseen === 0;
    badge.textContent = `${unseen} new`;
    head.setAttribute('aria-expanded', sharedOpen ? 'true' : 'false');
    head.onclick = () => {
      sharedOpen = !sharedOpen;
      seg.classList.toggle('fo-rail-copilot-open', sharedOpen);
      list.hidden = !sharedOpen;
      head.setAttribute('aria-expanded', sharedOpen ? 'true' : 'false');
    };
    seg.classList.toggle('fo-rail-copilot-open', sharedOpen);
    list.hidden = !sharedOpen;
    list.replaceChildren();
    for (const s of inbox) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'fo-rewind-row';
      const fresh = s.opened_at === null ? '● ' : '';
      row.textContent = `${fresh}${names.get(s.from_user) ?? 'a teammate'}${s.note ? ` — ${s.note}` : ''} · ${new Date(s.created_at).toLocaleDateString()}`;
      row.title = 'Continue this session here (it is copied into a new session of yours)';
      row.onclick = async () => {
        row.disabled = true;
        try {
          const imp = await host.api(`/api/cloud/shares/${encodeURIComponent(s.id)}/import`, { method: 'POST', body: '{}' });
          if (typeof imp?.sessionId !== 'string' || imp.sessionId === '') throw new Error('the daemon did not create a session');
          await refreshStatus();
          await openSession(imp.sessionId);
          void loadShared();
        } catch (err) {
          row.disabled = false;
          turn('trace', '', `cannot open the shared session: ${String(err?.message ?? err)}`, 'fo-err');
        }
      };
      list.append(row);
    }
  }
  void loadShared();
  setInterval(() => { if (!document.hidden) void loadShared(); }, 60000);
  // The "Active again in …" countdown ticks off the live clock between reads,
  // so it never sits on a stale minute; the next read lifts the lock itself.
  setInterval(() => {
    if (document.hidden) return;
    for (const ov of document.querySelectorAll('[data-usage] .fo-usage-lock[data-resets-at]')) {
      ov.textContent = usageLockText({ resetsAt: Number(ov.dataset['resetsAt']) });
    }
    for (const p of document.querySelectorAll('[data-usage] .fo-usage-when[data-resets-at]')) {
      p.textContent = usageLeftText(Number(p.dataset['resetsAt']) * 1000 - Date.now());
    }
  }, 5000);

  /**
   * Collapse / expand the whole conversation.
   *
   * The fold itself is one attribute on the shell (app.css, data-fold): every
   * answer, step and report folds by CSS, including turns that arrive later.
   * Pressing it ON also closes, once, what the reader had opened by hand -- a
   * work card left open, an answer unfolded in an earlier fold, a long message
   * of yours shown whole -- so "collapse" means everything, not everything
   * except what was open. Owner, 2026-10-18: the button "ne radi" -- measured,
   * the report (an OUTCOME turn, 500px) was exempt from the fold and the work
   * cards were already folded, so a press moved nothing on screen.
   * Each piece still opens on its own click afterwards.
   */
  const foldBtn = $('[data-act="fold"]');
  foldBtn.onclick = () => {
    const folded = shell.dataset['fold'] === 'on';
    if (folded) {
      delete shell.dataset['fold'];
      // Back to the default view: the latest message of yours whole again.
      for (const u of log.querySelectorAll('.fo-user[data-open]')) delete u.dataset['open'];
    } else {
      shell.dataset['fold'] = 'on';
      for (const t of log.querySelectorAll('.fo-unfold')) t.classList.remove('fo-unfold');
      for (const card of log.querySelectorAll('.fo-work-card.fo-open')) {
        card.classList.remove('fo-open');
        card.querySelector(':scope > .fo-work-header')?.setAttribute('aria-expanded', 'false');
      }
      for (const u of log.querySelectorAll('.fo-user[data-long]')) u.dataset['open'] = 'no';
    }
    foldBtn.setAttribute('aria-pressed', folded ? 'false' : 'true');
    foldBtn.title = folded ? 'Collapse the answers' : 'Expand the answers';
    foldBtn.setAttribute('aria-label', foldBtn.title);
  };

  /**
   * The browser sheet: what the session's built-in browser is looking at.
   *
   * Open it and it asks the daemon for the page's URL and a viewport
   * screenshot (GET .../browser, owner-only), then keeps asking every few
   * seconds so a page the worker is driving moves on screen. The daemon
   * queues the look behind the worker's own calls, so watching can never
   * catch the page mid-click -- and looking never STARTS a browser, so a
   * session that has none answers "nothing open" instead of spawning one.
   *
   * The button shows only when a session is open AND the daemon reported a
   * browser on this machine at all; without both it can only ever say
   * "nothing open", and a control that says nothing is worse than none.
   */
  // The header button was removed (owner, 2026-11-17); a detached stand-in keeps the sheet code below inert.
  const browserBtn = document.createElement('button');
  const browsheet = $('[data-browsheet]');
  const browsheetUrl = $('[data-browsheet-url]');
  const browsheetBody = $('[data-browsheet-body]');
  // Small enough to build here rather than import a helper: one <p> with a
  // class, the sheet's way of saying "nothing to show" or "could not ask".
  function browsheetNote(text) {
    const p = document.createElement('p');
    p.className = 'fo-browsheet-note';
    p.textContent = text;
    return p;
  }
  let browsheetTimer = null;
  function browsheetStop() {
    if (browsheetTimer !== null) clearInterval(browsheetTimer);
    browsheetTimer = null;
  }
  function browsheetClose() {
    browsheetStop();
    browsheet.hidden = true;
  }
  async function browsheetLook() {
    const asked = state.sessionId;
    if (asked === null) return;
    let r;
    try {
      r = await host.api(`/api/session/${asked}/browser`);
    } catch (e) {
      if (state.sessionId !== asked) return;
      browsheetUrl.textContent = '';
      browsheetBody.replaceChildren(browsheetNote(`Could not ask: ${e.message}`));
      return;
    }
    if (browsheet.hidden) return; // closed while the ask was out
    // Another session opened while the ask was out: its sheet must not show
    // this one's page, not even for one poll.
    if (state.sessionId !== asked) return;
    if (r.open !== true) {
      browsheetUrl.textContent = '';
      browsheetBody.replaceChildren(
        browsheetNote('Nothing is open. The browser starts on the first browser step of a turn, and closes itself when idle.'),
      );
      return;
    }
    browsheetUrl.textContent = r.title !== '' ? `${r.title} -- ${r.url}` : r.url;
    browsheetUrl.title = r.url;
    if (r.shot) {
      const img = document.createElement('img');
      img.src = `data:${r.shot.mime};base64,${r.shot.base64}`;
      img.alt = `What the browser shows at ${r.url}`;
      browsheetBody.replaceChildren(img);
    } else {
      browsheetBody.replaceChildren(browsheetNote('The page could not be painted; its address is above.'));
    }
  }
  function renderBrowserBtn() {
    browserBtn.hidden = !(state.sessionId !== null && state.status?.browser?.available === true);
    if (browserBtn.hidden) browsheetClose();
  }
  browserBtn.onclick = () => {
    if (browsheet.hidden) {
      browsheet.hidden = false;
      void browsheetLook();
      browsheetStop();
      browsheetTimer = setInterval(() => void browsheetLook(), 4000);
    } else {
      browsheetClose();
    }
  };
  $('[data-act="browsheet-close"]').onclick = browsheetClose;
  $('[data-act="browsheet-refresh"]').onclick = () => void browsheetLook();

  /**
   * Restart the daemon, and wait for it to answer again.
   *
   * Two clicks, the same shape as deleting a session: the first arms and
   * says so, the second acts, and moving away disarms. Every turn in flight
   * dies with the process, so a stray click is expensive.
   *
   * Afterwards the page RELOADS rather than reconnecting. A restart is
   * usually asked for because the code changed, and reloading is the only
   * thing that picks up new markup and styles as well as re-establishing the
   * event stream. Waiting for a failure FIRST and a success after is what
   * distinguishes "it went down and came back" from "it never went down".
   */
  // Moving away disarms, as it does on a session row: an armed control left
  // behind is one a later, unrelated click sets off.
  restartBtn.onmouseleave = () => {
    restartBtn.dataset['armed'] = '0';
    restartBtn.title = restartIdleTitle();
  };

  restartBtn.onclick = async () => {
    // Decided on the ARMING click and kept on the button: a status arriving
    // between the two clicks must not turn a polite restart into a forced one
    // the person never saw offered.
    if (restartBtn.dataset['armed'] !== '1') {
      const forcing = restartWaitingFor !== null && restartWaitingFor.length > 0;
      restartBtn.dataset['force'] = forcing ? '1' : '0';
      restartBtn.dataset['armed'] = '1';
      restartBtn.title = forcing
        ? `Click again to restart NOW and cut off: ${restartWaitingFor.join(', ')}`
        : 'Click again to restart the daemon';
      setTimeout(() => {
        if (!restartBtn.isConnected) return;
        restartBtn.dataset['armed'] = '0';
        restartBtn.title = restartIdleTitle();
      }, 3000);
      return;
    }

    const forcing = restartBtn.dataset['force'] === '1';
    restartBtn.dataset['armed'] = '0';
    restartBtn.disabled = true;
    /** Extra patience when the daemon first finishes a Copilot answer (its `waitingForMs`). */
    let extraMs = 0;
    try {
      const r = await host.api(`/api/restart${forcing ? '?now=1' : ''}`, { method: 'POST' });
      // Work is running: the daemon restarts on its own once it ends, and
      // nothing here goes down now. Waiting for a gap would only time out.
      if (r?.deferred === true) {
        restartWaitingFor = r.waitingFor ?? [];
        turn('trace', '', `restart after: ${restartWaitingFor.join(', ')} -- click restart twice to restart now`);
        restartBtn.title = restartIdleTitle();
        restartBtn.disabled = false;
        return;
      }
      if (typeof r?.waitingForMs === 'number' && r.waitingForMs > 0) extraMs = r.waitingForMs;
    } catch (e) {
      // A refusal arrives as a real message from the daemon, and it is the
      // one worth reading: it names what would have to start the process.
      turn('trace', '', `could not restart: ${String(e?.message ?? e)}`, 'fo-err');
      restartBtn.disabled = false;
      return;
    }

    turn('trace', '', extraMs > 0 ? 'finishing a Copilot answer, then restarting…' : 'restarting…');
    dot.dataset['live'] = 'off';

    let wentDown = false;
    // The daemon may first wait for a Copilot answer in progress: that wait is
    // added, or the panel would declare "did not come back" while it waits.
    const until = Date.now() + 90_000 + extraMs;
    // The FIRST check happens immediately, before any wait. By the time the
    // 202 arrived the process had already exited -- the reply is flushed and
    // then the exit runs -- so this poll is the one most likely to catch the
    // gap. Sleeping first would let a daemon that comes back in under a
    // second be missed entirely, and the loop would then wait out the full
    // 90s and claim it never returned while it was answering all along.
    let first = true;
    while (Date.now() < until) {
      if (!first) await new Promise((r) => setTimeout(r, 1000));
      first = false;
      try {
        // Short: one bounded read must not eat the 90 s window.
        await host.api('/api/status', { timeoutMs: 3_000 });
        // Only a success AFTER a failure means a new process answered. A
        // success before one would just be the old daemon finishing the
        // request it was already holding.
        if (wentDown) return location.reload();
      } catch (e) {
        // A slow answer is NOT the old daemon going down: counting it as one
        // let the old process's next answer pass for the new one's, and the
        // page reported a restart that never happened.
        if (e?.timedOut !== true) wentDown = true;
      }
    }

    // 90s covers the minute a scheduled task waits before reviving a daemon
    // whose launcher did not loop. Past that, something is wrong and saying
    // so beats a spinner that never ends.
    turn('trace', '', 'daemon did not come back -- Start-ScheduledTask Senka, or npm run dev', 'fo-err');
    restartBtn.disabled = false;
  };

  /**
   * A work card scrolled into view shows its tail again.
   *
   * Turns off screen are not laid out (`content-visibility: auto` in app.css),
   * so the catch-up scroll that puts every folded card on its last lines finds
   * nothing to scroll in them. When one comes into view it is put there then.
   * Listened in the capture phase: the event does not bubble. The target is
   * usually the card BODY itself -- that is what carries the property -- so it
   * is matched as well as searched.
   */
  const CARD_BODY = '.fo-work-body, .fo-lane-body';
  log.addEventListener('contentvisibilityautostatechange', (e) => {
    if (e.skipped) return;
    const el = e.target;
    if (!(el instanceof Element)) return;
    const bodies = el.matches(CARD_BODY) ? [el] : [...el.querySelectorAll(CARD_BODY)];
    for (const body of bodies) {
      const card = body.closest('.fo-work-card, .fo-lane');
      // An open card the reader scrolled up in goes back to where they were
      // reading: coming back into view, the browser had put it at its top --
      // the start of the task, the one place the owner never wants to land.
      if (card?.classList.contains('fo-open') && body.dataset['follow'] === 'no') {
        body.scrollTop = Number(body.dataset['readTop']) || 0;
        continue;
      }
      body.scrollTop = body.scrollHeight;
    }
  }, true);

  /**
   * Whether an open work card follows its tail is the READER's call, and only
   * the reader's: a wheel, a touch, a drag on the scrollbar or a key marks the
   * next scroll as theirs. Scrolled up, the card stays where they are; back at
   * the tail, it follows again. Every other scroll -- our own pin, the browser
   * resetting a `content-visibility` body to its top -- changes nothing.
   * Measured 2026-10-01: with the position read back as the signal, that reset
   * stopped the follow and an open card sat on the first line of the task.
   */
  function followByReader(body) {
    let touched = 0;
    // Held from a press on the card (its scrollbar included) until the button
    // comes up anywhere: a scrollbar drag can last far longer than the one
    // second a wheel or key is trusted for, and every scroll in it is theirs.
    let held = false;
    const mark = () => { touched = performance.now(); };
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
      body.addEventListener(type, mark, { passive: true });
    }
    // Every way a press can end clears it: a release over a native scrollbar
    // is not reliably a `pointerup`, and a held flag left stuck would count
    // every scroll as the reader's -- following off, and nothing saying why.
    const ENDS = ['pointerup', 'pointercancel', 'mouseup'];
    const release = () => {
      held = false;
      for (const t of ENDS) document.removeEventListener(t, release, true);
      window.removeEventListener('blur', release);
    };
    body.addEventListener('pointerdown', () => {
      held = true;
      for (const t of ENDS) document.addEventListener(t, release, true);
      window.addEventListener('blur', release);
    }, { passive: true });
    body.addEventListener('scroll', () => {
      if (!held && performance.now() - touched > 1000) return;
      if (!body.closest('.fo-work-card')?.classList.contains('fo-open')) return;
      const atTail = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
      body.dataset['follow'] = atTail ? 'yes' : 'no';
      body.dataset['readTop'] = String(body.scrollTop);
    }, { passive: true });
  }

  /**
   * A click on a clamped step in an open card shows all of it; a second click
   * folds it back to six lines. A link or button inside keeps its own click,
   * and a click that ends a text selection is a selection, not a request.
   */
  log.addEventListener('click', (e) => {
    const step = e.target.closest?.('.fo-work-card.fo-open .fo-clamp');
    if (step === null || step === undefined || e.target.closest('a, button')) return;
    if (String(getSelection?.() ?? '') !== '') return;
    step.classList.toggle('fo-clamp-open');
  });

  /**
   * A click on one of your long messages shows all of it; a second click folds
   * it back to six lines (.fo-user-text in app.css). Only a message measured
   * longer than six lines (data-long, measureUserLength) answers: a short one
   * has nothing to open. No hover size -- only a click changes it (owner,
   * 2026-10-08). A link, the copy button or a picture keeps its own click, and
   * a click that ends a text selection is a selection, not a request.
   */
  log.addEventListener('click', (e) => {
    const bubble = e.target.closest?.('.fo-user[data-long] > .fo-bubble');
    if (bubble === null || bubble === undefined || e.target.closest('a, button, img, video')) return;
    if (String(getSelection?.() ?? '') !== '') return;
    const turnEl = bubble.parentElement;
    turnEl.dataset['open'] = userMessageOpen(turnEl.dataset) ? 'no' : 'yes';
  });

  /**
   * A click on a folded answer opens that one, and nothing else.
   *
   * Delegated from the log rather than bound per turn: turns arrive
   * continuously, and a listener attached at render time is one more thing to
   * remember in every code path that renders. The flag lives on the element,
   * so it survives a fold/unfold cycle the same way the reader expects.
   */
  log.addEventListener('click', (e) => {
    if (shell.dataset['fold'] !== 'on') return;
    const turnEl = e.target.closest?.('.fo-turn');
    if (turnEl === null || turnEl === undefined) return;
    if (turnEl.classList.contains('fo-user')) return; // never folded anyway
    // A click meant for a link or a button inside the bubble is not a request
    // to unfold.
    if (e.target.closest('a, button')) return;
    turnEl.classList.toggle('fo-unfold');
  });

  /**
   * Jump to an edge of the conversation.
   *
   * The log is its own scrolling surface, so these controls move that element
   * rather than the window. Smooth scrolling is suspended for the jump: turns
   * outside the viewport use estimated heights (`content-visibility`), and an
   * animated scroll over those estimates can stop before the real edge.
   */
  let foundTimer = null;
  function jumpConversation(toBottom) {
    // Up while already at the top of a tail drawing: the start of the
    // conversation is the earlier messages not yet drawn, so they are fetched
    // rather than the jump stopping at an edge that is not the real one.
    const earlier = log.querySelector('[data-earlier]');
    if (!toBottom && log.scrollTop <= 4 && earlier !== null && !earlier.disabled) {
      earlier.click();
      return;
    }
    const turns = [...log.querySelectorAll(':scope > .fo-turn')];
    const target = toBottom ? turns.at(-1) : turns[0];

    const behavior = log.style.scrollBehavior;
    log.style.scrollBehavior = 'auto';
    log.scrollTo({
      top: toBottom ? log.scrollHeight : 0,
      left: log.scrollLeft,
      behavior: 'instant',
    });
    log.style.scrollBehavior = behavior;

    for (const el of turns) el.classList.remove('fo-found');
    if (target === undefined) return;
    // Reflow lets a second click on the same edge replay the brief fade.
    void target.offsetWidth;
    target.classList.add('fo-found');
    if (foundTimer !== null) clearTimeout(foundTimer);
    foundTimer = setTimeout(() => target.classList.remove('fo-found'), 900);
  }

  /**
   * The owner's first message, where the session began: every earlier page is
   * drawn first (a long session shows only its tail), then it is put on top.
   */
  async function jumpToFirst() {
    // A tail drawing: the whole session is drawn first. Not through the "Show
    // earlier" button -- that one pins the reader to the bottom afterwards.
    // fromBottom 1 with no anchor means openSession holds no scroll of its own.
    if (log.querySelector('[data-earlier]') !== null && state.sessionId !== null) {
      await openSession(state.sessionId, { all: true, fromBottom: 1 });
    }
    const first = log.querySelector(':scope > .fo-turn.fo-user') ?? log.querySelector(':scope > .fo-turn');
    if (first === null) return;
    await holdOnTop(first);
  }

  /**
   * A conversation-search hit (textHitOf): the session drawn whole, then the
   * turn written at `at` put on top -- else the last one before it, since an
   * answer that took in its narration carries the outcome's time.
   */
  async function jumpToAt(id, at) {
    await openSession(id, { all: true, fromBottom: 1 });
    if (state.sessionId !== id) return;
    let target = null;
    for (const el of log.querySelectorAll('[data-at]')) if (el.dataset.at <= at) target = el;
    if (target !== null) await holdOnTop(target);
  }

  async function holdOnTop(first) {
    // Repeated until it holds: the earlier-page loader restores its own scroll a
    // frame later, and content-visibility turns change height once drawn.
    const behavior = log.style.scrollBehavior;
    log.style.scrollBehavior = 'auto';
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let i = 0, still = 0; i < 40 && still < 3; i++) {
      await frame();
      const off = first.getBoundingClientRect().top - log.getBoundingClientRect().top - 12;
      if (Math.abs(off) < 2) { still++; continue; }
      still = 0;
      log.scrollTop += off;
    }
    log.style.scrollBehavior = behavior;
    void first.offsetWidth;
    first.classList.add('fo-found');
    if (foundTimer !== null) clearTimeout(foundTimer);
    foundTimer = setTimeout(() => first.classList.remove('fo-found'), 1400);
  }
  $('[data-act="first-q"]').onclick = () => void jumpToFirst();
  $('[data-act="prev-q"]').onclick = () => jumpConversation(false);
  $('[data-act="next-q"]').onclick = () => jumpConversation(true);
  $('[data-act="to-bottom"]').onclick = () => jumpConversation(true);

  root.addEventListener('keydown', (e) => {
    // Escape dismisses what is COVERING something. A docked rail is part of
    // the layout, and closing it would be as odd as Escape hiding a column.
    if (e.key === 'Escape' && shell.dataset['rail'] === 'open') closeRailIfOverlay();
  });

  void refreshStatus();
  // The Playbooks tree is read once here, same as sessions above -- a
  // rail that never fetched it would sit forever showing "No playbooks yet".
  void loadPlaybooks();
  // The branch bar rides the same tick: a commit made from a terminal, or a
  // merge the queue finished, shows up within fifteen seconds.
  //
  // Never two ticks at once: a tick whose answers have not come back yet
  // already holds connections, and starting another beside it is how a slow
  // daemon turned into a full connection pool.
  let tickInFlight = false;
  setInterval(() => {
    if (tickInFlight) return;
    tickInFlight = true;
    void Promise.allSettled([refreshStatus(), refreshBranch()]).finally(() => { tickInFlight = false; });
  }, 15000);

  // A tapped notification opens "/?session=<id>": go straight to that session.
  // The parameter is dropped from the address so a reload does not reopen it.
  {
    const here = new URL(location.href);
    const wanted = here.searchParams.get('session');
    if (wanted !== null && wanted !== '') {
      here.searchParams.delete('session');
      history.replaceState(null, '', here.toString());
      void openSession(wanted);
    }
  }
  // The same address from a notification of the Senka window (app/main.js
  // openInPage): the page is already open there, so it is told, not reloaded.
  window.addEventListener('senka-open', (ev) => {
    const wanted = new URL(String(ev.detail), location.href).searchParams.get('session');
    if (wanted !== null && wanted !== '') void openSession(wanted);
  });

  return {
    prefill(text) { input.value = text; grow(); input.focus(); },
    refresh() { void refreshStatus(); },
    newSession,
  };
}

// For the test, which has no DOM to mount into; see branchVerdict.
mount.branchVerdict = branchVerdict;
mount.outcomeChip = outcomeChip;
mount.checkWords = checkWords;
mount.boundHost = boundHost;
mount.shortBranch = shortBranch;
mount.pickPinnedUser = pickPinnedUser;
mount.userMessageLong = userMessageLong;
mount.userMessageOpen = userMessageOpen;
mount.usageColor = usageColor;
mount.usageSummary = usageSummary;
mount.usageLock = usageLock;
mount.usageLeftText = usageLeftText;
mount.usageLockText = usageLockText;
