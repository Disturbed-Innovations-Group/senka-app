import { createHash, randomBytes } from 'node:crypto';

export const PAGE_MODEL_MAX_BODY = 16 * 1024;
export const PAGE_MODEL_SYSTEM = 'Answer the question as plain text. You have no tools or external access.';
const MAX_PROMPT_BYTES = 2000 - Buffer.byteLength(PAGE_MODEL_SYSTEM);
const GRANT_MS = 15 * 60_000;
const REQUEST_ID = /^[a-zA-Z0-9_-]{16,80}$/;
const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function pageModelKey(token: string): string {
  return createHash('sha256').update('senka-page-model:' + token).digest('hex');
}

export interface PageModelRequest {
  readonly page: string;
  readonly request: string;
  readonly text: string;
}

export function pageModelRequest(input: unknown): PageModelRequest | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const { page, request, text, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length !== 0 || typeof page !== 'string' || !PAGE_ID.test(page) ||
    typeof request !== 'string' || !REQUEST_ID.test(request) || typeof text !== 'string' ||
    text.trim() === '' || Buffer.byteLength(text) > MAX_PROMPT_BYTES) return null;
  return { page, request, text };
}

interface Visit {
  readonly page: string;
  readonly revision: string;
  readonly account: string;
  readonly expires: number;
}

export class PageModelVisits {
  private readonly visits = new Map<string, Visit>();

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  grant(page: string, revision: string, account: string): string {
    const now = this.now();
    for (const [key, visit] of this.visits) if (visit.expires <= now) this.visits.delete(key);
    const key = randomBytes(24).toString('base64url');
    this.visits.set(key, { page, revision, account, expires: now + GRANT_MS });
    return key;
  }

  permits(key: string, page: string, revision: string, account: string): boolean {
    const visit = this.visits.get(key);
    return visit !== undefined && visit.expires > this.now() &&
      visit.page === page && visit.revision === revision && visit.account === account;
  }
}
