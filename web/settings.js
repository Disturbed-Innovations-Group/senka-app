/**
 * Settings: one panel, three kinds of value.
 *
 * The organising idea is not the categories a user sees -- it is WHERE each
 * value lives, because that alone decides what happens when they change it:
 *
 *   device   kept in this browser. Takes effect immediately.
 *   session  written into the session record at creation. Takes effect on the
 *            NEXT session, never the open one.
 *   daemon   read by the daemon at startup. Takes effect after a restart.
 *
 * That distinction is the single most common way a settings panel lies. You
 * flip something, nothing happens, and you conclude it is broken -- when in
 * fact it applies to a session that does not exist yet. So every control here
 * carries its scope, and the panel prints what that scope means in words.
 *
 * API KEYS CAN NOW BE TYPED HERE. That reverses what this comment used to say,
 * and the reason it used to say it was real: a field holding a secret puts that
 * secret through the UI, the DOM and any screenshot. The reversal is deliberate,
 * because the alternative was worse -- keys arrived only from a second
 * repository's secrets.ps1, so this daemon could not run without it, and an
 * operator with an API key and no PowerShell had no way in at all.
 *
 * The original risk is ANSWERED rather than dismissed, in four ways:
 *
 *   - The field is WRITE-ONLY. It is an <input type="password">, it is cleared
 *     from the DOM the moment the value is sent, and no settings scope persists
 *     it -- not localStorage, not the session record, nowhere.
 *   - Nothing ever reads one back. No endpoint returns a key value or any
 *     fragment of one: not a last-4, not a length. A panel that shows part of a
 *     secret teaches the reader that the rest is safe to show. Presence plus the
 *     date it was saved answers the only question this panel actually has.
 *   - On disk it is encrypted (AES-256-GCM under a DPAPI-wrapped key, bound to
 *     this Windows account) and the daemon's policy denies any worker that asks
 *     to read the file, exactly as it denies .env.
 *   - The daemon's log redactor is told the exact values, so one appearing in an
 *     error line is scrubbed even when its shape is unfamiliar.
 *
 * Two things still deliberately CANNOT be set here:
 *
 *   - The access token's value. It can be seen to exist and be replaced, never
 *     read -- and unlike an API key, nothing about this machine's setup ever
 *     required typing it in.
 *   - Anything that would let auto-approval cover irreversible deletion. That
 *     is not a preference.
 */

/** The far end of a width slider: no cap at all, as wide as the window. */
export const WIDTH_FULL = 1600;

function formatWidth(v) {
  return v >= WIDTH_FULL ? 'Full width' : `${v} px`;
}

/** A width slider's value as the CSS cap it stands for. */
export function widthCss(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '880px';
  return n >= WIDTH_FULL ? '100%' : `${n}px`;
}

/**
 * A colour setting's value as CSS, or null for "the theme's own colour".
 *
 * Only a full #rrggbb passes -- the one shape <input type="color"> produces.
 * Anything else (the empty default, a value from an older build, a hand-edited
 * localStorage) means "no override", so a bad value can never paint the page
 * with something the theme did not choose.
 */
export function colorCss(v) {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : null;
}

/** Each colour setting and the CSS variable it overrides on the shell. */
export const COLOR_VARS = {
  colorBg: '--fo-bg',
  colorChat: '--fo-chat-bg',
  colorMsg: '--fo-msg-bg',
};

/** Everything the panel can change, and where each value lives. */
export const SCHEMA = [
  {
    id: 'appearance',
    title: 'Appearance',
    note: 'This device. Changes apply straight away.',
    scope: 'device',
    items: [
      {
        key: 'theme',
        label: 'Theme',
        type: 'choice',
        default: 'dark',
        options: [
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Light' },
          { value: 'contrast', label: 'High contrast' },
          { value: 'system', label: 'Match the system' },
        ],
        help: 'The same values VS Code uses, so the editor panel does not sit two shades off its host.',
      },
      {
        // Key kept as `scale` so a size saved before the split still applies to
        // the interface rather than silently resetting to 100%.
        key: 'scale',
        label: 'UI text size',
        type: 'range',
        default: 1,
        min: 0.85,
        max: 1.5,
        step: 0.05,
        format: (v) => `${Math.round(v * 100)}%`,
        help: 'The rail, the header, buttons, menus and this panel.',
      },
      {
        key: 'textScale',
        label: 'Conversation text size',
        type: 'range',
        default: 1,
        min: 0.85,
        max: 1.8,
        step: 0.05,
        format: (v) => `${Math.round(v * 100)}%`,
        help:
          'The conversation in the middle and the box you type into. Separate from the interface, so ' +
          'the text you read all day can be large without the controls around it growing too.',
      },
      {
        key: 'density',
        label: 'Spacing',
        type: 'choice',
        default: 'normal',
        options: [
          { value: 'normal', label: 'Normal' },
          { value: 'compact', label: 'Compact' },
        ],
        help: 'Compact fits more of the conversation on screen without changing the text size.',
      },
      /**
       * One width, the composer's (owner, 2026-10-15). The conversation itself
       * -- your messages, the work, the answers -- spans the window, like the
       * Claude Code panel in VS Code; from 2026-10-05 until then each of the
       * three had a slider of its own, and at their 880px default a wide
       * screen was a strip of work down the middle with both sides empty. The
       * far end of the slider means "as wide as the window" (WIDTH_FULL).
       */
      {
        key: 'widthComposer',
        label: 'Width of the input box',
        type: 'range',
        default: 880,
        min: 480,
        max: 1600,
        step: 40,
        format: formatWidth,
        help: 'The box you type into, floating over the bottom of the conversation.',
      },
      /**
       * Three colours (owner, 2026-10-06): the page, the conversation behind
       * the messages, and the messages themselves. Empty means the theme's own
       * colour, so switching theme still works until a colour is picked, and
       * Reset hands the choice back to the theme.
       */
      {
        key: 'colorBg',
        short: 'Background',
        label: 'Background colour',
        type: 'color',
        default: '',
        themeVar: '--fo-bg',
        help: 'The page behind everything: the header, the sides and the conversation.',
      },
      {
        key: 'colorChat',
        short: 'Chat',
        label: 'Conversation background',
        type: 'color',
        default: '',
        themeVar: '--fo-bg',
        help: 'The conversation area in the middle, behind the messages.',
      },
      {
        key: 'colorMsg',
        short: 'Messages',
        label: 'Message background',
        type: 'color',
        default: '',
        themeVar: '--fo-panel',
        help: 'The boxes your messages and the answers sit in.',
      },
    ],
  },

  {
    id: 'behaviour',
    title: 'How work is done',
    note: 'Written into each new session. The conversation already open keeps the settings it started with.',
    scope: 'session',
    items: [
      {
        key: 'autoApprove',
        label: 'Run git cleanup without asking',
        type: 'toggle',
        default: true,
        help:
          'reset --hard, clean -f, stash and checkout . run unattended -- git still holds the content. ' +
          'Deleting files or database rows ALWAYS stops and asks, whatever this says.',
      },
      {
        key: 'proveBeforeDone',
        label: 'Require proof before a worker may finish',
        type: 'toggle',
        default: true,
        help:
          "The worker runs this repository's own proof when it calls done. A failing proof sends it back " +
          'to fix the error rather than ending the turn. A repository with no proof command reports that ' +
          'plainly instead of passing.',
      },
      {
        key: 'reviewWrites',
        label: 'Show every file change as a diff first',
        type: 'toggle',
        default: false,
        help: 'Nothing reaches the disk until you accept it. Slower, and the only way to see every edit.',
      },
      {
        key: 'delegate',
        label: 'Let a worker hand off a sub-task',
        type: 'toggle',
        default: true,
        help:
          'A worker that would need to read forty files to answer one question can ask another worker ' +
          'instead, and gets back only the answer. The sub-task cannot write, and cannot delegate further.',
      },
    ],
  },

  {
    id: 'models',
    title: 'Models',
    note: 'Which model answers what. Applies to new sessions.',
    scope: 'session',
    items: [
      {
        key: 'preferLight',
        label: 'Simple questions',
        type: 'provider',
        default: '',
        help: 'Lookups and short answers. Empty means let the system choose.',
      },
      {
        key: 'preferStandard',
        label: 'Ordinary work',
        type: 'provider',
        default: '',
        help: 'Most tasks land here.',
      },
      {
        key: 'preferAside',
        label: 'Side questions',
        type: 'provider',
        default: '',
        help: 'Asked with "btw" while a worker runs; answered apart, never part of its task. Empty means a fast model.',
      },
      {
        key: 'preferHard',
        label: 'Hard work',
        type: 'provider',
        default: '',
        help:
          'Security, migrations, money, concurrency, debugging. When a request sits between two classes ' +
          'the system takes the higher one -- a hard task on a weak model fails invisibly.',
      },
    ],
  },

  {
    // Daemon-owned: one choice for every project and session (src/supervisor-settings.ts).
    id: 'supervisor',
    title: 'Supervisor',
    note: 'A second model that checks the work. Held by the daemon, for every project. Applies to the next turn.',
    scope: 'daemon',
    items: [{ key: 'supervisor', type: 'supervisor' }],
  },

  {
    // Daemon-owned: what a render uses when the request names nothing (src/generation-defaults.ts).
    id: 'gendefaults',
    title: 'Default models',
    note:
      'The model and quality a picture or a video is made with when you name none. What you say in a request ' +
      '("with GPT in 4K") always wins; a model named alone takes its own default quality. Applies to the next render.',
    scope: 'daemon',
    items: [{ key: 'gendefaults', type: 'gendefaults' }],
  },

  {
    id: 'profile',
    title: 'Your profile',
    note: 'Held by the daemon, not this browser. Applies straight away.',
    // 'daemon' because the daemon owns these values. Device or session scope
    // would route them through save() into localStorage.
    scope: 'daemon',
    items: [
      {
        key: 'profileCard',
        label: 'Picture, name and role',
        type: 'profile',
        help:
          'Shown at the foot of the rail. Your picture is shrunk to 256 pixels before it is sent, so a ' +
          'photo straight off a phone is fine. Everyone working on this machine shares one profile.',
      },
    ],
  },

  {
    id: 'accounts',
    // ONE heading. The group used to carry a title AND an item label with its
    // own help text -- "Accounts", then "Signed-in tools" -- and the owner read
    // two headers stacked over one list as noise (2026-10-01).
    title: 'Models',
    note: 'The subscriptions and keys Senka works with, and which model runs at each level.',
    // 'daemon' for the same reason as keys and providers: the daemon owns this
    // state, and anything device- or session-scoped is routed through `save()`
    // into localStorage. An email and a plan have no business being stored by
    // a browser.
    scope: 'daemon',
    items: [
      {
        key: 'accounts',
        type: 'accounts',
      },
    ],
  },

  {
    /**
     * The app Senka is bridged to (config/copilot-bridge.json): its MCP key,
     * the link to make one, and whether it is connected. ONE section, reached
     * from the Accounts tab and from the rail (MCP card, Copilot section), so
     * the two ways in can never grow two forms that drift apart.
     * 'daemon': the key goes to the daemon's encrypted store, never here.
     */
    id: 'appkey',
    title: 'App connection',
    note: 'Connect your account in the app: make an MCP key there and paste it here. Encrypted on this machine and never shown again.',
    scope: 'daemon',
    items: [{ key: 'appKey', type: 'appkey' }],
  },

  {
    /**
     * API keys: pick a provider, paste a key, Add.
     *
     * This was a card per model repeating every provider already listed under
     * Models, each with its own model-id field and switch -- the owner asked
     * what the section was for at all (2026-10-01). Models, levels and the
     * on/off switch now live on the Models rows; this is only where a key goes
     * in and where the saved ones are listed.
     *
     * 'daemon' because the daemon owns the value, NOT this browser. Marking it
     * device- or session-scoped would route it through `save()` into
     * localStorage, which is the one thing the header promises cannot happen.
     */
    id: 'keys',
    title: 'API keys',
    note: 'Encrypted on this machine and never shown again. A key saved here wins over one from your environment.',
    scope: 'daemon',
    items: [
      {
        // No label or help: the group title and note above already say it, and
        // a second heading under the first is what made this read twice.
        key: 'apiKeys',
        type: 'secret',
      },
    ],
  },

  {
    /**
     * Dictation's key, in its own group rather than on a model card.
     *
     * Every other key field in this panel is drawn inside a provider card, from
     * that provider's own key names. Dictation is not a provider -- the daemon
     * transcribes speech itself -- so its key name appeared on no card, and the
     * panel offered no way to type it at all: the only way in was the launch
     * script. Measured 2026-09-29, with the owner looking for the field.
     *
     * 'daemon' for the same reason as keys: the daemon owns the value, and a
     * device- or session-scoped item is routed through `save()` into
     * localStorage, which is the one thing a key must never touch.
     */
    id: 'dictation',
    title: 'Dictation',
    note: 'Speech is transcribed by the daemon on this machine, with its own key.',
    scope: 'daemon',
    items: [
      {
        // No label or help: the group title and note above already say it, and
        // the field itself names what the daemon is looking for.
        key: 'dictationKey',
        type: 'dictation',
      },
    ],
  },

  {
    id: 'cost',
    // Counted in tokens, not dollars (owner, 2026-10-01): most providers are
    // subscriptions, so a price reads $0 while the work is real.
    title: 'Tokens',
    note: 'This device.',
    scope: 'device',
    items: [
      {
        key: 'showCost',
        label: 'Show how many tokens each turn used',
        type: 'choice',
        default: 'turn',
        options: [
          { value: 'turn', label: 'After every turn' },
          { value: 'total', label: 'Session total only' },
          { value: 'never', label: 'Never' },
        ],
      },
      {
        // A new key, not `warnAbove`: a stored dollar value (0..5) read as a
        // token count would be a threshold of five tokens.
        key: 'warnAboveTokens',
        label: 'Warn before a turn likely to use more than',
        type: 'range',
        default: 0,
        min: 0,
        max: 2_000_000,
        step: 50_000,
        format: (v) => (v === 0 ? 'no warning' : `${(v / 1000).toLocaleString()}k tokens`),
        help: 'Asking five models at once is five times the tokens. This is the one place that shows before, not after.',
      },
    ],
  },

  {
    id: 'parallel',
    title: 'Working in parallel',
    note: 'This device.',
    scope: 'device',
    items: [
      {
        key: 'maxWorkers',
        label: 'Most workers at once',
        type: 'range',
        default: 5,
        min: 1,
        max: 8,
        step: 1,
        format: (v) => `${v}`,
        help: 'Applies to Consensus, Split work and Same task to all. Each worker is a separate bill.',
      },
      {
        key: 'excludeExpensive',
        label: 'Leave the expensive models out of parallel runs',
        type: 'toggle',
        default: false,
        help: 'Consensus and Same task to all then use the cheaper models only. A single turn is unaffected.',
      },
    ],
  },

  {
    id: 'history',
    title: 'History',
    note: 'Sessions are kept until you delete them. Nothing is removed automatically.',
    scope: 'device',
    items: [
      {
        key: 'foldAt',
        label: 'Fold the conversation past',
        type: 'range',
        default: 400,
        min: 100,
        max: 800,
        step: 50,
        format: (v) => `${v} KB`,
        help:
          'Older messages are replaced by a summary the daemon writes from the record. The first message ' +
          'is never dropped, and recent ones stay verbatim.',
      },
    ],
  },
];

/**
 * Control types whose value must never enter this browser's storage.
 *
 * `secret` holds an API key; `providers` holds configuration the daemon owns.
 * Neither has a `default`, so without this list `defaults()` would give each one
 * `undefined`, the key would exist in the stored object, and the first change
 * would write a real value into localStorage -- a secret persisted in the
 * browser, which is the one thing the header of this file promises cannot happen.
 *
 * Enforced here rather than trusted to the renderer: a mechanism is what makes
 * that promise true, and a convention is what makes it true until someone
 * forgets.
 */
const DAEMON_OWNED = new Set(['secret', 'providers', 'profile', 'accounts', 'dictation', 'supervisor', 'gendefaults', 'appkey']);

/** Whether a control's value belongs to the daemon rather than to this browser. */
export function isDaemonOwned(item) {
  return DAEMON_OWNED.has(item.type);
}

/** Defaults, flattened. Daemon-owned controls are absent on purpose. */
export function defaults() {
  const out = {};
  for (const group of SCHEMA) {
    for (const item of group.items) {
      if (isDaemonOwned(item)) continue;
      out[item.key] = item.default;
    }
  }
  return out;
}

const STORE_KEY = 'fo-settings';

/**
 * Read the stored settings, merged over the defaults.
 *
 * Merged rather than replaced, so a setting added after someone last saved does
 * not come back undefined -- which reads as a broken control rather than a new
 * one.
 */
export function load() {
  const base = defaults();
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw === null) return base;
    const saved = JSON.parse(raw);
    for (const [k, v] of Object.entries(saved)) {
      if (k in base) base[k] = v;
    }
    // Before the split, one `scale` sized the conversation too. Someone who had
    // raised it to read comfortably must not see the conversation shrink back
    // to 100% the day the second slider appears.
    if (!('textScale' in saved) && typeof saved.scale === 'number') {
      base.textScale = saved.scale;
    }
    // Before the split, one `width` choice capped everything. Someone who had
    // picked full width must not see the composer snap back to the reading
    // column. (The three widths of the conversation itself are gone since
    // 2026-10-15 -- it always spans the window -- so a saved value for them is
    // no key of the defaults and is dropped, here and by save().)
    if (saved.width === 'full' && !('widthComposer' in saved)) base.widthComposer = WIDTH_FULL;
  } catch {
    // A private window, cleared storage, or a corrupt value. The defaults are
    // correct; losing a preference is not worth failing the page over.
  }
  return base;
}

/**
 * Write the device and session settings.
 *
 * Daemon-owned keys are STRIPPED before the write, not merely left unset by the
 * renderer. Two barriers rather than one, because the cost of the two failing
 * differs by a lot: a lost preference is an annoyance, and an API key written to
 * localStorage is a secret sitting in the browser where the header of this file
 * promises it never is.
 */
export function save(values) {
  const allowed = defaults();
  const safe = {};
  for (const [k, v] of Object.entries(values)) {
    if (k in allowed) safe[k] = v;
  }
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(safe));
    return true;
  } catch {
    return false;
  }
}

/**
 * Put the device-scoped values into effect.
 *
 * Only ever touches CSS custom properties and data attributes on the shell --
 * never the layout itself, so a future change to the markup cannot silently
 * stop a setting from applying.
 */
export function applyAppearance(shell, values) {
  shell.dataset['theme'] = values.theme ?? 'dark';
  shell.dataset['density'] = values.density ?? 'normal';
  shell.style.setProperty('--fo-measure-composer', widthCss(values.widthComposer ?? 880));
  shell.style.setProperty('--fo-scale', String(values.scale ?? 1));
  shell.style.setProperty('--fo-text-scale', String(values.textScale ?? 1));
  // Removed rather than set to a fallback when unchosen: the theme block's own
  // value (or, for the two new variables, the var() fallback in the stylesheet)
  // then applies, so a theme switch is never pinned by a colour nobody picked.
  for (const [key, cssVar] of Object.entries(COLOR_VARS)) {
    const c = colorCss(values[key]);
    if (c === null) shell.style.removeProperty(cssVar);
    else shell.style.setProperty(cssVar, c);
  }
}
