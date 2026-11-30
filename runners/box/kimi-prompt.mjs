import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [, , launcher, promptFile] = process.argv;
const entry = realpathSync(launcher);
const prompt = readFileSync(promptFile, 'utf8');

// Kimi Code's Node CLI parses process.argv on import. Keep the brief in
// memory so the OS never has to pass it as a single process argument.
process.argv = [process.execPath, entry, '-p', prompt, '--output-format', 'stream-json'];
await import(pathToFileURL(entry).href);
