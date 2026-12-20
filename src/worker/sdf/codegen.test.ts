import { describe, it, expect } from 'vitest';
import { generateGLSL, generateSDFFunction } from './codegen';
import { markSDFSource, type SDFNode } from './types';
import type { SDFNodeUI } from '../../types/operations';
import { normalizeNodeParams } from '../../types/parameterSchema';
import { toSDFNode } from './convert';
import { evaluateSDF } from './evaluate';
import { computeBounds } from './bounds';
import { buildHullPlanes } from './hull';

describe('generateGLSL', () => {
  it('generates valid GLSL for a box', () => {
    const box: SDFNode = { kind: 'box', size: [10, 20, 30] };
    const glsl = generateGLSL(box);
    expect(glsl).toContain('precision highp float');
    expect(glsl).toContain('float sdf(vec3 p)');
    expect(glsl).toContain('gl_FragColor');
    expect(glsl).not.toContain('NaN');
    expect(glsl).not.toContain('Infinity');
  });

  it('generates valid GLSL for union with smooth', () => {
    const node: SDFNode = {
      kind: 'union',
      a: { kind: 'box', size: [10, 10, 10] },
      b: { kind: 'sphere', radius: 5 },
      k: 3,
    };
    const glsl = generateGLSL(node);
    expect(glsl).toContain('clamp');
    expect(glsl).toContain('mix');
  });

  it('generates valid GLSL for shell', () => {
    const node: SDFNode = {
      kind: 'shell',
      child: { kind: 'box', size: [10, 10, 10] },
      thickness: 2,
    };
    const glsl = generateGLSL(node);
    expect(glsl).toContain('abs');
  });

  it('handles transform with rotation', () => {
    const node: SDFNode = {
      kind: 'transform',
      child: { kind: 'box', size: [10, 10, 10] },
      tx: 5, ty: 0, tz: 0, rx: 45, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
    };
    const glsl = generateGLSL(node);
    // Rotation is now a precomputed 3x3 matrix (numeric values, no trig in shader)
    expect(glsl).toContain('0.707107');  // cos(45°) ≈ sin(45°) ≈ 0.707107
    expect(glsl).not.toContain('NaN');
  });

  it('gives equivalent turns identical CPU fields and GPU parameters', () => {
    const rotated = (angle: number): SDFNode => {
      const ui: SDFNodeUI = {
        id: `r-${angle}`, kind: 'rotate', label: 'Rotate',
        params: normalizeNodeParams('rotate', { x: 0, y: 0, z: angle }), enabled: true,
        children: [{ id: 'b', kind: 'box', label: 'Box', params: { width: 2, height: 4, depth: 6 }, children: [], enabled: true }],
      };
      return toSDFNode(ui)!;
    };
    const zero = rotated(0);
    for (const angle of [360, -720, 1_000_080]) {
      const equivalent = rotated(angle);
      expect(evaluateSDF(equivalent, [1.25, 0.5, -0.75])).toBe(evaluateSDF(zero, [1.25, 0.5, -0.75]));
      expect(generateSDFFunction(equivalent).paramValues).toEqual(generateSDFFunction(zero).paramValues);
    }
  });

  it('sanitizes NaN/Infinity values', () => {
    const node: SDFNode = { kind: 'sphere', radius: NaN };
    const glsl = generateGLSL(node);
    expect(glsl).not.toContain('NaN');
    expect(glsl).toContain('0.0'); // NaN replaced with 0.0
  });

  it('handles mirror', () => {
    const node: SDFNode = {
      kind: 'mirror',
      child: { kind: 'sphere', radius: 5 },
      axes: [1, 0, 1],
    };
    const glsl = generateGLSL(node);
    expect(glsl).toContain('abs');
  });

  it('handles halfSpace', () => {
    const node: SDFNode = { kind: 'halfSpace', axis: 'y', position: 10, flip: false };
    const glsl = generateGLSL(node);
    expect(glsl).toContain('.y');
  });

  it('handles halfSpace with flip', () => {
    const node: SDFNode = { kind: 'halfSpace', axis: 'x', position: 5, flip: true };
    const glsl = generateGLSL(node);
    expect(glsl).not.toContain('NaN');
  });

  it('generates GLSL for every remaining primitive kind', () => {
    const kinds: SDFNode[] = [
      { kind: 'cylinder', radius: 5, height: 10 },
      { kind: 'torus', major: 10, minor: 3 },
      { kind: 'cone', radius: 5, height: 10 },
      { kind: 'capsule', radius: 2, height: 10 },
      { kind: 'ellipsoid', size: [10, 20, 30] },
      { kind: 'text', text: 'Hi', size: 10, depth: 4, font: 'sans' },
      { kind: '_far' },
    ];
    for (const node of kinds) {
      const glsl = generateGLSL(node);
      expect(glsl).toContain('float sdf(vec3 p)');
      expect(glsl).not.toContain('NaN');
      expect(glsl).not.toContain('Infinity');
    }
  });

  it('generates GLSL for subtract and intersect, sharp and smooth', () => {
    const a: SDFNode = { kind: 'box', size: [10, 10, 10] };
    const b: SDFNode = { kind: 'sphere', radius: 5 };
    for (const k of [0, 3]) {
      const sub = generateGLSL({ kind: 'subtract', a, b, k });
      expect(sub).toContain(k > 0 ? 'mix' : 'max');
      const inter = generateGLSL({ kind: 'intersect', a, b, k });
      expect(inter).toContain(k > 0 ? 'mix' : 'max');
    }
  });

  it('only tracks coincident contacts for sharp cuts, including nested scaled cutters', () => {
    const cut: SDFNode = {
      kind: 'subtract', k: 0,
      a: { kind: 'box', size: [50, 30, 50] },
      b: { kind: 'cylinder', radius: 15, height: 30 },
    };
    const scaled: SDFNode = {
      kind: 'transform', child: cut, tx: 40, ty: 0, tz: 0,
      rx: 0, ry: 0, rz: 0, sx: 0.25, sy: 0.5, sz: 0.5,
    };
    const { glsl } = generateSDFFunction({ kind: 'union', a: scaled, b: cut, k: 0 }, { hotSourceIds: [] });
    expect(glsl.match(/float sharpCut\(/g)).toHaveLength(1);
    expect(glsl.match(/= sharpCut\(/g)).toHaveLength(2);
    expect(glsl).toContain('cutContact * 0.250000');
    expect(generateSDFFunction({ ...cut, k: 2 }).glsl).not.toContain('cutContact');
    expect(generateSDFFunction(cut.a).glsl).not.toContain('cutContact');
  });

  it('generates a finite support-plane shader for hull', () => {
    const a: SDFNode = { kind: 'sphere', radius: 2 };
    const b: SDFNode = { kind: 'transform', child: a, tx: 8, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1 };
    const planes = buildHullPlanes(a, b, computeBounds(a), computeBounds(b), 12);
    const glsl = generateGLSL({ kind: 'hull', a, b, detail: 12, planes });
    expect(glsl).toContain('dot(p, vec3');
    expect(glsl).not.toContain('NaN');
  });

  it('generates GLSL for offset, round, chamfer, and draft', () => {
    const child: SDFNode = { kind: 'box', size: [10, 10, 10] };
    expect(generateGLSL({ kind: 'offset', child, distance: 2 })).toContain('float sdf(vec3 p)');
    expect(generateGLSL({ kind: 'round', child, radius: 1 })).toContain('float sdf(vec3 p)');
    const chamfer = generateGLSL({ kind: 'chamfer', child, distance: 1 });
    expect(chamfer).toContain('float sdf(vec3 p)');
    expect(chamfer).toContain('length(cg_');
    const draft = generateGLSL({ kind: 'draft', child, axis: 'y', angle: 12, reference: 2 });
    expect(draft).toContain('float sdf(vec3 p)');
    expect(draft).toContain('dw_');
    expect(draft).not.toContain('NaN');
    const twist = generateGLSL({ kind: 'twist', child, axis: 'z', angle: 90, origin: 0, extent: 20 });
    expect(twist).toContain('twa_');
    expect(twist).not.toContain('NaN');
    const bend = generateGLSL({ kind: 'bend', child, axis: 'y', direction: 'x', angle: 60, origin: 0, extent: 30 });
    expect(bend).toContain('abs(u)');
    expect(bend).toContain('inward + d');
    expect(bend).not.toContain('NaN');
  });

  it('generates GLSL for linearPattern using a helper function', () => {
    const node: SDFNode = { kind: 'linearPattern', child: { kind: 'sphere', radius: 2 }, axis: [1, 0, 0], count: 4, spacing: 10 };
    const glsl = generateGLSL(node);
    expect(glsl).toContain('sdf_helper_0');
    expect(glsl).not.toContain('NaN');
  });

  it('generates GLSL for linearPattern with a zero-length axis (falls back to Y)', () => {
    const node: SDFNode = { kind: 'linearPattern', child: { kind: 'sphere', radius: 2 }, axis: [0, 0, 0], count: 3, spacing: 10 };
    const glsl = generateGLSL(node);
    expect(glsl).toContain('sdf_helper_0');
  });

  it('generates GLSL for circularPattern around each axis', () => {
    const child: SDFNode = { kind: 'sphere', radius: 1 };
    const axisY = generateGLSL({ kind: 'circularPattern', child, axis: [0, 1, 0], count: 6 });
    expect(axisY).toContain('.xz');
    const axisX = generateGLSL({ kind: 'circularPattern', child, axis: [1, 0, 0], count: 6 });
    expect(axisX).toContain('.yz');
    const axisZ = generateGLSL({ kind: 'circularPattern', child, axis: [0, 0, 1], count: 6 });
    expect(axisZ).toContain('.xy');
  });

  it('emits a sdfWarn function when a descendant node is warned', () => {
    const node: SDFNode = {
      kind: 'union',
      a: { kind: 'box', size: [10, 10, 10] },
      b: { kind: 'sphere', radius: 5, warn: true },
      k: 0,
    };
    const result = generateSDFFunction(node);
    expect(result.hasWarn).toBe(true);
    expect(result.glsl).toContain('sdfWarn');
  });

  it('does not emit sdfWarn when the root itself is warned', () => {
    const node: SDFNode = { kind: 'box', size: [10, 10, 10], warn: true };
    const result = generateSDFFunction(node);
    expect(result.hasWarn).toBe(false);
    expect(result.glsl).not.toContain('sdfWarn');
  });

  it('does not emit sdfWarn when nothing is warned', () => {
    const node: SDFNode = { kind: 'box', size: [10, 10, 10] };
    const result = generateSDFFunction(node);
    expect(result.hasWarn).toBe(false);
  });

  it('filters a warned subtree through a modifier chain', () => {
    const node: SDFNode = {
      kind: 'shell',
      child: {
        kind: 'union',
        a: { kind: 'box', size: [10, 10, 10] },
        b: { kind: 'sphere', radius: 5, warn: true },
        k: 0,
      },
      thickness: 2,
    };
    const result = generateSDFFunction(node);
    expect(result.hasWarn).toBe(true);
    expect(result.glsl).toContain('sdfWarn');
  });

  it('reports a sensible paramCount', () => {
    const node: SDFNode = { kind: 'sphere', radius: 5 };
    const result = generateSDFFunction(node);
    expect(result.paramCount).toBeGreaterThanOrEqual(1);
    expect(result.paramValues).toContain(5);
  });
});

describe('hot/cold viewport parameters', () => {
  const tree = (hotRadius: number, coldRadius: number): SDFNode => markSDFSource({
    kind: 'union', k: 0,
    a: markSDFSource({ kind: 'sphere', radius: hotRadius }, 'hot'),
    b: markSDFSource({ kind: 'sphere', radius: coldRadius }, 'cold'),
  }, 'union');

  it('keeps only the selected path in uniforms', () => {
    const compiled = generateSDFFunction(tree(5, 9), { hotSourceIds: ['union', 'hot'] });
    expect(compiled.paramValues).toEqual([5]);
    expect(compiled.glsl).toContain('9.000000');
  });

  it('updates hot values without changing GLSL and bakes cold changes', () => {
    const options = { hotSourceIds: ['union', 'hot'] };
    const first = generateSDFFunction(tree(5, 9), options);
    const hotEdit = generateSDFFunction(tree(7, 9), options);
    const coldEdit = generateSDFFunction(tree(5, 11), options);
    expect(hotEdit.glsl).toBe(first.glsl);
    expect(hotEdit.paramValues).not.toEqual(first.paramValues);
    expect(coldEdit.glsl).not.toBe(first.glsl);
  });
});

/**
 * The shader used to draw a box for every text node while the CPU evaluator
 * walked real outlines (#85), so a text node with glyph data previewed as a
 * slab and exported as letterforms. `e2e/sdf-parity.spec.ts` is what proves
 * the two now compute the same function — it can execute the GLSL, which a
 * unit test cannot. These cover the structural properties that do not need a
 * GPU, and the fallback boundary the parity suite would have to be told about.
 */
describe('text glyph codegen', () => {
  const OUTLINE_TEXT: SDFNode = {
    kind: 'text', text: 'L', size: 20, depth: 6, font: 'sans-serif',
    glyphSegments: [
      { type: 'L', x0: 2, y0: 0, x1: 2, y1: 18 },
      { type: 'L', x0: 2, y0: 18, x1: 6, y1: 18 },
      { type: 'L', x0: 6, y0: 18, x1: 6, y1: 0 },
    ],
    glyphBeziers: [{ type: 'Q', x0: 6, y0: 0, x1: 4, y1: -2, x2: 2, y2: 0 }],
    glyphWidth: 16, glyphAscent: 18, glyphDescent: 0,
  };

  it('walks every outline primitive exactly once', () => {
    const { glsl } = generateSDFFunction(OUTLINE_TEXT);
    expect(glsl.match(/glyph_accLine\(q,/g)).toHaveLength(3);
    expect(glsl.match(/glyph_accBez\(q,/g)).toHaveLength(1);
  });

  it('emits the glyph helpers once however many text nodes there are', () => {
    const two: SDFNode = { kind: 'union', k: 0, a: OUTLINE_TEXT, b: OUTLINE_TEXT };
    const { glsl } = generateSDFFunction(two);
    expect(glsl.match(/float glyph_distBez\(/g)).toHaveLength(1);
    // ...but each node still gets its own body.
    expect(glsl.match(/float sdf_glyph_\d+\(/g)).toHaveLength(2);
  });

  /**
   * Outlines are literals, not uniforms. A glyph run of any real length would
   * otherwise need hundreds of uniform slots — well past the budget — and
   * changing the text forces a rebuild regardless. Only `depth` stays a
   * uniform, so extruding deeper does not recompile.
   */
  it('bakes outlines as literals rather than uniform slots', () => {
    const { paramCount, paramValues, glsl } = generateSDFFunction(OUTLINE_TEXT);
    expect(paramCount).toBe(1);
    expect(paramValues).toEqual([3]);
    expect(glsl).toContain('vec2(2.000000, 18.000000)');
  });

  it('draws the character-width box when there are no outlines', () => {
    const { glsl } = generateSDFFunction({
      kind: 'text', text: 'AB', size: 20, depth: 6, font: 'sans-serif',
    });
    expect(glsl).not.toContain('glyph_');
    expect(glsl).toContain('qt_');
  });

  /**
   * `[]` is truthy, and the CPU path used to test presence rather than length:
   * an empty array sent it walking no outlines at all, leaving the minimum
   * distance at Infinity, while the shader drew a box. Both sides now key off
   * `hasGlyphOutlines`.
   */
  it('treats empty outline arrays as no outlines', () => {
    const { glsl } = generateSDFFunction({
      kind: 'text', text: 'AB', size: 20, depth: 6, font: 'sans-serif',
      glyphSegments: [], glyphBeziers: [],
      glyphWidth: 16, glyphAscent: 18, glyphDescent: 0,
    });
    expect(glsl).not.toContain('glyph_');
  });

  it('emits no non-finite literals', () => {
    const glsl = generateGLSL(OUTLINE_TEXT);
    expect(glsl).not.toContain('NaN');
    expect(glsl).not.toContain('Infinity');
  });
});
