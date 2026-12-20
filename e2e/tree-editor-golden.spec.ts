import { expect, test } from '@playwright/test';
import { setupEditorGolden, pixels, settled } from './fixtures/editorGolden';

test.use({
  viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true,
  deviceScaleFactor: 1, reducedMotion: 'reduce',
});

test('landscape tree and a bottom-row action dialog on a phone', async ({ page }) => {
  await setupEditorGolden(page);
  await page.getByLabel('Node tree', { exact: true }).tap();
  const drawer = page.getByRole('dialog', { name: 'Model tools' });
  await drawer.getByTitle('Add Text', { exact: true }).tap();
  await drawer.getByTitle('Add Sphere', { exact: true }).tap();
  await page.setViewportSize({ width: 844, height: 390 });
  await settled(page);
  await expect(drawer.getByRole('treeitem', { name: 'Sphere' })).toBeInViewport({ ratio: 1 });
  await expect(drawer).toHaveScreenshot('phone-tree-landscape.png', pixels);

  await page.setViewportSize({ width: 390, height: 664 });
  await drawer.getByTitle('Add Box', { exact: true }).tap();
  await drawer.getByTitle('Add Cylinder', { exact: true }).tap();
  await settled(page);
  await drawer.getByRole('button', { name: 'Actions for Cylinder' }).tap();
  const actions = page.getByRole('dialog', { name: 'Cylinder actions' });
  await expect(actions.getByRole('button', { name: 'Delete' })).toBeInViewport({ ratio: 1 });
  await expect(actions).toHaveScreenshot('phone-tree-row-actions.png', pixels);
});
