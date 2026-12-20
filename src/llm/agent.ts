import type { NamedParameter, SDFNodeUI } from '../types/operations';
import { operatorCatalog } from './geometryTools';

export const TOOL_LIMIT = 2;

interface ToolRequest { action: 'inspect' | 'operators'; tree?: unknown; points?: unknown }

export function readToolRequest(response: string): ToolRequest | null {
  try {
    const request = JSON.parse(response.trim().replace(/^```(?:json)?\s*|```$/g, ''));
    if (request?.action === 'operators' || request?.action === 'inspect') return request;
  } catch { /* Ordinary assistant reply */ }
  return null;
}

// Never displace an interactive evaluation or run untrusted geometry on the UI thread.
export async function runTool(request: ToolRequest,
  tree: SDFNodeUI | null, parameters: NamedParameter[], signal: AbortSignal): Promise<string> {
  if (request.action === 'operators') return JSON.stringify(operatorCatalog());
  signal.throwIfAborted();
  const worker = new Worker(new URL('./geometryWorker.ts', import.meta.url), { type: 'module' });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  try {
    return await new Promise<string>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      timeout = setTimeout(() => resolve('{"error":"Geometry inspection timed out"}'), 8000);
      worker.onmessage = ({ data }) => resolve(JSON.stringify(data));
      worker.onerror = () => resolve('{"error":"Geometry worker failed"}');
      worker.postMessage({ tree: request.tree ?? tree, parameters, points: request.points });
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}
