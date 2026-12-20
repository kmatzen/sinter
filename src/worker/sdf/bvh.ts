import { fieldBox, type Guard } from './pruning';
import { SDF_PARAM_EPSILON, type SDFNode } from './types';

type Entry = { node: SDFNode; box: Guard };
export type Branch = { box: Guard } & (
  | { parts: SDFNode[] }
  | { left: Branch; right: Branch }
);

interface Plan {
  root: Branch;
  maxCost: number;
  always: SDFNode[];
}

// Median splits keep traversal depth logarithmic even for a long left-fold
// union. Centroid spread avoids splitting along the length of parallel rods.
function build(entries: Entry[]): Branch {
  const first = entries[0].box;
  const box: Guard = { ...first, min: [...first.min], max: [...first.max], cost: 0 };
  let axis = 0, spread = -1;
  for (let i = 0; i < 3; i++) {
    let lo = Infinity, hi = -Infinity;
    for (const { box: b } of entries) {
      const center = b.min[i] + b.max[i];
      lo = Math.min(lo, center);
      hi = Math.max(hi, center);
      box.min[i] = Math.min(box.min[i], b.min[i]);
      box.max[i] = Math.max(box.max[i], b.max[i]);
    }
    if (hi - lo > spread) { axis = i; spread = hi - lo; }
  }
  for (const { box: b } of entries) {
    box.cost += b.cost;
    box.scale = Math.max(box.scale, b.scale);
    box.magnitude = Math.max(box.magnitude, b.magnitude);
  }
  // Amortize a bound check across several cheap primitives.
  if (entries.length === 1 || box.cost <= 4) {
    return { box, parts: entries.map(e => e.node) };
  }
  entries.sort(({ box: a }, { box: b }) =>
    (a.min[axis] + a.max[axis]) - (b.min[axis] + b.max[axis]));
  const mid = entries.length >> 1;
  return { box, left: build(entries.slice(0, mid)), right: build(entries.slice(mid)) };
}

// Only min is associative. A smooth blend, transform or difference stays
// intact as one operand. No rewrite of the document, source IDs or pick paths.
export function buildUnionPlan(node: SDFNode, dynamic?: (part: SDFNode) => boolean): Plan | null {
  const entries: Entry[] = [], always: SDFNode[] = [];
  const stack = [node];
  while (stack.length) {
    const part = stack.pop()!;
    if (part.kind === 'union' && part.k <= SDF_PARAM_EPSILON) {
      stack.push(part.b, part.a);
    } else {
      const box = dynamic?.(part) ? null : fieldBox(part);
      if (box) entries.push({ node: part, box });
      else always.push(part);
    }
  }
  if (entries.length < 8) return null;
  const maxCost = entries.reduce((max, e) => Math.max(max, e.box.cost), 0);
  const root = build(entries);
  return root.box.cost < 16 ? null : { root, maxCost, always };
}

const plans = new WeakMap<SDFNode, Plan | null>();
export function unionPlan(node: SDFNode): Plan | null {
  const cached = plans.get(node);
  if (cached !== undefined) return cached;
  const plan = buildUnionPlan(node);
  plans.set(node, plan);
  return plan;
}
