import type { SDFNodeUI } from '../types/operations';
import type { Vec3 } from '../worker/sdf/types';
import { axisIndex, inverseBendPoint } from '../worker/sdf/bend';
import { toSDFNode } from '../worker/sdf/convert';
import { evaluateSDF } from '../worker/sdf/evaluate';
import { circularWindow, linearWindow } from '../worker/sdf/patternWindow';

/** Inverse-transform a point through a UI transform node. */
function inverseTransform(ui: SDFNodeUI, p: Vec3): Vec3 {
  const params = ui.params;
  let [px, py, pz] = p;

  if (ui.kind === 'translate') {
    return [px - (params.x ?? 0), py - (params.y ?? 0), pz - (params.z ?? 0)];
  }

  if (ui.kind === 'scale') {
    const sx = params.x ?? 1, sy = params.y ?? 1, sz = params.z ?? 1;
    return [px / sx, py / sy, pz / sz];
  }

  if (ui.kind === 'rotate') {
    // Inverse rotation: Z then Y then X (matches evaluate.ts)
    {
      const a = -(params.z ?? 0) * Math.PI / 180;
      const c = Math.cos(a), s = Math.sin(a);
      [px, py] = [px * c - py * s, px * s + py * c];
    }
    {
      const a = -(params.y ?? 0) * Math.PI / 180;
      const c = Math.cos(a), s = Math.sin(a);
      [px, pz] = [px * c + pz * s, -px * s + pz * c];
    }
    {
      const a = -(params.x ?? 0) * Math.PI / 180;
      const c = Math.cos(a), s = Math.sin(a);
      [py, pz] = [py * c - pz * s, py * s + pz * c];
    }
    return [px, py, pz];
  }

  return p;
}

/**
 * Kinds that end the descent: they take no children, so the surface stops here.
 *
 * `mesh` belongs in this list for the same reason the others do — `toSDFNode`
 * emits it as a leaf field — but it was missing, so an imported STL matched no
 * branch below, fell through to the childless tail, and returned null. The
 * caller reads null as "the click missed the model", so clicking an imported
 * mesh *cleared* the selection instead of selecting it (the one node kind you
 * cannot drag in from the palette, and therefore the one you most need to be
 * able to find by clicking it).
 */
const LEAF_KINDS = new Set([
  'box', 'sphere', 'cylinder', 'torus', 'cone', 'capsule', 'ellipsoid', 'text', 'mesh',
]);

/**
 * Cache of immutable UI node -> compiled SDF node across picks.
 *
 * Guarantees each UI node is compiled at most once, no matter how many
 * of the branches below ask for it. It does *not* make the pick cheap:
 * `toSDFNode` compiles a node's whole subtree and recurses without consulting
 * this map, so the first pick through a chain can still compile overlapping
 * deeper subtrees once per level. Later hover samples reuse all of those
 * results. Store edits are immutable, so changed paths receive new identities
 * and miss automatically; WeakMap keys do not retain old history revisions.
 */
type Compiled = WeakMap<SDFNodeUI, ReturnType<typeof toSDFNode>>;
let compiledNodes: Compiled = new WeakMap();
let compileMisses = 0;

/** Test-only observability for the identity-cache performance contract. */
export function pickingCompileStats() { return { misses: compileMisses }; }
export function resetPickingCompileCache() { compiledNodes = new WeakMap(); compileMisses = 0; }

function compile(cache: Compiled, ui: SDFNodeUI) {
  let node = cache.get(ui);
  if (node === undefined) {
    node = toSDFNode(ui);
    cache.set(ui, node);
    compileMisses++;
  }
  return node;
}

/**
 * The chain of node IDs, root first, ending at the leaf that owns the surface
 * at `p`. Empty if nothing owns it.
 *
 * The path — not just the leaf — because "which node did I just click?" is only
 * half the question a user is asking. The other half is "and where does it sit
 * in the tree?", which the breadcrumb answers from this, and "give me the
 * operation that leaf belongs to", which alt-click answers by stepping back
 * along it.
 */
export function attributePath(ui: SDFNodeUI, p: Vec3): string[] {
  return attributePointDetails(ui, p)?.path ?? [];
}

export interface PointAttribution {
  path: string[];
  /** Point expressed in the owning leaf's local coordinate system. */
  localPoint: Vec3;
  /** Chosen repetition index for every pattern in the path. */
  patternInstances: Record<string, number>;
  /** Original side of every folded mirror axis. */
  mirrorSigns: Record<string, Vec3>;
}

export function attributePointDetails(ui: SDFNodeUI, p: Vec3): PointAttribution | null {
  const trace: PointAttribution = { path: [], localPoint: [...p], patternInstances: {}, mirrorSigns: {} };
  return descend(ui, p, trace, compiledNodes) ? trace : null;
}

/**
 * Determine which leaf node in the UI tree "owns" the surface at the given
 * world-space point. Returns the node ID of the deepest contributing primitive.
 */
export function attributePoint(ui: SDFNodeUI, p: Vec3): string | null {
  const path = attributePath(ui, p);
  return path.length > 0 ? path[path.length - 1] : null;
}

/**
 * Append the owning path for `p` under `ui` to `trace`; report whether one
 * exists. On failure the path is left exactly as it was found, so a caller that
 * tries a branch and loses does not have to unwind by hand.
 */
function descend(ui: SDFNodeUI, p: Vec3, trace: PointAttribution, cache: Compiled): boolean {
  const mark = trace.path.length;
  if (!attribute(ui, p, trace, cache)) {
    trace.path.length = mark;
    return false;
  }
  return true;
}

function attribute(ui: SDFNodeUI, p: Vec3, trace: PointAttribution, cache: Compiled): boolean {
  if (!ui.enabled) return false;

  trace.path.push(ui.id);

  if (LEAF_KINDS.has(ui.kind)) {
    trace.localPoint = [...p];
    return true;
  }

  // Placeholder slots are `enabled: false`, so this drops them too.
  const enabledChildren = ui.children.filter(c => c.enabled);

  // Booleans: decide which child owns the surface
  if (ui.kind === 'union' || ui.kind === 'subtract' || ui.kind === 'intersect') {
    if (enabledChildren.length === 0) return false;
    if (enabledChildren.length === 1) return descend(enabledChildren[0], p, trace, cache);

    const [childA, childB] = enabledChildren;
    const sdfA = compile(cache, childA);
    const sdfB = compile(cache, childB);
    if (!sdfA) return descend(childB, p, trace, cache);
    if (!sdfB) return descend(childA, p, trace, cache);

    const dA = evaluateSDF(sdfA, p);
    const dB = evaluateSDF(sdfB, p);

    let winner: SDFNodeUI;
    if (ui.kind === 'union') {
      winner = dA <= dB ? childA : childB;
    } else if (ui.kind === 'subtract') {
      winner = dA >= -dB ? childA : childB;
    } else {
      winner = dA >= dB ? childA : childB;
    }
    return descend(winner, p, trace, cache);
  }

  // Transforms: inverse-transform point then recurse
  if (ui.kind === 'translate' || ui.kind === 'rotate' || ui.kind === 'scale') {
    if (enabledChildren.length === 0) return false;
    return descend(enabledChildren[0], inverseTransform(ui, p), trace, cache);
  }

  // Undo the bend before choosing a Boolean branch or recording a leaf-local hit.
  if (ui.kind === 'bend') {
    const bend = compile(cache, ui);
    if (!bend || bend.kind !== 'bend' || !enabledChildren.length) return false;
    const local = inverseBendPoint(
      p, axisIndex(bend.axis), axisIndex(bend.direction), bend.angle, bend.origin, bend.extent,
    );
    return descend(enabledChildren[0], local, trace, cache);
  }

  // Mirror: fold point
  if (ui.kind === 'mirror') {
    if (enabledChildren.length === 0) return false;
    const mp: Vec3 = [
      ui.params.mirrorX ? Math.abs(p[0]) : p[0],
      ui.params.mirrorY ? Math.abs(p[1]) : p[1],
      ui.params.mirrorZ ? Math.abs(p[2]) : p[2],
    ];
    trace.mirrorSigns[ui.id] = [p[0] < 0 ? -1 : 1, p[1] < 0 ? -1 : 1, p[2] < 0 ? -1 : 1];
    return descend(enabledChildren[0], mp, trace, cache);
  }

  // Linear pattern: find nearest copy, undo repetition
  if (ui.kind === 'linearPattern') {
    if (enabledChildren.length === 0) return false;
    const pattern = compile(cache, ui);
    if (!pattern || pattern.kind !== 'linearPattern') return false;
    const { axis: nax, hi, width } = linearWindow(pattern);
    const dot = p[0] * nax[0] + p[1] * nax[1] + p[2] * nax[2];
    const base = Math.min(Math.max(Math.floor((dot - hi) / pattern.spacing) - 1, 0), pattern.count - width);

    const sdfChild = compile(cache, enabledChildren[0]);
    if (!sdfChild) return false;
    let bestDist = Infinity;
    let bestP: Vec3 = p;
    let bestIndex = base;
    for (let j = 0; j < width; j++) {
      const offset = (base + j) * pattern.spacing;
      const lp: Vec3 = [p[0] - nax[0] * offset, p[1] - nax[1] * offset, p[2] - nax[2] * offset];
      const d = evaluateSDF(sdfChild, lp);
      if (d < bestDist) { bestDist = d; bestP = lp; bestIndex = base + j; }
    }
    trace.patternInstances[ui.id] = ((bestIndex % pattern.count) + pattern.count) % pattern.count;
    return descend(enabledChildren[0], bestP, trace, cache);
  }

  // Circular pattern: find nearest sector, undo rotation
  if (ui.kind === 'circularPattern') {
    if (enabledChildren.length === 0) return false;
    const pattern = compile(cache, ui);
    if (!pattern || pattern.kind !== 'circularPattern') return false;
    const { isX, isZ, hiAng, sector, width } = circularWindow(pattern);

    let angle: number, radius: number;
    if (isX) {
      angle = Math.atan2(p[2], p[1]);
      radius = Math.sqrt(p[1] ** 2 + p[2] ** 2);
    } else if (isZ) {
      angle = Math.atan2(p[1], p[0]);
      radius = Math.sqrt(p[0] ** 2 + p[1] ** 2);
    } else {
      angle = Math.atan2(p[2], p[0]);
      radius = Math.sqrt(p[0] ** 2 + p[2] ** 2);
    }
    const base = Math.floor((angle - hiAng) / sector) - 1;

    const sdfChild = compile(cache, enabledChildren[0]);
    if (!sdfChild) return false;
    let bestDist = Infinity;
    let bestP: Vec3 = p;
    let bestIndex = base;
    for (let j = 0; j < width; j++) {
      const a = angle - (base + j) * sector;
      const c = Math.cos(a), s = Math.sin(a);
      let cp: Vec3;
      if (isX) cp = [p[0], radius * c, radius * s];
      else if (isZ) cp = [radius * c, radius * s, p[2]];
      else cp = [radius * c, p[1], radius * s];
      const d = evaluateSDF(sdfChild, cp);
      if (d < bestDist) { bestDist = d; bestP = cp; bestIndex = base + j; }
    }
    trace.patternInstances[ui.id] = ((bestIndex % pattern.count) + pattern.count) % pattern.count;
    return descend(enabledChildren[0], bestP, trace, cache);
  }

  // All other modifiers (shell, offset, round, halfSpace): pass through
  if (enabledChildren.length > 0) return descend(enabledChildren[0], p, trace, cache);
  return false;
}
