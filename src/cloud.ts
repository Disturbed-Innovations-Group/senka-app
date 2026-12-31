/**
 * Senka Cloud: who you are on a team, and what this Senka reports spending.
 *
 * Each person runs their own Senka on their own machine, with their own keys
 * and subscriptions. The cloud does not run anything and holds no key: it
 * knows accounts (Supabase Auth), teams, roles, and a count of tokens per
 * turn. Nothing about a conversation leaves this machine -- no prompt, no
 * code, no file name, no session title. Only provider, model, token counts,
 * a price where one is known, and when.
 *
 * Why the daemon talks to Supabase, not the page. The refresh token is a
 * credential; kept in the browser it would be one XSS away from anyone, and
 * every browser that opens this Senka would need its own sign-in. Held here it
 * sits in the same DPAPI-wrapped store as the provider keys (keys.ts), under
 * `state/keys-cloud.enc.json`, which policy.ts already denies to workers.
 *
 * Why an outbox. A turn must never wait on, or fail because of, the network.
 * `record()` appends to a local file and returns; a flush sends batches later.
 * Every event carries an id minted here, and the server ignores an id it has
 * seen, so a batch resent after a lost response is counted once.
 *
 * Self-reported. The numbers come from the member's own Senka, on the member's
 * own machine. They show who spends what; they are not a bill.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Priced } from './cost.ts';
import type { HubTarget } from './hub-protocol.ts';
import type { TeamKnowledgeRow } from './team-knowledge.ts';

/** The subset of KeyStore this module uses, so a test can hand in a plain map. */
export interface SecretBox {
  load(): Promise<void>;
  get(name: string): string | null;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
  reason(): string | null;
}

export interface CloudConfig {
  /** The Supabase project URL, e.g. https://abcd.supabase.co */
  readonly url: string;
  /** The project's publishable (anon) key. Public by design; not a secret. */
  readonly key: string;
}

/**
 * An app whose accounts may sign in to this cloud (config/sign-in.json, read
 * by sign-in-apps.ts). Only public values: the app's project URL and its
 * publishable key. Which apps the CLOUD trusts is decided by the cloud's own
 * app-sign-in function, never by this list -- a hand-edited entry here can
 * send a code, but cannot make the cloud accept a stranger.
 */
export interface SignInApp {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly key: string;
  /** The app's own "email me a code" function, when it has one; absent = its Auth's /otp. */
  readonly sendCode?: { readonly path: string; readonly body: Readonly<Record<string, unknown>> };
  /** Where a signed-in person's own key for this computer is registered at the app (a table of its REST API), when it has one. */
  readonly registerKey?: { readonly path: string; readonly body: Readonly<Record<string, unknown>> };
}

/** The app's session of the person who just signed in with it, open for as long as `signInWithApp`'s `also` runs. */
export interface AppSession {
  /** The person's user id AT THE APP. */
  readonly userId: string;
  /** What the app's Auth answered. Only a linked chat keeps it with the encrypted cloud session. */
  readonly session: Readonly<Record<string, unknown>>;
  /** A request to the app as that person. */
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** Close the app's session on this device; whoever took it over calls this when it is not used after all. */
  close(): Promise<void>;
}

/** What a person pasted from a sign-in email: the code, or the link (its token hash). */
export type EmailProof =
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'link'; readonly tokenHash: string; readonly type: 'magiclink' | 'signup' | 'email' | 'invite' };

/**
 * Read a code or a Supabase verify link. The link's own `type` is kept: a new
 * address gets a "signup" email, an existing one a "magiclink" one, and the
 * verify call must name the right kind. A recovery link is refused here --
 * it belongs to "Forgot password", which also sets the password.
 */
export function parseEmailProof(raw: string): EmailProof | null {
  const t = raw.trim();
  if (/^[0-9]{6,10}$/.test(t.replace(/\s+/g, ''))) return { kind: 'code', code: t.replace(/\s+/g, '') };
  if (!/^https?:\/\//i.test(t)) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  const hash = u.searchParams.get('token') ?? u.searchParams.get('token_hash') ?? '';
  const type = u.searchParams.get('type') ?? '';
  if (!/^[A-Za-z0-9_-]{20,}$/.test(hash)) return null;
  if (type !== 'magiclink' && type !== 'signup' && type !== 'email' && type !== 'invite') return null;
  return { kind: 'link', tokenHash: hash, type };
}

export type TeamRole = 'owner' | 'admin' | 'member';

export interface Team {
  readonly id: string;
  readonly name: string;
  readonly role: TeamRole;
  readonly members: number;
}

/** Kept only inside the encrypted sign-in, including after the app rotates its tokens. */
export interface ChatLogin {
  readonly id: string;
  readonly appUrl: string;
  readonly page: string;
  readonly userId: string;
  readonly value: string;
}

interface Session {
  chat?: ChatLogin;
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Unix seconds. */
  readonly expiresAt: number;
  readonly userId: string;
  readonly email: string;
  /** The project this session belongs to. A session is useless anywhere else. */
  readonly url: string;
}

/** One priced turn, waiting to be sent. */
interface OutboxEvent {
  readonly event_id: string;
  readonly team_id: string;
  /**
   * Who was signed in when the turn happened. Sent only under that person's
   * sign-in: the server stamps whoever's token carries the batch, so without
   * this a turn recorded by A and flushed after B signs in would count as B's.
   */
  readonly user_id: string;
  readonly provider: string;
  readonly model: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly usd: number | null;
  readonly occurred_at: string;
}

/** What the cloud said went wrong, in words fit for the settings panel. */
export class CloudError extends Error {
  readonly status: number;
  /** PostgREST / Postgres error code from the body (`PGRST202`, `42501`...), when the cloud sent one. */
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'CloudError';
    this.status = status;
    if (code !== undefined) this.code = code;
  }

  /**
   * The cloud is reachable but does not have this feature's schema yet: the
   * project predates the migration. Measured on the local stack (PostgREST
   * 12.2.8, 2026-10-04): a missing function answers 404 PGRST202, a missing
   * table 404 42P01. PostgREST 13+ answers a missing table with PGRST205.
   * Anything else -- a 404 from a wrong URL included -- is not this.
   */
  isUnavailable(): boolean {
    return this.status === 404 && (this.code === 'PGRST202' || this.code === 'PGRST205' || this.code === '42P01');
  }
}

/** The error code PostgREST put in its body, if any. */
function errorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const c = (body as Record<string, unknown>)['code'];
  return typeof c === 'string' && c !== '' ? c : undefined;
}

export type { TeamKnowledgeRow } from './team-knowledge.ts';

/** A team skill as the table holds it. */
export interface TeamSkillRow {
  readonly name: string;
  readonly body: string;
  readonly published_by: string | null;
  readonly updated_at: string;
}

/** One published version of a team skill (team_skill_versions). */
export interface TeamSkillVersionRow {
  readonly name: string;
  readonly n: number;
  readonly body: string;
  readonly published_by: string | null;
  readonly at: string;
}

/** A Copilot turn as one Senka reports it (record_room_observations). */
export interface RoomObservation {
  readonly turn_ref: string;
  readonly actor: string;
  readonly generator: 'image' | 'video' | 'audio' | 'model' | 'storyboard' | 'other';
  readonly model?: string;
  readonly request: string;
  readonly answer: string;
  readonly actions: readonly unknown[];
  /** `partial`: answered, but not every action took effect in the page (or it never said) -- `correction` says which. */
  readonly outcome: 'done' | 'failed' | 'corrected' | 'partial';
  readonly correction?: string;
  readonly skills: readonly string[];
  readonly at: string;
}

export interface RoomObservationRow extends Omit<RoomObservation, 'model' | 'correction'> {
  readonly id: string;
  readonly model: string | null;
  readonly correction: string | null;
  /** When the cloud got it; the digest reads by this (20261014120000_copilot_room.sql). */
  readonly received_at: string;
}

export interface RoomDigestRow {
  readonly id: string;
  readonly day: string;
  readonly summary: string;
  readonly observations: number;
  readonly created_at: string;
}

export interface TeamSkillProposalRow {
  readonly id: string;
  readonly skill: string;
  readonly title: string;
  readonly change: string;
  readonly why: string;
  readonly source: 'member' | 'senka';
  readonly proposed_by: string;
  readonly digest: string | null;
  readonly status: 'open' | 'approved' | 'rejected';
  readonly decided_at: string | null;
  readonly applied_version: number | null;
  readonly created_at: string;
}

/** A share without its payload, for the inbox/outbox lists. */
export interface ShareHead {
  readonly id: string;
  readonly team: string;
  readonly from_user: string;
  readonly to_user: string;
  readonly note: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  /** When the recipient first opened it; absent on a cloud without that column. */
  readonly opened_at?: string | null;
}

export interface Share extends ShareHead {
  readonly payload: unknown;
}

const SHARE_HEAD = 'id,team,from_user,to_user,note,created_at,expires_at';

/**
 * The team's project (Supabase "senka", eu-west-3), so a colleague's fresh
 * install needs no configuration at all. Both values are public by design:
 * the publishable key is meant to ship in clients, and every table behind it
 * is closed to it (RLS, EXECUTE revoked from anon -- verified on the live
 * project 2026-09-29). SENKA_CLOUD_URL / SENKA_CLOUD_KEY, or the Team tab,
 * still override it, e.g. for a local test stack.
 */
export const DEFAULT_CLOUD: CloudConfig | null = {
  url: 'https://vxzhwyhxwmxewdtzugkp.supabase.co',
  key: 'sb_publishable_6wXJ1WeQtBEykYgPNR47lw_jHoMNZ1O',
};

/** How many unsent events are kept before the oldest are dropped. */
const OUTBOX_CAP = 20_000;
/** The server refuses more than this per call. */
const BATCH = 500;
const SESSION_KEY = 'SENKA_CLOUD_SESSION';

/**
 * A URL is accepted only over HTTPS, or plain HTTP to this machine (a local
 * Supabase during development). Anything else would send a password and a
 * refresh token in the clear.
 */
export function validCloudUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return u.origin;
}

/**
 * Turn whatever Supabase answered into one sentence.
 *
 * Auth and PostgREST spell errors differently (`error_description`, `msg`,
 * `message`), and a raised exception from a function arrives as `message`.
 * Read off real responses, not guessed.
 */
function errorText(body: unknown, status: number): string {
  if (typeof body === 'object' && body !== null) {
    const b = body as Record<string, unknown>;
    for (const k of ['error_description', 'msg', 'message', 'error']) {
      const v = b[k];
      if (typeof v === 'string' && v !== '') return v;
    }
  }
  return `the cloud answered ${status}`;
}

export interface CloudOptions {
  readonly stateRoot: string;
  readonly secrets: SecretBox;
  readonly fetch?: typeof fetch;
  /** Milliseconds; tests move time without waiting. */
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Told about every token this module comes to hold, including ones minted by
   * a background refresh no route ever sees -- so the log redactor learns
   * them before an error can quote one.
   */
  readonly onSecrets?: (values: readonly string[]) => void;
  /** Apps whose accounts may sign in here (config/sign-in.json). Empty: no person can sign in. */
  readonly apps?: readonly SignInApp[];
  /** Owner/admin only: people who joined the picked team since the last look (emails). The daemon turns it into a phone notice. */
  readonly onNewMembers?: (emails: readonly string[]) => void;
  /** Sessions teammates shared with this person since the last look (sender names). The daemon turns it into a phone notice. */
  readonly onNewShares?: (from: readonly string[]) => void;
  /** Called when the team's hub address changed (the provider list depends on it). */
  readonly onHubChange?: () => void;
  /**
   * Local mode (owner, 2026-11-29): an account that is on no team asks this
   * cloud for nothing but its way onto one (JOIN_DOORS) -- whoever calls. Set
   * by the daemon. Not by the cloud worker: its own account is deliberately on
   * no team and works its owner's job board.
   */
  readonly localWithoutTeam?: boolean;
}

/** What an account on no team may still ask the cloud: whether it is on one, and its way onto one. */
const JOIN_DOORS = /^\/rest\/v1\/rpc\/(my_teams|my_email_invited_teams|accept_invite|accept_email_invite|create_team)$/;
/** The cloud's own word that the caller is not on that team (my_team_role answered NULL). */
const NOT_A_MEMBER = /not a member of that team/i;

/**
 * Whose sign-in the app's key on this computer belongs to: the Senka Cloud user
 * and the key's fingerprint (connect-app.ts keyPrint), never the key. Both null:
 * signed out. Once written, only a key in the store counts -- the launcher's
 * own copy belongs to nobody who signed in here.
 */
export interface AppKeyOwner {
  readonly userId: string | null;
  readonly key: string | null;
}

function appKeyOwnerIn(file: Record<string, unknown> | null): AppKeyOwner | null {
  const o = file?.['appKey'];
  if (typeof o !== 'object' || o === null) return null;
  const { userId, key } = o as Record<string, unknown>;
  return { userId: typeof userId === 'string' ? userId : null, key: typeof key === 'string' ? key : null };
}

/** At start, before any Cloud exists: does a sign-in here decide the app's key? No file, or an unreadable one (load() says so), is no. */
export async function signInDecidesAppKey(stateRoot: string): Promise<boolean> {
  try {
    return appKeyOwnerIn(JSON.parse(await readFile(join(stateRoot, 'cloud.json'), 'utf8')) as Record<string, unknown> | null) !== null;
  } catch {
    return false;
  }
}

export class Cloud {
  private readonly stateRoot: string;
  private readonly secrets: SecretBox;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly onSecrets: ((values: readonly string[]) => void) | undefined;
  private readonly apps: readonly SignInApp[];

  private config: CloudConfig | null = null;
  /** Where the config came from, so the panel can say why a field is locked. */
  private configSource: 'env' | 'file' | 'default' | 'none' = 'none';
  private teamId: string | null = null;
  private appKeyOwner: AppKeyOwner | null = null;
  private session: Session | null = null;
  /** A saved sign-in for a DIFFERENT project than the one configured now. */
  private parked: Session | null = null;
  private refreshing: Promise<Session | null> | null = null;
  /** When refresh() last succeeded (this.now() ms); 0 = not in this run. */
  private renewedAt = 0;

  private outbox: OutboxEvent[] = [];
  private dropped = 0;
  /** Serialises every write to the outbox file. */
  private writing: Promise<void> = Promise.resolve();
  private flushing: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;

  private lastSentAt: string | null = null;
  /** Sending and signing in. Cleared by the next success of the same kind. */
  private lastError: string | null = null;
  private expiredUser: string | null = null;
  /**
   * Saving to THIS machine (the sign-in, the outbox, a corrupt file set
   * aside). Kept apart from `lastError` so a good send never erases it: a
   * rotated refresh token that failed to save means the next restart signs
   * the person out, and they should have been told.
   */
  private storeError: string | null = null;

  constructor(opts: CloudOptions) {
    this.stateRoot = opts.stateRoot;
    this.secrets = opts.secrets;
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.env = opts.env ?? process.env;
    this.onSecrets = opts.onSecrets;
    this.apps = opts.apps ?? [];
    this.onNewMembers = opts.onNewMembers;
    this.onNewShares = opts.onNewShares;
    this.onHubChange = opts.onHubChange;
    this.localWithoutTeam = opts.localWithoutTeam === true;
  }

  private readonly localWithoutTeam: boolean;
  /** How many teams the cloud listed at its last my_teams answer for this sign-in; null = not asked yet. */
  private teamsListed: number | null = null;

  private readonly onNewMembers: CloudOptions['onNewMembers'];
  private readonly onNewShares: CloudOptions['onNewShares'];
  private readonly onHubChange: CloudOptions['onHubChange'];

  private get configFile(): string {
    return join(this.stateRoot, 'cloud.json');
  }

  private get outboxFile(): string {
    return join(this.stateRoot, 'cloud-outbox.json');
  }

  /** Read config, session and outbox. Never throws: a broken cloud must not stop the daemon. */
  async load(): Promise<void> {
    const file = await this.readState(this.configFile);
    const envUrl = this.env['SENKA_CLOUD_URL'] ?? '';
    const envKey = this.env['SENKA_CLOUD_KEY'] ?? '';
    if (envUrl !== '' && envKey !== '') {
      this.setConfigInMemory({ url: envUrl, key: envKey }, 'env');
    } else if (typeof file?.['url'] === 'string' && typeof file['key'] === 'string') {
      this.setConfigInMemory({ url: file['url'], key: file['key'] }, 'file');
    } else if (DEFAULT_CLOUD !== null) {
      this.setConfigInMemory(DEFAULT_CLOUD, 'default');
    }
    this.teamId = typeof file?.['teamId'] === 'string' ? file['teamId'] : null;
    this.appKeyOwner = appKeyOwnerIn(file);

    try {
      await this.secrets.load();
      const raw = this.secrets.get(SESSION_KEY);
      const saved = raw === null ? null : (JSON.parse(raw) as Session);
      // A session for another project (the config was changed by env) is not
      // used here, and not deleted either: switching back finds it again.
      if (saved !== null && (this.config === null || saved.url === this.config.url)) this.session = saved;
      else if (saved !== null) this.parked = saved;
    } catch (e) {
      this.storeError = `could not read the saved sign-in: ${(e as Error).message}`;
    }

    const box = await this.readState(this.outboxFile);
    if (typeof box?.['dropped'] === 'number') this.dropped = box['dropped'];
    if (Array.isArray(box?.['events'])) {
      // Checked one by one: an event of an older shape, or a hand edit, would
      // otherwise be refused by the server on every flush and hold up the
      // whole queue behind it.
      const good = (box['events'] as unknown[]).filter(isOutboxEvent);
      const bad = box['events'].length - good.length;
      if (bad > 0) {
        this.dropped += bad;
        this.storeError = `${bad} unsent turn(s) in cloud-outbox.json were unreadable and were set aside`;
      }
      this.outbox = good;
    }
  }

  /**
   * Read one of this module's JSON files. Missing is normal (a fresh install);
   * UNREADABLE is not, and is never treated as missing: the next save would
   * overwrite it and whatever it held would be gone without a word. The bad
   * file is renamed aside and the reason reported.
   */
  private async readState(file: string): Promise<Record<string, unknown> | null> {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT') return null;
      this.storeError = `cannot read ${file}: ${(e as Error).message}`;
      return null;
    }
    try {
      const v = JSON.parse(raw.replace(/^﻿/, '')) as unknown;
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
      throw new Error('not a JSON object');
    } catch {
      // The parser's message quotes the file; this one holds nothing secret,
      // but the reason is enough and the copy on disk keeps the detail.
      const aside = `${file}.corrupt-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      await rename(file, aside).catch(() => undefined);
      this.storeError = `${file} was not valid JSON and was moved to ${aside}`;
      return null;
    }
  }

  /** Send pending events every minute. The timer never keeps the process alive. */
  startFlushing(): void {
    if (this.interval !== null) return;
    this.interval = setInterval(() => {
      void this.flush();
      void this.watchMembers();
      void this.watchShares();
      void this.loadTeamHub();
    }, 60_000);
    this.interval.unref?.();
    void this.flush();
    void this.loadTeamHub();
  }

  private memberIds = new Map<string, Set<string>>();

  /** Tell the owner/admin of a newly joined member. The first look only remembers; a failed look is tried again next minute. */
  private async watchMembers(): Promise<void> {
    const notify = this.onNewMembers;
    if (notify === undefined || this.session === null || this.teamId === null) return;
    try {
      const t = (await this.teams()).find((x) => x.id === this.teamId);
      if (t === undefined || t.role === 'member') return;
      const rows = (await this.roster()) as { user_id: string | null; email: string | null; pending?: boolean }[];
      const known = this.memberIds.get(t.id);
      const now = new Set(rows.filter((r) => r.user_id !== null && r.pending !== true).map((r) => r.user_id!));
      this.memberIds.set(t.id, now);
      if (known === undefined) return;
      const fresh = rows.filter((r) => r.user_id !== null && r.pending !== true && !known.has(r.user_id)).map((r) => r.email ?? 'someone');
      if (fresh.length > 0) notify(fresh);
    } catch (e) {
      console.error(`cloud: member watch failed: ${String(e)}`);
    }
  }

  private shareIds = new Map<string, Set<string>>();

  /**
   * Tell the recipient of a session a teammate shared with them. Same shape as
   * watchMembers: the first look only remembers (no notice for old shares),
   * only unopened ones are told, a failed look is tried again next minute.
   */
  async watchShares(): Promise<void> {
    const notify = this.onNewShares;
    if (notify === undefined || this.session === null || this.teamId === null) return;
    try {
      const team = this.teamId;
      const { inbox } = await this.listShares();
      const known = this.shareIds.get(team);
      this.shareIds.set(team, new Set(inbox.map((s) => s.id)));
      if (known === undefined) return;
      const fresh = inbox.filter((s) => !known.has(s.id) && s.opened_at == null);
      if (fresh.length === 0) return;
      // Names are a nicety: a roster that fails still sends the notice.
      const roster = (await this.roster().catch(() => [])) as { user_id: string | null; display_name?: string | null; email?: string | null }[];
      const nameOf = (id: string) => { const m = roster.find((r) => r.user_id === id); return m?.display_name || m?.email || 'a teammate'; };
      notify(fresh.map((s) => nameOf(s.from_user)));
    } catch (e) {
      console.error(`cloud: share watch failed: ${String(e)}`);
    }
  }

  stop(): void {
    if (this.interval !== null) clearInterval(this.interval);
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.interval = null;
    this.flushTimer = null;
  }

  private setConfigInMemory(c: CloudConfig, source: 'env' | 'file' | 'default'): void {
    const url = validCloudUrl(c.url);
    if (url === null || c.key.trim() === '') {
      this.lastError = `the cloud URL ${JSON.stringify(c.url)} is not usable (https, or http to 127.0.0.1 only)`;
      return;
    }
    this.config = { url, key: c.key.trim() };
    this.configSource = source;
  }

  private async saveConfigFile(): Promise<void> {
    const out: Record<string, unknown> = {};
    if (this.config !== null && this.configSource === 'file') {
      out['url'] = this.config.url;
      out['key'] = this.config.key;
    }
    if (this.teamId !== null) out['teamId'] = this.teamId;
    if (this.appKeyOwner !== null) out['appKey'] = this.appKeyOwner;
    await writeJsonAtomic(this.configFile, out);
  }

  /** Null: no sign-in or sign-out has touched the app's key on this computer yet. */
  get appKey(): AppKeyOwner | null {
    return this.appKeyOwner;
  }

  async setAppKey(owner: AppKeyOwner): Promise<void> {
    this.appKeyOwner = owner;
    await this.saveConfigFile();
  }

  /** Point this Senka at a cloud project. Signs out of the previous one. */
  async setConfig(url: string, key: string): Promise<void> {
    if (this.configSource === 'env') {
      throw new CloudError('the cloud is set by SENKA_CLOUD_URL / SENKA_CLOUD_KEY on this machine', 409);
    }
    const origin = validCloudUrl(url);
    if (origin === null) throw new CloudError('the URL must be https://… (or http://127.0.0.1 for a local test)', 400);
    if (key.trim() === '') throw new CloudError('the publishable key is required', 400);
    if (this.config?.url !== origin) this.expiredUser = null;
    this.config = { url: origin, key: key.trim() };
    this.configSource = 'file';
    // Judged by the SESSION's project, not the previous config: on a machine
    // whose cloud.json was lost, "no config yet" is not "a different project",
    // and treating it as one would sign the owner out for re-entering the URL.
    if (this.session !== null && this.session.url !== origin) {
      // A session and a team belong to one project; carrying them over would
      // send the next batch to a team that does not exist there. Parked, not
      // deleted: pointing back at that project finds it again.
      this.parked = this.session;
      this.session = null;
      this.teamId = null;
    }
    if (this.session === null && this.parked !== null && this.parked.url === origin) {
      this.session = this.parked;
      this.parked = null;
      await this.autoPickTeam();
    }
    await this.saveConfigFile();
  }

  /**
   * The publishable key of the configured cloud, or null. Public by design
   * (it is in DEFAULT_CLOUD and in every page that talks to the cloud);
   * status() leaves it out only because the panel has no use for it.
   */
  publicKey(): string | null {
    return this.config?.key ?? null;
  }

  /** The configured sign-in app with this id; a refusal that names the ones there are. */
  signInApp(id: string): SignInApp {
    const a = this.apps.find((x) => x.id === id);
    if (a === undefined) {
      const have = this.apps.map((x) => x.id).join(', ');
      throw new CloudError(`signing in with ${JSON.stringify(id)} is not set up here${have === '' ? '' : ` (offered: ${have})`}`, 400);
    }
    return a;
  }

  /** The tokens held right now, for the log redactor. Never persisted by the caller. */
  secretValues(): readonly string[] {
    if (!this.session) return [];
    const tokens = [this.session.accessToken, this.session.refreshToken];
    if (this.session.chat) {
      const s = JSON.parse(this.session.chat.value) as { access_token: string; refresh_token: string };
      tokens.push(s.access_token, s.refresh_token);
    }
    return tokens;
  }

  get chatLogin(): ChatLogin | undefined {
    return this.session?.chat;
  }

  async keepChat(chat: ChatLogin): Promise<void> {
    const s = this.session;
    if (!s) return;
    s.chat = chat;
    await this.keepSession(s);
  }

  /** Only accept a rotation after the app itself confirms whose session it is. */
  async checkChat(app: SignInApp, chat: ChatLogin, value: string): Promise<'ready' | 'checking' | 'reconnect'> {
    if (this.chatLogin !== chat || app.url !== chat.appUrl) return 'checking';
    const s = JSON.parse(value) as Record<string, unknown> | null;
    const bearer = s?.['access_token'];
    const refresh = s?.['refresh_token'];
    if (typeof bearer !== 'string' || !bearer || typeof refresh !== 'string' || !refresh ||
        (s?.['user'] as { id?: unknown } | undefined)?.id !== chat.userId) return 'reconnect';
    this.onSecrets?.([bearer, refresh]);
    const who = await this.callAt(app, '/auth/v1/user', { method: 'GET', bearer, timeoutMs: 5000 });
    if (who.status === 401 || who.status === 403) return 'reconnect';
    if (who.status !== 200 || this.chatLogin !== chat) return 'checking';
    if ((who.body as { id?: unknown } | null)?.id !== chat.userId) return 'reconnect';
    if (chat.value !== value) await this.keepChat({ ...chat, value });
    return 'ready';
  }

  private closeChat(): void {
    const chat = this.chatLogin;
    if (!chat) return;
    const app = this.apps.find((a) => a.url === chat.appUrl);
    if (!app) return;
    const bearer = (JSON.parse(chat.value) as { access_token: string }).access_token;
    // As for the cloud itself, a network failure must never prevent local sign-out.
    void this.callAt(app, '/auth/v1/logout?scope=local', { method: 'POST', bearer }).catch(() => undefined);
  }

  /** The signed-in cloud account's user id, or null when signed out: whose rows the cloud's RLS answers with. */
  get userId(): string | null {
    return this.session?.userId ?? null;
  }

  get needsSignIn(): boolean {
    return this.config !== null && this.expiredUser !== null;
  }

  /**
   * THE team check, for everything on this machine that talks to the team's
   * server. `teamId` is only ever what the cloud answered (my_teams, an
   * accepted invite, a team it created) and is dropped the moment the cloud
   * says this account is not on it (offTeam), so this is the cloud's word, not
   * this machine's. False is local mode: nothing is sent on this Senka's own.
   */
  get isMember(): boolean {
    return this.session !== null && this.teamId !== null;
  }

  status(): Record<string, unknown> {
    const me = this.session?.userId ?? null;
    const mine = this.outbox.filter((e) => e.user_id === me).length;
    return {
      configured: this.config !== null,
      url: this.config?.url ?? null,
      // The publishable key is public, but echoing it adds nothing the panel needs.
      configSource: this.configSource,
      signedIn: this.session !== null,
      email: this.session?.email ?? null,
      userId: this.session?.userId ?? null,
      ...(this.expiredUser ? { recoveryUserId: this.expiredUser } : {}),
      teamId: this.teamId,
      // The team check (isMember) and what it rests on, for the modules that must stay quiet off a team.
      member: this.isMember,
      teamsListed: this.teamsListed,
      reporting: this.session !== null && this.teamId !== null,
      // `heldForOthers`: turns recorded under another sign-in on this machine,
      // kept until that person signs in again rather than sent as someone else's.
      outbox: { pending: mine, heldForOthers: this.outbox.length - mine, dropped: this.dropped, lastSentAt: this.lastSentAt },
      // A local storage problem outranks a send problem: it is the one that
      // loses something at the next restart.
      lastError: this.storeError ?? this.lastError,
      storeError: this.storeError,
      storeProblem: this.secrets.reason(),
      // One button per app on the sign-in screen; ids and labels only.
      signInApps: this.apps.map((a) => ({ id: a.id, label: a.label })),
    };
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  private requireConfig(): CloudConfig {
    if (this.config === null) throw new CloudError('no cloud is configured yet', 409);
    return this.config;
  }

  private call(
    path: string,
    init: { method: string; body?: unknown; bearer?: string; timeoutMs?: number },
  ): Promise<{ status: number; body: unknown }> {
    return this.callAt(this.requireConfig(), path, init);
  }

  /** One request to a Supabase project: this cloud, or an app a person signs in with. */
  private async callAt(
    c: CloudConfig,
    path: string,
    init: { method: string; body?: unknown; bearer?: string; timeoutMs?: number },
  ): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = { apikey: c.key, 'content-type': 'application/json' };
    if (init.bearer !== undefined) headers['authorization'] = `Bearer ${init.bearer}`;
    let res: Response;
    try {
      res = await this.fetchFn(`${c.url}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
      });
    } catch (e) {
      throw new CloudError(`could not reach the cloud: ${(e as Error).message}`, 0);
    }
    const text = await res.text();
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON (a proxy's HTML error page). Only the status is useful, and
        // the page itself is never quoted: it could carry anything.
        body = null;
      }
    }
    return { status: res.status, body };
  }

  private sessionFrom(body: unknown): Session {
    // A 200 whose body is not JSON (a proxy page) must fail as a CloudError,
    // not as a TypeError reading a property of null.
    if (typeof body !== 'object' || body === null) throw new CloudError('the cloud answered without a session', 502);
    const b = body as Record<string, unknown>;
    const user = (b['user'] ?? {}) as Record<string, unknown>;
    const access = b['access_token'];
    const refresh = b['refresh_token'];
    if (typeof access !== 'string' || typeof refresh !== 'string' || typeof user['id'] !== 'string') {
      throw new CloudError('the cloud answered without a session', 502);
    }
    const expiresAt =
      typeof b['expires_at'] === 'number'
        ? b['expires_at']
        : Math.floor(this.now() / 1000) + (typeof b['expires_in'] === 'number' ? b['expires_in'] : 3600);
    return {
      accessToken: access,
      refreshToken: refresh,
      expiresAt,
      userId: user['id'],
      email: typeof user['email'] === 'string' ? user['email'] : '',
      url: this.requireConfig().url,
    };
  }

  private async keepSession(s: Session): Promise<void> {
    this.session = s;
    this.onSecrets?.([s.accessToken, s.refreshToken]);
    try {
      await this.secrets.set(SESSION_KEY, JSON.stringify(s));
      // Only a successful save clears this; a good send never does.
      this.storeError = null;
    } catch (e) {
      // Signed in for this run, but it will not survive a restart -- said, not hidden.
      this.storeError = `signed in, but the sign-in could not be saved (a restart will sign you out): ${(e as Error).message}`;
    }
  }

  private async forgetSession(): Promise<void> {
    this.closeChat();
    this.session = null;
    this.teamsListed = null;
    try {
      await this.secrets.delete(SESSION_KEY);
    } catch (e) {
      this.storeError = `could not remove the saved sign-in: ${(e as Error).message}`;
    }
  }

  /** Pick the team when there is exactly one; say why when the list could not be read. */
  private async autoPickTeam(): Promise<void> {
    if (this.teamId !== null) return;
    try {
      const invited = await this.emailInvitedTeams();
      if (invited.length === 1) {
        // An email-bound invite auto-joins the person as their role, pending
        // approval. They land on the team immediately (but cannot do anything
        // useful until the owner/admin approves them).
        await this.acceptEmailInvite('');
        return;
      }
      const teams = await this.teams();
      if (teams.length === 1) this.teamId = teams[0]!.id;
    } catch (e) {
      this.lastError = `signed in, but the team list could not be read: ${(e as Error).message}`;
    }
  }

  /**
   * A valid access token, refreshing when it is within a minute of expiry.
   *
   * One refresh at a time: Supabase rotates the refresh token on every use,
   * so two concurrent refreshes would each spend the same token and the
   * second would be refused -- signing the owner out for no reason.
   */
  private async accessToken(): Promise<string> {
    const s = this.session;
    if (s === null) throw new CloudError('sign in to the cloud first', 401);
    if (s.expiresAt - 60 > this.now() / 1000) return s.accessToken;
    const fresh = await this.refresh();
    if (fresh === null) throw new CloudError('the cloud sign-in expired; sign in again', 401);
    return fresh.accessToken;
  }

  private refresh(): Promise<Session | null> {
    if (this.refreshing !== null) return this.refreshing;
    const current = this.session;
    this.refreshing = (async () => {
      if (current === null) return null;
      const r = await this.call('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        body: { refresh_token: current.refreshToken },
      });
      // A new interactive sign-in can finish while the old refresh is in flight.
      if (this.session !== current) return this.session?.userId === current.userId ? this.session : null;
      if (r.status === 200) {
        const s = this.sessionFrom(r.body);
        this.renewedAt = this.now();
        if (current.chat && current.userId === s.userId) s.chat = current.chat;
        await this.keepSession(s);
        // Seen in the daemon log: the sign-in staying alive is otherwise invisible until it is not.
        console.log(`cloud: sign-in renewed, valid until ${new Date(s.expiresAt * 1000).toISOString()}`);
        return s;
      }
      if (r.status === 400 || r.status === 401 || r.status === 403) {
        // The refresh token is dead (revoked, reused, the user was deleted).
        // Staying "signed in" would fail every call from here on.
        this.expiredUser = current.userId;
        this.lastError = `signed out: ${errorText(r.body, r.status)}`;
        await this.forgetSession();
        return null;
      }
      // A 5xx or a network blip is not a sign-out. Keep the session and try later.
      throw new CloudError(errorText(r.body, r.status), r.status);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /**
   * One PostgREST request as the signed-in user, for rpc and plain selects
   * alike: on a 401, one refresh and one retry (revoked early, or the clock is
   * off). A non-2xx becomes a CloudError carrying the body's error code.
   */
  private async asUser<T>(path: string, init: { method: string; body?: unknown; timeoutMs?: number }): Promise<T> {
    // Local mode, decided here so no caller can leak past it: before the token
    // is even looked at (a renewal is a request too). The same answer as
    // requireTeam, so "no team" reads the same wherever it is met.
    if (this.localWithoutTeam && this.session !== null && this.teamId === null && !JOIN_DOORS.test(path.split('?')[0]!)) {
      throw new CloudError('create or join a team first', 409);
    }
    let token = await this.accessToken();
    let r = await this.call(path, { ...init, bearer: token });
    if (r.status === 401 && this.session !== null) {
      const fresh = await this.refresh();
      if (fresh === null) throw new CloudError('the cloud sign-in expired; sign in again', 401);
      token = fresh.accessToken;
      r = await this.call(path, { ...init, bearer: token });
    }
    if (r.status < 200 || r.status >= 300) throw new CloudError(errorText(r.body, r.status), r.status, errorCode(r.body));
    return r.body as T;
  }

  /** Call a database function as the signed-in user. */
  rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
    return this.asUser<T>(`/rest/v1/rpc/${name}`, { method: 'POST', body: args });
  }

  /**
   * POST to an Edge Function as the signed-in user (the GitHub and pages
   * gateways). `timeoutMs` for a function that does slow work before it
   * answers -- the pages gateway waits for a Netlify deploy.
   */
  invoke<T = unknown>(fn: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    return this.asUser<T>(`/functions/v1/${fn}`, { method: 'POST', body, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  }

  /** A plain select through RLS, as the signed-in user. `query` is the PostgREST query string. */
  select<T = unknown>(table: string, query: string): Promise<T> {
    return this.asUser<T>(`/rest/v1/${table}?${query}`, { method: 'GET' });
  }

  // -------------------------------------------------------------------------
  // Account
  // -------------------------------------------------------------------------

  /**
   * The password is a cloud worker's own account (cloud-setup.ts makes it,
   * cloud-worker.ts signs in with it). No route of the daemon leads here: a
   * person enters with the app account (signInWithApp; owner, 2026-12-28).
   * Returns whether the project wants the email confirmed before a sign-in works.
   */
  async signUp(email: string, password: string): Promise<{ confirmEmail: boolean }> {
    const r = await this.call('/auth/v1/signup', { method: 'POST', body: { email: email.trim(), password } });
    if (r.status < 200 || r.status >= 300) throw new CloudError(errorText(r.body, r.status), r.status);
    const b = (r.body ?? {}) as Record<string, unknown>;
    if (typeof b['access_token'] === 'string') {
      await this.adoptSession(this.sessionFrom(b));
      return { confirmEmail: false };
    }
    return { confirmEmail: true };
  }

  /**
   * Where EVERY way of signing in ends: a person's app account (signInWithApp),
   * a worker's password. One identity -- the Senka Cloud user -- however
   * the person got here, so the team, the jobs and the outbox follow the user
   * id and never the door. A second, parallel "signed in via X" state is
   * exactly how data would be lost when someone switched doors.
   */
  private async adoptSession(s: Session): Promise<void> {
    const previousUser = this.session?.userId ?? this.expiredUser;
    if (previousUser !== null && previousUser !== s.userId) {
      // A different person on this machine: the team belonged to the last one.
      this.teamId = null;
      this.teamsListed = null;
    }
    this.closeChat();
    await this.keepSession(s);
    if (s.userId === this.expiredUser) this.expiredUser = null;
    this.lastError = null;
    // Pick the team automatically when there is exactly one; that is the
    // normal case and asking would be a question with one answer.
    await this.autoPickTeam();
    await this.saveConfigFile();
    // The team's server address, so the first turn after signing in already uses it.
    await this.loadTeamHub();
    void this.flush();
  }

  async signIn(email: string, password: string): Promise<void> {
    const r = await this.call('/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: { email: email.trim(), password },
    });
    if (r.status !== 200) throw new CloudError(errorText(r.body, r.status), r.status);
    await this.adoptSession(this.sessionFrom(r.body));
  }

  /**
   * Senka's own email code. No route of the daemon leads here since 2026-12-28;
   * the cloud's tests sign an account in with it (an email-proven session, as
   * the app sign-in ends in). The email carries a code and/or a link
   * (which one depends on the project's email template); signInWithCode takes
   * either. A new address gets a new account, like "Create account" does --
   * the owner's team accounts are his own addresses (2026-10-18).
   */
  async sendSignInCode(email: string): Promise<void> {
    const e = email.trim();
    if (!e.includes('@')) throw new CloudError('type your email first', 400);
    const r = await this.call('/auth/v1/otp', { method: 'POST', body: { email: e, create_user: true } });
    if (r.status < 200 || r.status >= 300) throw new CloudError(errorText(r.body, r.status), r.status);
  }

  /** Finish an email sign-in with the code from the email, or the whole link pasted. */
  async signInWithCode(email: string, codeOrLink: string): Promise<void> {
    await this.adoptSession(this.sessionFrom(await this.verifyAt(this.requireConfig(), email, codeOrLink, 'sign-in')));
  }

  /**
   * Send the sign-in email of an APP the person has an account on (Stvorio).
   * Nothing is created there: an address the app does not know is refused,
   * because "sign in with <app>" means an account the app already has.
   */
  async sendAppCode(app: SignInApp, email: string): Promise<void> {
    const e = email.trim();
    if (!e.includes('@')) throw new CloudError('type your email first', 400);
    const target: CloudConfig = { url: app.url, key: app.key };
    const r =
      app.sendCode === undefined
        ? await this.callAt(target, '/auth/v1/otp', { method: 'POST', body: { email: e, create_user: false } })
        : await this.callAt(target, app.sendCode.path, { method: 'POST', bearer: app.key, body: { ...app.sendCode.body, email: e } });
    const b = (r.body ?? {}) as Record<string, unknown>;
    if (r.status < 200 || r.status >= 300) throw new CloudError(`${app.label}: ${errorText(r.body, r.status)}`, r.status);
    // An app's own sender may answer 200 with "no such account" (Stvorio's does).
    if (b['userNotFound'] === true) throw new CloudError(`${app.label} has no account with ${e}`, 404);
    // ...and a 200 that says it did not send is not "sent".
    if (b['success'] === false) throw new CloudError(`${app.label} did not send the sign-in email: ${errorText(r.body, r.status)}`, 502);
  }

  /**
   * Sign in to THIS cloud with an app account: the app checks the code and
   * hands a session; the cloud's app-sign-in function checks that session at
   * the app and answers with a one-time sign-in for the Senka Cloud user with
   * the same email (cloud/supabase/functions/app-sign-in). The app's session
   * is closed again (this device only) unless the linked chat takes it over.
   *
   * `also` runs once the Senka sign-in landed, while the app's session is
   * still open: what else that one sign-in connects (the daemon's
   * connectAppWith). It answers true when it took the session over; only then
   * is the session left open here.
   */
  async signInWithApp(app: SignInApp, email: string, codeOrLink: string, also?: (s: AppSession) => Promise<boolean>): Promise<void> {
    const target: CloudConfig = { url: app.url, key: app.key };
    const appSession = await this.verifyAt(target, email, codeOrLink, app.label);
    const appToken = typeof appSession['access_token'] === 'string' ? appSession['access_token'] : '';
    if (appToken === '') throw new CloudError(`${app.label} answered without a session`, 502);
    const appRefresh = typeof appSession['refresh_token'] === 'string' ? appSession['refresh_token'] : '';
    this.onSecrets?.(appRefresh === '' ? [appToken] : [appToken, appRefresh]);
    // scope=local: the default (global) would sign the person out of the
    // app in every browser they use it in. Best effort -- the token expires
    // on its own within the hour, and nothing here kept it.
    const close = async (): Promise<void> => {
      await this.callAt(target, '/auth/v1/logout?scope=local', { method: 'POST', bearer: appToken }).catch(() => undefined);
    };
    let taken = false;
    try {
      const { session, teamError } = await this.cloudSessionFor(app, appToken);
      await this.adoptSession(session);
      // Signed in either way; a team that could not be linked is said, not swallowed.
      if (teamError !== undefined) this.lastError = `signed in, but your ${app.label} team could not be linked: ${teamError}`;
      const appUser = (appSession['user'] ?? {}) as Record<string, unknown>;
      if (also !== undefined && typeof appUser['id'] === 'string') {
        taken = await also({ userId: appUser['id'], session: appSession, post: (path, body) => this.callAt(target, path, { method: 'POST', bearer: appToken, body }), close });
      }
    } finally {
      if (!taken) await close();
    }
  }

  /** This cloud's own session for a person the app just vouched for. */
  private async cloudSessionFor(app: SignInApp, appToken: string): Promise<{ readonly session: Session; readonly teamError?: string }> {
    const x = await this.call('/functions/v1/app-sign-in', { method: 'POST', body: { app: app.id, access_token: appToken } });
    const xb = (x.body ?? {}) as Record<string, unknown>;
    if (x.status !== 200 || typeof xb['token_hash'] !== 'string') {
      throw new CloudError(`signing in with ${app.label}: ${errorText(x.body, x.status)}`, x.status === 200 ? 502 : x.status);
    }
    const v = await this.call('/auth/v1/verify', { method: 'POST', body: { type: 'magiclink', token_hash: xb['token_hash'] } });
    if (v.status !== 200) throw new CloudError(`signing in with ${app.label}: ${errorText(v.body, v.status)}`, v.status);
    return { session: this.sessionFrom(v.body), ...(typeof xb['team_error'] === 'string' ? { teamError: xb['team_error'] } : {}) };
  }

  /**
   * Who is this, by their app account? For the team server's phone page (phone-relay.ts): the
   * checks of signInWithApp, but nobody is signed in HERE. The app's session is closed before
   * this returns, the cloud's by the caller, once it has asked what it needs.
   */
  async identifyWithApp(app: SignInApp, email: string, codeOrLink: string): Promise<{ readonly userId: string; readonly token: string; readonly close: () => Promise<void> }> {
    const target: CloudConfig = { url: app.url, key: app.key };
    const appSession = await this.verifyAt(target, email, codeOrLink, app.label);
    const appToken = typeof appSession['access_token'] === 'string' ? appSession['access_token'] : '';
    if (appToken === '') throw new CloudError(`${app.label} answered without a session`, 502);
    try {
      const { session } = await this.cloudSessionFor(app, appToken);
      const close = async (): Promise<void> => void (await this.call('/auth/v1/logout?scope=local', { method: 'POST', bearer: session.accessToken }));
      return { userId: session.userId, token: session.accessToken, close };
    } finally {
      await this.callAt(target, '/auth/v1/logout?scope=local', { method: 'POST', bearer: appToken }).catch(() => undefined);
    }
  }

  /** Check an email code or pasted link at a project; the raw session body on success. */
  private async verifyAt(c: CloudConfig, email: string, codeOrLink: string, label: string): Promise<Record<string, unknown>> {
    const proof = parseEmailProof(codeOrLink);
    if (proof === null) throw new CloudError('paste the code from the email, or the whole sign-in link', 400);
    const body =
      proof.kind === 'code'
        ? { type: 'email', email: email.trim(), token: proof.code }
        : { type: proof.type, token_hash: proof.tokenHash };
    if (proof.kind === 'code' && !email.includes('@')) throw new CloudError('type the email the code was sent to', 400);
    const v = await this.callAt(c, '/auth/v1/verify', { method: 'POST', body });
    if (v.status !== 200) throw new CloudError(`${label}: ${errorText(v.body, v.status)}`, v.status);
    if (typeof v.body !== 'object' || v.body === null) throw new CloudError(`${label} answered without a session`, 502);
    return v.body as Record<string, unknown>;
  }


  /**
   * Sign THIS computer out. scope=local revokes this Senka's own session and
   * no other: the default (global) would sign the person out of every
   * computer their account is signed in on -- the opposite of what one Sign
   * out button on one machine says (owner, 2026-10-19).
   */
  async signOut(): Promise<void> {
    const s = this.session;
    if (s !== null && this.config !== null) {
      // Best effort: the local sign-out is what matters, and it happens below
      // whether or not the cloud heard.
      await this.call('/auth/v1/logout?scope=local', { method: 'POST', bearer: s.accessToken }).catch(() => undefined);
    }
    await this.forgetSession();
    this.expiredUser = null;
    this.teamId = null;
    await this.saveConfigFile();
  }

  // -------------------------------------------------------------------------
  // Team
  // -------------------------------------------------------------------------

  // TODO(team): for now every account on the owner's team is a pseudonym of
  // the owner (his decision, 2026-10-18) and the roles are the cloud's
  // existing owner/admin/member, unchanged. When the team is shared with real
  // people, the rules for who may use which subscription and see what are
  // decided THEN, in the cloud (team_cloud.sql) and in app-sign-in/core.ts
  // (an app's team role -> this team's role) -- not by adding a second role
  // check here.
  async teams(): Promise<Team[]> {
    const rows = await this.rpc<{ team_id: string; name: string; role: TeamRole; members: number }[]>('my_teams', {});
    const teams = rows.map((r) => ({ id: r.team_id, name: r.name, role: r.role, members: Number(r.members) }));
    this.teamsListed = teams.length;
    return teams;
  }

  async createTeam(name: string, displayName: string): Promise<string> {
    const id = await this.rpc<string>('create_team', { p_name: name, p_display_name: displayName });
    this.teamId = id;
    await this.saveConfigFile();
    return id;
  }

  async joinTeam(code: string, displayName: string): Promise<string> {
    const id = await this.rpc<string>('accept_invite', { p_code: code.trim(), p_display_name: displayName });
    this.teamId = id;
    await this.saveConfigFile();
    await this.loadTeamHub();
    return id;
  }

  async selectTeam(teamId: string): Promise<void> {
    const teams = await this.teams();
    if (!teams.some((t) => t.id === teamId)) throw new CloudError('you are not on that team', 403);
    this.teamId = teamId;
    await this.saveConfigFile();
    await this.loadTeamHub();
  }

  private requireTeam(): string {
    if (this.teamId === null) throw new CloudError('create or join a team first', 409);
    return this.teamId;
  }

  roster(): Promise<unknown> {
    return this.rpc('team_roster', { p_team: this.requireTeam() });
  }

  /** Change the name teammates see for you. */
  async setMyName(name: string): Promise<void> {
    await this.rpc('set_my_display_name', { p_team: this.requireTeam(), p_name: name });
  }

  invite(role: 'admin' | 'member'): Promise<string> {
    return this.rpc<string>('create_invite', { p_team: this.requireTeam(), p_role: role });
  }

  /** Owner/admin: invite a specific email address. The person joins automatically when they sign in, pending approval. */
  async emailInvite(email: string, role: 'admin' | 'member'): Promise<string> {
    return this.rpc<string>('create_email_invite', { p_team: this.requireTeam(), p_email: email.trim(), p_role: role });
  }

  /** The signed-in person accepts any pending email invite for their address. */
  async acceptEmailInvite(displayName: string): Promise<string> {
    const id = await this.rpc<string>('accept_email_invite', { p_display_name: displayName.trim() });
    this.teamId = id;
    await this.saveConfigFile();
    await this.loadTeamHub();
    return id;
  }

  /** Teams this account could auto-join because its email has a pending invite. */
  emailInvitedTeams(): Promise<{ team_id: string; name: string; role: TeamRole; invite_id: string }[]> {
    return this.rpc<{ team_id: string; name: string; role: TeamRole; invite_id: string }[]>('my_email_invited_teams', {});
  }

  /** Owner/admin: pending email invites for the current team. */
  pendingEmailInvites(): Promise<unknown> {
    return this.rpc('team_pending_invites', { p_team: this.requireTeam() });
  }

  /** Owner/admin: reject an unused email invite (signing in accepts it; there is no approval step). */
  resolveEmailInvite(inviteId: string, status: 'rejected'): Promise<boolean> {
    return this.rpc<boolean>('resolve_email_invite', { p_invite: inviteId, p_status: status });
  }

  /** Owner/admin: cancel a pending email invite before it is used. */
  cancelEmailInvite(inviteId: string): Promise<boolean> {
    return this.rpc<boolean>('cancel_email_invite', { p_invite: inviteId });
  }

  invites(): Promise<unknown> {
    return this.rpc('team_open_invites', { p_team: this.requireTeam() });
  }

  revokeInvite(code: string): Promise<boolean> {
    return this.rpc<boolean>('revoke_invite', { p_code: code });
  }

  async removeMember(userId: string): Promise<boolean> {
    const team = this.requireTeam();
    const ok = await this.rpc<boolean>('remove_member', { p_team: team, p_user: userId });
    if (ok && userId === this.session?.userId) {
      // Left the team: stop attributing new turns to it.
      this.teamId = null;
      // One look at what is left: off a team nothing asks on its own, and the
      // team's skills on this disk go only on the cloud's confirmed "none". A
      // look that fails leaves "not known" (nothing is deleted), never a stale count.
      this.teamsListed = null;
      await this.teams().catch(() => undefined);
      await this.saveConfigFile();
    }
    return ok;
  }

  setRole(userId: string, role: 'admin' | 'member'): Promise<boolean> {
    return this.rpc<boolean>('set_member_role', { p_team: this.requireTeam(), p_user: userId, p_role: role });
  }

  // ---- Server (hub) access per member (20261021120000_hub_access.sql) ----
  // Who may change it is decided by set_hub_policy in the database (owner or
  // admin; never a member, never the owner by an admin) -- not here.

  /** Owner/admin: every member's hub policy (a member without a row reads 'none'). A member gets 42501. */
  hubPolicies(): Promise<unknown[]> {
    return this.rpc<unknown[]>('team_hub_policies', { p_team: this.requireTeam() });
  }

  /** Owner/admin: the team's hub seats. A member gets 42501. */
  hubSeats(): Promise<unknown[]> {
    return this.rpc<unknown[]>('team_hub_seats', { p_team: this.requireTeam() });
  }

  /** The signed-in person's own policy on the current team: one my_hub_policy row, or null. */
  async myHubPolicy(): Promise<unknown> {
    const rows = await this.rpc<unknown[]>('my_hub_policy', { p_team: this.requireTeam() });
    return Array.isArray(rows) ? (rows[0] ?? null) : null;
  }

  /** Owner/admin: set one member's hub policy; answers the new version. */
  async setHubPolicy(
    userId: string,
    access: 'none' | 'seats',
    seats: readonly string[],
    models: readonly string[] | null,
    budgets: { week: number | null; fiveHour: number | null } = { week: null, fiveHour: null },
  ): Promise<number> {
    const v = await this.rpc<number | string>('set_hub_policy', {
      p_team: this.requireTeam(),
      p_user: userId,
      p_access: access,
      p_seats: seats,
      p_models: models,
      p_budget_week: budgets.week,
      p_budget_5h: budgets.fiveHour,
    });
    const n = Number(v);
    if (!Number.isFinite(n)) throw new CloudError('the cloud answered set_hub_policy without a version', 502);
    return n;
  }

  /**
   * A valid access token for the hub, which checks it at this cloud itself
   * (hub-auth.ts). Never logged: the redactor already knows it (secretValues).
   * `refused`: the hub turned that token down -- renew it, unless a refresh
   * already replaced it (two runs refused at once must not rotate it twice).
   */
  async hubToken(refused?: string): Promise<string> {
    if (refused === undefined || this.session?.accessToken !== refused) return this.accessToken();
    // A token renewed under a minute ago and refused anyway is refused for a
    // reason renewing cannot cure (another project, the hub's clock): renewing
    // again on every 2 s poll would rotate the refresh token ~45 times in 90 s.
    if (this.now() - this.renewedAt < 60_000) throw new CloudError('the team server refuses this Senka Cloud sign-in even freshly renewed; sign in again', 401);
    const s = await this.refresh();
    if (s === null) throw new CloudError('the cloud sign-in expired; sign in again', 401);
    return s.accessToken;
  }

  /** The picked team's hub address as last read (team_hub), keyed by team; null = none or not read. */
  private teamHub: { team: string; url: string | null; at: number } | null = null;
  private teamHubLoading: Promise<string | null> | null = null;

  /** Read the picked team's hub address (migration 20261024120000_team_hub_url.sql). Never throws: unreadable = no hub. */
  loadTeamHub(): Promise<string | null> {
    if (this.teamHubLoading !== null) return this.teamHubLoading;
    this.teamHubLoading = (async () => {
      const team = this.teamId;
      if (this.session === null || team === null) {
        this.teamHub = null;
        return null;
      }
      let url: string | null = null;
      try {
        const v = await this.rpc<string | null>('team_hub', { p_team: team });
        url = typeof v === 'string' && /^https?:\/\/[^\s/]+$/.test(v) ? v : null;
      } catch (e) {
        // The cloud's own "no" (removed, or the team is gone) ends the membership
        // here too: asked every minute, it is what keeps isMember the cloud's word.
        if (e instanceof CloudError && NOT_A_MEMBER.test(e.message)) {
          await this.offTeam(team);
          return null;
        }
        // Fail closed: no address means this computer's own CLI, never a guess.
        console.warn(`team cloud: the team's server address could not be read: ${(e as Error).message}`);
      }
      const before = this.teamHub?.team === team ? this.teamHub.url : null;
      this.teamHub = { team, url, at: this.now() };
      if (before !== url) this.onHubChange?.();
      return url;
    })().finally(() => {
      this.teamHubLoading = null;
    });
    return this.teamHubLoading;
  }

  private repickAt = 0;
  /**
   * Signed in with no team picked, and the cloud never answered "no team" in this
   * run: ask again, at most once a minute. A sign-in whose team list failed once
   * (autoPickTeam) otherwise stayed teamless for good -- no hub, Claude greyed out
   * (2026-12-01, a member whose cloud row and team_hub were both fine).
   */
  private repickTeam(): void {
    if (this.teamsListed !== null || this.now() - this.repickAt < 60_000) return;
    this.repickAt = this.now();
    void (async () => {
      await this.autoPickTeam();
      if (this.teamId === null) return;
      await this.saveConfigFile();
      await this.loadTeamHub();
    })().catch((e: unknown) => console.warn(`team cloud: picking the team again failed: ${(e as Error).message}`));
  }

  /** The cloud said this account is not on `team`: forget the pick, so this Senka stops asking (local mode). */
  private async offTeam(team: string): Promise<void> {
    if (this.teamId !== team) return;
    this.teamId = null;
    this.teamHub = null;
    // What the cloud listed before is no longer true; a failed look below leaves "not known", never a stale count.
    this.teamsListed = null;
    this.lastError = 'you are no longer on that team; this Senka works locally until you join one (Settings -> Team)';
    console.warn('team cloud: the cloud no longer has this account on its team; working locally');
    // One look at what is left, so the rest of this Senka knows whether the account is on any team at all.
    await this.teams().catch(() => undefined);
    await this.saveConfigFile();
    this.onHubChange?.();
  }

  /**
   * The team's hub for this computer: its address (set by the owner) and this
   * person's own Cloud token, which the hub checks at this cloud and against
   * their hub_policies row (hub-auth.ts). Sync, for the provider code; it
   * re-reads the address and refreshes the token in the background.
   */
  hubTarget(): HubTarget | null {
    const s = this.session;
    const team = this.teamId;
    if (s !== null && team === null) this.repickTeam();
    if (s === null || team === null) return null;
    const cached = this.teamHub !== null && this.teamHub.team === team ? this.teamHub : null;
    if (cached === null || this.now() - cached.at > 60_000) void this.loadTeamHub();
    if (s.expiresAt - 300 < this.now() / 1000) void this.refresh().catch(() => undefined);
    // `fresh`: a run outlives this snapshot's token (HubTarget.fresh). A sign-out
    // is null; a 5xx or a network blip is thrown on, and the run retries.
    const fresh = (refused?: string): Promise<string | null> =>
      this.hubToken(refused).catch((e: unknown) => {
        if (e instanceof CloudError && e.status === 401) return null;
        throw e;
      });
    return cached?.url != null ? { url: cached.url, token: s.accessToken, fresh } : null;
  }

  /** Owner only (the database checks): the share of every hub subscription kept for the owner; null = none. */
  async setHubReserve(pct: number | null): Promise<number | null> {
    const v = await this.rpc<number | string | null>('set_hub_reserve', { p_team: this.requireTeam(), p_pct: pct });
    return v === null ? null : Number(v);
  }

  /** Owner only (the database checks): set or clear ('' ) the team's hub address. */
  async setTeamHub(url: string): Promise<string | null> {
    const v = await this.rpc<string | null>('set_team_hub', { p_team: this.requireTeam(), p_url: url.trim() });
    await this.loadTeamHub();
    return typeof v === 'string' ? v : null;
  }

  /** Owner only: make someone on the team its owner; the caller becomes an admin. */
  transferOwnership(userId: string): Promise<boolean> {
    return this.rpc<boolean>('transfer_ownership', { p_team: this.requireTeam(), p_user: userId });
  }

  /** Leave the current team. The owner cannot: they hand it over or delete it first. */
  async leaveTeam(): Promise<boolean> {
    const me = this.session?.userId;
    if (me === undefined) throw new CloudError('sign in to the cloud first', 401);
    // Send what was spent while on the team first; after leaving, the server
    // refuses those turns and they would be set aside uncounted. If they
    // cannot go now, the leave waits rather than losing them.
    await this.flush();
    const team = this.requireTeam();
    const unsent = this.outbox.filter((e) => e.user_id === me && e.team_id === team).length;
    if (unsent > 0) {
      throw new CloudError(`${unsent} turn(s) for this team are not sent yet (${this.lastError ?? 'the cloud did not take them'}); try leaving again once they are`, 409);
    }
    return this.removeMember(me);
  }

  /**
   * Owner only: end the team, with every member, invite and usage row. The
   * name is typed back as the confirmation, and checked by the database.
   */
  async deleteTeam(confirmName: string): Promise<boolean> {
    const team = this.requireTeam();
    const ok = await this.rpc<boolean>('delete_team', { p_team: team, p_confirm_name: confirmName });
    if (ok) {
      // Turns queued for a team that no longer exists can never be sent.
      const before = this.outbox.length;
      this.outbox = this.outbox.filter((e) => e.team_id !== team);
      if (this.outbox.length !== before) await this.persistOutbox();
      this.teamId = null;
      await this.saveConfigFile();
    }
    return ok;
  }

  async usage(days: number): Promise<{ rows: unknown; daily: unknown; since: string }> {
    const team = this.requireTeam();
    const since = new Date(this.now() - Math.max(1, Math.min(366, days)) * 86_400_000).toISOString();
    // Sent first, so the report includes this machine's most recent turns.
    await this.flush();
    const [rows, daily] = await Promise.all([
      this.rpc('team_usage', { p_team: team, p_since: since }),
      this.rpc('team_usage_daily', { p_team: team, p_since: since }),
    ]);
    return { rows, daily, since };
  }

  // -------------------------------------------------------------------------
  // Team skills and session shares (migration 20261004120000)
  // -------------------------------------------------------------------------

  /** The current team's id, for callers that key local state by team. Throws 409 when there is none. */
  currentTeam(): string {
    return this.requireTeam();
  }

  /** Owner/admin: publish or replace one SKILL.md for the team. The database re-checks role, name and size. */
  publishSkill(name: string, body: string): Promise<boolean> {
    return this.rpc<boolean>('publish_team_skill', { p_team: this.requireTeam(), p_name: name, p_body: body });
  }

  unpublishSkill(name: string): Promise<boolean> {
    return this.rpc<boolean>('unpublish_team_skill', { p_team: this.requireTeam(), p_name: name });
  }

  listTeamSkills(): Promise<TeamSkillRow[]> {
    return this.select<TeamSkillRow[]>(
      'team_skills',
      `team=eq.${encodeURIComponent(this.requireTeam())}&select=name,body,published_by,updated_at&order=name`,
    );
  }

  // ---- Rules and knowledge for the team (20261222120000_team_rules_knowledge.sql) ----

  /** Team owner only (the database checks): give one record to the team; answers its version number. */
  publishKnowledge(kind: string, name: string, title: string, body: string): Promise<number> {
    return this.rpc<number>('publish_team_knowledge', { p_team: this.requireTeam(), p_kind: kind, p_name: name, p_title: title, p_body: body });
  }

  /** Team owner only: take one record back from the team. */
  withdrawKnowledge(kind: string, name: string): Promise<boolean> {
    return this.rpc<boolean>('withdraw_team_knowledge', { p_team: this.requireTeam(), p_kind: kind, p_name: name });
  }

  listTeamKnowledge(): Promise<TeamKnowledgeRow[]> {
    return this.select<TeamKnowledgeRow[]>(
      'team_knowledge',
      `team=eq.${encodeURIComponent(this.requireTeam())}&select=kind,name,title,body,published_by,updated_at&order=kind,name`,
    );
  }

  // ---- The Copilot room's learning loop (20261014120000_copilot_room.sql) ----

  /** The picked team, or null -- for background work that skips quietly instead of failing. */
  teamOrNull(): string | null {
    return this.session === null ? null : this.teamId;
  }

  /** Every published version of one team skill, newest first. */
  skillVersions(name: string): Promise<TeamSkillVersionRow[]> {
    return this.select<TeamSkillVersionRow[]>(
      'team_skill_versions',
      `team=eq.${encodeURIComponent(this.requireTeam())}&name=eq.${encodeURIComponent(name)}&select=name,n,body,published_by,at&order=n.desc`,
    );
  }

  /** Owner/admin: put version `n` back; answers the new version's number. */
  restoreSkill(name: string, n: number): Promise<number> {
    return this.rpc<number>('restore_team_skill', { p_team: this.requireTeam(), p_name: name, p_n: n });
  }

  /**
   * Record Copilot turns (at most 50 a call) for `team`. A resent turn_ref
   * updates its row. Each row stands alone: the ones the table refused come
   * back in `rejected`, with the reason; the rest are kept.
   */
  recordObservations(team: string, rows: readonly RoomObservation[]): Promise<{ recorded: number; rejected: { turn_ref: string; error: string }[] }> {
    return this.rpc('record_room_observations', { p_team: team, p_rows: rows });
  }

  /**
   * The observations this person may read (owner/admin: the whole team's)
   * that the cloud RECEIVED since `since`, oldest first, at most `limit`;
   * `more` when there were more than that.
   */
  async observationsReceived(since: string, limit: number): Promise<{ rows: RoomObservationRow[]; more: boolean }> {
    const rows = await this.select<RoomObservationRow[]>(
      'room_observations',
      `team=eq.${encodeURIComponent(this.requireTeam())}&received_at=gte.${encodeURIComponent(since)}&select=id,actor,generator,model,request,answer,actions,outcome,correction,skills,turn_ref,at,received_at&order=received_at.asc&limit=${limit + 1}`,
    );
    return { rows: rows.slice(0, limit), more: rows.length > limit };
  }

  /** The current version of every published skill with this prefix (a room's). */
  async roomSkillHeads(prefix: string): Promise<Record<string, number>> {
    const rows = await this.rpc<{ name: string; n: number }[]>('room_skill_heads', { p_team: this.requireTeam(), p_prefix: prefix });
    return Object.fromEntries(rows.map((r) => [r.name, Number(r.n)]));
  }

  /**
   * Owner/admin: publish a room skill's new body and approve the proposals it
   * carries, in one transaction. Refused when the skill is no longer at
   * `baseVersion` (someone published or restored meanwhile) or the body is
   * unchanged. Answers the new version.
   */
  publishRoomSkill(name: string, body: string, baseVersion: number, prefix: string, proposals: readonly string[]): Promise<number> {
    return this.rpc<number>('publish_room_skill', { p_team: this.requireTeam(), p_name: name, p_body: body, p_base_version: baseVersion, p_prefix: prefix, p_proposals: proposals });
  }

  /** Owner/admin: write (or replace) the digest of one day. Answers its id. */
  saveDigest(day: string, summary: string, observations: number): Promise<string> {
    return this.rpc<string>('save_room_digest', { p_team: this.requireTeam(), p_day: day, p_summary: summary, p_observations: observations });
  }

  digests(limit = 14): Promise<RoomDigestRow[]> {
    return this.select<RoomDigestRow[]>(
      'room_digests',
      `team=eq.${encodeURIComponent(this.requireTeam())}&select=id,day,summary,observations,created_at&order=day.desc&limit=${limit}`,
    );
  }

  /** Propose a change to one skill. `senka` is the digest's source (owner/admin only). */
  propose(p: { skill: string; title: string; change: string; why: string; source?: 'member' | 'senka'; digest?: string | null }): Promise<string> {
    return this.rpc<string>('propose_team_skill_change', {
      p_team: this.requireTeam(), p_skill: p.skill, p_title: p.title, p_change: p.change, p_why: p.why,
      p_source: p.source ?? 'member', p_digest: p.digest ?? null,
    });
  }

  /** Proposals this person may read, by status (owner/admin: the whole team's). */
  proposals(status: 'open' | 'approved' | 'rejected' | 'all' = 'open', limit = 200): Promise<TeamSkillProposalRow[]> {
    const filter = status === 'all' ? '' : `&status=eq.${status}`;
    return this.select<TeamSkillProposalRow[]>(
      'team_skill_proposals',
      `team=eq.${encodeURIComponent(this.requireTeam())}${filter}&select=id,skill,title,change,why,source,proposed_by,digest,status,decided_at,applied_version,created_at&order=created_at.desc&limit=${limit}`,
    );
  }

  /** Owner/admin: approve (with the skill version it went into) or reject. */
  decideProposal(id: string, decision: 'approved' | 'rejected', appliedVersion: number | null): Promise<boolean> {
    return this.rpc<boolean>('decide_team_skill_proposal', { p_id: id, p_decision: decision, p_applied_version: appliedVersion });
  }

  /** Send one already-redacted session to one teammate. Returns the share id. */
  createShare(toUser: string, note: string | null, payload: unknown): Promise<string> {
    return this.rpc<string>('create_session_share', { p_team: this.requireTeam(), p_to_user: toUser, p_note: note, p_payload: payload });
  }

  revokeShare(id: string): Promise<boolean> {
    return this.rpc<boolean>('revoke_session_share', { p_id: id });
  }

  /**
   * Shares on the current team that RLS lets this person see, split by
   * direction. Without payloads: a list of ten 1 MB transcripts is not a list.
   */
  async listShares(): Promise<{ inbox: ShareHead[]; outbox: ShareHead[]; openedKnown: boolean }> {
    const me = this.session?.userId;
    if (me === undefined) throw new CloudError('sign in to the cloud first', 401);
    const q = (cols: string) => this.select<ShareHead[]>(
      'session_shares',
      `team=eq.${encodeURIComponent(this.requireTeam())}&select=${cols}&order=created_at.desc`,
    );
    let rows: ShareHead[];
    let openedKnown = true;
    try {
      rows = await q(`${SHARE_HEAD},opened_at`);
    } catch (e) {
      // A cloud without migration 20261027120000 (no opened_at, Postgres 42703):
      // the list still works, only "new" cannot be told -- said by openedKnown.
      if (!(e instanceof CloudError && e.code === '42703')) throw e;
      rows = await q(SHARE_HEAD);
      openedKnown = false;
    }
    return { inbox: rows.filter((r) => r.to_user === me), outbox: rows.filter((r) => r.from_user === me), openedKnown };
  }

  /** The recipient opened a share (View or Continue); false when there was nothing to mark. */
  markShareOpened(id: string): Promise<boolean> {
    return this.rpc<boolean>('mark_session_share_opened', { p_id: id });
  }

  /** One share with its payload, or null when RLS hides it (not yours, revoked, expired, or you left the team). */
  async getShare(id: string): Promise<Share | null> {
    const rows = await this.select<Share[]>('session_shares', `id=eq.${encodeURIComponent(id)}&select=${SHARE_HEAD},payload`);
    return rows[0] ?? null;
  }

  // -------------------------------------------------------------------------
  // Usage reporting
  // -------------------------------------------------------------------------

  /**
   * One priced turn. Called from the ledger; returns at once and never throws.
   *
   * Only counts leave this machine. A Senka that is not signed in, or not on a
   * team, records nothing: it is a standalone install, not a queued report.
   *
   * `eventId` makes a report idempotent across restarts: the same id recorded
   * twice is stored once (the server ignores an id it has seen, and a repeat
   * already waiting in the outbox is not queued again). Used for usage that
   * is read back from somewhere else, such as a cloud job's result.
   *
   * Returns why nothing was queued, or 'queued' / 'already-queued'. A caller
   * that remembers what it sent must act on that, not assume.
   */
  record(
    p: Priced,
    at: Date = new Date(this.now()),
    eventId?: string,
  ): 'queued' | 'already-queued' | 'not-on-a-team' | 'no-tokens' | 'bad-event-id' | 'bad-time' {
    if (this.session === null || this.teamId === null) return 'not-on-a-team';
    const input = Number.isFinite(p.inputTokens) && p.inputTokens > 0 ? Math.round(p.inputTokens) : 0;
    const output = Number.isFinite(p.outputTokens) && p.outputTokens > 0 ? Math.round(p.outputTokens) : 0;
    if (input === 0 && output === 0) return 'no-tokens';
    // A deterministic id that is not valid is REFUSED, never swapped for a
    // random one: a random id would count the same call again on every scan.
    if (eventId !== undefined && (eventId.length < 8 || eventId.length > 100)) return 'bad-event-id';
    if (Number.isNaN(at.getTime())) return 'bad-time';
    const id = eventId ?? randomUUID();
    if (eventId !== undefined && this.outbox.some((e) => e.event_id === id && e.user_id === this.session?.userId)) return 'already-queued';
    this.outbox.push({
      event_id: id,
      team_id: this.teamId,
      user_id: this.session.userId,
      provider: String(p.provider).slice(0, 64) || 'unknown',
      model: String(p.model).slice(0, 128) || 'unknown',
      input_tokens: input,
      output_tokens: output,
      usd: typeof p.usd === 'number' && Number.isFinite(p.usd) && p.usd >= 0 ? p.usd : null,
      occurred_at: at.toISOString(),
    });
    if (this.outbox.length > OUTBOX_CAP) {
      const over = this.outbox.length - OUTBOX_CAP;
      this.outbox.splice(0, over);
      this.dropped += over;
    }
    void this.persistOutbox();
    // A short delay batches a burst of sub-task turns into one call.
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, 5_000);
      this.flushTimer.unref?.();
    }
    return 'queued';
  }

  private persistOutbox(): Promise<void> {
    const snapshot = { events: [...this.outbox], dropped: this.dropped };
    this.writing = this.writing
      .then(async () => {
        await writeJsonAtomic(this.outboxFile, snapshot);
        if (this.storeError?.startsWith('could not save unsent usage') === true) this.storeError = null;
      })
      .catch((e: unknown) => {
        this.storeError = `could not save unsent usage (turns since the last save would be lost on restart): ${(e as Error).message}`;
      });
    return this.writing;
  }

  /** Send one batch; null on success, the error otherwise. */
  private async send(team: string, batch: readonly OutboxEvent[]): Promise<CloudError | null> {
    try {
      await this.rpc('record_usage', {
        p_team: team,
        p_events: batch.map(({ team_id: _t, user_id: _u, ...rest }) => rest),
      });
      return null;
    } catch (e) {
      return e instanceof CloudError ? e : new CloudError((e as Error).message, 500);
    }
  }

  /** Take these events out of the queue for good, and say so. */
  private setAside(ids: ReadonlySet<string>, why: string): void {
    this.outbox = this.outbox.filter((e) => !ids.has(e.event_id));
    this.dropped += ids.size;
    this.lastError = `${ids.size} turn(s) could not be sent and were set aside: ${why}`;
  }

  /** Send what is waiting. One flush at a time; errors land in `lastError`, never thrown. */
  flush(): Promise<void> {
    if (this.flushing !== null) return this.flushing;
    this.flushing = (async () => {
      for (;;) {
        const me = this.session?.userId;
        if (me === undefined || this.config === null) return;
        // Local mode sends nothing. Turns recorded while on a team wait here: a
        // rejoin sends them, and they are not turned into an error every minute.
        if (this.localWithoutTeam && this.teamId === null) return;
        // Only this person's turns: another sign-in's stay queued for them.
        const first = this.outbox.find((e) => e.user_id === me);
        if (first === undefined) return;
        // One team per call; events recorded under an earlier team still go
        // to that team, because that is where the work was done.
        const team = first.team_id;
        const batch = this.outbox.filter((e) => e.user_id === me && e.team_id === team).slice(0, BATCH);
        const ids = new Set(batch.map((e) => e.event_id));

        const err = await this.send(team, batch);
        if (err === null) {
          this.outbox = this.outbox.filter((e) => !ids.has(e.event_id));
          this.lastSentAt = new Date(this.now()).toISOString();
          this.lastError = null;
          await this.persistOutbox();
          continue;
        }

        // EXACTLY the removed-from-team answer, and nothing else that shares
        // its status: a missing grant or a broken policy after a migration
        // also answers 403, and treating that as "removed" would throw away a
        // whole team's queue over one bad deploy.
        if (NOT_A_MEMBER.test(err.message)) {
          this.setAside(ids, `you are no longer on that team (${err.message})`);
          await this.persistOutbox();
          continue;
        }

        // The server refused the CONTENT (a check failed). Find which event,
        // set that one aside, and let the rest through -- one bad row must not
        // hold every later turn back forever.
        if (err.status === 400) {
          const bad = new Set<string>();
          for (const ev of batch) {
            const one = await this.send(team, [ev]);
            if (one === null) this.outbox = this.outbox.filter((e) => e.event_id !== ev.event_id);
            else if (one.status === 400) bad.add(ev.event_id);
            else {
              this.lastError = `usage not sent yet: ${one.message}`;
              await this.persistOutbox();
              return;
            }
          }
          if (bad.size > 0) this.setAside(bad, err.message);
          else this.lastError = null;
          this.lastSentAt = new Date(this.now()).toISOString();
          await this.persistOutbox();
          continue;
        }

        // Network, 5xx, auth, grants: retryable. Kept, and said.
        this.lastError = `usage not sent yet: ${err.message}`;
        return;
      }
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }
}

/** The shape `record()` writes; anything else read back from disk is set aside. */
function isOutboxEvent(v: unknown): v is OutboxEvent {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  const count = (x: unknown): boolean => typeof x === 'number' && Number.isInteger(x) && x >= 0;
  return (
    typeof e['event_id'] === 'string' &&
    typeof e['team_id'] === 'string' &&
    typeof e['user_id'] === 'string' &&
    typeof e['provider'] === 'string' &&
    typeof e['model'] === 'string' &&
    count(e['input_tokens']) &&
    count(e['output_tokens']) &&
    (e['usd'] === null || (typeof e['usd'] === 'number' && Number.isFinite(e['usd']) && e['usd'] >= 0)) &&
    typeof e['occurred_at'] === 'string' &&
    !Number.isNaN(Date.parse(e['occurred_at']))
  );
}

/** Write-then-rename, so a crash mid-write leaves the old file rather than half a new one. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), 'utf8');
  await rename(tmp, file);
}
