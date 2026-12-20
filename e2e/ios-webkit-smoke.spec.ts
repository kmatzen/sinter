import { readFile } from 'node:fs/promises';
import { devices, expect, test, type Locator, type Page } from '@playwright/test';

// Browser coverage for docs/browser-support.md. WebKit emulates touch and
// viewport changes. The iOS keyboard, device rotation and Files still need
// the separate physical Safari release check.
test.beforeEach(async ({ page }) => {
  await page.route(/^https:\/\//, route => route.abort());
});

async function enterModeler(page: Page, firstVisit = false) {
  if (firstVisit) {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Start Modeling/i }).first().tap();
    await page.getByRole('button', { name: 'Accept & continue' }).tap();
  } else {
    await page.addInitScript(() => {
      localStorage.setItem('sinter_launched', '1');
      localStorage.setItem('sinter_cookie_consent', 'accepted');
    });
    await page.goto('/app', { waitUntil: 'domcontentloaded' });
  }
  await expect(page.getByTestId('modeler-app')).toBeVisible({ timeout: 30_000 });
}

const tools = (page: Page) => page.getByRole('dialog', { name: 'Model tools' });
const properties = (page: Page) => page.getByRole('dialog', { name: 'Properties', exact: true });

async function openMore(page: Page) {
  await page.getByRole('button', { name: 'More actions' }).tap();
  return page.getByRole('dialog', { name: 'Project and export actions' });
}

async function chooseAction(page: Page, name: string) {
  const menu = await openMore(page);
  await menu.getByRole('button', { name, exact: true }).tap();
}

async function addBox(page: Page) {
  await page.getByRole('button', { name: 'Node tree', exact: true }).tap();
  await tools(page).getByTitle('Add Box', { exact: true }).tap();
  await expect(tools(page).getByRole('treeitem', { name: 'Box' })).toBeVisible();
}

async function downloadFile(page: Page, button: Locator, mimeType: string) {
  const [file] = await Promise.all([page.waitForEvent('download'), button.tap()]);
  return { name: file.suggestedFilename(), mimeType, buffer: await readFile(await file.path()) };
}

for (const profile of ['iPhone 13', 'iPad Mini'] as const) {
  test.describe(profile, () => {
    // Browser selection is worker-scoped. Only change the device context here.
    const { defaultBrowserType: _, ...device } = devices[profile];
    test.use(device);
    const tablet = profile === 'iPad Mini';
    const portrait = device.viewport;
    const landscape = devices[profile + ' landscape'].viewport;

    test('touch edits survive browser recovery and a guest project file round trip', async ({ page }) => {
      await enterModeler(page, true);
      const title = page.getByLabel('Project name');
      await title.fill('Bracket');
      await title.blur();
      await addBox(page);
      await tools(page).getByLabel('Close node tree').tap();
      await page.getByLabel('Properties', { exact: true }).tap();

      // The desktop inspector also stays mounted behind the mobile sheet.
      const width = properties(page).getByLabel('Width', { exact: true });
      await expect(width).toHaveAttribute('inputmode', 'decimal');
      await expect(width).toHaveAttribute('enterkeyhint', 'done');
      await expect(width).toHaveCSS('font-size', '16px');
      await width.tap();
      await width.fill('42');
      await width.press('Enter');
      await expect(width).toHaveValue('42.00');
      await properties(page).getByLabel('Close properties').tap();

      // The save status is rendered but visually hidden in the narrow toolbar.
      await expect(page.getByText('Saved locally', { exact: true })).toBeAttached({ timeout: 15_000 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(title).toHaveValue('Bracket', { timeout: 20_000 });
      await chooseAction(page, 'Open Projects');
      const dialog = page.getByRole('dialog', { name: 'Projects', exact: true });
      await expect(dialog.getByRole('button', { name: 'Open Bracket from browser storage' })).toBeVisible();
      const file = await downloadFile(page, dialog.getByLabel('Download project file'), 'application/json');
      expect(file.name).toBe('Bracket.sinter.json');
      expect(JSON.parse(file.buffer.toString())).toMatchObject({
        projectName: 'Bracket', tree: { kind: 'box', params: { width: 42 } },
      });
      await dialog.getByLabel('Close projects').tap();

      await title.fill('Temporary');
      await title.blur();
      await chooseAction(page, 'Open Projects');
      const [picker] = await Promise.all([page.waitForEvent('filechooser'), dialog.getByLabel('Open project file').tap()]);
      await picker.setFiles(file);
      await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).tap();
      await expect(dialog).toBeHidden();
      await expect(title).toHaveValue('Bracket');
      await page.getByRole('button', { name: 'Node tree', exact: true }).tap();
      const box = tools(page).getByRole('treeitem', { name: 'Box' });
      await box.tap();
      await expect(box).toHaveAttribute('aria-selected', 'true');
      await tools(page).getByLabel('Close node tree').tap();
      await page.getByLabel('Properties', { exact: true }).tap();
      await expect(width).toHaveValue('42.00');
    });

    test('tree and properties respond to landscape and return to portrait', async ({ page }) => {
      await enterModeler(page);
      await addBox(page);
      for (const treeOpen of [true, false]) {
        if (!treeOpen) await page.getByLabel('Properties', { exact: true }).tap();
        const panel = treeOpen ? tools(page) : properties(page);
        await expect(panel).toBeVisible();
        await page.setViewportSize(landscape);
        if (tablet) {
          // At 1024px the sidebars replace both overlays. Wait for unmount,
          // since CSS hides the drawer before the resize handler clears it.
          await expect(page.locator('[role="dialog"]')).toHaveCount(0);
          await expect(page.getByTestId('node-tree').getByRole('treeitem', { name: 'Box' })).toBeInViewport({ ratio: 1 });
          await expect(page.getByRole('textbox', { name: 'Width', exact: true })).toHaveValue('50.00');
        } else {
          await expect(panel).toBeInViewport({ ratio: 1 });
          if (treeOpen) {
            await expect(panel.getByRole('treeitem', { name: 'Box' })).toBeInViewport({ ratio: 1 });
            await expect(panel.getByRole('tab', { name: 'Shapes' })).toBeInViewport({ ratio: 1 });
          } else {
            await expect(panel.getByLabel('Width', { exact: true })).toHaveValue('50.00');
          }
        }
        await page.setViewportSize(portrait);
        await expect(page.getByRole('button', { name: 'Node tree', exact: true })).toBeVisible();
        // A phone stays in the drawer layout throughout the rotation.
        if (!tablet) await panel.getByLabel(treeOpen ? 'Close node tree' : 'Close properties').tap();
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
    });

    test('wide touch menus have dark native controls and room for their labels', async ({ page }) => {
      if (!tablet) await page.setViewportSize(landscape);
      await enterModeler(page);
      const toolbar = page.getByTestId('viewport-top-toolbar');
      const quality = toolbar.getByLabel('Preview quality');
      await expect(quality).toHaveCSS('color-scheme', 'dark');
      await page.evaluate(() => document.fonts.ready);
      for (const name of ['Transform pivot', 'Named view']) {
        const menu = toolbar.getByLabel(name, { exact: true });
        await expect(menu).toBeInViewport({ ratio: 1 });
        const freeSpace = await menu.evaluate((element: HTMLSelectElement) => {
          const style = getComputedStyle(element);
          const context = document.createElement('canvas').getContext('2d')!;
          context.font = style.fontSize + ' ' + style.fontFamily;
          return element.clientWidth - context.measureText(element.selectedOptions[0].text).width;
        });
        // Leave space for the native menu indicator and horizontal padding.
        expect(freeSpace).toBeGreaterThanOrEqual(24);
      }
    });

    test('Draft 3MF and STL downloads reopen as closed meshes and STL imports into the tree', async ({ page }) => {
      test.slow();
      await enterModeler(page);
      await addBox(page);
      await tools(page).getByLabel('Close node tree').tap();

      for (const format of ['3MF', 'STL']) {
        const menu = await openMore(page);
        await menu.getByLabel('Export resolution').selectOption({ label: 'Draft' });
        const start = menu.getByRole('button', { name: 'Export ' + format });
        await expect(start).toBeEnabled({ timeout: 30_000 });
        await start.tap();
        const ready = page.getByRole('dialog', { name: 'Export Ready' });
        await expect(ready).toBeVisible({ timeout: 60_000 });
        const download = ready.getByRole('button', { name: 'Download' });
        await expect(download).toBeInViewport({ ratio: 1 });
        const file = await downloadFile(page, download, 'model/' + format.toLowerCase());
        expect(file.name).toBe('Untitled.' + format.toLowerCase());

        await chooseAction(page, 'Import mesh');
        const importer = page.getByRole('dialog', { name: 'Import mesh' });
        const chooseMesh = importer.getByRole('button', { name: /Choose an STL/ });
        const [picker] = await Promise.all([page.waitForEvent('filechooser'), chooseMesh.tap()]);
        await picker.setFiles(file);
        await expect(importer).toContainText('closed manifold · 1 shell', { timeout: 20_000 });
        await expect(importer).toContainText('Bounds 50.00 × 30.00 × 50.00 mm');
        if (format === '3MF') {
          await expect(importer).toContainText('millimeter (declared)');
          await importer.getByRole('button', { name: 'Cancel' }).tap();
        } else {
          await expect(importer.getByLabel('STL coordinate unit')).toHaveValue('mm');
          await importer.getByLabel('Distance-field resolution').selectOption('32');
          await importer.getByRole('button', { name: 'Import approximately' }).tap();
          await expect(importer).toBeHidden();
          if (await properties(page).isVisible()) await properties(page).getByLabel('Close properties').tap();
          await page.getByRole('button', { name: 'Node tree', exact: true }).tap();
          await expect(tools(page).getByRole('treeitem', { name: /Imported Mesh/ })).toBeVisible();
        }
      }
    });

    test('chat, shortcut help, Projects and Settings all have touch exits', async ({ page }) => {
      await enterModeler(page);
      await page.getByLabel('Toggle AI Chat').tap();
      const chat = page.getByPlaceholder('Describe your model...');
      await expect(chat).toBeVisible();
      await page.getByLabel('Close AI Chat').tap();
      await expect(chat).toBeHidden();

      await page.getByRole('button', { name: /keyboard shortcuts and accessibility help/i }).tap();
      const help = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
      const closeHelp = help.getByLabel('Close keyboard shortcuts');
      await expect(closeHelp).toBeInViewport({ ratio: 1 });
      await page.setViewportSize(landscape);
      const lastTip = help.getByText(/keyboard and screen-reader alternative/);
      await lastTip.scrollIntoViewIfNeeded();
      await expect(lastTip).toBeInViewport({ ratio: 1 });
      await expect(closeHelp).toBeInViewport({ ratio: 1 });
      await closeHelp.tap();
      await expect(help).toBeHidden();
      await page.setViewportSize(portrait);

      for (const name of ['Projects', 'Settings']) {
        await chooseAction(page, name === 'Projects' ? 'Open Projects' : name);
        const dialog = page.getByRole('dialog', { name, exact: true });
        const close = dialog.getByRole('button', { name: 'Close ' + name.toLowerCase() });
        await expect(close).toBeInViewport({ ratio: 1 });
        await close.tap();
        await expect(dialog).toBeHidden();
      }
    });
  });
}
