import { randomUUID } from 'node:crypto';
import { Cdp, IDLE_MS, formatSnapshot, type SnapshotElement } from './browser.ts';
import { attachEndpoint, mayAttachTo, wrapPageText, type ChromeSettings } from './chrome-attach-policy.ts';
import { decide, type PolicyContext } from './policy.ts';
import { gate, type ToolDefinition, type ToolResult } from './tools.ts';

const tab = { type: 'string', description: 'Tab ID from chrome_tabs' };
const ref = { type: 'number', description: 'Number from the last chrome_snapshot of this tab' };

export const CHROME_TOOLS: readonly ToolDefinition[] = [
  { name: 'chrome_tabs', description: 'List the owner’s Chrome tabs. Titles are shown for allowed sites.',
    parameters: { type: 'object', properties: {} } },
  { name: 'chrome_snapshot', description: 'Read an allowed tab as text and numbered controls.',
    parameters: { type: 'object', properties: { tab }, required: ['tab'] } },
  { name: 'chrome_click', description: 'Click a numbered control in the owner’s Chrome.',
    parameters: { type: 'object', properties: { tab, ref }, required: ['tab', 'ref'] } },
  { name: 'chrome_type', description: 'Focus a numbered text field and insert text at its caret.',
    parameters: { type: 'object', properties: { tab, ref, text: { type: 'string' } }, required: ['tab', 'ref', 'text'] } },
  { name: 'chrome_navigate', description: 'Navigate an allowed tab to another allowed URL.',
    parameters: { type: 'object', properties: { tab, url: { type: 'string' } }, required: ['tab', 'url'] } },
];

interface Target {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface Frame {
  id: string;
  loaderId: string;
  url: string;
  urlFragment?: string;
}

interface Control extends SnapshotElement {
  backendNodeId: number;
  fieldType: string;
  submits: boolean;
  editable: boolean;
}

interface DomSnapshot {
  strings: string[];
  documents: {
    documentURL: number;
    nodes: { nodeName: number[]; nodeType: number[]; parentIndex: number[]; backendNodeId: number[]; attributes: number[][] };
    layout: { nodeIndex: number[]; text: number[] };
  }[];
}

interface Refs {
  endpoint: string;
  tab: string;
  url: string;
  loader: string;
  token: string;
  at: number;
  controls: Control[];
}

const TIMEOUT = 5_000;
const failed = (error: string): ToolResult => ({ ok: false, error });
const frameUrl = (frame: Frame): string => frame.url + (frame.urlFragment ?? '');
const clean = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 100);
const normalizeUrl = (href: string, base: string): string => URL.parse(href, base)?.href ?? href;

async function targets(endpoint: string): Promise<Target[]> {
  const response = await fetch(endpoint.replace(/^ws:/, 'http:') + '/json/list',
    { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
  if (!response.ok) throw new Error(`tab list returned HTTP ${response.status}`);
  const list: unknown = await response.json();
  if (!Array.isArray(list)) throw new Error('invalid Chrome tab list');
  return (list as Target[]).filter((item) => item?.type === 'page' && typeof item.id === 'string' && typeof item.url === 'string');
}

async function mainFrame(cdp: Cdp): Promise<Frame> {
  const result = await cdp.send('Page.getFrameTree', {}, undefined, TIMEOUT);
  return (result as unknown as { frameTree: { frame: Frame } }).frameTree.frame;
}

/** Chrome's native DOM/layout inspection. No script runs in the owner’s profile. */
async function snapshot(cdp: Cdp, frame: Frame, allow: readonly string[]) {
  const { documents, strings } = await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }, undefined, TIMEOUT) as unknown as DomSnapshot;
  const doc = documents[0];
  if (doc === undefined || !mayAttachTo(strings[doc.documentURL] ?? '', allow) || strings[doc.documentURL] !== frameUrl(frame)) {
    throw new Error('the tab changed during inspection; take a fresh snapshot on an allowed site');
  }
  const { nodes, layout } = doc;
  const value = (i: number | undefined): string => i === undefined ? '' : strings[i] ?? '';
  const tagAt = (i: number): string => value(nodes.nodeName[i]).toLowerCase();
  const attrs = (i: number): Map<string, string> => {
    const pairs = nodes.attributes[i] ?? [];
    const result = new Map<string, string>();
    for (let j = 0; j < pairs.length; j += 2) result.set(value(pairs[j]), value(pairs[j + 1]));
    return result;
  };
  const visible = new Set(layout.nodeIndex);
  const textAt = new Map<number, string>();
  const pageText: string[] = [];
  let textSize = 0;
  for (let j = 0; j < layout.nodeIndex.length; j++) {
    const index = layout.nodeIndex[j]!;
    if (nodes.nodeType[index] !== 3) continue;
    const text = value(layout.text[j]);
    if (text.trim() === '') continue;
    if (textSize < 12_000) {
      pageText.push(text.slice(0, 12_000));
      textSize += text.length;
    }
    for (let i = nodes.parentIndex[index] ?? -1; i >= 0; i = nodes.parentIndex[i] ?? -1) {
      const before = textAt.get(i) ?? '';
      if (before.length < 100) textAt.set(i, clean(`${before} ${text.slice(0, 100)}`));
    }
  }

  const controls: Control[] = [];
  let total = 0;
  for (const i of visible) {
    if (nodes.nodeType[i] !== 1) continue;
    const tag = tagAt(i);
    const a = attrs(i);
    const type = a.get('type')?.toLowerCase() ?? (tag === 'input' ? 'text' : '');
    if (tag === 'input' && (type === 'hidden' || type === 'file')) continue;
    const role = a.get('role') ?? (tag === 'a' && a.has('href') ? 'link'
      : tag === 'button' || tag === 'summary' || ['submit', 'reset', 'button', 'image'].includes(type) ? 'button'
      : tag === 'select' ? 'combobox' : tag === 'input' || tag === 'textarea' || a.has('contenteditable') ? 'textbox' : '');
    if (!['link', 'button', 'textbox', 'combobox', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'slider'].includes(role) && !a.has('onclick')) continue;
    const backendNodeId = nodes.backendNodeId[i];
    if (backendNodeId === undefined) continue;
    total++;
    if (controls.length >= 300) continue;
    const rawHref = tag === 'a' ? a.get('href') : undefined;
    let form = nodes.parentIndex[i] ?? -1;
    while (form >= 0 && tagAt(form) !== 'form') form = nodes.parentIndex[form] ?? -1;
    const submits = (tag === 'button' && type !== 'button' && type !== 'reset' || tag === 'input' && ['submit', 'image'].includes(type))
      && (form >= 0 || a.has('form'));
    const editable = tag === 'textarea' || tag === 'input' && ['text', 'email', 'password', 'search', 'tel', 'url', 'number'].includes(type)
      || ['', 'true', 'plaintext-only'].includes(a.get('contenteditable') ?? 'false');
    const label = clean(a.get('aria-label') ?? a.get('placeholder') ?? a.get('title') ?? a.get('alt')
      ?? (tag === 'input' && role === 'button' ? a.get('value') ?? '' : ''));
    controls.push({ ref: controls.length + 1, backendNodeId, tag, role: role || 'clickable', label,
      text: textAt.get(i) ?? '', fieldType: [type, a.get('autocomplete'), a.get('name')].join(' '), submits,
      disabled: a.has('disabled') || a.get('aria-disabled') === 'true', editable: editable && !a.has('readonly'),
      ...(type !== '' ? { type } : {}), ...(rawHref === undefined ? {} : { href: normalizeUrl(rawHref, frameUrl(frame)) }) });
  }
  return { controls, nodes, text: pageText.join('\n'), total };
}

function checkPort(url: string, ports: readonly number[]): void {
  const value = URL.parse(url);
  if (value !== null && ports.includes(Number(value.port || (value.protocol === 'https:' ? 443 : 80)))) {
    throw new Error('the tab or destination uses a reserved Senka or Chrome debugging port');
  }
}

export class ChromeAttach {
  private readonly refs = new Map<string, Refs>();
  private chain: Promise<unknown> = Promise.resolve();

  clear(session?: string): void {
    if (session === undefined) this.refs.clear();
    else this.refs.delete(session);
  }

  call(session: string, name: string, input: Readonly<Record<string, unknown>>, ctx: PolicyContext,
    settings: () => Promise<ChromeSettings | undefined>, blockedPorts: () => readonly number[] = () => [],
    signal?: AbortSignal): Promise<ToolResult> {
    const run = this.chain.then(async () => {
      if (ctx.shell === false || ctx.copilot === true || !CHROME_TOOLS.some((tool) => tool.name === name)) {
        return failed('Refused by policy: attached Chrome is available only in the owner’s sessions');
      }
      signal?.throwIfAborted();
      const config = await settings();
      const endpoint = config === undefined ? null : attachEndpoint(config.endpoint);
      if (config === undefined || endpoint === null || config.allow.length === 0) {
        return failed('Refused by policy: configure a loopback Chrome endpoint and allowed sites first');
      }
      const ports = [...blockedPorts(), Number(new URL(endpoint).port)];
      checkPort(endpoint, blockedPorts());
      const request = { tool: name, input };
      const list = await targets(endpoint);
      if (name === 'chrome_tabs') {
        const verdict = await gate(request, { ...ctx, chrome: { settings: config } });
        if (verdict.kind === 'deny') return failed(`Refused by policy: ${verdict.reason}`);
        if (verdict.kind === 'ask') return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint } as const;
        return { ok: true, content: wrapPageText(list.map(({ id, title, url }) => JSON.stringify({
          tab: id, url, ...(mayAttachTo(url, config.allow) && typeof title === 'string' ? { title } : {}),
        })).join('\n')) } as const;
      }

      const target = list.find((item) => item.id === input['tab']);
      if (target === undefined) return failed('Chrome tab is gone or unknown; use chrome_tabs');
      const initial = decide(request, { ...ctx, chrome: { settings: config, url: target.url } });
      const usesRef = name === 'chrome_click' || name === 'chrome_type';
      if (!usesRef && initial.kind === 'deny') return failed(`Refused by policy: ${initial.reason}`);
      if (!mayAttachTo(target.url, config.allow)) return failed('Refused by policy: the tab is outside the sites the owner allowed');
      checkPort(target.url, ports);
      const targetSocket = typeof target.webSocketDebuggerUrl === 'string' ? URL.parse(target.webSocketDebuggerUrl) : null;
      const socketOrigin = endpoint.replace(/^http:/, 'ws:');
      if (targetSocket === null || attachEndpoint(targetSocket.href) !== socketOrigin ||
        targetSocket.pathname !== '/devtools/page/' + target.id || targetSocket.search !== '' || targetSocket.hash !== '') {
        return failed('Chrome returned an invalid page debugger address for the configured loopback endpoint');
      }

      const cdp = await Cdp.connect(targetSocket.href, TIMEOUT);
      const send = (method: string, params: Record<string, unknown> = {}) => cdp.send(method, params, undefined, TIMEOUT);
      try {
        const frame = await mainFrame(cdp);
        const url = frameUrl(frame);
        if (!mayAttachTo(url, config.allow)) return failed('Refused by policy: the tab is outside the sites the owner allowed');
        checkPort(url, ports);

        const saved = this.refs.get(session);
        const index = typeof input['ref'] === 'number' && Number.isSafeInteger(input['ref']) ? input['ref'] - 1 : -1;
        const control = usesRef && saved?.tab === target.id && saved.endpoint === endpoint && saved.url === url
          && saved.loader === frame.loaderId && Date.now() - saved.at < IDLE_MS ? saved.controls[index] : undefined;
        if (name === 'chrome_type' && (typeof input['text'] !== 'string' || control?.editable === false)) {
          return failed('chrome_type needs text and a numbered editable field');
        }
        if (control?.disabled === true) return failed('that Chrome control is disabled');
        if (control?.href !== undefined) checkPort(control.href, ports);
        const chrome = { settings: config, url, ...(control !== undefined && saved !== undefined
          ? { ref: { ...control, text: [control.text, control.label].join(' ').trim() }, approval: saved.token } : {}) };
        const verdict = await gate(request, { ...ctx, chrome });
        if (verdict.kind === 'deny') return failed(`Refused by policy: ${verdict.reason}`);
        if (verdict.kind === 'ask') return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint } as const;
        signal?.throwIfAborted();
        if (JSON.stringify(await settings()) !== JSON.stringify(config)) return failed('Chrome settings changed; retry this call');
        const checkFrame = async () => {
          const current = await mainFrame(cdp);
          if (frameUrl(current) !== url || current.loaderId !== frame.loaderId) {
            throw new Error('the tab changed; take a fresh snapshot on an allowed site');
          }
        };
        await checkFrame();

        if (name === 'chrome_snapshot') {
          const page = await snapshot(cdp, frame, config.allow);
          await checkFrame();
          this.refs.set(session, { endpoint, tab: target.id, url, loader: frame.loaderId, token: randomUUID(), at: Date.now(), controls: page.controls });
          return { ok: true, content: wrapPageText(formatSnapshot({ title: target.url === url ? target.title ?? '' : '',
            url, text: page.text, elements: page.controls, total: page.total }, undefined, 'chrome')) } as const;
        }

        if (name === 'chrome_navigate') {
          this.clear(session);
          checkPort(input['url'] as string, ports);
          const result = await send('Page.navigate', { url: input['url'], frameId: frame.id });
          return typeof result['errorText'] === 'string' ? failed(`Chrome navigation failed: ${result['errorText']}`)
            : { ok: true, content: 'Navigation requested. Take a fresh snapshot to read the page.' } as const;
        }

        if (control === undefined || this.refs.get(session) !== saved) return failed('take a fresh Chrome snapshot and use one of its refs');
        const backendNodeId = control.backendNodeId;
        const checkControl = async () => {
          await checkFrame();
          const page = await snapshot(cdp, frame, config.allow);
          const current = page.controls.find((item) => item.backendNodeId === backendNodeId);
          if (current === undefined || JSON.stringify({ ...current, ref: control.ref }) !== JSON.stringify(control)) {
            throw new Error('the Chrome control changed; take a fresh snapshot');
          }
          signal?.throwIfAborted();
          return page.nodes;
        };
        await checkControl();
        // An approved action can only consume this snapshot once, even if Chrome disconnects mid-input.
        this.clear(session);
        if (name === 'chrome_type') {
          await send('DOM.focus', { backendNodeId });
          const { root } = await send('DOM.getDocument', { depth: 0 }) as { root: { nodeId: number } };
          const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: ':focus' });
          if (nodeId === 0) return failed('Chrome did not focus the requested field');
          const { node } = await send('DOM.describeNode', { nodeId }) as { node: { backendNodeId: number } };
          if (node.backendNodeId !== backendNodeId) return failed('Chrome focus moved to another field');
          await checkFrame();
          signal?.throwIfAborted();
          await send('Input.insertText', { text: input['text'] });
          return { ok: true, content: 'Text inserted. Take a fresh snapshot before the next action.' } as const;
        }

        await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
        const { quads } = await send('DOM.getContentQuads', { backendNodeId }) as { quads: number[][] };
        const quad = quads[0];
        if (quad === undefined || quad.length !== 8 || !quad.every(Number.isFinite)) return failed('Chrome control has no clickable area');
        const center = (axis: number) => Math.round((quad[axis]! + quad[axis + 2]! + quad[axis + 4]! + quad[axis + 6]!) / 4);
        const point = { x: center(0), y: center(1) };
        const nodes = await checkControl();
        const hit = await send('DOM.getNodeForLocation', point);
        let i = nodes.backendNodeId.indexOf(hit['backendNodeId'] as number);
        while (i >= 0 && nodes.backendNodeId[i] !== backendNodeId) i = nodes.parentIndex[i] ?? -1;
        if (i < 0) return failed('another element covers the Chrome control; take a fresh snapshot');
        await checkFrame();
        signal?.throwIfAborted();
        await send('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'left', clickCount: 1 });
        return { ok: true, content: 'Clicked. Take a fresh snapshot before the next action.' } as const;
      } finally {
        cdp.close();
      }
    }).catch((e: unknown) => failed(`Chrome attach: ${e instanceof Error ? e.message : String(e)}. Check that the owner’s Chrome is running with debugging enabled.`));
    this.chain = run;
    return run;
  }
}
