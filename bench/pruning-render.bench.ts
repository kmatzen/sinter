// npx tsx bench/pruning-render.bench.ts
// Compare the same generated field with dynamic parameters baked after codegen
// (no pruning) vs static parameters known to the optimizer. Interleave draws.
import { chromium } from '@playwright/test';
import { generateSDFFunction } from '../src/worker/sdf/codegen';
import type { SDFNode } from '../src/worker/sdf/types';

// --bvh uses 32 spatially interleaved profiles below the individual guard threshold.
const bvh = process.argv.includes('--bvh');
const parts = Array.from({ length: bvh ? 32 : 8 }, (_, i): SDFNode => ({
  kind: 'transform', tx: bvh ? (i * 13 % 8) * 6 - 21 : i % 4 * 12 - 18,
  ty: bvh ? Math.floor((i * 13 % 32) / 8) * 6 - 9 : Math.floor(i / 4) * 12 - 6, tz: 0,
  rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1,
  child: { kind: 'extrude', depth: 6, profile: { holes: [], outer: Array.from({ length: bvh ? 8 : 32 }, (_, j) => {
    const angle = j * Math.PI / (bvh ? 4 : 16), r = (j % 2 ? 3 : 4) / (bvh ? 2 : 1);
    return [r * Math.cos(angle), r * Math.sin(angle)];
  }) } },
}));
const tree = parts.reduce((a, b): SDFNode => ({ kind: 'union', a, b, k: 0 }));
const sources = [undefined, []].map(hotSourceIds => {
  const { glsl, paramValues } = generateSDFFunction(tree, { hotSourceIds });
  return glsl.replace(/u_p\[(\d+)\]/g, (_, i) => paramValues[i].toFixed(6));
});
if (bvh && !sources[1].includes('gap_bvh_')) throw Error('No BVH emitted');
if (sources[0] === sources[1]) throw Error('No static guards emitted');

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage();
  const times = await page.evaluate(sources => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true })!;
    const draw = sources.map(source => {
      const program = gl.createProgram()!;
      const vertex = `#version 300 es
        void main() {
          gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.);
        }`;
      const fragment = `#version 300 es
        precision highp float;
        out vec4 color;
        ${source}
        void main() {
          vec3 pt = vec3((gl_FragCoord.xy - vec2(80.,45.)) * .32, 12.);
          for (int i = 0; i < 36; i++) {
            float d = sdf(pt);
            if (d < .001 || pt.z < -6.) break;
            pt += normalize(vec3(.12,.2,-1.)) * d;
          }
          color = vec4(vec3(clamp((pt.z + 6.) / 18., 0., 1.)), 1.);
        }`;
      for (const [type, src] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, src);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader)!);
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program)!);
      const pixels = new Uint8Array(canvas.width * canvas.height * 4);
      return () => {
        gl.useProgram(program);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels;
      };
    });
    const a = draw[0](), b = draw[1]();
    if (!a.some((v, i) => i % 4 === 0 && v > 0) || a.some((v, i) => v !== b[i])) throw Error('Empty or mismatched depth images');
    const ms: number[][] = [[], []];
    for (let i = 0; i < 8; i++) {
      for (const j of i % 2 ? [0, 1] : [1, 0]) {
        const t = performance.now();
        draw[j]();
        ms[j].push(Math.round(performance.now() - t));
      }
    }
    return ms;
  }, sources);
  console.log('SwiftShader draw + readback (ms)', { exhaustive: times[0], pruned: times[1] });
} finally {
  await browser.close();
}
