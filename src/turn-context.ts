/**
 * What one turn's context was made of, and which instructions applied
 * (docs/PLAN-kontekst-i-primenjena-pravila.md; Claude Code /context, Gemini CLI
 * /memory show). Bytes and characters are MEASURED; tokens per category are an
 * estimate (~4 bytes a token) and always said so. The provider's own token
 * count for the turn is the only measured token figure.
 */
import { createHash } from 'node:crypto';
import { redactSecretsOnly } from './share-redact.ts';
import type { RuleBlock } from './knowledge.ts';

export interface AppliedRule {
  readonly kind: RuleBlock['kind'];
  readonly title: string;
  readonly source: string;
  readonly cachedPrefix: boolean;
  readonly bytes: number;
  readonly chars: number;
  readonly hash: string;
  /** Absent when an earlier turn of the same session already carries this exact text (same hash). */
  readonly text?: string;
  readonly redactedCount: number;
  readonly note?: string;
}

export interface ContextCategory {
  readonly id: 'system' | 'tools' | 'rules' | 'history' | 'files';
  readonly bytes: number;
  readonly chars: number;
  readonly estimatedTokens: number;
  readonly detail: string;
}

export interface TurnContextSnapshot {
  readonly categories: readonly ContextCategory[];
  readonly totalBytes: number;
  readonly totalEstimatedTokens: number;
  readonly measuredUsage?: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedTokens?: number };
  readonly rules: readonly AppliedRule[];
  readonly warnings: readonly string[];
}

/** What the loop sent on its last step (agent-loop.ts contextSink). */
export interface SentStats {
  readonly systemBytes: number;
  readonly systemChars: number;
  readonly toolBytes: number;
  readonly toolCount: number;
  readonly historyBytes: number;
  readonly historyChars: number;
  readonly historyMessages: number;
  readonly toolResultBytes: number;
  readonly toolResultChars: number;
  readonly toolResults: number;
}

const est = (bytes: number): number => Math.ceil(bytes / 4);
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export function buildTurnContext(input: {
  readonly blocks: readonly RuleBlock[];
  readonly sent?: SentStats;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedTokens?: number };
  readonly warnings?: readonly string[];
  /** Hashes earlier turns of this session already store in full. */
  readonly known?: ReadonlySet<string>;
}): TurnContextSnapshot {
  const rules = input.blocks.map((b): AppliedRule => {
    // Redacted BEFORE anything is stored: a secret in a CLAUDE.local.md never reaches the session log.
    const red = redactSecretsOnly(b.text);
    const hash = sha(b.kind === 'project-knowledge' ? `${b.source}\n${Buffer.byteLength(red.text)}` : `${b.source}\n${red.text}`);
    return {
      kind: b.kind,
      title: b.title,
      source: b.source,
      cachedPrefix: b.cachedPrefix,
      bytes: Buffer.byteLength(red.text, 'utf8'),
      chars: red.text.length,
      hash,
      ...(b.kind === 'project-knowledge' || input.known?.has(hash) === true ? {} : { text: red.text }),
      redactedCount: red.redactedCount,
      ...(b.note !== undefined ? { note: b.note } : {}),
    };
  });
  const ruleBytes = rules.filter((r) => r.kind !== 'base-system').reduce((n, r) => n + r.bytes, 0);
  const ruleChars = rules.filter((r) => r.kind !== 'base-system').reduce((n, r) => n + r.chars, 0);
  const s = input.sent;
  // The system the worker got is the prepared pack plus what the daemon and the loop add; the rules are a part of it.
  const sysBytes = s === undefined ? 0 : Math.max(0, s.systemBytes - ruleBytes);
  const sysChars = s === undefined ? 0 : Math.max(0, s.systemChars - ruleChars);
  const row = (id: ContextCategory['id'], bytes: number, chars: number, detail: string): ContextCategory => ({ id, bytes, chars, estimatedTokens: est(bytes), detail });
  const categories = [
    row('system', sysBytes, sysChars, s === undefined ? 'not measured' : 'base instructions, daemon additions, identity and answer shape'),
    row('tools', s?.toolBytes ?? 0, s?.toolBytes ?? 0, s === undefined ? 'not measured' : `${s.toolCount} tool(s) offered`),
    row('rules', ruleBytes, ruleChars, `${rules.filter((r) => r.kind !== 'base-system' && r.kind !== 'skipped').length} source(s)`),
    row('history', s?.historyBytes ?? 0, s?.historyChars ?? 0, s === undefined ? 'not measured' : `${s.historyMessages} message(s)`),
    row('files', s?.toolResultBytes ?? 0, s?.toolResultChars ?? 0, s === undefined ? 'not measured' : `${s.toolResults} tool result(s)`),
  ];
  const totalBytes = categories.reduce((n, c) => n + c.bytes, 0);
  return {
    categories,
    totalBytes,
    totalEstimatedTokens: est(totalBytes),
    ...(input.usage !== undefined ? { measuredUsage: input.usage } : {}),
    rules,
    warnings: input.warnings ?? [],
  };
}

/** Every rule text a session stored, by hash, so a turn that omitted a repeated text can show it. */
export function ruleTexts(records: readonly unknown[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of records) {
    const tc = (r as { t?: string; turnContext?: TurnContextSnapshot }).turnContext;
    if ((r as { t?: string }).t !== 'outcome' || tc === undefined) continue;
    for (const b of tc.rules ?? []) if (typeof b.text === 'string' && !out.has(b.hash)) out.set(b.hash, b.text);
  }
  return out;
}
