import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';

export const pixels = { animations: 'disabled', caret: 'hide', threshold: 0.12, maxDiffPixelRatio: 0.003, timeout: 20_000 } as const;

// Use the editor's typefaces even on runners without system fonts or network.
function fontFace(name: string, family: string) {
  const file = new URL(`../../node_modules/@fontsource-variable/${name}/files/${name}-latin-wght-normal.woff2`, import.meta.url);
  return `@font-face { font-family: "${family}"; font-weight: 100 800;
    src: url(data:font/woff2;base64,${readFileSync(file).toString('base64')}) format("woff2"); }`;
}
const fonts = fontFace('outfit', 'Outfit') + fontFace('jetbrains-mono', 'JetBrains Mono');

export async function setupEditorGolden(page: Page) {
  test.slow();
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('modeler-app')).toBeVisible({ timeout: 30_000 });
  await page.addStyleTag({ content: `
    ${fonts}
    body, button, input, select, textarea, .font-sans { font-family: Outfit, sans-serif !important; }
    .font-mono, code, kbd, .mono { font-family: "JetBrains Mono", monospace !important; }
  ` });
  await page.evaluate(async () => {
    for (const family of ['Outfit', 'JetBrains Mono']) {
      const faces = await document.fonts.load(`14px "${family}"`);
      if (!faces.length) throw Error('Missing screenshot font ' + family);
    }
  });
}

export async function settled(page: Page) {
  await page.mouse.move(0, 0);
  await page.waitForFunction(() => {
    const s = (window as any).__MODELER_STORE__;
    const engine = (window as any).__ENGINE_REF__;
    return s?.tree && s.tree === s.evaluatedTree && !s.evaluating && !s.error &&
      engine && !engine.isInteractionActive();
  }, null, { timeout: 30_000 });
}
