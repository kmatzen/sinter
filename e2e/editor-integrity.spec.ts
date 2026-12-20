import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('modeler-app')).toBeVisible({ timeout: 30_000 });
});

test('modal buttons do not send destructive shortcuts to the selected solid', async ({ page }) => {
  await page.getByTitle('Add Box', { exact: true }).click();
  const box = page.getByRole('treeitem', { name: 'Box', selected: true });
  const settings = page.getByTitle('Settings', { exact: true });
  await settings.click();
  const close = page.getByRole('button', { name: 'Close settings' });
  await expect(close).toBeFocused();
  for (const shortcut of ['Delete', 'Backspace', 'Control+d', 'Control+z', 'Control+v']) {
    await page.keyboard.press(shortcut);
    await expect(close).toBeFocused();
    await expect(box).toBeVisible();
    await expect(page.getByRole('treeitem')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(settings).toBeFocused();
  await page.getByLabel('Export resolution').selectOption('128');
  await page.getByTitle('Export STL', { exact: true }).click();
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeFocused({ timeout: 30_000 });
  await page.keyboard.press('Delete');
  await expect(box).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(cancel).toBeHidden();
  await page.keyboard.press('Delete');
  await expect(box).toHaveCount(0);
});

test('unapplied text blocks save, file export and the command palette until corrected or reverted', async ({ page }) => {
  await page.getByTitle('Add Text', { exact: true }).click();
  const field = page.getByLabel('Text content');
  await field.fill('HELLO 🔧');
  await field.press('Tab');
  await expect(page.getByText('Text edit not applied', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Saved locally')).toHaveCount(0);
  await expect(page.getByTitle('Save local copy')).toBeDisabled();
  for (const format of ['STL', '3MF']) await expect(page.getByTitle('Export ' + format)).toBeDisabled();
  await page.keyboard.press('Control+k');
  await page.getByLabel('Search commands').fill('Export STL');
  await expect(page.getByRole('option', { name: /Export STL/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Revert to/ }).click();
  await expect(field).toHaveValue('Text');
  await field.fill('HELLO');
  await field.press('Enter');
  await expect(page.getByTestId('tree-nodes')).toContainText('HELLO');
  await expect(page.getByTitle('Export STL')).toBeEnabled({ timeout: 20_000 });
});

test('the short-screen menu traps focus and can launch a 3MF export by keyboard', async ({ page }) => {
  await page.getByTitle('Add Box', { exact: true }).click();
  await page.setViewportSize({ width: 320, height: 568 });
  const trigger = page.getByRole('button', { name: 'More actions' });
  await trigger.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const menu = page.getByRole('dialog', { name: 'Project and export actions' });
  await expect(menu.getByRole('button', { name: 'New Project' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(menu.getByRole('button', { name: 'Sign In' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(menu.getByRole('button', { name: 'Settings' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.press('Enter');
  const exportAction = menu.getByRole('button', { name: 'Export 3MF' });
  await expect(exportAction).toBeEnabled();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+Tab');
  await expect(exportAction).toBeFocused();
  await expect(exportAction).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Export Ready' });
  await expect(dialog).toBeVisible({ timeout: 45_000 });
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download' }).click();
  expect((await download).suggestedFilename()).toBe('Untitled.3mf');
});
