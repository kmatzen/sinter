import { describe, expect, it } from 'vitest';
import type { SDFNodeUI } from '../types/operations';
import { parseResponse } from './parseResponse';
import { buildSystemPrompt } from './systemPrompt';

describe('AI formula context', () => {
  it('includes named definitions and persistent formula sources', () => {
    const prompt = buildSystemPrompt({
      id: 'box', kind: 'box', label: 'Box', params: { width: 24, height: 10, depth: 10 },
      expressions: { width: 'opening + 2 * wall' }, children: [], enabled: true,
    }, [
      { name: 'opening', expression: '20', unit: 'mm' },
      { name: 'wall', expression: '2', unit: 'mm' },
    ]);
    expect(prompt).toContain('"name": "wall"');
    expect(prompt).toContain('"width": "opening + 2 * wall"');
    expect(prompt).toContain('Preserve existing expressions');
  });
});

describe('edit instructions', () => {
  it('shows just one usable update with a real ID and an unbound parameter', () => {
    const box: SDFNodeUI = {
      id: 'part "A"', kind: 'box', label: 'Box', params: { width: 32, height: 18, depth: 12 },
      expressions: { width: 'opening' }, children: [], enabled: true,
    };
    const tree: SDFNodeUI = {
      id: 'assembly', kind: 'union', label: 'Assembly', params: { smooth: 0 }, enabled: true,
      children: [{ id: 'ball', kind: 'sphere', label: 'Ball', params: { radius: 5 }, children: [], enabled: true }, box],
    };
    const prompt = buildSystemPrompt(tree, [{ name: 'opening', expression: '32', unit: 'mm' }], box);
    expect(prompt).not.toMatch(/node-id|parent-id|"action":\s*"replace"/);
    expect(parseResponse(prompt)).toEqual({
      action: 'modify', changes: [{ update: box.id, params: { height: 18 } }],
    });
  });

  it('never invents a target on a blank document or overwrites the only formula', () => {
    expect(parseResponse(buildSystemPrompt())?.action).toBe('replace');
    const prompt = buildSystemPrompt({
      id: 'ball', kind: 'sphere', label: 'Ball', params: { radius: 9 },
      expressions: { radius: '3*3' }, children: [], enabled: true,
    });
    expect(prompt).not.toContain('"update"');
  });
});
