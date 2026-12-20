// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkerRequest, WorkerResponse } from '../types/geometry';
import { parseSTL } from './sdf/stl';

// Exercise the same worker, tolerances, simplifier and binary encoding as Download.
// Only replace the message channel. A mesh may be closed by index yet invalid
// after the slicer welds repeated STL coordinates.
describe('vector text STL export', () => {
  const worker = {
    onmessage: (_event: { data: WorkerRequest }) => {},
    postMessage: vi.fn<(response: WorkerResponse) => void>(),
  };

  beforeAll(async () => {
    vi.stubGlobal('self', worker);
    await import('./sdfWorker');
  });
  afterAll(() => vi.unstubAllGlobals());

  it.each([
    ['Text', 128, 4],
    ['Text', 256, 4],
    ['Sinter', 256, 7],
    ['O', 128, 1],
  ] as const)('exports %s at %i as closed, consistently oriented shells', (text, resolution, shells) => {
    worker.postMessage.mockClear();
    worker.onmessage({ data: {
      type: 'exportSTL', rid: 1, resolution,
      tree: {
        id: 'letters', label: 'Text', kind: 'text', children: [], enabled: true,
        params: { size: 10, depth: 2 }, data: { text, font: 'Helvetiker' },
      },
    } });
    const [result] = worker.postMessage.mock.lastCall!;
    if (result.type !== 'exportResult') throw new Error(JSON.stringify(result));

    expect(result.diagnostics.watertight).toBe(true);
    expect(result.conformance.maxDeviation).toBeLessThanOrEqual(result.conformance.tolerance);
    expect(parseSTL(result.data).topology.componentCount).toBe(shells);
  });
});
