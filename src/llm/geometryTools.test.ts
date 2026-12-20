import { describe, expect, it } from 'vitest';
import { inspectModel, operatorCatalog } from './geometryTools';
import { decodeTree } from '../types/documentDecoder';
import { toSDFNode } from '../worker/sdf/convert';
import { generateGLSL } from '../worker/sdf/codegen';
import { readToolRequest } from './agent';

describe('NodeBox shape expansion and read-only geometry inspection', () => {
  it('keeps the hole in O, scales it with size, and emits curved outlines', () => {
    const input = { kind: 'textpath', params: { size: 10, depth: 2 }, data: { text: 'O' } };
    const tree = decodeTree(input, { repairMissingIds: true })!;
    expect(decodeTree(tree)).toEqual(tree);
    expect(generateGLSL(toSDFNode(tree)!)).toContain('glyph_accBez(q,');
    const { samples, size } = inspectModel(tree, [], [[0,0,0], [4,0,0], [4,0,2]]);
    expect(samples[0].field).toBeGreaterThan(0);
    expect(samples[1].field).toBeLessThan(0);
    expect(samples[2].field).toBeGreaterThan(0);
    expect(inspectModel({ ...input, params: { size: 20, depth: 2 } }, []).size[0]).toBeCloseTo(size[0] * 2);
    expect(() => inspectModel({ ...input, data: { text: '🛠' } }, [])).toThrow(/glyph/);
  });

  it('aligns a stroke with arbitrary endpoints and includes both caps', () => {
    const line = { kind: 'line', params: { x1: -1, y1: 3, z1: 8, x2: 3, y2: -5, z2: 2, strokewidth: 2 } };
    const { samples } = inspectModel(line, [], [[-1,3,8],[3,-5,2],[1,-1,5],[0,0,0]]);
    for (const sample of samples.slice(0,3)) expect(sample.field).toBeCloseTo(-1);
    expect(samples[3].field).toBeGreaterThan(0);
    expect(line.kind).toBe('line');
  });

  it('validates profiles and expands solid primitives', () => {
    for (const kind of ['rect', 'ellipse', 'oval', 'arrow']) {
      expect(inspectModel({ kind, params: { width: 10, height: 5, depth: 2 } }, []).size).toEqual([10,5,2]);
    }
    expect(inspectModel({ kind: 'circle', params: { radius: 2 } }, []).size).toEqual([4,4,4]);
    const star = { kind: 'star', params: { points: 5, outer: 8, inner: 4, depth: 2 } };
    expect(inspectModel(star, [], [[0,0,0]]).samples[0].field).toBeLessThan(0);
    expect(() => inspectModel({ ...star, params: { ...star.params, points: 500 } }, [])).toThrow();
    expect(() => inspectModel({ kind: 'drawpath', params: { depth: 1 }, data: { profile: '{}' } }, [])).toThrow();
    expect(inspectModel({ kind: 'polygon', params: { sides: 4, radius: 4, depth: 2 } }, []).size).toEqual([8,8,2]);
    expect(() => inspectModel(star, [], [[0, Infinity, 0]])).toThrow();
    expect(readToolRequest('{"action":"inspect"}')?.action).toBe('inspect');
    expect(operatorCatalog().shortcuts).toHaveProperty('textpath');
  });
});
