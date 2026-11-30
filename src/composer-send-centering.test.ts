/**
 * Centering the mask box does not center an off-centre drawing inside it.
 * Like composer-menus.test.ts, this checks the real stylesheet without a DOM
 * harness. It checks geometric centering, not subjective optical balance.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('the send arrow drawing is centered inside its mask viewport on both axes', async () => {
  const css = await readFile(new URL('../web/app.css', import.meta.url), 'utf8');
  const token = css.match(/--fo-glyph-send:\s*url\("data:image\/svg\+xml,([^"]+)"\)/);
  assert.ok(token, 'the send mask must exist');
  const svg = decodeURIComponent(token[1]!);
  const viewBox = svg.match(/\bviewBox=['"]([^'"]+)['"]/);
  assert.ok(viewBox, 'the arrow must declare its viewport');
  const viewport = viewBox[1]!.trim().split(/[\s,]+/).map(Number);
  assert.equal(viewport.length, 4);
  assert.ok(viewport.every(Number.isFinite));
  const [left, top, width, height] = viewport as [number, number, number, number];
  assert.ok(width > 0 && height > 0);

  // Absolute straight segments with round caps and joins: the painted bounds
  // extend equally by half the stroke width, so the endpoint extrema share the
  // ink's centre. Unsupported geometry is rejected rather than mismeasured.
  assert.doesNotMatch(svg, /\btransform\s*=|<(?:use|rect|circle|ellipse|polygon|polyline)\b/);
  assert.match(svg, /stroke-linecap=['"]round['"]/);
  assert.match(svg, /stroke-linejoin=['"]round['"]/);
  const points: [number, number][] = [];
  const paths = [...svg.matchAll(/<path\b[^>]*\bd=['"]([^'"]+)['"]/g)];
  assert.ok(paths.length > 0, 'the arrow must contain a drawing');
  for (const path of paths) {
    const data = path[1]!;
    assert.match(data, /^\s*M/, 'each path starts with an absolute move');
    assert.doesNotMatch(data, /[A-KN-Za-z]/, 'only absolute M/L segments are supported');
    const coordinates = data.replace(/[ML]/g, ' ').trim().split(/[\s,]+/).map(Number);
    assert.ok(coordinates.length >= 4 && coordinates.length % 2 === 0);
    assert.ok(coordinates.every(Number.isFinite));
    for (let i = 0; i < coordinates.length; i += 2) {
      points.push([coordinates[i]!, coordinates[i + 1]!]);
    }
  }

  for (const [axis, origin, extent] of [[0, left, width], [1, top, height]] as const) {
    const values = points.map((point) => point[axis]);
    const inkCenter = (Math.min(...values) + Math.max(...values)) / 2;
    const viewportCenter = origin + extent / 2;
    assert.ok(
      Math.abs(inkCenter - viewportCenter) < 0.01,
      `${axis === 0 ? 'horizontal' : 'vertical'} arrow centre is ${inkCenter}, ` +
        `but the mask centre is ${viewportCenter}; centering the mask box leaves the arrow displaced`,
    );
  }
});
