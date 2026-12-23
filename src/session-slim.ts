/**
 * The transcript as the panel needs it to draw a session, not as it is stored.
 *
 * Measured 2026-09-26 on the largest live session (1009 records, 1.6 MB):
 * `result` records were 1.07 MB of it and `tool` inputs 0.38 MB, while the
 * conversation itself was about 80 KB. The panel draws a tool result at most
 * 2000 characters long until asked for more (`TRACE_SHOWN` in web/app.js), and
 * draws no tool input at all -- it reads only a `done` call's report and the
 * name and call id of every call. Shipping the rest is bytes parsed and held
 * for nothing on every click of a session row.
 *
 * Opt-in (`?slim=1`) rather than the default: the daemon's other readers --
 * tests, the extension, anything reading a transcript whole -- keep the full
 * record. Nothing is cut from the log on disk; a trimmed result names its full
 * length and its index, and `/api/session/:id/detail?n=` returns the rest.
 */

/** Same number as the panel's `TRACE_SHOWN`: what a trace line draws first. */
export const SLIM_DETAIL = 2000;

type Rec = { t?: unknown; [k: string]: unknown };

/**
 * A copy of `records` trimmed for drawing. The input is not modified.
 *
 * Every record keeps its position, so an index the panel holds is an index
 * into the stored log -- which is what `detailAt` reads.
 */
export function slimRecords(records: readonly object[]): Rec[] {
  return (records as readonly Rec[]).map((r, n) => {
    if (r.t === 'result' && typeof r['detail'] === 'string' && r['detail'].length > SLIM_DETAIL) {
      const full = r['detail'];
      return { ...r, detail: full.slice(0, SLIM_DETAIL), detailLength: full.length, n };
    }
    if (r.t === 'step' && r['thinking'] !== undefined) {
      const { thinking: _thinking, ...rest } = r;
      return rest;
    }
    if (r.t === 'worker' && r['report'] !== undefined) {
      // Kept in the log for picking an answer; the panel draws the answer from the `assistant` records.
      const { report: _answer, ...rest } = r;
      return rest;
    }
    if (r.t === 'tool' && r['input'] !== undefined) {
      // A `done` call's report is read by the replay to drop its own echo; the
      // rest of any input is never drawn.
      const input = r['input'] as { report?: unknown } | null;
      const { input: _dropped, ...rest } = r;
      return r['name'] === 'done' && input !== null && typeof input === 'object' && typeof input.report === 'string'
        ? { ...rest, input: { report: input.report } }
        : rest;
    }
    // The applied rules' full texts are for the turn page; the panel draws none of them.
    if (r.t === 'outcome' && typeof r['turnContext'] === 'object' && r['turnContext'] !== null) {
      const { rules: _rules, ...tc } = r['turnContext'] as Rec;
      return { ...r, turnContext: tc };
    }
    return r;
  });
}

/**
 * The full text of the result at index `n`, or null when that index is not a
 * result with text -- never a neighbouring record's text by accident.
 */
export function detailAt(records: readonly object[], n: number): string | null {
  if (!Number.isInteger(n) || n < 0 || n >= records.length) return null;
  const r = records[n] as Rec | undefined;
  return r !== undefined && r.t === 'result' && typeof r['detail'] === 'string' ? r['detail'] : null;
}
