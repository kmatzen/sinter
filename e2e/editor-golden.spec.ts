import { test, expect, type Page } from '@playwright/test';

import { setupEditorGolden, pixels, settled } from './fixtures/editorGolden';

// Run with the golden project's pinned Chromium and SwiftShader. Wait for the
// bundled fonts so the screenshots use the same metrics as the editor.
test.use({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' });
test.beforeEach(async ({ page }) => setupEditorGolden(page));

async function lettering(page: Page) {
  await page.getByTitle('Add Text', { exact: true }).click();
  const input = page.getByLabel('Text content');
  await input.fill('O');
  await input.press('Enter');
  await settled(page);
  await page.getByTitle('Frame all', { exact: true }).click();
  await settled(page);
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('O');
}

test('text editing, validation and separate viewport quality', async ({ page }) => {
  await lettering(page);
  await expect(page).toHaveScreenshot('editor-lettering.png', pixels);
  const input = page.getByLabel('Text content');
  await input.fill('  ');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input.locator('..')).toHaveScreenshot('editor-invalid-text.png', pixels);
  await input.press('Escape');
  await expect(input).toHaveValue('O');
  const quality = page.getByLabel('Preview quality');
  const canvas = page.locator('canvas').first();
  const width = await canvas.evaluate(c => c.width);
  await quality.selectOption('draft');
  await expect.poll(() => canvas.evaluate(c => c.width)).toBe(Math.floor(width / 2));
  await expect(page.getByLabel('Export resolution')).toHaveValue('256');
  await expect(page.getByTestId('viewport-top-toolbar')).toHaveScreenshot('editor-draft.png', pixels);
  await quality.selectOption('full');
  await expect.poll(() => canvas.evaluate(c => c.width)).toBe(width);
});

test('gizmo handles in all three modes on a selected box', async ({ page }) => {
  await page.getByTitle('Add Box', { exact: true }).click();
  await settled(page);
  for (const [mode, key] of [['move', 'w'], ['rotate', 'e'], ['scale', 'r']]) {
    if (mode !== 'move') await page.keyboard.press(key);
    await page.waitForFunction(expected => {
      const controls = (window as any).__ENGINE_REF__.gizmo.controls;
      return controls.enabled && controls.mode === expected;
    }, mode === 'move' ? 'translate' : mode);
    await expect(page.locator('canvas').first()).toHaveScreenshot('gizmo-' + mode + '.png', pixels);
  }
});

test('chosen boolean, missing input, disabled export and repaired tree', async ({ page }) => {
  const tree = page.getByTestId('node-tree');
  await tree.getByTitle('Add Box', { exact: true }).click();
  await tree.getByRole('tab', { name: 'Ops' }).click();
  await tree.getByTitle('Add Subtract', { exact: true }).click();
  await page.mouse.move(0, 0);
  await expect(tree.getByText('Needs cutter')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export STL' })).toBeDisabled();
  await expect(tree).toHaveScreenshot('tree-missing-cutter.png', pixels);
  await tree.getByRole('tab', { name: 'Shapes' }).click();
  await tree.getByTitle('Add Star', { exact: true }).click();
  await settled(page);
  await expect(page.getByRole('button', { name: 'Export STL' })).toBeEnabled();
  await tree.getByRole('button', { name: 'intersect', exact: true }).click();
  await tree.getByTitle('Add Hexagon', { exact: true }).click();
  await settled(page);
  await expect(tree.getByRole('treeitem', { name: /Intersect/ }).first()).toBeVisible();
  await expect(tree).toHaveScreenshot('tree-combine.png', pixels);
});

test('vector lettering STL preflight', async ({ page }) => {
  await lettering(page);
  await page.getByLabel('Export resolution').selectOption('128');
  await page.getByRole('button', { name: 'Export STL' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export Ready' });
  await expect(dialog.getByText('Watertight', { exact: true })).toBeVisible({ timeout: 100_000 });
  await expect(dialog).toHaveScreenshot('editor-export.png', pixels);
});

test('inspect proposal sources and resolve a cloud conflict', async ({ page }) => {
  // Local fixtures exercise the real review surfaces without provider traffic.
  await page.evaluate(async () => {
    const { useChatStore } = await import('/src/store/chatStore.ts');
    useChatStore.setState({
      isOpen: true,
      messages: [{ role: 'user', content: 'Add a label to the plate.' }],
      pendingProposal: {
        summary: ['Add a child to Plate'], affectedNodeIds: ['plate'], tree: null, baseHash: 'stale',
        source: { model: 'Test model', selection: ['plate'], images: 0,
          tools: [{ action: 'inspect', result: JSON.stringify({ size: [64, 22, 4.5], samples: [] }) }] },
      },
    });
  });
  await page.getByText(/Proposal sources/).click();
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('model changed');
  await expect(page.getByText('Review proposed model changes').locator('..')).toHaveScreenshot('editor-proposal.png', pixels);
  await page.getByLabel('Close AI Chat').click();
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/store/projectStore.ts');
    useProjectStore.setState({ saveConflict: true, saveError: 'Local edits arrived during refresh. Reload or save a copy.' });
  });
  await expect(page.getByRole('alert')).toHaveScreenshot('editor-conflict.png', pixels);
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  test('shortcut help keeps its close button in view on a short screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await page.getByRole('button', { name: /keyboard shortcuts and accessibility help/i }).tap();
    const dialog = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    const close = dialog.getByLabel('Close keyboard shortcuts');
    await expect(close).toBeInViewport({ ratio: 1 });
    const target = await close.boundingBox();
    expect(Math.min(target!.width, target!.height)).toBeGreaterThanOrEqual(44);
    await expect(dialog).toHaveScreenshot('phone-shortcuts.png', pixels);

    await page.setViewportSize({ width: 844, height: 390 });
    await dialog.getByText(/keyboard and screen-reader alternative/).scrollIntoViewIfNeeded();
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(dialog).toHaveScreenshot('phone-shortcuts-landscape.png', pixels);
    await close.tap();
    await expect(dialog).toBeHidden();
  });

  test('tree drawer, palette and text sheet', async ({ page }) => {
    await page.getByLabel('Node tree', { exact: true }).tap();
    const drawer = page.getByRole('dialog');
    await drawer.getByTitle('Add Text', { exact: true }).tap();
    await expect(drawer.getByRole('treeitem').first()).toBeVisible();
    await expect(drawer).toHaveScreenshot('phone-tree.png', pixels);
    await drawer.getByLabel('Close node tree').tap();
    await page.getByLabel('Properties', { exact: true }).tap();
    await expect(page.getByRole('dialog').getByLabel('Text content')).toHaveValue('Text');
    await expect(page.getByRole('dialog')).toHaveScreenshot('phone-text.png', pixels);
  });
});
