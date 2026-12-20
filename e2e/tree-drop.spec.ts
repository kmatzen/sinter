import { expect, test } from '@playwright/test';

test('blank-space palette drop, undo and click all preserve the subtraction', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('node-tree');
  const outline = panel.getByRole('tree');
  const stl = page.getByRole('button', { name: 'Export STL' });
  await panel.getByTitle('Add Box', { exact: true }).click();
  await panel.getByRole('tab', { name: 'Ops' }).click();
  await panel.getByTitle('Add Subtract', { exact: true }).click();
  await panel.getByRole('tab', { name: 'Shapes' }).click();
  const cylinder = panel.getByTitle('Add Cylinder', { exact: true });
  const cutter = outline.getByText('Needs cutter');
  await expect(cutter).toBeVisible();
  await expect(stl).toBeDisabled();

  // Hit the unused part of the tree below the last row, not the slot itself.
  const height = await outline.evaluate(element => element.clientHeight);
  await cylinder.dragTo(outline, { targetPosition: { x: 40, y: height - 24 } });
  const expectRepaired = async () => {
    await expect(outline.getByRole('treeitem')).toHaveCount(3);
    await expect(outline.getByRole('treeitem', { name: 'Subtract', exact: true })).toBeVisible();
    await expect(outline.getByRole('treeitem', { name: 'Cylinder', selected: true })).toBeVisible();
    await expect(cutter).toHaveCount(0);
    await expect(stl).toBeEnabled();
  };
  await expectRepaired();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(cutter).toBeVisible();
  await expect(outline.getByRole('treeitem', { name: /Subtract/, selected: true })).toBeVisible();
  await expect(stl).toBeDisabled();
  await cylinder.click();
  await expectRepaired();
});
