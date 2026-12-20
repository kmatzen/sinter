import { test, expect, type Page } from '@playwright/test';

export const pixels = { animations: 'disabled', caret: 'hide', threshold: 0.12, maxDiffPixelRatio: 0.003, timeout: 20_000 } as const;

export async function setupEditorGolden(page: Page) {
  test.slow();
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('modeler-app')).toBeVisible({ timeout: 30_000 });
  await page.evaluate(async () => {
    for (const family of ['Outfit Variable', 'JetBrains Mono Variable']) {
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
