import { describe, expect, it } from 'vitest';
import { evaluateSDF } from './evaluate';
import type { SDFNode } from './types';

function offsetSphere(angle: number, origin: number): SDFNode {
  return {
    kind: 'offset', distance: 1,
    child: {
      kind: 'bend', axis: 'y', direction: 'x', angle, origin, extent: 10,
      child: { kind: 'sphere', radius: 4 },
    },
  };
}

describe('offset after bending', () => {
  it('preserves a 5 mm sphere on a rigid tail without an extra layer', () => {
    const tree = offsetSphere(60, 30);
    // The original sphere is 25 mm along the lower tangent, entirely past
    // the curved section. Its centre moves, but its radius is unchanged.
    const radius = 30 / Math.PI;
    const x = radius * (1 - Math.sqrt(3) / 2) + 12.5;
    const y = 30 - radius / 2 - 25 * Math.sqrt(3) / 2;
    expect(evaluateSDF(tree, [x + 4.99, y, 0])).toBeLessThan(0);
    for (const distance of [5.01, 5.475, 5.48, 5.6]) {
      expect(evaluateSDF(tree, [x + distance, y, 0]), `radius ${distance}`).toBeGreaterThan(0);
    }
  });

  it('stays outside the offset across the bend step limiter on the arc', () => {
    const tree = offsetSphere(120, 0);
    // In this section the sphere reaches z = 4 only at x = 0. Both points
    // are well beyond a 1 mm offset, across a change of active step bound.
    for (const x of [4.218, 4.22, 4.5]) {
      expect(evaluateSDF(tree, [x, 0, 4.1]), `x = ${x}`).toBeGreaterThan(0);
    }
  });
});
