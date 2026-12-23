/**
 * Is a piece of work's BACKEND in production: the edge functions and the
 * migrations its merge changed? Owner, 2026-10-31: "in prod" must turn green
 * only once the site AND the edge functions AND the migrations are on
 * production -- before this, "in prod" read the site alone, so work whose
 * migration never ran read green.
 *
 * Edge functions: the Supabase Management API names each deployed function's
 * last deploy time, not its source, so a function is in production once it is
 * deployed AFTER the merge that changed it. Migrations: never by the ledger
 * (it has been measured lying both ways, and the ship chain applies files with
 * psql, which writes no ledger row) -- by the OBJECTS the file creates: tables,
 * columns, functions (their body), policies, indexes, types, views, triggers.
 * An object a LATER migration changes again counts as superseded, not missing.
 * A file that changes no schema and only upserts rows (INSERT ... VALUES ...
 * ON CONFLICT (key) DO ...) is looked for by those rows: each by its conflict
 * key, plus the values a DO UPDATE writes, so a row that predates the file
 * does not pass. A migration with nothing to look for is `unknown`, never `in`.
 */

import ts from 'typescript';

import type { Backend } from './repo-profile.ts';
import { git } from './worktree.ts';

/** One object a migration leaves behind. */
export interface MigrationCheck {
  readonly kind: 'relation' | 'type' | 'column' | 'column-default' | 'policy' | 'constraint' | 'function' | 'trigger' | 'row';
  readonly schema: string;
  readonly name: string;
  /** The table a column, policy or trigger belongs to. */
  readonly table?: string;
  /** A row (`name` is its table): its conflict key, as [column, SQL literal]. */
  readonly key?: readonly (readonly [string, string])[];
  /** A row: every [column, SQL literal] it must hold -- the key first, then what a DO UPDATE writes. */
  readonly match?: readonly (readonly [string, string])[];
  /** A literal column default, without whitespace. */
  readonly defaultExpression?: string;
  /** A function's body without whitespace; null when it is not dollar-quoted. */
  readonly body?: string | null;
  /** A policy header, normalized for a catalog comparison. */
  readonly definition?: string;
  /** Identifiers and literal values the live policy or constraint must still contain. */
  readonly needles?: readonly string[];
  /** How it is named to the owner, e.g. "column public.elements.reference_video_url". */
  readonly label: string;
}

/** What Senka reads from a production backend (the daemon's token-holding child; fakes in tests). */
export interface BackendReader {
  /** Every deployed edge function: slug -> last deploy time in ms. */
  functions(b: Backend): Promise<ReadonlyMap<string, number> | { readonly why: string }>;
  /** Rows of one read-only SQL query on the production database. */
  query(b: Backend, sql: string): Promise<readonly Record<string, unknown>[] | { readonly why: string }>;
}

/** `checked`: the rows confirmed on production by key, named for the ship report. */
export type BackendTruth = { readonly kind: 'in'; readonly checked?: readonly string[] } | { readonly kind: 'not-yet'; readonly missing: string } | { readonly kind: 'unknown'; readonly why: string };

/** SQL split into statements, comments dropped; quotes and dollar-quoted bodies kept whole. */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] ?? '';
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      cur += ' ';
      continue;
    }
    if (two === '/*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      cur += ' ';
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j++;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0];
      if (tag !== undefined) {
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? sql.length : end + tag.length;
        cur += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === ';') {
      if (cur.trim() !== '') out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

const ID = '(?:"[^"]+"|[A-Za-z_][\\w$]*)';
const QN = `(${ID}(?:\\s*\\.\\s*${ID})?)`;
const ident = (s: string): string => (s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s.toLowerCase());
function qualified(s: string): { schema: string; name: string } {
  const parts = s.match(new RegExp(ID, 'g')) ?? [s];
  return parts.length > 1 ? { schema: ident(parts[0] ?? ''), name: ident(parts[1] ?? '') } : { schema: 'public', name: ident(parts[0] ?? '') };
}
/** Whitespace as PostgreSQL's [[:space:]] reads it, so both sides strip the same characters. */
const noSpace = (s: string): string => s.replace(/[ \t\n\r\f\v]/g, '');
const NOT_COLUMN = new Set(['constraint', 'primary', 'unique', 'foreign', 'check', 'exclude']);
const SQL_WORD = new Set(['all', 'and', 'any', 'array', 'as', 'check', 'for', 'from', 'in', 'is', 'not', 'null', 'or', 'public', 'restrictive', 'select', 'to', 'true', 'using', 'with']);
function catalogNeedles(s: string): string[] {
  const found = new Set<string>();
  for (const m of s.matchAll(/'(?:[^']|'')*'/g)) found.add(m[0]);
  for (const m of s.matchAll(/\b[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*\b/g)) {
    const full = (m[0] ?? '').toLowerCase();
    const word = full.split('.').at(-1) ?? '';
    if (full.startsWith('auth.')) found.add(full);
    if (word.length >= 3 && !SQL_WORD.has(word)) found.add(word);
  }
  for (const m of s.matchAll(/\b\d+(?:\.\d+)?\b/g)) found.add(m[0] ?? '');
  return [...found];
}

function policyDefinition(body: string): string {
  const permissive = /\bas\s+restrictive\b/i.test(body) ? 'RESTRICTIVE' : 'PERMISSIVE';
  const command = /\bfor\s+(all|select|insert|update|delete)\b/i.exec(body)?.[1]?.toUpperCase() ?? 'ALL';
  const roles = /\bto\s+([\s\S]*?)(?=\s+(?:using|with\s+check)\s*\(|$)/i.exec(body)?.[1]
    ?.split(',').map((r) => ident(r.trim())).join(',') ?? 'public';
  return [permissive, command, roles].join('|');
}

function dynamicStatements(st: string): string[] {
  if (!/^do\b/i.test(st)) return [];
  const values = [...st.matchAll(/\(\s*'([A-Za-z_][\w$]*)'\s*(?:,\s*\$[A-Za-z_]*\$([\s\S]*?)\$[A-Za-z_]*\$)?\s*\)/g)]
    .map((m) => ({ table: m[1] ?? '', value: m[2] ?? '' }));
  const out: string[] = [];
  for (const m of st.matchAll(/execute\s+format\(\s*('(?:[^']|'')*')\s*,\s*[A-Za-z_][\w$]*(?:\s*,\s*[A-Za-z_][\w$]*)?\s*\)/gi)) {
    const template = (m[1] ?? '').slice(1, -1).replace(/''/g, "'");
    for (const v of values) out.push(template.replace('%I', v.table).replace('%s', v.value));
  }
  for (const m of st.matchAll(/execute\s+('(?:[^']|'')*')\s*;?/gi)) {
    out.push((m[1] ?? '').slice(1, -1).replace(/''/g, "'"));
  }
  return out;
}

/** The objects a migration leaves behind, in its own order; one it drops again is not looked for. */
export function migrationChecks(sql: string): MigrationCheck[] {
  const found = new Map<string, MigrationCheck>();
  const add = (c: MigrationCheck) => found.set(`${c.kind}|${c.schema}|${c.table ?? ''}|${c.name}`, c);
  const drop = (kind: MigrationCheck['kind'], schema: string, name: string, table = '') => found.delete(`${kind}|${schema}|${table}|${name}`);
  for (const st of splitStatements(sql)) {
    for (const dynamic of dynamicStatements(st)) {
      for (const check of migrationChecks(dynamic)) add(check);
    }
    let m: RegExpExecArray | null;
    if ((m = new RegExp(`^create\\s+(?:(?:global|local)\\s+)?(temp|temporary\\s+)?(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${QN}`, 'i').exec(st))) {
      if (m[1] !== undefined) continue;
      const q = qualified(m[2] ?? '');
      add({ kind: 'relation', ...q, label: `table ${q.schema}.${q.name}` });
    } else if ((m = new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:materialized\\s+)?view\\s+(?:if\\s+not\\s+exists\\s+)?${QN}`, 'i').exec(st))) {
      const q = qualified(m[1] ?? '');
      add({ kind: 'relation', ...q, label: `view ${q.schema}.${q.name}` });
    } else if ((m = new RegExp(`^create\\s+(?:unique\\s+)?index\\s+(?:concurrently\\s+)?(?:if\\s+not\\s+exists\\s+)?(${ID})\\s+on\\s+(?:only\\s+)?${QN}`, 'i').exec(st))) {
      const t = qualified(m[2] ?? '');
      add({ kind: 'relation', schema: t.schema, name: ident(m[1] ?? ''), label: `index ${t.schema}.${ident(m[1] ?? '')}` });
    } else if ((m = new RegExp(`^create\\s+type\\s+${QN}`, 'i').exec(st))) {
      const q = qualified(m[1] ?? '');
      add({ kind: 'type', ...q, label: `type ${q.schema}.${q.name}` });
    } else if ((m = new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:function|procedure)\\s+${QN}\\s*\\(`, 'i').exec(st))) {
      const q = qualified(m[1] ?? '');
      const body = /\bas\s+(\$[A-Za-z_]*\$)([\s\S]*?)\1/i.exec(st)?.[2];
      add({ kind: 'function', ...q, body: body === undefined ? null : noSpace(body), label: `function ${q.schema}.${q.name}` });
    } else if ((m = new RegExp(`^create\\s+policy\\s+(${ID})\\s+on\\s+${QN}`, 'i').exec(st))) {
      const t = qualified(m[2] ?? '');
      const body = st.slice(m[0].length);
      const clause = [...body.matchAll(/"(?:[^"]|"")*"|(\b(?:using|with\s+check)\s*\()/gi)].find((match) => match[1] !== undefined);
      const definition = policyDefinition(body.slice(0, clause?.index));
      // Only the predicates follow this point. catalogNeedles ignores the WITH CHECK keywords.
      const predicates = clause === undefined ? '' : body.slice(clause.index + clause[0].length);
      add({ kind: 'policy', schema: t.schema, table: t.name, name: ident(m[1] ?? ''), definition, needles: catalogNeedles(predicates), label: `policy "${ident(m[1] ?? '')}" on ${t.schema}.${t.name}` });
    } else if ((m = new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:constraint\\s+)?trigger\\s+(${ID})\\s+[\\s\\S]*?\\bon\\s+${QN}`, 'i').exec(st))) {
      const t = qualified(m[2] ?? '');
      add({ kind: 'trigger', schema: t.schema, table: t.name, name: ident(m[1] ?? ''), label: `trigger ${ident(m[1] ?? '')} on ${t.schema}.${t.name}` });
    } else if ((m = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${QN}\\s+([\\s\\S]*)$`, 'i').exec(st))) {
      const t = qualified(m[1] ?? '');
      const rest = m[2] ?? '';
      for (const a of rest.matchAll(new RegExp(`\\balter\\s+(?:column\\s+)?(${ID})\\s+set\\s+default\\s+('(?:[^']|'')*'|-?\\d+(?:\\.\\d+)?|true|false|null)`, 'gi'))) {
        const column = ident(a[1] ?? '');
        const defaultExpression = noSpace(a[2] ?? '');
        add({ kind: 'column-default', schema: t.schema, table: t.name, name: column, defaultExpression, label: `default ${t.schema}.${t.name}.${column} = ${defaultExpression}` });
      }
      for (const a of rest.matchAll(new RegExp(`\\badd\\s+(?:column\\s+)?(?:if\\s+not\\s+exists\\s+)?(${ID})`, 'gi'))) {
        const c = ident(a[1] ?? '');
        if (NOT_COLUMN.has(c)) continue;
        add({ kind: 'column', schema: t.schema, table: t.name, name: c, label: `column ${t.schema}.${t.name}.${c}` });
      }
      for (const a of rest.matchAll(new RegExp(`\\bdrop\\s+(?:column\\s+)?(?:if\\s+exists\\s+)?(${ID})`, 'gi'))) {
        drop('column', t.schema, ident(a[1] ?? ''), t.name);
      }
      for (const a of rest.matchAll(new RegExp(`\\badd\\s+constraint\\s+(${ID})\\s+([\\s\\S]+)$`, 'gi'))) {
        const name = ident(a[1] ?? '');
        add({ kind: 'constraint', schema: t.schema, table: t.name, name, needles: catalogNeedles(a[2] ?? ''), label: `constraint ${name} on ${t.schema}.${t.name}` });
      }
      for (const a of rest.matchAll(new RegExp(`\\bdrop\\s+constraint\\s+(?:if\\s+exists\\s+)?(${ID})`, 'gi'))) {
        drop('constraint', t.schema, ident(a[1] ?? ''), t.name);
      }
    } else if ((m = new RegExp(`^drop\\s+(table|view|materialized\\s+view|index|type|function|procedure|policy|trigger)\\s+(?:if\\s+exists\\s+)?${QN}(?:\\s*\\([^)]*\\))?(?:\\s+on\\s+${QN})?`, 'i').exec(st))) {
      const what = (m[1] ?? '').toLowerCase();
      const q = qualified(m[2] ?? '');
      if (what === 'policy' || what === 'trigger') {
        const t = qualified(m[3] ?? '');
        drop(what, t.schema, q.name, t.name);
      } else if (what === 'type') drop('type', q.schema, q.name);
      else if (what === 'function' || what === 'procedure') drop('function', q.schema, q.name);
      else drop('relation', q.schema, q.name);
    }
  }
  return [...found.values()];
}

/** The index of the ')' closing the '(' at `i`, quotes respected; -1 when it never closes. */
function closeParen(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === "'" || c === '"') {
      j++;
      while (j < s.length && !(s[j] === c && s[j + 1] !== c)) j += s[j] === c ? 2 : 1;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return j;
  }
  return -1;
}

/** `s` split at commas outside quotes and brackets; null when a quote or bracket is left open. */
function splitTop(s: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? '';
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < s.length && !(s[j] === c && s[j + 1] !== c)) j += s[j] === c ? 2 : 1;
      if (j >= s.length) return null;
      cur += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    if (depth < 0) return null;
    if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (depth !== 0) return null;
  out.push(cur.trim());
  return out;
}

/** A constant SQL can compare as written: a plain quoted string, a number, a boolean or null. */
const LITERAL = /^(?:'(?:[^']|'')*'|-?\d+(?:\.\d+)?|true|false|null)$/i;
const IS_ID = new RegExp(`^${ID}$`);

/** The rows one INSERT ... VALUES ... ON CONFLICT (key) DO ... leaves behind; null for any other statement or shape. */
function upsertRows(st: string): MigrationCheck[] | null {
  const head = new RegExp(`^insert\\s+into\\s+${QN}\\s*\\(`, 'i').exec(st);
  if (head === null) return null;
  const t = qualified(head[1] ?? '');
  const open = head[0].length - 1;
  const close = closeParen(st, open);
  if (close < 0) return null;
  const cols = st.slice(open + 1, close).split(',').map((c) => c.trim());
  if (cols.some((c) => !IS_ID.test(c))) return null;
  const names = cols.map(ident);
  const values = /^\s*values\s*/i.exec(st.slice(close + 1));
  if (values === null) return null;
  let rest = st.slice(close + 1 + values[0].length);
  const tuples: string[][] = [];
  for (;;) {
    if (!rest.startsWith('(')) return null;
    const end = closeParen(rest, 0);
    if (end < 0) return null;
    const vals = splitTop(rest.slice(1, end));
    if (vals === null || vals.length !== names.length) return null;
    tuples.push(vals);
    rest = rest.slice(end + 1).trimStart();
    if (!rest.startsWith(',')) break;
    rest = rest.slice(1).trimStart();
  }
  const oc = /^on\s+conflict\s*\(([^()]*)\)\s*do\s+(?:nothing|update\s+set\s+([\s\S]+))$/i.exec(rest);
  if (oc === null) return null;
  const keyCols = (oc[1] ?? '').split(',').map((c) => c.trim());
  if (keyCols.some((c) => !IS_ID.test(c))) return null;
  const keyIdx = keyCols.map((c) => names.indexOf(ident(c)));
  if (keyIdx.some((i) => i < 0)) return null;
  // DO UPDATE: what it writes is looked for too, else a row older than the file would pass.
  const sets: (readonly [string, number | string])[] = [];
  if (oc[2] !== undefined) {
    // A conditional or returning upsert may leave the row as it was: never confirmed.
    if (/\b(where|returning)\b/i.test(oc[2].replace(/'(?:[^']|'')*'/g, "''"))) return null;
    const items = splitTop(oc[2]);
    if (items === null) return null;
    for (const item of items) {
      const m = new RegExp(`^(${ID})\\s*=\\s*([\\s\\S]+)$`).exec(item);
      if (m === null) return null;
      const col = ident(m[1] ?? '');
      const expr = (m[2] ?? '').trim();
      const ex = new RegExp(`^excluded\\s*\\.\\s*(${ID})$`, 'i').exec(expr);
      if (ex !== null && ident(ex[1] ?? '') === col && names.includes(col)) sets.push([col, names.indexOf(col)]);
      else if (LITERAL.test(expr)) sets.push([col, expr]);
    }
    if (sets.length === 0) return null;
  }
  const out: MigrationCheck[] = [];
  for (const vals of tuples) {
    const key = keyIdx.map((i) => [names[i] ?? '', vals[i] ?? ''] as const);
    if (key.some(([, v]) => !LITERAL.test(v) || /^null$/i.test(v))) return null;
    const match = new Map<string, string>(key);
    for (const [col, v] of sets) {
      const value = typeof v === 'number' ? vals[v] ?? '' : v;
      if (LITERAL.test(value) && !match.has(col)) match.set(col, value);
    }
    out.push({ kind: 'row', schema: t.schema, name: t.name, key, match: [...match], label: `row ${t.schema}.${t.name} (${key.map(([c, v]) => `${c} = ${v}`).join(', ')})` });
  }
  return out;
}

/**
 * The rows a file leaves behind when every statement in it is such an upsert
 * (a BEGIN/COMMIT around them aside); none when anything else is in it, so a
 * file that also updates, deletes or changes schema is never confirmed by rows.
 */
export function upsertChecks(sql: string): MigrationCheck[] {
  const out: MigrationCheck[] = [];
  for (const st of splitStatements(sql)) {
    if (/^(?:begin|commit|start\s+transaction)$/i.test(st)) continue;
    const rows = upsertRows(st);
    if (rows === null) return [];
    out.push(...rows);
  }
  return out;
}

const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const quoteId = (s: string): string => `"${s.replace(/"/g, '""')}"`;

/** One SELECT answering every check as a boolean column c0, c1, ... -- catalog reads only. */
export function checksSql(checks: readonly MigrationCheck[]): string {
  const expr = (c: MigrationCheck): string => {
    const rel = (s: string, n: string) => `to_regclass(format('%I.%I', ${lit(s)}, ${lit(n)}))`;
    switch (c.kind) {
      case 'row':
        // Every value was matched against LITERAL when the file was read; nothing else reaches this text.
        return `exists(select 1 from ${quoteId(c.schema)}.${quoteId(c.name)} where ${(c.match ?? []).map(([col, v]) => `${quoteId(col)} is not distinct from ${v}`).join(' and ')})`;
      case 'relation':
        return `${rel(c.schema, c.name)} is not null`;
      case 'type':
        return `to_regtype(format('%I.%I', ${lit(c.schema)}, ${lit(c.name)})) is not null`;
      case 'column':
        return `exists(select 1 from pg_attribute where attrelid = ${rel(c.schema, c.table ?? '')} and attname = ${lit(c.name)} and not attisdropped)`;
      case 'column-default':
        return `exists(select 1 from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = ${rel(c.schema, c.table ?? '')} and a.attname = ${lit(c.name)} and not a.attisdropped and regexp_replace(pg_get_expr(d.adbin, d.adrelid), '[[:space:]]', '', 'g') = ${lit(c.defaultExpression ?? '')})`;
      case 'policy': {
        const live = `coalesce(qual, '') || ' ' || coalesce(with_check, '')`;
        return `exists(select 1 from pg_policies where schemaname = ${lit(c.schema)} and tablename = ${lit(c.table ?? '')} and policyname = ${lit(c.name)}` +
          (c.definition === undefined ? '' : ` and concat(permissive, '|', cmd, '|', array_to_string(roles, ',')) = ${lit(c.definition)}`) +
          (c.needles ?? []).map((needle) => needle.startsWith("'")
            ? ` and position(${lit(needle)} in ${live}) > 0`
            : ` and position(${lit(needle.toLowerCase())} in lower(${live})) > 0`).join('') + ')';
      }
      case 'constraint': {
        const live = `pg_get_constraintdef(c.oid)`;
        return `exists(select 1 from pg_constraint c join pg_class r on r.oid = c.conrelid join pg_namespace n on n.oid = r.relnamespace where n.nspname = ${lit(c.schema)} and r.relname = ${lit(c.table ?? '')} and c.conname = ${lit(c.name)}` +
          (c.needles ?? []).map((needle) => needle.startsWith("'")
            ? ` and position(${lit(needle)} in ${live}) > 0`
            : ` and position(${lit(needle.toLowerCase())} in lower(${live})) > 0`).join('') + ')';
      }
      case 'trigger':
        return `exists(select 1 from pg_trigger where tgrelid = ${rel(c.schema, c.table ?? '')} and tgname = ${lit(c.name)})`;
      case 'function':
        return `exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = ${lit(c.schema)} and p.proname = ${lit(c.name)}` +
          (typeof c.body === 'string' ? ` and regexp_replace(p.prosrc, '[[:space:]]', '', 'g') = ${lit(c.body)}` : '') + ')';
    }
  };
  return `select ${checks.map((c, i) => `(${expr(c)}) as c${i}`).join(', ')}`;
}

const dirOf = (d: string): string => (d.endsWith('/') ? d : `${d}/`);

const IMPORT_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '.json', '/index.ts', '/index.tsx', '/index.js'];

function moduleSpecifiers(source: string): string[] {
  const out: string[] = [];
  const file = ts.createSourceFile('graph.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const argument = node.arguments[0];
      if (node.arguments.length === 1 && argument !== undefined && ts.isStringLiteralLike(argument)) out.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

function normalizePath(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') out.pop();
    else if (part !== '' && part !== '.') out.push(part);
  }
  return out.join('/');
}

function resolveModule(from: string, specifier: string, present: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): string | null {
  specifier = specifier.replace(/[?#].*$/, '');
  let base: string | null = null;
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    base = normalizePath(`${from.split('/').slice(0, -1).join('/')}/${specifier}`);
  } else {
    for (const [prefix, target] of aliases) {
      if (specifier === prefix || specifier.startsWith(prefix)) base = normalizePath(target + specifier.slice(prefix.length));
    }
  }
  if (base === null) return null;
  return IMPORT_EXTENSIONS.map((extension) => base + extension).find((candidate) => present.has(candidate)) ?? null;
}

function aliasesFromConfig(text: string): ReadonlyMap<string, string> {
  const parsed = ts.parseConfigFileTextToJson('config.json', text).config as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }; imports?: Record<string, string> } | undefined;
  const aliases = new Map<string, string>();
  const base = (parsed?.compilerOptions?.baseUrl ?? '').replace(/^\.\//, '').replace(/\/$/, '');
  for (const [key, targets] of Object.entries(parsed?.compilerOptions?.paths ?? {})) {
    const target = targets[0];
    if (target !== undefined) aliases.set(key.replace(/\*$/, ''), `${base === '' ? '' : `${base}/`}${target.replace(/^\.\//, '').replace(/\*$/, '')}`);
  }
  for (const [key, target] of Object.entries(parsed?.imports ?? {})) {
    if (!target.startsWith('npm:') && !target.startsWith('jsr:')) aliases.set(key, target.replace(/^\.\//, ''));
  }
  return aliases;
}

async function reachableFiles(where: string, commit: string, entry: string, present: ReadonlySet<string>, aliases: ReadonlyMap<string, string>, sources: Map<string, string>): Promise<ReadonlySet<string> | { readonly why: string }> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    let source = sources.get(file);
    if (source === undefined) {
      const shown = await git(['show', `${commit}:${file}`], where);
      if (shown.code !== 0) return { why: `import graph could not read ${file}` };
      source = shown.text;
      sources.set(file, source);
    }
    for (const specifier of moduleSpecifiers(source)) {
      const resolved = resolveModule(file, specifier, present, aliases);
      const local = specifier.startsWith('./') || specifier.startsWith('../') || [...aliases.keys()].some((prefix) => specifier === prefix || specifier.startsWith(prefix));
      if (resolved === null && local) return { why: `${file} imports missing ${specifier}` };
      if (resolved !== null && !seen.has(resolved)) stack.push(resolved);
    }
  }
  return seen;
}

/** A later migration that drops or renames the object, or replaces the function -- merely naming it is not enough. */
export function changesAgain(sql: string, c: MigrationCheck): boolean {
  const name = c.name.toLowerCase();
  const names = (st: string) => st.toLowerCase().replace(/"/g, '').includes(name);
  for (const st of splitStatements(sql)) {
    if (/^(drop|alter)\b/i.test(st) && /\b(drop|rename)\b/i.test(st) && names(st)) return true;
    // A row a later file writes or deletes again, by the same key.
    if (c.kind === 'row') {
      const m = new RegExp(`^(?:insert\\s+into|update|delete\\s+from)\\s+(?:only\\s+)?${QN}`, 'i').exec(st);
      const q = m === null ? null : qualified(m[1] ?? '');
      if (q !== null && q.schema === c.schema && q.name === c.name && (c.key ?? []).every(([, v]) => st.includes(v))) return true;
    }
  }
  return migrationChecks(sql).some((o) =>
    o.kind === c.kind && o.schema === c.schema && o.table === c.table && o.name === c.name &&
    (c.kind === 'function' || c.kind === 'column-default')
  );
}

/**
 * The check a migration's author wrote for it in ship/changes (`object_check.sql`, one SELECT answering
 * `present`), for a file whose SQL says nothing Senka can look for. Null when no manifest names the file.
 */
async function declaredCheck(where: string, commit: string, file: string): Promise<{ readonly manifest: string; readonly sql: string } | { readonly why: string } | null> {
  const found = await git(['grep', '-l', '-F', '-e', file, commit, '--', 'ship/changes'], where);
  if (found.code === 1) return null;
  if (found.code !== 0) return { why: `the manifests in ship/changes were not searched for ${file}` };
  for (const line of found.text.split('\n')) {
    const manifest = line.trim().slice(commit.length + 1);
    if (!manifest.endsWith('.json')) continue;
    const text = await git(['show', `${commit}:${manifest}`], where);
    if (text.code !== 0) return { why: `${manifest} not read` };
    let migrations: unknown;
    try {
      migrations = (JSON.parse(text.text) as { migrations?: unknown } | null)?.migrations;
    } catch {
      return { why: `${manifest} is not valid JSON` };
    }
    const entry = Array.isArray(migrations) ? (migrations as { file?: unknown; object_check?: { sql?: unknown } }[]).find((m) => m?.file === file) : undefined;
    const sql = entry?.object_check?.sql;
    if (typeof sql !== 'string') continue;
    const statements = splitStatements(sql);
    if (statements.length !== 1 || !/^select\b/i.test(statements[0] ?? '')) return { why: `the check in ${manifest} is not one SELECT` };
    return { manifest, sql };
  }
  return null;
}

/**
 * The backend of the work `brought` (its merge into the integration branch)
 * changed: which edge functions and migrations, and whether production holds
 * each. `files` are the paths that merge changed; `production` is the
 * production branch, read for later migrations that supersede a missing object.
 */
export async function backendInProduction(
  where: string,
  brought: string,
  production: string,
  files: readonly string[],
  b: Backend,
  read: BackendReader,
): Promise<BackendTruth> {
  const fnDir = b.functions === null ? null : dirOf(b.functions);
  const migDir = b.migrations === null ? null : dirOf(b.migrations);
  const touchedFns = fnDir === null ? [] : files.filter((p) => p.startsWith(fnDir)).map((p) => p.slice(fnDir.length));
  const touchedMigs = migDir === null ? [] : files.filter((p) => p.startsWith(migDir) && p.endsWith('.sql') && !p.slice(migDir.length).includes('/'));
  if (touchedFns.length === 0 && touchedMigs.length === 0) return { kind: 'in' };

  // Edge functions can import tracked modules outside the backend directories.
  const tree = await git(['ls-tree', '-r', '--name-only', brought], where);
  if (tree.code !== 0) return { kind: 'unknown', why: `${b.name}: the files of ${brought.slice(0, 8)} not read -- ${tree.text.trim().slice(0, 200)}` };
  const present = new Set(tree.text.split('\n').map((l) => l.trim()).filter((l) => l !== ''));

  // Edge functions: a deployed function whose deploy is newer than the merge that changed it.
  if (fnDir !== null && touchedFns.length > 0) {
    const fns = new Set<string>();
    const isFn = (name: string): boolean => present.has(`${fnDir}${name}/index.ts`) || present.has(`${fnDir}${name}/index.js`);
    const functionNames = [...new Set([...present]
      .filter((path) => path.startsWith(fnDir) && /\/index\.(?:ts|js)$/.test(path.slice(fnDir.length)))
      .map((path) => path.slice(fnDir.length).split('/')[0] ?? '')
      .filter((name) => name !== '' && !name.startsWith('_') && isFn(name)))];
    const touchedShared = new Set(touchedFns.filter((path) => path.split('/')[0]?.startsWith('_')).map((path) => fnDir + path));
    for (const rel of touchedFns) {
      const top = rel.split('/')[0] ?? '';
      if (!top.startsWith('_') && isFn(top)) fns.add(top);
    }
    if (touchedShared.size > 0) {
      let aliases: ReadonlyMap<string, string> = new Map();
      const denoConfig = `${fnDir}deno.json`;
      if (present.has(denoConfig)) {
        const config = await git(['show', `${brought}:${denoConfig}`], where);
        if (config.code !== 0) return { kind: 'unknown', why: `${b.name}: import aliases not read` };
        aliases = new Map([...aliasesFromConfig(config.text)].map(([prefix, target]) => [prefix, target.startsWith(fnDir) ? target : fnDir + target]));
      }
      const sources = new Map<string, string>();
      for (const name of functionNames) {
        const entry = present.has(`${fnDir}${name}/index.ts`) ? `${fnDir}${name}/index.ts` : `${fnDir}${name}/index.js`;
        const reachable = await reachableFiles(where, brought, entry, present, aliases, sources);
        if ('why' in reachable) return { kind: 'unknown', why: `${b.name}: ${reachable.why}` };
        if ([...touchedShared].some((path) => reachable.has(path))) fns.add(name);
      }
    }
    if (fns.size > 0) {
      const when = await git(['log', '-1', '--format=%ct', brought], where);
      const changedMs = Number(when.text.trim()) * 1000;
      if (when.code !== 0 || !Number.isFinite(changedMs) || changedMs <= 0) return { kind: 'unknown', why: `${b.name}: when ${brought.slice(0, 8)} was merged not read` };
      const live = await read.functions(b);
      if (!(live instanceof Map)) return { kind: 'unknown', why: `${b.name}: ${(live as { why: string }).why}` };
      for (const f of [...fns].sort()) {
        const at = live.get(f);
        if (at === undefined) return { kind: 'not-yet', missing: `edge function ${f} is not deployed on ${b.name}` };
        if (at < changedMs) return { kind: 'not-yet', missing: `edge function ${f} on ${b.name} was last deployed before this work` };
      }
    }
  }

  // Migrations: by the objects each file leaves behind.
  const migs = touchedMigs.filter((p) => present.has(p));
  if (migDir === null || migs.length === 0) return { kind: 'in' };
  const checked: string[] = [];
  const all: { file: string; check: MigrationCheck }[] = [];
  for (const file of migs) {
    const text = await git(['show', `${brought}:${file}`], where);
    if (text.code !== 0) return { kind: 'unknown', why: `${b.name}: ${file} not read` };
    const objects = migrationChecks(text.text);
    // Rows only when the file changes no schema: a mixed file is judged by its objects alone.
    const checks = objects.length > 0 ? objects : upsertChecks(text.text);
    if (checks.length === 0) {
      const own = await declaredCheck(where, brought, file);
      if (own === null) return { kind: 'unknown', why: `${b.name}: ${file.slice(migDir.length)} creates nothing Senka can look for on production` };
      if ('why' in own) return { kind: 'unknown', why: `${b.name}: ${own.why}` };
      const answer = await read.query(b, own.sql);
      if (!Array.isArray(answer)) return { kind: 'unknown', why: `${b.name}: ${(answer as { why: string }).why}` };
      const there = answer[0]?.['present'];
      // shortcut: a row a later migration changed again reads as missing, upgrade when a real one does.
      if (there === false) return { kind: 'not-yet', missing: `migration ${file.slice(migDir.length)}: its own check in ${own.manifest} does not pass on ${b.name}` };
      if (there !== true) return { kind: 'unknown', why: `${b.name}: the check in ${own.manifest} answered no "present"` };
      checked.push(`${file.slice(migDir.length)} by its own check in ${own.manifest}`);
    }
    for (const check of checks) all.push({ file, check });
  }
  if (all.length === 0) return { kind: 'in', checked };
  const rows = await read.query(b, checksSql(all.map((a) => a.check)));
  if (!Array.isArray(rows)) return { kind: 'unknown', why: `${b.name}: ${(rows as { why: string }).why}` };
  const row = rows[0];
  if (row === undefined) return { kind: 'unknown', why: `${b.name}: the database answered no row` };
  for (const [i, { file, check }] of all.entries()) {
    const v = row[`c${i}`];
    if (v === true) {
      if (check.kind === 'row') checked.push(check.label);
      continue;
    }
    if (v !== false) return { kind: 'unknown', why: `${b.name}: no answer for ${check.label}` };
    // Changed again by a later migration already in production: superseded, not missing.
    const later = await git(['grep', '-l', '-i', '-F', '-e', check.name, production, '--', migDir], where);
    const base = file.slice(migDir.length);
    let superseded = false;
    for (const l of later.code === 0 ? later.text.split('\n') : []) {
      const p = l.trim().slice(production.length + 1);
      if (!p.startsWith(migDir) || p.slice(migDir.length) <= base) continue;
      const t = await git(['show', `${production}:${p}`], where);
      if (t.code === 0 && changesAgain(t.text, check)) {
        superseded = true;
        break;
      }
    }
    if (!superseded) return { kind: 'not-yet', missing: `migration ${base}: ${check.label} is not on ${b.name}` };
  }
  return checked.length > 0 ? { kind: 'in', checked } : { kind: 'in' };
}

/** What the token-holding child (supabase-prod.mjs) answers. */
export type BackendStep = (b: Backend, mode: 'functions' | 'query', sql?: string) => Promise<{ readonly ok: boolean; readonly error?: string; readonly functions?: unknown; readonly rows?: unknown }>;

/** A reader over that child; answers kept a minute per project and query, since the rail asks every poll. */
export function backendReader(step: BackendStep, now: () => number = Date.now): BackendReader {
  const kept = new Map<string, { at: number; v: unknown }>();
  const cached = async <T>(key: string, get: () => Promise<T>): Promise<T> => {
    const k = kept.get(key);
    if (k !== undefined && now() - k.at < 60_000) return k.v as T;
    const v = await get();
    kept.set(key, { at: now(), v });
    return v;
  };
  return {
    functions: (b) => cached(`${b.supabaseProject}|functions`, async () => {
      const r = await step(b, 'functions');
      if (!r.ok || !Array.isArray(r.functions)) return { why: `its edge functions were not read: ${r.error ?? 'no list'}` };
      const m = new Map<string, number>();
      for (const f of r.functions as { slug?: unknown; updatedAt?: unknown }[]) {
        if (typeof f.slug === 'string' && typeof f.updatedAt === 'number') m.set(f.slug, f.updatedAt);
      }
      return m;
    }),
    query: (b, sql) => cached(`${b.supabaseProject}|q|${sql}`, async () => {
      const r = await step(b, 'query', sql);
      if (!r.ok || !Array.isArray(r.rows)) return { why: `the database was not read: ${r.error ?? 'no rows'}` };
      return r.rows as Record<string, unknown>[];
    }),
  };
}
