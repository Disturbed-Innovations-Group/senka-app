/**
 * Prompt caching: where the stable part of a system prompt ends.
 *
 * Every vendor Senka talks to caches by PREFIX. Anthropic only when asked
 * (`cache_control`), DeepSeek and Kimi on their own, the Claude CLI on its own
 * -- but all of them stop matching at the first byte that differs. Until
 * 2026-10-02 the scored memories and skills chosen per request sat between the
 * standing rules and the conversation on the Anthropic wire, and nothing at all
 * was marked, so ~50 KB of rules were billed as fresh input on every step of
 * every tool loop.
 *
 * `buildContext` (knowledge.ts) puts this marker between what is the same for
 * the whole session -- base prompt, playbook, rules, project rules, the skill
 * index -- and what is picked from this request or rewritten by other sessions
 * (the Obsidian map). The agent loop puts the worker's identity and folder in
 * front of it (`beforeBoundary`). Each wire then either turns it into a cache
 * breakpoint or removes it. It is never sent as text.
 */

export const CACHE_BOUNDARY = '<!-- senka:cache-boundary -->';

/**
 * The system prompt as two halves. `stable` is everything before the marker;
 * `volatile` everything after, including whatever the daemon appended for this
 * turn. A prompt with no marker is all stable -- the delegate and auto-name
 * prompts are fixed strings, and fixed strings cache whole.
 */
export function splitSystem(system: string): { readonly stable: string; readonly volatile: string } {
  const at = system.indexOf(CACHE_BOUNDARY);
  if (at < 0) return { stable: system, volatile: '' };
  return {
    stable: system.slice(0, at).trimEnd(),
    // Every occurrence, not just the first: a prompt that was built twice and
    // concatenated must not leak the second marker to the model.
    volatile: system.slice(at + CACHE_BOUNDARY.length).split(CACHE_BOUNDARY).join('').trim(),
  };
}

/**
 * Append text that changes from turn to turn. When the prompt has no marker
 * yet -- no rules were loaded, so `buildContext` never placed one -- it gets
 * one first: otherwise the per-turn text would count as stable and be marked
 * for caching, and every turn would write a cache entry nothing ever reads.
 */
export function appendVolatile(system: string, text: string): string {
  if (text === '') return system;
  return system.includes(CACHE_BOUNDARY) ? `${system}\n\n${text}` : `${system}\n\n${CACHE_BOUNDARY}\n\n${text}`;
}

/**
 * Add text that is the same for the whole session (the worker's identity, its
 * folder, the answer's shape) to the STABLE half: right in front of the
 * marker, so it is cached with the rules instead of being sent fresh with
 * every new message. A prompt with no marker has no stable half to speak of:
 * the text is appended, exactly as before.
 */
export function beforeBoundary(system: string, text: string): string {
  if (text === '') return system;
  const at = system.indexOf(CACHE_BOUNDARY);
  if (at < 0) return `${system}\n\n${text}`;
  return `${system.slice(0, at).trimEnd()}\n\n${text}\n\n${system.slice(at)}`;
}

/** The same prompt for a wire that has no breakpoints: marker removed, order kept. */
export function flatSystem(system: string): string {
  const { stable, volatile } = splitSystem(system);
  return volatile === '' ? stable : stable === '' ? volatile : `${stable}\n\n${volatile}`;
}
