import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const limits = new Map([
  ['public/hero-bg-768.webp', 25_000],
  ['public/hero-bg-1536.webp', 75_000],
  ['public/feature-ai.webp', 20_000],
  ['public/feature-preview.webp', 20_000],
  ['public/feature-printing.webp', 20_000],
  ['public/feature-workflow.webp', 20_000],
  ['public/feature-booleans.webp', 20_000],
  ['public/feature-library.webp', 20_000],
]);

const failures = [];
let featureBytes = 0;
for (const [relativePath, maximum] of limits) {
  const bytes = (await stat(path.join(root, relativePath))).size;
  if (relativePath.includes('feature-')) featureBytes += bytes;
  if (bytes > maximum) failures.push(`${relativePath}: ${bytes} bytes exceeds ${maximum}`);
}
if (featureBytes > 75_000) failures.push(`feature images: ${featureBytes} bytes exceeds 75000`);

const landing = await readFile(path.join(root, 'src/components/landing/LandingPage.tsx'), 'utf8');
if (!landing.includes('loading="lazy"')) failures.push('feature images must remain lazy-loaded');
if (!landing.includes('hero-bg-768.webp 768w')) failures.push('hero must retain a mobile responsive source');

// Check the actual entry and its static dependencies. A transitive import
// in auth or recovery can silently pull the entire editor into this route.
const html = await readFile(path.join(root, 'dist/index.html'), 'utf8');
const initialScripts = new Set();
for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
  if (!tag.includes('type="module"') && !tag.includes('rel="modulepreload"')) continue;
  const src = tag.match(/(?:src|href)="([^"]+\.js)"/)?.[1];
  if (src) initialScripts.add(src);
}
if (!initialScripts.size) failures.push('no built module entry found');
let scriptBytes = 0;
for (const src of initialScripts) {
  scriptBytes += gzipSync(await readFile(path.join(root, 'dist', src))).length;
}
if (scriptBytes > 75_000) failures.push(`initial JavaScript: ${scriptBytes} bytes gzipped exceeds 75000`);

if (failures.length) {
  console.error(`Landing performance budget failed:\n- ${failures.join('\n- ')}`);
  process.exitCode = 1;
} else {
  console.log(`Landing asset budget passed (mobile hero <= 25 KB; feature set ${featureBytes} bytes; initial JS ${scriptBytes} bytes gzipped).`);
}
