import { describe, expect, it } from 'vitest';
import { generateSDFFunction } from './codegen';
import { evaluateSDF } from './evaluate';
import { evaluateInterval } from './interval';
import { circularWindow, linearWindow } from './patternWindow';
import { expandPatterns } from './testTrees';
import { markSDFSource, type SDFNode, type Vec3 } from './types';

const box: SDFNode = { kind: 'box', size: [2, 2, 2] };
const moved: Extract<SDFNode, { kind: 'transform' }> = {
  kind: 'transform', child: box, tx: 16, ty: 0, tz: 0,
  rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
};

describe('pattern field minima', () => {
  it.each(['x', 'y', 'z'])('checks the far side of an anisotropic ring around %s', (axis) => {
    const child = axis === 'x' ? { ...moved, tx: 0, ty: 16, sy: 10 } : { ...moved, sx: 10 };
    const node: SDFNode = {
      kind: 'circularPattern', child, count: 9,
      axis: axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : [0, 0, 1],
    };
    // At the gap between two arms the opposite arm is spatially farthest
    // away, but its long axis points straight at the query.
    const p: Vec3 = axis === 'x' ? [0, -25, 0] : [-25, 0, 0];
    const d = evaluateSDF(node, p);
    expect(d).toBeCloseTo(3.1, 12);
    expect(d).toBeCloseTo(evaluateSDF(expandPatterns(node), p), 12);
    expect(evaluateInterval(node, { min: p, max: p }).hi).toBeCloseTo(d, 12);
    const shader = generateSDFFunction(node, { hotSourceIds: [] }).glsl;
    expect(shader).toMatch(/ci_d\d+ < 9;/);
    expect(shader).not.toContain('atan(');
  });

  it('checks distant instances of an ellipsoid in a diagonal linear pattern', () => {
    const node: SDFNode = {
      kind: 'linearPattern', axis: [1, 1, 0], count: 17, spacing: 10,
      child: { kind: 'ellipsoid', size: [2, 20, 2] },
    };
    const p: Vec3 = [0, 100, 0];
    expect(evaluateSDF(node, p)).toBe(9);
    expect(evaluateInterval(node, { min: p, max: p })).toEqual({ lo: 9, hi: 9 });
    expect(generateSDFFunction(node).glsl).toMatch(/lj_d\d+ < 17;/);
  });

  it('retains small search windows for distant copies of exact primitives', () => {
    const ring: SDFNode = { kind: 'circularPattern', axis: [0, 0, 1], child: moved, count: 40 };
    const row: SDFNode = { ...ring, kind: 'linearPattern', spacing: 5 };
    expect(circularWindow(ring).width).toBe(4);
    expect(linearWindow(row).width).toBe(4);
    expect(generateSDFFunction(ring, { hotSourceIds: [] }).glsl).toMatch(/ci_d\d+ < 4;/);
    const expanded = expandPatterns(ring);
    for (const p of [[0, 0, 0], [-16, -0.1, 1], [-16, 0.1, 1], [0, -16, 0], [18, 3, 2]] as Vec3[]) {
      expect(evaluateSDF(ring, p)).toBeCloseTo(evaluateSDF(expanded, p), 12);
    }
  });

  it('prunes separated expensive copies after measuring a nearby candidate', () => {
    let visits = 0;
    const profile: SDFNode = {
      kind: 'extrude', get depth() { visits++; return 1; },
      profile: {
        outer: Array.from({ length: 24 }, (_, i) => [Math.cos(i * Math.PI / 12), Math.sin(i * Math.PI / 12)]),
        holes: [],
      },
    };
    const child = markSDFSource({ ...moved, child: profile, sx: 2 }, 'arm');
    const ring: SDFNode = { kind: 'circularPattern', axis: [0, 0, 1], count: 40, child };
    const row: SDFNode = { ...ring, kind: 'linearPattern', spacing: 5 };
    for (const node of [ring, row]) {
      const p: Vec3 = node.kind === 'circularPattern' ? [-16, 0, 0] : [16, 0, 100];
      const reference = evaluateSDF(expandPatterns(node), p);
      expect(generateSDFFunction(node, { hotSourceIds: [] }).glsl).toContain('gap_');
      expect(generateSDFFunction(node, { hotSourceIds: ['arm'] }).glsl).not.toContain('gap_');
      visits = 0;
      expect(evaluateSDF(node, p)).toBeCloseTo(reference, 12);
      expect(visits).toBe(1);
    }
  });

  it('keeps the shader valid when a live uniform changes the child scale', () => {
    const compile = (sx: number) => generateSDFFunction({
      kind: 'circularPattern', axis: [0, 0, 1], count: 9,
      child: markSDFSource({ ...moved, sx }, 'scale'),
    }, { hotSourceIds: ['scale'] });
    const before = compile(1);
    expect(before.glsl).toMatch(/ci_d\d+ < 9;/);
    expect(compile(10).glsl).toEqual(before.glsl);
  });
});
