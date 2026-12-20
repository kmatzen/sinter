import { expect, test, type Page } from '@playwright/test';

// Only substitute the OS picker. Chromium supplies the real file handles,
// staged writes, cross-handle identity checks and storage locks.
const filename = 'Bracket.sinter.json';
async function readWidth(page: Page) {
  return page.evaluate(async name => {
    const file = await (await navigator.storage.getDirectory()).getFileHandle(name);
    return JSON.parse(await (await file.getFile()).text()).tree.params.width;
  }, filename);
}

test('Save updates the chosen file, preserves newer edits and detects external changes', async ({ page }) => {
  test.slow();
  await page.addInitScript(name => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
    const file = async () => (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
    Object.defineProperties(window, {
      showSaveFilePicker: { value: () => {
        localStorage.setItem('savePicks', String(1 + Number(localStorage.getItem('savePicks'))));
        return file();
      } },
      showOpenFilePicker: { value: async () => [await file()] },
    });
  }, filename);
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('modeler-app')).toBeVisible({ timeout: 30_000 });
  const projects = page.getByTitle('Projects', { exact: true });
  const dialog = page.getByRole('dialog', { name: 'Projects', exact: true });
  const save = page.getByTitle('Save file', { exact: true });
  const width = page.getByRole('textbox', { name: 'Width', exact: true });
  const edit = async (value: number) => {
    await width.fill(String(value));
    await width.press('Enter');
    await width.blur();
  };
  await page.getByLabel('Project name').fill('Bracket');
  await page.getByTitle('Add Box', { exact: true }).click();
  await edit(21);
  await projects.click();
  await dialog.getByRole('button', { name: 'Save file as…' }).click();
  await expect(dialog).toBeHidden();
  await expect(save).toBeDisabled();
  expect(await readWidth(page)).toBe(21);

  await edit(22);
  await expect(save).toBeEnabled();
  await page.keyboard.press('Control+s');
  // A File snapshot can become unreadable if the staged write commits
  // between getFile() and text(). Read the bytes after the editor verifies them.
  await expect(save).toBeDisabled();
  expect(await readWidth(page)).toBe(22);

  // The Open picker read width 22 before the user chose to save width 23.
  await edit(23);
  await projects.click();
  await dialog.getByRole('button', { name: 'Open project file' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Save file' }).click();
  await expect(dialog).toBeHidden();
  await expect(width).toHaveValue('23.00');
  expect(await readWidth(page)).toBe(23);

  await page.evaluate(async name => {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
    const other = JSON.parse(await (await handle.getFile()).text());
    other.tree.params.width = 75;
    const writer = await handle.createWritable();
    await writer.write(JSON.stringify(other));
    await writer.close();
  }, filename);
  await edit(24);
  await save.click();
  await expect(page.getByText(/changed outside this editor/)).toBeVisible();
  await expect(width).toHaveValue('24.00');
  expect(await readWidth(page)).toBe(75);

  await projects.click();
  await dialog.getByRole('button', { name: 'Open project file' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('treeitem', { name: 'Box' }).click();
  await expect(width).toHaveValue('75.00');
  await edit(76);
  await save.click();
  await expect(save).toBeDisabled();
  expect(await readWidth(page)).toBe(76);
  expect(await page.evaluate(() => localStorage.getItem('savePicks'))).toBe('1');
  await expect(page.getByText('Saved locally', { exact: true })).toHaveCount(0);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTitle('Save local copy', { exact: true })).toBeVisible();
  await expect(save).toHaveCount(0);
});

test('cloud projects resume in place and can move to an independent browser copy', async ({ page }) => {
  test.slow();
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
    localStorage.setItem('sinter_auth', JSON.stringify({
      provider: 'github', accessToken: 'test-token', refreshToken: null, expiresAt: 0,
      user: { id: '123', provider: 'github', name: 'Tester', email: '', avatar_url: '' },
    }));
  });
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  let gist: { id: string; description: string; files: Record<string, { content: string }>; updated_at: string } | null = null;
  const writes: string[] = [];
  await page.route('https://api.github.com/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'GET') {
      if (url.pathname === '/gists') return route.fulfill({ json: gist ? [gist] : [] });
      if (url.pathname === '/gists/project' && gist) return route.fulfill({
        headers: { etag: gist.updated_at, 'access-control-expose-headers': 'etag' }, json: gist,
      });
      return route.fulfill({ status: 404 });
    }
    writes.push(req.method());
    if (req.method() === 'DELETE') {
      expect(req.headers()['if-match']).toBe('r2');
      gist = null;
      return route.fulfill({ status: 204 });
    }
    const body = req.postDataJSON();
    if (req.method() === 'POST') expect(body.public).toBe(false);
    if (req.method() === 'PATCH') expect(req.headers()['if-match']).toBe('r1');
    gist = { ...gist, ...body, id: 'project', updated_at: 'r' + writes.length };
    return route.fulfill({ json: gist });
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  const name = page.getByLabel('Project name');
  await expect(name).toBeVisible({ timeout: 30_000 });
  await name.fill('Bracket');
  await page.getByTitle('Add Box', { exact: true }).click();
  const projects = page.getByTitle('Projects', { exact: true });
  const dialog = page.getByRole('dialog', { name: 'Projects', exact: true });
  await projects.click();
  await dialog.getByRole('button', { name: 'Save to GitHub Gists', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual(['POST']);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(name).toHaveValue('Bracket', { timeout: 20_000 });
  await expect(page.getByText('GitHub Gists', { exact: true })).toBeVisible();
  const box = page.getByRole('treeitem', { name: 'Box' });
  await box.click();
  const width = page.getByRole('textbox', { name: 'Width', exact: true });
  await width.fill('45');
  await width.press('Enter');
  await page.getByTitle('Save to GitHub Gists', { exact: true }).click();
  await expect(page.getByText('Saved to GitHub Gists')).toBeVisible();
  expect(writes).toEqual(['POST', 'PATCH']);

  await projects.click();
  await dialog.getByRole('button', { name: 'Move Bracket to this browser' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Move to browser' }).click();
  const copy = dialog.getByRole('button', { name: 'Open Bracket local copy' });
  await expect(copy).toBeVisible();
  expect(writes).toEqual(['POST', 'PATCH', 'DELETE']);
  await dialog.getByRole('button', { name: 'Close projects' }).click();
  await name.fill('Different draft');
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
  await projects.click();
  await copy.click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
  await expect(name).toHaveValue('Bracket');
  await box.click();
  await expect(width).toHaveValue('45.00');
  expect(writes).toEqual(['POST', 'PATCH', 'DELETE']);
});
