/**
 * "Zakazano" -- the settings-tab list of scheduled and one-shot future turns
 * (src/schedule.ts). A small, read-mostly panel: name, spec, next run, last
 * outcome, and three buttons (pause/resume, run now, delete). Creating a NEW
 * schedule is the model's job (the `schedule` tool, from inside a session) --
 * this panel is for SEEING and MANAGING what already exists, which is why it
 * has no "add" form of its own.
 *
 * Every write goes through `host.api`, never a bare fetch -- see
 * settings-ui.js's own note on why: it is what attaches the bearer token and
 * makes this work from the VS Code webview.
 */

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className !== undefined) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** Human words for an outcome, matching schedule.ts's Outcome union. */
function outcomeWords(outcome) {
  if (outcome === undefined || outcome === null) return 'never run yet';
  if (outcome.kind === 'done') return `done: ${outcome.report}`;
  if (outcome.kind === 'needs-approval') return `needs approval: ${outcome.reason}`;
  if (outcome.kind === 'question') return `asked a question: ${outcome.text}`;
  if (outcome.kind === 'skipped') return `skipped: ${outcome.why}`;
  if (outcome.kind === 'failed') return `failed: ${outcome.error}`;
  return outcome.kind ?? 'unknown';
}

/**
 * The two schedule lists live on different tabs (local on Daemon, cloud on
 * Cloud) but change each other: a move adds a cloud row, a remove releases a
 * local one. Each fires this after its own change; each listens and redraws.
 */
const CHANGED = 'senka:schedules-changed';
function announceChange() {
  window.dispatchEvent(new Event(CHANGED));
}
/**
 * Redraw on another list's change while `node` is on the page. A detached
 * node skips the redraw but keeps listening -- the Cloud tab detaches and
 * re-attaches the same node on every redraw. The listener goes only with the
 * settings panel itself (no `.fo-set-panel` left on the page): closing it
 * fires CHANGED once (settings-ui.js `dismiss`), so none waits for a change.
 */
function onChange(node, redraw) {
  const fn = () => {
    if (!node.isConnected) {
      if (!document.querySelector('.fo-set-panel')) window.removeEventListener(CHANGED, fn);
      return;
    }
    void redraw();
  };
  window.addEventListener(CHANGED, fn);
}

export function fmtWhen(iso) {
  if (!iso) return '-';
  // An unparseable time does not throw: toLocaleString says "Invalid Date".
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

export function schedulesSection(host) {
  const box = el('div', 'fo-set-sub');
  const list = el('div', 'fo-set-provs');
  const msg = el('p', 'fo-set-help');

  // Only the newest refresh draws: Refresh, the run-now follow-up and the
  // other list's change event can overlap, and two would list every row twice.
  // `keepMsg` for refreshes the user did not ask for here: an outcome on the
  // message line (above all "paused here, check by hand") must outlive them.
  let turn = 0;
  async function refresh(keepMsg = false) {
    const mine = ++turn;
    if (!keepMsg) msg.textContent = '';
    let rows;
    try {
      rows = (await host.api('/api/schedules')).schedules ?? [];
    } catch (e) {
      if (mine !== turn) return;
      list.textContent = '';
      list.append(el('p', 'fo-set-help fo-err', `Cannot list schedules (${String((e && e.message) || e)}).`));
      return;
    }
    if (mine !== turn) return;
    list.textContent = '';

    if (rows.length === 0) {
      list.append(el('p', 'fo-set-help', 'No schedules yet. Ask Senka to set one up -- e.g. "every morning at 8 review the TODO list".'));
      return;
    }

    for (const s of rows) {
      const row = el('div', 'fo-set-provrow');
      const head = el('div', 'fo-set-provhead');
      head.append(el('strong', 'fo-set-provname', s.name));
      const badge = el('span', 'fo-set-provstate');
      badge.dataset['state'] = s.enabled ? 'ready' : 'off';
      badge.textContent = s.enabled ? 'Enabled' : s.pausedReason === 'failures' ? 'Paused: 3 failures' : s.pausedReason === 'changed' ? 'Waits for approval' : 'Paused';
      head.append(badge);
      row.append(head);

      row.append(el('p', 'fo-set-help', `${s.spec} — repo: ${s.repo}`));
      // A routine (rutina iz posla urađenog jednom): every run follows this skill, opened from this Playbook.
      if (typeof s.skill === 'string') {
        row.append(el('p', 'fo-set-help', `Routine — skill: ${s.skill}${typeof s.playbookId === 'string' ? `, Playbook: ${s.playbookId}` : ''}`));
      }
      if (s.pausedReason === 'failures') row.append(el('p', 'fo-set-help fo-err', 'Paused itself after 3 failed runs in a row. Fix the cause, then Resume.'));
      if (s.pausedReason === 'changed') row.append(el('p', 'fo-set-help fo-err', 'Its skill or Playbook changed after you approved it, so it does not run. Approve the change to run it again.'));
      row.append(el('p', 'fo-set-help', s.enabled ? `Next: ${fmtWhen(s.nextRunAt)}` : 'Paused — will not fire until resumed.'));
      row.append(el('p', 'fo-set-help', `Last run: ${fmtWhen(s.lastRunAt)} — ${outcomeWords(s.lastOutcome)}`));

      const buttons = el('div', 'fo-acc-actions');
      // The schedule itself records its cloud copy (schedule.ts cloudId): the
      // same fact the server's resume guard reads, so the button and the
      // guard can never disagree, and no second request can fail silently.
      const moved = typeof s.cloudId === 'string' && s.cloudId !== '';
      if (moved) {
        row.append(el('p', 'fo-set-help', 'Moved to the cloud -- it runs there. Remove it on the Cloud tab first to run it on this PC again; resuming it here would run it in both places.'));
      }
      // Removed in the cloud but still marked here (the remove's local half
      // failed): Release clears the mark. The server checks the cloud first
      // and refuses while a copy is still there, so this cannot make it run twice.
      if (moved && !s.enabled) {
        const release = el('button', 'fo-btn fo-btn-quiet', 'Not in the cloud any more? Release');
        release.type = 'button';
        release.onclick = async () => {
          release.disabled = true;
          let text = '';
          let bad = false;
          try {
            const data = await host.api(`/api/schedules/${encodeURIComponent(s.id)}/release-cloud`, { method: 'POST' });
            if (data.ok !== true) {
              text = data.error ?? 'Could not release it.';
              bad = true;
            } else text = `"${s.name}" is released: it stays paused here until you resume it.`;
          } catch (e) {
            text = String((e && e.message) || e);
            bad = true;
          }
          await refresh();
          announceChange();
          msg.textContent = text;
          msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
        };
        buttons.append(release);
      }

      const toggle = el('button', 'fo-btn fo-btn-quiet', s.enabled ? 'Pause' : 'Resume');
      if (moved && !s.enabled) toggle.hidden = true;
      toggle.type = 'button';
      toggle.onclick = async () => {
        toggle.disabled = true;
        try {
          const data = await host.api(`/api/schedules/${encodeURIComponent(s.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !s.enabled }),
          });
          if (data.ok !== true) {
            msg.textContent = data.error ?? 'Could not change that schedule.';
            msg.className = 'fo-set-help fo-err';
            toggle.disabled = false;
            return;
          }
          await refresh();
        } catch (e) {
          msg.textContent = String((e && e.message) || e);
          msg.className = 'fo-set-help fo-err';
          toggle.disabled = false;
        }
      };
      buttons.append(toggle);

      // Approving a changed routine: the server pins the skill/Playbook as they are now and resumes it.
      const approve = el('button', 'fo-btn', 'Approve change');
      approve.type = 'button';
      approve.hidden = s.pausedReason !== 'changed';
      approve.onclick = async () => {
        approve.disabled = true;
        let text = '';
        let bad = false;
        try {
          const data = await host.api(`/api/schedules/${encodeURIComponent(s.id)}/approve`, { method: 'POST' });
          if (data.ok !== true) {
            text = data.error ?? 'Could not approve it.';
            bad = true;
          } else text = `"${s.name}" is approved as it is now and runs on its schedule again.`;
        } catch (e) {
          text = String((e && e.message) || e);
          bad = true;
        }
        await refresh();
        msg.textContent = text;
        msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
      };
      buttons.append(approve);

      const runNow = el('button', 'fo-btn fo-btn-quiet', typeof s.skill === 'string' ? 'Test' : 'Run now');
      runNow.type = 'button';
      runNow.onclick = async () => {
        runNow.disabled = true;
        try {
          const data = await host.api(`/api/schedules/${encodeURIComponent(s.id)}/run`, { method: 'POST' });
          if (data.ok !== true) {
            msg.textContent = data.error ?? 'Could not start it.';
            msg.className = 'fo-set-help fo-err';
          } else {
            msg.textContent = `"${s.name}" is starting now — its session will appear in the rail.`;
            msg.className = 'fo-set-help';
          }
        } catch (e) {
          msg.textContent = String((e && e.message) || e);
          msg.className = 'fo-set-help fo-err';
          // 409 on a routine: its skill or Playbook changed -- offer the approval right here.
          if (e && e.status === 409 && typeof s.skill === 'string') approve.hidden = false;
        } finally {
          runNow.disabled = false;
          // Reflect a run-now's effect (lastRunAt, and a one-shot disabling
          // itself) once the fire has had a moment to be claimed.
          setTimeout(() => void refresh(true), 1500);
        }
      };
      buttons.append(runNow);

      // Move to the cloud (PLAN-cloud F6): local firing is paused FIRST, then
      // the cloud schedule is created; on failure the route resumes it here.
      const move = el('details', 'fo-acc-confirm');
      move.append(el('summary', 'fo-btn fo-btn-quiet', 'Move to cloud'));
      move.append(el('p', 'fo-set-help', 'In the cloud it runs while this PC is off -- asked to several models, without tools and without this repository. The result comes back here as a ☁ session.'));
      const moveYes = el('button', 'fo-btn', 'Move it');
      moveYes.type = 'button';
      moveYes.onclick = async () => {
        moveYes.disabled = true;
        let text;
        let bad = false;
        try {
          const data = await host.api(`/api/schedules/${encodeURIComponent(s.id)}/move-to-cloud`, { method: 'POST' });
          if (data.ok !== true) {
            text = data.error ?? 'Could not move it.';
            bad = true;
          } else {
            text = `"${s.name}" now runs in the cloud (${data.spec}); it is paused here. ${data.note ?? ''}`;
          }
        } catch (e) {
          text = String((e && e.message) || e);
          bad = true;
        }
        moveYes.disabled = false;
        // The lists are refreshed FIRST: refresh() clears the message line,
        // and this outcome -- above all "paused here, check by hand" -- must stay.
        await refresh();
        announceChange();
        msg.textContent = text;
        msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
      };
      move.append(moveYes);
      buttons.append(move);

      const del = el('details', 'fo-acc-confirm');
      const summary = el('summary', 'fo-btn fo-btn-quiet', 'Delete');
      del.append(summary);
      del.append(el('p', 'fo-set-help', `This stops "${s.name}" from ever firing again.`));
      const yes = el('button', 'fo-btn fo-btn-danger', 'Yes, delete it');
      yes.type = 'button';
      yes.onclick = async () => {
        yes.disabled = true;
        try {
          const data = await host.api(`/api/schedules/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
          if (data.ok !== true) {
            msg.textContent = data.error ?? 'Could not delete it.';
            msg.className = 'fo-set-help fo-err';
            yes.disabled = false;
            return;
          }
          await refresh();
        } catch (e) {
          msg.textContent = String((e && e.message) || e);
          msg.className = 'fo-set-help fo-err';
          yes.disabled = false;
        }
      };
      del.append(yes);
      buttons.append(del);

      // The last runs (schedule.ts RUNS_KEPT), newest first.
      if (Array.isArray(s.runs) && s.runs.length > 0) {
        const history = el('details', 'fo-acc-confirm');
        history.append(el('summary', 'fo-btn fo-btn-quiet', `Last ${s.runs.length} runs`));
        for (const r of [...s.runs].reverse()) {
          history.append(el('p', r.outcome?.kind === 'failed' ? 'fo-set-help fo-err' : 'fo-set-help', `${fmtWhen(r.at)}${r.test === true ? ' (test)' : ''} — ${outcomeWords(r.outcome)}`));
        }
        buttons.append(history);
      }

      row.append(buttons);
      list.append(row);
    }
  }

  const again = el('button', 'fo-btn fo-btn-quiet', 'Refresh');
  again.type = 'button';
  again.onclick = () => refresh();

  box.append(list, el('p', 'fo-set-help', 'Schedules moved to the cloud are listed on the Cloud tab.'), again, msg);
  // A remove on the Cloud tab releases a local copy: shown here without a manual Refresh.
  onChange(box, () => refresh(true));
  refresh();
  return box;
}

/**
 * Schedules that run in the cloud (the database fires them; see
 * cloud/supabase/migrations/20261007100000_cloud_schedules.sql), for the
 * Cloud tab: next run, last fire, why it stopped, pause/resume, remove.
 */
export function cloudSchedulesSection(host) {
  const box = el('div', 'fo-set-sub');
  const cloudList = el('div', 'fo-set-provs');
  const msg = el('p', 'fo-set-help');

  let cloudTurn = 0;
  async function refreshCloud() {
    // Only the newest refresh draws: two overlapping ones would list every row twice.
    const turn = ++cloudTurn;
    let data;
    try {
      data = await host.api('/api/schedules/cloud');
    } catch (e) {
      if (turn !== cloudTurn) return;
      cloudList.textContent = '';
      cloudList.append(el('p', 'fo-set-help fo-err', `Cannot list cloud schedules (${String((e && e.message) || e)}).`));
      return;
    }
    if (turn !== cloudTurn) return;
    cloudList.textContent = '';
    if (data.ok !== true) {
      cloudList.append(el('p', 'fo-set-help', data.error ?? 'Cloud schedules are not available.'));
      return;
    }
    const rows = data.schedules ?? [];
    if (rows.length === 0) {
      cloudList.append(el('p', 'fo-set-help', 'None yet. On the Daemon tab, "Move to cloud" on a schedule makes it run here while this PC is off.'));
      return;
    }
    for (const c of rows) {
      const row = el('div', 'fo-set-provrow');
      const head = el('div', 'fo-set-provhead');
      const name = el('strong', 'fo-set-provname', c.name);
      name.dataset['i'] = 'cloud';
      head.append(name);
      const badge = el('span', 'fo-set-provstate');
      badge.dataset['state'] = c.enabled ? 'ready' : 'off';
      badge.textContent = c.enabled ? 'Enabled' : 'Paused';
      head.append(badge);
      row.append(head);
      row.append(el('p', 'fo-set-help', `${c.spec} (${c.tz})`));
      row.append(el('p', 'fo-set-help', c.enabled ? `Next: ${fmtWhen(c.next_run_at)}` : 'Paused.'));
      // Enabled but its run is 2+ minutes past: nothing is firing it (the
      // planner is not running on the cloud database). Said, not hidden.
      if (c.enabled && Date.parse(c.next_run_at) < Date.now() - 120_000) {
        row.append(el('p', 'fo-set-help fo-err', 'Overdue: the cloud planner is not firing schedules right now.'));
      }
      if (c.last_error) row.append(el('p', 'fo-set-help fo-err', `Stopped: ${c.last_error}`));
      row.append(el('p', 'fo-set-help', `Last fired: ${fmtWhen(c.last_fired_at)}`));
      const buttons = el('div', 'fo-acc-actions');
      const toggle = el('button', 'fo-btn fo-btn-quiet', c.enabled ? 'Pause' : 'Resume');
      toggle.type = 'button';
      toggle.onclick = async () => {
        toggle.disabled = true;
        let text = '';
        try {
          const r = await host.api(`/api/schedules/cloud/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !c.enabled }) });
          if (r.ok !== true) text = r.error ?? 'Could not change that cloud schedule.';
        } catch (e) {
          text = String((e && e.message) || e);
        }
        // No change event: pausing in the cloud changes nothing on this PC's list.
        await refreshCloud();
        msg.textContent = text;
        msg.className = text ? 'fo-set-help fo-err' : 'fo-set-help';
      };
      buttons.append(toggle);
      const del = el('details', 'fo-acc-confirm');
      del.append(el('summary', 'fo-btn fo-btn-quiet', 'Remove'));
      del.append(el('p', 'fo-set-help', `"${c.name}" stops firing in the cloud. Its past results stay. A paused copy on this PC (if it was moved) may then be resumed there.`));
      const yes = el('button', 'fo-btn fo-btn-danger', 'Yes, remove it');
      yes.type = 'button';
      yes.onclick = async () => {
        yes.disabled = true;
        let text = '';
        let bad = false;
        try {
          const r = await host.api(`/api/schedules/cloud/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
          if (r.ok !== true) {
            text = r.error ?? 'Could not remove it.';
            bad = true;
          } else if (r.note) {
            text = r.note;
            // Removed in the cloud but the local copy is still held: a problem, not a remark.
            bad = r.partial === true;
          }
        } catch (e) {
          text = String((e && e.message) || e);
          bad = true;
        }
        await refreshCloud();
        announceChange();
        msg.textContent = text;
        msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
      };
      del.append(yes);
      buttons.append(del);
      row.append(buttons);
      cloudList.append(row);
    }
  }

  const again = el('button', 'fo-btn fo-btn-quiet', 'Refresh');
  again.type = 'button';
  again.onclick = () => refreshCloud();

  box.append(cloudList, again, msg);
  // A "Move to cloud" on the Daemon tab adds a row here without a manual Refresh.
  onChange(box, refreshCloud);
  // The Cloud tab keeps this one node across its redraws (so `msg` survives)
  // and asks for fresh rows with this event instead of building a new one.
  box.addEventListener('senka:refresh', () => void refreshCloud());
  refreshCloud();
  return box;
}
