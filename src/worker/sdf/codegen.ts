import { buildUnionPlan, type Branch } from './bvh';
import { pruningBox, type Guard } from './pruning';
import type { SDFNode } from './types';
import { hasGlyphOutlines, sdfSourceId, SDF_PARAM_EPSILON } from './types';
import { linearWindow, circularWindow } from './patternWindow';
import { bendInfo, computeBounds, fieldScale, MODIFIER_DISTANCE_SAFETY } from './bounds';
import { arcGeometry } from './profile';

let varCounter = 0;
let paramIndex = 0;
let sourceParamCount = 0;
let paramValues: number[] = [];
let paramSourceIds: string[] = [];
let textures: TextureData[] = [];
let helperFunctions: string[] = [];
let helperCounter = 0;
let sharpCutCount = 0;
let hotSourceIds: Set<string> | null = null;
let currentSourceId: string | undefined;

function nextVar(): string {
  return `d${varCounter++}`;
}

/** Row-major 3x3 matrices, flattened, for composing Euler rotations. */
type Mat3 = [number, number, number, number, number, number, number, number, number];

const rad = (deg: number) => (deg * Math.PI) / 180;

function rotX(deg: number): Mat3 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [1, 0, 0, 0, c, -s, 0, s, c];
}
function rotY(deg: number): Mat3 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}
function rotZ(deg: number): Mat3 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}
function mul3(a: Mat3, b: Mat3): Mat3 {
  const out = new Array(9).fill(0) as Mat3;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  }
  return out;
}

/** Uniform order emitted for a transform node. Shared with the live-edit fast path. */
export function transformUniformValues(node: Extract<SDFNode, { kind: 'transform' }>): number[] {
  const matrix = mul3(rotX(-node.rx), mul3(rotY(-node.ry), rotZ(-node.rz)));
  return [
    node.tx, node.ty, node.tz,
    node.sx, node.sy, node.sz,
    ...matrix,
    Math.min(node.sx, node.sy, node.sz),
  ];
}

// Register a parameter value as a uniform slot — returns GLSL reference
function up(value: number): string {
  if (!isFinite(value) || isNaN(value)) value = 0;
  sourceParamCount++;
  if (hotSourceIds && (!currentSourceId || !hotSourceIds.has(currentSourceId))) return g(value);
  const idx = paramIndex++;
  paramValues.push(value);
  paramSourceIds.push(currentSourceId ?? '');
  return `u_p[${idx}]`;
}

// Hardcoded constant (for non-parametric values like axis directions)
function g(n: number): string {
  if (!isFinite(n) || isNaN(n)) return '0.0';
  return n.toFixed(6);
}

// Where the two signed distances coincide, max(a, -b) is abs(a). A
// ray can touch zero there without entering any solid. Keep the exact field
// for exports and modifiers, but let the marcher recognize those contacts.
const SHARP_CUT = `
#define SINTER_SHARP_CUT
float cutContact = 1e30;
float sharpCut(float a, float b) {
  if (a == b) cutContact = min(cutContact, abs(a));
  return max(a, -b);
}`;

/**
 * #89 measured a 10–14% GPU regression guarding cheap operands. Reserve
 * divergence for expensive static branches. A live uniform can move its
 * geometry without regenerating GLSL, so never bake a box for such a branch.
 * Keep the first operand's actual field, never substitute a box distance.
 */
function emitSharpBoolean(node: Extract<SDFNode, { kind: 'union' | 'subtract' }>, p: string, result: string, lines: string[], emit = emitNode) {
  const a = emit(node.a, p, lines);
  const start = paramIndex;
  const body: string[] = [];
  const b = emit(node.b, p, body);
  if (node.kind === 'subtract' && sharpCutCount++ === 0) helperFunctions.push(SHARP_CUT);
  const combine = node.kind === 'union' ? `min(${a}, ${b})` : `sharpCut(${a}, ${b})`;
  const guard = start === paramIndex ? pruningBox(node.b) : null;
  if (!guard || guard.cost < 24) {
    lines.push(...body, `float ${result} = ${combine};`);
    return result;
  }
  // Evaluate possible flush contacts on the outside of the stock too.
  const threshold = node.kind === 'union' ? a : `abs(${a})`;
  lines.push(`float ${result} = ${a};`);
  beginGuard(guard, p, threshold, result, lines);
  lines.push(...body, `  ${result} = ${combine};`, '}');
  return result;
}

function beginGuard(guard: Guard, p: string, threshold: string, id: string, lines: string[], group = false) {
  // Allow for float32 arithmetic and the six-decimal constants emitted by g().
  const margin = Math.max(0.001, guard.magnitude * 1e-4);
  lines.push(`vec3 gap_${id} = max(vec3(${guard.min.map(g)}) - ${p}, ${p} - vec3(${guard.max.map(g)}));`);
  const radius = `max(0.0, ${threshold}) * ${g(guard.scale * 1.001)} + ${g(margin)}`;
  // The tighter Euclidean test pays for itself when it skips several parts.
  lines.push(group
    ? `if (length(max(gap_${id}, 0.0)) <= ${radius}) {`
    : `if (all(lessThanEqual(gap_${id}, vec3(${radius})))) {`);
}

function hasLiveParams(node: SDFNode): boolean {
  const id = sdfSourceId(node);
  if (id && hotSourceIds?.has(id)) return true;
  if ('child' in node) return hasLiveParams(node.child);
  return 'a' in node && (hasLiveParams(node.a) || hasLiveParams(node.b));
}

// Emit each operand once. Spatially ordered blocks share the running minimum,
// so one guard can skip a whole cluster. Keep live operands outside the BVH
// even during construction: dragging must not reorder the generated shader.
function emitUnionPlan(node: SDFNode, p: string, result: string, lines: string[], emit = emitNode): boolean {
  if (!hotSourceIds) return false;
  const plan = buildUnionPlan(node, hasLiveParams);
  // Very cheap parts lose to divergent branches. Expensive parts already
  // get individual guards, where extra nested tests were slower as well.
  if (!plan || plan.maxCost < 6 || plan.maxCost >= 24 || plan.root.box.cost < 48) return false;
  let seeded = false;
  function add(part: SDFNode) {
    const d = emit(part, p, lines);
    lines.push(seeded ? `${result} = min(${result}, ${d});` : `float ${result} = ${d};`);
    seeded = true;
  }
  function visit(branch: Branch) {
    const guarded = seeded && branch.box.cost >= 24;
    if (guarded) beginGuard(branch.box, p, result, 'bvh_' + nextVar(), lines, true);
    if ('parts' in branch) branch.parts.forEach(add);
    else { visit(branch.left); visit(branch.right); }
    if (guarded) lines.push('}');
  }
  plan.always.forEach(add);
  visit(plan.root);
  return true;
}

/** Emit a child node as a standalone GLSL function, returns the function name */
function emitAsFunction(node: SDFNode, emit = emitNode): string {
  const fnName = `sdf_helper_${helperCounter++}`;
  const fnLines: string[] = [];
  const childResult = emit(node, 'hp', fnLines);
  helperFunctions.push(
    `float ${fnName}(vec3 hp) {\n  ${fnLines.join('\n  ')}\n  return ${childResult};\n}`
  );
  return fnName;
}

function needsLocalDistance(node: SDFNode): boolean {
  return node.kind === 'draft' ||
    ((node.kind === 'linearPattern' || node.kind === 'circularPattern') && (node.child.kind === 'draft' || node.child.kind === 'bend'));
}

// Match localDistance: compare corrected distances across a hard union,
// keeping the same spatial guards and avoiding gradients on exact fields.
function emitDistanceTerm(node: SDFNode, p: string, lines: string[]): string {
  if (fieldScale(node) <= 1 + 1e-9) return emitNode(node, p, lines);
  if (needsLocalDistance(node)) return emitNode(node, p, lines, true);
  const result = nextVar();
  if (node.kind === 'union' && node.k <= SDF_PARAM_EPSILON) {
    if ((node.a.kind === 'union' || node.b.kind === 'union') &&
        emitUnionPlan(node, p, result, lines, emitDistanceTerm)) return result;
    return emitSharpBoolean(node, p, result, lines, emitDistanceTerm);
  }
  lines.push(`float ${result} = ${emitDistanceFunction(node)}(${p});`);
  return result;
}

/** Emit the CPU evaluator's bounded local gradient re-distancing. */
function emitDistanceFunction(node: SDFNode): string {
  const scale = fieldScale(node);
  if (scale > 1 + 1e-9 && node.kind === 'bend' && Math.abs(node.angle) > SDF_PARAM_EPSILON && !bendInfo(node).rigid) {
    // Both projections sample the same child. Compile it once, including
    // when a stack contains multiple alternating bends and offsets.
    const child = emitAsFunction(node.child);
    const step = emitAsFunction(node, (n, p, lines) => emitNode(n, p, lines, false, child));
    const childScale = fieldScale(node.child);
    const distance = childScale <= 1 + 1e-9 ? child : emitCorrectedDistance(child, childScale);
    const probe = emitAsFunction(node, (n, p, lines) => emitNode(n, p, lines, true, distance));
    const fnName = `sdf_distance_${helperCounter++}`;
    helperFunctions.push(`float ${fnName}(vec3 rp) {
  float bound = ${step}(rp);
  float end = bound * ${up(scale)};
  return clamp(${probe}(rp), min(bound, end), max(bound, end));
}`);
    return fnName;
  }
  if (scale > 1 + 1e-9 && (needsLocalDistance(node) || (node.kind === 'union' && node.k <= SDF_PARAM_EPSILON))) {
    return emitAsFunction(node, emitDistanceTerm);
  }
  const childFn = emitAsFunction(node);
  return scale <= 1 + 1e-9 ? childFn : emitCorrectedDistance(childFn, scale);
}

function emitCorrectedDistance(childFn: string, scale: number): string {
  const fnName = `sdf_distance_${helperCounter++}`;
  const s = up(scale);
  helperFunctions.push(`float ${fnName}(vec3 rp) {
  float raw = ${childFn}(rp);
  float e = 0.001;
  vec3 grad = vec3(
    ${childFn}(rp + vec3(e, 0.0, 0.0)) - ${childFn}(rp - vec3(e, 0.0, 0.0)),
    ${childFn}(rp + vec3(0.0, e, 0.0)) - ${childFn}(rp - vec3(0.0, e, 0.0)),
    ${childFn}(rp + vec3(0.0, 0.0, e)) - ${childFn}(rp - vec3(0.0, 0.0, e))
  ) / (2.0 * e);
  float correction = clamp(1.0 / max(length(grad), 1e-9), 1.0, ${s});
  return raw * correction;
}`);
  return fnName;
}

/**
 * 2D glyph-outline primitives, transcribed from `evaluate.ts` line for line.
 *
 * The point of this block is that it is a *transcription* and not a second
 * design. `sdf-parity` holds the two evaluators to agreement within
 * `scale * 2e-3`, and every constant here — the 9 samples, the 4 Newton steps,
 * the 1e-10 derivative floor, the monotone crossing rule — exists
 * because the CPU side chose it. Changing one without changing the other
 * reopens exactly the divergence this replaces.
 *
 * Emitted once, and only when a text node actually carries outlines.
 */
const GLYPH_HELPERS = `float glyph_bez1(float t, float a, float b, float c) {
  float u = 1.0 - t;
  return u * u * a + 2.0 * u * t * b + t * t * c;
}

vec2 glyph_bez(float t, vec2 a, vec2 b, vec2 c) {
  return vec2(glyph_bez1(t, a.x, b.x, c.x), glyph_bez1(t, a.y, b.y, c.y));
}

float glyph_distLine(vec2 p, vec2 a, vec2 b) {
  vec2 d = b - a;
  float t = clamp(dot(p - a, d) / dot(d, d), 0.0, 1.0);
  return length(a + t * d - p);
}

// Non-zero winding, counting only upward/downward crossings of the ray to the
// right of p. Matches windingLine() in evaluate.ts including its tie-breaking:
// the <= on one side and > on the other are what stop a vertex on the ray
// being counted twice.
float glyph_windLine(vec2 p, vec2 a, vec2 b) {
  float cr = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  if (a.y <= p.y) {
    if (b.y > p.y && cr > 0.0) return 1.0;
  } else {
    if (b.y <= p.y && cr < 0.0) return -1.0;
  }
  return 0.0;
}

// Sample-then-Newton, because a quadratic's closest-point equation is a cubic
// and the sampling pass is what picks the right root to converge to.
float glyph_distBez(vec2 p, vec2 a, vec2 b, vec2 c) {
  float minD = 1.0e30;
  float bestT = 0.0;
  for (int i = 0; i <= 8; i++) {
    float t = float(i) / 8.0;
    vec2 q = glyph_bez(t, a, b, c) - p;
    float d = dot(q, q);
    if (d < minD) { minD = d; bestT = t; }
  }
  for (int it = 0; it < 4; it++) {
    float t = bestT;
    vec2 f = glyph_bez(t, a, b, c) - p;
    vec2 df = 2.0 * ((1.0 - t) * (b - a) + t * (c - b));
    vec2 ddf = 2.0 * (c - 2.0 * b + a);
    float fv = dot(f, df);
    float dfv = dot(df, df) + dot(f, ddf);
    if (abs(dfv) < 1.0e-10) break;
    bestT = clamp(t - fv / dfv, 0.0, 1.0);
  }
  return length(glyph_bez(bestT, a, b, c) - p);
}

float glyph_crossing(vec2 p, vec2 a, vec2 b, vec2 c) {
  if ((a.y <= p.y) == (c.y <= p.y)) return 0.0;
  float dir = c.y > a.y ? 1.0 : -1.0;
  float v = b.y - a.y, dy = p.y - a.y;
  float root = sqrt(max(0.0, v*v + dy*(a.y - 2.0*b.y + c.y)));
  float t = dy == 0.0 ? 0.0 : dy/(v + dir*root);
  return glyph_bez1(t, a.x, b.x, c.x) > p.x ? dir : 0.0;
}

float glyph_windBez(vec2 p, vec2 a, vec2 b, vec2 c) {
  if (b.y >= min(a.y,c.y) && b.y <= max(a.y,c.y)) return glyph_crossing(p,a,b,c);
  float t = (a.y-b.y)/(a.y-2.0*b.y+c.y);
  vec2 u = mix(a,b,t), v = mix(b,c,t);
  v.y = u.y;
  vec2 m = vec2(mix(u.x,v.x,t),u.y);
  return glyph_crossing(p,a,u,m) + glyph_crossing(p,m,v,c);
}

void glyph_accLine(vec2 p, vec2 a, vec2 b, inout float minD, inout float w) {
  minD = min(minD, glyph_distLine(p, a, b));
  w += glyph_windLine(p, a, b);
}

void glyph_accBez(vec2 p, vec2 a, vec2 b, vec2 c, inout float minD, inout float w) {
  vec2 lo = min(a, min(b, c));
  vec2 hi = max(a, max(b, c));
  vec2 gap = max(lo - p, p - hi);
  if (max(gap.x, gap.y) <= minD) minD = min(minD, glyph_distBez(p, a, b, c));
  if (p.y >= lo.y && p.y <= hi.y && p.x <= hi.x) w += glyph_windBez(p, a, b, c);
}`;

let glyphHelpersEmitted = false;

/**
 * GPU side of the imported-mesh field (#87).
 *
 * The field is a 3D grid and WebGL1 has no 3D textures, so the z-slices are
 * laid out as tiles in one 2D texture and the shader addresses them
 * arithmetically. Filtering is `NEAREST` and the trilinear blend is written out
 * by hand, because hardware bilinear would happily interpolate across a tile
 * boundary — mixing the edge of one z-slice with the start of the next, which
 * is geometry from the other side of the model.
 *
 * Values are 16-bit fixed point across the red and green channels rather than
 * 8-bit in one. Eight bits over a 25mm field is a 0.1mm quantisation step,
 * visible as terracing on a shaded surface; sixteen puts it at 0.0004mm.
 *
 * The texture is RGBA even though only two channels carry data. RG8 exists in
 * WebGL2, which is what the app renders with, but not in WebGL1, which is what
 * the parity harness uses — and a format that needs `.rg` on one and `.ra` on
 * the other would mean two shaders, which is the thing this whole design
 * exists to avoid. Two wasted bytes per texel is the price of one shader.
 *
 * The arithmetic below is the same as `sampleMeshField`, including the
 * out-of-box fallback, because `sdf-parity` compares the two and a mesh node
 * has no meaning if they disagree.
 */
const MESH_HELPERS = `float mesh_decode(vec2 rg, float lo, float hi) {
  float u16 = rg.r * 255.0 * 256.0 + rg.g * 255.0;
  return lo + (u16 / 65535.0) * (hi - lo);
}`;

let meshHelpersEmitted = false;

/** Tiles per row in the atlas, and the atlas size that implies. */
export function meshAtlasLayout(res: number) {
  const tilesPerRow = Math.ceil(Math.sqrt(res));
  const rows = Math.ceil(res / tilesPerRow);
  return { tilesPerRow, rows, width: tilesPerRow * res, height: rows * res };
}

/**
 * Pack a baked field into an RG8 atlas, and emit the function that samples it.
 */
function registerMeshTexture(node: Extract<SDFNode, { kind: 'mesh' }>): { fn: string } {
  if (!meshHelpersEmitted) {
    helperFunctions.push(MESH_HELPERS);
    meshHelpersEmitted = true;
  }

  const { field } = node;
  const { res, data, bbox } = field;
  const { tilesPerRow, width, height } = meshAtlasLayout(res);

  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < data.length; i++) {
    if (data[i] < lo) lo = data[i];
    if (data[i] > hi) hi = data[i];
  }
  // A constant field would divide by zero on decode.
  if (!(hi > lo)) hi = lo + 1;

  const bytes = new Array<number>(width * height * 4).fill(0);
  for (let k = 0; k < res; k++) {
    const tx = (k % tilesPerRow) * res;
    const ty = Math.floor(k / tilesPerRow) * res;
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        const u = (data[k * res * res + j * res + i] - lo) / (hi - lo);
        const q = Math.max(0, Math.min(65535, Math.round(u * 65535)));
        const o = ((ty + j) * width + (tx + i)) * 4;
        bytes[o] = q >> 8;
        bytes[o + 1] = q & 0xff;
        bytes[o + 3] = 255;
      }
    }
  }

  const name = `u_mesh_${textures.length}`;
  textures.push({ name, width, height, data: bytes, channels: 4 });

  const fn = `sdf_mesh_${helperCounter++}`;
  const R = g(res), TPR = g(tilesPerRow), W = g(width), H = g(height);
  helperFunctions.push(`float ${fn}(vec3 mp) {
  vec3 lo = vec3(${g(bbox.min[0])}, ${g(bbox.min[1])}, ${g(bbox.min[2])});
  vec3 hi = vec3(${g(bbox.max[0])}, ${g(bbox.max[1])}, ${g(bbox.max[2])});
  vec3 scale = vec3(${R} - 1.0) / (hi - lo);
  vec3 gp = (mp - lo) * scale;
  // Distance travelled to reach the box, kept so the out-of-box branch below
  // can bound the result the same way the CPU does.
  vec3 over = (max(vec3(0.0) - gp, 0.0) + max(gp - (${R} - 1.0), 0.0)) / scale;
  float outside = length(over);
  gp = clamp(gp, 0.0, ${R} - 1.0);
  vec3 base = min(floor(gp), ${R} - 2.0);
  vec3 f = gp - base;

  float v[8];
  for (int c = 0; c < 8; c++) {
    vec3 off = vec3(float(c - (c / 2) * 2), float((c / 2) - (c / 4) * 2), float(c / 4));
    vec3 idx = base + off;
    float tileX = mod(idx.z, ${TPR});
    float tileY = floor(idx.z / ${TPR});
    vec2 uv = (vec2(tileX * ${R} + idx.x, tileY * ${R} + idx.y) + 0.5) / vec2(${W}, ${H});
    v[c] = mesh_decode(texture2D(${name}, uv).rg, ${g(lo)}, ${g(hi)});
  }

  float c00 = mix(v[0], v[1], f.x);
  float c10 = mix(v[2], v[3], f.x);
  float c01 = mix(v[4], v[5], f.x);
  float c11 = mix(v[6], v[7], f.x);
  float value = mix(mix(c00, c10, f.y), mix(c01, c11, f.y), f.z);
  if (outside > 0.0) return max(outside, value - outside);
  return value;
}`);
  return { fn };
}

type GlyphSeg = { x0: number; y0: number; x1: number; y1: number };
type GlyphBez = { x0: number; y0: number; x1: number; y1: number; x2: number; y2: number };

/**
 * Emit a per-node function evaluating one text node's outlines.
 *
 * Outlines are baked as literals rather than uniforms. They are not a
 * parameter the user drags — changing the text or the font changes how many
 * there are, which forces a shader rebuild regardless — and a glyph run of any
 * length would otherwise need hundreds of uniform slots, well past what the
 * uniform budget allows. `depth` stays a uniform, so extrusion depth is still
 * editable without a recompile.
 */
function emitGlyphHelper(
  node: Extract<SDFNode, { kind: 'text' }>,
  segs: GlyphSeg[],
  bezs: GlyphBez[],
): string {
  if (!glyphHelpersEmitted) {
    helperFunctions.push(GLYPH_HELPERS);
    glyphHelpersEmitted = true;
  }

  const gw = node.glyphWidth || 1;
  const ga = node.glyphAscent || node.size;
  const gd = node.glyphDescent || 0;
  const hh = (ga - gd) / 2;

  const body: string[] = [];
  // Same bbox early-out the CPU takes. It reports the distance to the glyph
  // bounding box, which never exceeds the distance to the glyphs inside it, so
  // it stays a safe under-estimate for sphere tracing.
  body.push(`vec3 bq = abs(gp) - vec3(${g(gw / 2)}, ${g(hh)}, halfDepth);`);
  body.push(`float boxDist = length(max(bq, 0.0)) + min(max(bq.x, max(bq.y, bq.z)), 0.0);`);
  body.push(`if (boxDist > ${g(hh * 0.1)}) return boxDist;`);
  // Glyph space: origin at the left edge, y down.
  body.push(`vec2 q = vec2(gp.x + ${g(gw / 2)}, -(gp.y - ${g((ga + gd) / 2)}));`);
  body.push(`float minD = 1.0e30;`);
  body.push(`float w = 0.0;`);
  // Large runs must share a loop body. Inlining a Newton solve for every
  // glyph edge at every SDF call site can stall browser shader compilation.
  if (segs.length > 4) {
    const edges = segs.map(s => `vec4(${g(s.x0)}, ${g(s.y0)}, ${g(s.x1)}, ${g(s.y1)})`);
    // Constant arrays are faster on WebGL 2. GLSL ES 1.00 needs element
    // assignments instead and has no non-square matrix type.
    body.push('#if __VERSION__ >= 300');
    body.push(`const vec4 lines[${edges.length}] = vec4[](${edges.join(',')});`);
    body.push('#else');
    body.push(`vec4 lines[${edges.length}];`);
    edges.forEach((edge, i) => body.push(`lines[${i}] = ${edge};`));
    body.push('#endif');
    body.push(`for (int i = 0; i < ${edges.length}; ++i) glyph_accLine(q, lines[i].xy, lines[i].zw, minD, w);`);
  } else for (const s of segs) {
    body.push(`glyph_accLine(q, vec2(${g(s.x0)}, ${g(s.y0)}), vec2(${g(s.x1)}, ${g(s.y1)}), minD, w);`);
  }
  if (bezs.length > 1) {
    body.push('#if __VERSION__ >= 300');
    const curves = bezs.map(b => `mat3x2(${[b.x0,b.y0,b.x1,b.y1,b.x2,b.y2].map(g).join(',')})`);
    body.push(`const mat3x2 curves[${curves.length}] = mat3x2[](${curves.join(',')});`);
    body.push(`for (int i = 0; i < ${curves.length}; ++i) glyph_accBez(q, curves[i][0], curves[i][1], curves[i][2], minD, w);`);
    body.push('#else');
    body.push(`vec2 curves[${3 * bezs.length}];`);
    bezs.forEach((b, i) => {
      body.push(`curves[${3*i}] = vec2(${g(b.x0)}, ${g(b.y0)});`);
      body.push(`curves[${3*i+1}] = vec2(${g(b.x1)}, ${g(b.y1)});`);
      body.push(`curves[${3*i+2}] = vec2(${g(b.x2)}, ${g(b.y2)});`);
    });
    body.push(`for (int i = 0; i < ${bezs.length}; ++i) glyph_accBez(q, curves[3*i], curves[3*i+1], curves[3*i+2], minD, w);`);
    body.push('#endif');
  } else for (const b of bezs) {
    body.push(
      `glyph_accBez(q, vec2(${g(b.x0)}, ${g(b.y0)}), vec2(${g(b.x1)}, ${g(b.y1)}), vec2(${g(b.x2)}, ${g(b.y2)}), minD, w);`,
    );
  }
  body.push(`float d2d = (w != 0.0 ? -1.0 : 1.0) * minD;`);
  body.push(`float dz = abs(gp.z) - halfDepth;`);
  body.push(`if (d2d < 0.0 && dz < 0.0) return max(d2d, dz);`);
  body.push(`return length(vec2(max(d2d, 0.0), max(dz, 0.0)));`);

  const fnName = `sdf_glyph_${helperCounter++}`;
  helperFunctions.push(`float ${fnName}(vec3 gp, float halfDepth) {\n  ${body.join('\n  ')}\n}`);
  return fnName;
}

function emitProfileDistanceHelper(profile: Extract<SDFNode, { kind: 'extrude' }>['profile'], ignoreAxisEdges = false): string {
  if (!glyphHelpersEmitted) {
    helperFunctions.push(GLYPH_HELPERS);
    glyphHelpersEmitted = true;
  }
  const body: string[] = [];
  const loops = [profile.outer, ...profile.holes];
  const loopBulges = [profile.bulges, ...(profile.holeBulges ?? [])];
  loops.forEach((loop, li) => {
    body.push(`float pd${li} = 1.0e30;`, `float pw${li} = 0.0;`);
    // Keep large straight-sided branches compact. Inlining every edge at
    // every ray-march call site can dominate shader compilation time.
    if (!ignoreAxisEdges && loop.length >= 6 && !loopBulges[li]?.some(Boolean)) {
      body.push(`vec2 points${li}[${loop.length + 1}];`);
      [...loop, loop[0]].forEach(([x, y], i) => {
        body.push(`points${li}[${i}] = vec2(${g(x)}, ${g(y)});`);
      });
      body.push(`for (int i = 0; i < ${loop.length}; ++i) glyph_accLine(q, points${li}[i], points${li}[i+1], pd${li}, pw${li});`);
    } else loop.forEach((a, i) => {
      const b = loop[(i + 1) % loop.length];
      const bulge = loopBulges[li]?.[i] || 0;
      if (bulge) {
        const arc = arcGeometry(a, b, bulge), tag = `${li}_${i}`, positive = arc.sweep > 0;
        body.push(`vec2 pac_${tag} = vec2(${g(arc.center[0])}, ${g(arc.center[1])});`);
        body.push(`vec2 pav_${tag} = q - pac_${tag};`);
        body.push(`float paa_${tag} = atan(pav_${tag}.y, pav_${tag}.x);`);
        body.push(`float pad_${tag} = mod(${positive ? `paa_${tag} - ${g(arc.start)}` : `${g(arc.start)} - paa_${tag}`} + 6.28318530718, 6.28318530718);`);
        body.push(`bool paon_${tag} = pad_${tag} <= ${g(Math.abs(arc.sweep))} + 1.0e-6;`);
        body.push(`float pard_${tag} = abs(length(pav_${tag}) - ${g(arc.radius)});`);
        body.push(`float paend_${tag} = min(length(q - vec2(${g(a[0])}, ${g(a[1])})), length(q - vec2(${g(b[0])}, ${g(b[1])})));`);
        body.push(`pd${li} = min(pd${li}, paon_${tag} ? pard_${tag} : paend_${tag});`);
        body.push(`float pay_${tag} = q.y - ${g(arc.center[1])};`);
        body.push(`if (abs(pay_${tag}) < ${g(arc.radius)}) {`);
        body.push(`  float pax_${tag} = sqrt(max(0.0, ${g(arc.radius * arc.radius)} - pay_${tag} * pay_${tag}));`);
        for (const side of [-1, 1]) {
          const suffix = side < 0 ? 'n' : 'p';
          body.push(`  float pai_${tag}_${suffix} = ${g(arc.center[0])} ${side < 0 ? '-' : '+'} pax_${tag};`);
          body.push(`  float pat_${tag}_${suffix} = atan(pay_${tag}, ${side < 0 ? '-' : ''}pax_${tag});`);
          body.push(`  float pas_${tag}_${suffix} = mod(${positive ? `pat_${tag}_${suffix} - ${g(arc.start)}` : `${g(arc.start)} - pat_${tag}_${suffix}`} + 6.28318530718, 6.28318530718);`);
          body.push(`  if (pai_${tag}_${suffix} > q.x && pas_${tag}_${suffix} <= ${g(Math.abs(arc.sweep))} + 1.0e-6) pw${li} += ${positive === (side > 0) ? '1.0' : '-1.0'};`);
        }
        body.push('}');
        return;
      }
      if (ignoreAxisEdges && a[0] === 0 && b[0] === 0) {
        body.push(`pw${li} += glyph_windLine(q, vec2(${g(a[0])}, ${g(a[1])}), vec2(${g(b[0])}, ${g(b[1])}));`);
        return;
      }
      body.push(`glyph_accLine(q, vec2(${g(a[0])}, ${g(a[1])}), vec2(${g(b[0])}, ${g(b[1])}), pd${li}, pw${li});`);
    });
    body.push(`pd${li} *= (pw${li} != 0.0 ? -1.0 : 1.0);`);
  });
  body.push('float d2d = pd0;');
  for (let i = 1; i < loops.length; i++) body.push(`d2d = max(d2d, -pd${i});`);
  body.push('return d2d;');
  const fnName = `sdf_profile_${helperCounter++}`;
  helperFunctions.push(`float ${fnName}(vec2 q) {\n  ${body.join('\n  ')}\n}`);
  return fnName;
}

function emitNodeInner(node: SDFNode, pVar: string, lines: string[], distancePart: boolean, bendChild?: string): string {
  const result = nextVar();

  switch (node.kind) {
    case 'box': {
      lines.push(`vec3 q_${result} = abs(${pVar}) - vec3(${up(node.size[0]/2)}, ${up(node.size[1]/2)}, ${up(node.size[2]/2)});`);
      lines.push(`float ${result} = length(max(q_${result}, 0.0)) + min(max(q_${result}.x, max(q_${result}.y, q_${result}.z)), 0.0);`);
      return result;
    }
    case 'sphere':
      lines.push(`float ${result} = length(${pVar}) - ${up(node.radius)};`);
      return result;
    case 'cylinder': {
      lines.push(`vec2 cd_${result} = abs(vec2(length(${pVar}.xz), ${pVar}.y)) - vec2(${up(node.radius)}, ${up(node.height / 2)});`);
      lines.push(`float ${result} = min(max(cd_${result}.x, cd_${result}.y), 0.0) + length(max(cd_${result}, 0.0));`);
      return result;
    }
    case 'torus': {
      lines.push(`vec2 tq_${result} = vec2(length(${pVar}.xz) - ${up(node.major)}, ${pVar}.y);`);
      lines.push(`float ${result} = length(tq_${result}) - ${up(node.minor)};`);
      return result;
    }
    case 'cone': {
      // IQ sdCappedCone: base radius r at y=-h/2, apex (radius 0) at y=+h/2
      const r1 = up(node.radius);
      const hh = up(node.height / 2);
      lines.push(`float cq_${result} = length(${pVar}.xz);`);
      // ca: distance to nearest cap edge (top or bottom)
      lines.push(`vec2 cca_${result} = vec2(cq_${result} - min(cq_${result}, (${pVar}.y < 0.0) ? ${r1} : 0.0), abs(${pVar}.y) - ${hh});`);
      // cb: distance to the slanted surface. Project (q,y) onto the line from base-edge to apex
      lines.push(`vec2 cbA_${result} = vec2(cq_${result}, ${pVar}.y) - vec2(${r1}, -${hh});`);
      lines.push(`vec2 cbB_${result} = vec2(-${r1}, 2.0 * ${hh});`);
      lines.push(`float cbt_${result} = clamp(dot(cbA_${result}, cbB_${result}) / dot(cbB_${result}, cbB_${result}), 0.0, 1.0);`);
      lines.push(`vec2 ccb_${result} = cbA_${result} - cbB_${result} * cbt_${result};`);
      // Sign: negative if inside both tests
      lines.push(`float cs_${result} = (ccb_${result}.x < 0.0 && cca_${result}.y < 0.0) ? -1.0 : 1.0;`);
      lines.push(`float ${result} = cs_${result} * sqrt(min(dot(cca_${result}, cca_${result}), dot(ccb_${result}, ccb_${result})));`);
      return result;
    }
    case 'capsule': {
      // max(0, ...): below height = 2*radius the segment degenerates to a
      // point.  Without it clamp() gets min > max, which is undefined in GLSL.
      lines.push(`float chh_${result} = max(0.0, ${up(node.height)} * 0.5 - ${up(node.radius)});`);
      lines.push(`float cpy_${result} = clamp(${pVar}.y, -chh_${result}, chh_${result});`);
      lines.push(`float ${result} = length(vec3(${pVar}.x, ${pVar}.y - cpy_${result}, ${pVar}.z)) - ${up(node.radius)};`);
      return result;
    }
    case 'ellipsoid': {
      // Ellipsoid as the scaled sphere it is — see evaluate.ts for why the
      // sharper Quilez form is not used: it is not 1-Lipschitz, and its
      // Lipschitz clamp collapses to exactly this expression.
      const sx = up(node.size[0]/2), sy = up(node.size[1]/2), sz = up(node.size[2]/2);
      lines.push(`vec3 ep_${result} = ${pVar} / vec3(${sx}, ${sy}, ${sz});`);
      lines.push(`float ek0_${result} = length(ep_${result});`);
      lines.push(`float ${result} = (ek0_${result} - 1.0) * min(min(${sx}, ${sy}), ${sz});`);
      return result;
    }
    case 'extrude': {
      const fn = emitProfileDistanceHelper(node.profile);
      const zMin = node.zMin ?? -node.depth / 2, zMax = node.zMax ?? node.depth / 2;
      const slope = Math.tan((node.taper ?? 0) * Math.PI / 180);
      const uv = node.plane === 'xz' ? `${pVar}.xz` : node.plane === 'yz' ? `${pVar}.yz` : `${pVar}.xy`;
      const normal = node.plane === 'xz' ? `${pVar}.y` : node.plane === 'yz' ? `${pVar}.x` : `${pVar}.z`;
      lines.push(`float ez_${result} = clamp(${normal}, ${up(zMin)}, ${up(zMax)});`);
      lines.push(`float pe_${result} = (${fn}(${uv}) + (ez_${result} - ${up(zMin)}) * ${up(slope)}) / ${up(Math.hypot(1, slope))};`);
      if ((node.wallThickness ?? 0) > 0) lines.push(`pe_${result} = abs(pe_${result}) - ${up(node.wallThickness! / 2)};`);
      lines.push(`float pz_${result} = max(${up(zMin)} - ${normal}, ${normal} - ${up(zMax)});`);
      lines.push(`float ${result} = min(max(pe_${result}, pz_${result}), 0.0) + length(max(vec2(pe_${result}, pz_${result}), 0.0));`);
      return result;
    }
    case 'revolve': {
      const fn = emitProfileDistanceHelper(node.profile, true);
      let axial: string, u: string, v: string;
      if (node.frame) {
        const vector = (value: [number, number, number]) => `vec3(${up(value[0])}, ${up(value[1])}, ${up(value[2])})`;
        lines.push(`vec3 rq_${result} = ${pVar} - ${vector(node.frame.origin)};`);
        axial = `dot(rq_${result}, ${vector(node.frame.axial)})`;
        u = `dot(rq_${result}, ${vector(node.frame.radial)})`;
        v = `dot(rq_${result}, ${vector(node.frame.normal)})`;
      } else {
        axial = node.axis === 'x' ? `${pVar}.x` : node.axis === 'z' ? `${pVar}.z` : `${pVar}.y`;
      const planeAxes = node.plane === 'xz' ? ['x', 'z'] : node.plane === 'yz' ? ['y', 'z'] : ['x', 'y'];
      const other = planeAxes.find((candidate) => candidate !== node.axis);
      const normalAxis = ['x', 'y', 'z'].find((candidate) => !planeAxes.includes(candidate));
      const uAxis = planeAxes.includes(node.axis) && other ? other : node.axis === 'x' ? 'y' : 'x';
      const vAxis = planeAxes.includes(node.axis) && normalAxis ? normalAxis : node.axis === 'z' ? 'y' : 'z';
        u = `${pVar}.${uAxis}`; v = `${pVar}.${vAxis}`;
      }
      lines.push(`vec2 rv_${result} = vec2(${u}, ${v});`);
      lines.push(`float rl_${result} = length(rv_${result});`);
      lines.push(`float rp_${result} = ${fn}(vec2(rl_${result}, ${axial}));`);
      if (node.angle >= 360) lines.push(`float ${result} = rp_${result};`);
      else {
        lines.push(`float rh_${result} = ${up(node.angle)} * 0.00872664626;`);
        lines.push(`vec2 rr0_${result} = vec2(cos(rh_${result}), sin(rh_${result}));`);
        lines.push(`vec2 rr1_${result} = vec2(rr0_${result}.x, -rr0_${result}.y);`);
        lines.push(`float rs_${result} = min(length(rv_${result} - rr0_${result} * max(0.0, dot(rv_${result}, rr0_${result}))), length(rv_${result} - rr1_${result} * max(0.0, dot(rv_${result}, rr1_${result}))));`);
        lines.push(`rs_${result} *= abs(atan(rv_${result}.y, rv_${result}.x)) <= rh_${result} ? -1.0 : 1.0;`);
        lines.push(`float ${result} = max(rp_${result}, rs_${result});`);
      }
      return result;
    }
    case 'union': {
      if (node.k <= SDF_PARAM_EPSILON && (node.a.kind === 'union' || node.b.kind === 'union') &&
          emitUnionPlan(node, pVar, result, lines)) return result;
      if (node.k <= SDF_PARAM_EPSILON) return emitSharpBoolean(node, pVar, result, lines);
      const a = emitNode(node.a, pVar, lines);
      const b = emitNode(node.b, pVar, lines);
      lines.push(`float h_${result} = clamp(0.5 + 0.5 * (${b} - ${a}) / ${up(node.k)}, 0.0, 1.0);`);
      lines.push(`float ${result} = mix(${b}, ${a}, h_${result}) - ${up(node.k)} * h_${result} * (1.0 - h_${result});`);
      return result;
    }
    case 'subtract': {
      if (node.k <= SDF_PARAM_EPSILON) return emitSharpBoolean(node, pVar, result, lines);
      const a = emitNode(node.a, pVar, lines);
      const b = emitNode(node.b, pVar, lines);
      lines.push(`float h_${result} = clamp(0.5 - 0.5 * (${a} + ${b}) / ${up(node.k)}, 0.0, 1.0);`);
      lines.push(`float ${result} = mix(${a}, -${b}, h_${result}) + ${up(node.k)} * h_${result} * (1.0 - h_${result});`);
      return result;
    }
    case 'intersect': {
      const a = emitNode(node.a, pVar, lines);
      const b = emitNode(node.b, pVar, lines);
      if (node.k > SDF_PARAM_EPSILON) {
        lines.push(`float h_${result} = clamp(0.5 - 0.5 * (${b} - ${a}) / ${up(node.k)}, 0.0, 1.0);`);
        lines.push(`float ${result} = mix(${b}, ${a}, h_${result}) + ${up(node.k)} * h_${result} * (1.0 - h_${result});`);
      } else {
        lines.push(`float ${result} = max(${a}, ${b});`);
      }
      return result;
    }
    case 'hull': {
      lines.push(`float ${result} = -1.0e30;`);
      for (const plane of node.planes) {
        lines.push(`${result} = max(${result}, dot(${pVar}, vec3(${up(plane.normal[0])}, ${up(plane.normal[1])}, ${up(plane.normal[2])})) - ${up(plane.offset)});`);
      }
      return result;
    }
    case 'shell': {
      const child = emitDistanceFunction(node.child);
      lines.push(`float ${result} = (abs(${child}(${pVar})) - ${up(node.thickness / 2)}) / ${up(fieldScale(node.child) * MODIFIER_DISTANCE_SAFETY)};`);
      return result;
    }
    case 'offset': {
      if (Math.abs(node.distance) <= SDF_PARAM_EPSILON) return emitNode(node.child, pVar, lines);
      const child = emitDistanceFunction(node.child);
      lines.push(`float ${result} = (${child}(${pVar}) - ${up(node.distance)}) / ${up(fieldScale(node.child) * MODIFIER_DISTANCE_SAFETY)};`);
      return result;
    }
    case 'round': {
      if (node.radius <= SDF_PARAM_EPSILON) return emitNode(node.child, pVar, lines);
      const child = emitDistanceFunction(node.child);
      lines.push(`float ${result} = (${child}(${pVar}) - ${up(node.radius)}) / ${up(fieldScale(node.child) * MODIFIER_DISTANCE_SAFETY)};`);
      return result;
    }
    case 'chamfer': {
      if (node.distance <= SDF_PARAM_EPSILON) return emitNode(node.child, pVar, lines);
      const child = emitDistanceFunction(node.child);
      const e = `ce_${result}`;
      const grad = `cg_${result}`;
      lines.push(`float ${e} = 0.001;`);
      lines.push(`vec3 ${grad} = vec3(
        ${child}(${pVar} + vec3(${e}, 0.0, 0.0)) - ${child}(${pVar} - vec3(${e}, 0.0, 0.0)),
        ${child}(${pVar} + vec3(0.0, ${e}, 0.0)) - ${child}(${pVar} - vec3(0.0, ${e}, 0.0)),
        ${child}(${pVar} + vec3(0.0, 0.0, ${e})) - ${child}(${pVar} - vec3(0.0, 0.0, ${e}))
      );`);
      lines.push(`float cs_${result} = length(${grad}) > 1e-12 ? max(max(abs(${grad}.x), abs(${grad}.y)), abs(${grad}.z)) / length(${grad}) : 1.0;`);
      lines.push(`float ${result} = (${child}(${pVar}) - ${up(node.distance)} * cs_${result}) / ${up(fieldScale(node.child) * MODIFIER_DISTANCE_SAFETY)};`);
      return result;
    }
    case 'draft': {
      if (Math.abs(node.angle) <= SDF_PARAM_EPSILON) {
        return distancePart ? emitDistanceTerm(node.child, pVar, lines) : emitNode(node.child, pVar, lines);
      }
      const child = emitDistanceFunction(node.child);
      const bounds = computeBounds(node.child);
      const index = node.axis === 'x' ? 0 : node.axis === 'z' ? 2 : 1;
      const component = `${pVar}.${node.axis}`;
      const slope = up(Math.tan(node.angle * Math.PI / 180));
      const reference = up(node.reference);
      const scale = fieldScale(node);
      const divisor = up(scale);
      const wall = (p: string) => `(${child}(${p}) - ${slope} * (${p}.${node.axis} - ${reference})) / ${divisor}`;
      if (distancePart) {
        // The exact axial caps must not contribute to the wall gradient.
        const wallFn = `sdf_wall_${helperCounter++}`;
        helperFunctions.push(`float ${wallFn}(vec3 wp) { return ${wall('wp')}; }`);
        lines.push(`float dw_${result} = ${emitCorrectedDistance(wallFn, scale)}(${pVar});`);
      } else {
        lines.push(`float dw_${result} = ${wall(pVar)};`);
      }
      lines.push(`float ${result} = max(dw_${result}, max(${up(bounds.min[index])} - ${component}, ${component} - ${up(bounds.max[index])}));`);
      return result;
    }
    case 'twist': {
      if (Math.abs(node.angle) <= SDF_PARAM_EPSILON) return emitNode(node.child, pVar, lines);
      const tp = `twp_${result}`;
      const coordinate = `${pVar}.${node.axis}`;
      lines.push(`float twa_${result} = -clamp((${coordinate} - ${up(node.origin)}) / ${up(node.extent)}, -0.5, 0.5) * ${up(node.angle * Math.PI / 180)};`);
      lines.push(`float twc_${result} = cos(twa_${result}), tws_${result} = sin(twa_${result});`);
      lines.push(`vec3 ${tp} = ${pVar};`);
      if (node.axis === 'x') lines.push(`${tp}.yz = mat2(twc_${result}, tws_${result}, -tws_${result}, twc_${result}) * ${pVar}.yz;`);
      else if (node.axis === 'z') lines.push(`${tp}.xy = mat2(twc_${result}, tws_${result}, -tws_${result}, twc_${result}) * ${pVar}.xy;`);
      else lines.push(`${tp}.xz = mat2(twc_${result}, -tws_${result}, tws_${result}, twc_${result}) * ${pVar}.xz;`);
      const child = emitNode(node.child, tp, lines);
      lines.push(`float ${result} = ${child} / ${up(fieldScale(node))};`);
      return result;
    }
    case 'bend': {
      if (Math.abs(node.angle) <= SDF_PARAM_EPSILON) return emitNode(node.child, pVar, lines);
      const { axis, direction } = node;
      const { frame, innerRadius, innerEdge, bounds, rigid } = bendInfo(node);
      if (rigid) return emitNodeInner(rigid, pVar, lines, distancePart);
      const origin = up(node.origin), radius = up(frame.radius), half = up(frame.half);
      const sign = up(frame.sign), sin = up(frame.sin), cos = up(frame.cos);
      const a = up(innerRadius);
      const bp = `bp_${result}`;
      const endU = up(frame.endU);
      // Match sourceU/sourceV and limitBendStep. Local names are scoped
      // so nested bends can share the same projection code.
      lines.push(`float ${result};
{
  vec3 ${bp} = ${pVar};
  float u = ${pVar}.${axis} - ${origin};
  float w = ${sign} * ${pVar}.${direction};
  float along = abs(u) * ${cos} + w * ${sin} - ${endU};
  float v;
  if (along > 0.0) {
    v = w * ${cos} + ${up(frame.endV)} - abs(u) * ${sin};
  } else {
    float y = ${radius} - w;
    v = u == 0.0 ? w : w - u * (u / (length(vec2(u, y)) + y));
  }
  ${bp}.${direction} = ${sign} * v;
  float inward = v - ${up(innerEdge)};`);
      if (distancePart) {
        // Mirror bendProbe for the distance used by outer modifiers.
        lines.push(`  float t = max(inward, 0.0);
  float shift = t < ${a} ? t * t / (2.0 * ${a}) : t - 0.5 * ${a};
  w -= shift / ${cos};
  along = abs(u) * ${cos} + w * ${sin} - ${endU};`);
      } else {
        lines.push(`  vec3 gap = max(vec3(${bounds.min.map(up)}) - ${pVar}, ${pVar} - vec3(${bounds.max.map(up)}));
  ${result} = max(inward, max(gap.x, max(gap.y, gap.z)));
  if (inward < ${a}) {`);
      }
      lines.push(`  ${bp}.${axis} = ${origin} + (along > 0.0 ? (u < 0.0 ? -1.0 : 1.0) * (${half} + along)
    : (u == 0.0 ? 0.0 : atan(u, ${radius} - w) * ${radius}));`);
      const child = bendChild ? `${bendChild}(${bp})` : emitNode(node.child, bp, lines);
      if (distancePart) lines.push(`  ${result} = ${child};`);
      else lines.push(`    float d = ${child} / ${up(fieldScale(node))};
    if (d > 0.0 && inward + d > 0.0) d *= (2.0 * ${a} - inward) / (2.0 * ${a} + d);
    ${result} = max(${result}, d);
  }`);
      lines.push('}');
      return result;
    }
    case 'transform': {
      const tp = `tp_${result}`;
      const values = transformUniformValues(node);
      lines.push(`vec3 ${tp} = ${pVar} - vec3(${up(values[0])}, ${up(values[1])}, ${up(values[2])});`);
      // Always emit scale (uniform can change from 1 to non-1)
      lines.push(`${tp} = ${tp} / vec3(${up(values[3])}, ${up(values[4])}, ${up(values[5])});`);
      // Rotation as a 3x3 matrix (9 uniforms) — computed on CPU from Euler
      // angles, which keeps Euler decomposition out of the shader.
      //
      // evaluate.ts undoes the rotation by applying Rz(-rz), then Ry(-ry),
      // then Rx(-rx) to the point, so as a matrix the inverse is
      // Rx(-rx) * Ry(-ry) * Rz(-rz).  Composing it in the other order gives a
      // different orientation for any node with two or more non-zero angles,
      // which is how the viewport and the exported mesh came to disagree.
      // Multiplied out rather than hand-expanded so the order stays legible.
      const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = values.slice(6, 15);
      const r00=up(m00), r01=up(m01), r02=up(m02);
      const r10=up(m10), r11=up(m11), r12=up(m12);
      const r20=up(m20), r21=up(m21), r22=up(m22);
      lines.push(`${tp} = vec3(${r00}*${tp}.x + ${r01}*${tp}.y + ${r02}*${tp}.z, ${r10}*${tp}.x + ${r11}*${tp}.y + ${r12}*${tp}.z, ${r20}*${tp}.x + ${r21}*${tp}.y + ${r22}*${tp}.z);`);
      const start = lines.length;
      const cuts = sharpCutCount;
      const child = emitNode(node.child, tp, lines);
      const ms = up(values[15]);
      if (sharpCutCount !== cuts) {
        // Compare the contact against the hit threshold in world units.
        // Only distances measured inside this transform get its scale.
        lines.splice(start, 0, `float prevCut_${result} = cutContact; cutContact = 1e30;`);
        lines.push(`cutContact = min(prevCut_${result}, cutContact * ${ms});`);
      }
      lines.push(`float ${result} = ${child} * ${ms};`);
      return result;
    }
    case 'mirror': {
      const mp = `mp_${result}`;
      const absX = node.axes[0] ? `abs(${pVar}.x)` : `${pVar}.x`;
      const absY = node.axes[1] ? `abs(${pVar}.y)` : `${pVar}.y`;
      const absZ = node.axes[2] ? `abs(${pVar}.z)` : `${pVar}.z`;
      lines.push(`vec3 ${mp} = vec3(${absX}, ${absY}, ${absZ});`);
      const child = emitNode(node.child, mp, lines);
      lines.push(`float ${result} = ${child};`);
      return result;
    }
    case 'linearPattern': {
      // A live child can move or become anisotropic via uniform patches
      // without recompiling. Only narrow a window for a static child.
      const { axis: nax, hi, width: staticWidth, guard } = linearWindow(node);
      const live = hasLiveParams(node.child);
      const width = live ? node.count : staticWidth;
      const axVec = `vec3(${g(nax[0])}, ${g(nax[1])}, ${g(nax[2])})`;
      const fnName = distancePart ? emitDistanceFunction(node.child) : emitAsFunction(node.child);
      if (width < node.count) {
        lines.push(`float ldot_${result} = dot(${pVar}, ${axVec});`);
        lines.push(`float lbase_${result} = clamp(floor((ldot_${result} - ${up(hi)}) / ${up(node.spacing)}) - 1.0, 0.0, ${g(node.count - width)});`);
      }
      lines.push(`float ${result} = 1e10;`);
      lines.push(`for (int lj_${result} = 0; lj_${result} < ${width}; lj_${result}++) {`);
      lines.push(`  float lii_${result} = ${width < node.count ? `lbase_${result} + ` : ''}float(lj_${result});`);
      lines.push(`  vec3 q = ${pVar} - ${axVec} * (lii_${result} * ${up(node.spacing)});`);
      emitPatternCandidate(live ? null : guard, result, fnName, lines);
      lines.push(`}`);
      return result;
    }
    case 'circularPattern': {
      const window = circularWindow(node);
      const { isX, isZ, hiAng } = window;
      const live = hasLiveParams(node.child);
      const width = live ? node.count : window.width;
      const fnName = distancePart ? emitDistanceFunction(node.child) : emitAsFunction(node.child);
      const plane = isX ? 'yz' : isZ ? 'xy' : 'xz';
      // Rounding the sector to six decimals accumulates over a full turn.
      const sector = window.sector.toFixed(12);
      let index = `float(ci_${result})`;
      if (width < node.count) {
        const u = `${pVar}.${plane[0]}`, v = `${pVar}.${plane[1]}`;
        lines.push(`float cang_${result} = ${u} == 0.0 ? sign(${v}) * 1.57079632679 : atan(${v}, ${u});`);
        lines.push(`float cbase_${result} = floor((cang_${result} - ${up(hiAng)}) / ${sector}) - 1.0;`);
        index = `mod(cbase_${result} + ${index}, ${g(node.count)})`;
      }
      lines.push(`float ${result} = 1e10;`);
      lines.push(`for (int ci_${result} = 0; ci_${result} < ${width}; ci_${result}++) {`);
      lines.push(`  float ca_${result} = -${sector} * ${index};`);
      lines.push(`  float c = cos(ca_${result}), s = sin(ca_${result});`);
      lines.push(`  vec3 q = ${pVar};`);
      lines.push(`  q.${plane} = mat2(c, s, -s, c) * ${pVar}.${plane};`);
      emitPatternCandidate(live ? null : window.guard, result, fnName, lines);
      lines.push(`}`);
      return result;
    }
    case 'halfSpace': {
      const component = node.axis === 'x' ? 'x' : node.axis === 'y' ? 'y' : 'z';
      if (node.flip) {
        lines.push(`float ${result} = ${up(node.position)} - ${pVar}.${component};`);
      } else {
        lines.push(`float ${result} = ${pVar}.${component} - ${up(node.position)};`);
      }
      return result;
    }
    case 'text': {
      if (hasGlyphOutlines(node)) {
        const segs = node.glyphSegments || [];
        const bezs = node.glyphBeziers || [];
        const fn = emitGlyphHelper(node, segs, bezs);
        lines.push(`float ${result} = ${fn}(${pVar}, ${up(node.depth / 2)});`);
        return result;
      }
      // No outlines: both evaluators fall back to the same box.
      const charW = node.size * 0.6;
      const totalW = node.text.length * charW;
      lines.push(`vec3 qt_${result} = abs(${pVar}) - vec3(${up(totalW / 2)}, ${up(node.size / 2)}, ${up(node.depth / 2)});`);
      lines.push(`float ${result} = length(max(qt_${result}, 0.0)) + min(max(qt_${result}.x, max(qt_${result}.y, qt_${result}.z)), 0.0);`);
      return result;
    }
    case 'mesh': {
      const tex = registerMeshTexture(node);
      lines.push(`float ${result} = ${tex.fn}(${pVar});`);
      return result;
    }
    case '_far':
      lines.push(`float ${result} = 1e10;`);
      return result;
  }
}

// As for sharp booleans, reserve divergent guards for expensive static fields.
function emitPatternCandidate(guard: Guard | null, result: string, fnName: string, lines: string[]) {
  const prune = hotSourceIds && guard && guard.cost >= 24;
  if (prune) beginGuard(guard, 'q', result, result, lines);
  lines.push(`  ${result} = min(${result}, ${fnName}(q));`);
  if (prune) lines.push('}');
}

function emitNode(node: SDFNode, pVar: string, lines: string[], distancePart = false, bendChild?: string): string {
  const previous = currentSourceId;
  currentSourceId = sdfSourceId(node);
  try { return emitNodeInner(node, pVar, lines, distancePart, bendChild); }
  finally { currentSourceId = previous; }
}

export interface TextureData {
  name: string;
  width: number;
  height: number;
  data: number[];
  /** Bytes per texel: 1 for a single-channel map, 4 for RGBA. */
  channels: number;
}

export interface SDFCompileResult {
  glsl: string;
  paramCount: number;
  paramValues: number[];
  /** Editor node that owns each uniform slot; empty for synthetic nodes. */
  paramSourceIds: string[];
  sourceParamCount: number;
  textures: TextureData[];
  hasWarn: boolean;
}

/** Check if any node in the subtree has warn=true */
function hasWarnDescendant(node: SDFNode): boolean {
  if (node.warn) return true;
  if ('a' in node && 'b' in node) return hasWarnDescendant(node.a) || hasWarnDescendant(node.b);
  if ('child' in node) return hasWarnDescendant(node.child);
  return false;
}

/** Sentinel node that emits 1e10 (no surface) — used to blank non-warned branches */
const FAR_NODE: SDFNode = { kind: '_far' };

/**
 * Build a filtered copy of the tree that keeps only the path to warned
 * nodes.  Non-warned leaf branches are replaced with FAR_NODE so the
 * normal emitNode produces 1e10 there, while transforms/modifiers along
 * the path to warned geometry are preserved.
 */
function filterWarnTree(node: SDFNode): SDFNode {
  if (node.warn) return node; // whole subtree is warned — keep as-is

  if ('a' in node && 'b' in node) {
    const aHas = hasWarnDescendant(node.a);
    const bHas = hasWarnDescendant(node.b);
    if (!aHas && !bHas) return FAR_NODE;
    // Replace the full boolean with a union of the filtered branches
    // so that both warned sides contribute without the boolean's
    // subtract/intersect semantics removing warned surfaces.
    const fa = aHas ? filterWarnTree(node.a) : FAR_NODE;
    const fb = bHas ? filterWarnTree(node.b) : FAR_NODE;
    return { kind: 'union', a: fa, b: fb, k: 0 };
  }

  if ('child' in node) {
    if (!hasWarnDescendant(node.child)) return FAR_NODE;
    return { ...node, child: filterWarnTree(node.child) } as SDFNode;
  }

  // Leaf without warn
  return FAR_NODE;
}

// Compile SDF tree to GLSL with uniform parameters
export function generateSDFFunction(root: SDFNode, options?: { hotSourceIds?: Iterable<string> }): SDFCompileResult {
  varCounter = 0;
  paramIndex = 0;
  sourceParamCount = 0;
  paramValues = [];
  paramSourceIds = [];
  textures = [];
  helperFunctions = [];
  helperCounter = 0;
  sharpCutCount = 0;
  glyphHelpersEmitted = false;
  meshHelpersEmitted = false;
  hotSourceIds = options?.hotSourceIds ? new Set(options.hotSourceIds) : null;
  currentSourceId = undefined;
  const lines: string[] = [];
  const finalVar = emitNode(root, 'p', lines);

  // Check for warned subtrees and generate sdfWarn() if any exist.
  // Skip if root itself is warned — the entire shape is incomplete,
  // so there's nothing to localize. The tree UI handles that case.
  const hasWarn = !root.warn && hasWarnDescendant(root);
  let warnFunc = '';

  if (hasWarn) {
    const warnTree = filterWarnTree(root);
    const warnLines: string[] = [];
    const wv = emitNode(warnTree, 'p', warnLines);
    warnLines.push(`return ${wv};`);
    warnFunc = `\n\nfloat sdfWarn(vec3 p) {\n  ${warnLines.join('\n  ')}\n}`;
  }

  const count = Math.max(paramIndex, 1);
  const texDecls = textures.map((t) => `uniform sampler2D ${t.name};`).join('\n');
  const helpers = helperFunctions.join('\n\n');
  const glsl = `${texDecls}${texDecls ? '\n' : ''}${helpers}${helpers ? '\n\n' : ''}float sdf(vec3 p) {
  ${lines.join('\n  ')}
  return ${finalVar};
}${warnFunc}`;

  return { glsl, paramCount: count, paramValues: [...paramValues], paramSourceIds: [...paramSourceIds], sourceParamCount, textures: [...textures], hasWarn };
}

// Legacy: baked constants for export (no uniforms)
export function generateGLSL(root: SDFNode): string {
  const result = generateSDFFunction(root);
  let sdfBody = result.glsl;
  for (let i = result.paramCount - 1; i >= 0; i--) {
    sdfBody = sdfBody.split(`u_p[${i}]`).join(g(result.paramValues[i]));
  }

  return `
precision highp float;

uniform float u_z;
uniform vec3 u_bbMin;
uniform vec3 u_bbMax;
uniform vec2 u_resolution;

${sdfBody}

void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec3 p = mix(u_bbMin, u_bbMax, vec3(uv, u_z));
  float d = sdf(p);
  gl_FragColor = vec4(d, 0.0, 0.0, 1.0);
}
`;
}
