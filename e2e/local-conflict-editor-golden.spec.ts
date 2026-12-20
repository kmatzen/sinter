import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { pixels, setupEditorGolden } from './fixtures/editorGolden';

test.use({ reducedMotion: 'reduce', viewport: { width: 1280, height: 820 } });

test('a stale tab can download its own edits and reload without overwriting the latest backup', async ({ page, context }) => {
  await setupEditorGolden(page);
  await page.getByTitle('Add Box', { exact: true }).click();
  const saved = page.getByText('Saved locally', { exact: true });
  await expect(saved).toBeVisible({ timeout: 15_000 });

  const stale = await context.newPage();
  await setupEditorGolden(stale);
  const tree = stale.getByTestId('node-tree');
  await expect(tree.getByRole('treeitem', { name: /Box/ })).toBeVisible({ timeout: 15_000 });

  await page.getByTitle('Add Sphere', { exact: true }).click();
  await expect(saved).toBeVisible({ timeout: 15_000 });
  await tree.getByTitle('Add Cylinder', { exact: true }).click();
  const conflict = stale.getByRole('alert').filter({ hasText: 'Another tab' });
  await expect(conflict).toBeVisible({ timeout: 15_000 });
  await expect(stale.getByText('Saved locally', { exact: true })).toHaveCount(0);

  await expect(conflict).toHaveScreenshot('local-backup-conflict.png', pixels);
  await conflict.getByRole('button', { name: 'Keep a local copy' }).click();
  await expect(stale.getByText('Local copy saved in Projects')).toBeVisible();
  await expect(conflict).toBeVisible();

  const downloading = stale.waitForEvent('download');
  await conflict.getByRole('button', { name: 'Download my copy' }).click();
  const download = await downloading;
  const copy = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(JSON.stringify(copy.tree)).toContain('"kind":"box"');
  expect(JSON.stringify(copy.tree)).toContain('"kind":"cylinder"');
  expect(JSON.stringify(copy.tree)).not.toContain('"kind":"sphere"');

  await conflict.getByRole('button', { name: 'Reload latest' }).click();
  const dialog = stale.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(conflict).toBeVisible();
  await conflict.getByRole('button', { name: 'Reload latest' }).click();
  await dialog.getByRole('button', { name: 'Discard and reload' }).click();
  await expect(stale.getByText('Saved locally', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(conflict).toHaveCount(0);
  const expand = tree.getByTitle('Expand all', { exact: true });
  if (await expand.isVisible()) await expand.click();
  await expect(tree.getByRole('treeitem', { name: /Box/ })).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: /Sphere/ })).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: /Cylinder/ })).toHaveCount(0);

  await stale.getByTitle('Projects', { exact: true }).click();
  await expect(stale.getByRole('button', { name: 'Open Untitled local copy' })).toBeVisible();
});
