/**
 * Hidden metadata never leaves with a picture (strip-meta.ts). The fixtures are
 * real files written by Pillow with EXIF Make "Apple", Model "iPhone 15 Pro",
 * DateTime/DateTimeOriginal "2026:11:18 10:11:12" and a GPS position.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sniffMedia, stripMetadata } from './strip-meta.ts';

const FIXTURES: Record<string, string> = {
  'jpg': '/9j/4AAQSkZJRgABAQAAAQABAAD/4QEGRXhpZgAATU0AKgAAAAgABQEPAAIAAAAGAAAASgEQAAIAAAAOAAAAUAEyAAIAAAAUAAAAXodpAAQAAAABAAAAcoglAAQAAAABAAAAmAAAAABBcHBsZQBpUGhvbmUgMTUgUHJvADIwMjY6MTE6MTggMTA6MTE6MTIAAAGQAwACAAAAFAAAAIQAAAAAMjAyNjoxMToxOCAxMDoxMToxMgAABAABAAIAAAACTgAAAAACAAUAAAADAAAAzgADAAIAAAACRQAAAAAEAAUAAAADAAAA5gAAAAAAAAAsAAAAAQAAADEAAAABAAAAAQAAAAEAAAAUAAAAAQAAABsAAAABAAAAAgAAAAH/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDwKiiivzI/uM//2Q==',
  'png': 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAA/mVYSWZNTQAqAAAACAAFAQ8AAgAAAAYAAABKARAAAgAAAA4AAABQATIAAgAAABQAAABeh2kABAAAAAEAAAByiCUABAAAAAEAAACYAAAAAEFwcGxlAGlQaG9uZSAxNSBQcm8AMjAyNjoxMToxOCAxMDoxMToxMgAAAZADAAIAAAAUAAAAhAAAAAAyMDI2OjExOjE4IDEwOjExOjEyAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAADOAAMAAgAAAAJFAAAAAAQABQAAAAMAAADmAAAAAAAAACwAAAABAAAAMQAAAAEAAAABAAAAAQAAABQAAAABAAAAGwAAAAEAAAACAAAAAewebUAAAAAUSURBVHicYzwhJ8eADTBhFR20EgDQygEUPmOomQAAAABJRU5ErkJggg==',
  'webp': 'UklGRlIBAABXRUJQVlA4WAoAAAAIAAAABwAABwAAVlA4IC4AAACwAQCdASoIAAgAAUAmJaACdLoABDAAAP7x3I/4DdfFtMv/vYL/3YL/3YL/WwAARVhJRv4AAABNTQAqAAAACAAFAQ8AAgAAAAYAAABKARAAAgAAAA4AAABQATIAAgAAABQAAABeh2kABAAAAAEAAAByiCUABAAAAAEAAACYAAAAAEFwcGxlAGlQaG9uZSAxNSBQcm8AMjAyNjoxMToxOCAxMDoxMToxMgAAAZADAAIAAAAUAAAAhAAAAAAyMDI2OjExOjE4IDEwOjExOjEyAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAADOAAMAAgAAAAJFAAAAAAQABQAAAAMAAADmAAAAAAAAACwAAAABAAAAMQAAAAEAAAABAAAAAQAAABQAAAABAAAAGwAAAAEAAAACAAAAAQ==',
};

const SECRETS = ['Apple', 'iPhone', '2026:11:18'];
const leaks = (b: Buffer): string[] => SECRETS.filter((s) => b.includes(Buffer.from(s, 'latin1')));

for (const [ext, mime] of [['jpg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']] as const) {
  test(`${ext}: GPS, phone and capture time are gone, the picture stays`, async () => {
    const before = Buffer.from(FIXTURES[ext] ?? '', 'base64');
    assert.deepEqual(leaks(before), SECRETS, 'the fixture carries the metadata it tests');
    const after = await stripMetadata(before);
    assert.equal(after.mime, mime);
    assert.deepEqual(leaks(after.bytes), []);
    assert.equal(sniffMedia(after.bytes), mime);
    assert.ok(after.bytes.length > 40 && after.bytes.length < before.length);
  });
}

test('a GIF loses its comment, keeps its frames', async () => {
  const gif = Buffer.concat([
    Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0, 0, 0]),
    Buffer.from([0x21, 0xfe, 5]), Buffer.from('Apple', 'latin1'), Buffer.from([0]),
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0, 0x3b]),
  ]);
  const out = await stripMetadata(gif);
  assert.deepEqual(leaks(out.bytes), []);
  assert.equal(out.bytes.length, gif.length - 9);
  assert.equal(out.bytes.at(-1), 0x3b);
});

test('a JPEG with a clip appended after its end marker sends only the picture', async () => {
  const jpg = Buffer.from(FIXTURES['jpg'] ?? '', 'base64');
  const out = await stripMetadata(Buffer.concat([jpg, Buffer.from('ftypmp42 Apple trailer', 'latin1')]));
  assert.deepEqual(leaks(out.bytes), []);
  assert.deepEqual([...out.bytes.subarray(-2)], [0xff, 0xd9]);
});

test('anything that cannot be parsed is refused, never sent as it was', async () => {
  await assert.rejects(stripMetadata(Buffer.from('not an image at all')), /cannot strip metadata/);
  const jpg = Buffer.from(FIXTURES['jpg'] ?? '', 'base64');
  await assert.rejects(stripMetadata(jpg.subarray(0, 300)), /cannot strip metadata/);
  // A name says nothing: the type is read from the bytes.
  assert.equal(sniffMedia(Buffer.from(FIXTURES['png'] ?? '', 'base64')), 'image/png');
});

test('a clip loses its device tag through ffmpeg', async (t) => {
  if (spawnSync(process.env['SENKA_FFMPEG'] ?? 'ffmpeg', ['-version']).status !== 0) return t.skip('ffmpeg is not installed here');
  const clip = Buffer.from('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', 'base64');
  assert.ok(clip.includes('iPhone'), 'the fixture carries a phone model');
  const out = await stripMetadata(clip);
  assert.equal(out.mime, 'video/mp4');
  assert.ok(!out.bytes.includes('iPhone'));
  assert.equal(sniffMedia(out.bytes), 'video/mp4');
});
