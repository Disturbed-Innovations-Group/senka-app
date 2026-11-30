// Docker stopped: the box must fail loudly and nothing may run outside it.
const { boxDelegateRun } = await import(new URL('../src/box-runner.ts', import.meta.url).href);
const cred = { vendor: 'claude', secrets: { ANTHROPIC_AUTH_TOKEN: 'x' }, vars: {}, allow: ['api.kimi.com'], label: 'down-check' };
const t0 = Date.now();
const d = await boxDelegateRun({ credential: cred, stateDir: process.env.TEMP + '/senka-box-down' })({ ctx: { workDir: process.cwd() }, task: 't', system: 's' });
console.log(JSON.stringify({ ok: d.ok, report: d.report, ms: Date.now() - t0 }));
process.exit(d.ok === false && /Docker is not answering/.test(d.report) ? 0 : 1);
