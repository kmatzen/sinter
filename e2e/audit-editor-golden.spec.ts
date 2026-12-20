import { test, expect } from '@playwright/test';
import { pixels, setupEditorGolden, settled } from './fixtures/editorGolden';

test.use({ reducedMotion: 'reduce', viewport: { width: 1280, height: 820 } });

test('guest replacement keeps a separate editable copy across reload', async ({ page }) => {
  await setupEditorGolden(page);
  await page.getByLabel('Project name').fill('First design');
  await page.getByTitle('Add Box', { exact: true }).click();
  await settled(page);
  await page.getByTitle('New project').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toHaveScreenshot('guest-replacement.png', pixels);
  await dialog.getByRole('button', { name: 'Keep a local copy' }).click();
  await expect(page.getByRole('treeitem')).toHaveCount(0);
  await page.getByTitle('Add Sphere', { exact: true }).click();
  await expect(page.getByRole('treeitem', { name: 'Sphere' })).toBeVisible();
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('treeitem', { name: 'Sphere' })).toBeVisible({ timeout: 25_000 });
  await page.getByTitle('Projects', { exact: true }).click();
  await page.getByRole('button', { name: 'Open First design local copy' }).click();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.getByRole('treeitem', { name: 'Box' })).toBeVisible();
  await page.getByRole('treeitem', { name: 'Box' }).click();
  await page.getByRole('textbox', { name: 'Width' }).fill('42');
  await page.getByRole('textbox', { name: 'Width' }).press('Enter');
  await expect(page.getByRole('textbox', { name: 'Width' })).toHaveValue('42.00');
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  test('More and Export Ready fit on short touch screens, including after rotation', async ({ page: phone }) => {
    await setupEditorGolden(phone);
    await phone.getByLabel('Node tree', { exact: true }).tap();
    const drawer = phone.getByRole('dialog', { name: 'Model tools' });
    await drawer.getByTitle('Add Text', { exact: true }).tap();
    await drawer.getByLabel('Close node tree').tap();
    await settled(phone);
    await phone.setViewportSize({ width: 844, height: 390 });
    await phone.getByRole('button', { name: 'More actions' }).tap();
    const settings = phone.getByRole('button', { name: 'Settings', exact: true });
    await settings.scrollIntoViewIfNeeded();
    await expect(settings).toBeInViewport({ ratio: 1 });
    await expect(phone.getByRole('button', { name: 'Export 3MF' })).toBeInViewport({ ratio: 1 });
    await expect(settings.locator('..')).toHaveScreenshot('phone-more-scrolled.png', pixels);
    await phone.getByRole('button', { name: 'Export STL' }).tap();
    const dialog = phone.getByRole('dialog', { name: 'Export Ready' });
    await expect(dialog.getByText('Watertight', { exact: true })).toBeVisible({ timeout: 95_000 });
    await dialog.getByText('Print profile', { exact: true }).tap();
    for (const [width, height] of [[390, 664], [320, 568], [844, 390]]) {
      await phone.setViewportSize({ width, height });
      await dialog.getByLabel('Build Z').scrollIntoViewIfNeeded();
      for (const name of ['Cancel', 'Download']) {
        await expect(dialog.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
      }
      await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByLabel('Build Z')).toBeInViewport({ ratio: 1 });
    }
    await expect(dialog).toHaveScreenshot('phone-export-landscape.png', pixels);
    const download = phone.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download' }).tap();
    expect((await download).suggestedFilename()).toBe('Untitled.stl');
  });
});

test('an older job cannot offer a download for the new tree', async ({ page }) => {
  await setupEditorGolden(page);
  await page.getByTitle('Add Box', { exact: true }).click();
  await page.getByLabel('Export resolution').selectOption('128');
  await settled(page);
  // Pause only the handoff of the real worker result so even a fast machine
  // deterministically delivers the first mesh after the sphere was added.
  await page.evaluate(async () => {
    const { workerBridge } = await import('/src/engine/workerBridge.ts');
    const original = workerBridge.exportSTL.bind(workerBridge);
    const hold = new Promise<void>(resolve => { (window as any).releaseDownload = resolve; });
    workerBridge.exportSTL = async (...args: Parameters<typeof original>) => {
      const artifact = await original(...args);
      await hold;
      return artifact;
    };
  });
  await page.getByTitle('Export STL', { exact: true }).click();
  await page.getByTitle('Add Sphere', { exact: true }).click();
  await settled(page);
  await page.evaluate(() => (window as any).releaseDownload());
  const warning = page.getByRole('dialog', { name: 'Model changed during export' });
  await expect(warning).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('button', { name: 'Download' })).toHaveCount(0);
  await expect(warning).toHaveScreenshot('export-outdated.png', pixels);
  await warning.getByRole('button', { name: 'Export current model' }).click();
  const current = page.getByRole('dialog', { name: 'Export Ready' });
  await expect(current).toBeVisible({ timeout: 45_000 });
  await expect(current).toContainText(/50\.00 × (39\.9\d|40\.00) × 50\.00 mm/);
  await expect(current.getByRole('button', { name: 'Download' })).toBeEnabled();
});
