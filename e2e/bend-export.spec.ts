import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('Draft STL and 3MF retain both spheres on opposite ends of a steep bend', async ({ page }) => {
  test.slow();
  // Use the portable file input in Chromium instead of the OS picker.
  await page.addInitScript(() => { Reflect.deleteProperty(window, 'showOpenFilePicker'); });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Start Modeling/i }).first().click();
  await page.getByRole('button', { name: 'Accept & continue' }).click();
  await page.getByRole('button', { name: 'Projects', exact: true }).click({ timeout: 30_000 });
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Open project file' }).click();
  await (await chooser).setFiles(fileURLToPath(new URL('../docs/examples/bent-spheres.sinter.json', import.meta.url)));
  await expect(page.getByLabel('Project name')).toHaveValue('Bent spheres');
  await page.getByRole('combobox', { name: 'Export resolution' }).selectOption({ label: 'Draft' });

  for (const format of ['STL', '3MF']) {
    await page.getByRole('button', { name: 'Export ' + format }).click();
    const ready = page.getByRole('dialog', { name: 'Export Ready' });
    await expect(ready).toBeVisible({ timeout: 60_000 });
    const downloading = page.waitForEvent('download');
    await ready.getByRole('button', { name: 'Download' }).click();
    const file = await downloading;
    expect(file.suggestedFilename()).toBe('Bent spheres.' + format.toLowerCase());
    await page.getByRole('button', { name: 'Import mesh' }).click();
    const importer = page.getByRole('dialog', { name: 'Import mesh' });
    await importer.getByLabel('Mesh file').setInputFiles({
      name: file.suggestedFilename(), mimeType: 'model/' + format.toLowerCase(), buffer: await readFile(await file.path()),
    });
    await expect(importer).toContainText('closed manifold · 2 shells', { timeout: 20_000 });
    const bounds = await importer.getByText(/^Bounds /).innerText();
    const [width, height, depth] = bounds.match(/[\d.]+/g)!.map(Number);
    // Two 6 mm spheres, each 20 mm past one end of the 150° arc.
    const theta = 75 * Math.PI / 180;
    const span = 6 + 2 * ((10 / theta) * Math.sin(theta) + 20 * Math.cos(theta));
    expect(width).toBeCloseTo(6, 1);
    expect(height).toBeCloseTo(span, 1);
    expect(depth).toBeCloseTo(6, 1);
    await importer.getByRole('button', { name: 'Cancel' }).click();
  }
});
