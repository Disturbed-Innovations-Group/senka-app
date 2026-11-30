// Live probe through SENKA'S Kimi provider (withKimiCli -> kimiLiveStep): a
// picture read from a file on disk rides in the conversation, and Kimi -- in
// its own CLI, not a plain API call -- must say what is on it. Key by
// reference: secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node --experimental-strip-types scripts/probe-kimi-media-senka.mjs <image> [model]
// Prints no secret.
import { readFile } from 'node:fs/promises';

process.env.SENKA_REAL_CLI = '1';
const { KNOWN_PROVIDERS, createProvider } = await import('../src/providers.ts');

const [file, model = 'kimi-for-coding-highspeed'] = process.argv.slice(2);
const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi');
const p = createProvider(kimi).at({ model, effort: 'low' });
const mime = file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
const base64 = (await readFile(file)).toString('base64');
const said = [];
const log = console.log;
console.log = (...a) => { said.push(a.join(' ')); log(...a); };
const t0 = Date.now();
const t = await p.send(
  [{ role: 'user', content: 'Describe exactly what is in the attached image: colours, shapes, any text. Answer in one or two sentences.', images: [{ mime, base64 }] }],
  [{ name: 'ping', description: 'Unused.', parameters: { type: 'object', properties: {} } }],
  'You are a worker inside Senka. Answer briefly, in English.',
);
console.log = log;
console.log(`model=${t.model} secs=${((Date.now() - t0) / 1000).toFixed(1)} plainApiFallback=${said.some((l) => l.includes('plain API call'))}`);
console.log('ANSWER:', t.text);
process.exit(0);
