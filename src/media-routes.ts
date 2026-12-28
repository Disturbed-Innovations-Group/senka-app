/**
 * The media routes: `/api/image` (store and serve a pasted image or video),
 * `/api/transcribe` (dictation) and `/api/speak` (read an answer aloud).
 *
 * Moved out of daemon.ts on 2026-10-02 unchanged (pattern: profile-routes.ts).
 * They share bytes-in/bytes-out handling and the session store, and nothing
 * else of the daemon.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { store as storeImage, read as readImage, acceptableMedia as mediaAcceptable, maxBytesFor as mediaMaxBytes } from './images.ts';
import { redact } from './providers.ts';
import { synthesize, SpeechUnavailable } from './tts.ts';
import { transcribe, TranscriptionUnavailable } from './voice.ts';
import { buildLiveSetup, liveKey, LIVE_MODEL, LIVE_WS_URL, LiveUnavailable, mintLiveToken, recentContext } from './live-voice.ts';
import { BudgetError, googleBudget, spentMessage } from './google-budget.ts';
import { issueTicket, LIVE_SOCKET_PATH, liveHandsOpen } from './live-relay.ts';
import { randomBytes } from 'node:crypto';
import { ChatgptVoiceUnavailable, chatgptUsage, liveVoiceProvider, takeChatgptTalk, warmChatgptTalk } from './voice-chatgpt.ts';
import { voiceScreen } from './voice-screen.ts';
import { vaultRead, vaultSearch } from './voice-vault.ts';
import type { SearchIndex } from './search-index.ts';
import type { CurrentSession } from './live-voice.ts';
import { MeetingError, type Meetings } from './meeting.ts';
import type { RateLimiter } from './rate-limit.ts';
import type { Store, Record_ } from './state.ts';
import { pickedRecords } from './state.ts';

export interface MediaRouteDeps {
  readonly store: Store;
  readonly stateRoot: string;
  readonly speakLimiter: RateLimiter;
  /** Throttle on /api/voice/live: each token opens a paid, per-minute session. */
  readonly liveLimiter: RateLimiter;
  /** Whether the caller is the owner. Live voice is the owner's, like the key it spends. */
  readonly isOwner: boolean;
  /** The owner's Obsidian vault, which the live voice reads (voice-vault.ts); null when there is none. */
  readonly vaultDir: string | null;
  /** The one search index (search-index.ts); absent, the vault is read whole. */
  readonly searchIndex?: () => SearchIndex | undefined;
  /** The live voice's one search over the vault, the sessions and the saved files (voice-find.ts finder). */
  readonly find: (query: string) => Promise<string>;
  /** The name of the language the caller chose in Settings, which the live voice speaks. */
  readonly replyLanguage: () => Promise<string>;
  /** Open meeting recordings (meeting.ts), and the session's downloads folder they are written to. */
  readonly meetings: Meetings;
  readonly downloadsFor: (sessionId: string, title: string) => Promise<string>;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  /** True for the daemon's own "body is not JSON" error, which answers 400. */
  readonly isBadBody: (e: unknown) => boolean;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** Answers the request when it is a media route; false leaves it to the caller. */
export async function mediaRoute(path: string, req: IncomingMessage, res: ServerResponse, url: URL, actor: string, d: MediaRouteDeps): Promise<boolean> {
  /**
   * One pasted image, stored against a session.
   *
   * Raw bytes rather than JSON: base64 through a JSON body makes the request
   * a third larger and is decoded twice on the way in. The type comes from
   * the content-type header, checked against what all three vendors read.
   */
  if (path === '/api/image' && req.method === 'POST') {
    const sid = url.searchParams.get('session') ?? '';
    const snap = sid === '' ? null : await d.store.load(sid).catch(() => null);
    if (snap === null) {
      d.json(res, 400, { ok: false, error: 'unknown session' });
      return true;
    }

    const mime = String(req.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
    if (!mediaAcceptable(mime)) {
      d.json(res, 415, {
        ok: false,
        error: `${mime || 'that'} is not an image or video type Senka can show a model (png, jpeg, gif, webp, mp4, webm, mov)`,
      });
      return true;
    }

    const limit = mediaMaxBytes(mime);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      // Refused while it arrives, rather than after: an oversized file would
      // otherwise be held in memory in full before anyone objects.
      if (size > limit) {
        d.json(res, 413, {
          ok: false,
          error: `that ${mime.startsWith('video/') ? 'video' : 'image'} is over ${limit / 1_000_000} MB`,
        });
        return true;
      }
      chunks.push(c as Buffer);
    }

    try {
      const name = url.searchParams.get('name') ?? undefined;
      const saved = await storeImage(d.stateRoot, sid, {
        mime,
        bytes: Buffer.concat(chunks),
        ...(name !== undefined && name !== '' ? { name } : {}),
      });
      d.json(res, 200, { ok: true, ...saved });
    } catch (e) {
      d.json(res, 400, { ok: false, error: (e as Error).message });
    }
    return true;
  }

  // Serving one back, so a reopened session can show what was pasted rather
  // than a placeholder for a picture the daemon still holds.
  if (path.startsWith('/api/image/')) {
    const id = path.slice('/api/image/'.length);
    const sid = url.searchParams.get('session') ?? '';
    const found = sid === '' ? null : await readImage(d.stateRoot, sid, id);
    if (found === null) {
      d.json(res, 404, { error: 'no such image' });
      return true;
    }

    res.writeHead(200, {
      'content-type': found.mime,
      'content-length': String(found.bytes.length),
      // Immutable: the id is random and the bytes never change under it.
      'cache-control': 'private, max-age=31536000, immutable',
    });
    res.end(found.bytes);
    return true;
  }

  // Muting cancels the browser request, including any transcription it is waiting for.
  function untilDisconnected(): AbortSignal {
    const controller = new AbortController();
    if (res.destroyed) controller.abort();
    else res.once('close', () => controller.abort());
    return controller.signal;
  }

  if (path === '/api/transcribe' && req.method === 'POST') {
    const audio = await readCapped(req, AUDIO_BODY_MAX);
    if (audio === null) {
      d.json(res, 413, { error: 'that recording is too large', reason: 'rejected' });
      return true;
    }
    const mime = req.headers['content-type'] ?? 'audio/webm';
    try {
      const r = await transcribe(audio, mime, untilDisconnected());
      d.json(res, 200, r);
    } catch (e) {
      const reason = e instanceof TranscriptionUnavailable ? e.reason : 'transport';
      // 422 ONLY for a recording the service looked at and refused -- "say
      // that again". Everything else is 503, "dictation is not working right
      // now": a missing key, the key rule, and `transport` alike. A DNS
      // failure or an offline machine is not an unprocessable payload, and
      // answering 422 for one told the owner to repeat himself over a network
      // that was down (found 2026-09-26 reviewing this change; the old rule
      // listed two of the four reasons and swept the rest into 422).
      const status = reason === 'rejected' ? 422 : 503;
      // Redacted: anything that is NOT a TranscriptionUnavailable arrives here
      // carrying whatever message it has, and this path holds a URL with the
      // Gemini key in its query string. voice.ts scrubs its own messages; this
      // was the one string on the path that nothing scrubbed.
      d.json(res, status, { error: redact((e as Error).message), reason });
    }
    return true;
  }

  /**
   * Read an answer aloud -- the other half of /api/transcribe.
   *
   * `{ text }` is the ordinary case: the browser already has the final
   * answer on screen (it arrived as the 'outcome' SSE event's `report`) and
   * asks for its audio. `{ sessionId }` alone speaks that session's LAST
   * assistant outcome from the transcript, for a client that reopened a
   * session and wants to hear the last answer again without having kept it
   * in memory. There is no third, `eventId`-addressed mode: nothing in this
   * daemon assigns an id to one SSE event, and inventing one only for this
   * route would be a second, parallel identity for the same record the
   * transcript already indexes by session and position.
   *
   * Rate-limited per actor (not per session): a shared daemon must not let
   * one runaway Conversation-mode tab in one session spend every actor's
   * speech budget, but it also must not let the SAME actor dodge the limit
   * by opening a second session.
   */
  if (path === '/api/speak' && req.method === 'POST') {
    const allowed = d.speakLimiter.allow(actor);
    if (!allowed.ok) {
      res.setHeader('retry-after', String(Math.ceil(allowed.retryAfterMs / 1000)));
      d.json(res, 429, {
        error: `too many speech requests -- try again in ${Math.ceil(allowed.retryAfterMs / 1000)}s`,
      });
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await d.body(req);
    } catch (e) {
      if (d.isBadBody(e)) {
        d.json(res, 400, { error: (e as Error).message });
        return true;
      }
      throw e;
    }

    const voice = typeof body['voice'] === 'string' ? (body['voice'] as string) : undefined;
    let text = typeof body['text'] === 'string' ? (body['text'] as string) : '';

    if (text.trim() === '') {
      const sid = typeof body['sessionId'] === 'string' ? (body['sessionId'] as string) : '';
      if (sid === '') {
        d.json(res, 400, { error: 'give either text or sessionId' });
        return true;
      }
      const snap = await d.store.load(sid).catch(() => null);
      if (snap === null) {
        d.json(res, 400, { error: 'unknown session' });
        return true;
      }
      const last = [...snap.records].reverse().find((r): r is Extract<Record_, { t: 'outcome' }> => r.t === 'outcome');
      if (last === undefined || last.report.trim() === '') {
        d.json(res, 404, { error: 'this session has no answer yet to read aloud' });
        return true;
      }
      text = last.report;
    }

    try {
      const result = await synthesize(d.stateRoot, text, voice !== undefined ? { voice } : {});
      res.writeHead(200, {
        'content-type': result.mime,
        'content-length': String(result.audio.length),
        'x-speech-backend': result.backend,
        'x-speech-cached': result.cached ? '1' : '0',
      });
      res.end(result.audio);
    } catch (e) {
      const reason = e instanceof SpeechUnavailable ? e.reason : 'transport';
      // Same status mapping as /api/transcribe just above, for the same
      // reason: 'rejected' is the service having looked and said no
      // (nothing left to say, or a vendor refusal), everything else is
      // "speech is not working right now" rather than the caller's fault.
      const status = reason === 'rejected' ? 422 : 503;
      d.json(res, status, { error: redact((e as Error).message), reason });
    }
    return true;
  }

  /** The live voice using the screen (voice-screen.ts): the owner's, and only during the conversation. */
  if (path === '/api/voice/desktop' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = await d.body(req);
    } catch (e) {
      if (!d.isBadBody(e)) throw e;
      d.json(res, 400, { error: (e as Error).message });
      return true;
    }
    if (!d.isOwner || typeof body['hands'] !== 'string' || !liveHandsOpen(body['hands'])) {
      d.json(res, 403, { error: 'the screen is used only from the owner\'s open live conversation' });
      return true;
    }
    // Even an older panel's transcript must not reach the remote screen judge.
    d.json(res, 200, await voiceScreen(String(body['tool'] ?? ''), (body['input'] ?? {}) as Record<string, unknown>, body['hands'], Number(body['turn'] ?? 0)));
    return true;
  }

  /** The live voice finding earlier work -- the vault, the sessions, the saved files (voice-find.ts, voice-vault.ts): read-only, and only the owner's. */
  if (path === '/api/voice/vault' && req.method === 'POST') {
    if (!d.isOwner) {
      d.json(res, 403, { error: "the vault is the owner's" });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await d.body(req);
    } catch (e) {
      if (!d.isBadBody(e)) throw e;
      d.json(res, 400, { error: (e as Error).message });
      return true;
    }
    const input = (body['input'] ?? {}) as Record<string, unknown>;
    const text = (v: unknown): string => (typeof v === 'string' ? v : '');
    try {
      if (body['tool'] === 'find') {
        d.json(res, 200, { ok: true, content: await d.find(text(input['query'])) });
        return true;
      }
      if (d.vaultDir === null) throw new Error('no Obsidian vault is set up on this computer');
      const content = body['tool'] === 'vault_read' ? await vaultRead(d.vaultDir, text(input['note']), text(input['about'])) : await vaultSearch(d.vaultDir, text(input['query']), undefined, d.searchIndex?.());
      d.json(res, 200, { ok: true, content });
    } catch (e) {
      // Said to the voice as a failure: an unreadable vault must never sound like "nothing was written about it".
      d.json(res, 200, { ok: false, error: `${body['tool'] === 'find' ? 'the search failed' : 'the vault could not be read'}: ${redact((e as Error).message)}` });
    }
    return true;
  }

  /** Today's Google spend; only the owner changes the limit, and only from here. */
  if (path === '/api/voice/budget') {
    if (!d.isOwner) {
      d.json(res, 403, { error: "the Google limit is the owner's" });
      return true;
    }
    try {
      // Beside Google's bill: which live voice runs, and what the ChatGPT one last read of the subscription.
      const view = <T extends object>(state: T) => ({ ...state, live: liveVoiceProvider(), chatgpt: chatgptUsage() });
      if (req.method === 'POST') {
        const limit = (await d.body(req))['limitUsd'];
        d.json(res, 200, view(googleBudget().setLimit(typeof limit === 'number' ? limit : Number.NaN)));
      } else d.json(res, 200, view(googleBudget().state()));
    } catch (e) {
      if (d.isBadBody(e) || e instanceof BudgetError) d.json(res, 400, { error: (e as Error).message });
      else throw e;
    }
    return true;
  }

  /**
   * Open a live voice session (live-voice.ts): a single-use ephemeral Gemini
   * token plus the setup the browser sends first, with the open session's
   * last few exchanges written into it.
   *
   * Owner only: the session runs on the owner's key and is billed per minute;
   * a colleague's panel gets 403 and voice.js falls back to the old loop.
   *
   * With the ChatGPT voice (voice-chatgpt.ts, the default) there is no Google in
   * it: the first call answers which engine runs, the second carries the
   * browser's WebRTC offer and gets OpenAI's answer. A refusal there is final:
   * voice-live.js never moves a ChatGPT talk to another voice.
   */
  if (path === '/api/voice/live' && req.method === 'POST') {
    if (!d.isOwner) {
      d.json(res, 403, { error: "live voice is the owner's", reason: 'not-owner' });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await d.body(req);
    } catch (e) {
      if (d.isBadBody(e)) {
        d.json(res, 400, { error: (e as Error).message });
        return true;
      }
      throw e;
    }
    const sid = typeof body['sessionId'] === 'string' ? (body['sessionId'] as string) : '';
    if (sid !== '' && !/^[A-Za-z0-9_-]{1,100}$/.test(sid)) {
      // An id is a file name under sessions/: nothing with a dot or a slash.
      d.json(res, 400, { error: 'that is not a session id' });
      return true;
    }
    const chatgpt = liveVoiceProvider() === 'chatgpt';
    // Asking which engine runs opens no talk, so it is not counted as one. Answered at once: the
    // panel opens its microphone while the talk is prepared below (warmChatgptTalk).
    const asking = chatgpt && typeof body['sdp'] !== 'string';
    if (asking) d.json(res, 200, { engine: 'chatgpt' });
    const allowed = asking ? ({ ok: true } as const) : d.liveLimiter.allow(actor);
    if (!allowed.ok) {
      res.setHeader('retry-after', String(Math.ceil(allowed.retryAfterMs / 1000)));
      d.json(res, 429, { error: `too many live sessions -- try again in ${Math.ceil(allowed.retryAfterMs / 1000)}s`, reason: 'rate' });
      return true;
    }
    const key = chatgpt ? '' : liveKey();
    if (key === null) {
      d.json(res, 503, { error: 'no Gemini key for live voice', reason: 'no-key' });
      return true;
    }
    // No session (a fresh panel) is fine: the voice starts without history.
    // One that cannot be read is said, not swallowed -- a voice without its
    // context would make up an answer to "what did you just do?".
    let context: 'none' | 'included' | 'unavailable' = 'none';
    let history = '';
    // The open session by name, so "current" and "this one" mean something to the voice.
    let current: CurrentSession | null = null;
    if (sid !== '') {
      try {
        const snap = await d.store.load(sid);
        if (snap === null) {
          context = 'unavailable';
        } else {
          history = recentContext(pickedRecords(snap.records));
          current = { id: sid, title: snap.title, workDir: snap.workDir, ...(snap.task !== undefined ? { task: snap.task } : {}) };
          context = 'included';
        }
      } catch (e) {
        console.error(`live voice: session ${sid} could not be read for context: ${redact((e as Error).message)}`);
        context = 'unavailable';
      }
    }
    if (asking) {
      try {
        warmChatgptTalk(sid, { context: history, current, language: await d.replyLanguage() });
      } catch (e) {
        // The answer is already sent: the offer that follows opens the talk without a prepared one.
        console.error(`live voice: the talk could not be prepared ahead: ${redact((e as Error).message)}`);
      }
      return true;
    }
    if (chatgpt) {
      try {
        const talk = await takeChatgptTalk(sid, body['sdp'] as string, { context: history, current, language: await d.replyLanguage() });
        const hands = randomBytes(24).toString('hex');
        d.json(res, 200, { engine: 'chatgpt', hands, token: issueTicket({ talk, hands }), url: LIVE_SOCKET_PATH, sdp: talk.sdp, context, usedPercent: talk.usedPercent });
      } catch (e) {
        if (!(e instanceof ChatgptVoiceUnavailable)) throw e;
        console.error(`live voice: the ChatGPT talk did not open (${e.reason}): ${e.message}`);
        d.json(res, e.reason === 'limit' ? 402 : 503, { error: e.message, reason: e.reason });
      }
      return true;
    }
    try {
      // No money left (or no way to count it): no token is even asked for.
      const money = googleBudget().state();
      if (money.leftUsd < 0.01) {
        d.json(res, 402, { error: spentMessage(money.limitUsd), reason: 'budget' });
        return true;
      }
      const { token, expiresAt } = await mintLiveToken(key);
      const setup = buildLiveSetup(history, current, await d.replyLanguage());
      // The browser talks to the daemon, the daemon to Google (live-relay.ts).
      const hands = randomBytes(24).toString('hex');
      const ticket = issueTicket({ upstreamUrl: `${LIVE_WS_URL}?access_token=${encodeURIComponent(token)}`, setup, model: LIVE_MODEL, hands });
      d.json(res, 200, { hands, token: ticket, expiresAt, url: LIVE_SOCKET_PATH, model: LIVE_MODEL, context, setup });
    } catch (e) {
      const reason = e instanceof LiveUnavailable ? e.reason : 'transport';
      d.json(res, reason === 'rejected' ? 502 : 503, { error: redact((e as Error).message), reason });
    }
    return true;
  }

  /**
   * Meeting recording (meeting.ts, web/meeting.js). Owner only, like live
   * voice: transcription spends the owner's key. Errors keep /api/transcribe's
   * contract -- a MeetingError says its own status, anything else is 503.
   */
  if (path.startsWith('/api/meeting/') && req.method === 'POST') {
    if (!d.isOwner) {
      d.json(res, 403, { error: "meeting recording is the owner's", reason: 'not-owner' });
      return true;
    }
    const op = path.slice('/api/meeting/'.length);
    const raw = op === 'audio' || op === 'segment';
    let sid = '';
    let id = '';
    let body: Record<string, unknown> = {};
    if (raw) {
      sid = url.searchParams.get('session') ?? '';
      id = url.searchParams.get('id') ?? '';
    } else {
      try {
        body = await d.body(req);
      } catch (e) {
        if (d.isBadBody(e)) {
          d.json(res, 400, { error: (e as Error).message });
          return true;
        }
        throw e;
      }
      sid = typeof body['sessionId'] === 'string' ? (body['sessionId'] as string) : '';
      id = typeof body['id'] === 'string' ? (body['id'] as string) : '';
    }
    // An id is a file name under sessions/: nothing with a dot or a slash.
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sid)) {
      d.json(res, 400, { error: 'that is not a session id' });
      return true;
    }
    try {
      if (op === 'start') {
        const snap = await d.store.load(sid).catch(() => null);
        if (snap === null) {
          d.json(res, 400, { error: 'unknown session' });
          return true;
        }
        const source = body['source'] === 'mic+system' ? 'microphone + computer sound' : 'microphone only';
        d.json(res, 200, await d.meetings.start(await d.downloadsFor(sid, snap.title), sid, source));
        return true;
      }
      if (op === 'audio' || op === 'segment') {
        const bytes = await readCapped(req, AUDIO_BODY_MAX);
        if (bytes === null) {
          d.json(res, 413, { error: 'that piece of the recording is too large' });
          return true;
        }
        if (op === 'audio') {
          d.json(res, 200, await d.meetings.appendAudio(id, sid, bytes));
        } else {
          const mime = String(req.headers['content-type'] ?? 'audio/webm');
          const seq = Number(url.searchParams.get('seq'));
          const at = Number(url.searchParams.get('at'));
          d.json(res, 200, await d.meetings.addSegment(id, sid, seq, at, mime, bytes, untilDisconnected()));
        }
        return true;
      }
      if (op === 'mute') {
        d.meetings.mute(id, sid);
        d.json(res, 200, { ok: true });
        return true;
      }
      if (op === 'finish') {
        d.json(res, 200, await d.meetings.finish(id, sid, body['muted'] !== true, untilDisconnected()));
        return true;
      }
      if (op === 'discard') {
        await d.meetings.discard(id, sid);
        d.json(res, 200, { ok: true });
        return true;
      }
      d.json(res, 404, { error: 'no such meeting route' });
    } catch (e) {
      const status = e instanceof MeetingError ? e.status : 503;
      d.json(res, status, { error: redact((e as Error).message) });
    }
    return true;
  }

  return false;
}

/** 10 s of whole-meeting audio is ~100 KB and a 2 min segment ~1-2 MB; this is a ceiling, not a size. */
const AUDIO_BODY_MAX = 32 * 1024 * 1024;

/** The request body, or null once it passes `max` (which is then not held in memory). */
async function readCapped(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    // Read to the end but not kept: leaving the loop closes the socket before the 413 can be sent.
    if (size <= max) chunks.push(c as Buffer);
    else chunks.length = 0;
  }
  return size > max ? null : Buffer.concat(chunks);
}
