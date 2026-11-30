/**
 * Which tools get offered, and the cost of offering them all.
 *
 * Measured 2026-09-19: 58 tools, 96,725 bytes of schema, about 24,000 tokens on
 * EVERY call. A ten-step turn spent roughly a quarter of a million tokens
 * describing tools it never used.
 *
 * Filtering that surface has one obvious failure mode -- hiding the tool that
 * mattered -- so most of these cases are about when NOT to filter.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MCP_TOOL_BYTES, selectTools, toolBytes } from './toolset.ts';
import { TOOLS } from './tools.ts';
import type { ToolDefinition } from './tools.ts';

const mcp = (name: string, description = ''): ToolDefinition => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
});

/** A surface like the real one: many tools, a few domains. */
const MANY: readonly ToolDefinition[] = [
  mcp('mcp__stvorio__generate_video', 'Generate a video from a prompt'),
  mcp('mcp__stvorio__generate_image', 'Generate an image from a prompt'),
  mcp('mcp__stvorio__upscale_video', 'Upscale an existing video'),
  mcp('mcp__stvorio__list_projects', 'List the projects in the workspace'),
  mcp('mcp__stvorio__transcribe_audio', 'Transcribe an audio file to text'),
  mcp('mcp__perplexity__perplexity_search', 'Search the web and return results with citations'),
  mcp('mcp__perplexity__perplexity_research', 'Deep multi-source investigation'),
  mcp('mcp__lazyweb__lazyweb_search_screens', 'Search real product screenshots'),
  mcp('mcp__lazyweb__lazyweb_growth_report', 'Produce a growth report for a site'),
  mcp('mcp__db__execute_sql', 'Run a SQL statement against the database'),
  mcp('mcp__db__list_tables', 'List the tables in the database'),
  mcp('mcp__blender__render_frame', 'Render one frame from the open scene'),
  mcp('mcp__blender__set_camera', 'Position the scene camera'),
  mcp('mcp__figma__get_file', 'Read a Figma document'),
];

test('the built-ins are ALWAYS offered, whatever the request says', async () => {
  // A worker that cannot read because the word "read" was missing from the
  // request is broken. This is the line the filtering must never cross.
  for (const request of ['generate a video of a cat', '', 'xyzzy', 'search the web']) {
    const sel = selectTools(TOOLS, MANY, request);
    for (const b of TOOLS) {
      assert.ok(sel.tools.some((t) => t.name === b.name), `${b.name} missing for "${request}"`);
    }
  }
});

test('a request about video gets the video tools, not the database ones', async () => {
  const sel = selectTools(TOOLS, MANY, 'generate a video of a product turntable and upscale it');
  const names = sel.tools.map((t) => t.name);

  assert.ok(names.includes('mcp__stvorio__generate_video'));
  assert.ok(names.includes('mcp__stvorio__upscale_video'));
  assert.ok(!names.includes('mcp__db__execute_sql'), 'sql is not relevant here');
  assert.ok(sel.withheld > 0, 'something was actually held back');
});

test('a request about the web gets search', async () => {
  const sel = selectTools(TOOLS, MANY, 'search the web for how the Gemini API handles tool calls');
  assert.ok(sel.tools.some((t) => t.name === 'mcp__perplexity__perplexity_search'));
});

test('a request matching NOTHING gets a slice of every server -- not nothing, not everything', async () => {
  // The dangerous case, both ways. A request whose words miss every tool is not
  // a request that wants no tools -- offering none reads as the model having
  // forgotten what it can do. But "everything" shipped 479,547 bytes per call
  // once REA joined (2026-10-12), so the floor is bounded.
  const sel = selectTools(TOOLS, MANY, 'fix the flaky assertion on line 42');
  const offered = sel.tools.filter((t) => t.name.startsWith('mcp__'));

  assert.ok(offered.length > 0, 'never nothing');
  assert.ok(sel.withheld > 0, 'never everything');
  const servers = new Set(MANY.map((t) => t.name.split('__')[1]));
  for (const s of servers) assert.ok(offered.some((t) => t.name.startsWith(`mcp__${s}__`)), `${s} is represented`);
});

/** A REA-sized server: 170 tools at REA's measured average of ~2,525 bytes each. */
const BIG: readonly ToolDefinition[] = Array.from({ length: 170 }, (_, i) => ({
  name: `mcp__rea__native_op_${i}`,
  description: `Inspect a native binary target, operation ${i}`,
  parameters: { type: 'object', properties: { target: { type: 'string', description: 'x'.repeat(2400) } } },
}));

test('a huge server never pushes a turn over the byte budget, whatever the request', async () => {
  // Measured 2026-10-12 with the real roster: 7 of 10 ordinary requests matched
  // nothing and sent all 216 tools. These are those requests.
  const surface = [...MANY, ...BIG];
  for (const request of ['ajde', 'uradi to', 'nastavi', 'popravi bug u kanvasu kad se slika ne snimi', 'proveri zašto je deploy pao',
    'fix the failing test in daemon.ts', 'analyze this native binary target', '']) {
    const sel = selectTools(TOOLS, surface, request);
    const offered = sel.tools.filter((t) => t.name.startsWith('mcp__'));
    const bytes = offered.reduce((n, t) => n + toolBytes(t), 0);
    assert.ok(offered.length > 0, `nothing offered for "${request}"`);
    assert.ok(bytes <= MAX_MCP_TOOL_BYTES, `${bytes} B over budget for "${request}"`);
    assert.ok(offered.filter((t) => t.name.startsWith('mcp__rea__')).length < BIG.length, `all of rea offered for "${request}"`);
  }
});

test('one server cannot take every slot while another server also matches', async () => {
  const sel = selectTools(TOOLS, [...MANY, ...BIG], 'inspect the native binary and generate a video of it');
  const offered = sel.tools.filter((t) => t.name.startsWith('mcp__'));
  // rea out-scores generate_image and upscale_video (12 vs 10); without the cap
  // its tools would fill every slot below generate_video.
  for (const name of ['mcp__stvorio__generate_video', 'mcp__stvorio__generate_image', 'mcp__stvorio__upscale_video']) {
    assert.ok(offered.some((t) => t.name === name), `${name} survives a 170-tool rival`);
  }
});

test('a description-only match never displaces a name match', async () => {
  // Measured 2026-10-12 on the real roster: "generate a video of a cat" went
  // from 19 KB (stvorio only) to 34 KB when the per-server cap let REA tools
  // that merely MENTION video push out stvorio tools NAMED for it.
  const stv = Array.from({ length: 10 }, (_, i) => mcp(`mcp__stvorio__generate_video_${i}`, 'Generate a video'));
  const mentions = BIG.map((t) => ({ ...t, description: `${t.description}; can read a video container` }));
  const sel = selectTools(TOOLS, [...stv, ...mentions], 'generate a video of a cat');
  const offered = sel.tools.filter((t) => t.name.startsWith('mcp__'));

  assert.equal(offered.filter((t) => t.name.startsWith('mcp__stvorio__')).length, 10, 'every name match is kept');
  assert.ok(offered.slice(0, 10).every((t) => t.name.startsWith('mcp__stvorio__')), 'name matches come first');
});

test('a dozen tools is not "small" when the dozen is huge', async () => {
  // Twelve tools of ~5 KB: 60 KB, over budget although under the count floor.
  const huge = BIG.slice(0, 12).map((t) => ({ ...t, parameters: { type: 'object', properties: { target: { type: 'string', description: 'x'.repeat(5000) } } } }));
  const sel = selectTools(TOOLS, huge, 'ajde');
  const bytes = sel.tools.filter((t) => t.name.startsWith('mcp__')).reduce((n, t) => n + toolBytes(t), 0);
  assert.ok(bytes <= MAX_MCP_TOOL_BYTES);
  assert.ok(sel.withheld > 0);
});

test('a small MCP surface is never filtered', async () => {
  // Below a dozen tools the tokens saved are few and the chance of hiding the
  // one that mattered is not.
  const few = MANY.slice(0, 4);
  const sel = selectTools(TOOLS, few, 'generate a video');

  assert.equal(sel.withheld, 0);
  assert.equal(sel.tools.length, TOOLS.length + few.length);
});

test('an empty request offers the bounded floor, not nothing', async () => {
  const sel = selectTools(TOOLS, MANY, '   ');
  assert.ok(sel.tools.length > TOOLS.length);
  assert.ok(sel.tools.length - TOOLS.length <= 12);
});

test('the tool NAME outweighs its description', async () => {
  // A server's description is prose that mentions half its domain; the name is
  // what its author thought it does.
  const noisy = [
    mcp('mcp__x__unrelated_thing', 'This tool does many things including video and images and audio'),
    mcp('mcp__x__generate_video', 'Does a thing'),
    ...MANY,
  ];
  const sel = selectTools(TOOLS, noisy, 'generate a video');
  const picked = sel.tools.filter((t) => t.name.startsWith('mcp__')).map((t) => t.name);

  assert.ok(picked.includes('mcp__x__generate_video'));
  assert.ok(picked.indexOf('mcp__x__generate_video') < picked.indexOf('mcp__x__unrelated_thing'));
});

test('a plural in the request finds a singular tool', async () => {
  const sel = selectTools(TOOLS, MANY, 'list the projects and their tables');
  const names = sel.tools.map((t) => t.name);
  assert.ok(names.includes('mcp__stvorio__list_projects'));
});

test('a Serbian budget request keeps every spend-budget tool visible', async () => {
  const budget = ['prepare_spend_budget', 'open_spend_budget', 'get_spend_budget']
    .map((name) => mcp(`mcp__stvorio__${name}`, 'Manage an approved credit spending budget'));
  const sel = selectTools(
    TOOLS,
    [...MANY, ...budget],
    'Posle restarta Senke otvori budžet od 10 kredita i pročitaj koliko je ostalo.',
  );
  const names = sel.tools.map((t) => t.name);

  for (const tool of budget) assert.ok(names.includes(tool.name), `${tool.name} is available for the Serbian request`);
});

test('filtering actually saves what it claims to', async () => {
  // The whole justification is token count, so it is measured rather than
  // asserted in a comment.
  const all = Buffer.byteLength(JSON.stringify([...TOOLS, ...MANY]), 'utf8');
  const sel = selectTools(TOOLS, MANY, 'generate a video of a product');
  const some = Buffer.byteLength(JSON.stringify(sel.tools), 'utf8');

  assert.ok(some < all, `${some} should be under ${all}`);
});

test('a short continuation keeps the MCP tool used by the preceding turn within the byte ceiling', async () => {
  const surface = [...MANY, ...BIG];
  const previous = 'mcp__rea__native_op_169';
  const sel = selectTools(TOOLS, surface, 'nastavi', 12, MAX_MCP_TOOL_BYTES, [previous]);
  const offered = sel.tools.filter((t) => t.name.startsWith('mcp__'));
  const bytes = offered.reduce((total, tool) => total + toolBytes(tool), 0);

  assert.ok(offered.some((tool) => tool.name === previous), 'the previously used REA tool remains available');
  assert.ok(bytes <= MAX_MCP_TOOL_BYTES, `${bytes} B exceeds the MCP schema ceiling`);
  assert.ok(offered.length <= 12, 'the continuation does not widen the tool count');
});

test('the limit is respected', async () => {
  const wide = Array.from({ length: 60 }, (_, i) => mcp(`mcp__s__search_thing_${i}`, 'search for something'));
  const sel = selectTools(TOOLS, wide, 'search for something', 5);

  const offered = sel.tools.filter((t) => t.name.startsWith('mcp__')).length;
  assert.equal(offered, 5);
  assert.equal(sel.withheld, 55);
});
