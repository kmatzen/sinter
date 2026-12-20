import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { pixels, setupEditorGolden, settled } from './fixtures/editorGolden';

test.use({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' });

test.beforeEach(async ({ page }) => {
  // Exercise the portable input/download path, including Chromium on localhost.
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'showOpenFilePicker');
    Reflect.deleteProperty(window, 'showSaveFilePicker');
  });
  await page.route(/^https:\/\/(?:www\.googleapis\.com|api\.github\.com)\//, route => route.abort());
  await setupEditorGolden(page);
});

const projects = (page: Page) => page.getByRole('dialog', { name: 'Projects', exact: true });

async function checkStorageChoices(page: Page, snapshot: string) {
  const dialog = projects(page);
  await expect(dialog).toContainText('Google Drive');
  await expect(dialog).toContainText('GitHub');
  await expect(dialog).toBeInViewport({ ratio: 1 });
  for (const name of ['Open project file', 'Download project file']) {
    await expect(dialog.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(dialog).toHaveScreenshot(snapshot, pixels);
}

test('Projects shows file and cloud choices to guests', async ({ page }) => {
  await page.getByTitle('Projects', { exact: true }).click();
  await checkStorageChoices(page, 'projects-storage.png');
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  test('guest storage choices fit the phone Projects dialog', async ({ page }) => {
    await page.getByRole('button', { name: 'More actions' }).tap();
    await page.getByRole('button', { name: 'Open Projects' }).tap();
    await checkStorageChoices(page, 'phone-projects-storage.png');
  });
});

async function chooseFile(page: Page, name: string, buffer: Buffer) {
  const choosing = page.waitForEvent('filechooser');
  await projects(page).getByRole('button', { name: 'Open project file', exact: true }).click();
  await (await choosing).setFiles({ name, mimeType: 'application/json', buffer });
}

test('a guest can reject a bad file and reopen the original editable download', async ({ page }) => {
  const title = page.getByLabel('Project name');
  const width = page.getByRole('textbox', { name: 'Width', exact: true });
  const open = page.getByTitle('Projects', { exact: true });
  const dialog = projects(page);

  await title.fill('Bracket');
  await page.getByTitle('Add Box', { exact: true }).click();
  await width.fill('42');
  await width.press('Enter');
  await settled(page);
  await open.click();
  const downloading = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download project file', exact: true }).click();
  const download = await downloading;
  const filename = download.suggestedFilename();
  expect(filename).toMatch(/\.sinter\.json$/);
  const bytes = await readFile(await download.path());
  const file = JSON.parse(bytes.toString('utf8'));
  expect(file).toMatchObject({
    projectName: 'Bracket', version: 2, tree: { kind: 'box', params: { width: 42 } },
  });
  await dialog.getByRole('button', { name: 'Close projects' }).click();

  // Change both metadata and geometry so an ignored open can't pass the test.
  await title.fill('New draft');
  await page.getByTitle('Add Sphere', { exact: true }).click();
  await settled(page);
  const tree = () => page.evaluate(() => (window as any).__MODELER_STORE__.tree);
  const draft = await tree();
  await open.click();
  await chooseFile(page, 'unsupported.sinter.json', Buffer.from(JSON.stringify({ ...file, version: 999 })));
  await expect(dialog).toContainText(/validation failed|not supported|unsupported|invalid/i);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(title).toHaveValue('New draft');
  expect(await tree()).toEqual(draft);

  await chooseFile(page, filename, bytes);
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(dialog).toBeHidden();
  await settled(page);
  await expect(title).toHaveValue('Bracket');
  await expect(page.getByRole('treeitem')).toHaveCount(1);
  await page.getByRole('treeitem', { name: 'Box' }).click();
  await expect(width).toHaveValue('42.00');
  await width.fill('43');
  await width.press('Enter');
  await expect(width).toHaveValue('43.00');
});
