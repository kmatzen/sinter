import { describe, expect, it } from 'vitest';
import { computeBounds } from './bounds';
import { evaluateSDF } from './evaluate';
import { partitionExportComponents, planComponentSampling, sourceFeatureSize } from './exportComponents';
import type { SDFNode, Vec3 } from './types';
import { forwardBendPoint } from './bend';
import { evaluateCPUWithProgress } from './gridEval';
import { dualContour } from './dualContour';
import { buildHullPlanes } from './hull';

const movedSphere = (x: number): SDFNode => ({
  kind: 'transform', child: { kind: 'sphere', radius: 0.5 },
  tx: x, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
});

describe('export component partitioning', () => {
  it('gives widely separated small islands independent local bounds', () => {
    const root: SDFNode = { kind: 'union', a: movedSphere(-500), b: movedSphere(500), k: 0 };
    const components = partitionExportComponents(root);
    expect(components).toHaveLength(2);
    expect(components.map((node) => computeBounds(node).max[0] - computeBounds(node).min[0])).toEqual([1, 1]);
    expect(evaluateSDF(components[0], [-500, 0, 0])).toBeLessThan(0);
    expect(evaluateSDF(components[1], [500, 0, 0])).toBeLessThan(0);
  });

  it('meshes every distant island without a grid spanning the empty distance', () => {
    const root: SDFNode = { kind: 'union', a: movedSphere(-500), b: movedSphere(500), k: 0 };
    for (const component of partitionExportComponents(root)) {
      const bounds = computeBounds(component);
      const bbox = { min: bounds.min.map((value) => value - 1) as [number, number, number], max: bounds.max.map((value) => value + 1) as [number, number, number] };
      const { grid, active } = evaluateCPUWithProgress(component, bbox, 32, () => {});
      const mesh = dualContour(grid, 32, bbox, component, undefined, active);
      expect(mesh.indices.length).toBeGreaterThan(0);
      for (let axis = 0; axis < 3; axis++) {
        const values = Array.from({ length: mesh.positions.length / 3 }, (_, index) => mesh.positions[index * 3 + axis]);
        expect(Math.max(...values) - Math.min(...values)).toBeLessThan(2);
      }
    }
  });

  it('keeps touching and overlapping union operands in one CSG component', () => {
    const root: SDFNode = { kind: 'union', a: movedSphere(0), b: movedSphere(1), k: 0 };
    expect(partitionExportComponents(root)).toEqual([root]);
  });

  it('does not split smooth unions or boolean atoms', () => {
    const smooth: SDFNode = { kind: 'union', a: movedSphere(-500), b: movedSphere(500), k: 2 };
    const cut: SDFNode = { kind: 'subtract', a: movedSphere(-500), b: movedSphere(500), k: 0 };
    expect(partitionExportComponents(smooth)).toEqual([smooth]);
    expect(partitionExportComponents(cut)).toEqual([cut]);
  });

  it('automatically refines for a small cutter within the bounded grid budget', () => {
    const cut: SDFNode = { kind: 'subtract', a: { kind: 'box', size: [100, 100, 100] }, b: { kind: 'sphere', radius: 0.5 }, k: 0 };
    const plan = planComponentSampling(cut, { min: [-51, -51, -51], max: [51, 51, 51] }, 128, 384);
    expect(plan.resolution).toBe(204);
    expect(plan.voxel).toEqual([0.5, 0.5, 0.5]);
    expect(plan.tolerance).toBe(0.5);
  });

  it('automatically resolves the lateral run introduced by draft', () => {
    const draft: SDFNode = { kind: 'draft', child: { kind: 'box', size: [100, 100, 100] }, axis: 'y', angle: Math.atan(0.01) * 180 / Math.PI, reference: 0 };
    const bounds = computeBounds(draft);
    const plan = planComponentSampling(draft, bounds, 128, 384);
    expect(plan.resolution).toBe(202);
  });

  it('accounts for twist pitch when planning export resolution', () => {
    const twist: SDFNode = { kind: 'twist', child: { kind: 'box', size: [100, 100, 100] }, axis: 'y', angle: 360, origin: 0, extent: 100 };
    const plan = planComponentSampling(twist, computeBounds(twist), 2, 384);
    expect(plan.resolution).toBe(6);
  });

  it('accounts for bend arc segmentation when planning export resolution', () => {
    const bend: SDFNode = { kind: 'bend', child: { kind: 'box', size: [2, 20, 2] }, axis: 'y', direction: 'x', angle: 170, origin: 0, extent: 20 };
    const plan = planComponentSampling(bend, computeBounds(bend), 2, 384);
    expect(plan.resolution).toBeGreaterThan(2);
  });

  it('meshes the compressed middle island and both tails of a sharp union under a bend', () => {
    // The centre box occupies just ±0.144 mm in Y. A single grid spanning
    // both tails used to miss it between consecutive layers at ±0.442 mm.
    const centers = [0, -80, 80];
    const boxes = centers.map((ty): SDFNode => ({
      kind: 'transform', child: { kind: 'box', size: [1, 2, 1] },
      tx: 22.3, ty, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
    }));
    const bend: SDFNode = {
      kind: 'bend', axis: 'y', direction: 'x', angle: 90, extent: 40, origin: 0,
      child: boxes.reduce((a, b): SDFNode => ({ kind: 'union', a, b, k: 0 })),
    };
    const parts = partitionExportComponents(bend);
    expect(parts).toHaveLength(3);
    for (const [index, part] of parts.entries()) {
      const center = forwardBendPoint([22.3, centers[index], 0], 1, 0, 90, 0, 40);
      expect(evaluateSDF(bend, center)).toBeLessThan(0);
      expect(evaluateSDF(part, center)).toBeLessThan(0);
      const { min, max } = computeBounds(part);
      const box = { min: min.map((v) => v - 1) as Vec3, max: max.map((v) => v + 1) as Vec3 };
      const { resolution } = planComponentSampling(part, box, 32, 384);
      const { grid, active } = evaluateCPUWithProgress(part, box, resolution, () => {});
      const mesh = dualContour(grid, resolution, box, part, undefined, active);
      expect(mesh.indices.length).toBeGreaterThan(0);
    }
  });

  it.each([-1, 1])('accounts for axial compression, but only in the bend plane and arc (sign %i)', (sign) => {
    const bend: SDFNode = {
      kind: 'bend', axis: 'x', direction: 'z', angle: sign * 90, extent: 10, origin: 0,
      child: {
        kind: 'transform', child: { kind: 'box', size: [2, 200, 2] },
        tx: 0, ty: 0, tz: sign * 4.5, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
      },
    };
    const compressed = 2 * (1 - 5.5 * Math.PI / 20);
    expect(sourceFeatureSize(bend)).toEqual([expect.closeTo(compressed, 10), 200, expect.closeTo(compressed, 10)]);
    const box = { min: [-10, -100, -10] as Vec3, max: [10, 100, 10] as Vec3 };
    expect(planComponentSampling(bend, box, 2, 384).resolution).toBe(Math.ceil(40 / compressed));
    expect(sourceFeatureSize({ ...bend, origin: 30 })).toEqual([2, 200, 2]);
  });

  it('leaves touching bends and field-dependent operations intact', () => {
    const bend = (child: SDFNode): SDFNode => ({
      kind: 'bend', axis: 'y', direction: 'x', angle: 60, extent: 40, origin: 0, child,
    });
    const union: SDFNode = { kind: 'union', a: movedSphere(-10), b: movedSphere(10), k: 0 };
    const offset = (child: SDFNode): SDFNode => ({ kind: 'offset', distance: 1, child });
    for (const node of [
      bend({ ...union, a: movedSphere(9) }),
      bend({ ...union, k: 1 }),
      bend({ ...union, kind: 'intersect' }),
      bend({ ...union, b: { kind: 'halfSpace', axis: 'x', position: 0, flip: false } }),
      offset(bend(union)),
      bend(offset(union)),
    ]) {
      expect(partitionExportComponents(node)).toEqual([node]);
    }
  });

  it('preserves child feature size when planning a hull export', () => {
    const a = movedSphere(0);
    const b = movedSphere(20);
    const hull: SDFNode = {
      kind: 'hull', a, b, detail: 24,
      planes: buildHullPlanes(a, b, computeBounds(a), computeBounds(b), 24),
    };
    const plan = planComponentSampling(hull, computeBounds(hull), 2, 384);
    expect(plan.resolution).toBe(42);
    expect(plan.tolerance).toBe(0.5);
  });

  it('resolves the narrowest wall in a profile extrusion', () => {
    const plate: SDFNode = { kind: 'extrude', depth: 4, profile: {
      outer: [[-10, -10], [10, -10], [10, 10], [-10, 10]],
      holes: [[[-9.5, -8], [-9.5, 8], [8, 8], [8, -8]]],
    } };
    const plan = planComponentSampling(plate, computeBounds(plate), 2, 384);
    expect(plan.resolution).toBe(80);
    expect(plan.tolerance).toBe(0.25);
  });

  it('resolves the narrow missing sector in an almost-full revolve', () => {
    const revolve: SDFNode = { kind: 'revolve', axis: 'y', angle: 359, profile: {
      outer: [[0, -5], [10, -5], [10, 5], [0, 5]], holes: [],
    } };
    expect(planComponentSampling(revolve, computeBounds(revolve), 2, 384).resolution).toBeGreaterThan(200);
  });

  it('fails before meshing when a thin shell cannot be resolved safely', () => {
    const shell: SDFNode = { kind: 'shell', child: { kind: 'box', size: [100, 100, 100] }, thickness: 0.1 };
    expect(() => planComponentSampling(shell, { min: [-51, -51, -51], max: [51, 51, 51] }, 128, 384))
      .toThrow(/cannot resolve a 0\.1000 mm source feature.*384³ grid limit/i);
  });

  it('detects narrow walls left by a large internal cutter', () => {
    const hollow: SDFNode = { kind: 'subtract', a: { kind: 'box', size: [100, 100, 100] }, b: { kind: 'box', size: [99.9, 99.9, 99.9] }, k: 0 };
    expect(() => planComponentSampling(hollow, { min: [-51, -51, -51], max: [51, 51, 51] }, 256, 384))
      .toThrow(/cannot resolve a 0\.05000 mm source feature/i);
  });
});
