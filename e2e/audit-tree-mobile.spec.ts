import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Node tree', { exact: true }).tap();
  const drawer = page.getByRole('dialog', { name: 'Model tools' });
  await drawer.getByTitle('Add Text', { exact: true }).tap();
  await drawer.getByTitle('Add Sphere', { exact: true }).tap();
});

test('rotating with the tree open keeps the rows and palette usable together', async ({ page }) => {
  const drawer = page.getByRole('dialog', { name: 'Model tools' });
  const rows = drawer.getByRole('tree');
  await page.setViewportSize({ width: 844, height: 390 });
  // Previously the scroll pane shrank to its 8px of padding. Playwright's
  // visibility check alone still passed for every clipped descendant.
  await expect.poll(() => rows.evaluate(node => node.clientHeight)).toBeGreaterThanOrEqual(3 * 44);
  const text = rows.getByRole('treeitem', { name: 'Text' });
  const sphere = rows.getByRole('treeitem', { name: 'Sphere' });
  await expect(text).toBeInViewport({ ratio: 1 });
  await expect(sphere).toBeInViewport({ ratio: 1 });
  await text.tap();
  await expect(text).toHaveAttribute('aria-selected', 'true');
  await page.setViewportSize({ width: 750, height: 342 });
  const ops = drawer.getByRole('tab', { name: 'Ops' });
  await expect(ops).toBeInViewport({ ratio: 1 });
  await ops.tap();
  await expect(sphere).toBeInViewport({ ratio: 1 });
  await sphere.tap();
  await expect(sphere).toHaveAttribute('aria-selected', 'true');
  await expect(drawer.getByTitle('Add Union', { exact: true })).toBeInViewport({ ratio: 1 });
});

test('last-row actions stay above the palette and dismiss independently', async ({ page }) => {
  const drawer = page.getByRole('dialog', { name: 'Model tools' });
  await drawer.getByTitle('Add Box', { exact: true }).tap();
  await drawer.getByTitle('Add Cylinder', { exact: true }).tap();
  const trigger = drawer.getByRole('button', { name: 'Actions for Cylinder' });
  await expect(trigger).toBeInViewport({ ratio: 1 });
  await trigger.tap();
  const actions = page.getByRole('dialog', { name: 'Cylinder actions' });
  await expect(actions.getByRole('button', { name: 'Rename' })).toBeInViewport({ ratio: 1 });
  await expect(actions.getByRole('button', { name: 'Delete' })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(actions).toBeHidden();
  await expect(trigger).toBeInViewport({ ratio: 1 });
  await trigger.tap();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(actions).toBeInViewport({ ratio: 1 });
  await expect(actions).toHaveCSS('overflow-y', 'auto');
  await actions.getByRole('button', { name: 'Disable geometry' }).tap();
  await expect(actions).toBeHidden();
  await expect(drawer.getByRole('treeitem', { name: 'Cylinder, disabled' })).toBeVisible();
});
