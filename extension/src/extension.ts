/**
 * The editor client.
 *
 * It holds NO logic. It sends text to the daemon, renders what comes back, and
 * shows diffs using the editor's own viewer. Every decision -- which model runs,
 * what policy allows, what the conversation is -- stays in the daemon.
 *
 * That constraint is the point. The moment this extension decides anything,
 * Senka is tied to one editor, which is the dependency the whole project
 * exists to remove. The browser client and this one must remain interchangeable.
 */

import * as vscode from 'vscode';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ProposalProvider, SENKA_SCHEME } from './diff.js';
import { insideFolder } from './inside.js';

interface Proposal {
  readonly id: string;
  readonly path: string;
  readonly before: string;
  readonly after: string;
  readonly isNew: boolean;
}

/**
 * What the daemon is actually reachable at, read rather than assumed.
 *
 * The default here was `http://127.0.0.1:7777` and the daemon serves HTTPS the
 * moment a Tailscale certificate exists -- which it does on this machine. So
 * the panel reported "Cannot reach the daemon at http://127.0.0.1:7777" with
 * `TypeError: fetch failed`, while the daemon was up and answering on the same
 * port. Measured 2026-09-22 from the owner's own screenshot; the scheme was
 * the entire fault and the port in the message was correct, which is exactly
 * what made it read as "the daemon is down".
 *
 * The discovery file already carries `scheme` and `port` -- it is written by
 * the process that knows both -- so the panel uses them. The `senka.url`
 * setting still wins when set, for a daemon on another machine.
 */
function daemonUrl(): string {
  const configured = vscode.workspace.getConfiguration('senka').get<string>('url') ?? '';
  if (configured !== '') return configured.replace(/\/$/, '');

  const d = discovery();
  if (d !== null) return `${d.scheme}://${d.host}:${d.port}`;

  // No file: the daemon is down, or predates the file. The old default is the
  // honest guess, and its failure message names an address to check.
  return 'http://127.0.0.1:7777';
}

function reviewWrites(): boolean {
  return vscode.workspace.getConfiguration('senka').get<boolean>('reviewWrites') ?? true;
}

interface Discovery {
  readonly scheme: string;
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

/**
 * The local daemon, as it describes itself.
 *
 * ONE reader for scheme, port and token, because they are one fact. Two
 * readers is how the panel ended up asking http://127.0.0.1:7777 for a token
 * it had read correctly -- right credential, wrong protocol, and a message
 * that said the daemon was unreachable while it was answering.
 *
 * Read fresh on every call rather than cached: the daemon restarts, and a
 * cached port or token from a previous run points at nothing.
 */
function discovery(): Discovery | null {
  try {
    const raw = readFileSync(join(homedir(), '.senka', 'daemon.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const o = parsed as { scheme?: unknown; host?: unknown; port?: unknown; token?: unknown };
    if (typeof o.port !== 'number') return null;
    return {
      scheme: o.scheme === 'https' ? 'https' : 'http',
      // The certificate's own name when there is one. A daemon serving HTTPS
      // under a Tailscale cert refuses https://127.0.0.1 outright, because no
      // IP is among that certificate's names.
      host: typeof o.host === 'string' && o.host !== '' ? o.host : '127.0.0.1',
      port: o.port,
      token: typeof o.token === 'string' ? o.token : '',
    };
  } catch {
    // Missing, unreadable, or caught half-written during a restart. The caller
    // falls back to its old default, which is what it did before this file
    // existed. The error is deliberately NOT logged: its message can quote
    // file content, and this file holds a token.
    return null;
  }
}

function daemonToken(): string {
  const configured = vscode.workspace.getConfiguration('senka').get<string>('token') ?? '';
  if (configured !== '') return configured;
  return discovery()?.token ?? '';
}

function authHeaders(): Record<string, string> {
  const t = daemonToken();
  return t === '' ? {} : { authorization: `Bearer ${t}` };
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${daemonUrl()}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...authHeaders(), ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return (await res.json()) as T;
}

class ChatView implements vscode.WebviewViewProvider {
  static readonly viewId = 'senka.chat';

  private view: vscode.WebviewView | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly proposals: ProposalProvider,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
    // Fetching the client is async, so the panel is filled once it arrives. The
    // offline page is produced by html() itself when the daemon is unreachable,
    // which keeps "no daemon" a visible state rather than a blank panel.
    void this.load(view, 0);

    // Only the two things the shared client cannot do itself: reach into the
    // editor to open a file, and show a real diff. Everything else -- sending,
    // status, the event stream -- the client does directly against the daemon.
    view.webview.onDidReceiveMessage(async (msg: { type: string; [k: string]: unknown }) => {
      try {
        if (msg['type'] === 'openFile') {
          await this.openFile(String(msg['path'] ?? ''), Number(msg['line'] ?? 0));
        } else if (msg['type'] === 'reviewProposal') {
          await this.reviewProposal(String(msg['id'] ?? ''), String(msg['path'] ?? ''));
        } else if (msg['type'] === 'confirm') {
          // A destructive command stops here. The modal is the editor's, so it
          // cannot be missed behind another tab the way an in-page button can.
          const choice = await vscode.window.showWarningMessage(
            String(msg['reason'] ?? 'This action needs approval.'),
            { modal: true, detail: 'This cannot be undone by the next turn.' },
            'Approve',
          );
          this.post({ type: 'confirmed', id: msg['id'], ok: choice === 'Approve' });
        }
      } catch (e) {
        void vscode.window.showErrorMessage(String(e));
      }
    });

    view.onDidDispose(() => {
      this.view = null;
      if (this.retryTimer !== null) clearTimeout(this.retryTimer);
      this.retryTimer = null;
    });
  }

  /**
   * Fill the panel, and keep trying while the daemon is not answering.
   *
   * The panel used to try once and then sit on the offline page until the
   * owner ran Reload Window. A daemon restart takes seconds -- on 2026-10-01 it
   * restarted at 10:02 and again at 10:08 -- so a window opened inside that gap
   * showed "Cannot reach the daemon" for the rest of the morning while the
   * daemon was up. Each attempt re-reads the discovery file through html(), so
   * the scheme, host and token of the NEW daemon are picked up, not the ones
   * that failed.
   */
  private async load(view: vscode.WebviewView, attempt: number): Promise<void> {
    this.retryTimer = null;
    try {
      const page = await this.html(view.webview, attempt);
      if (this.view !== view) return; // disposed while the fetch was in flight
      view.webview.html = page.html;
      if (page.online) return;
    } catch (e) {
      // Anything thrown outside html()'s own fetch guard. Logged and retried:
      // a rejected `void this.load()` would end the loop with nothing said,
      // under a page that still claims it is retrying.
      console.error('senka panel: load failed', e);
      if (this.view !== view) return;
    }
    // 3 s, 6 s, 9 s ... capped at 15 s: quick through a restart, quiet after.
    const delay = Math.min(15_000, 3_000 * (attempt + 1));
    this.retryTimer = setTimeout(() => void this.load(view, attempt + 1), delay);
  }

  private post(msg: unknown): void {
    void this.view?.webview.postMessage(msg);
  }

  focus(): void {
    void vscode.commands.executeCommand('senka.chat.focus');
  }

  /** Prefill the composer with the current selection and its location. */
  async askAboutSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || editor.selection.isEmpty) {
      void vscode.window.showInformationMessage('Select some code first.');
      return;
    }

    const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
    const from = editor.selection.start.line + 1;
    const to = editor.selection.end.line + 1;
    const text = editor.document.getText(editor.selection);
    const lang = editor.document.languageId;

    this.focus();
    this.post({
      type: 'prefill',
      text: `In ${rel}:${from}${to === from ? '' : `-${to}`}\n\n\`\`\`${lang}\n${text}\n\`\`\`\n\n`,
    });
  }

  /** Clear the panel and let the client start a fresh session. */
  newSession(): void {
    // The client owns the session; the extension only tells it to let go.
    this.post({ type: 'newSession' });
  }

  private async openFile(path: string, line: number): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder === undefined) return;
    const target = insideFolder(folder.uri.path, path);
    if (target === null) {
      void vscode.window.showWarningMessage(`Not opening ${path}: it is outside ${folder.name}`);
      return;
    }
    const uri = folder.uri.with({ path: target });
    const doc = await vscode.workspace.openTextDocument(uri).then(
      (d) => d,
      () => null,
    );
    if (doc === null) {
      void vscode.window.showWarningMessage(`Cannot open ${path}`);
      return;
    }
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    if (line > 0) {
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }
  }

  /**
   * Show a proposed change as a real diff, then accept or reject it.
   *
   * The choice is a modal: an ignored diff leaves the model waiting and the
   * session stuck, which from the outside looks like the daemon hanging.
   */
  private async reviewProposal(id: string, path: string): Promise<void> {
    let proposal: Proposal;
    try {
      proposal = await api<Proposal>(`/api/proposal/${id}`);
    } catch {
      void vscode.window.showWarningMessage('That proposal is no longer held by the daemon.');
      return;
    }

    this.proposals.set(id, proposal.before, proposal.after);

    const left = vscode.Uri.parse(`${SENKA_SCHEME}:${id}/before/${path}`);
    const right = vscode.Uri.parse(`${SENKA_SCHEME}:${id}/after/${path}`);
    await vscode.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      `${path} — proposed${proposal.isNew ? ' (new file)' : ''}`,
      { preview: true },
    );

    const choice = await vscode.window.showInformationMessage(
      `Apply the proposed change to ${path}?`,
      { modal: true },
      'Apply',
      'Reject',
    );

    if (choice === undefined) {
      // Dismissed. The proposal stays held so it can be reviewed again rather
      // than silently lost.
      return;
    }

    const accept = choice === 'Apply';
    const r = await api<{ ok: boolean; detail?: string; error?: string }>(
      `/api/proposal/${id}/${accept ? 'accept' : 'reject'}`,
      { method: 'POST' },
    ).catch((e: unknown) => ({ ok: false, error: String(e) }));

    this.proposals.clear(id);

    if (!r.ok) {
      void vscode.window.showErrorMessage(`Could not apply: ${r.error ?? 'unknown error'}`);
      return;
    }
    if (accept) await this.openFile(path, 0);
  }

  /**
   * The panel loads the SAME client the browser does, fetched from the daemon.
   *
   * Two copies of a UI is two places for a bug to hide in one of them. The
   * webview gets the shared app.js and app.css, overrides the colour variables
   * with the editor's theme tokens, and supplies the three host functions that
   * genuinely differ: how to call the daemon, how to follow its stream, and what
   * a file link does.
   */
  /**
   * Build the panel by INLINING the shared client rather than importing it.
   *
   * The first version loaded `${daemon}/app.js` with a dynamic import. That is
   * the natural shape -- one file, fetched from the daemon -- and it does not
   * work in a webview: the document's origin is `vscode-webview://`, so a remote
   * ES module import is refused no matter how the CSP is written, and the panel
   * fell back to its "cannot reach the daemon" message while the daemon was up.
   *
   * Fetching the file in the EXTENSION HOST instead sidesteps the whole problem:
   * Node has no CSP, the client arrives as text, and it is inlined under the
   * same nonce as the bootstrap. The browser and the panel still run the exact
   * same code -- which is the property worth protecting -- it just travels by a
   * different route.
   *
   * `blob:` is in `media-src` because MediaRecorder hands the microphone
   * recording over as a Blob; without it the panel has a dictate button that
   * cannot record.
   */
  private async html(webview: vscode.Webview, attempt: number): Promise<{ html: string; online: boolean }> {
    const nonce = Math.random().toString(36).slice(2);
    const url = daemonUrl();

    let appJs: string;
    let appCss: string;
    let settingsJs: string;
    let settingsUiJs: string;
    // A non-200 is a failure, not a client. Read as text it inlined an error
    // body as the panel -- and, now that success ends the retry loop, a daemon
    // answering 503 while it starts would have stopped the retries for good.
    // The timeout keeps an unreachable remote `senka.url` from stalling one
    // attempt for as long as the network stack cares to wait.
    const get = (path: string): Promise<string> =>
      fetch(`${url}${path}`, { headers: authHeaders(), signal: AbortSignal.timeout(5_000) }).then((r) => {
        if (!r.ok) throw new Error(`${path} -> HTTP ${r.status}${r.status === 401 ? ' (token rejected)' : ''}`);
        return r.text();
      });
    try {
      [appJs, appCss, settingsJs, settingsUiJs] = await Promise.all([
        get('/app.js'),
        get('/app.css'),
        get('/settings.js'),
        get('/settings-ui.js'),
      ]);
    } catch (e) {
      // undici reports every network failure as "fetch failed"; the reason --
      // connection refused vs a certificate that does not name this host --
      // is on `cause`, and it is the part that says what to fix.
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      const why = cause === undefined ? '' : ` (${cause.code ?? ''}${cause.code && cause.message ? ': ' : ''}${cause.message ?? ''})`;
      return { html: this.offlineHtml(url, `${String(e)}${why}`, attempt), online: false };
    }

    /**
     * Flatten a module for inlining into the webview.
     *
     * The webview's origin is `vscode-webview://`, where a remote ES import is
     * refused outright -- so every module is concatenated into one script and
     * its import/export syntax removed. Measured 2026-09-17: a dynamic import
     * here produced a panel reporting "cannot reach daemon" while the daemon
     * was up and answering.
     *
     * The import LINES are dropped rather than rewritten: after concatenation
     * every name they would have bound is already in scope.
     */
    const flatten = (src: string): string =>
      src
        .replace(/^\s*import\s[^;]*;\s*$/gm, '')
        .replace(/^export\s+(const|function|class|let)\b/gm, '$1')
        .replace(/^export\s*\{[^}]*\}\s*;?\s*$/gm, '');

    const csp = [
      "default-src 'none'",
      `style-src 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `connect-src ${url}`,
      `media-src blob: ${url}`,
      // blob: for pasted images: the composer's thumbnail and the conversation's
      // copy (fetched through host.blob) are both shown from blob: URLs.
      `img-src ${webview.cspSource} data: blob:`,
      `font-src ${webview.cspSource}`,
    ].join('; ');

    return { online: true, html: /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${appCss}</style>
<style>
  html, body { height: 100%; margin: 0; padding: 0; }
  #root { height: 100vh; }
  /* Wear the editor's colours rather than imitating them. */
  .fo-shell {
    --fo-bg: var(--vscode-sideBar-background);
    --fo-panel: var(--vscode-editor-background);
    --fo-raised: var(--vscode-textBlockQuote-background);
    --fo-line: var(--vscode-panel-border);
    --fo-ink: var(--vscode-foreground);
    --fo-dim: var(--vscode-descriptionForeground);
    --fo-accent: var(--vscode-textLink-foreground);
    --fo-ok: var(--vscode-charts-green);
    --fo-warn: var(--vscode-charts-yellow);
    --fo-bad: var(--vscode-errorForeground);
    /* Every token app.css defines must be mapped here, or its browser default
       leaks into the editor: --fo-on-accent is dark ink for the browser's
       cream accent, and on the editor's link blue it would be unreadable. */
    --fo-on-accent: var(--vscode-button-foreground);
    --fo-hover: var(--vscode-list-hoverBackground);
    --fo-send: var(--vscode-foreground);
    --fo-line-strong: var(--vscode-focusBorder);
    --fo-code: var(--vscode-editor-font-family);
    --fo-mono: var(--vscode-font-family);
    --fo-display: var(--vscode-font-family);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  .fo-primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: var(--vscode-button-background); }
  .fo-primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); border-color: var(--vscode-button-hoverBackground); }
  .fo-shell select, .fo-composer textarea { background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
  .fo-offline { padding: 24px; color: var(--vscode-descriptionForeground); line-height: 1.7; }
  .fo-offline code { font-family: var(--vscode-editor-font-family); }
  /* A light editor theme is a light page: app.css's own .fo-shell says
     color-scheme: dark, so without this the native controls stayed dark on a
     light editor and every light-dark() colour (the compass marks) took its
     dark-theme value -- pastel on white. VS Code names the theme kind on body. */
  body.vscode-light .fo-shell, body.vscode-high-contrast-light .fo-shell { color-scheme: light; }
</style>
</head>
<body>
<div id="root"></div>
<script type="module" nonce="${nonce}">
// Three ES modules, concatenated with their import/export syntax removed --
// this webview's origin refuses a remote import, so they cannot load each
// other. Settings come first: app.js receives them as a host field rather than
// importing them, for exactly this reason.
${flatten(settingsJs)}
${flatten(settingsUiJs)}
${appJs.replace(/^export function mount\b/m, 'function mount')}

const vscodeApi = acquireVsCodeApi();
const pendingConfirms = new Map();
const DAEMON = ${JSON.stringify(url)};
// Inlined by the extension host, which reads it from the editor's settings.
// The webview never asks for it and cannot change it.
const TOKEN = ${JSON.stringify(daemonToken())};

const app = mount(document.getElementById('root'), {
  workDir: ${JSON.stringify(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '.')},
  sessionTitle: ${JSON.stringify(vscode.workspace.name ?? 'editor')},
  reviewWrites: ${reviewWrites()},
  // The names below are in scope from the flattened modules above.
  settings: { load, save, applyAppearance, open: openSettings },

  async api(path, init) {
    const opts = { ...init };
    if (init?.raw !== true) {
      opts.headers = { 'content-type': 'application/json', ...(init?.headers ?? {}) };
    }
    if (TOKEN !== '') {
      opts.headers = { ...(opts.headers ?? {}), authorization: 'Bearer ' + TOKEN };
    }
    delete opts.raw;
    const res = await fetch(DAEMON + path, opts);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      // The status says the daemon ANSWERED: a refused send was not stored (app.js send).
      throw Object.assign(new Error(body.error ?? (path + ' -> ' + res.status)), { status: res.status });
    }
    return res.json();
  },

  // A relative image path resolves against vscode-webview://, not the daemon,
  // so the bytes are fetched here and shown from a blob: URL.
  async blob(path) {
    const res = await fetch(DAEMON + path, TOKEN === '' ? {} : { headers: { authorization: 'Bearer ' + TOKEN } });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? (path + ' -> ' + res.status));
    }
    return res.blob();
  },

  listen(sessionId, onEvent) {
    // EventSource cannot set a header, so the stream takes the token in the
    // query string -- the one path where the daemon accepts it there.
    const q = TOKEN === '' ? '' : '?token=' + encodeURIComponent(TOKEN);
    const es = new EventSource(DAEMON + '/api/session/' + sessionId + '/events' + q);
    es.onmessage = (e) => { try { onEvent(JSON.parse(e.data)); } catch {} };
    return es;
  },

  // The two things only the editor can do.
  openFile(path, line) { vscodeApi.postMessage({ type: 'openFile', path, line }); },
  showDiff(id, path) { vscodeApi.postMessage({ type: 'reviewProposal', id, path }); },

  // A modal the extension owns. Resolved by a message back: a webview cannot
  // open one itself, and window.confirm is dismissed by reflex -- a destructive
  // command deserves a dialog that has to be read.
  confirm(reason) {
    return new Promise((resolve) => {
      const id = 'c' + Math.random().toString(36).slice(2);
      pendingConfirms.set(id, resolve);
      vscodeApi.postMessage({ type: 'confirm', id, reason });
    });
  },
});

window.addEventListener('message', (ev) => {
  if (ev.data?.type === 'prefill') app.prefill(ev.data.text);
  if (ev.data?.type === 'refresh') app.refresh();
  if (ev.data?.type === 'newSession') app.newSession();
  if (ev.data?.type === 'confirmed') {
    const resolve = pendingConfirms.get(ev.data.id);
    if (resolve) { pendingConfirms.delete(ev.data.id); resolve(ev.data.ok === true); }
  }
});
</script>
</body>
</html>` };
  }

  /** Shown when the daemon is not answering, with the command that starts it. */
  private offlineHtml(url: string, detail: string, attempt: number): string {
    const esc = (s: string): string =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); padding: 24px; line-height: 1.7; }
  code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textBlockQuote-background); padding: 2px 5px; border-radius: 3px; }
</style>
</head>
<body>
<p>Cannot reach the daemon at <code>${esc(url)}</code>.</p>
<p>Start it with <code>Start-ScheduledTask -TaskName Senka</code>, or point
<code>senka.url</code> at another machine.</p>
<p>This panel retries on its own and connects as soon as the daemon answers
(attempt ${attempt + 1}).</p>
<p><small>${esc(detail)}</small></p>
</body>
</html>`;
  }

}

export function activate(context: vscode.ExtensionContext): void {
  const proposals = new ProposalProvider();
  const view = new ChatView(context, proposals);

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SENKA_SCHEME, proposals),
    vscode.window.registerWebviewViewProvider(ChatView.viewId, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('senka.focus', () => view.focus()),
    vscode.commands.registerCommand('senka.askAboutSelection', () => view.askAboutSelection()),
    vscode.commands.registerCommand('senka.newSession', () => void view.newSession()),
  );
}

export function deactivate(): void {
  // Nothing to tear down: the daemon owns every piece of state.
}
