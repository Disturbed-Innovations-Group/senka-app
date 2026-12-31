/**
 * The settings panel itself.
 *
 * Built from SCHEMA rather than written out by hand, so adding a setting means
 * adding one entry rather than editing markup, a reader, a writer and a
 * renderer -- four places that drift.
 *
 * It renders over the conversation rather than beside it. A panel that steals
 * width makes the thing you are configuring harder to see while you configure
 * it, and on a phone there is no width to steal.
 */

import { SCHEMA, load, save, applyAppearance } from './settings.js';
import { cloudSchedulesSection, schedulesSection } from './schedule-ui.js';
import { creatorSection } from './creator-ui.js';

/** Words for each scope, shown once per group rather than on every control. */
const SCOPE_NOTE = {
  device: 'Applies immediately, on this device only.',
  session: 'Applies to sessions you start from now on.',
  daemon: 'Applies after the daemon restarts.',
};

/**
 * Why a provider is not ready, short enough for a picker option or a chip.
 * A subscription CLI (no key names) has no key to be missing, so its own
 * `why` ("not signed in", "lists no Gemini model") is shown; "no key" stays
 * the fallback for API-key providers and for an empty reason. The same rule
 * as providerWhy in app.js, which cannot import this module (see its header).
 */
function providerWhy(p, max = 80) {
  const why = typeof p.why === 'string' ? p.why.trim() : '';
  const cli = Array.isArray(p.keyNames) ? p.keyNames.length === 0 : p.check?.kind !== undefined && p.check.kind !== 'none';
  const text = p.state === 'cooling' || cli ? why || 'no key' : 'no key';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className !== undefined) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

/**
 * A (?) mark -- or another glyph -- with its text in a pop-up: shown on hover
 * and on keyboard focus (CSS, .fo-tip), latched by a click or a tap, which is
 * the only way a phone can open it; teamSection closes it on a click elsewhere
 * or Escape. The Team tab's explanations sit behind these (owner, 2026-10-27)
 * instead of standing above every section. Inside a <summary> the click stays
 * here, so reading the text does not fold the section.
 */
function tip(text, icon = '', label = 'What is this?') {
  const t = el('span', 'fo-tip');
  const mark = el('button', 'fo-tip-mark', icon === '' ? '?' : '');
  if (icon !== '') mark.dataset['i'] = icon;
  mark.type = 'button';
  mark.setAttribute('aria-label', label);
  mark.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (t.dataset['open'] === 'open') delete t.dataset['open'];
    else t.dataset['open'] = 'open';
  };
  const pop = el('span', 'fo-tip-pop', text);
  pop.setAttribute('role', 'tooltip');
  pop.onclick = (e) => e.preventDefault();
  t.append(mark, pop);
  return t;
}

/**
 * One section of an accordion: a native <details name>, so opening one closes
 * the others of the same name -- the Accounts tab's Subscription / API keys
 * (owner, 2026-10-20), and since 2026-11-26 Work, Team, Skills and Computers
 * too. A closed fold only hides its content, so what was typed there stays.
 * The caller appends the content after the summary.
 */
function accordionFold(name, label, open) {
  const d = el('details', 'fo-set-fold');
  d.setAttribute('name', name);
  d.open = open;
  d.append(el('summary', 'fo-set-fold-head', label));
  return d;
}

/**
 * One control. Returns the row, and calls `onChange` with the new value.
 *
 * Every type ends up writing a plain value, so the caller never has to know
 * which kind of input produced it.
 */
function control(item, value, status, onChange) {
  const row = el('div', 'fo-set-row');
  const head = el('div', 'fo-set-head');
  head.append(el('label', 'fo-set-label', item.label));

  let input;

  if (item.type === 'toggle') {
    input = el('button', 'fo-toggle');
    input.type = 'button';
    const render = (v) => {
      input.dataset['on'] = v ? 'yes' : 'no';
      input.textContent = v ? 'On' : 'Off';
      input.setAttribute('aria-pressed', v ? 'true' : 'false');
    };
    render(value);
    input.onclick = () => {
      value = !value;
      render(value);
      onChange(value);
    };
  } else if (item.type === 'choice') {
    input = el('select', 'fo-set-select');
    for (const o of item.options) {
      const opt = el('option', undefined, o.label);
      opt.value = o.value;
      if (o.value === value) opt.selected = true;
      input.append(opt);
    }
    input.onchange = () => onChange(input.value);
  } else if (item.type === 'range') {
    input = el('div', 'fo-set-range');
    const slider = el('input');
    slider.type = 'range';
    slider.min = String(item.min);
    slider.max = String(item.max);
    slider.step = String(item.step);
    slider.value = String(value);
    const shown = el('span', 'fo-set-value', item.format(Number(value)));
    slider.oninput = () => {
      const v = Number(slider.value);
      shown.textContent = item.format(v);
      onChange(v);
    };
    input.append(slider, shown);
  } else if (item.type === 'color') {
    // A picker plus Reset. The picker cannot hold "no colour", so while the
    // value is empty it shows the colour the theme is painting right now
    // (item.themeVar, read off the live shell) and Reset writes '' back, which
    // hands the choice to the theme again.
    input = el('div', 'fo-set-color');
    const picker = el('input');
    picker.type = 'color';
    const reset = el('button', 'fo-btn fo-set-color-reset', 'Reset');
    reset.type = 'button';
    const themeColor = () => {
      const shell = document.querySelector('.fo-shell');
      const v = shell ? getComputedStyle(shell).getPropertyValue(item.themeVar).trim() : '';
      return /^#[0-9a-f]{6}$/i.test(v) ? v : '#000000';
    };
    const render = (v) => {
      picker.value = v || themeColor();
      reset.disabled = !v;
    };
    render(value);
    picker.oninput = () => {
      reset.disabled = false;
      onChange(picker.value);
    };
    reset.onclick = () => {
      onChange('');
      render('');
    };
    input.append(picker, reset);
  } else if (item.type === 'provider') {
    // Filled from the daemon's live provider list: offering a model that has no
    // key is offering a choice that silently does nothing.
    input = el('select', 'fo-set-select');
    const auto = el('option', undefined, 'Let the system choose');
    auto.value = '';
    input.append(auto);
    for (const p of status?.all ?? []) {
      const opt = el('option', undefined, p.state === 'ready' ? p.label : `${p.label} (${providerWhy(p)})`);
      if (p.state !== 'ready' && p.why) opt.title = p.why;
      opt.value = p.id;
      opt.disabled = p.state !== 'ready';
      if (p.id === value) opt.selected = true;
      input.append(opt);
    }
    input.onchange = () => onChange(input.value);
  } else if (
    item.type === 'secret' ||
    item.type === 'providers' ||
    item.type === 'profile' ||
    item.type === 'accounts'
  ) {
    // Rendered by their own builders, below the row rather than inside its head:
    // both need several fields and a list, which a one-line control cannot hold.
    // `onChange` is NOT wired -- these values go straight to the daemon and must
    // never reach the settings object that gets written to localStorage.
    input = el('span', 'fo-hint', '');
  } else {
    input = el('span', 'fo-hint', `(unknown control: ${item.type})`);
  }

  head.append(input);
  row.append(head);
  if (item.help !== undefined) row.append(el('p', 'fo-set-help', item.help));
  return row;
}

/**
 * The profile editor: a picture, a name to show, and a role.
 *
 * The picture is DOWNSCALED HERE, in the page, before it is sent. Not to save
 * bandwidth over loopback -- to make the feature usable at all. A photo off a
 * phone is several megabytes, the daemon's cap is 256 KB, and resizing on the
 * daemon would need an image library that this repo's dependency list
 * (typescript, @types/node) does not allow. A canvas does it with what the
 * browser already has.
 *
 * Nothing here uses `createObjectURL` or a `blob:` url. The editor webview's
 * CSP lists `blob:` for `media-src` and NOT for `img-src`, so a blob-backed
 * preview would render in the browser and be refused in the panel. Pictures
 * arrive and are previewed as `data:` URIs; only the upload body is raw bytes,
 * which travels by fetch and is covered by `connect-src`.
 */
/**
 * Every daemon call in this file goes through `host.api`, never a bare fetch.
 *
 * `host.api` does two things a bare `fetch('/api/...')` cannot. It attaches
 * the bearer token, so a daemon that requires one answers at all; and on the
 * VS Code surface it prefixes the daemon's origin, because a webview document
 * lives at `vscode-webview://` and a relative path there never reaches the
 * daemon in the first place.
 *
 * Measured 2026-09-21: all NINE calls in this file were bare fetches. The
 * profile name and role could not be saved, and the keys and providers
 * sections answered 401. `web/app.js` had it right everywhere, and
 * `src/client.test.ts` pinned that rule -- but read app.js ONLY, so this
 * second client file was never covered.
 *
 * It RETURNS PARSED JSON and THROWS on any non-2xx, with the daemon's own
 * `error` string as the message. So there is no `res.ok` to test and no
 * `res.json()` to await: the success path is the value, and the failure path
 * is the catch.
 */
function profileSection(host) {
  const box = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');

  const preview = el('span', 'fo-set-avatar');
  const nameInput = el('input', 'fo-set-text');
  nameInput.type = 'text';
  nameInput.placeholder = 'Name to show';
  const roleInput = el('input', 'fo-set-text');
  roleInput.type = 'text';
  roleInput.placeholder = 'What you do';

  const file = el('input');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/gif,image/webp';
  file.hidden = true;

  // Small, under the picture, with a camera mark (owner, 2026-11-26).
  const pick = el('button', 'fo-btn fo-btn-quiet fo-set-pick', 'Choose a picture');
  pick.type = 'button';
  pick.dataset['i'] = 'camera';
  pick.onclick = () => file.click();

  const drop = el('button', 'fo-icon');
  drop.dataset['i'] = 'x';
  drop.type = 'button';
  drop.title = 'Remove the picture';
  drop.hidden = true;

  const saveBtn = el('button', 'fo-btn', 'Save');
  saveBtn.type = 'button';
  nameInput.disabled = roleInput.disabled = saveBtn.disabled = true;

  function showPicture(dataUri) {
    preview.textContent = '';
    drop.hidden = !dataUri;
    if (!dataUri) {
      // The drawing the rail already shows for someone with no picture (app.js markFor).
      const drawn = document.querySelector('[data-me-mark] svg');
      preview.append(drawn ? drawn.cloneNode(true) : el('span', 'fo-set-avatar-empty', 'none'));
      return;
    }
    const shown = document.createElement('img');
    shown.alt = '';
    shown.src = dataUri;
    preview.append(shown);
  }

  /**
   * Read the chosen file and shrink it to fit 256x256, as PNG bytes.
   *
   * The aspect ratio is preserved and only the longest side is capped, so a
   * wide photo is not squashed into a square before the circle crops it.
   */
  async function shrink(chosen) {
    const asDataUri = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('could not read that file'));
      reader.readAsDataURL(chosen);
    });

    const loaded = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('that file is not an image this browser can read'));
      i.src = asDataUri;
    });

    const MAX = 256;
    const scale = Math.min(1, MAX / Math.max(loaded.width, loaded.height));
    const w = Math.max(1, Math.round(loaded.width * scale));
    const h = Math.max(1, Math.round(loaded.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('this browser will not draw to a canvas');
    ctx.drawImage(loaded, 0, 0, w, h);

    return await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode the picture'))), 'image/png');
    });
  }

  file.onchange = async () => {
    const chosen = file.files && file.files[0];
    if (!chosen) return;
    msg.textContent = 'Shrinking…';
    msg.className = 'fo-set-help';
    try {
      const small = await shrink(chosen);
      // `raw: true` keeps host.api from stamping a JSON content type over the
      // image/png this body actually is.
      const data = await host.api('/api/profile/avatar', {
        method: 'PUT',
        raw: true,
        headers: { 'content-type': 'image/png' },
        body: small,
      });
      // A non-2xx already threw. This is the daemon answering 200 while
      // saying it did not store the picture, which is a different failure and
      // must not read as success.
      if (data.ok !== true) {
        msg.textContent = data.error ?? 'Could not save the picture.';
        msg.className = 'fo-set-help fo-err';
        return;
      }
      showPicture(data.avatar);
      msg.textContent = 'Picture saved. Showing now -- no restart.';
    } catch (e) {
      msg.textContent = String((e && e.message) || e);
      msg.className = 'fo-set-help fo-err';
    } finally {
      // Cleared so choosing the SAME file again still fires a change event.
      file.value = '';
    }
  };

  drop.onclick = async () => {
    drop.disabled = true;
    try {
      const data = await host.api('/api/profile/avatar', { method: 'DELETE' });
      if (data.ok !== true) {
        msg.textContent = data.error ?? 'Could not remove the picture.';
        msg.className = 'fo-set-help fo-err';
        return;
      }
      showPicture(null);
      msg.textContent = 'Picture removed.';
      msg.className = 'fo-set-help';
    } catch (e) {
      msg.textContent = String((e && e.message) || e);
      msg.className = 'fo-set-help fo-err';
    } finally {
      drop.disabled = false;
    }
  };

  saveBtn.onclick = async () => {
    nameInput.disabled = roleInput.disabled = saveBtn.disabled = true;
    msg.textContent = 'Saving…';
    msg.className = 'fo-set-help';
    try {
      const data = await host.api('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({ displayName: nameInput.value, role: roleInput.value }),
      });
      // Kept even though a non-2xx now throws: this is the daemon answering
      // 200 while reporting it did not store the value, and a save that says
      // "Saved" over an unstored name is the failure this whole section is
      // being fixed for.
      if (data.ok !== true) {
        msg.textContent = data.error ?? 'Could not save.';
        msg.className = 'fo-set-help fo-err';
        return;
      }
      // What the daemon KEPT, not what was typed: a value trimmed or shortened
      // there must show up here, or a truncated role reads as a failed save.
      nameInput.value = data.displayName ?? '';
      roleInput.value = data.role ?? '';
      msg.textContent = 'Saved. Showing now -- no restart.';
    } catch (e) {
      // The daemon's own message, not a reconstructed status code: host.api
      // throws with the `error` string the route sent, which says more than a
      // number ever did.
      msg.textContent = String((e && e.message) || e);
      msg.className = 'fo-set-help fo-err';
    } finally {
      nameInput.disabled = roleInput.disabled = saveBtn.disabled = false;
    }
  };

  void (async () => {
    try {
      const data = await host.api('/api/profile');
      nameInput.value = data.displayName ?? '';
      nameInput.maxLength = (data.limits && data.limits.displayName) || 40;
      roleInput.value = data.role ?? '';
      roleInput.maxLength = (data.limits && data.limits.role) || 120;
      showPicture(data.avatar);
      if (data.problem) {
        msg.textContent = `The profile file could not be read: ${data.problem}`;
        msg.className = 'fo-set-help fo-err';
      } else {
        nameInput.disabled = roleInput.disabled = saveBtn.disabled = false;
      }
    } catch (e) {
      showPicture(null);
      msg.textContent = `Cannot read the profile (${String((e && e.message) || e)}).`;
      msg.className = 'fo-set-help fo-err';
    }
  })();

  // The picture on the left with Choose under it; name, role and Save beside it.
  const pic = el('div', 'fo-set-profile-pic');
  const picActions = el('div', 'fo-set-profile-picact');
  picActions.append(pick, drop);
  pic.append(preview, picActions);
  const fields = el('div', 'fo-set-profile-fields');
  fields.append(nameInput, roleInput, saveBtn);
  const row = el('div', 'fo-set-profile');
  row.append(pic, fields);
  box.append(row, file, msg, replyLanguageRow(host), notificationsRow(host));
  return box;
}

/**
 * Which news the phone is told, one switch each (state/push/prefs.json).
 * Questions and stops are always sent; these are the extra news.
 */
function notificationsRow(host) {
  const row = el('div', 'fo-set-row');
  row.append(el('label', 'fo-set-label', 'Phone notifications'));
  const help = el('p', 'fo-set-help', 'Questions and stuck sessions are always sent. Choose the rest:');
  row.append(help);
  const KINDS = [
    ['done', 'Work is done (every turn)'],
    ['landed', 'A branch was merged into development'],
    ['shipped', 'Ship it went through'],
  ];
  const boxes = {};
  for (const [k, label] of KINDS) {
    const l = el('label', 'fo-set-check');
    const c = document.createElement('input');
    c.type = 'checkbox';
    c.disabled = true;
    c.dataset['setting'] = 'push-' + k;
    boxes[k] = c;
    c.onchange = async () => {
      try {
        const d = await host.api('/api/push/prefs', { method: 'POST', body: JSON.stringify({ [k]: c.checked }) });
        if (d.ok !== true) throw new Error(d.error || 'not saved');
        help.textContent = 'Saved.';
      } catch (e) {
        c.checked = !c.checked;
        help.textContent = 'Could not save: ' + String((e && e.message) || e);
      }
    };
    l.append(c, document.createTextNode(' ' + label));
    row.append(l);
  }
  void (async () => {
    try {
      const d = await host.api('/api/push/key');
      for (const [k] of KINDS) {
        boxes[k].checked = !d.prefs || d.prefs[k] !== false;
        boxes[k].disabled = false;
      }
    } catch (e) {
      help.textContent = 'Cannot read the notification switches (' + String((e && e.message) || e) + ').';
    }
  })();
  return row;
}

/**
 * Which language Senka answers THIS person in.
 *
 * Its own row and its own route (`/api/profile/language`), saved on change.
 * Not folded into the name/role Save: that PUT rewrites both text fields, so a
 * language-only save through it would clear a name typed but not yet saved --
 * or, sent without them, clear the stored ones.
 *
 * The interface itself stays English for everyone; this changes only the
 * words Senka writes back (answers, questions, plans, session names).
 */
function replyLanguageRow(host) {
  const row = el('div', 'fo-set-row');
  const head = el('div', 'fo-set-head');
  head.append(el('label', 'fo-set-label', 'Senka answers you in'));
  const select = el('select', 'fo-set-select');
  select.dataset['setting'] = 'reply-language';
  select.disabled = true;
  const help = el('p', 'fo-set-help', "Senka's replies to you use this language. The app itself (buttons, titles, menus, notifications) is in English for everyone.");
  // What the daemon holds, so a failed save puts the picker back on it rather
  // than leaving it showing a language that was never stored.
  let stored = '';

  void (async () => {
    try {
      const data = await host.api('/api/profile/language');
      select.textContent = '';
      for (const opt of data.options || []) {
        const o = el('option', undefined, opt.label);
        o.value = opt.id;
        select.append(o);
      }
      select.value = data.lang;
      stored = data.lang;
      select.disabled = false;
      // Said, so a default read off a broken profiles.json never passes for
      // the person's own choice.
      if (data.problem) {
        help.textContent = `The profile file could not be read, so this is your default: ${data.problem}`;
        help.className = 'fo-set-help fo-err';
      }
    } catch (e) {
      help.textContent = `Cannot read the reply language (${String((e && e.message) || e)}).`;
      help.className = 'fo-set-help fo-err';
    }
  })();

  select.onchange = async () => {
    const wanted = select.value;
    select.disabled = true;
    help.className = 'fo-set-help';
    help.textContent = 'Saving…';
    try {
      const data = await host.api('/api/profile/language', {
        method: 'PUT',
        body: JSON.stringify({ lang: wanted }),
      });
      if (data.ok !== true) {
        help.textContent = data.error ?? 'Could not save the reply language.';
        help.className = 'fo-set-help fo-err';
        select.value = stored;
        return;
      }
      // What the daemon stored, not what was picked.
      select.value = data.lang;
      stored = data.lang;
      help.textContent = 'Saved. Senka uses it from your next message.';
    } catch (e) {
      help.textContent = String((e && e.message) || e);
      help.className = 'fo-set-help fo-err';
      select.value = stored;
    } finally {
      select.disabled = false;
    }
  };

  head.append(select);
  row.append(head, help);
  return row;
}

/**
 * A row's state, as the one bordered badge every row in this tab uses.
 *
 * Account rows printed "signed in" as plain green text while the key cards
 * under them carried a bordered "Ready" chip -- two styles for one meaning,
 * and the owner asked why (2026-10-01). One badge, one vocabulary.
 */
const ACCOUNT_BADGE = {
  'signed-in': ['ready', 'Signed in'],
  'key-present': ['ready', 'Key saved'],
  'signed-out': ['no-key', 'Not signed in'],
  'not-installed': ['off', 'Not installed'],
  broken: ['no-key', 'Cannot be read'],
};

function stateBadge(state, words) {
  const b = el('span', 'fo-set-provstate', words);
  b.dataset['state'] = state;
  return b;
}

/** Tell every section on the panel that the stored keys changed; `detail.saved` names a key just saved. */
function keysChanged(detail) {
  document.dispatchEvent(new CustomEvent('senka:keys-changed', { detail: detail ?? {} }));
}

/**
 * Re-run `fn` whenever a key changes elsewhere on the panel, until `owner`
 * leaves the page. The listener removes itself on the first event after the
 * panel closed, so an open-and-close does not leave redraws running.
 */
function onKeysChanged(owner, fn) {
  const handler = (e) => {
    if (!owner.isConnected) {
      document.removeEventListener('senka:keys-changed', handler);
      return;
    }
    fn(e?.detail ?? {});
  };
  document.addEventListener('senka:keys-changed', handler);
}

/**
 * Who you are signed in as, per tool, and which model runs at each level.
 *
 * Signing in has NO input of any kind. It happens in the vendor's own window;
 * this screen only reports state and starts that window. A key-backed row
 * (Kimi, DeepSeek) has no account to sign into -- its key IS how it is
 * reached -- so its row embeds the shared key editor, which is defined with
 * the key section below and is the only place a credential is ever typed.
 *
 * ONE action per row, top right: Sign in when signed out, Sign out when signed
 * in. "Sign in again" next to "Sign out" offered both directions at once, and
 * the owner asked why he would sign in to something he is signed in to.
 *
 * Every row carries the exact command as well as a button, because a daemon
 * running as a service may have no desktop to put a window on -- `start`
 * succeeds either way and nothing here can tell the difference. So the button
 * is offered, and if the state has not changed after a moment the command
 * appears for the owner to run himself. That was his decision, taken after the
 * limitation was measured rather than guessed.
 *
 * The levels are pickable. The ladder was compiled in, so a model the vendor
 * added last week could not be chosen without a code change; Refresh list asks
 * the vendor (on click only) and each level saves the moment it is changed.
 */
function accountsSection(host, status) {
  const box = el('div', 'fo-acc-rows');

  // How each level reads to a person. The ids are how routing thinks.
  const TIER_WORDS = { standard: 'Everyday', hard: 'Heavy', frontier: 'Strongest' };
  const TIERS = ['standard', 'hard', 'frontier'];
  const FUNDING = {
    account: 'subscription',
    'prepaid-key': 'prepaid key',
    'metered-key': 'billed per use',
  };

  /** Show a command the owner can copy. Used as the fallback, never as the only path. */
  const commandLine = (parent, command, why) => {
    parent.querySelector('.fo-acc-cmd')?.remove();
    const wrap = el('div', 'fo-acc-cmd');
    wrap.append(el('p', 'fo-set-help', why));
    const code = el('code', 'fo-acc-code', command);
    wrap.append(code);
    const copy = el('button', 'fo-btn fo-btn-quiet', 'Copy');
    copy.type = 'button';
    copy.onclick = () => {
      // A webview may refuse the clipboard. Selecting the text is the fallback
      // that always works, and it is what a person does next anyway.
      navigator.clipboard?.writeText(command).then(
        () => {
          copy.textContent = 'Copied';
        },
        () => {
          const r = document.createRange();
          r.selectNodeContents(code);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(r);
          copy.textContent = 'Selected — press Ctrl+C';
        },
      );
    };
    wrap.append(copy);
    parent.append(wrap);
  };

  /**
   * The three levels, each a dropdown.
   *
   * Starts with only the models already set, so opening Settings spawns
   * nothing. "Default" sends an empty choice, which the daemon reads as "back
   * to the built-in model" and removes from the overlay rather than storing.
   */
  const tierPicker = (a) => {
    const wrap = el('div', 'fo-acc-tiers');
    const grid = el('div', 'fo-acc-tiergrid');
    const said = el('p', 'fo-set-help fo-acc-tiersaid');
    const current = {};
    for (const m of a.models ?? []) current[m.tier] = m.model;
    // What actually runs at each level, resolved by the DAEMON (`modelFor`).
    // A level with no model of its own climbs to the next one; a bare
    // "Default" there hid which model that was.
    let runs = { ...(a.runs ?? {}) };
    let offered = [...new Set([...Object.values(current), ...(a.fresh ?? [])])];
    let refused = [];
    const selects = {};

    const fill = () => {
      for (const t of TIERS) {
        const s = selects[t];
        s.textContent = '';
        const dflt = el(
          'option',
          undefined,
          current[t] === undefined && typeof runs[t] === 'string' ? `Default — ${runs[t]}` : 'Default',
        );
        dflt.value = '';
        s.append(dflt);
        const ids = current[t] !== undefined && !offered.includes(current[t]) ? [current[t], ...offered] : offered;
        for (const id of ids) {
          const o = el('option', undefined, id);
          o.value = id;
          s.append(o);
        }
        // The vendor's small ids, shown so the list is the vendor's whole list,
        // but not pickable: the daemon would refuse them by name.
        for (const id of refused) {
          if (ids.includes(id)) continue;
          const o = el('option', undefined, `${id} — small, refused`);
          o.value = id;
          o.disabled = true;
          s.append(o);
        }
        s.value = current[t] ?? '';
        // Long ids are cut off at this width; the full one is on hover.
        s.title = s.selectedOptions[0]?.textContent ?? '';
      }
    };

    for (const t of TIERS) {
      const s = el('select', 'fo-set-select fo-acc-tiersel');
      s.setAttribute('aria-label', `${TIER_WORDS[t]} model for ${a.label}`);
      selects[t] = s;
      s.onchange = async () => {
        s.disabled = true;
        said.className = 'fo-set-help fo-acc-tiersaid';
        said.textContent = 'Saving…';
        try {
          const data = await host.api(`/api/providers/${encodeURIComponent(a.providerId)}/tiers`, {
            method: 'PUT',
            body: JSON.stringify({ tiers: { [t]: s.value } }),
          });
          // A 200 without a ladder must not empty every dropdown and then
          // report the save as done.
          if (typeof data.tiers !== 'object' || data.tiers === null) throw new Error('unexpected reply');
          // What the daemon KEPT, not what was picked: the merged ladder is
          // the truth, and "Default" resolves to whatever the built-in is.
          for (const k of TIERS) {
            if (data.tiers?.[k] !== undefined) current[k] = data.tiers[k];
            else delete current[k];
          }
          if (typeof data.runs === 'object' && data.runs !== null) runs = { ...data.runs };
          fill();
          if (data.refreshError) {
            said.textContent = `Saved, but NOT in use yet: ${data.refreshError}. Restart the daemon.`;
            said.className = 'fo-set-help fo-err fo-acc-tiersaid';
          } else {
            said.textContent = `${TIER_WORDS[t]} now runs ${current[t] ?? runs[t] ?? 'nothing (no model is set at or above it)'}.`;
          }
        } catch (e) {
          // The daemon's own words -- a small model is refused there, by name.
          said.textContent = String((e && e.message) || e);
          said.className = 'fo-set-help fo-err fo-acc-tiersaid';
          s.value = current[t] ?? '';
        } finally {
          s.disabled = false;
        }
      };
      // Label above its dropdown, three side by side: one line per row instead
      // of three, which is most of what made a card tall.
      const cell = el('label', 'fo-acc-tiercell');
      cell.append(el('span', 'fo-acc-tier', TIER_WORDS[t]), s);
      grid.append(cell);
    }

    const reload = el('button', 'fo-btn fo-btn-quiet fo-acc-reload', 'Refresh');
    reload.type = 'button';
    reload.title = `Ask ${a.label} which models it offers now`;
    reload.onclick = async () => {
      reload.disabled = true;
      said.className = 'fo-set-help fo-acc-tiersaid';
      said.textContent = 'Asking…';
      try {
        const data = await host.api(`/api/providers/${encodeURIComponent(a.providerId)}/models`);
        if (!Array.isArray(data.models)) throw new Error('unexpected reply');
        offered = data.models;
        refused = Array.isArray(data.refused) ? data.refused : [];
        fill();
        if (data.source === 'live') {
          // The vendor's own count: `models` also carries the ids already set,
          // which may be ones the vendor no longer offers.
          said.textContent = `${data.count ?? offered.length} models offered.${data.note ? ` ${data.note}` : ''}`;
        } else {
          // Not a failure dressed as a list: the reason is said, and the
          // dropdowns still hold the current choices.
          said.textContent = data.note ?? `Could not list models (${data.error ?? 'no reason given'}). Showing the ones already set.`;
          if (data.error) said.className = 'fo-set-help fo-set-warn fo-acc-tiersaid';
        }
      } catch (e) {
        said.textContent = String((e && e.message) || e);
        said.className = 'fo-set-help fo-err fo-acc-tiersaid';
      } finally {
        reload.disabled = false;
      }
    };

    fill();
    if (a.fresh?.length) said.textContent = `New models: ${a.fresh.join(', ')}. Pick one above to use it.`;
    grid.append(reload);
    wrap.append(grid, said);
    return wrap;
  };

  /** The provider's switch. Off keeps the row, so it can come back on here. */
  const onOff = (a, row) => {
    const on = a.enabled !== false;
    const b = el('button', 'fo-toggle', on ? 'On' : 'Off');
    b.type = 'button';
    b.dataset['on'] = on ? 'yes' : 'no';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.title = on ? `Stop Senka using ${a.label}` : `Let Senka use ${a.label} again`;
    b.onclick = async () => {
      b.disabled = true;
      try {
        const data = await host.api(`/api/providers/${encodeURIComponent(a.providerId)}/enabled`, {
          method: 'PUT',
          body: JSON.stringify({ enabled: !on }),
        });
        await refresh();
        if (data.refreshError) {
          box.prepend(el('p', 'fo-set-help fo-err', `${a.label}: saved, but NOT in use yet: ${data.refreshError}. Restart the daemon.`));
        }
      } catch (e) {
        row.querySelector('.fo-acc-said')?.remove();
        row.append(el('p', 'fo-set-help fo-set-warn fo-acc-said', String((e && e.message) || e)));
        b.disabled = false;
      }
    };
    return b;
  };

  async function refresh() {
    box.textContent = '';
    let rows;
    try {
      rows = (await host.api(`/api/accounts`)).accounts ?? [];
    } catch {
      box.append(el('p', 'fo-set-help fo-err', 'Senka is not answering, so account state cannot be shown.'));
      return;
    }

    for (const a of rows) {
      const row = el('div', 'fo-acc-row');
      const off = a.enabled === false;

      // Name, state and the actions on ONE line, so a row is as short as it
      // can be. Before, the buttons sat on their own line under everything.
      const top = el('div', 'fo-acc-top');
      top.append(el('strong', 'fo-set-provname', a.label));
      const [badgeState, badgeWords] = off ? ['off', 'Off'] : (ACCOUNT_BADGE[a.state] ?? ['no-key', a.state]);
      top.append(stateBadge(badgeState, badgeWords));
      const buttons = el('div', 'fo-acc-actions');
      top.append(buttons);
      row.append(top);

      // Identity, only when the tool reported one. Codex never does: its email
      // lives inside a token, and reading a token to decorate a row is not a
      // trade this daemon makes.
      // A key row's `plan` only says where its key came from, which its key
      // line already shows -- printed twice, it read as two different facts.
      const facts = [a.who, a.funding === 'account' ? a.plan : undefined, a.org].filter(
        (s) => typeof s === 'string' && s !== '',
      );
      row.append(el('p', 'fo-acc-meta', [...facts, FUNDING[a.funding] ?? a.funding].join(' · ')));

      if (a.state === 'broken' && typeof a.why === 'string') {
        row.append(el('p', 'fo-set-help fo-set-warn', a.why));
      }
      // Why a control is missing. An absent button with no sentence next to it
      // reads as a bug -- measured for gemini, which has no logout at all. Not
      // repeated for a key row, whose key line already says how it is reached.
      if (typeof a.note === 'string' && a.note !== '' && a.funding === 'account') {
        row.append(el('p', 'fo-set-help', a.note));
      }

      const act = async (action, btn) => {
        btn.disabled = true;
        const before = a.state;
        let data = {};
        try {
          data = await host.api(`/api/accounts/${encodeURIComponent(a.id)}/${action}`, { method: 'POST' });
        } catch (e) {
          // host.api THROWS with the daemon's own words on any non-2xx, and those
          // words are the answer here: a 409 says the tool has no such command, or
          // that it is not installed, or that you are not signed in. Swallowing it
          // into an empty object would leave a disabled button and no reason.
          row.querySelector('.fo-acc-said')?.remove();
          row.append(el('p', 'fo-set-help fo-set-warn fo-acc-said', e instanceof Error ? e.message : String(e)));
          btn.disabled = false;
          return;
        }
        // Whatever happened, offer the command: a window opened by a service
        // is not guaranteed to reach the owner's screen, and that is exactly
        // the case nothing here can detect.
        if (typeof data.command === 'string') {
          commandLine(row, data.command, 'If no window opened, run this in your own terminal:');
        }
        // Poll for the state to change, then redraw. Completion is never read
        // from the child process: the browser half of a sign-in outlives it.
        let unreachable = 0;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          try {
            const fresh = ((await host.api(`/api/accounts`)).accounts ?? []).find((x) => x.id === a.id);
            unreachable = 0;
            if (fresh !== undefined && fresh.state !== before) {
              await refresh();
              return;
            }
          } catch {
            // A daemon restart mid-sign-in is not a failure of the sign-in, so
            // one bad poll is ignored -- but a run of them is reported below.
            unreachable++;
          }
        }
        btn.disabled = false;
        row.querySelector('.fo-acc-gaveup')?.remove();
        row.append(
          el(
            'p',
            'fo-set-help fo-set-warn fo-acc-gaveup',
            unreachable > 3
              ? 'Senka stopped answering while waiting, so the result is unknown. Reopen this screen to check.'
              : 'Nothing changed after a minute. If no window opened, run the command above in your own terminal.',
          ),
        );
      };

      if (a.providerId !== undefined) buttons.append(onOff(a, row));
      if (!off && a.state !== 'signed-in' && a.canSignIn === true) {
        const b = el('button', 'fo-btn fo-acc-btn', 'Sign in');
        b.type = 'button';
        b.onclick = () => act('sign-in', b);
        buttons.append(b);
      }
      if (!off && a.canSignOut === true) {
        // Two steps, native <details>: signing out here signs the owner out of
        // that tool everywhere on this machine, including his open editors.
        const d = el('details', 'fo-acc-confirm');
        d.append(el('summary', 'fo-btn fo-btn-quiet fo-acc-btn', 'Sign out'));
        const pop = el('div', 'fo-acc-pop');
        pop.append(el('p', 'fo-set-help', 'This signs you out of that tool everywhere on this machine, not just in Senka.'));
        const yes = el('button', 'fo-btn fo-btn-danger', 'Yes, sign me out');
        yes.type = 'button';
        yes.onclick = () => act('sign-out', yes);
        pop.append(yes);
        d.append(pop);
        buttons.append(d);
      }
      if (a.state === 'not-installed' && typeof a.signInCommand === 'string') {
        row.append(el('p', 'fo-set-help', 'Not installed on this machine.'));
      }

      if (off) {
        row.append(el('p', 'fo-set-help', 'Switched off. Senka will not use it until it is switched back on.'));
      } else {
        // Kimi and DeepSeek are reached with a key, so the key belongs in their
        // own row -- the shared editor draws it, masked, with Replace and Remove.
        if (Array.isArray(a.keyNames) && a.keyNames.length > 0) {
          row.append(keyEditor(host, { names: a.keyNames, who: a.label, source: a.keySource ?? null }));
        }
        if (a.providerId !== undefined) row.append(tierPicker(a));
      }

      box.append(row);
    }
  }

  onKeysChanged(box, () => void refresh());
  refresh();
  return box;
}

/**
 * API keys: one provider dropdown, one field, Add.
 *
 * Replaced a card per model that repeated every provider already listed under
 * Models -- each with a model-id field, a switch and its own key form. The
 * owner asked what the section was for (2026-10-01). Models, levels and the
 * switch live on the Models rows now; this is where a key goes in, and where
 * the saved ones are listed so they can be removed.
 *
 * Write-only, and that is the whole design. The value goes straight to the
 * daemon over `PUT /api/keys`, the field is emptied the moment it is sent, and
 * nothing here ever holds it in a variable that outlives the call. The list
 * shows NAMES and DATES only, because the endpoint returns nothing else.
 *
 * Provider key NAMES come from the daemon (`status.all[].keyNames`), never
 * from this file, so the panel cannot drift from what providers look for.
 */
function keysSection(host, status, recovery) {
  const box = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');
  const list = el('div', 'fo-set-keylist');
  const takers = (status?.all ?? []).filter((p) => Array.isArray(p.keyNames) && p.keyNames.length > 0);
  // Dictation's names are wanted too, but by its own row below, not here.
  const forDictation = new Set(status?.voice?.keyNames ?? []);
  /** Names the store holds, with dates. */
  let saved = [];

  const form = el('div', 'fo-set-keyform');
  const pick = el('select', 'fo-set-select');
  pick.setAttribute('aria-label', 'Provider');
  for (const p of takers) {
    const o = el('option', undefined, p.label);
    o.value = p.id;
    pick.append(o);
  }
  const value = el('input', 'fo-set-text fo-set-grow');
  // type=password so the key is not readable over a shoulder or in a screen
  // share, and autocomplete off so the browser never offers to remember it.
  value.type = 'password';
  if (recovery) { pick.value = recovery.id; pick.disabled = true; }
  value.placeholder = 'Paste the API key';
  value.autocomplete = 'off';
  value.spellcheck = false;
  value.setAttribute('aria-label', 'API key');
  const add = el('button', 'fo-btn', 'Add');
  add.type = 'button';
  form.append(pick, value, add);

  if (takers.length === 0) {
    box.append(el('p', 'fo-set-help', 'No provider here takes a key.'));
    return box;
  }

  function draw() {
    list.textContent = '';
    const shown = saved.filter((k) => !forDictation.has(k.name));
    if (shown.length === 0) {
      list.append(el('p', 'fo-set-help', 'No keys added yet.'));
      return;
    }
    for (const k of shown) {
      // Who the key is FOR, in the owner's words. A name no provider looks for
      // is still listed, by its name, so it can be found and removed.
      const who = takers.find((p) => p.keyNames.includes(k.name))?.label ?? k.name;
      const r = el('div', 'fo-set-keyrow');
      r.append(el('strong', 'fo-set-provname', who));
      r.append(stateBadge('ready', 'Added'));
      if (typeof k.setAt === 'string') r.append(el('span', 'fo-set-keydate', k.setAt.slice(0, 10)));
      const line = el('p', 'fo-set-help');
      const del = removeButton(host, k.name, who, line, msg);
      del.classList.add('fo-set-keyend');
      r.append(del, line);
      list.append(r);
    }
  }

  /** Read the saved key names. A failure is shown, never read as "none saved". */
  async function readKeys() {
    try {
      const data = await host.api('/api/keys');
      // Shape-checked: a 200 without `keys` read as "nothing saved" would send
      // a save to the wrong spelling of the name.
      if (!Array.isArray(data.keys)) throw new Error('unexpected reply');
      saved = data.keys;
      // Back on after a read that failed earlier and has now succeeded.
      add.disabled = false;
      if (data.unavailable) {
        // Fails closed and SAYS so: typing into a store that cannot hold
        // anything is the worst of the available outcomes.
        form.remove();
        msg.textContent = `Keys cannot be saved here: ${data.unavailable}`;
        msg.className = 'fo-set-help fo-err';
      }
      draw();
      return true;
    } catch (e) {
      // Not "none saved": the list did not load. Saving blind could store a
      // second copy under another spelling, so Add stays off until it does.
      add.disabled = true;
      list.textContent = '';
      list.append(el('p', 'fo-set-help fo-err', `Could not read which keys are saved (${String((e && e.message) || e)}).`));
      return false;
    }
  }

  add.onclick = async () => {
    const p = takers.find((x) => x.id === pick.value);
    const secret = value.value;
    if (p === undefined || secret === '') {
      msg.textContent = 'Pick a provider and paste a key first.';
      msg.className = 'fo-set-help fo-err';
      value.value = '';
      return;
    }
    const names = p.keyNames;
    // The name the store already holds for this provider wins, so replacing a
    // key overwrites it rather than leaving a second, silently losing copy.
    const savedNames = saved.map((k) => k.name);
    const inStore = names.find((n) => savedNames.includes(n));
    const name = inStore ?? names[0];
    add.disabled = true;
    msg.textContent = 'Saving…';
    msg.className = 'fo-set-help';
    try {
      const data = await host.api('/api/keys', { method: 'PUT', body: JSON.stringify({ name, value: secret }) });
      if (data.ok !== true) {
        msg.textContent = data.error ?? 'Could not save.';
        msg.className = 'fo-set-help fo-err';
        return;
      }
      if (data.refreshError) {
        // Saved, but the router did not rebuild. "In use now" here would be the
        // same silent failure in a new coat.
        msg.textContent = `${p.label}: key saved, but it is NOT in use yet: ${data.refreshError}. Restart the daemon.`;
        msg.className = 'fo-set-help fo-err';
      } else {
        if (recovery?.id === p.id) await recovery.verify();
        msg.textContent = recovery?.id === p.id ? `${p.label}: access confirmed.` : `${p.label}: key added. It is in use now -- no restart.`;
        msg.className = 'fo-set-help';
      }
      keysChanged();
    } catch (e) {
      msg.textContent = String((e && e.message) || e);
      msg.className = 'fo-set-help fo-err';
    } finally {
      // Cleared whatever happened, including on failure: a key left sitting in a
      // field is a key in the DOM for as long as the panel stays open.
      value.value = '';
      add.disabled = false;
    }
  };

  onKeysChanged(box, () => void readKeys());
  void readKeys();
  box.append(form, list, msg);
  return box;
}

/**
 * The key part of a key-backed Models row: masked when set, a field when not.
 *
 * The value is never shown -- there is none to show, the daemon returns names
 * only -- so a set key is drawn as a fixed run of dots beside where it came
 * from. Replace opens the field; Remove deletes the copy saved HERE (a key
 * from the environment cannot be removed from this screen, and says so by
 * having no Remove).
 */
function keyEditor(host, { names, who, source }) {
  const part = el('div', 'fo-acc-key');
  const line = el('div', 'fo-acc-keyline');
  const status = el('p', 'fo-set-help');
  part.append(line, status);
  /** Names the store holds. Loaded before Save or Remove can be pressed. */
  let saved = null;

  const form = el('div', 'fo-set-keyform');
  const value = el('input', 'fo-set-text fo-set-grow');
  value.type = 'password';
  value.placeholder = source === null ? 'Paste the key' : 'Paste a new key to replace it';
  value.autocomplete = 'off';
  value.spellcheck = false;
  value.setAttribute('aria-label', `API key for ${who}`);
  const saveBtn = el('button', 'fo-btn', 'Save key');
  saveBtn.type = 'button';
  saveBtn.disabled = true;
  form.append(value, saveBtn);

  line.append(el('span', 'fo-acc-tier', 'Key'));
  if (source !== null) {
    line.append(el('code', 'fo-acc-mask', '••••••••••••'));
    line.append(el('span', 'fo-set-keydate', source === 'store' ? 'saved here' : 'from your environment'));
    const replace = el('button', 'fo-btn fo-btn-quiet fo-acc-btn', 'Replace');
    replace.type = 'button';
    replace.onclick = () => {
      form.hidden = !form.hidden;
      if (!form.hidden) value.focus();
    };
    line.append(replace);
    form.hidden = true;
  }
  part.append(form);

  saveBtn.onclick = async () => {
    const secret = value.value;
    if (secret === '') {
      status.textContent = 'Paste a key first.';
      status.className = 'fo-set-help fo-err';
      return;
    }
    const inStore = names.find((n) => (saved ?? []).includes(n));
    const name = inStore ?? names[0];
    saveBtn.disabled = true;
    status.textContent = 'Saving…';
    status.className = 'fo-set-help';
    try {
      const data = await host.api('/api/keys', { method: 'PUT', body: JSON.stringify({ name, value: secret }) });
      if (data.ok !== true) {
        status.textContent = data.error ?? 'Could not save.';
        status.className = 'fo-set-help fo-err';
        return;
      }
      if (data.refreshError) {
        status.textContent = `Key saved, but it is NOT in use yet: ${data.refreshError}. Restart the daemon.`;
        status.className = 'fo-set-help fo-err';
        return;
      }
      status.textContent = '';
      keysChanged({ saved: name });
    } catch (e) {
      status.textContent = String((e && e.message) || e);
      status.className = 'fo-set-help fo-err';
    } finally {
      value.value = '';
      saveBtn.disabled = false;
    }
  };

  void (async () => {
    try {
      const data = await host.api('/api/keys');
      if (!Array.isArray(data.keys)) throw new Error('unexpected reply');
      if (data.unavailable) {
        form.remove();
        status.textContent = `Keys cannot be saved here: ${data.unavailable}`;
        status.className = 'fo-set-help fo-err';
        return;
      }
      saved = data.keys.map((k) => k.name);
      saveBtn.disabled = false;
      const inStore = names.find((n) => saved.includes(n));
      if (inStore !== undefined) {
        const del = removeButton(host, inStore, who, status, status);
        del.classList.add('fo-acc-btn');
        line.append(del);
      }
    } catch (e) {
      status.textContent = `Could not read which keys are saved (${String((e && e.message) || e)}).`;
      status.className = 'fo-set-help fo-err';
    }
  })();

  return part;
}

/** "Stvorio ✓ Connected": drawn only for a link the app itself answers on now (/api/status copilotLink 'up'), in the rail and on the Team tab alike. */
export function appConnectedMark(product) {
  const on = el('div', 'fo-link-on');
  on.title = `${product} is connected`;
  const tick = el('span', 'fo-link-tick');
  tick.dataset['i'] = 'check';
  on.append(tick, el('span', 'fo-link-name', product), el('span', 'fo-link-word', 'Connected'));
  return on;
}

/**
 * ONE way to connect the app (owner, 2026-12-28: "jedno povezivanje za sve"):
 * the email, then the code from the app's sign-in email. That one sign-in is
 * the Senka account with whatever team the email carries, the app's key for
 * this computer and the chat column (daemon.ts connectAppWith). The rail's
 * link card, the Team tab and the key's own section all draw THIS form --
 * there is no second one to drift from it.
 *
 * `app` is { id, label } of a sign-in app; `onDone(data)` gets the daemon's
 * answer ({ cloud, connected }) once the sign-in landed.
 */
export function appConnectForm(host, { app, onDone }) {
  const box = el('div', 'fo-connect');
  const field = (placeholder, type) => {
    const i = el('input', 'fo-set-text');
    i.type = type;
    i.placeholder = placeholder;
    i.setAttribute('aria-label', placeholder);
    return i;
  };
  const email = field(`Your ${app.label} email`, 'email');
  email.autocomplete = 'email';
  const code = field('Code from the email, or the whole sign-in link', 'text');
  code.autocomplete = 'one-time-code';
  const note = el('p', 'fo-set-help');
  note.setAttribute('role', 'status');
  const said = el('ul', 'fo-connect-said');
  const say = (text, bad) => {
    note.textContent = text;
    note.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };
  /** A button that is off while its work runs and says what went wrong. */
  const button = (label, quiet, work) => {
    const b = el('button', quiet ? 'fo-btn fo-btn-quiet' : 'fo-btn', label);
    b.type = 'button';
    b.onclick = async () => {
      b.disabled = true;
      try {
        await work();
      } catch (e) {
        say(String((e && e.message) || e), true);
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  const post = (payload) => ({ method: 'POST', body: JSON.stringify(payload) });
  const sendCode = async () => {
    await host.api('/api/cloud/app/code', post({ app: app.id, email: email.value }));
    second.hidden = false;
    send.textContent = 'Send again';
    send.className = 'fo-btn fo-btn-quiet';
    say(`${app.label} emailed a code to ${email.value.trim()}. Type it here, or paste the link from that email.`);
    code.focus();
  };
  const send = button('Email me a code', false, sendCode);
  const go = button(`Connect ${app.label}`, false, async () => {
    const data = await host.api('/api/cloud/app/verify', post({ app: app.id, email: email.value, code: code.value }));
    code.value = '';
    const c = data.connected ?? {};
    const line = (tone, text) => {
      const li = el('li', 'fo-connect-line', text);
      li.dataset['tone'] = tone;
      said.append(li);
    };
    said.replaceChildren();
    line('ok', `Signed in as ${data.cloud?.email ?? email.value.trim()}`);
    // The team is what the cloud answered for this email, never a guess made here.
    line(data.cloud?.member === true ? 'ok' : 'off', data.cloud?.member === true ? 'This email is on a team: you are in it' : 'This email is on no team');
    if (c.key === 'saved' || c.key === 'kept') line('ok', `${app.label} tools are set up on this computer`);
    else if (typeof c.key === 'string' && c.key.startsWith('failed')) line('bad', `${app.label} tools are not connected: ${c.key.slice(8)}`);
    if (c.chat === true) line('off', 'Checking chat with this account…');
    first.hidden = true;
    second.hidden = true;
    say('');
    await onDone?.(data);
  });
  email.onkeydown = (e) => { if (e.key === 'Enter') send.click(); };
  code.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
  const first = el('div', 'fo-connect-row');
  first.append(email, send);
  const second = el('div', 'fo-connect-row');
  second.hidden = true;
  second.append(code, go);
  box.append(first, second, note, said);
  box.focusFirst = () => email.focus();
  return box;
}

/**
 * The bridged app's MCP key (status.copilotSetup, config/copilot-bridge.json):
 * where to make one, the shared key editor above, and what saving it did.
 *
 * The ONLY place this key is typed. The rail's MCP card and Copilot section
 * open Settings on it (openSettings `focus: 'app-key'`), so two ways in lead
 * to one form. The key goes to the daemon's encrypted store like every key.
 * Saving starts the app's MCP server at once; the Copilot bridge reads the
 * key at start, so when it is not running yet Senka is asked to restart once
 * nothing is running (the daemon's /api/restart waits for that itself).
 */
function appKeySection(host, status) {
  const setup = status?.copilotSetup;
  const product = status?.copilotProduct || 'the app';
  const box = el('div', 'fo-set-sub');
  box.dataset['appKey'] = '';
  if (!setup || !setup.keyName) {
    box.append(el('p', 'fo-set-help', `No key is configured for ${product} in this Senka.`));
    return box;
  }
  let hasKey = Boolean(setup.keySource);
  const state = el('p', 'fo-set-help');
  // What a save does, one line per step (owner, 2026-12-06: one long sentence did not say where it was).
  const said = el('ol', 'fo-set-steps');
  const steps = el('p', 'fo-set-help', `1. Open ${product}, go to Account, MCP access, and make a key.  2. Paste it below.`);
  box.append(state);
  if (!hasKey && setup.signInApp) {
    // The one connection (appConnectForm); the key it leaves is connected like a pasted one.
    const form = appConnectForm(host, {
      app: setup.signInApp,
      onDone: async (data) => {
        if (data.connected?.key !== 'saved') return;
        hasKey = true;
        await connect();
      },
    });
    box.append(form);
  } else if (!hasKey && setup.canConnect) {
    const pair = el('button', 'fo-btn', `Connect ${product}`);
    pair.type = 'button';
    const pairing = el('p', 'fo-set-help');
    pairing.setAttribute('role', 'status');
    pair.onclick = async () => {
      const popup = typeof host.openExternal === 'function' ? null : window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
      let opened = false;
      pair.disabled = true;
      try {
        const options = (action) => ({ method: 'POST', body: JSON.stringify({ action }) });
        const { url, code } = await host.api('/api/connect-app', options('start'));
        const link = el('a', 'fo-btn fo-btn-quiet', `Open ${product}`);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        pairing.replaceChildren(`Approve the connection on ${product} when the code matches ${code}. `, link);
        if (host.openExternal) await host.openExternal(url);
        else if (popup) {
          popup.location.replace(url);
          opened = true;
        }
        while (box.isConnected && !hasKey) {
          await new Promise((r) => setTimeout(r, 3000));
          if (!box.isConnected || hasKey) break;
          const { state: pairingState } = await host.api('/api/connect-app', options('poll'));
          if (pairingState === 'pending') continue;
          if (pairingState === 'expired') {
            pairing.textContent = 'The connection expired. Start again to get a fresh code.';
            break;
          }
          hasKey = true;
          pair.remove();
          pairing.remove();
          await connect();
        }
      } catch (e) {
        if (!opened) popup?.close();
        pairing.textContent = e instanceof Error ? e.message : 'Could not connect. Try again.';
      } finally {
        pair.disabled = false;
      }
    };
    box.append(pair, pairing);
  }
  const manual = setup.canConnect ? el('details', 'fo-set-fold') : box;
  if (manual !== box) {
    manual.append(el('summary', 'fo-set-fold-head', 'Connect with a key instead'));
    box.append(manual);
  }
  manual.append(steps);
  if (typeof setup.keyPage === 'string' && setup.keyPage.startsWith('https://')) {
    const go = el('a', 'fo-btn', `Make a key on ${product}`);
    go.href = setup.keyPage;
    go.target = '_blank';
    go.rel = 'noopener noreferrer';
    if (typeof host.openExternal === 'function') go.onclick = (e) => { e.preventDefault(); void host.openExternal(setup.keyPage); };
    manual.append(go);
  }
  manual.append(keyEditor(host, { names: [setup.keyName], who: `${product} MCP`, source: setup.keySource ?? null }));
  box.append(said);

  /** The MCP server's own row: connected, or why not. */
  const paintState = async () => {
    if (!setup.mcpServer) return;
    try {
      const data = await host.api('/api/mcp');
      const row = (data?.scopes?.[0]?.rows ?? []).find((r) => r.name === setup.mcpServer);
      state.replaceChildren(
        row?.status === 'connected'
          ? stateBadge('ready', `${product} MCP connected`)
          : stateBadge('no-key', hasKey ? `${product} MCP not connected` : 'Not connected'),
      );
      if (row && row.status !== 'connected' && row.reason && hasKey) state.append(' · ', el('span', 'fo-set-keydate', /\b(401|403)\b/.test(row.reason) ? `${product} did not accept the saved key` : row.reason));
      const link = status?.copilotLink;
      if (setup.bridge) state.append(' · ', el('span', 'fo-set-keydate', link?.state === 'up' ? `${product} Copilot connected` : link?.state === 'down' ? `${product} Copilot not connected: ${link.why ?? ''}` : `${product} Copilot starting`));
    } catch (e) {
      // The MCP list is the owner's: anyone else sees the form and the outcome of a save only.
      const why = String((e && e.message) || e);
      state.replaceChildren(/403|only the owner/.test(why)
        ? el('span', 'fo-set-keydate', 'Only the owner of this computer sees the connection state.')
        : el('span', 'fo-err', `Connection state could not be read (${why}).`));
    }
  };

  onKeysChanged(box, async (change) => {
    // Only a save of THIS key connects; any other key change just redraws the state.
    if (change.saved !== setup.keyName) return void paintState();
    hasKey = true;
    await connect();
  });

  /** One step line: tone is 'run' (spinning), 'ok', 'bad' or 'wait'; `extra` are buttons beside it. */
  const step = (tone, words, ...extra) => {
    const li = el('li', 'fo-set-step');
    li.dataset['tone'] = tone;
    li.append(el('span', 'fo-set-stepmark'), el('span', 'fo-set-steptext', words), ...extra);
    said.append(li);
    return li;
  };
  const act = (label, fn) => {
    const b = el('button', 'fo-btn fo-btn-quiet', label);
    b.type = 'button';
    b.onclick = () => { b.disabled = true; void fn(); };
    return b;
  };

  /** Start the app's MCP with the saved key; then offer the restart its Copilot needs -- never restart by itself (owner, 2026-12-06). */
  const connect = async () => {
    said.replaceChildren();
    step('ok', 'Key saved');
    const going = step('run', `Connecting ${product}…`);
    let row = null;
    try {
      row = setup.mcpServer ? (await host.api('/api/mcp/start', { method: 'POST', body: JSON.stringify({ name: setup.mcpServer }) }))?.row ?? null : null;
    } catch (e) {
      going.remove();
      step('bad', `${product} MCP did not start: ${String((e && e.message) || e)}`, act('Try again', connect));
      return void paintState();
    }
    going.remove();
    if (row && row.status !== 'connected') {
      step('bad', /\b(401|403)\b/.test(row.reason ?? '')
        ? `${product} did not accept this key. Check it in your ${product} account and paste it again.`
        : `${product} MCP did not connect: ${row.reason ?? row.status}`, act('Try again', connect));
      return void paintState();
    }
    if (row) step('ok', `${product} MCP connected (${row.tools} tools)`);
    // Asked again: the one connection starts the bridge by itself (daemon.ts startSavedBridge).
    const running = await host.api('/api/status').then((s) => s?.copilotSetup?.bridge, () => setup.bridge);
    if (running) step('ok', `Done — ${product} is ready`);
    else offerRestart();
    void paintState();
  };

  /** The Copilot bridge reads the key at start: a restart starts it, on the owner's press only. */
  const offerRestart = () => {
    const li = step('wait', `Restart Senka to start ${product} Copilot`);
    const go = act('Restart now', () => restart(li, go, false));
    li.append(go);
  };
  const restart = async (li, btn, now) => {
    let before = null;
    try {
      before = (await host.api('/api/status'))?.restart?.bootedAt ?? null;
    } catch (e) {
      // Read before the restart is asked for: a failure here is never the restart itself.
      li.dataset['tone'] = 'bad';
      li.append(el('span', 'fo-set-stepwhy', `Senka's state could not be read: ${String((e && e.message) || e)}`));
      btn.disabled = false;
      return;
    }
    try {
      const rs = await host.api(`/api/restart${now ? '?now=1' : ''}`, { method: 'POST' });
      if (rs?.deferred) {
        // Waiting for running work: say for what, and let a second press cut through.
        li.dataset['tone'] = 'wait';
        li.querySelector('.fo-set-stepwhy')?.remove();
        li.append(el('span', 'fo-set-stepwhy', `Restart waits for: ${(rs.waitingFor ?? []).join(', ')}. It goes by itself when that ends.`));
        btn.textContent = 'Restart now anyway';
        btn.disabled = false;
        btn.onclick = () => { btn.disabled = true; void restart(li, btn, true); };
        await waitForBoot(li, btn, before);
        return;
      }
    } catch (e) {
      // The daemon going down mid-answer is the restart itself; anything else is said.
      if (!/fetch|network|Failed|ECONN/i.test(String((e && e.message) || e))) {
        li.dataset['tone'] = 'bad';
        li.append(el('span', 'fo-set-stepwhy', String((e && e.message) || e)));
        btn.disabled = false;
        return;
      }
    }
    btn.remove();
    li.dataset['tone'] = 'run';
    li.firstChild.nextSibling.textContent = 'Senka is restarting…';
    await waitForBoot(li, null, before);
  };
  /** Done only when /api/status answers from a NEW process (restart.bootedAt changed), never guessed. */
  const waitForBoot = async (li, btn, before) => {
    for (let i = 0; i < 300 && li.isConnected; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      let at = null;
      try {
        at = (await host.api('/api/status'))?.restart?.bootedAt ?? null;
      } catch {
        if (btn === null) li.firstChild.nextSibling.textContent = 'Senka is restarting…';
        continue;
      }
      if (at !== null && before !== null && at !== before) {
        btn?.remove();
        li.querySelector('.fo-set-stepwhy')?.remove();
        li.dataset['tone'] = 'ok';
        li.firstChild.nextSibling.textContent = 'Senka restarted';
        step('ok', `Done — ${product} Copilot starts now`);
        return;
      }
    }
    // Ten minutes and no new process: say so instead of spinning forever.
    if (li.isConnected && btn === null) {
      li.dataset['tone'] = 'bad';
      li.firstChild.nextSibling.textContent = 'Senka did not come back within 10 minutes — check the Daemon tab';
    }
  };
  void paintState();
  return box;
}

/**
 * Remove one stored key. `who` is what the owner calls it; `status` takes a
 * refusal, `msg` the outcome.
 */
function removeButton(host, name, who, status, msg) {
  const del = el('button', 'fo-btn fo-btn-quiet', 'Remove');
  del.type = 'button';
  del.title = `Remove the key saved here for ${who}`;
  del.onclick = async () => {
    del.disabled = true;
    try {
      const data = await host.api(`/api/keys?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      // The daemon refuses loudly when the store is unavailable. Swallowing
      // that made the row vanish and come straight back with no message, so
      // the only visible outcome was a flicker.
      if (data.ok !== true) {
        status.textContent = data.error ?? `Could not remove the key for ${who}.`;
        status.className = 'fo-set-help fo-err';
        del.disabled = false;
        return;
      }
      if (data.refreshError) {
        // Gone from disk, but the router did not rebuild, so the old key may
        // still be answering. Same rule as the save: never "done" when it is not.
        // NO redraw here: it would wipe this warning the moment it is written,
        // and the owner would believe the key is out of use.
        msg.textContent = `${who}: key removed, but it is STILL in use until the daemon restarts: ${data.refreshError}.`;
        msg.className = 'fo-set-help fo-err';
        del.remove();
        return;
      }
      msg.textContent =
        data.removed === false ? `${who}: there was no saved key to remove.` : `${who}: saved key removed.`;
      msg.className = 'fo-set-help';
      keysChanged();
    } catch (e) {
      status.textContent = String((e && e.message) || e);
      status.className = 'fo-set-help fo-err';
      del.disabled = false;
    }
  };
  return del;
}

/**
 * Things that are NOT settings, said out loud.
 *
 * A panel that simply omits them leaves the reader looking for a field that
 * does not exist. Naming the boundary is shorter than the search.
 */
function boundaries() {
  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'Not settings'));
  box.append(el('p', 'fo-set-note', 'Three things cannot be changed here, on purpose.'));

  const list = el('div', 'fo-set-boundaries');
  for (const [what, why] of [
    [
      'Reading an API key back',
      'A key goes in on the Accounts tab and never comes back out, not even partly. Keys kept in the vault ' +
        'reach the daemon by reference and are never shown here either.',
    ],
    [
      'The access token',
      'Shown as present or absent, and replaceable, never readable. Same reason.',
    ],
    [
      'Approving deletion in advance',
      'Running git cleanup unattended is a preference. Deleting files or database rows is not: a bad ' +
        'deploy is fixed by the next one, and deleted data is fixed by nothing.',
    ],
  ]) {
    const b = el('div', 'fo-set-boundary');
    b.append(el('strong', undefined, what));
    b.append(el('p', 'fo-set-help', why));
    list.append(b);
  }
  box.append(list);
  return box;
}

/**
 * Getting onto this daemon from a phone.
 *
 * The problem is small and real: a 43-character token typed on a phone
 * keyboard is how one ended up pasted into a chat window. A link that carries
 * it, copied in one press, removes the typing.
 *
 * The link is BUILT HERE, from an address the daemon reports and a token this
 * browser already holds. The daemon never returns the token in a status
 * payload -- that would write it into every log and proxy between here and
 * there, which is the boundary the rest of this system keeps.
 */
function reachSection(status) {
  const reach = status?.reach;
  if (reach === undefined) return null;

  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'Open on your phone'));

  const away = (reach.addresses ?? []).filter((a) => a.kind !== 'this machine');

  if (away.length === 0) {
    // Bound to loopback there is genuinely nothing to offer, and saying so
    // beats listing an address that would refuse the connection.
    box.append(
      el(
        'p',
        'fo-set-note',
        'This daemon listens on this machine only. Run scripts/enable-remote.ps1 to reach it from a phone.',
      ),
    );
    return box;
  }

  let token = '';
  try {
    token = localStorage.getItem('fo-token') ?? '';
  } catch {
    // A private window keeps nothing. The link still works; it just asks for
    // a token on arrival.
  }

  box.append(
    el(
      'p',
      'fo-set-note',
      reach.needsToken && token === ''
        ? 'This daemon needs a token and this browser has none, so the link will ask for one.'
        : 'Copy the link and open it on your phone. It carries the token, so nothing has to be typed.',
    ),
  );

  /**
   * The microphone, said next to the link it applies to.
   *
   * A browser grants microphone access only in a secure context, so over
   * plain http on a phone the button is refused before it can ask. That
   * refusal is silent: nothing appears and no error is raised, which is why
   * the reason belongs on screen rather than in a log.
   */
  if (reach.microphone !== undefined && reach.scheme !== 'https') {
    box.append(el('p', 'fo-set-help fo-set-warn', reach.microphone));
  }

  const scheme = reach.scheme ?? 'http';

  for (const a of away) {
    /**
     * Over HTTPS the link uses the certificate's NAME, not the address.
     *
     * A certificate is issued for a hostname. A browser sent to an IP instead
     * fails the name check and shows a warning page, which reads as a broken
     * daemon rather than as a wrong link.
     */
    const host = scheme === 'https' && reach.certDomain !== undefined ? reach.certDomain : a.host;
    const url = `${scheme}://${host}:${reach.port}/${token === '' ? '' : `?token=${encodeURIComponent(token)}`}`;

    const row = el('div', 'fo-reach');
    row.append(el('span', 'fo-reach-kind', a.kind));
    row.append(el('code', 'fo-reach-host', `${host}:${reach.port}`));

    const copy = el('button', 'fo-btn');
    copy.type = 'button';
    copy.textContent = 'Copy link';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = 'Copied';
      } catch {
        /**
         * The clipboard API is refused outside a secure context, which is
         * exactly where this daemon runs over plain http.
         *
         * The fallback shows the address WITHOUT the token. Putting the full
         * link in a visible field would defeat the rule this panel keeps:
         * a secret on screen is a secret in the next screenshot, and this one
         * is a working credential for a machine that runs commands.
         *
         * The address alone is still useful -- it is the part that is hard to
         * remember -- and the page it opens asks for the token itself.
         */
        copy.textContent = 'Copy failed';
        const field = el('input', 'fo-reach-url');
        field.value = `${scheme}://${host}:${reach.port}/`;
        field.readOnly = true;
        row.after(field);
        field.focus();
        field.select();

        const why = el(
          'p',
          'fo-set-help',
          'Your browser refused the clipboard. This address has no token in it: open it on the phone and paste the token there.',
        );
        field.after(why);
      }
      setTimeout(() => {
        copy.textContent = 'Copy link';
      }, 2000);
    };

    row.append(copy);
    box.append(row);
  }

  // Said plainly rather than left to be discovered: the link IS the
  // credential, and whoever holds it holds this daemon.
  box.append(
    el(
      'p',
      'fo-set-help',
      'That link contains your access token. Anyone who has it can use this daemon, which runs commands on this machine.',
    ),
  );

  return box;
}

/**
 * Which Senka this is, and the button to the newer one when GitHub has it.
 *
 * Until 2026-10-07 nothing said which version was running, so "what version do
 * you have" had no answer, and a newer one waited unseen until someone
 * remembered Senka-Setup.cmd. The daemon checks GitHub hourly (self-update.ts);
 * a state it cannot update from says WHY rather than hiding the line.
 */
function versionSection(v, host) {
  const row = el('div', 'fo-set-version');
  if (!v?.running) {
    row.append(el('p', 'fo-set-help', v?.checks ? 'Version: still being read.' : 'Version: not reported (this daemon was not started by a Senka launcher).'));
    return row;
  }
  const d = new Date(v.running.date);
  const when = Number.isNaN(d.getTime()) ? '' : ` · ${d.toLocaleDateString()}`;
  row.append(el('p', 'fo-set-help', `Version ${v.running.sha}${when}`));

  const said = (text, warn) => {
    row.querySelector('.fo-ver-said')?.remove();
    row.append(el('p', `fo-set-help fo-ver-said${warn ? ' fo-set-warn' : ''}`, text));
  };
  if (v.updating) {
    said(`Updating ${v.updating}. Senka restarts by itself when it is done and nothing is running.`);
    return row;
  }
  const u = v.update ?? { state: 'unchecked' };
  if (u.state === 'available') {
    const btn = el('button', 'fo-btn', `Update to ${u.latest.sha} (${u.behind} new)`);
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const data = await host.api('/api/update', { method: 'POST' });
        btn.remove();
        said(data.message ?? 'Updating.');
      } catch (e) {
        // The daemon's own words: "nothing to update: ..." or why it refused.
        said(e instanceof Error ? e.message : String(e), true);
        btn.disabled = false;
      }
    });
    row.append(btn);
  } else if (u.state === 'installed') {
    said(`Installed ${u.installed?.sha ?? 'the update'}; Senka restarts onto it as soon as nothing is running. Close and reopen the Senka window afterwards, so the window itself is new too.`);
  } else if (u.state === 'current') {
    said('Up to date with GitHub.');
  } else if (u.state === 'not-applicable') {
    said(`No updates offered here: ${u.reason}.`);
  } else if (u.state === 'error') {
    said(`Could not check for updates: ${u.error}`, true);
  } else {
    said('Checking GitHub for a newer version.');
  }
  return row;
}

/** Key state and cost, read from the daemon rather than stored here. */
function daemonFacts(status, host) {
  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'This daemon'));
  box.append(versionSection(status?.version, host));

  const keys = el('div', 'fo-set-keylist');
  for (const p of status?.all ?? []) {
    const chip = el('span', 'fo-set-key');
    chip.dataset['ok'] = p.state === 'ready' ? 'yes' : 'no';
    chip.textContent = p.state === 'ready' ? p.id : `${p.id} — ${p.why || 'no key'}`;
    if (p.state === 'ready') chip.dataset['i'] = 'check';
    chip.title = p.state === 'ready' ? `${p.label} (${p.model})` : p.why;
    keys.append(chip);
  }
  box.append(keys);

  const facts = [];
  // Tokens, not dollars (owner, 2026-10-01).
  const runTokens = (Number(status?.cost?.total?.input) || 0) + (Number(status?.cost?.total?.output) || 0);
  if (runTokens > 0) facts.push(`used this run: ${shortTokens(runTokens)} tokens`);
  if (status?.mcp?.tools) facts.push(`${status.mcp.tools} MCP tools`);
  if (status?.storage) {
    facts.push(
      `${status.storage.sessions} sessions, ${(status.storage.bytes / 1_000_000).toFixed(1)} MB`,
    );
  }
  // Not a bare 'unavailable': the reason names what to set. The microphone is
  // HIDDEN when dictation is off (app.js), so an unexplained absence is the one
  // failure this line exists to prevent (2026-09-26).
  if (status?.voice) facts.push(status.voice.available ? 'dictation available' : `dictation unavailable: ${status.voice.why ?? 'reason not reported'}`);
  if (facts.length > 0) box.append(el('p', 'fo-set-help', facts.join(' · ')));

  return box;
}

/** 950 · 4.2k · 1.3M, the same way the work card writes a token count. */
function shortTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k`;
  return `${(v / 1_000_000).toFixed(v < 10_000_000 ? 2 : 1)}M`;
}

/**
 * Shares for exactly `ids`, as whole percents summing to 100.
 *
 * An id with no stored share is 0; a stored id no longer in the daemon is
 * dropped. When nothing adds up to anything (balancing off, or every listed
 * provider at 0) the split is even, remainder to the first -- the bar always
 * has something to drag.
 */
function balanceShares(ids, stored) {
  const out = {};
  let sum = 0;
  for (const id of ids) {
    const v = Number(stored?.[id]);
    out[id] = Number.isInteger(v) && v >= 0 && v <= 100 ? v : 0;
    sum += out[id];
  }
  if (ids.length === 0) return out;
  if (sum === 0) {
    const each = Math.floor(100 / ids.length);
    ids.forEach((id, i) => (out[id] = each + (i === 0 ? 100 - each * ids.length : 0)));
    return out;
  }
  if (sum !== 100) {
    // A provider was removed since the shares were saved. Scaled to 100 here
    // for display only; nothing is saved until the owner drags.
    let left = 100;
    ids.forEach((id, i) => {
      out[id] = i === ids.length - 1 ? left : Math.round((out[id] * 100) / sum);
      left -= out[id];
    });
    if (out[ids[ids.length - 1]] < 0) return balanceShares(ids, {});
  }
  return out;
}

/** Where the handles sit, in percent: one between each pair of neighbours. */
function balanceHandles(ids, shares) {
  const at = [];
  let run = 0;
  for (let i = 0; i < ids.length - 1; i++) {
    run += shares[ids[i]];
    at.push(run);
  }
  return at;
}

/**
 * Handle `i` (between ids[i] and ids[i+1]) moved to `pct`.
 *
 * Only those two neighbours change, so dragging one boundary never disturbs
 * the rest of the bar; the handle is clamped to their combined span.
 */
function balanceDrag(ids, shares, i, pct) {
  const start = ids.slice(0, i).reduce((n, id) => n + shares[id], 0);
  const pair = shares[ids[i]] + shares[ids[i + 1]];
  const pos = Math.min(start + pair, Math.max(start, Math.round(Number(pct) || 0)));
  return { ...shares, [ids[i]]: pos - start, [ids[i + 1]]: pair - (pos - start) };
}

/**
 * The splitter: how auto mode should spread work across the providers.
 *
 * The owner pays for providers by subscription, of very different sizes, so
 * auto mode should spend them in proportion -- e.g. Claude 70%, the rest 30%.
 * The daemon then sends each auto turn to whichever provider is furthest below
 * its share of the last seven days' tokens (balance.ts). The second bar is
 * what actually happened, in the same colours, so the two can be compared at
 * a glance.
 *
 * Saved when a drag ends, never mid-drag. Off means auto goes back to the
 * fixed order (Claude first).
 */
function balanceSection(host, status) {
  const box = el('div', 'fo-set-group fo-bal');
  box.append(el('h3', 'fo-set-title', 'Balance across models'));
  box.append(
    el(
      'p',
      'fo-set-note',
      'In auto mode, each turn goes to the model furthest below its share of the last 7 days of tokens. ' +
        'Drag the lines between colours to set the shares. A model at 0% is never picked by auto, ' +
        'but you can still choose it by hand. Claude counts cache reads as input, so its numbers run high.',
    ),
  );

  const ids = (status?.all ?? []).map((p) => p.id);
  const down = new Set((status?.all ?? []).filter((p) => p.state !== 'ready').map((p) => p.id));
  if (ids.length < 2) {
    box.append(el('p', 'fo-set-help', ids.length === 0 ? 'No models in the daemon.' : 'Only one model in the daemon -- nothing to balance.'));
    return box;
  }

  const toggleRow = el('div', 'fo-set-row');
  const toggleHead = el('div', 'fo-set-head');
  toggleHead.append(el('label', 'fo-set-label', 'Balance auto mode by these shares'));
  const toggle = el('button', 'fo-toggle');
  toggle.type = 'button';
  toggleHead.append(toggle);
  toggleRow.append(toggleHead);
  box.append(toggleRow);

  box.append(el('div', 'fo-bal-caption', 'Target'));
  const bar = el('div', 'fo-bal-bar');
  box.append(bar);
  box.append(el('div', 'fo-bal-caption', 'Actual, last 7 days'));
  const actual = el('div', 'fo-bal-bar fo-bal-actual');
  box.append(actual);
  const legend = el('div', 'fo-bal-legend');
  box.append(legend);
  const msg = el('p', 'fo-set-help');
  box.append(msg);

  let shares = balanceShares(ids, {});
  let on = false;
  let used = {};

  const colour = (i) => `var(--fo-bal-${(i % 6) + 1})`;

  // Built once and only restyled afterwards: a handle rebuilt mid-drag would
  // lose its pointer capture and the drag would stop under the finger.
  const track = el('div', 'fo-bal-track');
  bar.append(track);
  const segs = ids.map((id, i) => {
    const seg = el('div', 'fo-bal-seg');
    seg.style.background = colour(i);
    if (down.has(id)) seg.classList.add('fo-bal-down');
    track.append(seg);
    return seg;
  });
  const handles = ids.slice(0, -1).map((_, i) => {
    const h = el('div', 'fo-bal-handle');
    h.tabIndex = 0;
    h.setAttribute('role', 'slider');
    h.setAttribute('aria-label', `Between ${ids[i]} and ${ids[i + 1]}`);
    h.setAttribute('aria-valuemin', '0');
    h.setAttribute('aria-valuemax', '100');
    h.onpointerdown = (ev) => {
      ev.preventDefault();
      if (!ready) return;
      h.setPointerCapture?.(ev.pointerId);
      const rect = bar.getBoundingClientRect();
      // A model at 0% puts two handles on the same spot, and only the top one
      // can be grabbed -- which may be the one that cannot move that way. So
      // among handles stacked here, the first move picks: left takes the
      // leftmost, right the rightmost.
      const at = balanceHandles(ids, shares);
      const stack = at.map((p, j) => j).filter((j) => at[j] === at[i]);
      let k = null;
      h.onpointermove = (mv) => {
        const pct = ((mv.clientX - rect.left) / rect.width) * 100;
        if (k === null) {
          if (Math.abs(pct - at[i]) < 0.5) return;
          k = pct < at[i] ? Math.min(...stack) : Math.max(...stack);
        }
        shares = balanceDrag(ids, shares, k, pct);
        on = true;
        paint();
      };
      h.onpointerup = h.onpointercancel = () => {
        h.onpointermove = null;
        h.onpointerup = h.onpointercancel = null;
        // A click that never moved saves nothing -- while Off, saving would
        // switch balancing on with shares nobody chose.
        if (k !== null) void store(shares);
      };
    };
    h.onkeydown = (ev) => {
      const step = ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowRight' ? 1 : 0;
      if (step === 0 || !ready) return;
      ev.preventDefault();
      shares = balanceDrag(ids, shares, i, balanceHandles(ids, shares)[i] + step);
      on = true;
      paint();
      // One save after the keys stop, not one per press.
      clearTimeout(keyTimer);
      keyTimer = setTimeout(() => void store(shares), 300);
    };
    bar.append(h);
    return h;
  });

  const paint = () => {
    // The same On/Off button every other toggle in Settings uses.
    toggle.dataset['on'] = on ? 'yes' : 'no';
    toggle.textContent = on ? 'On' : 'Off';
    toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
    box.classList.toggle('fo-bal-off', !on);

    ids.forEach((id, i) => {
      const seg = segs[i];
      seg.style.flexBasis = `${shares[id]}%`;
      // No padding at 0%: the padding alone would draw a sliver of colour
      // for a model auto mode will never pick.
      seg.style.padding = shares[id] === 0 ? '0' : '';
      seg.title = `${id}: ${shares[id]}%${down.has(id) ? ' (not available right now)' : ''}`;
      seg.textContent = shares[id] >= 8 ? `${id} ${shares[id]}%` : '';
    });
    balanceHandles(ids, shares).forEach((pct, i) => {
      handles[i].style.left = `${pct}%`;
      handles[i].setAttribute('aria-valuenow', String(pct));
    });

    actual.replaceChildren();
    const total = ids.reduce((n, id) => n + (Number(used[id]) || 0), 0);
    if (total === 0) {
      actual.append(el('div', 'fo-bal-empty', 'No tokens used in the last 7 days yet.'));
    } else {
      ids.forEach((id, i) => {
        const n = Number(used[id]) || 0;
        if (n === 0) return;
        const seg = el('div', 'fo-bal-seg');
        const pct = Math.round((n * 100) / total);
        seg.style.flexBasis = `${(n * 100) / total}%`;
        seg.style.background = colour(i);
        seg.title = `${id}: ${n.toLocaleString()} tokens (${pct}%)`;
        if (pct >= 8) seg.textContent = `${pct}%`;
        actual.append(seg);
      });
    }

    legend.replaceChildren();
    ids.forEach((id, i) => {
      const item = el('span', 'fo-bal-key');
      const dot = el('span', 'fo-bal-dot');
      dot.style.background = colour(i);
      item.append(dot, el('span', undefined, `${id} ${shares[id]}% · ${shortTokens(Number(used[id]) || 0)} tok${down.has(id) ? ' · down' : ''}`));
      legend.append(item);
    });
  };

  const say = (text, warn) => {
    msg.textContent = text;
    msg.className = warn ? 'fo-set-help fo-ship-warn' : 'fo-set-help';
  };

  /** Take the daemon's answer as the truth, and say anything wrong with it. */
  const adopt = (data) => {
    if (data?.used && typeof data.used === 'object') used = data.used;
    const stored = data?.shares && typeof data.shares === 'object' ? data.shares : {};
    on = Object.keys(stored).length > 0;
    if (on) shares = balanceShares(ids, stored);
    if (data?.problemKind === 'write') {
      say(`In force now, but NOT saved -- it will be lost when the daemon restarts: ${data.problem}`, true);
    } else if (data?.problemKind === 'load') {
      say(`The saved balance could not be used, so auto mode uses the plain order until you save new shares: ${data.problem}`, true);
    } else if (on && !ids.some((id) => (Number(stored[id]) || 0) > 0)) {
      // The daemon has shares, but for no model it has now: pickBalanced finds
      // no candidate and auto falls back to the plain order.
      say('The saved shares name no model this daemon has, so auto mode uses the plain order. Drag to set new ones.', true);
    } else {
      say('', false);
    }
    return data?.problemKind == null;
  };

  // Answers can come back out of order; only the newest request's is drawn,
  // so an older reply cannot put stale shares on screen under "Saved".
  let seq = 0;
  let keyTimer = null;
  const store = async (next) => {
    const mine = ++seq;
    say('Saving…', false);
    let data;
    try {
      data = await host.api('/api/balance', { method: 'PUT', body: JSON.stringify({ shares: next }) });
    } catch (e) {
      if (mine === seq) say(`Not saved: ${e instanceof Error ? e.message : String(e)}`, true);
      return;
    }
    if (mine !== seq) return;
    const clean = adopt(data);
    if (clean && data?.ok === true) say(on ? 'Saved -- auto mode follows these shares.' : 'Off -- auto mode goes back to Claude first.', false);
    else if (clean) say('The daemon did not confirm the save.', true);
    paint();
  };

  toggle.onclick = () => {
    if (!ready) return;
    on = !on;
    paint();
    void store(on ? shares : {});
  };

  // Nothing can be changed until the daemon's real shares are on screen: a
  // drag over the placeholder even split would replace the owner's 70/30
  // with values nobody chose.
  let ready = false;
  toggle.disabled = true;
  box.classList.add('fo-bal-unknown');
  paint();
  const load = async () => {
    let data;
    try {
      data = await host.api('/api/balance');
    } catch (e) {
      say(`Could not read the balance, so it cannot be changed right now: ${e instanceof Error ? e.message : String(e)}`, true);
      return;
    }
    ready = true;
    toggle.disabled = false;
    box.classList.remove('fo-bal-unknown');
    adopt(data);
    paint();
  };
  void load();
  return box;
}

/**
 * The Team tab: sign in to the team account, and see what the team spends.
 *
 * Every state is drawn from the daemon's answer (`cloud` in each response),
 * never from what this panel last did -- a sign-in that the daemon failed to
 * save must not look signed in here.
 *
 * What the numbers are: each member's own Senka reports the tokens of every
 * turn it priced. Only counts leave a machine. Said on the screen, because a
 * table of figures reads as a bill unless it says where they come from.
 */
function teamSection(host, openSession, part = 'team', recovery) {
  // part 'skills' is the Skills tab: the same sign-in and team, only the
  // team's skills drawn, and signing in is left to the Team tab.
  const skillsTab = part === 'skills';
  const box = el('div', 'fo-set-group');
  const note = skillsTab
    ? 'SKILL.md files shared with your team. Every member gets the published ones as skills; a skill of your own ' +
      'with the same name wins. The owner and admins publish and unpublish.'
    : 'Sign in with your team account. Your Senka keeps using your own keys and subscriptions; ' +
      'it only reports how many tokens each turn used, never prompts, code or files -- unless you explicitly ' +
      'share a session, in which case a redacted, size-capped transcript is stored for the named teammate ' +
      'until it expires or you revoke it.';
  const body = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');
  /**
   * The Team tab is two folds, one open at a time (native <details name>, as
   * the Accounts tab): the team itself, and its usage (owner, 2026-10-27).
   * The team's explanation is behind the (?) in the first fold's head. The
   * message line sits under both folds, so a button in either is answered
   * where it can be seen. The Skills tab keeps its heading and note.
   */
  const usage = el('div', 'fo-set-sub');
  // The team's MCP servers, a fold of their own beside Team (owner, 2026-11-26).
  const tools = el('div', 'fo-set-sub');
  const fold = (label, open) => {
    const d = accordionFold('fo-set-team', label, open);
    d.append(el('div', 'fo-set-group'));
    return d;
  };
  const teamFold = skillsTab ? null : fold('Team', true);
  const toolsFold = skillsTab ? null : fold('Shared tools', false);
  const usageFold = skillsTab ? null : fold('Team usage', false);
  if (skillsTab) {
    box.append(el('h3', 'fo-set-title', 'Skills'), el('p', 'fo-set-note', note), body, msg);
  } else {
    teamFold.firstChild.append(tip(note));
    teamFold.lastChild.append(body);
    toolsFold.lastChild.append(tools);
    usageFold.lastChild.append(usage);
    box.append(teamFold, toolsFold, usageFold, msg);
    // A click elsewhere, or Escape, closes an open pop-up, role menu or (?) text.
    const onAway = (e) => {
      if (!box.isConnected) {
        document.removeEventListener('pointerdown', onAway, true);
        document.removeEventListener('keydown', onAway, true);
        return;
      }
      if (e.type === 'keydown' && e.key !== 'Escape') return;
      const away = (n) => e.type === 'keydown' || !n.contains(e.target);
      for (const d of box.querySelectorAll('details.fo-acc-confirm[open]')) if (away(d)) d.open = false;
      for (const t of box.querySelectorAll('.fo-tip[data-open]')) if (away(t)) delete t.dataset['open'];
    };
    document.addEventListener('pointerdown', onAway, true);
    document.addEventListener('keydown', onAway, true);
  }

  let cloud = null;
  let teams = null;
  let teamsError = null;
  /** Teams this email is invited to; GET /api/cloud answers it beside `teams`, not inside `cloud`. */
  let emailInvited = [];
  /** Team tab, signed in: the status the rail's link card draws from, so both say the same. */
  let link = null;
  let days = 30;
  /** "Members (N)" at the right of the team row: drawHeader draws it, drawMembers fills it. */
  let membersCount = null;

  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };

  const input = (placeholder) => {
    const i = el('input', 'fo-set-text fo-set-grow');
    i.type = 'text';
    i.placeholder = placeholder;
    return i;
  };
  const button = (label, onClick) => {
    const b = el('button', 'fo-btn', label);
    b.type = 'button';
    b.onclick = async () => {
      b.disabled = true;
      // The button says it is working, so a slow call does not read as a dead click.
      const busy = `${b.textContent}…`;
      const before = b.textContent;
      b.textContent = busy;
      try {
        await onClick();
      } catch (e) {
        say(String((e && e.message) || e), true);
      } finally {
        b.disabled = false;
        if (b.textContent === busy) b.textContent = before; // onClick may have relabelled it
      }
    };
    return b;
  };
  const row = (...kids) => {
    const r = el('div', 'fo-set-keyform');
    r.append(...kids);
    return r;
  };
  /** A framed section's first line: its name, and the (?) that explains it. */
  const boxHead = (name, text) => {
    const h = el('div', 'fo-set-boxhead');
    h.append(el('span', 'fo-set-keyname', name), tip(text));
    return h;
  };
  /**
   * Signs THIS computer out (cloud.ts signOut asks the cloud for scope=local);
   * the person's other computers stay signed in. One button, drawn in your
   * own row of the member list and on the no-team screen.
   */
  const signOutButton = () =>
    button('Sign out', async () => {
      await adopt(host.api('/api/cloud/sign-out', postInit()));
      keysChanged(); // the app's key went with the sign-in: the rail's tick goes now
      say('Signed out on this computer; your other computers stay signed in. This Senka is disconnected and no longer reports usage.');
      await refresh();
    });

  /**
   * Adopt the daemon's view of the cloud from one answer.
   *
   * Every call site passes `host.api(...)` itself, with its path in place, so
   * client.test.ts can count the paths this file names against its calls.
   */
  async function adopt(pending) {
    const data = await pending;
    if (data.cloud) {
      if (recovery && cloud === null) recovery.rememberUser(data.cloud.recoveryUserId ?? data.cloud.userId);
      cloud = data.cloud;
    }
    if (data.ok !== true) throw new Error(data.error ?? 'the daemon did not do that');
    return data;
  }
  const postInit = (payload) => ({ method: 'POST', body: JSON.stringify(payload ?? {}) });

  async function refresh() {
    const data = await adopt(host.api('/api/cloud'));
    teams = data.teams ?? null;
    teamsError = data.teamsError ?? null;
    emailInvited = Array.isArray(data.emailInvitedTeams) ? data.emailInvitedTeams : [];
    link = skillsTab || cloud?.signedIn !== true ? null : await host.api('/api/status').catch(() => null);
    await draw();
  }

  function drawConfig() {
    body.append(el('p', 'fo-set-help', 'No team cloud is set up on this Senka yet. Paste the project URL and publishable key.'));
    const url = input('https://….supabase.co');
    const key = input('Publishable key (sb_publishable_… or anon key)');
    body.append(row(url), row(key, button('Save', async () => {
      await adopt(host.api('/api/cloud/config', { method: 'PUT', body: JSON.stringify({ url: url.value, key: key.value }) }));
      say('Saved.');
      await refresh();
    })));
  }

  /**
   * Not signed in: the app's one connection and nothing else (owner,
   * 2026-12-28 -- the passkey, Senka's own email code and the password are
   * gone, and the daemon refuses their routes). The daemon signs in to ONE
   * Senka Cloud account for that email (cloud.ts adoptSession), then this
   * screen redraws from its answer. The SAME form the rail's link card draws.
   */
  function drawSignIn() {
    const apps = Array.isArray(cloud && cloud.signInApps) ? cloud.signInApps : [];
    if (apps.length === 0) body.append(el('p', 'fo-set-help fo-err', 'This Senka names no app account to sign in with (config/sign-in.json), so nobody can sign in here.'));
    for (const a of apps) {
      body.append(
        boxHead(`Connect ${a.label}`, `One sign-in with your ${a.label} email connects everything that account carries: this Senka account, your team if that email is on one, ${a.label} on this computer and the chat.`),
        appConnectForm(host, {
          app: a,
          onDone: async (data) => {
            await adopt(Promise.resolve(data));
            if (recovery) {
              await recovery.verify();
              recovery = undefined;
            }
            say('Signed in.');
            await refresh();
            keysChanged(); // the rail's tick follows now (app.js), not at its next poll
            if (data.connected?.key === 'saved') {
              say(`Signed in, and ${a.label} is connected to this computer.`);
            }
          },
        }),
      );
    }
  }

  /** Signed in: the app's connection above the team, the rail's own tick or the same form. */
  function drawAppLink() {
    const row = el('div');
    body.append(row);
    const paint = () => {
      const setup = link?.copilotSetup;
      const product = link?.copilotProduct ?? setup?.signInApp?.label;
      const ready = !setup?.chat || (setup.chat === 'ready' && (!globalThis.senkaWindow || globalThis.senkaWindow.chat?.ready));
      if (link?.copilotLink?.state === 'up' && setup?.mine !== false && ready) row.replaceChildren(appConnectedMark(product));
      else if (setup?.signInApp && (setup.mine === false || setup.chat === 'reconnect')) {
        if (!row.querySelector('.fo-connect')) row.replaceChildren(appConnectForm(host, { app: setup.signInApp, onDone: async () => { keysChanged(); await refresh(); } }));
      } else if (setup?.chat === 'checking') row.replaceChildren(el('p', 'fo-set-help', 'Checking chat with this account…'));
      else row.replaceChildren(el('p', 'fo-set-help', link?.copilotLink?.why || 'Waiting for the connection…'));
    };
    paint();
    const update = (e) => {
      if (!row.isConnected) return document.removeEventListener('senka:app-link', update);
      link = e.detail;
      paint();
    };
    document.addEventListener('senka:app-link', update);
  }

  function drawNoTeam() {
    // If this email has a pending email-bound invite, offer to accept it
    // first. Accepting makes a full member at once (accept_email_invite has
    // no approval step -- measured 2026-10-22), so nothing promises one.
    // Until 2026-10-22 this read the list from `cloud` (c.status()), which never carries it: Join never showed.
    const invited = emailInvited;
    if (invited.length > 0) {
      body.append(el('p', 'fo-set-help', `You have been invited to a team as ${cloud.email ?? 'this email'}. Press Join team — no code needed.`));
      for (const t of invited) {
        const you = input('Your name, as the team sees it');
        body.append(row(el('span', 'fo-set-keyname', t.name), you, button('Join team', async () => {
          await adopt(host.api('/api/cloud/email-invites/accept', postInit({ displayName: you.value })));
          say('Joined the team.');
          await refresh();
        })));
      }
    } else {
      // Joining by email, said with the address it works for: an invite to
      // THIS email makes "Join team" appear here, no code (owner, 2026-10-22).
      const mine = cloud.email ?? 'your email';
      body.append(el('p', 'fo-set-help', 'You are not on a team yet, so Senka works locally on this computer, with your own subscriptions, and sends the team server nothing. Join a team one of these two ways:'));
      const you = input('Your name, as the team sees it');
      body.append(row(you));
      // Two plain choices, each in its own framed box (owner, 2026-12-06: the code field was not seen).
      const byEmail = el('div', 'fo-set-keylist fo-set-await');
      byEmail.append(
        el('p', 'fo-set-keyname', 'Join by email'),
        el('p', 'fo-set-help', `Ask the team owner to invite ${mine} (Settings → Team → Invite by email), then press Check for an invite.`),
        row(button('Check for an invite', async () => {
          await refresh();
          if (emailInvited.length === 0) say(`No invite for ${mine} yet.`);
        })),
      );
      const byCode = el('div', 'fo-set-keylist fo-set-await');
      const code = input('Paste the invite code here');
      byCode.append(
        el('p', 'fo-set-keyname', 'Or join with an invite code'),
        row(code, button('Join', async () => {
          await adopt(host.api('/api/cloud/join', postInit({ code: code.value, displayName: you.value })));
          say('Joined.');
          await refresh();
        })),
      );
      body.append(byEmail, byCode);
      // Making a team is the rare way: folded under a button.
      const makeBox = el('div', 'fo-set-keylist');
      makeBox.hidden = true;
      const name = input('New team name');
      makeBox.append(row(name, button('Create team', async () => {
        await adopt(host.api('/api/cloud/team', postInit({ name: name.value, displayName: you.value })));
        say('Team created. You are its owner.');
        await refresh();
      })));
      const makeToggle = button('Create a new team instead', async () => {
        makeBox.hidden = !makeBox.hidden;
        if (!makeBox.hidden) name.focus();
      });
      body.append(row(makeToggle), makeBox);
    }
    // Signed in, on no team: still a way out of this account on this computer.
    const me = el('div', 'fo-set-keyrow fo-set-me');
    me.append(el('span', 'fo-set-keydate', `Signed in as ${cloud.email ?? 'an account without an email'}`));
    me.append(signOutButton());
    body.append(me);
  }

  async function drawPendingInvites(team) {
    const data = await adopt(host.api('/api/cloud/email-invites'));
    const invites = data.invites ?? [];
    if (invites.length === 0) return;
    const wrap = el('div', 'fo-set-keylist');
    wrap.append(el('span', 'fo-set-keyname', `Pending email invites (${invites.length})`));
    for (const i of invites) {
      const r = el('div', 'fo-set-keyrow');
      r.append(el('span', 'fo-set-keyname', i.email));
      r.append(el('span', 'fo-set-keydate', `${i.role} · invited ${new Date(i.created_at).toLocaleString()} · not joined yet`));
      // No Approve: on an unused invite it marks it used, and the person can
      // then never join (measured 2026-10-22). Joining needs no approval.
      r.append(button('Reject', async () => {
        if (!confirm(`Reject the invite for ${i.email}? They will not be added to the team.`)) return;
        await adopt(host.api('/api/cloud/email-invites/resolve', postInit({ inviteId: i.id, status: 'rejected' })));
        say('Rejected.');
        await draw();
      }));
      wrap.append(r);
    }
    body.append(wrap);
  }

  /**
   * The top line: the team, and which one this Senka reports to when the
   * person is on several. Your role, your email and Sign out are in YOUR row
   * of the member list right under it (owner, 2026-10-19), not here.
   */
  function drawHeader(team) {
    const head = el('div', 'fo-set-keyrow');
    head.append(el('span', 'fo-set-keyname', team.name));
    if ((teams ?? []).length > 1) {
      const pick = el('select', 'fo-set-select');
      for (const t of teams) {
        const o = el('option', undefined, `${t.name} (${t.role})`);
        o.value = t.id;
        if (t.id === cloud.teamId) o.selected = true;
        pick.append(o);
      }
      pick.onchange = async () => {
        try {
          await adopt(host.api('/api/cloud/select', postInit({ teamId: pick.value })));
          await refresh();
        } catch (e) {
          say(String((e && e.message) || e), true);
        }
      };
      head.append(el('span', 'fo-set-help', 'Reporting to'), pick);
    }
    // "Members (N)" at the far right; the count is drawMembers's to fill.
    membersCount = el('span', 'fo-set-keydate fo-set-keyfar', 'Members');
    head.append(membersCount);
    body.append(head);
    if (cloud.lastError) body.append(el('p', 'fo-set-help fo-err', cloud.lastError));
    // Everything about the cloud worker, the job board, results and cloud
    // schedules is on the Cloud tab (cloudSection), not here.
  }

  /**
   * Server access in one member's row (plan: docs/PLAN-team-access.md, part 3,
   * like the Stvorio Team tab: a member's row -> ticks only the owner sees).
   *
   * `hub` is the daemon's /api/cloud/hub/policies answer. Only the team OWNER
   * (decision D2) gets "Edit access", in every row, which opens: "Server models"
   * (off = none), one tick per seat when there are seats, one per model from
   * the shared list (hub-access.ts, the same ids the hub checks). An admin sees
   * every row's state, read-only; a member only their own. The rule itself is the database's
   * (set_hub_policy): a hidden button is only how it looks.
   *
   * The summary sits in `left` behind a mark, so the member stays one compact
   * row; "Edit access" sits in `actions` on the far right and opens a pop-up
   * under itself (owner, 2026-10-27), the Accounts tab's two-step idiom.
   */
  function hubAccessFor(left, actions, m, isSelf, hub, who) {
    if (!hub || hub.available !== true) return;
    // The owner grants a provider, not a model (hub-access.ts providerGranted):
    // a ticked company covers every model it has, new ones included.
    const providers = [];
    for (const mod of hub.models || []) {
      let pr = providers.find((x) => x.id === mod.provider);
      if (!pr) providers.push((pr = { id: mod.provider, label: mod.providerLabel, ids: [] }));
      pr.ids.push(mod.id);
    }
    const grantedIn = (models) => providers.filter((pr) => pr.ids.some((id) => models.includes(id)));
    const modelsText = (models) => (models === null || models === undefined ? 'all providers' : grantedIn(models).map((pr) => pr.label).join(', '));
    const summary = (p) => {
      if (!p || p.server_access !== 'seats') return 'Server models: off';
      const seatIds = p.seats || [];
      const seatNames = (hub.seats || []).filter((s) => seatIds.includes(s.id)).map((s) => s.label);
      const models = modelsText(p.models);
      return `Server: ${[...seatNames, models].join(', ')}${shareText(p.budget_week_pct, p.budget_5h_pct, m.user_id)}`;
    };
    // A member's share of each limit (hub-budget.ts), and -- for the owner,
    // from the hub's ledger -- how much of it each subscription already took.
    function shareText(weekPct, fivePct, userId) {
      const used = (key) => {
        const pools = hub.budgets || {};
        const parts = [];
        for (const [pool, name] of [['claude', 'Claude'], ['codex', 'Codex'], ['kimi', 'Kimi']]) {
          const w = pools[pool] && pools[pool].people && pools[pool].people[userId] && pools[pool].people[userId][key];
          if (w && w.usedPercent > 0) parts.push(`${name} ${w.usedPercent}`);
        }
        return parts.length > 0 ? ` (used: ${parts.join(', ')})` : '';
      };
      const out = [];
      if (weekPct != null) out.push(`weekly ${Number(weekPct)}%${used('seven_day')}`);
      if (fivePct != null) out.push(`5 hours ${Number(fivePct)}%${used('five_hour')}`);
      return out.length > 0 ? ` · share: ${out.join(', ')}` : '';
    }
    const mark = (text) => tip(text, 'server', 'Server models');
    if (!hub.policies) {
      // A member: their own state only; nobody else's is sent to them.
      if (!isSelf) return;
      if (hub.mineError) {
        left.append(el('span', 'fo-set-help fo-err', hub.mineError));
        return;
      }
      const mine = hub.mine;
      const asRow = mine ? { server_access: mine.serverAccess, seats: (mine.seats || []).map((s) => s.id), models: mine.models } : null;
      const seatLabels = mine ? (mine.seats || []).map((s) => s.label) : [];
      const text = asRow && asRow.server_access === 'seats'
        ? `Server: ${[...seatLabels, modelsText(asRow.models)].join(', ')}${shareText(mine.budgetWeekPct, mine.budget5hPct, null)}`
        : 'Server models: off for your account (set by your team owner)';
      left.append(mark(text));
      return;
    }
    const p = (hub.policies || []).find((x) => x.user_id === m.user_id) || { server_access: 'none', seats: [], models: null };
    left.append(mark(summary(p)));
    // An admin reads; only the owner edits (the database refuses anyone else).
    if (!hub.canEdit) return;

    const edit = el('details', 'fo-acc-confirm');
    edit.append(el('summary', 'fo-btn', 'Edit access'));
    const panel = el('div', 'fo-acc-pop fo-hub-access');
    const tick = (label, checked) => {
      const l = el('label', 'fo-set-check');
      const c = document.createElement('input');
      c.type = 'checkbox';
      c.checked = checked;
      l.append(c, document.createTextNode(' ' + label));
      return { l, c };
    };
    // Everything in ONE wrapped grid: master switch, seats and models all in
    // the same repeating columns, so the pop-up is two-three tidy lines instead
    // of one long vertical list.
    const inner = el('div', 'fo-hub-ticks');
    const master = tick('Server models', p.server_access === 'seats');
    master.l.classList.add('fo-hub-master');
    inner.append(master.l);
    const seatTicks = [];
    if ((hub.seats || []).length > 0) {
      for (const s of hub.seats) {
        const t = tick(`${s.label} (${s.provider}${s.status !== 'ready' ? `, ${s.status}` : ''})`, (p.seats || []).includes(s.id));
        t.c.dataset['seat'] = s.id;
        seatTicks.push(t.c);
        inner.append(t.l);
      }
    }
    const modelTicks = [];
    for (const pr of providers) {
      const on = p.models === null || p.models === undefined ? p.server_access === 'seats' : grantedIn(p.models).includes(pr);
      const t = tick(pr.label, on);
      t.c.dataset['models'] = pr.ids.join(' ');
      modelTicks.push(t.c);
      inner.append(t.l);
    }
    panel.append(inner);
    // Share of each subscription limit, in percent; empty = no limit (hub-budget.ts).
    const pct = (label, value) => {
      const box = input('no limit');
      box.type = 'number';
      box.min = '1';
      box.max = '100';
      box.value = value != null ? String(Number(value)) : '';
      const l = el('label', 'fo-set-check');
      l.append(document.createTextNode(label + ' '), box);
      return { l, box };
    };
    const weekly = pct('Weekly share %', p.budget_week_pct);
    const fiveHours = pct('5-hour share %', p.budget_5h_pct);
    panel.append(row(weekly.l, fiveHours.l));
    const sync = () => {
      for (const c of [...seatTicks, ...modelTicks, weekly.box, fiveHours.box]) c.disabled = !master.c.checked;
    };
    master.c.onchange = sync;
    sync();
    const note = el('p', 'fo-set-help');
    const save = button('Save', async () => {
      const on = master.c.checked;
      // Every model of a ticked provider is saved, so the grant survives one id leaving the list.
      const models = modelTicks.filter((c) => c.checked).flatMap((c) => c.dataset['models'].split(' '));
      if (on && models.length === 0) {
        note.textContent = 'Pick at least one provider, or turn Server models off.';
        note.className = 'fo-set-help fo-err';
        return;
      }
      const res = await adopt(host.api('/api/cloud/hub/policies', postInit({
        userId: m.user_id,
        access: on ? 'seats' : 'none',
        seats: seatTicks.filter((c) => c.checked).map((c) => c.dataset['seat']),
        models: on ? models : null,
        budgetWeekPct: on ? weekly.box.value : '',
        budget5hPct: on ? fiveHours.box.value : '',
      })));
      if (typeof res.version !== 'number') throw new Error('the daemon did not confirm the change');
      say(res.notified === true
        ? `Server access for ${who} saved; the server applied it now.`
        : `Server access for ${who} saved. ${res.hubError || 'The server applies it within 20 s.'}`);
      await draw();
    });
    const cancel = button('Cancel', async () => {
      edit.open = false;
    });
    panel.append(row(save, cancel), note);
    edit.append(panel);
    actions.append(edit);
  }

  /**
   * Everyone on the team, the owner first (the cloud's team_roster orders
   * owner, admins, members, then by joining date) -- for every role: a member
   * sees names and roles too, and only their own email, since the cloud sends
   * them no other. Your own row carries what is yours: Sign out, which signs
   * out THIS computer only, and Leave team unless you own the team. The owner
   * gets the role menu in the other rows; an admin may remove a member.
   *
   * Each member is one compact row (owner, 2026-10-27): the name, then the
   * email and role behind an envelope, the server models behind a mark, and
   * every action pinned to the right. Above the rows: the team's server.
   */
  async function drawMembers(team) {
    // Server access loads beside the roster; if it fails, the member list is
    // still drawn and the reason is said once above it.
    const [rosterR, hubR] = await Promise.allSettled([adopt(host.api('/api/cloud/members')), adopt(host.api('/api/cloud/hub/policies'))]);
    if (rosterR.status === 'rejected') throw rosterR.reason;
    const members = rosterR.value.members ?? [];
    const hub = hubR.status === 'fulfilled' ? hubR.value : null;
    if (membersCount !== null) membersCount.textContent = `Members (${members.length})`;
    const list = el('div', 'fo-set-keylist');
    if (hubR.status === 'rejected') list.append(el('p', 'fo-set-help fo-err', `Server access could not be loaded: ${String((hubR.reason && hubR.reason.message) || hubR.reason)}`));
    if (hub && hub.available === false) list.append(el('p', 'fo-set-help', `Server access per member: ${hub.reason || 'not available on this Senka Cloud yet'}.`));
    // Where the team's server is: the owner types it once, every member's
    // Senka reads it and sends the models ticked below there (F3).
    const hubOn = Boolean(hub && hub.available !== false);
    if (hubOn && team.role === 'owner') {
      const addr = input('Server address, e.g. https://hub.example.com');
      addr.value = hub.hubUrl || '';
      const server = el('div', 'fo-set-keyrow');
      server.append(el('span', 'fo-set-keydate', 'Team server'), addr, button('Save address', async () => {
        const res = await adopt(host.api('/api/cloud/hub/url', postInit({ url: addr.value })));
        say(res.hubUrl ? `Members' Senka now uses the server at ${res.hubUrl}.` : 'Team server address cleared.');
        await draw();
      }));
      list.append(server);
      // The owner's guaranteed share of every subscription (hub-budget.ts):
      // members are refused once a limit is (100 - this)% full.
      const reserve = input('none');
      reserve.type = 'number';
      reserve.min = '1';
      reserve.max = '99';
      reserve.value = hub.mine && hub.mine.reservePct != null ? String(hub.mine.reservePct) : '';
      const keep = el('div', 'fo-set-keyrow');
      keep.append(el('span', 'fo-set-keydate', 'Kept for me (% of each limit)'), reserve, button('Save', async () => {
        const res = await adopt(host.api('/api/cloud/hub/reserve', postInit({ pct: reserve.value })));
        say(res.reservePct != null ? `${res.reservePct}% of each server limit is now kept for you.` : 'Nothing is kept for you now.');
        await draw();
      }));
      list.append(keep);
      // Shares may add up past 100% (owner, 2026-10-28): said, not refused.
      const given = (hub.policies || []).filter((p) => p.role !== 'owner' && p.server_access === 'seats');
      const week = given.reduce((s, p) => s + (Number(p.budget_week_pct) || 0), 0) + (Number(hub.mine && hub.mine.reservePct) || 0);
      const five = given.reduce((s, p) => s + (Number(p.budget_5h_pct) || 0), 0) + (Number(hub.mine && hub.mine.reservePct) || 0);
      if (week > 100 || five > 100) {
        list.append(el('p', 'fo-set-help fo-err', `The shares you gave out add up to more than the whole limit (weekly ${Math.round(week)}%, 5 hours ${Math.round(five)}%, your part included). That is allowed; whoever spends first may leave the others short.`));
      }
      if (hub.budgetsError) list.append(el('p', 'fo-set-help fo-err', `Each member's usage could not be read: ${hub.budgetsError}`));
    }
    if (hubOn && team.role !== 'owner') {
      const server = el('div', 'fo-set-keyrow');
      server.append(el('span', 'fo-set-keydate', hub.hubUrl ? `Team server: ${hub.hubUrl}` : 'Your team has no server yet: the models below run on this computer\'s own accounts.'));
      list.append(server);
    }
    for (const m of members) {
      const isSelf = m.user_id === cloud.userId;
      const r = el('div', isSelf ? 'fo-set-keyrow fo-set-me' : 'fo-set-keyrow');
      r.classList.add('fo-member-row');
      const who = m.display_name || m.email || 'a teammate';
      const left = el('div', 'fo-member-left');
      left.append(el('span', 'fo-set-keyname', isSelf ? `${who} (you)` : who));
      // Only what is out of the ordinary stays in the row; the email and the
      // role are behind the envelope, with the name and the flags whole (a
      // narrow row cuts them short). With email confirmation off, an address
      // is whatever the person typed.
      const unverified = m.email_confirmed === false ? 'unverified email' : '';
      const pending = m.pending === true ? 'waiting for approval' : '';
      const flags = [pending, unverified].filter(Boolean).join(' · ');
      if (flags !== '') left.append(el('span', 'fo-set-keydate fo-member-meta', flags));
      left.append(tip([m.display_name, m.email, m.role, flags].filter(Boolean).join(' · '), 'circle-user', 'Name, email and role'));
      const actions = el('div', 'fo-member-actions');
      if (isSelf) {
        // The owner cannot leave: a team always has one. They hand it over
        // (Make owner below) or delete it.
        if (team.role !== 'owner') {
          actions.append(button('Leave team', async () => {
            if (!confirm(`Leave ${team.name}? Your past usage stays in its report; new turns are no longer reported.`)) return;
            await adopt(host.api('/api/cloud/leave', postInit()));
            say(`You left ${team.name}.`);
            await refresh();
          }));
        }
        actions.append(button('Rename', async () => {
          const next = prompt('The name your teammates see for you', m.display_name || '');
          if (next === null || next.trim() === '') return;
          await adopt(host.api('/api/cloud/my-name', postInit({ name: next })));
          await refresh();
        }));
        actions.append(signOutButton());
      } else {
        if (team.role === 'owner' && m.role !== 'owner' && m.pending !== true) {
          const next = m.role === 'admin' ? 'member' : 'admin';
          // The two role changes behind one "+" (owner, 2026-10-27): a menu
          // under the button, the Accounts tab's two-step idiom.
          const more = el('details', 'fo-acc-confirm');
          const plus = el('summary', 'fo-btn', '+');
          plus.setAttribute('aria-label', 'Change role');
          const menu = el('div', 'fo-acc-pop fo-member-menu');
          menu.append(button(next === 'admin' ? 'Make admin' : 'Make member', async () => {
            await adopt(host.api('/api/cloud/members/role', postInit({ userId: m.user_id, role: next })));
            await draw();
          }));
          menu.append(button('Make owner', async () => {
            if (!confirm(`Make ${who} the owner of ${team.name}? You become an admin, and only they can change roles after this.`)) return;
            await adopt(host.api('/api/cloud/members/owner', postInit({ userId: m.user_id })));
            say(`${who} now owns ${team.name}.`);
            await refresh();
          }));
          more.append(plus, menu);
          actions.append(more);
        }
        const mayRemove = m.role !== 'owner' && m.pending !== true && (team.role === 'owner' || (team.role === 'admin' && m.role === 'member'));
        if (mayRemove) {
          actions.append(button('Remove', async () => {
            if (!confirm(`Remove ${who} from ${team.name}? Their past usage stays in the report.`)) return;
            await adopt(host.api('/api/cloud/members/remove', postInit({ userId: m.user_id })));
            say('Removed.');
            await draw();
          }));
        }
      }
      r.append(left, actions);
      hubAccessFor(left, actions, m, isSelf, hub, who);
      list.append(r);
    }
    body.append(list);
  }

  /** Usage per member for the chosen period, into the usage fold; everyone for an admin, yourself for a member. */
  async function drawUsage(team, into) {
    const wrap = el('div', 'fo-set-keylist');
    const period = el('select', 'fo-set-select');
    for (const [d, label] of [[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days']]) {
      const opt = el('option', undefined, label);
      opt.value = String(d);
      if (d === days) opt.selected = true;
      period.append(opt);
    }
    period.onchange = () => {
      days = Number(period.value);
      void draw();
    };
    wrap.append(row(period));
    // Whether this Senka's own reports are getting through.
    const o = cloud.outbox ?? {};
    const bits = [];
    bits.push(o.pending > 0 ? `${o.pending} turn${o.pending === 1 ? '' : 's'} waiting to be sent` : 'all turns sent');
    if (o.lastSentAt) bits.push(`last sent ${new Date(o.lastSentAt).toLocaleString()}`);
    if (o.dropped > 0) bits.push(`${o.dropped} could not be sent and were dropped`);
    wrap.append(el('p', 'fo-set-help', bits.join(' · ')));
    into.append(wrap);

    const data = await adopt(host.api(`/api/cloud/usage?days=${days}`));
    const people = new Map();
    for (const r of data.rows ?? []) {
      // Tokens only (owner, 2026-10-01): most of the team's providers are
      // subscriptions, so a dollar column read $0 for the bulk of the work.
      // The rows still carry `usd` for a later dollar view.
      const p = people.get(r.user_id) ?? { name: r.display_name || r.email, email: r.email, role: r.role, input: 0, output: 0, turns: 0, models: [] };
      p.input += Number(r.input_tokens) || 0;
      p.output += Number(r.output_tokens) || 0;
      p.turns += Number(r.turns) || 0;
      if (r.provider) p.models.push(r);
      people.set(r.user_id, p);
    }
    const list = [...people.values()].sort((a, b) => b.input + b.output - (a.input + a.output));

    const table = el('table', 'fo-set-usage');
    const head = el('tr');
    for (const h of ['Member', 'Turns', 'Input', 'Output', 'Total']) head.append(el('th', undefined, h));
    table.append(head);
    const total = { turns: 0, input: 0, output: 0 };
    for (const p of list) {
      const tr = el('tr');
      const who = el('td');
      who.append(el('span', undefined, p.name));
      who.title = `${p.email} · ${p.role}`;
      tr.append(who, el('td', undefined, String(p.turns)), el('td', undefined, shortTokens(p.input)), el('td', undefined, shortTokens(p.output)), el('td', undefined, shortTokens(p.input + p.output)));
      tr.title = p.models.map((m) => `${m.provider} · ${m.model}: ${shortTokens(Number(m.input_tokens) + Number(m.output_tokens))}`).join('\n');
      table.append(tr);
      total.turns += p.turns;
      total.input += p.input;
      total.output += p.output;
    }
    if (list.length > 1) {
      const tr = el('tr', 'fo-set-usage-total');
      tr.append(el('td', undefined, 'Everyone'), el('td', undefined, String(total.turns)), el('td', undefined, shortTokens(total.input)), el('td', undefined, shortTokens(total.output)), el('td', undefined, shortTokens(total.input + total.output)));
      table.append(tr);
    }
    into.append(table);
    if (days > 1) into.append(dailyChart(data.daily ?? [], days));
    into.append(el('p', 'fo-set-help', 'Reported by each member’s own Senka. Hover a row for its models. Subscription tools count tokens at $0.'));
  }

  /**
   * Tokens per day over the period, everyone in scope summed: one bar per UTC
   * day, days with nothing drawn empty rather than skipped, so a quiet week
   * looks quiet instead of compressed.
   */
  function dailyChart(rows, span) {
    const perDay = new Map();
    for (const r of rows) {
      const day = String(r.day).slice(0, 10);
      perDay.set(day, (perDay.get(day) ?? 0) + (Number(r.input_tokens) || 0) + (Number(r.output_tokens) || 0));
    }
    const today = new Date();
    const list = [];
    for (let i = span - 1; i >= 0; i -= 1) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
      const key = d.toISOString().slice(0, 10);
      list.push([key, perDay.get(key) ?? 0]);
    }
    const most = Math.max(0, ...list.map(([, n]) => n));
    const peak = Math.max(1, most);
    const chart = el('div', 'fo-set-daily');
    for (const [key, n] of list) {
      const bar = el('div', 'fo-set-daily-bar');
      bar.style.height = `${Math.max(n > 0 ? 4 : 0, Math.round((n / peak) * 100))}%`;
      bar.title = `${key}: ${shortTokens(n)} tokens`;
      chart.append(bar);
    }
    const wrap = el('div', 'fo-set-keylist');
    wrap.append(el('span', 'fo-set-help', `Tokens per day · busiest ${shortTokens(most)}`), chart);
    return wrap;
  }

  /** Invites, for the owner and admins; an admin code is the owner's to make. */
  async function drawInvites(team) {
    const invites = (await adopt(host.api('/api/cloud/invites'))).invites ?? [];
    const emailInvites = (await adopt(host.api('/api/cloud/email-invites'))).invites ?? [];
    const inv = el('div', 'fo-set-box');
    inv.append(
      boxHead(
        'Invite someone',
        'Invite by email if you know the address: the person signs in with a code sent to that exact email and joins with no code. ' +
          'Until then the invite waits under Pending email invites, where Reject withdraws it. ' +
          'Or make a one-time invite code if you do not know their email, or want to share it somewhere else. It works once and expires in 7 days.',
      ),
    );

    // Email-bound invite: owner/admin types the address, the person joins
    // automatically when they sign in, pending approval.
    const email = input('Email address of the person');
    inv.append(row(email, ...(team.role === 'owner' ? [
      button('Invite as admin', async () => {
        await adopt(host.api('/api/cloud/email-invites', postInit({ email: email.value, role: 'admin' })));
        say(`Admin invite sent to ${email.value}. They can join as soon as they sign in.`);
        email.value = '';
        await draw();
      }),
    ] : []), button('Invite as member', async () => {
      await adopt(host.api('/api/cloud/email-invites', postInit({ email: email.value, role: 'member' })));
      say(`Member invite sent to ${email.value}. They can join as soon as they sign in.`);
      email.value = '';
      await draw();
    })));

    // One-time codes, one row per role (owner, 2026-10-27): the button on the
    // left makes the code, it lands in the field, Copy on the right takes it.
    const codeRow = (role) => {
      const shown = el('input', 'fo-set-text fo-set-grow');
      shown.readOnly = true;
      shown.placeholder = 'The code appears here — send it to the person';
      const r = row(
        button(role === 'admin' ? 'New admin code' : 'New member code', async () => {
          const res = await adopt(host.api('/api/cloud/invites', postInit({ role })));
          shown.value = res.code;
          say(`Code for a new ${role}. They paste it in Settings → Team → Join. Works once, expires in 7 days.`);
        }),
        shown,
        button('Copy', async () => {
          if (!shown.value) return;
          await navigator.clipboard.writeText(shown.value);
          say('Copied. It works once and expires in 7 days.');
        }),
      );
      r.classList.add('fo-set-coderow');
      return r;
    };
    if (team.role === 'owner') inv.append(codeRow('admin'));
    inv.append(codeRow('member'));

    // What is still open, framed inside the frame.
    const pend = el('div', 'fo-set-box');
    pend.append(el('span', 'fo-set-keyname', 'Pending invites'));
    if (invites.length === 0 && emailInvites.length === 0) {
      pend.append(el('p', 'fo-set-help', 'No open invites right now.'));
    }
    for (const i of invites) {
      const r = el('div', 'fo-set-keyrow');
      r.append(el('span', 'fo-set-keyname', `${i.code.slice(0, 8)}…`));
      r.append(el('span', 'fo-set-keydate', `${i.role} · invite code · expires ${new Date(i.expires_at).toLocaleDateString()}`));
      r.append(button('Revoke', async () => {
        await adopt(host.api(`/api/cloud/invites?code=${encodeURIComponent(i.code)}`, { method: 'DELETE' }));
        await draw();
      }));
      pend.append(r);
    }
    for (const i of emailInvites) {
      const r = el('div', 'fo-set-keyrow');
      r.append(el('span', 'fo-set-keyname', i.email));
      r.append(el('span', 'fo-set-keydate', `${i.role} · by email · invited ${new Date(i.created_at).toLocaleString()}`));
      r.append(button('Cancel', async () => {
        await adopt(host.api(`/api/cloud/email-invites?id=${encodeURIComponent(i.id)}`, { method: 'DELETE' }));
        await draw();
      }));
      pend.append(r);
    }
    inv.append(pend);
    body.append(inv);
  }

  /**
   * The owner's MCP servers for the team (src/hub-mcp.ts): one tick per
   * server. A member's Senka gets the ticked servers' tools through the team
   * server; the servers and their keys stay on this computer.
   */
  async function drawTeamMcp() {
    const data = await adopt(host.api('/api/team/mcp'));
    const box = el('div', 'fo-set-box');
    box.append(boxHead(
      'Shared tools (MCP)',
      'Tick a server to let the team use its tools through the team server. Its keys and settings stay on this computer: ' +
        'members see each tool and what it returns, so a server that reads your files returns your files to them. ' +
        'Works while this computer and Senka are on. A change takes effect at once.',
    ));
    if (!data.hub) box.append(el('p', 'fo-set-help', 'Set the team server address in the Team section first: members reach your tools through it.'));
    if (data.problem) box.append(el('p', 'fo-set-help fo-err', data.problem));
    if ((data.servers || []).length === 0) box.append(el('p', 'fo-set-help', 'No MCP servers are running on this computer.'));
    for (const s of data.servers || []) {
      const r = el('label', 'fo-set-keyrow');
      const tick = el('input');
      tick.type = 'checkbox';
      tick.checked = s.shared === true;
      tick.onchange = async () => {
        tick.disabled = true;
        try {
          const res = await adopt(host.api('/api/team/mcp', postInit({ name: s.name, shared: tick.checked })));
          // Saved here is not yet seen by the team: the daemon says whether the team server took it.
          if (res.problem) say(`Saved on this computer, but the team does not see the change yet: ${res.problem}`, true);
          else say(tick.checked ? `${s.name} is now shared with the team.` : `${s.name} is no longer shared with the team.`);
        } catch (e) {
          tick.checked = !tick.checked;
          say(String((e && e.message) || e), true);
        } finally {
          tick.disabled = false;
        }
      };
      r.append(tick, el('span', 'fo-set-keyname', s.name), el('span', 'fo-set-keydate', s.connected ? `${s.tools} tool${s.tools === 1 ? '' : 's'}` : 'not running now'));
      box.append(r);
    }
    tools.append(box);
  }

  /**
   * Ending a team, owner only. It deletes the usage history of everyone on
   * it, so the name is typed back, and the database checks it again.
   */
  function drawDeleteTeam(team) {
    const end = el('div', 'fo-set-box');
    end.append(boxHead('Delete team', 'Removes everyone, every invite and all usage history of this team. It cannot be undone.'));
    const confirmName = input(`Type ${team.name} to confirm`);
    end.append(row(confirmName, button('Delete team', async () => {
      if (confirmName.value.trim() !== team.name) {
        say(`Type the team name exactly: ${team.name}`, true);
        return;
      }
      await adopt(host.api('/api/cloud/team/delete', postInit({ name: confirmName.value })));
      say(`${team.name} was deleted.`);
      await refresh();
    })));
    body.append(end);
  }

  // -- team knowledge: begin --------------------------------------------------
  /**
   * Team skills (the Skills tab) and shared sessions (this tab), both from
   * src/team-routes.ts.
   *
   * A list that answers {available:false, reason} -- the cloud predates the
   * migration ('schema'), cannot be reached ('offline') -- is replaced by one
   * line. 'no-team' / 'no-team-selected' while a team is shown means the
   * daemon's own team choice is missing; that gets one line too.
   */
  const offLine = (label, reason) =>
    reason === 'schema'
      ? `${label}: this needs a Senka Cloud update.`
      : reason === 'offline'
        ? `${label}: unavailable, the team cloud cannot be reached (offline).`
        : `${label}: this Senka has no team selected. Pick the team again on the Team tab, or sign out and in.`;
  const failed = (label, e) => el('p', 'fo-set-help fo-err', `${label} could not be loaded: ${String((e && e.message) || e)}`);

  /** Shared sessions, with the roster that names who sent and received them. */
  async function drawTeamKnowledge(team, into) {
    const [sharesR, rosterR] = await Promise.allSettled([
      adopt(host.api('/api/cloud/shares')),
      adopt(host.api('/api/cloud/members')),
    ]);
    const roster = rosterR.status === 'fulfilled' ? (rosterR.value.members ?? []) : [];
    const nameOf = (id) => {
      const m = roster.find((x) => x.user_id === id);
      return m ? m.display_name || m.email || 'a teammate' : rosterR.status === 'fulfilled' ? 'a former teammate' : 'a teammate';
    };
    // Without the roster every name below reads "a teammate"; said, so that
    // is not mistaken for who actually sent or received a share.
    if (rosterR.status === 'rejected') {
      into.append(el('p', 'fo-set-help fo-err', `Teammate names could not be loaded: ${String((rosterR.reason && rosterR.reason.message) || rosterR.reason)}`));
    }
    if (sharesR.status === 'rejected') return into.append(failed('Shared sessions', sharesR.reason));
    if (sharesR.value.available === false) return into.append(el('p', 'fo-set-help', offLine('Shared sessions', sharesR.value.reason)));
    drawShares(sharesR.value, nameOf, into);
  }

  /** The Skills tab's body: the team's list, then your own skills. */
  async function drawSkillsTab(team) {
    let data;
    try {
      data = await adopt(host.api('/api/cloud/skills'));
    } catch (e) {
      return body.append(failed('Team skills', e));
    }
    if (data.available === false) return body.append(el('p', 'fo-set-help', offLine('Team skills', data.reason)));
    drawTeamSkills(team, data);
  }

  /**
   * The team's SKILL.md files, then this machine's own. Everyone syncs; the
   * owner and admins publish. Each row: the skill on the left (it wraps), its
   * button pinned to the right edge -- however many skills, however narrow.
   */
  function drawTeamSkills(team, data) {
    const wrap = el('div', 'fo-set-keylist');
    wrap.dataset['teamSkills'] = '';
    const mayPublish = team.role === 'owner' || team.role === 'admin';
    const skillRow = (name, meta, action) => {
      const r = el('div', 'fo-set-keyrow fo-skill-row');
      const left = el('div', 'fo-skill-left');
      left.append(el('span', 'fo-set-keyname', name), el('span', 'fo-set-keydate', meta));
      r.append(left);
      if (action) {
        action.classList.add('fo-set-keyend');
        r.append(action);
      }
      return r;
    };
    const published = data.skills ?? [];
    // Each list folds behind a one-line head with its count, so many skills do not stretch the page.
    const group = (label, count, open) => {
      const d = accordionFold('fo-set-skills', `${label} (${count})`, open);
      d.classList.add('fo-skill-fold');
      const sum = d.firstChild;
      const box = el('div', 'fo-set-keylist fo-skill-list');
      d.append(box);
      return { d, box, sum, label };
    };
    const pub = group('Published to the team', published.length, true);
    wrap.append(pub.d);
    for (const s of published) {
      const meta = `${Number.isFinite(s.bytes) ? `${(s.bytes / 1024).toFixed(1)} KB` : 'size unknown'} · updated ${new Date(s.updatedAt).toLocaleString()}`;
      let unpublish = null;
      if (mayPublish) {
        unpublish = button('Unpublish', async () => {
          if (!confirm(`Unpublish ${s.name}? Every member's copy is removed at their next sync.`)) return;
          const r = await adopt(host.api('/api/cloud/skills/unpublish', postInit({ name: s.name })));
          // Success copy only for the answer a real unpublish gives.
          if (typeof r.removed !== 'boolean') throw new Error('the daemon did not confirm the unpublish');
          say(
            r.removed
              ? `${s.name} unpublished.${r.syncError ? ` This machine's copy did not refresh: ${r.syncError}` : ''}`
              : `${s.name} was already gone.`,
            !!r.syncError,
          );
          await draw();
        });
      }
      pub.box.append(skillRow(s.name, meta, unpublish));
    }
    if (published.length === 0) pub.box.append(el('p', 'fo-set-help', 'Nothing published yet.'));
    // The list is the cloud's; the copies on this machine may still be behind.
    if (data.syncError) wrap.append(el('p', 'fo-set-help fo-err', `This machine's copies did not refresh: ${data.syncError}`));

    const last = data.sync?.at ?? data.sync?.last?.at ?? null;
    const lastLine = el('span', 'fo-set-help', last ? `Last sync ${new Date(last).toLocaleString()}` : 'Not synced yet');
    wrap.append(row(button('Sync now', async () => {
      const r = await adopt(host.api('/api/cloud/skills/sync', postInit()));
      if (r.sync === undefined) throw new Error('the daemon did not confirm the sync');
      say(r.syncError ? `Synced, but some copies could not be written: ${r.syncError}` : 'Team skills synced.', !!r.syncError);
      await draw();
    }), lastLine));

    // Your own skills only (user or this repo); plugin skills are someone
    // else's and versioned elsewhere, team copies are the list above. SKILL.md
    // only -- the daemon warns when the folder carries more.
    const own = group('Your skills on this machine', '…', false);
    const mine = own.box;
    wrap.append(own.d);
    host.api('/api/skills')
      .then((idx) => {
        let n = 0;
        for (const e of idx.entries ?? []) {
          if (e.source !== 'user' && e.source !== 'repo') continue;
          n++;
          const isPublished = published.some((s) => s.name === e.name);
          const meta = `${e.source === 'repo' ? 'this repository' : 'yours'}${isPublished ? ' · published' : ''}`;
          let publish = null;
          if (mayPublish) {
            publish = button('Publish', async () => {
              const r = await adopt(host.api('/api/cloud/skills/publish', postInit({ name: e.name })));
              if (typeof r.published !== 'string') throw new Error('the daemon did not confirm the publish');
              const parts = [r.warning ? `${r.published} published -- SKILL.md only; ${r.warning}.` : `${r.published} published to the team.`];
              if (r.syncError) parts.push(`Published, but this machine's copy did not refresh: ${r.syncError}`);
              say(parts.join(' '), !!r.syncError);
              await draw();
            });
            if (isPublished) publish.title = 'Publish again: the team gets this version';
          }
          mine.append(skillRow(e.name, meta, publish));
        }
        own.sum.textContent = `${own.label} (${n})`;
        if (n === 0) mine.append(el('p', 'fo-set-help', 'No skills of your own on this machine.'));
      })
      .catch((e) => mine.append(el('p', 'fo-set-help fo-err', `Could not list your skills: ${String((e && e.message) || e)}`)));
    body.append(wrap);
  }

  /** Sessions teammates sent you, and the ones you sent. Payloads load only on View. */
  function drawShares(data, nameOf, into) {
    const wrap = el('div', 'fo-set-keylist');
    wrap.dataset['sharedSessions'] = '';
    wrap.append(el('span', 'fo-set-keyname', 'Shared sessions'));
    wrap.append(el('p', 'fo-set-help', 'Share a session from its branch bar (share…). It is redacted before it leaves, goes to one teammate, and expires after 7 days.'));
    const viewer = el('div', 'fo-set-keylist');
    viewer.hidden = true;

    wrap.append(el('span', 'fo-set-help', 'Inbox'));
    for (const s of data.inbox ?? []) {
      const r = el('div', 'fo-set-keyrow');
      r.append(el('span', 'fo-set-keyname', nameOf(s.from_user)));
      r.append(el('span', 'fo-set-keydate', `${s.note ? `“${s.note}” · ` : ''}${new Date(s.created_at).toLocaleString()}`));
      r.append(button('View', async () => {
        const one = await adopt(host.api(`/api/cloud/shares/${encodeURIComponent(s.id)}`));
        if (one.available === false || !one.share) throw new Error(`the share cannot be opened right now (${one.reason ?? 'no answer'})`);
        drawShareView(viewer, one.share, nameOf);
      }));
      r.append(button('Continue', async () => {
        const imp = await adopt(host.api(`/api/cloud/shares/${encodeURIComponent(s.id)}/import`, postInit()));
        if (typeof imp.sessionId !== 'string' || imp.sessionId === '') throw new Error('the daemon did not create a session');
        // What was left out is said, not hidden: the sender's approvals and
        // mode switches never become this machine's.
        const left = Number.isFinite(imp.dropped) && imp.dropped > 0 ? `, left out ${imp.dropped} (approvals, mode switches and other non-conversation records)` : '';
        const what = `Imported ${Number.isFinite(imp.imported) ? imp.imported : '?'} records${left}.`;
        // The browser hands the panel a way to open a session; the editor
        // panel inlines this file without one, so it is checked, not assumed.
        if (typeof openSession === 'function') {
          say(what);
          openSession(imp.sessionId);
        } else say(`${what} Open it from the session list.`);
      }));
      wrap.append(r);
    }
    if ((data.inbox ?? []).length === 0) wrap.append(el('p', 'fo-set-help', 'Nothing shared with you.'));

    wrap.append(el('span', 'fo-set-help', 'Sent'));
    for (const s of data.outbox ?? []) {
      const r = el('div', 'fo-set-keyrow');
      r.append(el('span', 'fo-set-keyname', nameOf(s.to_user)));
      r.append(el('span', 'fo-set-keydate', `${s.note ? `“${s.note}” · ` : ''}expires ${new Date(s.expires_at).toLocaleDateString()}`));
      r.append(button('Revoke', async () => {
        if (!confirm(`Revoke this share? ${nameOf(s.to_user)} can no longer open it.`)) return;
        const r = await adopt(host.api(`/api/cloud/shares/${encodeURIComponent(s.id)}`, { method: 'DELETE' }));
        if (typeof r.revoked !== 'boolean') throw new Error('the daemon did not confirm the revoke');
        say(r.revoked ? 'Revoked.' : 'It was already revoked or had expired.');
        await draw();
      }));
      wrap.append(r);
    }
    if ((data.outbox ?? []).length === 0) wrap.append(el('p', 'fo-set-help', 'You have not shared anything.'));
    wrap.append(viewer);
    into.append(wrap);
  }

  /** A read-only rendering of one share: the conversation, as text, nothing runnable. */
  function drawShareView(viewer, share, nameOf) {
    viewer.textContent = '';
    viewer.hidden = false;
    viewer.append(row(el('span', 'fo-set-keyname', `From ${nameOf(share.from_user)}${share.note ? ` · “${share.note}”` : ''}`), button('Close', async () => {
      viewer.hidden = true;
      viewer.textContent = '';
    })));
    const recs = Array.isArray(share.payload?.records) ? share.payload.records : [];
    for (const r of recs.slice(0, 300)) {
      let line = null;
      if (r.t === 'user') line = `${nameOf(share.from_user)} asked: ${r.text}`;
      else if (r.t === 'assistant') line = `${r.provider ?? 'assistant'}: ${r.text}`;
      else if (r.t === 'tool') line = `tool ${r.name}`;
      else if (r.t === 'result') line = `${r.ok ? 'result' : 'failed'}: ${String(r.detail ?? '').slice(0, 400)}`;
      else if (r.t === 'outcome') line = `outcome (${r.status}): ${String(r.report ?? '').slice(0, 400)}`;
      // textContent only (el sets it): a shared transcript is someone else's
      // text and is never parsed as markup.
      if (line !== null) viewer.append(el('p', 'fo-set-help', line));
    }
    if (recs.length > 300) viewer.append(el('p', 'fo-set-help', `… ${recs.length - 300} more records; Continue to open the whole session.`));
  }
  // -- team knowledge: end ----------------------------------------------------

  async function draw() {
    body.textContent = '';
    usage.textContent = '';
    tools.textContent = '';
    // The usage fold is for a team: without one it is hidden and the Team fold
    // opens (it may have been closed in favour of usage). With one, whichever
    // fold the person opened stays open across a redraw.
    const team = cloud !== null && cloud.signedIn && teams !== null ? (teams.find((t) => t.id === cloud.teamId) ?? null) : null;
    if (usageFold !== null) {
      // Shared tools are the owner's to tick; anyone else never sees the fold.
      toolsFold.hidden = team === null || team.role !== 'owner';
      if (toolsFold.hidden && toolsFold.open) teamFold.open = true;
      usageFold.hidden = team === null;
      if (team === null) teamFold.open = true;
      else usageFold.firstChild.textContent = team.role === 'member' ? 'Your usage' : 'Team usage';
    }
    if (cloud === null) {
      body.append(el('p', 'fo-set-help', 'Loading…'));
      return;
    }
    if (skillsTab && !(cloud.configured && cloud.signedIn)) {
      body.append(el('p', 'fo-set-help', 'Sign in to your team account on the Team tab first -- team skills come through it.'));
      return;
    }
    if (!cloud.configured) return drawConfig();
    if (recovery || !cloud.signedIn) return drawSignIn();
    // The list could not be read: say so and offer a retry. Showing "create a
    // team" here would invite someone already on one to make a duplicate.
    if (teams === null) {
      body.append(el('p', 'fo-set-help fo-err', `Could not read your teams: ${teamsError ?? 'no answer from the daemon'}`));
      body.append(row(button('Try again', refresh)));
      return;
    }
    if (skillsTab) {
      if (team === null) body.append(el('p', 'fo-set-help', 'Create or join a team on the Team tab first.'));
      else await drawSkillsTab(team);
      return;
    }
    drawAppLink();
    if (team === null) return drawNoTeam();
    // The owner's order (2026-10-27): the team and its people, the invites,
    // and deleting the team last; usage in the fold beside.
    drawHeader(team);
    // Each section on its own: one the cloud cannot answer (e.g. a function a
    // migration has not added yet) says why and the rest still draw. Until
    // 2026-10-22 the first failure hid everything below the member list.
    const sections = [
      () => drawMembers(team),
      ...(team.role !== 'member' ? [() => drawPendingInvites(team), () => drawInvites(team)] : []),
      ...(team.role === 'owner' ? [() => drawDeleteTeam(team)] : []),
    ];
    const drawEach = async (list, into) => {
      for (const section of list) {
        try {
          await section();
        } catch (e) {
          into.append(el('p', 'fo-set-help fo-err', String((e && e.message) || e)));
        }
      }
    };
    await drawEach(sections, body);
    if (team.role === 'owner') await drawEach([() => drawTeamMcp()], tools);
    await drawEach([() => drawUsage(team, usage), () => drawTeamKnowledge(team, usage)], usage);
  }

  void draw();
  const load = () =>
    refresh().catch((e) => {
      say(String((e && e.message) || e), true);
      body.textContent = '';
    });
  load();
  if (skillsTab) {
    // A sign-in, a team picked or a publish on another tab changes this one:
    // read again whenever it is shown, like the Cloud tab.
    const onTab = (e) => {
      if (!box.isConnected) return window.removeEventListener('fo-settings-tab', onTab);
      if (e.detail === 'skills') load();
    };
    window.addEventListener('fo-settings-tab', onTab);
  }
  return box;
}

/**
 * The Cloud tab (docs/PLAN-cloud.md): everything about work that runs while
 * this PC is off, in one place -- whether the job board sees this PC, whether
 * it takes jobs first, results coming back as ☁ sessions, cloud spend not yet
 * in the report, the cloud worker on Fly, and schedules that run in the cloud.
 *
 * It needs the team sign-in (Team tab); without it the tab says so and stops.
 *
 * The tab is built once, when the panel opens, and its facts age: it redraws
 * when it is shown again (the `fo-settings-tab` event from the tab strip), and
 * the "This PC" lines are re-read every 30 s while it is on screen, so "Seen
 * as on" cannot outlive the 3-minute window it claims.
 */
function cloudSection(host) {
  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'Cloud'));
  box.append(
    el(
      'p',
      'fo-set-note',
      'Work that runs while this PC is off: questions from your phone, @senka reviews on GitHub, and schedules moved to the cloud. ' +
        'While this PC is on it takes those jobs first; when it is off, the cloud worker does. Results come back here as ☁ sessions.',
    ),
  );
  const body = el('div', 'fo-set-sub');
  box.append(body);

  const p = (text, bad = false) => el('p', bad ? 'fo-set-help fo-err' : 'fo-set-help', text);
  // Each part of the tab is one framed card, as on the Team tab (owner,
  // 2026-11-26): `sub` opens the next card and `line` writes into it.
  let card = body;
  const line = (text, bad = false) => card.append(p(text, bad));
  const sub = (title) => {
    card = el('div', 'fo-set-box');
    card.append(el('p', 'fo-set-label', title));
    body.append(card);
  };

  // The "This PC" lines live in their own node so the 30 s re-read can
  // replace them without rebuilding the rest (an open Remove confirmation in
  // the schedules list below would otherwise snap shut every half minute).
  let pcNode = null;
  function drawPc(data) {
    const node = el('div');
    const add = (text, bad = false) => node.append(p(text, bad));
    // "On" only inside the same 3-minute window claim_job uses, never from
    // the mere existence of a beat (a PC woken from sleep has an old one).
    const board = data.board;
    if (!board) add('Job board: no status yet.');
    else if (board.installed === false) add('Job board: not available on this cloud yet.');
    else if (board.installed === null && !board.lastError && !board.lastBeatAt) add('Job board: checking…');
    else if (board.lastError) add(board.lastError, true);
    else if (board.lastBeatAt) {
      const fresh = Date.now() - new Date(board.lastBeatAt).getTime() < 3 * 60_000;
      const when = new Date(board.lastBeatAt).toLocaleTimeString();
      const takes = Array.isArray(board.claims) && board.claims.length > 0;
      add(
        fresh
          ? `Seen as on ("${board.label}") · last heartbeat ${when} · ${takes ? `takes ${board.claims.join(' and ')} jobs first` : 'not taking jobs'}`
          : `No heartbeat from this PC since ${when} -- the cloud treats it as off`,
        !fresh,
      );
    } else add('Job board: this PC has not sent a heartbeat yet.');
    const jobs = data.desktopJobs;
    if (jobs) {
      if (jobs.lastError) add(`Could not take cloud jobs: ${jobs.lastError}`, true);
      else if (jobs.idle) add(jobs.idle);
      if (jobs.lastResult) add(`Last job this PC ran: ${jobs.lastResult}`);
    }
    if (pcNode && pcNode.isConnected) pcNode.replaceWith(node);
    pcNode = node;
    return node;
  }

  // The worker setup's outcome is kept HERE, not in the drawn nodes: a
  // Refresh (or a tab switch) during or after setup redraws the section, and
  // the result -- above all a failure -- must survive that.
  const setupState = { busy: false, text: '', bad: false };

  /**
   * Where Senka runs: one button per machine, and the picked one's role, what
   * it reaches and where it is set up (owner, 2026-11-26: a list read as
   * noise). Only what the daemon reports (the team cloud, this PC, the hub it
   * uses, the board's workers), never a list written here.
   */
  let pickedMachine = 'This PC';
  function drawMachines(data) {
    const picks = el('div', 'fo-set-choices');
    picks.setAttribute('role', 'group');
    picks.setAttribute('aria-label', 'Where Senka runs');
    const detail = el('div', 'fo-set-choice-detail');
    const shown = [];
    const shows = [];
    const machine = (name, role, what, how) => {
      const b = el('button', 'fo-btn fo-set-choice', name);
      b.type = 'button';
      b.title = role;
      const show = () => {
        pickedMachine = name;
        for (const x of shown) x.setAttribute('aria-pressed', String(x === b));
        detail.replaceChildren(el('span', 'fo-set-keydate', role), p(what), p(`How it is set up: ${how}`));
      };
      b.onclick = show;
      shown.push(b);
      shows.push([name, show]);
      picks.append(b);
    };
    const m = data.machines;
    const board = data.board || {};
    const url = (data.cloud || {}).url;
    if (url) {
      let where = url;
      try {
        where = new URL(url).host;
      } catch {
        // Not a URL: shown as the daemon has it.
      }
      machine(
        `Senka Cloud (${where})`,
        'cloud server',
        'Your team account: sign-in, the job board, team skills, shared sessions and the usage report.',
        'on the Team tab -- sign in with your team account. A Senka with no team cloud yet asks there for its project URL and publishable key.',
      );
    }
    machine(
      `This PC${board.label ? ` (${board.label})` : ''}`,
      'client',
      'Where you work: your sessions, repositories, keys and tools stay here.',
      'nothing to set up -- this is the Senka you are using. Whether the cloud sees it as on is in "This PC" below.',
    );
    if (m && m.hub) {
      machine(
        m.hub.host,
        'helper server (hub)',
        'Claude steps from this PC run there; files and tools stay on this PC.',
        'the team server address on the Team tab.',
      );
    }
    for (const w of (m && m.workers) || []) {
      if (w.id === board.workerId) continue;
      const seen = w.lastSeenAt ? `last seen ${new Date(w.lastSeenAt).toLocaleString()}` : 'not seen yet';
      const takes = w.claims.length > 0 ? ` · takes ${w.claims.join(' and ')} jobs` : '';
      machine(
        w.label,
        w.kind === 'cloud' ? 'cloud worker' : 'another PC',
        `${w.kind === 'cloud' ? 'Runs jobs while your PCs are off' : 'Takes jobs while it is on'} · ${seen}${takes}.`,
        w.kind === 'cloud'
          ? "the Cloud worker card below; where it runs is read from cloud-worker.json in Senka's state folder."
          : 'install Senka on that PC and sign in with the same team account; it is listed while it is on.',
      );
    }
    // The machine picked before a redraw stays picked; This PC otherwise.
    const keep = shows.find(([n]) => n === pickedMachine) ?? shows.find(([n]) => n.startsWith('This PC'));
    keep[1]();
    card.append(picks, detail);
    if (!m) line('This daemon does not list the other machines yet.');
    else if (m.workersError) line(`Could not list the computers and cloud workers on the job board: ${m.workersError}`, true);
    else if (m.workers === null) line('The job board is not on this cloud yet, so other PCs and cloud workers cannot be listed.');
  }
  /** The cloud schedules list, kept across redraws (see the end of draw). */
  let schedulesNode = null;

  // Only the newest draw writes: two overlapping ones (Refresh clicked while
  // the tab-switch redraw is still waiting) would list every section twice.
  let turn = 0;
  async function draw() {
    const mine = ++turn;
    let data;
    try {
      data = await host.api('/api/cloud?machines=1');
    } catch (e) {
      if (mine !== turn) return;
      body.textContent = '';
      card = body;
      line(`Cannot read the cloud status (${String((e && e.message) || e)}).`, true);
      return;
    }
    if (mine !== turn) return;
    body.textContent = '';
    card = body;
    const cloud = data.cloud ?? {};
    if (cloud.signedIn !== true) {
      line('Sign in to your team account on the Team tab first -- the cloud works through it.');
      return;
    }

    sub('Where Senka runs');
    drawMachines(data);

    sub('This PC');
    card.append(drawPc(data));

    // Results coming back as sessions; their failures said where the owner looks.
    sub('Results');
    const results = data.cloudResults;
    if (!results) line('Results: no status yet.');
    // lastScanAt moves only on a scan that finished: with an error beside it,
    // scans were tried and failed, which is not "not checked".
    else if (!results.lastScanAt) line(results.lastError ? 'Results: no scan has finished yet since Senka started.' : 'Results: not checked yet since Senka started.');
    else {
      const n = results.imported ?? 0;
      line(`${n} result${n === 1 ? '' : 's'} brought back as ☁ sessions since Senka started · last checked ${new Date(results.lastScanAt).toLocaleTimeString()}.`);
    }
    if (results) {
      if (results.lastError) line(results.lastError, true);
      // Kept until a restart: a clean later pass does not undo these.
      for (const n of results.notices ?? []) line(n, true);
    }

    // Cloud spend: what is NOT in the team report is said, so the table
    // never looks complete while cloud work is missing from it.
    const usage = data.cloudUsage;
    if (usage) {
      if (usage.lastError) line(usage.lastError, true);
      const gaps = [];
      if (usage.jobsWithoutUsage > 0) gaps.push(`${usage.jobsWithoutUsage} cloud job${usage.jobsWithoutUsage === 1 ? '' : 's'} with no usage recorded (older than this feature)`);
      if (usage.unreportedCalls > 0) gaps.push(`${usage.unreportedCalls} cloud model call${usage.unreportedCalls === 1 ? '' : 's'} that reported no usage`);
      if (gaps.length) line(`Not in the team usage report: ${gaps.join('; ')}.`);
    }

    // The cloud worker: its page (ask from the phone) and the one-click setup
    // (src/cloud-setup.ts). WHERE it runs comes from <stateRoot>/cloud-worker.json
    // (data.cloudWorker) -- never a hard-coded app or address: the worker moved
    // off Fly once, and a fixed link and app name kept pointing at nothing.
    sub('Cloud worker');
    const board = data.board;
    const cw = data.cloudWorker || {};
    const target = cw.target || null;
    // An older daemon sends no cloudWorker at all: name the file, not "undefined".
    const cwFile = cw.file || 'cloud-worker.json in Senka\'s state folder';
    if (board && board.installed === true) {
      if (cw.phonePageUrl) {
        const page = el('p', 'fo-set-help');
        page.append('Ask from your phone: ');
        const a = el('a', undefined, cw.phonePageUrl.replace(/^https:\/\//, ''));
        a.href = cw.phonePageUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        page.append(a);
        card.append(page);
      }
      if (cw.problem) line(`${cwFile} cannot be used: ${cw.problem}`, true);
      else if (!target) line(`No worker target is set, so the setup is off. Set one in ${cwFile}.`);
      else line(target.kind === 'ssh'
        ? `Worker runs on ${target.host} (over ssh). Setting it up replaces the running worker; the old one stays listed on the board until removed.`
        : `Worker runs in the Fly app "${target.app}".`);

      const out = p(setupState.text, setupState.bad);
      // On a server the press REPLACES the running worker's account at once.
      const setup = el('button', 'fo-btn', target && target.kind === 'ssh' ? `Replace cloud worker on ${target.host}` : 'Set up cloud worker');
      setup.type = 'button';
      setup.disabled = setupState.busy || !target || !!cw.problem;
      setup.onclick = async () => {
        setupState.busy = true;
        setupState.bad = false;
        setupState.text = target && target.kind === 'ssh'
          ? `Setting up… (creates a new worker account, writes it to ${target.host} and restarts the worker there)`
          : 'Setting up… (creates the worker account and stores its secrets in Fly)';
        setup.disabled = true;
        out.className = 'fo-set-help';
        out.textContent = setupState.text;
        try {
          const r = await host.api('/api/cloud/worker-setup', { method: 'POST', body: '{}' });
          if (r.ok !== true) throw new Error(r.error ?? 'the daemon did not do that');
          const s = r.setup;
          // "Ready" only for an answer that says what was done.
          if (!s || !s.workerId || !Array.isArray(s.staged)) throw new Error('the daemon answered without saying what was set up');
          setupState.text =
            (s.target === 'ssh'
              ? (s.applied
                ? `Cloud worker running on ${s.app}: worker ${s.workerLabel} (${s.workerId}). Written there: ${s.staged.join(', ')}.`
                : `Cloud worker written to ${s.app} and restarted, but NOT seen running yet: worker ${s.workerLabel} (${s.workerId}). Written there: ${s.staged.join(', ')}.`)
              : `Cloud worker ready to deploy: app "${s.app}"${s.createdApp ? ' (created)' : ''}, worker ${s.workerLabel} (${s.workerId}). Stored in Fly: ${s.staged.join(', ')}.`) +
            ((s.missing || []).length ? ` Not available here, so NOT in the worker: ${s.missing.join(', ')}.` : '') +
            ((s.warnings || []).length ? ` Note: ${s.warnings.join(' · ')}` : '');
        } catch (e) {
          // The error goes where "Setting up…" was.
          setupState.bad = true;
          setupState.text = String((e && e.message) || e);
        } finally {
          setupState.busy = false;
        }
        // Written to whatever is on screen now: a redraw during setup
        // replaced `out` and the button, and those must show the outcome.
        void draw();
      };
      card.append(setup, out);
    } else {
      // Said, not hidden: without the job board the worker has nothing to
      // take jobs from, so neither its page nor its setup would do anything.
      line(
        board && board.installed === false
          ? 'The cloud job board is not installed on this cloud, so the worker cannot run yet; its setup appears here once it is.'
          : 'Waiting for the job board status before offering the worker setup.',
      );
      // A setup outcome from before this redraw is still said, whatever the board says now.
      if (setupState.text !== '') line(setupState.text, setupState.bad);
    }

    // Schedules that run in the cloud (schedule-ui.js). The VS Code panel
    // inlines this file without its imports, so the name may be undeclared
    // there; `typeof` is the read of an undeclared name that does not throw.
    sub('Schedules in the cloud');
    if (typeof cloudSchedulesSection === 'function') {
      // Built once and re-attached: a new one per redraw would drop its
      // message line (a red "removed in the cloud, but…") on every tab switch.
      if (schedulesNode === null) schedulesNode = cloudSchedulesSection(host);
      else schedulesNode.dispatchEvent(new Event('senka:refresh'));
      card.append(schedulesNode);
    } else line('The cloud schedules list is not available in this view -- open Senka in the browser to manage them.');
  }

  // Shown again -> drawn again. Listeners and the timer end with the panel:
  // each checks `box.isConnected` and removes itself once the panel is gone.
  const onTab = (e) => {
    if (!box.isConnected) {
      window.removeEventListener('fo-settings-tab', onTab);
      return;
    }
    if (e.detail === 'cloud') void draw();
  };
  window.addEventListener('fo-settings-tab', onTab);
  let pcTurn = 0;
  const timer = setInterval(async () => {
    if (!box.isConnected) {
      clearInterval(timer);
      return;
    }
    // Only while the tab is on screen (a hidden pane has no layout box), and
    // never over a full draw that is still in flight.
    if (box.offsetParent === null || !pcNode || !pcNode.isConnected) return;
    const mine = ++pcTurn;
    const fullTurn = turn;
    try {
      const data = await host.api('/api/cloud');
      if (mine !== pcTurn || fullTurn !== turn) return;
      drawPc(data);
    } catch (e) {
      if (mine !== pcTurn || fullTurn !== turn) return;
      const node = el('div');
      node.append(p(`Cannot read the cloud status (${String((e && e.message) || e)}).`, true));
      if (pcNode && pcNode.isConnected) pcNode.replaceWith(node);
      pcNode = node;
    }
  }, 30_000);

  const again = el('button', 'fo-btn fo-btn-quiet', 'Refresh');
  again.type = 'button';
  again.onclick = () => void draw();
  box.append(again);
  void draw();
  return box;
}

/**
 * Open the panel.
 *
 * `onApply` is called with every change so appearance can take effect live;
 * `onClose` once, when it is dismissed.
 */
/**
 * The panel's tabs, and which groups live behind each one.
 *
 * Twelve groups in one scroll is a list you read top to bottom looking for the
 * one thing you came to change. The grouping is by WHAT YOU CAME TO DO --
 * change how it looks, change how it works, say who you are, see what it
 * costs, look at the daemon -- not by where the value is stored.
 *
 * `groups` names SCHEMA ids; `extras` names the sections the UI builds itself
 * (they read the daemon's status rather than a stored preference). A tab whose
 * every group turns out to be absent is not rendered at all, so a daemon that
 * reports no `reach` does not leave an empty tab behind.
 */
function memorySection(host, sessionId) {
  const box = el('div', 'fo-set-group fo-memory');
  const button = (label, tone = 'fo-btn-quiet') => {
    const b = el('button', 'fo-btn ' + tone, label);
    b.type = 'button';
    return b;
  };
  const project = el('select', 'fo-set-select');
  const search = el('input', 'fo-set-text');
  search.type = 'search';
  search.placeholder = 'Search memories';
  search.setAttribute('aria-label', 'Search memories by name or description');
  const archive = button('Archive');
  archive.setAttribute('aria-pressed', 'false');
  const filter = el('div', 'fo-memory-tools');
  filter.append(project, search, archive);
  project.setAttribute('aria-label', 'Project or Copilot product');
  filter.hidden = true;
  const msg = el('p', 'fo-set-note');
  msg.setAttribute('role', 'status');
  const recoveryNotice = el('p', 'fo-set-note');
  recoveryNotice.setAttribute('role', 'status');
  const writeErrors = el('div');
  writeErrors.setAttribute('role', 'alert');
  const connect = button('Enter owner token');
  connect.hidden = true;
  connect.onclick = () => host.requestAccessToken?.();
  const list = el('ul', 'fo-memory-list');
  const detail = el('div', 'fo-set-sub fo-memory-detail');
  detail.hidden = true;
  const dialog = el('dialog', 'fo-memory-dialog');
  dialog.setAttribute('aria-label', 'Archive memory');
  const question = el('p');
  const dialogMessage = el('p', 'fo-set-note');
  dialogMessage.setAttribute('role', 'status');
  const cancel = button('Cancel');
  cancel.autofocus = true;
  const confirm = button('Move to archive', '');
  const dialogActions = el('div', 'fo-memory-actions');
  dialogActions.append(cancel, confirm);
  dialog.append(el('h3', 'fo-set-title', 'Archive memory'), question, dialogMessage, dialogActions);
  box.append(filter, msg, recoveryNotice, writeErrors, connect, detail, list, dialog);

  const base = '/api/memories';
  let entries = [];
  let archived = false;
  let listRequest = 0;
  let detailRequest = 0;
  let loaded = false;
  let loading = false;
  const URLFor = (id, action) => {
    const params = new URLSearchParams();
    if (sessionId) params.set('session', sessionId);
    if (project.value) params.set('scope', project.value);
    if (archived) params.set('archived', '1');
    return base + (id ? '/' + id : '') + (action ? '/' + action : '') + '?' + params;
  };
  const failure = (err) => {
    msg.textContent = err.message;
    connect.hidden = err.status !== 401 || typeof host.requestAccessToken !== 'function';
  };
  const action = (url, method, values) => host.api(url, { method, body: JSON.stringify(values) });

  function clearDetail() {
    detailRequest++;
    detail.hidden = true;
    detail.replaceChildren();
  }

  function drawList() {
    const term = search.value.trim().toLowerCase();
    list.replaceChildren();
    const matches = entries.filter((e) => (e.name + '\n' + e.description).toLowerCase().includes(term));
    for (const entry of matches) {
      const li = el('li');
      const b = el('button', 'fo-memory-entry');
      b.type = 'button';
      b.append(el('strong', undefined, entry.name));
      if (entry.description) b.append(el('span', 'fo-set-note', entry.description));
      if (entry.type || entry.reason) b.append(el('span', 'fo-set-note', entry.reason || entry.type));
      b.onclick = () => void openEntry(entry.id);
      li.append(b);
      list.append(li);
    }
    return matches.length;
  }

  function drawMatches(missing = false) {
    msg.textContent = drawList() > 0 ? '' : missing ? 'This project has no memory folder yet.'
      : entries.length > 0 ? 'No memories match your search.' : archived ? 'The archive is empty.' : 'There are no active memories.';
  }

  async function readList({ drop = true, keepMessage = false } = {}) {
    const request = ++listRequest;
    if (drop) clearDetail();
    recoveryNotice.textContent = '';
    entries = [];
    drawList();
    if (!keepMessage) msg.textContent = 'Loading memories…';
    try {
      const data = await host.api(URLFor());
      if (request !== listRequest) return;
      entries = data.entries;
      recoveryNotice.textContent = data.warning ?? '';
      if (keepMessage) drawList();
      else drawMatches(data.missing);
    } catch (e) {
      if (request === listRequest) failure(e);
    }
  }

  function askArchive(entry, endpoint, archivePath, after) {
    question.textContent = 'Move “' + entry.name + '” to the local archive? Senka will stop using it for '
      + project.selectedOptions[0].textContent + '. You can restore it from the archive.';
    dialogMessage.textContent = '';
    confirm.onclick = async () => {
      confirm.disabled = cancel.disabled = true;
      try {
        const { confirmation } = await action(endpoint, 'POST', { version: entry.version });
        await action(archivePath, 'POST', { version: entry.version, confirmation });
        dialog.close();
        await after('Memory moved to the archive.');
      } catch (e) {
        dialogMessage.textContent = e.message;
      } finally {
        confirm.disabled = cancel.disabled = false;
      }
    };
    dialog.showModal();
    cancel.focus();
  }
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (e) => { if (confirm.disabled) e.preventDefault(); };
  dialog.onkeydown = (e) => { if (e.key === 'Escape') e.stopPropagation(); };

  async function openEntry(id) {
    const request = ++detailRequest;
    const endpoint = URLFor(id);
    detail.hidden = false;
    detail.replaceChildren(el('p', 'fo-set-note', 'Opening memory…'));
    try {
      const { entry, warning } = await host.api(endpoint);
      if (request !== detailRequest) return;
      recoveryNotice.textContent = warning ?? '';
      const scopeName = project.selectedOptions[0].textContent;
      const heading = el('h3', 'fo-set-title', entry.name);
      heading.tabIndex = -1;
      const note = el('p', 'fo-set-note', entry.masked ? 'Credential-like text is hidden. This memory is read-only.'
        : entry.reason || (!archived && !entry.editable ? 'This memory is read-only.' : ''));
      note.hidden = note.textContent === '';
      const description = el('input', 'fo-set-text');
      description.setAttribute('aria-label', 'Description');
      description.maxLength = 1000;
      description.value = entry.description;
      const body = el('textarea', 'fo-set-text');
      body.setAttribute('aria-label', 'Memory text');
      body.rows = 6;
      body.value = entry.body;
      body.spellcheck = false;
      description.readOnly = body.readOnly = archived || !entry.editable || warning !== undefined;
      const notice = el('p', 'fo-set-note');
      notice.setAttribute('role', 'status');
      const reload = button('Load saved version');
      reload.hidden = true;
      reload.onclick = () => void openEntry(id);
      const actions = el('div', 'fo-memory-actions');

      async function finish(text) {
        if (request !== detailRequest) return;
        msg.textContent = text;
        await readList({ keepMessage: true });
        search.focus();
      }

      async function save(method, path, values, success, control) {
        control.disabled = true;
        try {
          await action(path, method, { version: entry.version, ...values });
          await finish(success);
        } catch (e) {
          if (request === detailRequest) {
            notice.textContent = e.message;
            reload.hidden = e.status !== 409;
          } else {
            const message = 'The change to “' + entry.name + '” in ' + scopeName + ' could not be saved. ' + e.message;
            const error = el('p', 'fo-set-note fo-err', message);
            const dismiss = button('Dismiss');
            dismiss.onclick = () => error.remove();
            error.append(dismiss);
            writeErrors.append(error);
          }
        } finally {
          control.disabled = false;
        }
      }

      if (warning === undefined && archived) {
        const restore = button('Restore', '');
        const path = URLFor(id, 'restore');
        restore.onclick = () => void save('POST', path, {}, 'Memory restored.', restore);
        actions.append(restore);
      } else if (warning === undefined) {
        if (entry.editable) {
          const apply = button('Save', '');
          apply.onclick = () => void save('PATCH', endpoint, { description: description.value, body: body.value }, 'Memory saved.', apply);
          actions.append(apply);
        }
        const remove = button('Move to archive');
        remove.onclick = () => askArchive(entry, URLFor(id, 'archive-intent'), URLFor(id, 'archive'), finish);
        actions.append(remove);
      }
      actions.append(reload);
      const descriptionLabel = el('label', undefined, 'Description');
      descriptionLabel.append(description);
      const bodyLabel = el('label', undefined, 'Memory text');
      bodyLabel.append(body);
      detail.replaceChildren(heading, note, descriptionLabel, bodyLabel, notice, actions);
      heading.focus();
    } catch (e) {
      if (request === detailRequest) {
        clearDetail();
        failure(e);
      }
    }
  }

  project.onchange = () => void readList();
  archive.onclick = () => {
    archived = !archived;
    archive.textContent = archived ? 'Active memories' : 'Archive';
    archive.setAttribute('aria-pressed', String(archived));
    void readList();
  };
  search.oninput = () => { if (loaded && entries.length > 0) drawMatches(); };
  box.addEventListener('fo-show-memory', async () => {
    if (loaded) { void readList({ drop: false }); return; }
    if (loading) return;
    loading = true;
    msg.textContent = 'Loading projects…';
    try {
      const { scopes, preferred } = await host.api(URLFor());
      if (scopes.length === 0) {
        msg.textContent = 'There are no projects or Copilot products with a memory location.';
        return;
      }
      for (const scope of scopes) {
        const option = el('option', undefined, scope.label);
        option.value = scope.id;
        project.append(option);
      }
      if (preferred) project.value = preferred;
      filter.hidden = false;
      loaded = true;
      await readList();
    } catch (e) { failure(e); }
    finally { loading = false; }
  });
  return box;
}

const TABS = [
  // Profile first, and on its own: it is who you are rather than how the thing
  // is set up, and it is the one tab someone opens the panel specifically to
  // fill in. Behind Keys and Providers it read as an afterthought.
  { id: 'profile', label: 'Profile', groups: ['profile'], extras: ['intro'] },
  { id: 'look', label: 'Look', groups: ['appearance'], extras: [] },
  // Work, Models, Supervisor as an accordion (owner, 2026-11-26); parallel sits in the Work fold.
  {
    id: 'work',
    label: 'Work',
    groups: ['behaviour', 'models', 'supervisor', 'gendefaults', 'parallel'],
    folds: { behaviour: 'Work', parallel: 'Work', models: 'Models', supervisor: 'Supervisor', gendefaults: 'Default models' },
    extras: [],
  },
  // Signed-in tools come FIRST on this tab, ahead of keys. They answer the
  // question a reader has before any other -- which tools can Senka use right
  // now, and as whom -- and a tool paid for by a subscription has no key to
  // type at all. Keys below are for whatever is left.
  // An accordion (owner, 2026-10-20): `folds` names each group's section;
  // groups with the same fold share one. The dictation key sits with the keys.
  {
    id: 'accounts',
    label: 'Accounts',
    groups: ['accounts', 'appkey', 'keys', 'dictation'],
    folds: { accounts: 'Subscription', keys: 'API keys', dictation: 'API keys' },
    extras: [],
  },
  // Connected apps (Gmail, Drive, Calendar, Notion), beside Accounts: these
  // are also "as whom" but reached with one click instead of a key (owner,
  // 2026-12-07). Owner only -- the cards never appear for a teammate.
  { id: 'apps', label: 'Apps', groups: [], extras: ['apps'] },
  // The balance splitter sits with the token figures (owner, 2026-10-01).
  { id: 'spend', label: 'Spend', groups: ['cost', 'history'], extras: ['balance'] },
  // Beside Spend: this machine's cost is there, the team's is here.
  { id: 'team', label: 'Team', groups: [], extras: ['team'] },
  // Its own tab beside Team (owner, 2026-10-20): the team's skills and yours.
  { id: 'skills', label: 'Skills', groups: [], extras: ['skills'] },
  { id: 'memory', label: 'Memory', groups: [], extras: ['memory'] },
  // Beside Team, its own tab (owner, 2026-10-06): the cloud worker, the job
  // board, results coming back and cloud schedules, in one place.
  { id: 'cloud', label: 'Cloud', groups: [], extras: ['cloud'] },
  // This Senka on its person's phone, through the team server (owner, 2026-12-29).
  { id: 'phone', label: 'Phone', groups: [], extras: ['phone'] },
  // The computers checks run on, and how much of each (owner, 2026-11-20).
  { id: 'computers', label: 'Computers', groups: [], extras: ['computers'] },
  { id: 'daemon', label: 'Daemon', groups: [], extras: ['reach', 'schedules', 'facts', 'boundaries'] },
  // The creator's own page (owner, 2026-12-22): what is the team's and what is his.
  { id: 'creator', label: 'Team/Creator', groups: [], extras: ['creator'] },
];

/**
 * One-click connectors (config/connectors.json): Gmail, Drive, Calendar and
 * Notion, on the owner's account and for the owner only. Connect opens the
 * provider in the system browser and the daemon finishes the OAuth round trip
 * on its loopback URL; this section only draws the list and fires the POSTs.
 * The daemon answers with the daemon's own `error` string (host.api throws it),
 * so what shows here is what the owner must fix, never a status code.
 */
function appsSection(host) {
  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'Apps'));
  box.append(
    el(
      'p',
      'fo-set-note',
      'Apps Senka reaches with one click, as you and for you only -- never shared with the team. ' +
        'Connect opens the provider in your browser; once connected, the app appears in the MCP roster ' +
        'with a strict allowlist (for example Gmail reads and drafts, but never sends or deletes).',
    ),
  );
  const body = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');
  box.append(body, msg);

  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };

  const paint = (data) => {
    body.replaceChildren();
    const cards = Array.isArray(data.cards) ? data.cards : [];
    if (cards.length === 0) {
      body.append(el('p', 'fo-set-note', 'No apps are configured on this machine.'));
      return;
    }
    for (const c of cards) {
      const row = el('div', 'fo-dict-row');
      const name = el('span', 'fo-set-help', `${c.icon ?? ''} ${c.name ?? c.id}`);
      const since = String(c.connectedAt ?? '').slice(0, 10);
      const desc = el(
        'span',
        'fo-set-help',
        c.connected === true
          ? `Connected${c.account ? ` as ${c.account}` : ''}${since ? ` since ${since}` : ''} -- ${c.access} (${c.tools} tools)${c.warning ? `. ${c.warning}` : ''}`
          : c.expired === true
            ? `Login expired -- ${c.access}`
            : `${c.access} -- ${c.description}`,
      );
      row.append(name, desc);
      if (c.connected === true) {
        const off = el('button', 'fo-btn', 'Disconnect');
        off.type = 'button';
        off.onclick = () => {
          off.disabled = true;
          say(`Disconnecting ${c.name}…`);
          host.api(`/api/connectors/${encodeURIComponent(c.id)}/disconnect`, { method: 'POST' })
            .then((r) => {
              say(r.warning ?? `${c.name} disconnected.`, r.warning !== undefined);
              refresh();
            })
            .catch((e) => {
              off.disabled = false;
              say(e instanceof Error ? e.message : String(e), true);
            });
        };
        row.append(off);
      } else {
        const on = el('button', 'fo-btn', c.expired === true ? 'Reconnect' : 'Connect');
        on.type = 'button';
        on.onclick = () => {
          on.disabled = true;
          say(`Connecting ${c.name}…`);
          host.api(`/api/connectors/${encodeURIComponent(c.id)}/connect`, { method: 'POST' })
            .then((r) => {
              if (r.alreadyConnected === true) {
                say(`${c.name} is connected.`);
                refresh();
              } else {
                on.disabled = false;
                say(`A browser window opened for ${c.name} on the computer Senka runs on -- approve it there, then press Refresh.`);
                const again = el('button', 'fo-btn', 'Refresh');
                again.type = 'button';
                again.onclick = refresh;
                msg.append(' ', again);
              }
            })
            .catch((e) => {
              on.disabled = false;
              say(e instanceof Error ? e.message : String(e), true);
            });
        };
        row.append(on);
      }
      body.append(row);
    }
  };

  const refresh = () => {
    host.api('/api/connectors').then(paint).catch((e) => say(e instanceof Error ? e.message : String(e), true));
  };
  refresh();
  return box;
}


/**
 * This Senka on its person's phone (src/phone-door.ts), through the team server. On the computer:
 * on or off, a QR code that approves one phone, and the approved phones. On the phone itself only
 * what belongs to that phone -- approving and removing stay with the person at the computer.
 */
function phoneSection(host) {
  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'Phone'));
  const note = el('p', 'fo-set-note', 'Open this Senka on your phone from anywhere. You sign in there with the same account as here, and each phone is approved once, here. Only you can open it.');
  const body = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');
  msg.setAttribute('role', 'status');
  box.append(note, body, msg);

  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };
  const button = (words, act, look = 'fo-btn') => {
    const b = el('button', look, words);
    b.type = 'button';
    b.onclick = act;
    return b;
  };
  const failed = (e) => say(e instanceof Error ? e.message : String(e), true);
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

  // The code on screen: { url, code, expiresAt, qr }, and how many phones there were when it was made.
  let code = null;
  let known = 0;

  const paint = (d) => {
    body.replaceChildren();
    if (d.here === false) {
      note.textContent = `This phone is connected to ${d.computer}.`;
      const row = el('div', 'fo-dict-row');
      row.append(
        button('Choose computer', () => location.assign('/phone#choose')),
        button('Sign out on this phone', () => {
          host.api('/phone/sign-out', { method: 'POST', body: '{}' }).then(() => location.assign('/phone')).catch(failed);
        }),
      );
      body.append(row, el('p', 'fo-set-help', 'Other phones are approved and removed in Senka on your computer.'));
      return;
    }
    const line = el('label', 'fo-set-check');
    const on = document.createElement('input');
    on.type = 'checkbox';
    on.checked = d.on;
    on.dataset['setting'] = 'phone-on';
    on.onchange = () => {
      on.disabled = true;
      code = null;
      say('');
      host.api('/api/phone', { method: 'POST', body: JSON.stringify({ on: on.checked }) }).then(paint).catch((e) => {
        on.checked = !on.checked;
        on.disabled = false;
        failed(e);
      });
    };
    line.append(on, document.createTextNode(' Let my phones open this Senka'));
    body.append(line);
    if (d.on) {
      body.append(el('p', d.connected || !d.why ? 'fo-set-help' : 'fo-set-help fo-set-warn', d.connected ? `On. The address for your phone is ${d.origin.replace(/^https:\/\//, '')}` : (d.why ?? 'Connecting…')));
    }

    if (d.connected && code !== null && Date.parse(code.expiresAt) > Date.now() && d.phones.length === known) {
      const card = el('div', 'fo-phone-code');
      const img = el('img', 'fo-phone-qr');
      img.src = `data:image/svg+xml,${encodeURIComponent(code.qr)}`;
      img.alt = 'QR code that approves one phone';
      const how = el('div', 'fo-phone-how');
      how.append(
        el('p', 'fo-set-label', 'Scan this with the phone’s camera'),
        el('p', 'fo-set-help', 'Senka opens there and asks for your email once. Using Senka from the home screen? Type this code instead:'),
        el('p', 'fo-phone-digits', code.code),
        el('p', 'fo-set-help', `Works for one phone, until ${new Date(code.expiresAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}.`),
      );
      card.append(img, how);
      body.append(card);
    } else if (d.connected) {
      if (code !== null && d.phones.length > known) say(`${d.phones.at(-1).name} approved.`);
      code = null;
      const row = el('div', 'fo-dict-row');
      row.append(button('Add a phone', () => {
        say('');
        known = d.phones.length;
        host.api('/api/phone/code', { method: 'POST', body: '{}' }).then((c) => {
          code = c;
          paint(d);
        }).catch(failed);
      }));
      body.append(row);
    }

    for (const p of d.phones) {
      const row = el('div', 'fo-dict-row fo-phone-row');
      row.append(
        el('span', 'fo-set-label', p.name),
        el('span', 'fo-set-help', `Approved ${day(p.at)}${p.lastSeen === null ? '' : `, last used ${day(p.lastSeen)}`}`),
      );
      const off = button('Remove', () => {
        off.disabled = true;
        code = null;
        host.api(`/api/phone?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' }).then((r) => {
          say(`${p.name} can no longer open this Senka.`);
          paint(r);
        }).catch((e) => {
          off.disabled = false;
          failed(e);
        });
      }, 'fo-btn fo-btn-danger');
      off.setAttribute('aria-label', `Remove ${p.name}`);
      row.append(off);
      body.append(row);
    }
    if (d.on && d.phones.length === 0 && code === null) body.append(el('p', 'fo-set-help', 'No phone is approved yet.'));
  };

  let drawn = '';
  const refresh = () => host.api('/api/phone').then((d) => {
    // Drawn again only when something changed: a repaint takes the focus from the button under a finger.
    const now = JSON.stringify([d, code !== null && Date.parse(code.expiresAt) > Date.now()]);
    if (now === drawn) return;
    drawn = now;
    paint(d);
  }).catch(failed);
  void refresh();
  // Connecting, and a phone approving itself, happen without a click here.
  const timer = setInterval(() => {
    if (!box.isConnected) return clearInterval(timer);
    if (box.offsetParent !== null) void refresh();
  }, 2_000);
  return box;
}

/**
 * The computers checks run on (src/computers.ts): this one, and the ones
 * Tailscale lists. The owner sets how much of each the checks may take -- a
 * hard limit, however many sessions are checking -- and turns the others on;
 * found is not approved. Every change is sent at once and the daemon's answer
 * is drawn back, so what shows is what the check scripts will read.
 */
function computersSection(host) {
  const box = el('div', 'fo-set-group');
  box.append(el('h3', 'fo-set-title', 'Computers'));
  box.append(
    el(
      'p',
      'fo-set-note',
      'Where checks run (the typecheck and the tests behind every finished task), and how much of each computer they may take. ' +
        'The share is a hard limit: as many checks run at once as fit in it, the rest wait. ' +
        'Other computers are found through Tailscale; one gets work only after you turn it on.',
    ),
  );
  const body = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');
  box.append(body, msg);

  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };
  const share = (value, label) => {
    const i = el('input', 'fo-set-text');
    i.type = 'number';
    i.min = '10';
    i.max = '100';
    i.step = '5';
    i.value = String(value);
    // .fo-set-text is a text field 170px wide at least; this one holds three digits.
    i.style.minWidth = '0';
    i.style.width = '5em';
    i.setAttribute('aria-label', label);
    return i;
  };
  const button = (words, act) => {
    const b = el('button', 'fo-btn', words);
    b.type = 'button';
    b.onclick = act;
    return b;
  };
  const major = (v) => String(v ?? '').replace(/^v/, '').split('.')[0];

  // One fold per computer and one for the Linux box, one open at a time
  // (owner, 2026-11-26). Which one is open survives the repaint every Save does.
  let openFold = 'self';
  const fold = (key, label) => {
    const d = accordionFold('fo-set-computers', label, key === openFold);
    d.ontoggle = () => {
      if (d.open) openFold = key;
    };
    const inner = el('div', 'fo-set-group');
    d.append(inner);
    body.append(d);
    return inner;
  };

  const paint = (data) => {
    body.replaceChildren();
    if (data.problem) body.append(el('p', 'fo-set-help fo-err', data.problem));
    const me = data.self;
    const here = fold('self', `This computer -- ${me.name}`);
    here.append(el('p', 'fo-set-help', `${me.threads} processor threads, ${me.memoryGb} GB of memory, Node ${me.node}.`));
    const mine = el('div', 'fo-dict-row');
    const myShare = share(me.cpuPercent, 'Share of this computer for checks, in percent');
    mine.append(
      el('span', 'fo-set-help', 'Checks may use'),
      myShare,
      el('span', 'fo-set-help', `% -- now ${me.budgetThreads} of ${me.threads} threads`),
      button('Save', () => send({ action: 'main', cpuPercent: Number(myShare.value) }, 'Saving…')),
    );
    here.append(mine);
    const held = me.holders.reduce((n, h) => n + h.threads, 0);
    here.append(
      el(
        'p',
        'fo-set-help',
        me.holders.length === 0
          ? 'Right now: no check is running here.'
          : `Right now: ${held} of ${me.budgetThreads} threads in use -- ${me.holders.map((h) => `${h.threads} by ${h.what || `process ${h.pid}`}`).join('; ')}.`,
      ),
    );
    if (me.waiting.length > 0) {
      here.append(
        el('p', 'fo-set-help', `Waiting for room: ${me.waiting.map((w) => `${w.threads} thread(s)${w.merge ? ' (a merge)' : ''} since ${new Date(w.since).toLocaleTimeString()}`).join('; ')}.`),
      );
    }
    // The limit, measured: what the checks of the last week really did.
    const w = me.week;
    if (w && w.checks + w.noRoom + w.overBudget > 0) {
      const span = (s) => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);
      const waits = w.waited === 0 ? 'none waited for room' : `${Math.round((100 * w.waited) / Math.max(1, w.checks))}% waited for room (usually ${span(w.waitMedianSec)}, at most ${span(w.waitMaxSec)})`;
      const limit = w.overBudget + w.overCap === 0 ? 'none went over the limit' : `${w.overBudget + w.overCap} went over the limit`;
      here.append(
        el(
          'p',
          'fo-set-help',
          `Last ${w.days} days: ${w.checks} check(s), ${waits}; a check usually took ${span(w.wallMedianSec)} (nine in ten under ${span(w.wallP90Sec)}); ${limit}${w.noRoom > 0 ? `; ${w.noRoom} found no room in time and did not run` : ''}.`,
        ),
      );
    }
    if (data.computers.length === 0) {
      body.append(el('p', 'fo-set-help', 'No other computer found. A computer appears here once it is signed in to your Tailscale network.'));
    }
    for (const c of data.computers) {
      const there = fold(c.id, `${c.label || c.name} -- ${c.online ? 'on' : 'off'}, ${c.enabled ? 'used for checks' : 'not used'}`);
      const facts = c.checkedAt
        ? `${c.name} (${c.os}): ${c.threads} threads, ${c.memoryGb} GB, answers as "${c.machine}", Node ${c.node || 'unknown'}; checked ${new Date(c.checkedAt).toLocaleString()}.`
        : `${c.name} (${c.os})${c.ip ? ` at ${c.ip}` : ''}: not checked yet.`;
      there.append(el('p', 'fo-set-help', facts));
      if (c.trouble) there.append(el('p', 'fo-set-help fo-err', `It has refused every check since ${new Date(c.trouble.since).toLocaleString()} (${c.trouble.refused} so far): ${c.trouble.why}`));
      if (c.node && major(c.node) !== major(me.node)) {
        there.append(el('p', 'fo-set-help', `Its Node is ${c.node}, this computer's ${me.node}: a test can behave differently there.`));
      }
      const row = el('div', 'fo-dict-row');
      const label = el('input', 'fo-set-text');
      label.placeholder = 'Label';
      label.value = c.label;
      label.setAttribute('aria-label', `Label for ${c.name}`);
      const ssh = el('input', 'fo-set-text fo-set-grow');
      ssh.placeholder = 'user@host';
      ssh.value = c.ssh;
      ssh.setAttribute('aria-label', `Where ssh reaches ${c.name}`);
      const its = share(c.cpuPercent, `Share of ${c.name} for checks, in percent`);
      const on = el('input');
      on.type = 'checkbox';
      on.checked = c.enabled;
      const onLabel = el('label', 'fo-set-help');
      onLabel.append(on, ' Use for checks');
      const maxChecks = el('input', 'fo-set-text');
      if (c.kind === 'server') {
        maxChecks.type = 'number';
        maxChecks.min = '1';
        maxChecks.max = String(c.maxChecksLimit);
        maxChecks.step = '1';
        maxChecks.value = String(c.maxChecks);
        const checksLabel = el('label', 'fo-set-help', 'Checks at once');
        checksLabel.append(maxChecks);
        row.append(checksLabel);
      }
      const fields = () => ({ id: c.id, label: label.value, ssh: ssh.value, cpuPercent: Number(its.value), ...(c.kind === 'server' ? { maxChecks: Number(maxChecks.value) } : {}) });
      row.append(
        label,
        ssh,
        its,
        el('span', 'fo-set-help', '%'),
        onLabel,
        button('Check', () => send({ action: 'check', ...fields() }, `Asking ${c.name}…`)),
        button('Save', () => send({ action: 'worker', ...fields(), enabled: on.checked }, on.checked ? `Asking ${c.name} who it is, then saving…` : 'Saving…')),
      );
      there.append(row);
    }
    const linuxBox = data.linuxBox;
    if (linuxBox) {
      const lx = fold('linux', 'Linux box on this PC');
      lx.append(el('p', 'fo-set-help', `This PC has ${linuxBox.totalGb} GB; Windows needs a reserve of ${linuxBox.reserveGb} GB`));
      if (linuxBox.offeredGb < 2) {
        lx.append(el('p', 'fo-set-help', 'There is less than 2 GB left for the Linux box.'));
        return;
      }
      lx.append(el('p', 'fo-set-help', `The Linux box may get up to ${linuxBox.offeredGb} GB.`));
      const memory = el('input', 'fo-set-text');
      memory.type = 'number';
      memory.min = '2';
      memory.max = String(linuxBox.offeredGb);
      memory.step = '1';
      memory.value = String(linuxBox.memoryGb ?? '');
      memory.placeholder = 'not set';
      memory.required = true;
      memory.setAttribute('aria-label', 'Linux box memory in GB');
      const row = el('div', 'fo-dict-row');
      row.append(memory, el('span', 'fo-set-help', 'GB'), button('Save', () => {
        if (!memory.reportValidity()) return;
        void send({ action: 'linuxBox', memoryGb: Number(memory.value) }, 'Saving…');
      }));
      lx.append(row);
      if (linuxBox.note) lx.append(el('p', 'fo-set-help', linuxBox.note));
      if (linuxBox.pending) lx.append(el('p', 'fo-set-help', 'Takes effect the next time the Linux box starts (after `wsl --shutdown`).'));
      if (!linuxBox.installed) lx.append(el('p', 'fo-set-help', 'Not installed yet -- run scripts/install-linux-box.ps1 once.'));
    }
  };

  const send = async (payload, saying) => {
    say(saying);
    try {
      const data = await host.api('/api/computers', { method: 'POST', body: JSON.stringify(payload) });
      if (data?.ok !== true) throw new Error(data?.error ?? 'the daemon did not save it');
      paint(data);
      const c = data.checked;
      if (c === null || c === undefined) say('Saved.');
      else if (c.ok) say(`Answered in ${(c.ms / 1000).toFixed(1)} s as "${c.machine}" -- ${c.busy ? 'busy with a job right now' : 'free'}. Saved.`);
      else say(`Did not answer: ${c.why}`, true);
    } catch (e) {
      say(`Not saved: ${String((e && e.message) || e)}`, true);
    }
  };

  const read = host.api('/api/computers');
  read
    .then((data) => {
      if (data?.ok !== true) throw new Error(data?.error ?? 'no answer');
      paint(data);
    })
    .catch((e) => say(`The computers could not be read: ${String((e && e.message) || e)}`, true));
  return box;
}

export function openSettings(root, { host, status, onApply, onClose, openSession, recovery, focus }) {
  // Required, and checked here rather than at the nine call sites. A missing
  // host must fail loudly at the seam: falling back to a bare `fetch` is
  // exactly the bug this file was fixed for, and it would come back silently
  // on the one surface nobody tests by hand.
  if (host === undefined || typeof host.api !== 'function') {
    throw new Error('openSettings needs a host with an api() -- see web/app.js');
  }

  /**
   * Mounted INSIDE the shell, not beside it.
   *
   * Every colour and size here is a CSS custom property declared on .fo-shell,
   * and custom properties inherit down the tree -- they are not global. Mounted
   * as a sibling the panel resolved every one of them to nothing: measured
   * 2026-09-19, it rendered with no background at all and the conversation read
   * straight through the text.
   */
  // Named `mountPoint`, not `host`: `host` is the daemon client passed in
  // above, and two different things under one name in one function is a
  // redeclaration the browser refuses outright -- the whole panel failed to
  // load until this was renamed.
  const mountPoint = root.querySelector('.fo-shell') ?? root;

  const values = load();

  const scrim = el('div', 'fo-set-scrim');
  const panel = el('div', 'fo-set-panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Settings');

  const head = el('div', 'fo-set-bar');
  head.append(el('h2', 'fo-set-heading', 'Settings'));
  const close = el('button', 'fo-icon');
  close.dataset['i'] = 'x';
  close.type = 'button';
  close.title = 'Close';
  head.append(close);
  panel.append(head);

  const body = el('div', 'fo-set-body');

  /** Build one SCHEMA group, exactly as the single-scroll panel did. */
  const buildGroup = (group) => {
    const g = el('div', 'fo-set-group');
    g.append(el('h3', 'fo-set-title', group.title));
    g.append(el('p', 'fo-set-note', group.note ?? SCOPE_NOTE[group.scope]));

    let colors = null;
    for (const item of group.items) {
      // Daemon-owned controls render their own editor and talk to the daemon
      // directly. They are NOT given the onChange below, because that path ends
      // in `save()` -- which writes to localStorage.
      if (
        item.type === 'secret' ||
        item.type === 'providers' ||
        item.type === 'profile' ||
        item.type === 'accounts' ||
        item.type === 'dictation' ||
        item.type === 'supervisor' ||
        item.type === 'gendefaults' ||
        item.type === 'appkey'
      ) {
        const row = el('div', 'fo-set-row');
        if (item.label !== undefined) row.append(el('label', 'fo-set-label', item.label));
        if (item.help !== undefined) row.append(el('p', 'fo-set-help', item.help));
        // 'secret' and 'providers' both draw the API-key section.
        const own = { profile: profileSection, accounts: accountsSection, dictation: dictationSection, supervisor: supervisorSection, gendefaults: genDefaultsSection, appkey: appKeySection }[item.type];
        row.append(own ? own(host, status) : keysSection(host, status, recovery?.account === 'key' ? recovery : undefined));
        g.append(row);
        continue;
      }

      const row = control(item, values[item.key], status, (v) => {
        values[item.key] = v;
        const stored = save(values);
        if (!stored) {
          // A private window keeps nothing. Better to say so than to let the
          // setting quietly reset on the next load.
          g.querySelector('.fo-set-warn')?.remove();
          g.append(el('p', 'fo-set-help fo-set-warn fo-err', 'This browser is not storing preferences.'));
        }
        onApply(values);
      });
      // The colours share one "Color scheme" line: a short name each, the full
      // meaning on hover (owner, 2026-11-26). Same picker, same onChange.
      if (item.type === 'color' && item.short !== undefined) {
        if (colors === null) {
          const line = el('div', 'fo-set-row');
          const head = el('div', 'fo-set-head');
          colors = el('div', 'fo-set-colors');
          head.append(el('label', 'fo-set-label', 'Color scheme'), colors);
          line.append(head);
          g.append(line);
        }
        const unit = el('div', 'fo-set-colorpick');
        unit.title = `${item.label}: ${item.help}`;
        const picker = row.querySelector('.fo-set-color');
        picker.querySelector('input').setAttribute('aria-label', item.label);
        const reset = picker.querySelector('.fo-set-color-reset');
        reset.textContent = '';
        reset.dataset['i'] = 'rotate-ccw';
        reset.title = `${item.label}: back to the theme's colour`;
        reset.setAttribute('aria-label', `Reset ${item.label}`);
        unit.append(el('span', 'fo-set-colorname', item.short), picker);
        colors.append(unit);
        continue;
      }
      g.append(row);
    }
    return g;
  };

  /** The sections the UI builds from the daemon's status, by name. */
  const buildExtra = (name) => {
    if (name === 'reach') return reachSection(status);
    if (name === 'facts') return daemonFacts(status, host);
    if (name === 'boundaries') return boundaries();
    // `openSession` lets "Continue" on a shared session jump straight to it;
    // the editor panel passes none and the section says where to find it.
    if (name === 'team') return teamSection(host, openSession, 'team', recovery?.account === 'cloud' ? recovery : undefined);
    if (name === 'skills') return teamSection(host, openSession, 'skills');
    if (name === 'memory') return memorySection(host, root.senkaSessionId);
    if (name === 'balance') return balanceSection(host, status);
    if (name === 'cloud') return cloudSection(host);
    if (name === 'phone') return phoneSection(host);
    if (name === 'computers') return computersSection(host);
    if (name === 'apps') return appsSection(host);
    // Only the creator's Senka, only the strict owner (src/creator-routes.ts); absent, the tab is dropped.
    if (name === 'creator') return status?.creatorPage === true ? creatorSection(host) : null;
    // The guided first entry (web/onboarding.js). Only the browser page loads
    // that module; in the editor panel the hook is absent, and so is this row.
    if (name === 'intro') {
      if (typeof window.senkaOnboarding?.open !== 'function') return null;
      const g = el('div', 'fo-set-group');
      g.append(el('h3', 'fo-set-title', 'Introduction'));
      g.append(el('p', 'fo-set-note', 'The three steps a new person sees once: what Senka is, which folder it works in, and the first message.'));
      const again = el('button', 'fo-btn', 'Show the introduction again');
      again.type = 'button';
      again.dataset['setting'] = 'intro-again';
      // The tour points at the composer, so the panel covering it goes first.
      again.onclick = () => {
        dismiss();
        window.senkaOnboarding.open();
      };
      g.append(again);
      return g;
    }
    if (name === 'schedules') {
      const g = el('div', 'fo-set-group');
      g.append(el('h3', 'fo-set-title', 'Scheduled'));
      g.append(el('p', 'fo-set-note', 'Scheduled and one-shot future turns. Created by asking Senka; managed here.'));
      // The VS Code panel inlines this file with its import lines removed
      // (extension.ts `flatten`) and does not fetch schedule-ui.js, so there
      // the name is undeclared. `typeof` is the one read of an undeclared name
      // that does not throw -- without it the whole Daemon tab fails there.
      if (typeof schedulesSection === 'function') g.append(schedulesSection(host));
      else g.append(el('p', 'fo-set-note', 'The schedules list is not available in this view -- open Senka in the browser to manage schedules.'));
      return g;
    }
    return null;
  };

  /**
   * One pane per tab, all built up front.
   *
   * Building them all now rather than on first click keeps every control's
   * `onChange` bound from the moment the panel opens: a pane built later would
   * read `values` as it stood at that click, and a setting changed on another
   * tab in between would be written back stale.
   *
   * A tab whose groups are all missing is dropped rather than shown empty --
   * `reachSection` returns null when the daemon reports no addresses.
   */
  const tabs = [];
  for (const tab of TABS) {
    const pane = el('div', 'fo-set-pane');
    const folds = new Map();
    for (const id of tab.groups) {
      const group = SCHEMA.find((g) => g.id === id);
      // A tab naming a group that no longer exists is a typo in TABS, not a
      // reason to fail: the rest of the panel still opens, and the missing
      // group is visible by its absence rather than by a blank dialog.
      if (group === undefined) continue;
      // No app is bridged here (no config/copilot-bridge.json): nothing to connect.
      if (id === 'appkey' && !status?.copilotSetup) continue;
      const label = id === 'appkey' ? `${status.copilotProduct || 'App'} MCP` : tab.folds?.[id];
      if (label === undefined) {
        pane.append(buildGroup(group));
        continue;
      }
      // Native <details>, one open at a time (`name`); the first starts open.
      let fold = folds.get(label);
      const g = buildGroup(group);
      if (fold === undefined) {
        fold = accordionFold(
          `fo-set-${tab.id}`,
          label,
          recovery?.account === 'key' && tab.id === 'accounts' ? id === 'keys' : focus === 'app-key' && tab.id === 'accounts' ? id === 'appkey' : folds.size === 0,
        );
        folds.set(label, fold);
        pane.append(fold);
        // The summary is the first group's heading.
        g.querySelector('.fo-set-title')?.remove();
      }
      fold.append(g);
    }
    for (const name of tab.extras) {
      const extra = buildExtra(name);
      if (extra !== null) pane.append(extra);
    }
    if (pane.children.length === 0) continue;
    tabs.push({ ...tab, pane });
  }

  /**
   * The tab strip.
   *
   * Radio semantics, not links: these switch a view inside a dialog, and the
   * arrow keys should move between them the way they do in every other tab
   * strip. `aria-selected` carries the state that the highlight shows.
   */
  const strip = el('div', 'fo-set-tabs');
  strip.setAttribute('role', 'tablist');
  // A mouse wheel scrolls the strip sideways when the tabs do not fit.
  strip.addEventListener(
    'wheel',
    (e) => {
      if (strip.scrollWidth <= strip.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      strip.scrollLeft += e.deltaY;
    },
    { passive: false },
  );

  const show = (id) => {
    for (const t of tabs) {
      const on = t.id === id;
      t.button.setAttribute('aria-selected', String(on));
      t.pane.hidden = !on;
      if (on) t.button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    // Sections built once, when the panel opens, redraw on being shown
    // (cloudSection listens): their facts age while another tab is up.
    window.dispatchEvent(new CustomEvent('fo-settings-tab', { detail: id }));
    if (id === 'memory') body.querySelector('.fo-memory')?.dispatchEvent(new Event('fo-show-memory'));
  };

  for (const t of tabs) {
    const b = el('button', 'fo-set-tab', t.label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.onclick = () => show(t.id);
    b.onkeydown = (e) => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (step === 0) return;
      e.preventDefault();
      const i = tabs.findIndex((x) => x.id === t.id);
      const next = tabs[(i + step + tabs.length) % tabs.length];
      next.button.focus();
      show(next.id);
    };
    t.button = b;
    strip.append(b);
    body.append(t.pane);
  }

  if (tabs.length > 0) {
    panel.append(strip);
    show(recovery?.account === 'cloud' ? 'team' : recovery?.account === 'key' || focus === 'app-key' ? 'accounts' : tabs[0].id);
  }

  panel.append(body);
  scrim.append(panel);
  mountPoint.append(scrim);
  // The rail's "add your key" lands on the field itself, ready to paste into.
  if (focus === 'app-key') {
    const target = panel.querySelector('[data-app-key]');
    target?.scrollIntoView?.({ block: 'center' });
    target?.querySelector('input:not([hidden])')?.focus();
  }

  const dismiss = () => {
    scrim.remove();
    // The schedule lists drop their listeners on this event once the panel is gone (schedule-ui.js `onChange`).
    window.dispatchEvent(new Event('senka:schedules-changed'));
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') dismiss();
  };

  close.onclick = dismiss;
  scrim.onclick = (e) => {
    if (e.target === scrim) dismiss();
  };
  document.addEventListener('keydown', onKey);

  return { close: dismiss };
}

/**
 * The key dictation uses, which belongs to no provider -- on ONE line.
 *
 * Name, provider, key, Save and the state badge sit in a single row, the way
 * the owner described it (2026-10-01): the old layout stacked a heading, a
 * badge, a "Key:" line and the field, and read as disorder. Gemini is the only
 * provider because it is the only transcriber wired up; the dropdown is there
 * so a second one has a place to go.
 *
 * The NAMES come from the daemon (`status.voice.keyNames`), never from this
 * file. A name spelled here drifts from the name the daemon actually reads, and
 * a save under the wrong spelling reports success while changing nothing --
 * the same drift settings.test.ts forbids for provider keys.
 *
 * Declared at the foot of the file, after the panel that calls it: function
 * declarations hoist.
 */
/**
 * The supervisor: vendor, model and how much it checks (src/supervisor-settings.ts).
 * Every change is sent at once; the daemon's answer is drawn back, so what
 * shows is what is stored.
 */
function supervisorSection(host) {
  const box = el('div', 'fo-set-sub');
  const row = el('div', 'fo-dict-row');
  const vendor = el('select', 'fo-set-select');
  vendor.setAttribute('aria-label', 'Supervisor vendor');
  const model = el('select', 'fo-set-select');
  model.setAttribute('aria-label', 'Supervisor model');
  const level = el('select', 'fo-set-select');
  level.setAttribute('aria-label', 'What the supervisor checks');
  for (const [v, words] of [['every', 'Every finished task (recommended)'], ['hard', 'Hard work only']]) {
    const o = el('option', undefined, words);
    o.value = v;
    level.append(o);
  }
  row.append(vendor, model, level);
  const warn = el('p', 'fo-set-help');
  const msg = el('p', 'fo-set-help');
  box.append(row, warn, msg);

  let choices = [];
  const paint = (data) => {
    choices = Array.isArray(data?.choices) ? data.choices : [];
    const s = data?.settings ?? { everyTask: true, provider: '', model: '' };
    vendor.replaceChildren();
    const auto = el('option', undefined, 'Automatic (another vendor than the worker)');
    auto.value = '';
    vendor.append(auto);
    for (const c of choices) {
      const o = el('option', undefined, c.up ? c.label : `${c.label} (not available now)`);
      o.value = c.id;
      vendor.append(o);
    }
    vendor.value = s.provider;
    const picked = choices.find((c) => c.id === s.provider);
    model.replaceChildren();
    const strongest = el('option', undefined, 'Strongest model');
    strongest.value = '';
    model.append(strongest);
    for (const m of picked?.models ?? []) {
      const o = el('option', undefined, m);
      o.value = m;
      model.append(o);
    }
    model.value = s.model;
    model.disabled = picked === undefined;
    level.value = s.everyTask ? 'every' : 'hard';
    warn.textContent = picked === undefined
      ? ''
      : `When ${picked.label} also does the work, it reviews its own vendor's work -- allowed, and marked as a warning on the review.`;
  };

  const send = async (body) => {
    msg.textContent = 'Saving…';
    msg.className = 'fo-set-help';
    try {
      const data = await host.api('/api/supervisor', { method: 'POST', body: JSON.stringify(body) });
      if (data?.ok !== true) throw new Error(data?.error ?? 'the daemon did not save it');
      paint(data);
      msg.textContent = 'Saved.';
    } catch (e) {
      msg.textContent = `Not saved: ${String((e && e.message) || e)}`;
      msg.className = 'fo-set-help fo-err';
    }
  };
  const current = () => ({ provider: vendor.value, model: model.value, everyTask: level.value === 'every' });
  vendor.onchange = () => send({ ...current(), model: '' });
  model.onchange = () => send(current());
  level.onchange = () => send(current());

  host.api('/api/supervisor').then(paint).catch((e) => {
    msg.textContent = `The supervisor setting could not be read: ${String((e && e.message) || e)}`;
    msg.className = 'fo-set-help fo-err';
  });
  return box;
}

/**
 * Default models and qualities for renders (src/generation-defaults.ts). Per kind: the default
 * model, and for any model its default quality. The lists are the app's own; every change is
 * sent at once and the daemon's answer is drawn back, so what shows is what is stored.
 */
function genDefaultsSection(host) {
  const box = el('div', 'fo-set-sub');
  const msg = el('p', 'fo-set-help');
  const rows = el('div');
  box.append(rows, msg);
  // Which model's quality each kind shows; the default model until another is picked.
  const shown = {};

  const paint = (data) => {
    const settings = data?.settings ?? {};
    const catalog = data?.catalog ?? {};
    const builtin = data?.builtin ?? {};
    rows.replaceChildren();
    for (const [kind, words] of [['image', 'Pictures'], ['video', 'Video']]) {
      const models = Array.isArray(catalog[kind]) ? catalog[kind] : [];
      const mine = settings[kind] ?? { model: '', quality: {} };
      const base = builtin[kind] ?? { model: '', quality: '' };
      const row = el('div', 'fo-dict-row');
      const name = el('label', 'fo-set-label', words);
      name.style.minWidth = '64px';
      row.append(name);
      const model = el('select', 'fo-set-select fo-dict-provider');
      model.setAttribute('aria-label', `${words}: default model`);
      const auto = el('option', undefined, base.model === '' ? "Built-in (the app's own choice)" : `Built-in (${base.model})`);
      auto.value = '';
      model.append(auto);
      for (const m of models) {
        const o = el('option', undefined, m.id);
        o.value = m.id;
        model.append(o);
      }
      // A stored model the app no longer lists is still what renders use: shown, never as "Built-in".
      if (mine.model !== '' && !models.some((m) => m.id === mine.model)) {
        const gone = el('option', undefined, `${mine.model} (not offered now)`);
        gone.value = mine.model;
        model.append(gone);
      }
      model.value = mine.model;
      const of = el('select', 'fo-set-select fo-dict-provider');
      of.setAttribute('aria-label', `${words}: quality of which model`);
      for (const m of models) {
        const o = el('option', undefined, `Quality for ${m.id}`);
        o.value = m.id;
        of.append(o);
      }
      const current = models.some((m) => m.id === shown[kind]) ? shown[kind] : mine.model || base.model || models[0]?.id || '';
      of.value = current;
      const quality = el('select', 'fo-set-select fo-dict-provider');
      quality.setAttribute('aria-label', `${words}: default quality`);
      const plain = el('option', undefined, base.quality === '' ? "Built-in (the app's own choice)" : `Built-in (${base.quality})`);
      plain.value = '';
      quality.append(plain);
      for (const q of models.find((m) => m.id === current)?.qualities ?? []) {
        const o = el('option', undefined, q);
        o.value = q;
        quality.append(o);
      }
      const kept = mine.quality?.[current] ?? '';
      if (kept !== '' && ![...quality.options].some((o) => o.value === kept)) {
        const gone = el('option', undefined, `${kept} (not offered now)`);
        gone.value = kept;
        quality.append(gone);
      }
      quality.value = kept;
      // Model ids are long: as wide as their text, never cut.
      model.style.width = of.style.width = quality.style.width = 'auto';
      model.disabled = of.disabled = quality.disabled = models.length === 0;
      const next = (change) => send({ ...settings, [kind]: { model: mine.model, quality: { ...mine.quality }, ...change } });
      model.onchange = () => {
        shown[kind] = model.value;
        next({ model: model.value });
      };
      of.onchange = () => {
        shown[kind] = of.value;
        paint(data);
      };
      quality.onchange = () => {
        const all = { ...mine.quality };
        if (quality.value === '') delete all[current];
        else all[current] = quality.value;
        next({ quality: all });
      };
      row.append(model, of, quality);
      rows.append(row);
    }
    if (!['image', 'video'].some((k) => Array.isArray(catalog[k]) && catalog[k].length > 0)) {
      msg.textContent = "The app's list of models could not be read, so nothing can be chosen now. Connect the app and open this again.";
      msg.className = 'fo-set-help fo-err';
    }
  };

  const send = async (body) => {
    msg.textContent = 'Saving…';
    msg.className = 'fo-set-help';
    try {
      const data = await host.api('/api/generation-defaults', { method: 'POST', body: JSON.stringify(body) });
      if (data?.ok !== true) throw new Error(data?.error ?? 'the daemon did not save it');
      msg.textContent = 'Saved.';
      paint(data);
    } catch (e) {
      msg.textContent = `Not saved: ${String((e && e.message) || e)}`;
      msg.className = 'fo-set-help fo-err';
    }
  };

  host.api('/api/generation-defaults').then(paint).catch((e) => {
    msg.textContent = `The default models could not be read: ${String((e && e.message) || e)}`;
    msg.className = 'fo-set-help fo-err';
  });
  return box;
}

/** The one daily limit on Google spending (src/google-budget.ts). Only this field changes it. */
function googleLimitRow(host) {
  const box = el('div');
  const row = el('div', 'fo-dict-row');
  const input = el('input', 'fo-set-text');
  input.type = 'number';
  input.min = '0';
  input.max = '100';
  input.step = '0.5';
  input.setAttribute('aria-label', 'Daily Google limit in dollars');
  const save = el('button', 'fo-btn', 'Save');
  save.type = 'button';
  const note = el('p', 'fo-set-help');
  row.append(el('strong', 'fo-set-provname', 'Google, $ per day'), input, save);
  box.append(row, note);
  const paint = (s) => {
    input.value = String(s.limitUsd);
    // The live voice on the ChatGPT subscription costs Google nothing: its line is the subscription's own limit.
    const onPlan = s.live === 'chatgpt';
    const used = s.chatgpt?.usedPercent;
    const last = s.chatgpt?.lastTalk;
    const plan = !onPlan
      ? ''
      : typeof used !== 'number'
        ? ' Live voice runs on the ChatGPT subscription; its limit is read when a talk opens.'
        : ` Live voice runs on the ChatGPT subscription: ${Math.round(used)} % of its limit used, ${Math.max(0, 100 - Math.round(used))} % left${s.chatgpt.resetsAt ? `, renewed ${new Date(s.chatgpt.resetsAt * 1000).toLocaleDateString()}` : ''}.${last ? ` The last talk took ${Math.max(1, Math.round(last.seconds / 60))} min${typeof last.usedBefore === 'number' ? ` and ${Math.max(0, Math.round(used - last.usedBefore))} % of the limit` : ''}.` : ''}`;
    note.textContent = `${onPlan ? 'Dictation and read-aloud' : 'Live voice, dictation and read-aloud'}. Spent today: ${s.spentUsd.toFixed(2)} $ of ${s.limitUsd} $.${plan}`;
    note.className = 'fo-set-help';
  };
  const failed = (e) => {
    note.textContent = String((e && e.message) || e);
    note.className = 'fo-set-help fo-err';
  };
  host.api('/api/voice/budget').then(paint, failed);
  save.onclick = () => {
    host.api('/api/voice/budget', { method: 'POST', body: JSON.stringify({ limitUsd: input.value === '' ? null : Number(input.value) }) }).then(paint, failed);
  };
  return box;
}

function dictationSection(host, status) {
  const box = el('div', 'fo-set-sub');
  const row = el('div', 'fo-dict-row');
  row.append(el('strong', 'fo-set-provname', 'Dictation'));

  const provider = el('select', 'fo-set-select fo-dict-provider');
  provider.setAttribute('aria-label', 'Dictation provider');
  const gem = el('option', undefined, 'Gemini');
  gem.value = 'gemini';
  provider.append(gem);
  row.append(provider);

  const badge = stateBadge('no-key', 'No key');
  badge.classList.add('fo-dict-badge');

  // The daemon's own words for why it is off. Never composed here: off by the
  // key RULE and off for want of a key send the operator to different places,
  // and only the daemon knows which it is.
  const reason = el('p', 'fo-set-help');
  const msg = el('p', 'fo-set-help');

  /** Redraw the state half from one status read. */
  const paint = (voice) => {
    const ok = voice?.available === true;
    badge.dataset['state'] = ok ? 'ready' : 'no-key';
    badge.textContent = ok ? 'Ready' : 'No key';
    reason.textContent = ok ? '' : (voice?.why ?? '');
  };
  paint(status?.voice);

  const names = Array.isArray(status?.voice?.keyNames) ? status.voice.keyNames : [];
  if (names.length === 0) {
    // A daemon that does not report the names. Said out loud rather than drawn
    // as an empty form: a field that cannot know what name to save under is
    // worse than no field, because it looks like it worked.
    row.append(badge);
    box.append(
      row,
      el('p', 'fo-set-help fo-err', 'This daemon does not say which key dictation uses, so there is nothing to fill in here.'),
    );
    return box;
  }

  const value = el('input', 'fo-set-text fo-set-grow');
  // Same rules as the provider key field: write-only on screen, never offered
  // to the browser's autofill, and emptied whatever the outcome.
  value.type = 'password';
  value.placeholder = (status?.voice?.keySource ?? null) === null ? 'Paste the key' : '•••••••••••• (paste to replace)';
  value.autocomplete = 'off';
  value.spellcheck = false;
  value.setAttribute('aria-label', 'API key for dictation');

  const saveBtn = el('button', 'fo-btn', 'Save');
  saveBtn.type = 'button';
  // Off until the saved names are read: saving blind could store a second
  // copy under the other spelling the daemon accepts.
  saveBtn.disabled = true;
  // Where the live key comes from, beside the badge -- without it a key from
  // the environment has no Remove and nothing says why.
  const source = el('span', 'fo-set-keydate');
  const showSource = (src) => {
    source.textContent = src === 'store' ? 'saved here' : src === 'env' ? 'from your environment' : '';
  };
  showSource(status?.voice?.keySource ?? null);
  row.append(value, saveBtn, source, badge);
  box.append(row, reason, msg, googleLimitRow(host));

  /** Which of the daemon's names is already in the store, or null. */
  let savedName = null;

  /** Re-read the daemon and say whether dictation is actually on now. */
  async function refresh() {
    try {
      const s = await host.api('/api/status');
      paint(s?.voice);
      showSource(s?.voice?.keySource ?? null);
      if (s?.voice?.available === true) {
        msg.textContent = 'Dictation is on -- no restart.';
        msg.className = 'fo-set-help';
      } else {
        // Stored and STILL off is a real outcome -- the key rule can forbid
        // spending it. Reporting "saved" alone would send the owner looking for
        // a microphone that is deliberately hidden.
        msg.textContent = `Key saved, but dictation is still off: ${s?.voice?.why ?? 'reason not reported'}`;
        msg.className = 'fo-set-help fo-err';
      }
    } catch (e) {
      // Never read as "it failed": the key is on disk by this point, and an
      // operator told otherwise retypes a key that is already stored.
      msg.textContent = `Key saved, but the daemon's state could not be re-read: ${String((e && e.message) || e)}`;
      msg.className = 'fo-set-help fo-err';
    }
  }

  saveBtn.onclick = async () => {
    const secret = value.value;
    if (secret === '') {
      msg.textContent = 'Paste a key first.';
      msg.className = 'fo-set-help fo-err';
      return;
    }
    saveBtn.disabled = true;
    msg.textContent = 'Saving…';
    msg.className = 'fo-set-help';
    try {
      // The name already in the store wins, so replacing a key does not leave a
      // second copy under the other spelling the daemon accepts.
      const data = await host.api('/api/keys', {
        method: 'PUT',
        body: JSON.stringify({ name: savedName ?? names[0], value: secret }),
      });
      if (data.ok !== true) {
        msg.textContent = data.error ?? 'Could not save.';
        msg.className = 'fo-set-help fo-err';
        return;
      }
      savedName = savedName ?? names[0];
      value.placeholder = '•••••••••••• (paste to replace)';
      await refresh();
      keysChanged();
    } catch (e) {
      msg.textContent = String((e && e.message) || e);
      msg.className = 'fo-set-help fo-err';
    } finally {
      // Cleared whatever happened: a key left in a field is a key in the DOM
      // for as long as the panel stays open.
      value.value = '';
      saveBtn.disabled = false;
    }
  };

  void (async () => {
    try {
      const data = await host.api('/api/keys');
      if (!Array.isArray(data.keys)) throw new Error('unexpected reply');
      if (data.unavailable) {
        // Fails closed and SAYS so, like the key section: typing into a store
        // that cannot hold anything is the worst available outcome.
        value.remove();
        saveBtn.remove();
        msg.textContent = `Keys cannot be saved here: ${data.unavailable}`;
        msg.className = 'fo-set-help fo-err';
        return;
      }
      savedName = names.find((n) => data.keys.some((k) => k.name === n)) ?? null;
      saveBtn.disabled = false;
      if (savedName !== null) {
        const del = el('button', 'fo-btn fo-btn-quiet', 'Remove');
        del.type = 'button';
        del.title = 'Remove the key saved here for dictation';
        del.onclick = async () => {
          del.disabled = true;
          try {
            const r = await host.api(`/api/keys?name=${encodeURIComponent(savedName)}`, { method: 'DELETE' });
            if (r.ok !== true) {
              msg.textContent = r.error ?? 'Could not remove the key.';
              msg.className = 'fo-set-help fo-err';
              del.disabled = false;
              return;
            }
            savedName = null;
            del.remove();
            value.placeholder = 'Paste the key';
            keysChanged();
            // Re-read and SAY what is true now, in one message: a key in the
            // environment can still be serving dictation after this one is gone.
            try {
              const s = await host.api('/api/status');
              paint(s?.voice);
              showSource(s?.voice?.keySource ?? null);
              msg.textContent =
                s?.voice?.available === true
                  ? 'Saved key removed. Dictation is still on, from a key in your environment.'
                  : 'Saved key removed. Dictation is off.';
              msg.className = 'fo-set-help';
            } catch (e) {
              msg.textContent = `Saved key removed, but the daemon's state could not be re-read: ${String((e && e.message) || e)}`;
              msg.className = 'fo-set-help fo-err';
            }
          } catch (e) {
            msg.textContent = String((e && e.message) || e);
            msg.className = 'fo-set-help fo-err';
            del.disabled = false;
          }
        };
        saveBtn.after(del);
      }
    } catch (e) {
      // Not "none saved": the list did not load. Saving blind could store a
      // second copy under the other accepted spelling, so this is said rather
      // than swallowed.
      msg.textContent = `Could not read which keys are saved (${String((e && e.message) || e)}).`;
      msg.className = 'fo-set-help fo-err';
    }
  })();

  return box;
}

export { applyAppearance };
