import { computeBounds, fieldScale } from './bounds';
import { SDF_PARAM_EPSILON, type BBox, type SDFNode } from './types';

export interface Guard extends BBox {
  scale: number;
  cost: number;
  magnitude: number;
}

// A box enclosing the zero set is insufficient. Require the stronger invariant
// field(p) >= distance(p, box) / scale OUTSIDE the box. In particular, a hull
// uses max of planes and a warped field may grow much slower than box distance.
// Count approximate work in primitive/edge units while checking eligibility.
function work(node: SDFNode): number {
  switch (node.kind) {
    case 'box': case 'sphere': case 'cylinder': case 'torus': case 'capsule': case 'cone':
      return 1;
    case 'ellipsoid':
      return Math.min(...node.size) > 2e-9 ? 1 : 0;
    case 'extrude':
      // Taper divides the planar field by hypot(1, slope).
      return node.taper || node.profile.bulges?.some(Boolean) ? 0 : node.profile.outer.length;
    case 'union': {
      if (node.k > SDF_PARAM_EPSILON) return 0;
      const a = work(node.a), b = work(node.b);
      return a && b ? a + b : 0;
    }
    case 'subtract':
      // max(a,-b) >= a. The cutter need not itself admit a bound.
      return node.k > SDF_PARAM_EPSILON ? 0 : work(node.a);
    case 'transform':
      // Transforming the eight corners encloses the transformed box.
      // fieldScale accounts for the largest/smallest stretch ratio.
      return Math.min(node.sx, node.sy, node.sz) > 1e-9 ? work(node.child) : 0;
    case 'mirror':
      return work(node.child);
    case 'linearPattern': case 'circularPattern':
      return work(node.child) * Math.min(3, node.count);
    default:
      return 0;
  }
}

// As with fieldScale and patternWindow, nodes are immutable per evaluation.
const cache = new WeakMap<SDFNode, Guard | null>();
export function pruningBox(node: SDFNode): Guard | null {
  const guard = fieldBox(node);
  return guard && guard.cost >= 6 ? guard : null;
}

// Cheap primitives still contribute bounds to large spatial groups.
export function fieldBox(node: SDFNode): Guard | null {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  const cost = work(node);
  let result: Guard | null = null;
  if (cost > 0) {
    const { min, max } = computeBounds(node);
    const scale = fieldScale(node);
    const magnitude = Math.max(1, ...min.map(Math.abs), ...max.map(Math.abs));
    if (Number.isFinite(magnitude * scale)) {
      result = { min, max, scale, cost, magnitude };
    }
  }
  cache.set(node, result);
  return result;
}

// A single axis gap suffices. Never prune inside the box, even for negative
// thresholds, and evaluate near ties normally. No square root or allocation.
export function cannotImprove(node: SDFNode, x: number, y: number, z: number, threshold: number): boolean {
  const box = pruningBox(node);
  if (!box) return false;
  const r = Math.max(0, threshold) * box.scale + box.magnitude * 1e-10;
  return x < box.min[0] - r || x > box.max[0] + r ||
         y < box.min[1] - r || y > box.max[1] + r ||
         z < box.min[2] - r || z > box.max[2] + r;
}
