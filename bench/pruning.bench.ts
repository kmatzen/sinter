// Run with npx tsx bench/pruning.bench.ts. Compare checksums across revisions.
import { createHash } from 'node:crypto';
import { computeBounds } from '../src/worker/sdf/bounds';
import { evaluateCPUWithProgress } from '../src/worker/sdf/gridEval';
import { marchingCubes } from '../src/worker/sdf/marchingCubes';
import type { SDFNode } from '../src/worker/sdf/types';

const part: SDFNode = {
  kind: 'extrude', depth: 6, profile: {
    outer: Array.from({ length: 32 }, (_, i) => {
      const r = i % 2 ? 3 : 4, t = i * Math.PI / 16;
      return [r * Math.cos(t), r * Math.sin(t)];
    }), holes: [],
  },
};

for (const shape of [part, { kind: 'sphere', radius: 4 } as const]) {
  const parts = Array.from({ length: 16 }, (_, i): SDFNode => ({
    kind: 'transform', child: shape, tx: (i % 4) * 12, ty: Math.floor(i / 4) * 12, tz: 0,
    rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
  }));
  const tree = parts.reduce((a, b): SDFNode => ({ kind: 'union', a, b, k: 0 }));
  const bounds = computeBounds(tree);
  for (let i = 0; i < 3; i++) { bounds.min[i] -= 1; bounds.max[i] += 1; }
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    const { grid } = evaluateCPUWithProgress(tree, bounds, 32, () => {});
    const mid = performance.now();
    const mesh = marchingCubes(grid, 32, bounds, tree);
    console.log(shape.kind, 'grid / mesh (ms)', Math.round(mid - start), Math.round(performance.now() - mid),
      createHash('sha256').update(grid).update(mesh.positions).update(mesh.indices).digest('hex'));
  }
}
