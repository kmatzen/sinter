import { test, expect } from '@playwright/test';
import { generateSDFFunction } from '../src/worker/sdf/codegen';
import { evaluateSDF } from '../src/worker/sdf/evaluate';
import { computeBounds } from '../src/worker/sdf/bounds';
import { bakeMeshField } from '../src/worker/sdf/meshField';
import { buildHullPlanes } from '../src/worker/sdf/hull';
import type { BBox, SDFNode, Vec3 } from '../src/worker/sdf/types';

/**
 * Differential test between the two evaluators.
 *
 * The viewport ray-marches GLSL emitted by codegen.ts; the mesher and every
 * export walk the TypeScript evaluator in evaluate.ts.  Nothing checks that
 * they agree, and they have silently disagreed before — the ellipsoid had a
 * different formula on each side (#71), so the preview and the printed part
 * were different solids.  A test that only inspects one side cannot see it.
 *
 * The shader is rendered to a float texture, one z-slice at a time, and read
 * back for comparison against the CPU evaluator on the same grid.
 */

/** Bake the uniform array into the source, the way generateGLSL does. */
function bakedShader(root: SDFNode, cold = false): { src: string; textures: { name: string; width: number; height: number; data: number[]; channels: number }[] } {
  const r = generateSDFFunction(root, cold ? { hotSourceIds: [] } : undefined);
  if (cold) expect(r.glsl).toContain('gap_');
  let src = r.glsl;
  for (let i = r.paramCount - 1; i >= 0; i--) {
    const v = r.paramValues[i] ?? 0;
    src = src.split(`u_p[${i}]`).join(v.toFixed(9));
  }
  return { src, textures: r.textures };
}

const FRAG = (sdfSource: string) => `precision highp float;
uniform float u_z;
uniform vec3 u_bbMin;
uniform vec3 u_bbMax;
uniform vec2 u_resolution;

${sdfSource}

void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  vec3 p = mix(u_bbMin, u_bbMax, vec3(uv, u_z));
  gl_FragColor = vec4(sdf(p), 0.0, 0.0, 1.0);
}`;

/**
 * Text used to be the one node where the two evaluators computed different
 * functions: `codegen.ts` emitted a box approximation while `evaluate.ts`
 * walked real glyph outlines whenever it had them (#85).  A text node with
 * outlines rendered as a rectangular slab and exported as letterforms.
 *
 * The shader now walks the same outlines, so this is an ordinary assertion
 * rather than the `test.fail` it was.  It is the *only* check on that
 * transcription — the glyph helpers in codegen exist nowhere else — so it
 * carries both a straight-edged glyph and a curved one.
 */
const TEXT_WITH_GLYPHS: SDFNode = {
  kind: 'text', text: 'L', size: 20, depth: 6, font: 'sans-serif',
  // A plain 'L': outlines that are nothing like the box the shader draws.
  glyphSegments: [
    { type: 'L', x0: 2, y0: 0, x1: 2, y1: 18 },
    { type: 'L', x0: 2, y0: 18, x1: 6, y1: 18 },
    { type: 'L', x0: 6, y0: 18, x1: 6, y1: 4 },
    { type: 'L', x0: 6, y0: 4, x1: 14, y1: 4 },
    { type: 'L', x0: 14, y0: 4, x1: 14, y1: 0 },
    { type: 'L', x0: 14, y0: 0, x1: 2, y1: 0 },
  ],
  glyphWidth: 16, glyphAscent: 18, glyphDescent: 0,
};

/**
 * A glyph made of quadratic beziers, because the straight 'L' above exercises
 * none of `glyph_distBez`'s sample-then-Newton search or `glyph_windBez`'s
 * subdivided crossing count — the parts of the transcription most likely to
 * drift, since both carry iteration counts that have to match exactly.
 *
 * An 'O': an outer ring wound one way and an inner ring wound the other, so a
 * winding rule that merely counts crossings without their sign reports the
 * counter solid, not a hole.
 */
const TEXT_WITH_CURVES: SDFNode = {
  kind: 'text', text: 'O', size: 20, depth: 6, font: 'sans-serif',
  glyphBeziers: [
    // Outer ring, counter-clockwise in glyph space (y down).
    { type: 'Q', x0: 9, y0: 1, x1: 16, y1: 1, x2: 16, y2: 9 },
    { type: 'Q', x0: 16, y0: 9, x1: 16, y1: 17, x2: 9, y2: 17 },
    { type: 'Q', x0: 9, y0: 17, x1: 2, y1: 17, x2: 2, y2: 9 },
    { type: 'Q', x0: 2, y0: 9, x1: 2, y1: 1, x2: 9, y2: 1 },
    // Inner ring, wound the other way, so it subtracts.
    { type: 'Q', x0: 9, y0: 5, x1: 6, y1: 5, x2: 6, y2: 9 },
    { type: 'Q', x0: 6, y0: 9, x1: 6, y1: 13, x2: 9, y2: 13 },
    { type: 'Q', x0: 9, y0: 13, x1: 12, y1: 13, x2: 12, y2: 9 },
    { type: 'Q', x0: 12, y0: 9, x1: 12, y1: 5, x2: 9, y2: 5 },
  ],
  glyphWidth: 18, glyphAscent: 18, glyphDescent: 0,
};

/**
 * An imported mesh (#87). Both evaluators sample the *same baked grid* — the
 * CPU from a Float32Array, the GPU from a 16-bit atlas texture built from it —
 * so this checks that the two trilinear implementations and the atlas
 * addressing agree. That is the whole design: a mesh node is stored as a field
 * precisely so it cannot become another #85, where one node kind meant a
 * different solid on each side.
 */
const MESH_BOX: SDFNode = (() => {
  const v: [number, number, number][] = [
    [-9, -7, -5], [9, -7, -5], [9, 7, -5], [-9, 7, -5],
    [-9, -7, 5], [9, -7, 5], [9, 7, 5], [-9, 7, 5],
  ];
  const faces: [number, number, number][] = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [3, 7, 6], [3, 6, 2],
    [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
  ];
  const positions = new Float32Array(faces.length * 9);
  faces.forEach((f, i) => f.forEach((idx, k) => positions.set(v[idx], i * 9 + k * 3)));
  return { kind: 'mesh', field: bakeMeshField(positions, 32) };
})();

const profilePart: SDFNode = {
  kind: 'transform', tx: 14, ty: 0, tz: 0, rx: 0, ry: 0, rz: 24, sx: 1.5, sy: 1, sz: 1,
  child: { kind: 'extrude', depth: 8, profile: {
    outer: Array.from({ length: 24 }, (_, i) => [6 * Math.cos(i * Math.PI / 12), 6 * Math.sin(i * Math.PI / 12)]),
    holes: [],
  } },
};

const CASES: [name: string, tree: SDFNode, cold?: boolean, sampleBox?: BBox][] = [
  ['spatially grouped profiles', Array.from({ length: 8 }, (_, i): SDFNode => ({
    kind: 'transform', tx: (i * 3 % 8 - 3.5) * 5, ty: 0, tz: 0, rx: 0, ry: 0, rz: i * 15,
    sx: 1, sy: 1.25, sz: 1, child: { kind: 'extrude', depth: 4, profile: {
      outer: [[-2,0],[-1,-2],[1,-2],[2,0],[1,2],[-1,2]], holes: [],
    } },
  })).reduce((a, b): SDFNode => ({ kind: 'union', k: 0, a, b })), true],
  ['pruned union', { kind: 'union', a: { kind: 'sphere', radius: 12 }, b: profilePart, k: 0 }, true],
  ['pruned cutter', { kind: 'subtract', a: { kind: 'box', size: [36, 20, 10] }, b: profilePart, k: 0 }, true],
  ['box', { kind: 'box', size: [30, 20, 40] }],
  ['sphere', { kind: 'sphere', radius: 14 }],
  ['cylinder', { kind: 'cylinder', radius: 10, height: 25 }],
  ['torus', { kind: 'torus', major: 14, minor: 4 }],
  ['capsule', { kind: 'capsule', radius: 6, height: 30 }],
  ['capsule degenerate', { kind: 'capsule', radius: 10, height: 5 }],
  ['ellipsoid', { kind: 'ellipsoid', size: [60, 10, 20] }],
  ['profile extrude with hole', { kind: 'extrude', depth: 8, profile: {
    outer: [[-16, -12], [16, -12], [16, 12], [-16, 12]],
    holes: [[[-5, -5], [-5, 5], [5, 5], [5, -5]]],
  } }],
  ['native arc profile extrude', { kind: 'extrude', depth: 6, profile: {
    outer: [[0, 0], [12, 0], [12, 10], [0, 10]], holes: [], bulges: [0, 1, 0, 0],
  } }],
  ['tapered thin two-sided XZ profile extrude', { kind: 'extrude', depth: 11, zMin: -4, zMax: 7, taper: -8, wallThickness: 1.5, plane: 'xz', profile: {
    outer: [[-12, -9], [12, -9], [12, 9], [-12, 9]], holes: [],
  } }],
  ['partial YZ profile revolve', { kind: 'revolve', axis: 'y', angle: 140, plane: 'yz', profile: {
    outer: [[0, -10], [8, -10], [14, -5], [14, 5], [8, 10], [0, 10]], holes: [],
  } }],
  ['selected profile-edge revolve', { kind: 'revolve', axis: 'y', angle: 210, plane: 'xy',
    frame: { origin: [2, 1, 0], axial: [-1, 0, 0], radial: [0, 1, 0], normal: [0, 0, 1] },
    profile: { outer: [[0, 0], [0, -4], [3, -4], [3, 0]], holes: [] },
  }],
  ['round(ellipsoid)', { kind: 'round', radius: 6, child: { kind: 'ellipsoid', size: [60, 10, 20] } }],
  ['round(union(box, draft))', {
    kind: 'round', radius: 0.23, child: {
      kind: 'union', k: 0,
      a: { kind: 'box', size: [2, 2, 2] },
      b: { kind: 'draft', child: { kind: 'sphere', radius: 1 }, angle: 5, axis: 'x', reference: 0 },
    },
  }],
  ['round(draft) at the cap seam', {
    kind: 'round', radius: 3,
    child: { kind: 'draft', child: { kind: 'sphere', radius: 1 }, angle: 5, axis: 'x', reference: 0 },
  }],
  ['round(circularPattern(drafted cone))', {
    kind: 'round', radius: 3.0012644455614654,
    child: {
      kind: 'circularPattern', axis: [1, 0, 0], count: 2,
      child: {
        kind: 'draft', axis: 'x', angle: 0.0000010000000000000002, reference: 0,
        child: { kind: 'cone', radius: 1, height: 2 },
      },
    },
  }],
  ['chamfer(box)', { kind: 'chamfer', distance: 4, child: { kind: 'box', size: [30, 20, 40] } }],
  ['draft(box)', { kind: 'draft', axis: 'y', angle: 12, reference: 0, child: { kind: 'box', size: [30, 20, 40] } }],
  ['twist(translated box)', { kind: 'twist', axis: 'y', angle: 120, origin: 0, extent: 30, child: { kind: 'transform', child: { kind: 'box', size: [12, 24, 8] }, tx: 8, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1 } }],
  ['bend(translated box)', { kind: 'bend', axis: 'y', direction: 'x', angle: 70, origin: 0, extent: 30, child: { kind: 'transform', child: { kind: 'box', size: [8, 40, 10] }, tx: 3, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1 } }],
  ['offset on a rigid bend tail', {
    kind: 'offset', distance: 1, child: {
      kind: 'bend', axis: 'y', direction: 'x', angle: 60, origin: 30, extent: 10,
      child: { kind: 'sphere', radius: 4 },
    },
  }],
  ['offset near the bend center', {
    kind: 'offset', distance: 1, child: {
      kind: 'bend', axis: 'y', direction: 'x', angle: 120, origin: 0, extent: 10,
      child: { kind: 'sphere', radius: 4 },
    },
  }, false, { min: [2.67, -1.55, 3.1], max: [5.87, 1.65, 5.1] }],
  // The old endpoint switch crosses x ≈ -34.687 at y = 1, outside the
  // sphere's computed bounds. Pixel (15, 15) samples the repro at (-35, 1, 0).
  ['bend negative endpoint overlap', {
    kind: 'bend', axis: 'y', direction: 'x', angle: -60, origin: 10, extent: 20,
    child: { kind: 'sphere', radius: 1 },
  }, false, { min: [-36.55, -0.55, -1], max: [-33.35, 2.65, 1] }],
  // Beyond 90 degrees the overlap can cut through the solid itself. The
  // lower tail carries this sphere across the switch near (-6.52, 19.06).
  ['bend 120 degrees across the lower tail', {
    kind: 'bend', axis: 'x', direction: 'y', angle: 120, origin: 10, extent: 20,
    child: {
      kind: 'transform', child: { kind: 'sphere', radius: 2 },
      tx: -16.5, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
    },
  }, false, { min: [-10.5, 15, -2], max: [-2.5, 23, 2] }],
  ['hull(separated spheres)', (() => {
    const a: SDFNode = { kind: 'transform', child: { kind: 'sphere', radius: 4 }, tx: -9, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1 };
    const b: SDFNode = { kind: 'transform', child: { kind: 'sphere', radius: 3 }, tx: 8, ty: 3, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1 };
    return { kind: 'hull', a, b, detail: 32, planes: buildHullPlanes(a, b, computeBounds(a), computeBounds(b), 32) };
  })()],
  ['shell', { kind: 'shell', thickness: 4, child: { kind: 'box', size: [30, 30, 30] } }],
  ['smooth union', {
    kind: 'union', k: 5,
    a: { kind: 'box', size: [20, 20, 20] },
    b: { kind: 'sphere', radius: 12 },
  }],
  ['subtract', {
    kind: 'subtract', k: 0,
    a: { kind: 'box', size: [30, 30, 30] },
    b: { kind: 'sphere', radius: 18 },
  }],
  ['non-uniform scale + rotation', {
    kind: 'transform', child: { kind: 'box', size: [20, 20, 30] },
    tx: 3, ty: -2, tz: 1, rx: 25, ry: -14, rz: 40, sx: 0.5, sy: 2.2, sz: 1.3,
  }],
  ['linearPattern with offset child', {
    kind: 'linearPattern', axis: [1, 0, 0], count: 3, spacing: 20,
    child: {
      kind: 'transform', child: { kind: 'box', size: [10, 10, 10] },
      tx: 37.5, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
    },
  }],
  ['linearPattern with diagonal anisotropic child', {
    kind: 'linearPattern', axis: [1, 1, 0], count: 17, spacing: 10,
    child: { kind: 'ellipsoid', size: [2, 20, 2] },
  }],
  ['circularPattern with anisotropic arms', {
    // Between two arms, the opposite instance can have the smallest field.
    kind: 'circularPattern', axis: [1, 0, 0], count: 9,
    child: {
      kind: 'transform', child: { kind: 'box', size: [2, 2, 2] },
      tx: 0, ty: 16, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 10, sz: 1,
    },
  }],
  ['circularPattern with pruned profile copies', {
    kind: 'circularPattern', axis: [0, 0, 1], count: 10, child: profilePart,
  }, true],
  ['circularPattern with narrow search window', {
    kind: 'circularPattern', axis: [0, 0, 1], count: 16,
    child: {
      kind: 'transform', child: { kind: 'box', size: [2, 2, 2] },
      tx: 16, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
    },
  }],
  ['text with straight glyph outlines', TEXT_WITH_GLYPHS],
  ['text with curved glyph outlines', TEXT_WITH_CURVES],
  ['text without glyph data (the reachable case)', {
    kind: 'text', text: 'AB', size: 20, depth: 6, font: 'sans-serif',
  }],
  ['imported mesh field', MESH_BOX],
  ['imported mesh inside a boolean', {
    kind: 'subtract', k: 0,
    a: { kind: 'box', size: [24, 20, 16] },
    b: MESH_BOX,
  }],
  ['circularPattern spanning sectors', {
    kind: 'circularPattern', axis: [0, 1, 0], count: 6,
    child: {
      kind: 'transform', child: { kind: 'box', size: [60, 10, 10] },
      tx: 20, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
    },
  }],
];


const RES = 32;
const SLICES = [0.2, 0.5, 0.8];

test.describe('CPU and GPU evaluators agree', () => {
  for (const [name, tree, cold, sampleBox] of CASES) {
    test(name, async ({ page }) => {
      await page.goto('/');
      const bb = sampleBox ?? computeBounds(tree);
      const compiled = bakedShader(tree, cold);
      const src = FRAG(compiled.src);

      const gpu = await page.evaluate(
        ({ src, bbMin, bbMax, res, slices, textures }) => {
          const canvas = document.createElement('canvas');
          canvas.width = res; canvas.height = res;
          const gl = canvas.getContext('webgl', { antialias: false, preserveDrawingBuffer: true });
          if (!gl) return { error: 'no webgl context' };
          if (!gl.getExtension('OES_texture_float')) return { error: 'no OES_texture_float' };
          const cbf = gl.getExtension('WEBGL_color_buffer_float') || gl.getExtension('EXT_color_buffer_float');
          if (!cbf) return { error: 'no float colour buffer' };

          const compile = (type: number, s: string) => {
            const sh = gl.createShader(type)!;
            gl.shaderSource(sh, s); gl.compileShader(sh);
            if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'compile failed');
            return sh;
          };
          const prog = gl.createProgram()!;
          try {
            gl.attachShader(prog, compile(gl.VERTEX_SHADER,
              'attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }'));
            gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, src));
          } catch (e) {
            return { error: String(e) };
          }
          gl.linkProgram(prog);
          if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return { error: gl.getProgramInfoLog(prog) || 'link failed' };
          gl.useProgram(prog);

          const buf = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
          const loc = gl.getAttribLocation(prog, 'a');
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

          const tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, res, res, 0, gl.RGBA, gl.FLOAT, null);
          const fbo = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
          if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            return { error: 'framebuffer incomplete' };
          }
          gl.viewport(0, 0, res, res);

          // Mesh nodes carry their baked field as an atlas texture, so the
          // harness has to bind it or the shader samples an unbound sampler and
          // silently reads zeros — which would look like agreement on an empty
          // field rather than a missing upload.
          textures.forEach((t, unit) => {
            const glTex = gl.createTexture();
            gl.activeTexture(gl.TEXTURE1 + unit);
            gl.bindTexture(gl.TEXTURE_2D, glTex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            const fmt = t.channels === 4 ? gl.RGBA : gl.LUMINANCE;
            gl.texImage2D(gl.TEXTURE_2D, 0, fmt, t.width, t.height, 0, fmt,
              gl.UNSIGNED_BYTE, new Uint8Array(t.data));
            gl.uniform1i(gl.getUniformLocation(prog, t.name), 1 + unit);
          });
          gl.activeTexture(gl.TEXTURE0);

          gl.uniform3f(gl.getUniformLocation(prog, 'u_bbMin'), bbMin[0], bbMin[1], bbMin[2]);
          gl.uniform3f(gl.getUniformLocation(prog, 'u_bbMax'), bbMax[0], bbMax[1], bbMax[2]);
          gl.uniform2f(gl.getUniformLocation(prog, 'u_resolution'), res, res);

          const out: number[][] = [];
          for (const z of slices) {
            gl.uniform1f(gl.getUniformLocation(prog, 'u_z'), z);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            const px = new Float32Array(res * res * 4);
            gl.readPixels(0, 0, res, res, gl.RGBA, gl.FLOAT, px);
            const slice: number[] = [];
            for (let i = 0; i < res * res; i++) slice.push(px[i * 4]);
            out.push(slice);
          }
          return { data: out };
        },
        { src, bbMin: bb.min, bbMax: bb.max, res: RES, slices: SLICES, textures: compiled.textures },
      );

      expect(gpu.error, `GPU setup failed: ${gpu.error}`).toBeUndefined();
      const data = gpu.data!;

      const ext: Vec3 = [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]];
      const scale = Math.max(ext[0], ext[1], ext[2]);
      let worst = 0, worstAt = '';
      let signMismatches = 0;

      for (let s = 0; s < SLICES.length; s++) {
        for (let j = 0; j < RES; j++) for (let i = 0; i < RES; i++) {
          // gl_FragCoord is pixel-centred, so sample at (i+0.5)/res.
          const p: Vec3 = [
            bb.min[0] + ext[0] * ((i + 0.5) / RES),
            bb.min[1] + ext[1] * ((j + 0.5) / RES),
            bb.min[2] + ext[2] * SLICES[s],
          ];
          const cpu = evaluateSDF(tree, p);
          const got = data[s][j * RES + i];
          if (!isFinite(cpu) || !isFinite(got)) continue;
          const diff = Math.abs(cpu - got);
          if (diff > worst) { worst = diff; worstAt = `(${p.map((v) => v.toFixed(2)).join(', ')})`; }
          // A sign flip is what actually changes the rendered solid.
          if ((cpu < 0) !== (got < 0) && diff > scale * 1e-4) signMismatches++;
        }
      }

      expect(signMismatches, `${signMismatches} sign disagreements`).toBe(0);
      // highp float is ~1e-7 relative; allow a little more for accumulated ops.
      expect(worst, `worst |cpu - gpu| = ${worst} at ${worstAt}`).toBeLessThan(scale * 2e-3);
    });
  }
});
