/**
 * What each subscription login last DID, per machine that holds it.
 *
 * Two logins are easy to take for one. Measured 2026-11-25: Claude Code signed
 * in on the owner's computer answered, while the hub's own login -- the one
 * Senka's Claude steps actually run on -- had been refused for 21 hours and the
 * panel said "ready", because "ready" meant "installed, and a hub is set".
 *
 * Here a place is good only when a real call was answered from it, and bad only
 * when a real call was refused there on its sign-in. Everything else (a
 * timeout, a 500, a usage limit) says nothing about a login and changes nothing.
 *
 * In memory only: after a restart nothing is known until the first real call,
 * and the daemon asks one at start (daemon.ts probeLogin).
 */

/** This computer, in the words the router's cooldowns use for a place (daemon.ts recoveryPlace). */
export const LOCAL = 'local';

export interface LoginFact {
  /** The provider id (`claude`, `gpt`). */
  readonly provider: string;
  /** `local`, or the hub's host. */
  readonly place: string;
  readonly ok: boolean;
  /** When `ok` last changed (ms). */
  readonly since: number;
  /** The last time it was really asked, answer or refusal (ms). */
  readonly checkedAt: number;
  /** The last real answer from this place (ms). */
  readonly answeredAt?: number;
  /** The refusal, when not ok. */
  readonly why?: string;
}

/**
 * `answered` / `refused`: a real call's verdict on the login.
 * `stumbled`: a call failed for a reason that is no verdict -- worth asking again, nothing more.
 */
export type LoginEvent = { readonly kind: 'answered' | 'refused'; readonly fact: LoginFact; readonly before: LoginFact | undefined } | { readonly kind: 'stumbled'; readonly provider: string; readonly place: string };

export class LoginWatch {
  private readonly facts = new Map<string, LoginFact>();
  private readonly listeners = new Set<(e: LoginEvent) => void>();

  answered(provider: string, place: string, at = Date.now()): void {
    const before = this.get(provider, place);
    const fact: LoginFact = { provider, place, ok: true, since: before?.ok === true ? before.since : at, checkedAt: at, answeredAt: at };
    this.facts.set(`${provider}@${place}`, fact);
    this.tell({ kind: 'answered', fact, before });
  }

  refused(provider: string, place: string, why: string, at = Date.now()): void {
    const before = this.get(provider, place);
    const fact: LoginFact = {
      provider,
      place,
      ok: false,
      since: before?.ok === false ? before.since : at,
      checkedAt: at,
      ...(before?.answeredAt !== undefined ? { answeredAt: before.answeredAt } : {}),
      why,
    };
    this.facts.set(`${provider}@${place}`, fact);
    this.tell({ kind: 'refused', fact, before });
  }

  stumbled(provider: string, place: string): void {
    this.tell({ kind: 'stumbled', provider, place });
  }

  get(provider: string, place: string): LoginFact | undefined {
    return this.facts.get(`${provider}@${place}`);
  }

  /** Refused at its last real call. Never asked is NOT down. */
  down(provider: string, place: string): boolean {
    return this.get(provider, place)?.ok === false;
  }

  of(provider: string): readonly LoginFact[] {
    return [...this.facts.values()].filter((f) => f.provider === provider);
  }

  /** Returns the function that stops listening. A listener that throws is logged, never passed to the caller of a model step. */
  onChange(listener: (e: LoginEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Tests only: a fresh start. */
  reset(): void {
    this.facts.clear();
  }

  private tell(e: LoginEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        console.error(`login-watch: a listener failed on ${e.kind}: ${String(err)}`);
      }
    }
  }
}

export const loginWatch = new LoginWatch();
