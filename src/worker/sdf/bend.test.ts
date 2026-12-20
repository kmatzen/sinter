import { describe, expect, it } from 'vitest';
import { computeBounds } from './bounds';
import { evaluateSDF } from './evaluate';
import { evaluateInterval } from './interval';
import type { SDFNode, Vec3 } from './types';

type Bend = Extract<SDFNode, { kind: 'bend' }>;
const sphere: Bend = {
  kind: 'bend', axis: 'y', direction: 'x', angle: -60, origin: 10, extent: 20,
  child: { kind: 'sphere', radius: 1 },
};

function checkClearance(tree: SDFNode, p: Vec3, inside: Vec3) {
  const clearance = evaluateSDF(tree, p);
  expect(clearance).toBeGreaterThan(0);
  expect(evaluateSDF(tree, inside)).toBeLessThan(0);
  expect(clearance).toBeLessThanOrEqual(Math.hypot(...p.map((v, i) => v - inside[i])));
}

function checkInterval(tree: SDFNode, min: Vec3, max: Vec3) {
  const range = evaluateInterval(tree, { min, max });
  const center = min.map((v, i) => (v + max[i]) / 2) as Vec3;
  for (const p of [min, center, max]) {
    const f = evaluateSDF(tree, p);
    expect(range.lo).toBeLessThanOrEqual(f + 1e-10);
    expect(range.hi).toBeGreaterThanOrEqual(f - 1e-10);
  }
}

describe('bend clearance', () => {
  it('cannot step across the sphere from behind the bend center', () => {
    checkClearance(sphere, [-35, 1, 0], [-2.5, 0, 0]);
  });

  it('limits steps across the inside of an arc before reaching the center', () => {
    // Radius 10. The sphere is at +1 radian and the query at -1 radian,
    // halfway to the center. Their chord is shorter than the inverse arc.
    const tree: Bend = { ...sphere, angle: 120, extent: 20 * Math.PI / 3, origin: -10 };
    const inside: Vec3 = [10 - 10 * Math.cos(1), -10 + 10 * Math.sin(1), 0];
    const p: Vec3 = [10 - 5 * Math.cos(1), -10 - 5 * Math.sin(1), 0];
    checkClearance(tree, p, inside);
    checkInterval(tree, [p[0] - 1, p[1] - 1, -1], [p[0] + 1, p[1] + 1, 1]);
  });

  it('preserves clearance through an anisotropically scaled capsule', () => {
    // Shrunk from fast-check seed 1338128661, sample 29, point seed 19.
    const tree: SDFNode = {
      kind: 'transform', tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0,
      sx: 0.10000000000000002, sy: 1.2564029804590298, sz: 2.2878569559156356,
      child: {
        ...sphere, angle: -58.3554585911333, origin: 9.999999999999973,
        child: { kind: 'capsule', radius: 1.0947233538297898, height: 1 },
      },
    };
    const p: Vec3 = [-3.498924586670279, 1.7937017277480862, 0.6871613254208775];
    // Use a strictly interior witness instead of the original probe on the surface.
    checkClearance(tree, p, [-0.25, 0, 0]);
    checkInterval(tree, [p[0] - 1e-6, p[1], p[2]], [p[0] + 1e-6, p[1], p[2]]);
  });

  it('encloses the field across the overlapping tangents and at the bend center', () => {
    const radius = 60 / Math.PI;
    for (const sign of [-1, 1]) {
      const tree: Bend = { ...sphere, angle: sign * 60 };
      for (const [x, y] of [[sign * (radius + 9 * Math.sqrt(3)), 1], [sign * radius, 10]]) {
        const min: Vec3 = [x - 1e-6, y, 0], max: Vec3 = [x + 1e-6, y, 0];
        checkInterval(tree, min, max);
        expect(Math.abs(evaluateSDF(tree, max) - evaluateSDF(tree, min))).toBeLessThanOrEqual(2e-6 + 1e-10);
      }
    }
  });

  it('keeps both rigid tails of a steep bend in every orientation', () => {
    // The sphere lies 20 mm past the end of the arc. At 150° both tangent
    // half-spaces overlap there. Project the center forward independently.
    const theta = 75 * Math.PI / 180;
    const radius = 10 / theta;
    const axes = ['x', 'y', 'z'] as const;
    for (const axis of axes) for (const direction of axes) {
      if (axis === direction) continue;
      const i = axes.indexOf(axis), j = axes.indexOf(direction);
      for (const sign of [-1, 1]) for (const tail of [-1, 1]) {
        const tree: Bend = { ...sphere, axis, direction, angle: sign * 150, origin: -tail * 30 };
        const center: Vec3 = [0, 0, 0];
        center[i] = tree.origin + tail * (radius * Math.sin(theta) + 20 * Math.cos(theta));
        center[j] = sign * (radius * (1 - Math.cos(theta)) + 20 * Math.sin(theta));
        const outside: Vec3 = [...center];
        outside[3 - i - j] = 1.1;
        const bb = computeBounds(tree);
        for (const k of [i, j]) {
          expect(bb.min[k]).toBeLessThanOrEqual(center[k] - 1 + 1e-10);
          expect(bb.max[k]).toBeGreaterThanOrEqual(center[k] + 1 - 1e-10);
          // The rigid tail fits in a rotated 2 mm square.
          expect(bb.max[k] - bb.min[k]).toBeLessThanOrEqual(2 * Math.SQRT2 + 1e-10);
        }
        checkClearance(tree, outside, center);
        checkInterval(tree, center, outside);
      }
    }
  });

  it('keeps an outer offset bounded along the unaffected axis', () => {
    const offset: SDFNode = { kind: 'offset', distance: 40, child: sphere };
    const bounds = computeBounds(offset);
    expect(evaluateSDF(offset, [-60 / Math.PI, 10, bounds.max[2] + 1])).toBeGreaterThan(0);
  });
});
