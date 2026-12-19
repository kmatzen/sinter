import { decodeTree } from '../types/documentDecoder';
import { resolveTreeFormulas } from '../types/formulas';
import { shortcuts } from '../types/nodebox';
import { NODE_DEFAULTS, expectedChildren, isTreeExportable, type NamedParameter } from '../types/operations';
import { PARAMETER_SCHEMAS } from '../types/parameterSchema';
import { computeBounds } from '../worker/sdf/bounds';
import { toSDFNode } from '../worker/sdf/convert';
import { evaluateSDF } from '../worker/sdf/evaluate';
import { validateModelingEnvelope } from '../worker/sdf/modelingEnvelope';
import type { Vec3 } from '../worker/sdf/types';

export function operatorCatalog() {
  return { shortcuts, operators: Object.entries(NODE_DEFAULTS).map(([kind, defaults]) => ({
    kind, defaults, children: expectedChildren(kind), limits: PARAMETER_SCHEMAS[kind],
  })) };
}

export function inspectModel(input: unknown, definitions: NamedParameter[], points: unknown = []) {
  if (!Array.isArray(points) || points.length > 32 || points.some(point =>
    !Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite))) {
    throw new Error('Supply up to 32 finite XYZ points in millimeters');
  }
  const tree = resolveTreeFormulas(decodeTree(input, { repairMissingIds: true }), definitions);
  if (!isTreeExportable(tree) || !tree) throw new Error('Complete every enabled operation before measuring');
  const root = toSDFNode(tree);
  if (!root) throw new Error('No geometry');
  validateModelingEnvelope(root);
  const bounds = computeBounds(root);
  const size = bounds.max.map((v, i) => v - bounds.min[i]);
  if (size.some(d => !Number.isFinite(d) || d <= 0)) throw new Error('Empty or unbounded model');
  const samples = (points as Vec3[]).map(point => ({ point, field: evaluateSDF(root, point) }));
  return { bounds, size, samples };
}
