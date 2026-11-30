/**
 * The Gemini HTTP dialect, under an id of its own.
 *
 * The built-in `gemini` runs on the owner's Google AI Pro plan through agy
 * (2026-09-24) and is never called with a key. The dialect code stays for a
 * key-funded vendor an operator may add, and its tests keep running against
 * this config -- the values are the ones measured on the live API.
 */
import type { ProviderConfig } from '../providers.ts';

export const GEMINI_DIALECT: ProviderConfig = {
  id: 'gemini-dialect',
  label: 'Gemini dialect (test)',
  wire: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  model: 'gemini-3.1-pro-preview',
  keyEnv: ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'],
  maxTokens: 16000,
  tiers: { standard: 'gemini-3.1-pro-preview', hard: 'gemini-3.1-pro-preview' },
  // Measured 2026-09-24 on 3.1-pro: low/medium/high accepted; 'minimal' is a 400.
  reasoning: { field: 'thinkingConfig', values: { low: 'low', medium: 'medium', high: 'high', max: 'high' } },
  capabilities: ['shell', 'repo', 'write', 'judgement'],
};
