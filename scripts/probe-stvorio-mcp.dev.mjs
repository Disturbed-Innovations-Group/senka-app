// Live proof for the Stvorio MCP wiring, against the REAL config/mcp.json,
// ~/.claude.json and the PROD mcp-server. Run through secrets.ps1 so the key is
// injected by reference:
//   secrets.ps1 run -Keys STVORIO_MCP_KEY_PROD -- node --experimental-strip-types scripts/probe-stvorio-mcp.dev.mjs
// Read-only: calls list_models only. Prints no key.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from '../src/daemon.ts';

const here = dirname(fileURLToPath(import.meta.url));
const stateRoot = await mkdtemp(join(tmpdir(), 'senka-stvorio-probe-'));
const daemon = new Daemon({
  port: 0,
  stateRoot,
  providers: [],
  system: 'probe',
  mcpConfigPath: join(homedir(), '.claude.json'),
  mcpOwnConfigPath: join(here, '..', 'config', 'mcp.json'),
});
// Two people: the owner on a personal token, and a colleague.
daemon.people = [
  { name: 'Korisnik', owner: true, tokenHash: 'x' },
  { name: 'Marko', tokenHash: 'y' },
];

let exit = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) exit = 1; };
try {
  const status = await daemon.mcpStatus();
  console.log('connected:', status?.connected.join(', '), '| failed:', JSON.stringify(status?.failed));
  check(status?.connected.includes('stvorio') === true, 'stvorio (PROD) connected from config/mcp.json');

  const reg = await daemon.mcpRegistry();
  const at = new Date().toISOString();
  const cases = [
    ['owner via shared token / loopback (actor "owner")', 'owner', [], true],
    ['owner on personal token', 'Korisnik', [], true],
    ['colleague', 'Marko', [], false],
    ['fix round after owner', 'supervisor', [{ t: 'user', at, text: 'x', by: 'owner' }], true],
    ['fix round after a pre-people record (no by)', 'supervisor', [{ t: 'user', at, text: 'x' }], false],
    ['fix round after colleague', 'supervisor', [{ t: 'user', at, text: 'x', by: 'Marko' }], false],
  ];
  for (const [label, by, records, expectSees] of cases) {
    const view = daemon.mcpFor(reg, by, records);
    const sees = view.tools.some((t) => t.name.startsWith('mcp__stvorio__'));
    check(sees === expectSees, `${label}: ${sees ? 'sees' : 'does not see'} Stvorio tools`);
  }

  const owner = daemon.mcpFor(reg, 'owner', []);
  const n = owner.tools.filter((t) => t.server === 'stvorio').length;
  check(n === 31, `owner sees all ${n} Stvorio tools`);
  const res = await owner.call('mcp__stvorio__list_models', {});
  check(res.text.length > 50, `owner list_models answered (${res.text.length} chars): ${res.text.slice(0, 80).replace(/\s+/g, ' ')}…`);

  const colleague = daemon.mcpFor(reg, 'Marko', []);
  let refused = false;
  try { await colleague.call('mcp__stvorio__list_models', {}); } catch (e) { refused = /unknown MCP tool/.test(String(e)); }
  check(refused, 'colleague calling list_models by name is refused');
} finally {
  daemon.mcp?.close();
}
process.exit(exit);
