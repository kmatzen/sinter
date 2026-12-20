import { describe, expect, it } from 'vitest';
import { generateSDFFunction } from './codegen';
import { evaluateSDF } from './evaluate';
import { cannotImprove, pruningBox } from './pruning';
import { markSDFSource, type SDFNode, type Vec3 } from './types';

const profile: Extract<SDFNode, { kind: 'extrude' }> = {
  kind: 'extrude', depth: 5, profile: {
    outer: Array.from({ length: 32 }, (_, i) => [5 * Math.cos(i * Math.PI / 16), 5 * Math.sin(i * Math.PI / 16)]),
    holes: [[[-1,-1],[-1,1],[1,1],[1,-1]]],
  },
};
const moved: Extract<SDFNode, { kind: 'transform' }> = {
  kind: 'transform', child: profile, tx: 15, ty: 4, tz: 0,
  rx: 23, ry: 0, rz: 44, sx: 2, sy: 0.3, sz: 1,
};
const ball: SDFNode = { kind: 'sphere', radius: 12 };

describe('exact branch pruning', () => {
  it('keeps negative candidates inside, ties and non-uniformly scaled contenders', () => {
    expect(cannotImprove(profile, 0, 0, 0, -10)).toBe(false);
    expect(cannotImprove(profile, 6, 0, 0, 1)).toBe(false);
    expect(cannotImprove(profile, 6, 0, 0, 0.9)).toBe(true);
    const stretched = { ...moved, tx: 0, ty: 0, rx: 0, rz: 0, sx: 10, sy: 1 };
    expect(cannotImprove(stretched, 60, 0, 0, 2)).toBe(false);
  });

  it('matches exhaustive hard booleans across transforms, patterns and groups', () => {
    const branches: SDFNode[] = [
      moved,
      { kind: 'union', a: profile, b: moved, k: 0 },
      { kind: 'subtract', a: moved, b: ball, k: 0 },
      { kind: 'mirror', child: moved, axes: [1,0,0] },
      { kind: 'linearPattern', child: moved, axis: [-1,1,0], count: 4, spacing: 6 },
      { kind: 'circularPattern', child: moved, axis: [0,0,1], count: 5 },
    ];
    for (const b of branches) {
      const add: SDFNode = { kind: 'union', a: ball, b, k: 0 };
      const cut: SDFNode = { ...add, kind: 'subtract' };
      expect(pruningBox(b)).toBeTruthy();
      for (let i = 1; i <= 500; i++) {
        const p: Vec3 = [i * 37 % 73 - 36, i * 19 % 47 - 23, i * 7 % 17 - 8];
        const first = evaluateSDF(ball, p), second = evaluateSDF(b, p);
        expect(evaluateSDF(add, p)).toBe(Math.min(first, second));
        expect(evaluateSDF(cut, p)).toBe(Math.max(first, -second));
      }
    }
  });

  it('actually skips a distant operand and still samples it in the blend band', () => {
    let visits = 0;
    const b = { ...profile, get depth() { visits++; return 5; } };
    pruningBox(b);
    visits = 0;
    const node: SDFNode = { kind: 'union', a: ball, b, k: 0 };
    expect(evaluateSDF(node, [10,0,0])).toBe(-2);
    expect(visits).toBe(0);
    expect(evaluateSDF({ ...node, k: 10 }, [10,0,0])).toBeLessThan(-2);
    expect(visits).toBeGreaterThan(0);
  });

  it('leaves inexpensive and uncertified operands alone', () => {
    expect(pruningBox(ball)).toBeNull();
    expect(pruningBox({ ...profile, taper: 20 })).toBeNull();
    expect(pruningBox({ kind: 'shell', child: profile, thickness: 1 })).toBeNull();
    expect(pruningBox({ kind: 'union', a: profile, b: ball, k: 1 })).toBeNull();
  });

  it('never bakes stale bounds for a live descendant', () => {
    const b = markSDFSource({ ...moved }, 'drag');
    const tree: SDFNode = { kind: 'subtract', a: ball, b, k: 0 };
    expect(generateSDFFunction(tree, { hotSourceIds: [] }).glsl).toContain('gap_');
    expect(generateSDFFunction(tree, { hotSourceIds: ['drag'] }).glsl).not.toContain('gap_');
    expect(generateSDFFunction(tree).glsl).not.toContain('gap_');
  });
});
