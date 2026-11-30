/**
 * Testovi za branch-state.ts — čista funkcija, bez gita, samo podacima.
 *
 * Vlasnik 2026-10-24: "zašto stoji i kako može da stoji kad smo rekli da ne
 * sme da staji?" — svaki test ovde pokriva jednu situaciju koja je zbunila
 * vlasnika na ekranu.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { branchState, runtimeWhy, worstState, stateLine, stateTone } from './branch-state.ts';

const base = {
  isRepo: true,
  branch: 'wip/session-x',
  target: 'development',
  dirty: 0,
  ahead: 0,
  production: 'main',
  inProduction: false,
  remoteVerified: true,
};

test('prazne činjenice: unmeasured, nikad lažno zeleno', () => {
  assert.equal(branchState({}), 'unmeasured');
});

test('drugi repo (Stvorio): na main-u + ship-it posao ga je objavio = živo, i kad je dugme pritisnuto iz druge sesije', () => {
  const onMain = { ...base, inProduction: true, remoteVerified: true, runningCommit: null };
  assert.equal(branchState(onMain), 'on-main');
  assert.equal(branchState({ ...onMain, shippedLive: true }), 'live');
  assert.equal(branchState({ ...onMain, shippedLive: false }), 'on-main');
  // ship-it posao ne preskače "nije na main-u"
  assert.equal(branchState({ ...base, inProduction: false, shippedLive: true }), 'in-development');
  // Senkin repo: živi proces odlučuje, ship-it posao ga ne zamenjuje
  assert.equal(branchState({ ...onMain, runningCommit: 'abc', headCommit: 'def', runningContainsHead: false, shippedLive: true }), 'on-main');
});

test('nije repo: unmeasured', () => {
  assert.equal(branchState({ ...base, isRepo: false }), 'unmeasured');
});

test('git error: unmeasured', () => {
  assert.equal(branchState({ ...base, gitError: 'corrupt index' }), 'unmeasured');
});

test('grana obrisana, rad nigde: gone', () => {
  assert.equal(
    branchState({ ...base, branchExists: false, ahead: 0, inProduction: false }),
    'gone',
  );
});

test('grana obrisana, ali rad je u development-u: in-development', () => {
  assert.equal(
    branchState({ ...base, branch: 'development', branchExists: false, ahead: 0 }),
    'in-development',
  );
});

test('grana obrisana, ali rad je u main-u: on-main', () => {
  assert.equal(
    branchState({ ...base, branchExists: false, ahead: 0, inProduction: true, remoteVerified: true }),
    'on-main',
  );
});

test('necommitovano: uncommitted bez obzira na sve ostalo', () => {
  assert.equal(branchState({ ...base, dirty: 3 }), 'uncommitted');
  // Čak i ako je sve ostalo savršeno — prljavština je prva stvar.
  assert.equal(branchState({ ...base, dirty: 1, inProduction: true, ahead: 0 }), 'uncommitted');
});

test('merge-stuck: pre necommitovanog — traži vlasnika', () => {
  assert.equal(
    branchState({ ...base, dirty: 0, ahead: 2, lastMerge: { state: 'failed' } }),
    'merge-stuck',
  );
});

test('commitovano, nije spojeno: committed', () => {
  assert.equal(branchState({ ...base, ahead: 3 }), 'committed');
});

test('na samoj development grani, čisto: in-development', () => {
  assert.equal(branchState({ ...base, branch: 'development', dirty: 0, ahead: 0 }), 'in-development');
});

test('na development grani, prljavo: uncommitted', () => {
  assert.equal(branchState({ ...base, branch: 'development', dirty: 2 }), 'uncommitted');
});

test('sve u developmentu, nije u mainu: in-development', () => {
  assert.equal(
    branchState({ ...base, dirty: 0, ahead: 0, inProduction: false }),
    'in-development',
  );
});

test('sve u mainu, bez merenja procesa: on-main — ne "live"', () => {
  assert.equal(
    branchState({ ...base, dirty: 0, ahead: 0, inProduction: true }),
    'on-main',
  );
});

test('origin/main must be freshly verified before a branch is called shipped', () => {
  assert.equal(branchState({ ...base, dirty: 0, ahead: 0, inProduction: true, remoteVerified: false }), 'in-development');
  assert.equal(branchState({ ...base, dirty: 0, ahead: 0, inProduction: null, remoteVerified: false }), 'in-development');
  assert.equal(branchState({ ...base, dirty: 0, ahead: 0, inProduction: true, remoteVerified: true }), 'on-main');
});

test('checkout updated after startup cannot make an old daemon look live', () => {
  assert.equal(branchState({
    ...base, dirty: 0, ahead: 0, inProduction: true, remoteVerified: true,
    runningCommit: 'stara-verzija', headCommit: 'novi-checkout', runningClean: true, runningHealthy: true,
  }), 'on-main');
  assert.equal(branchState({
    ...base, dirty: 0, ahead: 0, inProduction: true, remoteVerified: true,
    runningCommit: 'nova', headCommit: 'nova', runningClean: true, runningHealthy: false,
  }), 'on-main');
});

test('sve u mainu, runningClean=false: on-main — ne "live"', () => {
  assert.equal(
    branchState({
      ...base, dirty: 0, ahead: 0, inProduction: true,
      runningCommit: 'abc', headCommit: 'nova456', runningClean: false, runningHealthy: true,
    }),
    'on-main',
  );
});

test('a feature checkout newer than the running daemon stays on-main', () => {
  assert.equal(branchState({
    ...base, dirty: 0, ahead: 0, inProduction: true,
    runningCommit: 'stara123', headCommit: 'nova456', runningClean: false, runningHealthy: true,
  }), 'on-main');
});

test('sve u mainu, runningHealthy=false: on-main — ne "live"', () => {
  assert.equal(
    branchState({
      ...base, dirty: 0, ahead: 0, inProduction: true,
      runningCommit: 'abc', headCommit: 'abc', runningClean: true, runningHealthy: false,
    }),
    'on-main',
  );
});

test('sve u mainu, runningCommit prazan: on-main — ne "live"', () => {
  assert.equal(
    branchState({
      ...base, dirty: 0, ahead: 0, inProduction: true,
      runningCommit: '', headCommit: 'abc', runningClean: true, runningHealthy: true,
    }),
    'on-main',
  );
});

// Owner, 2026-10-27: a branch 19 commits behind main never read live, though
// the running daemon carries its commit.
test('running daemon newer than the branch, measured to contain it: live', () => {
  const shipped = { ...base, dirty: 0, ahead: 0, inProduction: true, remoteVerified: true, runningCommit: 'main-tip', headCommit: 'grana', runningClean: true, runningHealthy: true };
  assert.equal(branchState({ ...shipped, runningContainsHead: true }), 'live');
  assert.equal(branchState({ ...shipped, runningContainsHead: false }), 'on-main');
});

test('sve u mainu, sve mereno čisto i zdravo: live', () => {
  assert.equal(
    branchState({
      ...base, dirty: 0, ahead: 0, inProduction: true,
      runningCommit: 'abc123', headCommit: 'abc123', runningClean: true, runningHealthy: true,
    }),
    'live',
  );
});

test('nema produkcijske grane (production==target): in-development kada je ahead 0', () => {
  assert.equal(
    branchState({ ...base, production: null, dirty: 0, ahead: 0 }),
    'in-development',
  );
});

test('worstState: najgore stanje vodi', () => {
  assert.equal(worstState(['live', 'uncommitted', 'in-development']), 'uncommitted');
  assert.equal(worstState(['live', 'on-main']), 'on-main');
  assert.equal(worstState(['committed', 'in-development']), 'committed');
  assert.equal(worstState(['gone', 'live']), 'gone');
  assert.equal(worstState(['live']), 'live');
  assert.equal(worstState([]), 'live');
});

test('stateLine: nikad ne tvrdi više nego što stanje kaže', () => {
  // on-main ne sme reći "produkcija je ažurna"
  const onMain = stateLine('on-main');
  assert.match(onMain.text, /produkcija nije proverena/);
  assert.equal(onMain.warn, false);
  // Owner, 2026-11-13: unmeasured is said with its reason, never a bare "not checked".
  const why = stateLine('on-main', { prodWhy: 'Stvorio PROD database: no way to read the production backend' });
  assert.match(why.text, /u produkciji nije potvrđeno: Stvorio PROD database: no way to read the production backend\./);
  assert.equal(why.warn, true);

  // live sme reći "živo"
  const live = stateLine('live');
  assert.match(live.text, /Živo u produkciji/);
  assert.equal(live.warn, false);

  // uncommitted je crveno
  const unc = stateLine('uncommitted');
  assert.equal(unc.warn, true);

  // scratch napomena ne menja stanje
  const withScratch = stateLine('in-development', { scratchCount: 106 });
  assert.match(withScratch.text, /106 privremenih fajlova/);
  assert.equal(withScratch.warn, false);

  // behind main napomena
  const behind = stateLine('on-main', { behindMain: 125 });
  assert.match(behind.text, /125 commitova iza/);

  // gone stanje
  const gone = stateLine('gone', { branchLabel: 'fix/x' });
  assert.match(gone.text, /fix\/x/);
  assert.equal(gone.warn, true);
});

test('stateTone: live je svetlo zeleno, ostala su po grupama', () => {
  assert.equal(stateTone('live'), 'live');
  assert.equal(stateTone('on-main'), 'ready');
  assert.equal(stateTone('in-development'), 'ready');
  assert.equal(stateTone('merging'), 'run');
  assert.equal(stateTone('uncommitted'), 'warn');
  assert.equal(stateTone('committed'), 'warn');
  assert.equal(stateTone('merge-stuck'), 'warn');
  assert.equal(stateTone('gone'), 'warn');
  assert.equal(stateTone('unmeasured'), 'unknown');
});

test('stateLine: an English-speaking person reads every state in English', () => {
  for (const s of ['unmeasured', 'gone', 'uncommitted', 'merge-stuck', 'committed', 'merging', 'in-development', 'on-main', 'live'] as const) {
    const l = stateLine(s, { lang: 'en', scratchCount: 2, behindMain: 3 });
    assert.doesNotMatch(l.text, /[čćžšđ]|nije|grana|čeka|Živo/i, `${s}: ${l.text}`);
    assert.equal(l.warn, stateLine(s).warn, `${s}: same warning as in Serbian`);
  }
  assert.equal(stateLine('committed', { lang: 'en' }).text, 'Committed, not merged into development yet.');
});

// 2026-11-15: Senka Ship ka main-u je pao, a rail je pisao "Spajanje u development je stalo".
test('merge-stuck: pao Ship ka produkciji imenuje Ship it, ne development', () => {
  assert.equal(stateLine('merge-stuck', { target: 'development', production: 'main', stuckTarget: 'main' }).text, 'Ship it ka main-u je stao — vidi merge red.');
  assert.equal(stateLine('merge-stuck', { target: 'development', production: 'main', stuckTarget: 'main', lang: 'en' }).text, 'Ship it to main stopped — see the merge queue.');
  assert.equal(stateLine('merge-stuck', { target: 'development', production: 'main', stuckTarget: 'development' }).text, 'Spajanje u development je stalo — vidi merge red.');
  // Repo whose integration branch IS main: a stuck merge into main is the everyday merge.
  assert.equal(stateLine('merge-stuck', { target: 'main', production: 'main', stuckTarget: 'main' }).text, 'Spajanje u main je stalo — vidi merge red.');
});

// Vlasnik 2026-10-29: repo bez development-a (Bahamas) je na produkciji tek kad sajt pokazuje rad.
test('repo bez development-a: main je produkcija, živo tek kad sajt pokazuje rad', () => {
  const noDev = { ...base, target: 'main', production: null, inProduction: null, remoteVerified: null };
  assert.equal(branchState({ ...noDev, shippedLive: true }), 'live');
  assert.equal(branchState({ ...noDev, shippedLive: false }), 'on-main', 'u main-u, sajt još staro: nikad zeleno "live"');
  assert.equal(branchState({ ...noDev, shippedLive: null }), 'in-development', 'nije izmereno: ne tvrdi produkciju');
});

test('the three delivery dots are green only for what is measured done, and never on a guess', async () => {
  const { stepDots } = await import('./branch-state.ts');
  assert.deepEqual(stepDots('live'), { commit: 'ok', merge: 'ok', ship: 'ok' });
  assert.deepEqual(stepDots('on-main'), { commit: 'ok', merge: 'ok', ship: 'warn' }, 'on main but not proven live is not green');
  assert.deepEqual(stepDots('in-development'), { commit: 'ok', merge: 'ok', ship: 'warn' });
  assert.deepEqual(stepDots('merge-stuck'), { commit: 'ok', merge: 'warn', ship: 'off' }, 'a stuck merge waits, it never blinks as if it were moving');
  assert.deepEqual(stepDots('merging'), { commit: 'ok', merge: 'run', ship: 'off' });
  assert.deepEqual(stepDots('uncommitted'), { commit: 'warn', merge: 'off', ship: 'off' });
  assert.deepEqual(stepDots('unmeasured'), { commit: 'off', merge: 'off', ship: 'off' });
});

// Owner, 2026-11-15: Senka's own work shipped by "Ship only this" read a bare
// "produkcija nije proverena". Every reason the running check stops on is named.
test('runtimeWhy: the state line names why Senka\'s own work on main is not live', () => {
  const shipped = { ...base, inProduction: true, remoteVerified: true, headCommit: 'h', runningCommit: 'r', runningContainsHead: true, runningClean: true, runningHealthy: true };
  assert.equal(branchState(shipped), 'live');
  assert.equal(runtimeWhy(shipped), null, 'live: no reason');
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ runningCommit: null }, 'nije izmereno koji kod živa Senka izvršava'],
    [{ headCommit: null }, 'commit ove grane nije izmeren'],
    [{ runningContainsHead: null }, 'git nije mogao da kaže da li živa Senka nosi ovaj rad'],
    [{ runningContainsHead: false }, 'živa Senka izvršava stariji kod bez ovog rada — čeka restart'],
    [{ runningClean: false }, 'folder žive Senke ima necommitovane izmene'],
    [{ runningClean: null }, 'nije izmereno da li je folder žive Senke čist'],
    [{ runningHealthy: false }, 'živa Senka nije prošla proveru zdravlja'],
  ];
  for (const [change, why] of cases) {
    const f = { ...shipped, ...change };
    assert.equal(branchState(f), 'on-main', JSON.stringify(change));
    assert.equal(runtimeWhy(f), why);
    const line = stateLine('on-main', { production: 'main', prodWhy: runtimeWhy(f) });
    assert.equal(line.text, `Na main-u; u produkciji nije potvrđeno: ${why}.`);
    assert.equal(line.warn, true);
  }
  assert.match(String(runtimeWhy({ ...shipped, runningContainsHead: false }, 'en')), /waits for a restart/);
  // Not on main yet: no runtime reason, the line stays as it was.
  assert.equal(runtimeWhy({ ...shipped, inProduction: false }), null);
});

test('the three delivery dots are green only for what is measured done, and never on a guess', async () => {
  const { stepDots } = await import('./branch-state.ts');
  assert.deepEqual(stepDots('live'), { commit: 'ok', merge: 'ok', ship: 'ok' });
  assert.deepEqual(stepDots('on-main'), { commit: 'ok', merge: 'ok', ship: 'warn' }, 'on main but not proven live is not green');
  assert.deepEqual(stepDots('in-development'), { commit: 'ok', merge: 'ok', ship: 'warn' });
  assert.deepEqual(stepDots('merge-stuck'), { commit: 'ok', merge: 'warn', ship: 'off' }, 'a stuck merge waits, it never blinks as if it were moving');
  assert.deepEqual(stepDots('merging'), { commit: 'ok', merge: 'run', ship: 'off' });
  assert.deepEqual(stepDots('uncommitted'), { commit: 'warn', merge: 'off', ship: 'off' });
  assert.deepEqual(stepDots('unmeasured'), { commit: 'off', merge: 'off', ship: 'off' });
});
