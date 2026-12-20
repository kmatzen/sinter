import { expect, it } from 'vitest';
import { exportBinarySTL } from '../stlExporter';
import { CLUSTER_ERROR_VOXELS } from './budgets';
import { dualContour } from './dualContour';
import { evaluateCPUWithProgress } from './gridEval';
import { analyzeMesh } from './meshRepair';
import { parseSTL } from './stl';
import type { BBox, SDFNode } from './types';

it('exports both spheres on the overlapping tangent regions of a steep bend', () => {
  // The spheres start at y = 0 and 60, each 20 mm beyond its end of the arc.
  // Choosing the positive tangent first used to erase the lower sphere.
  const bend: SDFNode = {
    kind: 'bend', axis: 'y', direction: 'x', angle: 150, origin: 30, extent: 20,
    child: {
      kind: 'linearPattern', axis: [0, 1, 0], count: 2, spacing: 60,
      child: { kind: 'sphere', radius: 3 },
    },
  };
  const box: BBox = { min: [5, 10, -20], max: [45, 50, 20] };
  const res = 32, voxel = (box.max[0] - box.min[0]) / res;
  const { grid, active } = evaluateCPUWithProgress(bend, box, res, () => {});
  const mesh = dualContour(grid, res, box, bend, undefined, active, voxel * CLUSTER_ERROR_VOXELS);
  const { watertight, boundsMin, boundsMax } = analyzeMesh(mesh);
  expect(watertight).toBe(true);
  expect(parseSTL(exportBinarySTL(mesh)).topology.componentCount).toBe(2);

  const theta = 75 * Math.PI / 180;
  const reach = (10 / theta) * Math.sin(theta) + 20 * Math.cos(theta) + 3;
  expect(Math.abs(boundsMin[1] - (30 - reach))).toBeLessThan(voxel);
  expect(Math.abs(boundsMax[1] - (30 + reach))).toBeLessThan(voxel);
});
