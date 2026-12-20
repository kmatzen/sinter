import { SDF_PARAM_EPSILON, type BBox, type Vec3 } from './types';

export const axisIndex = (axis: 'x' | 'y' | 'z'): number => axis === 'x' ? 0 : axis === 'z' ? 2 : 1;

export function bendRate(angle: number, extent: number): number {
  return angle * Math.PI / 180 / extent;
}

export function bendMinimumMetric(directionMin: number, directionMax: number, rate: number): number {
  const a = 1 - rate * directionMin;
  const b = 1 - rate * directionMax;
  // A cross-section wholly past the center has reversed orientation, even
  // if neither endpoint is exactly on the fold. It has no valid inverse.
  return Math.max(0, Math.min(a, b));
}

/** Work in a plane reflected so that the curvature center is always at (0, R). */
export function bendFrame(angle: number, extent: number) {
  const beta = Math.abs(angle) * Math.PI / 360;
  const radius = extent / (2 * beta);
  const sin = Math.sin(beta), cos = Math.cos(beta);
  return {
    sign: Math.sign(angle), half: extent / 2, radius, sin, cos,
    endU: radius * sin,
    endV: 2 * radius * Math.sin(beta / 2) ** 2,
  };
}

type Frame = ReturnType<typeof bendFrame>;

// Project onto the arc or its tangent on the SAME side of the centerline.
// The two endpoint half-planes overlap behind the center. Testing one first
// loses the opposite tail on steep bends.
export function sourceU(frame: Frame, u: number, w: number): number {
  const along = Math.abs(u) * frame.cos + w * frame.sin - frame.endU;
  if (along > 0) return (u < 0 ? -1 : 1) * (frame.half + along);
  return frame.radius * Math.atan2(u, frame.radius - w);
}

export function sourceV(frame: Frame, u: number, w: number): number {
  const x = Math.abs(u);
  if (x * frame.cos + w * frame.sin > frame.endU) {
    return w * frame.cos + frame.endV - x * frame.sin;
  }
  // R - length(u, R - w), rationalized to preserve shallow bends.
  const y = frame.radius - w;
  return x === 0 ? w : w - x * (x / (Math.hypot(x, y) + y));
}

/** Follow the circular centerline and continue rigidly along each end tangent. */
export function forwardBendPoint(point: Vec3, axis: number, direction: number, angle: number, origin: number, extent: number): Vec3 {
  if (Math.abs(angle) <= SDF_PARAM_EPSILON) return point;
  const rate = bendRate(angle, extent);
  const u = point[axis] - origin, v = point[direction];
  const arc = Math.max(-extent / 2, Math.min(extent / 2, u));
  const tail = u - arc, theta = rate * arc;
  const c = Math.cos(theta), s = Math.sin(theta);
  const result: Vec3 = [...point];
  result[axis] = origin + s / rate + c * tail - s * v;
  result[direction] = 2 * Math.sin(theta / 2) ** 2 / rate + s * tail + c * v;
  return result;
}

/** Map a bent world-space point back into the undeformed child domain. */
export function inverseBendPoint(p: Vec3, axis: number, direction: number, angle: number, origin: number, extent: number): Vec3 {
  if (Math.abs(angle) <= SDF_PARAM_EPSILON) return [...p];
  const frame = bendFrame(angle, extent);
  const u = p[axis] - origin, w = p[direction] * frame.sign;
  const q: Vec3 = [...p];
  q[axis] = origin + sourceU(frame, u, w);
  q[direction] = frame.sign * sourceV(frame, u, w);
  return q;
}

/**
 * Let a be the minimum supported radius and s the inward distance past
 * it. The radial coordinate a - s is 1-Lipschitz. Along a segment of
 * length t to the solid it cannot fall below a - (s + t)/2, since the
 * other endpoint has radius >= a. The inverse can therefore stretch by
 * a further factor a / (a - (s + t)/2) over its on-solid bound.
 *
 * Solving t = d * (1 - (s + t)/(2a)) gives the safe positive step below.
 * Keep the original step when the whole segment stays in the safe region.
 * The caller also takes max(s, step), so at and past the center (s >= a)
 * the ambiguous inverse never contributes.
 */
export function limitBendStep(d: number, s: number, a: number): number {
  if (d <= 0 || s + d <= 0) return d;
  if (d === Infinity) return 2 * a - s;
  return d * ((2 * a - s) / (2 * a + d));
}

/**
 * Enclose the bent box, including both straight tails. Each coordinate is
 * affine in the transverse position. Along either edge the arc is monotone
 * on each side of the origin (the supported half-angle is below 90°), and
 * the tails are linear. Only endpoints and these junctions can be extrema.
 */
export function conservativeBendBounds(
  bounds: BBox, axis: number, direction: number, angle: number, origin: number, extent: number,
): BBox {
  const min: Vec3 = [...bounds.min], max: Vec3 = [...bounds.max];
  if (![min[axis], max[axis], min[direction], max[direction]].every(Number.isFinite)) {
    min[axis] = min[direction] = -Infinity;
    max[axis] = max[direction] = Infinity;
    return { min, max };
  }
  min[axis] = min[direction] = Infinity;
  max[axis] = max[direction] = -Infinity;
  const corner: Vec3 = [...bounds.min];
  const positions = [bounds.min[axis], bounds.max[axis]];
  for (const u of [origin - extent / 2, origin, origin + extent / 2]) {
    if (u > bounds.min[axis] && u < bounds.max[axis]) positions.push(u);
  }
  for (const u of positions) {
    corner[axis] = u;
    for (const v of [bounds.min[direction], bounds.max[direction]]) {
      corner[direction] = v;
      const p = forwardBendPoint(corner, axis, direction, angle, origin, extent);
      for (const i of [axis, direction]) {
        min[i] = Math.min(min[i], p[i]);
        max[i] = Math.max(max[i], p[i]);
      }
    }
  }
  return { min, max };
}
