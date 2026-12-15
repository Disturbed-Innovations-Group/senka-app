/**
 * Settings > Computers (src/computers.ts): which computers checks may run on.
 *
 * The owner's rules (2026-11-20): the computers are found through Tailscale
 * with no change on the other computer; found is not approved -- one gets
 * work only after the owner turned it on, and it is asked who it is first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { totalmem } from 'node:os';
import { budgetNow, checkStats, computersRoute, defaultSsh, parseTailscale, reach, readCheckSettings, serverHosts, setWslMemory, TIMED_OUT, validSsh, workerTrouble, wslMemory, wslMemoryBudget, type Run } from './computers.ts';
import { gitBin } from './git-bin.ts';

const here = join(import.meta.dirname, '..');
const STATUS = {
  BackendState: 'Running',
  Self: { ID: 'nSELF', HostName: 'MyPC', OS: 'windows', TailscaleIPs: ['100.64.0.10', 'fd7a::1'], Online: true },
  Peer: {
    a: { ID: 'nPHONE', HostName: 'localhost', OS: 'iOS', TailscaleIPs: ['100.1.1.1'], Online: true },
    b: { ID: 'nSECOND', HostName: 'SecondUnit', OS: 'windows', TailscaleIPs: ['fd7a::2', '100.64.0.20'], Online: true },
    c: { ID: 'nSRV', HostName: 'ovh', OS: 'linux', TailscaleIPs: ['100.9.9.9'], Online: false },
  },
};

test('Tailscale lists the computers; phones are not computers a check can run on', () => {
  const t = parseTailscale(STATUS);
  assert.deepEqual(t.self, { id: 'nSELF', name: 'MyPC', os: 'windows', ip: '100.64.0.10', online: true });
  assert.deepEqual(t.peers.map((p) => `${p.name} ${p.os} ${p.ip} ${p.online}`), ['ovh linux 100.9.9.9 false', 'SecondUnit windows 100.64.0.20 true']);
  assert.deepEqual(parseTailscale(null), { self: null, peers: [] });
  assert.deepEqual(parseTailscale({ Self: { HostName: 'x', OS: 'windows' } }), { self: null, peers: [] }, 'a device with no id cannot be pinned');
});

test('ssh reaches a found computer the way the owner already does, else as this user at its address', () => {
  const second = parseTailscale(STATUS).peers[1];
  assert.ok(second !== undefined);
  assert.equal(defaultSsh(second, ['ovh-heavy', 'korisnik@100.64.0.20:8080'], 'me'), 'korisnik@100.64.0.20');
  assert.equal(defaultSsh(second, ['admin@secondunit'], 'me'), 'admin@secondunit');
  assert.equal(defaultSsh(second, [], 'me'), 'me@100.64.0.20');
  for (const ok of ['korisnik@100.64.0.20', 'u@host.tail0example.ts.net', 'ovh-heavy']) assert.equal(validSsh(ok), true, ok);
  for (const bad of ['', '-oProxyCommand=calc', 'a b@c', 'u@h;rm -rf', 'u@h"x']) assert.equal(validSsh(bad), false, bad);
});

test('who holds the budget and who waits is read from the files the budget library keeps; a dead holder is not counted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-computers-now-'));
  try {
    await mkdir(join(dir, 'senka-check', 'holders'), { recursive: true });
    await mkdir(join(dir, 'senka-check', 'queue'), { recursive: true });
    await writeFile(join(dir, 'senka-check', 'holders', '111.json'), JSON.stringify({ pid: 111, threads: 4, since: '2026-11-20T18:00:00.000Z', what: 'fast proof of senka: 80 test file(s)', merge: false }), 'utf8');
    await writeFile(join(dir, 'senka-check', 'holders', '222.json'), JSON.stringify({ pid: 222, threads: 2, since: '2026-11-20T18:01:00.000Z', what: 'gone', merge: false }), 'utf8');
    await writeFile(join(dir, 'senka-check', 'holders', '333.json'), '{ half a file', 'utf8');
    // .NET ticks for 2026-11-20T18:02:03Z, a merge (0) and a check (1).
    const ticks = (BigInt(Date.parse('2026-11-20T18:02:03.000Z')) * 10000n + 621355968000000000n).toString().padStart(19, '0');
    await writeFile(join(dir, 'senka-check', 'queue', `1${ticks}-444-2`), '', 'utf8');
    await writeFile(join(dir, 'senka-check', 'queue', `0${ticks}-555-8`), '', 'utf8');
    await writeFile(join(dir, 'senka-check', 'queue', `1${ticks}-666-2`), '', 'utf8');
    const now = budgetNow(dir, 'senka-check', (pid) => pid !== 222 && pid !== 666);
    assert.deepEqual(now.holders, [{ pid: 111, threads: 4, since: '2026-11-20T18:00:00.000Z', what: 'fast proof of senka: 80 test file(s)', merge: false }]);
    // In line order: the merge first.
    assert.deepEqual(now.waiting, [
      { pid: 555, threads: 8, since: '2026-11-20T18:02:03.000Z', merge: true },
      { pid: 444, threads: 2, since: '2026-11-20T18:02:03.000Z', merge: false },
    ]);
    assert.deepEqual(budgetNow(join(dir, 'nothing-here')), { holders: [], waiting: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a week of checks in numbers: how many waited and how long, how long they ran, and whether the limit held', () => {
  const now = Date.parse('2026-11-27T12:00:00.000Z');
  const day = (n: number): string => new Date(now - n * 86_400_000).toISOString();
  const lines = [
    // Too old to count.
    JSON.stringify({ kind: 'check', at: day(9), threads: 2, waited: 900, wall: 900, avgThreads: 2, peakMB: 9000 }),
    JSON.stringify({ kind: 'check', at: day(6), threads: 2, waited: 0, wall: 30, avgThreads: 1.1, peakMB: 300 }),
    JSON.stringify({ kind: 'check', at: day(5), threads: 4, waited: 40, wall: 200, avgThreads: 3.6, peakMB: 1200 }),
    JSON.stringify({ kind: 'check', at: day(4), threads: 4, waited: 400, wall: 600, avgThreads: 4.2, peakMB: 800 }),
    // The only way over the limit while capped: more processor than the threads held.
    JSON.stringify({ kind: 'check', at: day(3), threads: 2, waited: 1, wall: 60, avgThreads: 5.5, peakMB: 500 }),
    JSON.stringify({ kind: 'over-budget', at: day(2), waited: 600 }),
    JSON.stringify({ kind: 'timeout', at: day(1), threads: 8, waited: 1140, pid: 77 }),
    // An older caller that found no room and ran anyway: over the limit, not "did not run".
    JSON.stringify({ kind: 'timeout', at: day(1), threads: 8, waited: 600, pid: 88 }),
    JSON.stringify({ kind: 'over-budget', at: day(1), waited: 600, pid: 88 }),
    'not json',
    '',
  ];
  assert.deepEqual(checkStats(lines, now), {
    days: 7,
    checks: 4,
    waited: 2,
    waitMedianSec: 400,
    waitMaxSec: 400,
    waitTotalSec: 440,
    wallMedianSec: 200,
    wallP90Sec: 600,
    overBudget: 2,
    noRoom: 1,
    overCap: 1,
    peakMb: 1200,
  });
  assert.equal(checkStats([], now).checks, 0);
});

test('a computer that keeps refusing checks is named; busy, one hiccup, or a turned-off one is not', () => {
  const said = (worker: string, at: string, rest: object): string => JSON.stringify({ kind: 'worker', worker, at, ...rest });
  const no = { ok: false, busy: false, why: 'bundle rejected' };
  const workers = [{ id: 'a', name: 'A', label: 'Second', enabled: true }, { id: 'b', name: 'B', label: '', enabled: true }, { id: 'c', name: 'C', label: '', enabled: false }];
  const lines = [said('a', '1', no), said('a', '2', { ok: true }), said('a', '3', no), said('b', '3', no), said('a', '4', { ok: false, busy: true, why: 'busy' }), said('a', '5', no), said('c', '5', no), said('c', '6', no), 'not "worker" json'];
  assert.deepEqual(workerTrouble(lines, workers), [{ id: 'a', name: 'Second', since: '3', refused: 2, why: 'bundle rejected' }]);
  assert.deepEqual(workerTrouble([...lines, said('a', '7', { ok: true })], workers), [], 'it took a part again: over');
});

test('the list is the owner\'s: a found computer works only after it is turned on, and it is asked who it is first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-computers-'));
  try {
    let worker = '{"machine":"secondunit","busy":false,"tips":[]}';
    let reachable = true;
    const asked: string[] = [];
    const exec: Run = async (file, args) => {
      if (file.toLowerCase().includes('tailscale')) return { code: 0, out: JSON.stringify(STATUS), err: '' };
      if (file === gitBin()) return { code: 0, out: 'ovh-heavy\nkorisnik@100.64.0.20\n', err: '' };
      if (file === 'wsl.exe') return { code: 0, out: '', err: '' };
      // ssh <options> <target> <command>
      const command = args[args.length - 1] ?? '';
      asked.push(`${args[args.length - 2]} :: ${command.slice(0, 24)}`);
      if (!reachable) return { code: 255, out: '', err: 'ssh: connect to host 100.64.0.20 port 22: Connection timed out' };
      if (command.startsWith('powershell')) return { code: 0, out: '16\r\n32\r\n', err: '' };
      if (command.startsWith('curl.exe')) return { code: 0, out: worker, err: '' };
      // The Node a check would use there: the major this repository asks for (24), where the merge queue's judge keeps it.
      assert.match(command, /^wsl\.exe -e bash -lc "nproc; \/data\/tools\/node24\/bin\/node -v 2>\/dev\/null \|\| \/tmp\/node24\/bin\/node -v 2>\/dev\/null \|\| node -v"$/);
      return { code: 0, out: '16\nv24.21.0\n', err: '' };
    };
    const call = async (actor: string, method: string, body: Record<string, unknown> = {}): Promise<{ status: number; value: Record<string, unknown> }> => {
      let got: { status: number; value: Record<string, unknown> } | undefined;
      const handled = await computersRoute('/api/computers', { method } as IncomingMessage, {} as ServerResponse, actor, {
        root: here,
        people: [{ name: 'ana', hash: 'x' }],
        body: async () => body,
        json: (_r, status, value) => {
          got = { status, value: value as Record<string, unknown> };
          return undefined;
        },
        dir,
        exec,
        home: dir,
      });
      assert.equal(handled, true);
      assert.ok(got !== undefined);
      return got;
    };
    type View = { self: { cpuPercent: number; budgetThreads: number; threads: number }; computers: { id: string; name: string; enabled: boolean; ssh: string; cpuPercent: number; machine: string; threads: number; node: string }[]; checked?: { ok: boolean; why?: string } | null };
    const view = (v: Record<string, unknown>): View => v as unknown as View;

    // A colleague neither sees the computers nor changes them.
    assert.equal((await call('ana', 'GET')).status, 403);
    assert.equal((await call('ana', 'POST', { action: 'main', cpuPercent: 100 })).status, 403);

    // Found, with the owner's decisions as defaults: half of this computer, three quarters of another -- and nothing turned on.
    const first = view((await call('owner', 'GET')).value);
    assert.equal(first.self.cpuPercent, 50);
    assert.equal(first.self.budgetThreads, Math.max(1, Math.floor(first.self.threads / 2)));
    assert.deepEqual(first.computers.map((c) => `${c.name} ${c.enabled} ${c.cpuPercent}`), ['ovh false 75', 'SecondUnit false 75', 'ovh-heavy false 50']);
    assert.equal(first.computers[1]?.ssh, 'korisnik@100.64.0.20', 'the address the owner already uses for it');
    assert.match(first.computers[0]?.ssh ?? '', /^[^@]+@100\.9\.9\.9$/);
    assert.equal(readCheckSettings(dir).workers.length, 0, 'looking saves nothing');

    // This computer's share: a whole number from 10 to 100.
    assert.equal((await call('owner', 'POST', { action: 'main', cpuPercent: 5 })).status, 400);
    assert.equal(view((await call('owner', 'POST', { action: 'main', cpuPercent: 40 })).value).self.cpuPercent, 40);

    // A computer that does not answer is not turned on.
    reachable = false;
    const refused = await call('owner', 'POST', { action: 'worker', id: 'nSECOND', enabled: true, ssh: 'korisnik@100.64.0.20', cpuPercent: 75 });
    assert.equal(refused.status, 502);
    assert.match(String(refused.value['error']), /not turned on -- ssh to korisnik@100.64.0.20 failed/);
    assert.equal(readCheckSettings(dir).workers.length, 0);
    reachable = true;

    // Reachable, but nothing there takes checks: not turned on either. (No address given: the one the list shows.)
    worker = 'not json';
    asked.length = 0;
    assert.equal((await call('owner', 'POST', { action: 'worker', id: 'nSECOND', enabled: true })).status, 502);
    assert.match(asked[0] ?? '', /^korisnik@100.64.0.20 :: /);
    worker = '{"machine":"secondunit","busy":false,"tips":[]}';

    // Turned on: who it is, and what it has, is kept beside the owner's choices.
    const on = await call('owner', 'POST', { action: 'worker', id: 'nSECOND', enabled: true, ssh: 'korisnik@100.64.0.20', cpuPercent: 75, label: 'Second PC' });
    assert.equal(on.status, 200, JSON.stringify(on.value));
    const saved = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as { mainCpuPercent: number; workers: Record<string, unknown>[] };
    assert.equal(saved.mainCpuPercent, 40, 'the other settings are kept');
    assert.deepEqual(saved.workers.map((w) => [w['id'], w['name'], w['label'], w['ssh'], w['port'], w['machine'], w['threads'], w['memoryGb'], w['cpuPercent'], w['enabled'], w['roles'], w['node']]), [
      ['nSECOND', 'SecondUnit', 'Second PC', 'korisnik@100.64.0.20', 8080, 'secondunit', 16, 32, 75, true, ['checks'], 'v24.21.0'],
    ]);

    // An entry this list cannot read (edited by hand) is kept through a save, never dropped.
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ ...saved, workers: [...saved.workers, { name: 'by hand, no id', ssh: 'x@y' }] }), 'utf8');
    assert.equal((await call('owner', 'POST', { action: 'worker', id: 'nSECOND', enabled: true, label: 'Second PC' })).status, 200);
    const after = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as { workers: Record<string, unknown>[] };
    assert.deepEqual(after.workers.map((w) => w['name']), ['by hand, no id', 'SecondUnit']);

    // Another machine answering at that address is refused, and the saved one stays.
    worker = '{"machine":"impostor","busy":false,"tips":[]}';
    const other = await call('owner', 'POST', { action: 'check', id: 'nSECOND' });
    assert.equal(other.status, 409);
    assert.match(String(other.value['error']), /now calls itself "impostor", not "secondunit"/);
    assert.equal(readCheckSettings(dir).workers[0]?.machine, 'secondunit');
    worker = '{"machine":"secondunit","busy":true,"tips":[]}';

    // A check reports, and changes nothing the owner chose.
    const checked = view((await call('owner', 'POST', { action: 'check', id: 'nSECOND' })).value);
    assert.equal(checked.checked?.ok, true);
    assert.equal(checked.computers.find((c) => c.id === 'nSECOND')?.enabled, true);

    // Turned off without asking the computer anything.
    asked.length = 0;
    const off = view((await call('owner', 'POST', { action: 'worker', id: 'nSECOND', enabled: false })).value);
    assert.equal(off.computers.find((c) => c.id === 'nSECOND')?.enabled, false);
    assert.deepEqual(asked, []);

    // Never an option smuggled in as an address, never a computer Tailscale does not list.
    assert.equal((await call('owner', 'POST', { action: 'worker', id: 'nSECOND', ssh: '-oProxyCommand=calc', enabled: true })).status, 400);
    assert.equal((await call('owner', 'POST', { action: 'worker', id: 'nNOBODY', ssh: 'a@b', enabled: true })).status, 400);
    assert.equal((await call('owner', 'POST', { action: 'bogus' })).status, 400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the server is the hosts Tailscale does not list, its ports grouped into places', () => {
  const peers = parseTailscale(STATUS).peers;
  assert.deepEqual(serverHosts(['ovh-heavy', 'ovh-heavy:8082', 'korisnik@100.64.0.20', '-oProxyCommand=x'], peers, 8080), [{ id: 'server:ovh-heavy', ssh: 'ovh-heavy', ports: [8080, 8082] }]);
});

test('the Linux box memory is written into .wslconfig, every other line kept, and Windows keeps a reserve', () => {
  assert.equal(wslMemory(''), null);
  assert.equal(setWslMemory('', 24), '[wsl2]\r\nmemory=24GB\r\n');
  const before = '[wsl2]\r\nprocessors=8\r\nmemory=8GB\r\n\r\n[experimental]\r\nautoMemoryReclaim=gradual\r\n';
  const after = setWslMemory(before, 16);
  assert.equal(wslMemory(after), 16);
  assert.match(after, /processors=8/);
  assert.match(after, /\[experimental\]\r\nautoMemoryReclaim=gradual/);
  assert.equal(wslMemory('[experimental]\nmemory=4GB\n'), null, 'only the [wsl2] section counts');
  assert.equal(wslMemory(setWslMemory('[boot]\nsystemd=true\n', 12)), 12);
  assert.deepEqual(wslMemoryBudget(64 * 2 ** 30), { totalGb: 64, reserveGb: 16, offeredGb: 48 });
  assert.deepEqual(wslMemoryBudget(63.9 * 2 ** 30), { totalGb: 63, reserveGb: 16, offeredGb: 47 });
  assert.deepEqual(wslMemoryBudget(16 * 2 ** 30), { totalGb: 16, reserveGb: 8, offeredGb: 8 });
  assert.deepEqual(wslMemoryBudget(8 * 2 ** 30), { totalGb: 8, reserveGb: 8, offeredGb: 0 });
});

test('the server takes session checks only within its places, and the Linux box memory is saved through Settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-computers-'));
  try {
    const asked: string[] = [];
    const exec: Run = async (file, args) => {
      if (file.toLowerCase().includes('tailscale')) return { code: 0, out: JSON.stringify(STATUS), err: '' };
      if (file === gitBin()) return { code: 0, out: 'ovh-heavy\novh-heavy:8082\n', err: '' };
      if (file === 'wsl.exe') return { code: 0, out: 'd\0o\0c\0k\0e\0r\0-\0d\0e\0s\0k\0t\0o\0p\0\r\0\n\0U\0b\0u\0n\0t\0u\0\r\0\n\0', err: '' };
      const command = args[args.length - 1] ?? '';
      asked.push(`${args[args.length - 2]} :: ${command}`);
      if (command.includes('; echo; ')) return { code: 0, out: '{"machine":"ovh-heavy","busy":true}\n{"machine":"ovh-heavy-2","busy":false}\n', err: '' };
      if (command.startsWith('nproc; free')) return { code: 0, out: '16\n62\n', err: '' };
      if (command.startsWith('curl ')) return { code: 0, out: '{"machine":"ovh-heavy","busy":false}', err: '' };
      return { code: 0, out: '16\nv24.21.0\n', err: '' };
    };
    const call = async (method: string, body: Record<string, unknown> = {}): Promise<{ status: number; value: Record<string, unknown> }> => {
      let got: { status: number; value: Record<string, unknown> } | undefined;
      await computersRoute('/api/computers', { method } as IncomingMessage, {} as ServerResponse, 'owner', {
        root: here,
        people: [],
        body: async () => body,
        json: (_r, status, value) => {
          got = { status, value: value as Record<string, unknown> };
          return undefined;
        },
        dir,
        exec,
        home: dir,
      });
      assert.ok(got !== undefined);
      return got;
    };
    type Entry = { id: string; kind: string; enabled: boolean; maxChecks: number; maxChecksLimit: number; cpuPercent: number; reach: { ok: boolean; busy: number } | null };
    const list = (v: Record<string, unknown>): Entry[] => v['computers'] as Entry[];
    const first = await call('GET');
    const server = list(first.value).find((c) => c.kind === 'server');
    assert.deepEqual([server?.id, server?.enabled, server?.maxChecks, server?.maxChecksLimit, server?.cpuPercent, server?.reach], ['server:ovh-heavy', false, 2, 2, 50, null], "the owner's defaults: 2 at once, 50%");
    assert.equal(list(first.value).find((c) => c.kind === 'linux-box')?.enabled, false, 'an installed box is listed, not turned on');
    assert.deepEqual(asked, [], 'a turned-off computer is never contacted');

    // More places than the server has workers: refused.
    assert.equal((await call('POST', { action: 'worker', id: 'server:ovh-heavy', enabled: true, maxChecks: 3 })).status, 400);
    const on = await call('POST', { action: 'worker', id: 'server:ovh-heavy', enabled: true, maxChecks: 2, cpuPercent: 50 });
    assert.equal(on.status, 200, JSON.stringify(on.value));
    const w = readCheckSettings(dir).workers.find((x) => x.id === 'server:ovh-heavy');
    assert.deepEqual([w?.kind, w?.ssh, w?.ports, w?.machines, w?.maxChecks, w?.cpuPercent, w?.roles, w?.threads], ['server', 'ovh-heavy', [8080, 8082], ['ovh-heavy', 'ovh-heavy-2'], 2, 50, ['session-checks'], 16]);
    const seen = list(on.value).find((c) => c.id === 'server:ovh-heavy');
    assert.deepEqual([seen?.reach?.ok, seen?.reach?.busy], [true, 1]);

    // The Linux box: within what the system offers, kept beside the rest of .wslconfig.
    const totalBytes = totalmem();
    const { totalGb, reserveGb, offeredGb } = wslMemoryBudget(totalBytes);
    const { linuxBox } = first.value;
    assert.deepEqual(linuxBox, {
      installed: true, distro: 'Ubuntu', memoryGb: null, totalGb, reserveGb, offeredGb, pending: false,
      note: 'The memory limit is for all of WSL on this PC -- Docker Desktop runs in the same space.',
    });
    await writeFile(join(dir, '.wslconfig'), '[wsl2]\r\nprocessors=8\r\n', 'utf8');
    assert.equal((await call('POST', { action: 'linuxBox', memoryGb: offeredGb + 1 })).status, 400);
    assert.equal((await call('POST', { action: 'linuxBox', memoryGb: 1 })).status, 400);
    if (offeredGb === 0) return;
    const box = await call('POST', { action: 'linuxBox', memoryGb: offeredGb });
    assert.equal(box.status, 200);
    const config = await readFile(join(dir, '.wslconfig'), 'utf8');
    assert.equal(config, `[wsl2]\r\nmemory=${offeredGb}GB\r\nprocessors=8\r\n`);
    const lb = box.value['linuxBox'] as { memoryGb: number; pending: boolean; installed: boolean; distro: string };
    assert.deepEqual([lb.memoryGb, lb.pending, lb.installed, lb.distro], [offeredGb, true, true, 'Ubuntu']);
    console.log(JSON.stringify({ totalBytes, totalGb, reserveGb, offeredGb, memoryGb: wslMemory(config) }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a silent worker on a Windows PC: a lost connection, a stopped Linux (WSL) and a silent worker are told apart', async () => {
  // What came back from the owner's second PC on 2026-11-30: ssh worked, curl found nothing on 8080, WSL was Stopped.
  const pc = (id: string, curl: { code: number; out: string; err: string }, wsl: { code: number; out: string; err: string }) => {
    const asked: string[] = [];
    const exec: Run = async (_file, args) => {
      const command = args[args.length - 1] ?? '';
      asked.push(command);
      return command === 'wsl.exe -l -v' ? wsl : curl;
    };
    return { asked, go: () => reach({ id, kind: 'pc', ssh: 'korisnik@100.64.0.20', os: 'windows', port: 8080, ports: [] }, exec) };
  };
  const silentCurl = { code: 1, out: '', err: 'Command failed: ssh ...' };
  const stopped = { code: 0, out: '  NAME STATE VERSION\r\n* Ubuntu-24.04 Stopped 2\r\n'.split('').join('\0'), err: '' };
  const running = { code: 0, out: '* Ubuntu-24.04 Running 2\r\n', err: '' };

  const off = pc('pc:wsl-off', silentCurl, stopped);
  const v = await off.go();
  assert.equal(v.ok, false);
  assert.equal(v.why, 'korisnik@100.64.0.20 answers, but its Linux (WSL) is turned off -- the worker on port 8080 runs inside it');

  const crashed = await pc('pc:wsl-on', silentCurl, running).go();
  assert.match(crashed.why, /^the worker on port 8080 did not answer -- the computer is reachable/);

  const lost = pc('pc:lost', { code: 255, out: '', err: 'ssh: connect to host 100.64.0.20 port 22: Connection timed out' }, stopped);
  assert.equal((await lost.go()).why, 'cannot reach korisnik@100.64.0.20 -- the connection failed: ssh: connect to host 100.64.0.20 port 22: Connection timed out');
  assert.equal(lost.asked.length, 1, 'an unreachable computer is never asked about its Linux');

  const late = await pc('pc:late', { code: TIMED_OUT, out: '', err: 'Command failed: ssh ...' }, stopped).go();
  assert.match(late.why, /^cannot reach korisnik@100\.64\.0\.20 -- the connection failed/, 'no answer in time is not a stopped Linux');

  const unmeasured = await pc('pc:no-wsl', silentCurl, { code: 255, out: '', err: 'Connection reset' }).go();
  assert.match(unmeasured.why, /^the worker on port 8080 did not answer/, 'Linux is called off only when that was measured');
});
