import { vectorText } from '../src/worker/sdf/vectorText';
import { evaluateCPUWithProgress } from '../src/worker/sdf/gridEval';
import { marchingCubes } from '../src/worker/sdf/marchingCubes';
import { computeBounds } from '../src/worker/sdf/bounds';
import { createHash } from 'node:crypto';

const node = vectorText('Sinter 3D', 12, 3);
const bounds = computeBounds(node);
for (let i = 0; i < 3; i++) {
  bounds.min[i] -= 1;
  bounds.max[i] += 1;
}
const res = 48;
for (let run = 0; run < 4; run++) {
  const start = performance.now();
  const { grid } = evaluateCPUWithProgress(node, bounds, res, () => {});
  const mid = performance.now();
  const mesh = marchingCubes(grid, res, bounds, node);
  console.log('Grid / mesh (ms)', Math.round(mid - start), Math.round(performance.now() - mid),
    createHash('sha256').update(grid).update(mesh.positions).update(mesh.indices).digest('hex'));
}
