import { describe, expect, it } from 'vitest';
import { unionPlan } from './bvh';
import { generateSDFFunction } from './codegen';
import { evaluateSDF } from './evaluate';
import { markSDFSource, type SDFNode, type Vec3 } from './types';

const sphere: SDFNode = { kind: 'sphere', radius: 3 };
function move(child: SDFNode, tx: number, sy = 1): SDFNode {
  return { kind: 'transform', tx, ty: 0, tz: 0, rx: 20, ry: 0, rz: 10, sx: 1, sy, sz: 1, child };
}
function union(parts: SDFNode[]) {
  return parts.reduce((a, b): SDFNode => ({ kind: 'union', a, b, k: 0 }));
}
const parts = Array.from({ length: 32 }, (_, i) => move(sphere, (i * 11 % 32 - 16) * 5, 1 + i % 3));

describe('union BVH', () => {
  it('groups spatial neighbors independent of document order and reuses the plan', () => {
    const tree = union(parts);
    const plan = unionPlan(tree)!;
    expect(unionPlan(tree)).toBe(plan);
    expect(unionPlan(union(parts.slice(0, 3)))).toBeNull();
    if (!('left' in plan.root)) throw Error('Expected a split');
    expect(plan.root.left.box.max[0]).toBeLessThan(2);
    expect(plan.root.right.box.min[0]).toBeGreaterThan(-5);
  });

  it('visits only the closest bucket of a separated assembly', () => {
    let visits = 0;
    const probe: SDFNode = { kind: 'sphere', get radius() { visits++; return 1; } };
    const tree = union(Array.from({ length: 128 }, (_, i) => move(probe, (i * 71 % 128) * 10)));
    unionPlan(tree);
    visits = 0;
    expect(evaluateSDF(tree, [1270, 0, 0])).toBe(-1);
    expect(visits).toBeLessThanOrEqual(4);
    expect(visits).toBeGreaterThan(0);
  });

  it('preserves overlap, negative interiors, smooth operands and unbounded fields', () => {
    const operands: SDFNode[] = [
      ...parts, sphere, { kind: 'sphere', radius: 8 },
      { kind: 'union', a: sphere, b: move(sphere, 7), k: 5 },
      { kind: 'halfSpace', axis: 'y', position: -10, flip: false },
      { kind: 'subtract', a: move(sphere, 3, 0.25), b: sphere, k: 0 },
    ];
    const tree = union(operands);
    expect(unionPlan(tree)?.always).toHaveLength(2);
    for (let i = 0; i < 500; i++) {
      const p: Vec3 = [i * 37 % 191 - 95, i * 19 % 33 - 16, i % 9 - 4];
      expect(evaluateSDF(tree, p)).toBe(Math.min(...operands.map(part => evaluateSDF(part, p))));
    }
    expect(evaluateSDF(tree, [0,0,0])).toBe(-8);
  });
});

const profile: SDFNode = {
  kind: 'extrude', depth: 4, profile: {
    outer: [[-2,0],[-1,-2],[1,-2],[2,0],[1,2],[-1,2]], holes: [],
  },
};

it('keeps a moving operand outside static groups and preserves uniform ownership', () => {
  const fixed = Array.from({ length: 16 }, (_, i) => move(profile, (i * 7 % 16) * 7));
  const compile = (x: number) => generateSDFFunction(
    union([...fixed, markSDFSource(move(sphere, x), 'drag')]), { hotSourceIds: ['drag'] });
  const before = compile(-200), after = compile(200);
  expect(before.glsl).toContain('gap_bvh_');
  expect(after.glsl).toBe(before.glsl);
  expect(before.paramSourceIds).toEqual(Array(16).fill('drag'));
  expect(after.paramValues[0]).toBe(200);
  expect(generateSDFFunction(union(fixed)).glsl).not.toContain('gap_bvh_');
  expect(generateSDFFunction(union(parts), { hotSourceIds: [] }).glsl).not.toContain('gap_bvh_');
});
