import { expect, test, type Page } from '@playwright/test';

async function addBox(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sinter_cookie_consent', 'accepted');
    localStorage.setItem('sinter_launched', '1');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Add Box', exact: true }).click();
  await page.waitForFunction(() => {
    const store = (window as any).__MODELER_STORE__;
    return store?.tree && store.evaluatedTree === store.tree && store.sdfDisplay;
  });
  return page.evaluate(() => (window as any).__MODELER_STORE__.selectedNodeId as string);
}

// Project the visible handle, not the invisible picker. No warm-up clicks.
async function handle(page: Page) {
  return page.evaluate(() => {
    const engine = (window as any).__ENGINE_REF__;
    const controls = engine.gizmo.controls;
    const rect = engine.renderer.domElement.getBoundingClientRect();
    const arrow = controls.gizmo.gizmo[controls.mode].children.find((c: any) => c.name === 'X' && c.visible);
    const position = controls.worldPosition.clone();
    position.x += Math.abs(arrow.scale.x) * 0.85;
    position.project(engine.camera);
    return { x: rect.left + rect.width * (1 + position.x) / 2, y: rect.top + rect.height * (1 - position.y) / 2 };
  });
}

for (const pivot of ['selection-center', 'object-origin']) {
  test('first drag moves the box and keeps the gizmo usable with ' + pivot, async ({ page }) => {
    const id = await addBox(page);
    await page.getByLabel('Transform pivot').selectOption(pivot);
    const first = await handle(page);
    await page.mouse.move(first.x, first.y);
    await page.mouse.down();
    await page.mouse.move(first.x + 32, first.y);
    await page.mouse.up();
    const state = await page.evaluate(() => {
      const s = (window as any).__MODELER_STORE__;
      return { kind: s.tree.kind, params: s.tree.params, selected: s.selectedNodeId, transaction: s.historyTransaction };
    });
    expect(state.kind).toBe('translate');
    expect(state.params.x).toBeGreaterThan(0);
    expect(state.params.y).toBeCloseTo(0);
    expect(state.params.z).toBeCloseTo(0);
    expect(state.transaction).toBeNull();
    expect(state.selected).toBeTruthy();
    if (pivot === 'selection-center') expect(state.selected).toBe(id);
    await page.waitForFunction(() => {
      const s = (window as any).__MODELER_STORE__;
      return s.tree === s.evaluatedTree;
    });
    const second = await handle(page);
    await page.mouse.move(second.x, second.y);
    await page.mouse.down();
    await page.mouse.move(second.x + 24, second.y, { steps: 3 });
    await page.mouse.up();
    expect(await page.evaluate(() => (window as any).__MODELER_STORE__.tree.params.x)).toBeGreaterThan(0);
    await page.evaluate(() => (window as any).__MODELER_STORE__.undo());
    expect(await page.evaluate(() => (window as any).__MODELER_STORE__.tree.params.x)).toBeCloseTo(state.params.x);
    await page.evaluate(() => (window as any).__MODELER_STORE__.undo());
    expect(await page.evaluate(() => (window as any).__MODELER_STORE__.tree.id)).toBe(id);
  });
}

test.describe('touch without hover', () => {
  test.use({ hasTouch: true, viewport: { width: 1280, height: 820 } });

  test('first touch drag moves the selected box', async ({ page }) => {
    const id = await addBox(page);
    const { x, y } = await handle(page);
    const session = await page.context().newCDPSession(page);
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 40, y }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const state = await page.evaluate(() => {
      const s = (window as any).__MODELER_STORE__;
      return { x: s.tree.params.x, selected: s.selectedNodeId, transaction: s.historyTransaction };
    });
    expect(state.x).toBeGreaterThan(0);
    expect(state.selected).toBe(id);
    expect(state.transaction).toBeNull();
  });
});

test('a handle click does not pick through the gizmo', async ({ page }) => {
  const id = await addBox(page);
  const { x, y } = await handle(page);
  await page.mouse.click(x, y);
  await page.waitForFunction(() => !(window as any).__ENGINE_REF__.clickPending);
  const state = await page.evaluate(() => {
    const s = (window as any).__MODELER_STORE__;
    return { selected: s.selectedNodeId, kind: s.tree.kind, transaction: s.historyTransaction };
  });
  expect(state).toEqual({ selected: id, kind: 'box', transaction: null });
});
