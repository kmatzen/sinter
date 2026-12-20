import { parseProfile, type Vec2 } from '../worker/sdf/profile';

export const shortcuts = {
  rect: ['width', 'height', 'depth'],
  oval: ['width', 'height', 'depth'],
  ellipse: ['width', 'height', 'depth'],
  circle: ['radius'],
  line: ['x1', 'y1', 'z1', 'x2', 'y2', 'z2', 'strokewidth'],
  star: ['points', 'outer', 'inner', 'depth'],
  polygon: ['sides', 'radius', 'depth'],
  arrow: ['width', 'height', 'depth'],
  drawpath: ['depth'],
  textpath: ['size', 'depth'],
};

type Raw = Record<string, unknown>;

// Expand before recursive validation, so generated geometry counts against
// exactly the same node, depth, coordinate and parameter limits as hand edits.
export function expandShape(raw: Raw, path: string): Raw {
  const kind = raw.kind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(shortcuts, kind)) return raw;
  const name = kind as keyof typeof shortcuts;
  const fail = (message: string): never => { throw new Error(path + ' (' + name + '): ' + message); };
  if (raw.children !== undefined && (!Array.isArray(raw.children) || raw.children.length)) fail('expected a leaf');
  const fields = shortcuts[name];
  const params = raw.params as Record<string, number>;
  if (!params || typeof params !== 'object' || Object.keys(params).length !== fields.length ||
      fields.some(key => !Object.prototype.hasOwnProperty.call(params, key) || !Number.isFinite(params[key]))) {
    fail('expected finite parameters ' + fields.join(', '));
  }
  const base = { ...raw, children: [] as Raw[] };
  if (name === 'rect') return { ...base, kind: 'box' };
  if (name === 'oval' || name === 'ellipse') return { ...base, kind: 'ellipsoid' };
  if (name === 'circle') return { ...base, kind: 'sphere' };
  const data = raw.data as Record<string, string> | undefined;
  if (name === 'textpath') {
    if (!data || typeof data.text !== 'string' || Object.keys(data).length !== 1) return fail('expected data.text');
    return { ...base, kind: 'text', data: { text: data.text, font: 'Helvetiker' } };
  }
  if (raw.expressions !== undefined) fail('apply formulas to the expanded nodes');
  if (name === 'line') {
    const { x1, y1, z1, x2, y2, z2, strokewidth } = params;
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const length = Math.hypot(dx, dy, dz);
    const deg = 180 / Math.PI;
    const id = (suffix: string) => typeof raw.id === 'string' ? raw.id + '-' + suffix : undefined;
    const stroke = { id: id('stroke'), label: 'Stroke', kind: 'capsule',
      params: { radius: strokewidth / 2, height: length + strokewidth }, children: [] };
    const rotation = { id: id('direction'), label: 'Direction', kind: 'rotate',
      params: { x: Math.atan2(dz, Math.hypot(dx, dy)) * deg, y: 0, z: Math.atan2(-dx, dy) * deg }, children: [stroke] };
    return { ...base, kind: 'translate', params: { x: (x1+x2)/2, y: (y1+y2)/2, z: (z1+z2)/2 }, children: [rotation] };
  }
  const { depth, width, height } = params;
  let profile: string;
  if (name === 'drawpath') {
    if (!data?.profile || typeof data.profile !== 'string') return fail('expected data.profile');
    profile = data.profile;
  } else {
    let outer: Vec2[];
    if (name === 'arrow') {
      if (width <= 0 || height <= 0) fail('expected positive dimensions');
      const x = width / 2, y = height / 2;
      outer = [[-x,-y/3],[0,-y/3],[0,-y],[x,0],[0,y],[0,y/3],[-x,y/3]];
    } else {
      const star = name === 'star';
      const count = star ? params.points : params.sides;
      const radius = star ? params.outer : params.radius;
      if (!Number.isInteger(count) || count < 3 || count > 128 || radius <= 0 ||
          (star && !(params.inner > 0 && params.inner < radius))) fail('expected 3–128 points and positive ordered radii');
      outer = Array.from({ length: star ? count * 2 : count }, (_, index) => {
        const angle = index * 2 * Math.PI / (star ? count * 2 : count);
        const r = star && index % 2 ? params.inner : radius;
        return [-r * Math.sin(angle), r * Math.cos(angle)];
      });
    }
    profile = JSON.stringify({ outer, holes: [] });
  }
  parseProfile(profile);
  return { ...base, kind: 'extrude', params: { depth }, data: { profile } };
}
