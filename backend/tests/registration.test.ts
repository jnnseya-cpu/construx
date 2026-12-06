import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fitProjective, fitSimilarity, hullArea, judgeRegistration, project, spread, type RegistrationPoint } from '../src/domain/sitequality/registration.ts';

/**
 * Registering a photograph to its drawing by geometry. Known transformations
 * are applied to known points; the fit has to recover them, measure what is
 * left over, and say exactly why a registration does not hold.
 */

const photo = { width: 4000, height: 3000 };
const grid = [
  { x: 400, y: 300 }, { x: 3600, y: 350 }, { x: 3500, y: 2700 }, { x: 500, y: 2650 }, { x: 2000, y: 1500 }, { x: 1200, y: 900 }, { x: 2900, y: 2100 },
];
const points = (map: (p: { x: number; y: number }) => { x: number; y: number }, count = grid.length): RegistrationPoint[] =>
  grid.slice(0, count).map((p, i) => ({ id: `P${i + 1}`, photo: p, drawing: map(p) }));
// A square-on photograph: a third of the size, turned 12°, shifted.
const angle = (12 * Math.PI) / 180;
const similar = (p: { x: number; y: number }) => ({ x: (Math.cos(angle) * p.x - Math.sin(angle) * p.y) / 3 + 800, y: (Math.sin(angle) * p.x + Math.cos(angle) * p.y) / 3 + 200 });
// A photograph taken at an angle: a true perspective view of the drawing.
const H = [0.31, 0.04, 120, -0.02, 0.36, 90, 0.00004, 0.00009, 1];
const oblique = (p: { x: number; y: number }) => project(H, p);
const metresPerPixel = 0.005; // 1:100 at 200 pixels to the metre... 5 mm per drawing pixel

describe('the fit', () => {
  it('recovers a similarity exactly from three points', () => {
    const fitted = fitSimilarity(grid.slice(0, 3), grid.slice(0, 3).map(similar));
    for (const p of grid) {
      const got = project(fitted, p);
      const want = similar(p);
      assert.ok(Math.hypot(got.x - want.x, got.y - want.y) < 1e-6, 'every point, not only the three fitted');
    }
  });

  it('recovers a perspective view exactly from five points, where a similarity cannot', () => {
    const fitted = fitProjective(grid.slice(0, 5), grid.slice(0, 5).map(oblique));
    for (const p of grid) {
      const got = project(fitted, p);
      const want = oblique(p);
      assert.ok(Math.hypot(got.x - want.x, got.y - want.y) < 1e-6);
    }
    const flat = fitSimilarity(grid, grid.map(oblique));
    const worst = Math.max(...grid.map((p) => Math.hypot(project(flat, p).x - oblique(p).x, project(flat, p).y - oblique(p).y)));
    assert.ok(worst > 20, `a square-on fit of an angled photograph misses by ${worst.toFixed(1)} pixels`);
  });

  it('measures spread and coverage from the points themselves', () => {
    assert.ok(spread(grid) > 0.5);
    assert.ok(spread([{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 200.5 }]) < 0.01, 'a line');
    assert.equal(hullArea([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 5, y: 5 }]), 100, 'the inside point adds nothing');
  });
});

describe('whether a registration holds', () => {
  it('holds for a square-on photograph and for an angled one, each by its own model', () => {
    const square = judgeRegistration(points(similar, 4), photo, metresPerPixel, 0.01);
    assert.equal(square.model, 'SIMILARITY');
    assert.equal(square.holds, true, square.reasons.join(' '));
    assert.ok(square.rmsM < 1e-6);
    const angled = judgeRegistration(points(oblique), photo, metresPerPixel, 0.01);
    assert.equal(angled.model, 'PROJECTIVE');
    assert.equal(angled.holds, true, angled.reasons.join(' '));
    assert.ok(angled.coveragePercent > 60);
  });

  it('does not hold when one point is marked in the wrong place, and says by how much', () => {
    const marked = points(oblique);
    marked[2] = { ...marked[2]!, drawing: { x: marked[2]!.drawing.x + 40, y: marked[2]!.drawing.y - 25 } };
    const judged = judgeRegistration(marked, photo, metresPerPixel, 0.01);
    assert.equal(judged.holds, false);
    assert.match(judged.reasons.join(' '), /miss their drawing positions by 0\.\d+ m .*±0\.01 m/);
    assert.ok(judged.residuals[2]! > judged.residuals[0]!, 'the misplaced point carries the largest residual');
    // The same points hold to a looser tolerance: it is the claim that decides.
    assert.equal(judgeRegistration(marked, photo, metresPerPixel, 1).holds, true);
  });

  it('refuses points in a line, a mirror image, and points bunched in a corner', () => {
    const line = [0, 1, 2, 3].map((i) => ({ id: `L${i}`, photo: { x: 500 + i * 800, y: 500 + i * 600 }, drawing: similar({ x: 500 + i * 800, y: 500 + i * 600 }) }));
    assert.match(judgeRegistration(line, photo, metresPerPixel, 0.01).reasons.join(' '), /in a line/);
    const mirrored = points((p) => similar({ x: photo.width - p.x, y: p.y }), 4);
    assert.match(judgeRegistration(mirrored, photo, metresPerPixel, 0.01).reasons.join(' '), /mirror image/);
    const mirroredAngled = points((p) => oblique({ x: photo.width - p.x, y: p.y }));
    assert.equal(judgeRegistration(mirroredAngled, photo, metresPerPixel, 0.01).holds, false);
    const corner = [{ x: 100, y: 100 }, { x: 600, y: 120 }, { x: 580, y: 500 }, { x: 120, y: 520 }].map((p, i) => ({ id: `C${i}`, photo: p, drawing: similar(p) }));
    assert.match(judgeRegistration(corner, photo, metresPerPixel, 0.01).reasons.join(' '), /enclose 1\.\d% of the photograph/);
  });
});

describe('laying the photograph on the drawing in the browser', () => {
  it('applies the server’s matrix through CSS matrix3d to exactly where the server puts each point', async () => {
    const { overlayTransform, projectPoint, toImagePixels } = await import('../../frontend/lib/overlay.js');
    const fitted = fitProjective(grid.slice(0, 5), grid.slice(0, 5).map(oblique));
    const scale = 0.37;
    const columns = overlayTransform(fitted, scale).replace(/^matrix3d\(|\)$/g, '').split(',').map(Number);
    // CSS applies the 4 × 4 matrix (listed column by column) to (x, y, 0, 1), then divides by w.
    const css = (p: { x: number; y: number }) => {
      const at = (row: number, column: number) => columns[column * 4 + row]!;
      const x = at(0, 0) * p.x + at(0, 1) * p.y + at(0, 3);
      const y = at(1, 0) * p.x + at(1, 1) * p.y + at(1, 3);
      const w = at(3, 0) * p.x + at(3, 1) * p.y + at(3, 3);
      return { x: x / w, y: y / w };
    };
    for (const p of [...grid, { x: 0, y: 0 }, { x: photo.width, y: photo.height }]) {
      const server = project(fitted, p);
      const browser = css(p);
      assert.ok(Math.hypot(browser.x - server.x * scale, browser.y - server.y * scale) < 1e-6, `point ${p.x},${p.y}`);
      const same = projectPoint(fitted, p);
      assert.ok(Math.hypot(same.x - server.x, same.y - server.y) < 1e-9, 'the browser projects a note as the server does');
    }
    // A click at the middle of an image shown at 400 × 300 is the middle of the 4000 × 3000 file.
    assert.deepEqual(toImagePixels(250, 200, { left: 50, top: 50, width: 400, height: 300 }, 4000, 3000), { x: 2000, y: 1500 });
  });
});
