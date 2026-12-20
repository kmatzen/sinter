import { expect, test } from '@playwright/test';

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  reducedMotion: 'reduce',
});

test('mobile landing prioritizes the hero and waits for readers to approach features', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/hero-bg-*.webp', async route => {
    await waiting;
    await route.continue();
  });

  const demo = page.getByRole('img', { name: /Sinter geometry/ });
  const features = page.locator('#features');
  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: /Start Modeling/ }).first()).toBeEnabled();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
    });
    expect(requests.filter(url => url.includes('/hero-bg'))).toEqual([expect.stringMatching(/\/hero-bg-768\.webp$/)]);
    expect(requests.filter(url => /\/HeroDemo|\/three[.\-_/]|fonts\.(googleapis|gstatic)\./.test(url))).toEqual([]);
    await expect(demo).toHaveCount(0);
  } finally {
    release();
  }
  await expect(demo).toBeVisible({ timeout: 15_000 });
  expect(requests.filter(url => url.includes('/feature-'))).toEqual([]);
  await features.getByRole('heading', { level: 2 }).scrollIntoViewIfNeeded();
  const image = features.locator('img').first();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
});

test('the preview still works when the hero image is unavailable', async ({ page }) => {
  await page.route('**/hero-bg-*.webp', route => route.abort());
  await page.goto('/');
  await expect(page.getByRole('img', { name: /Sinter geometry/ })).toBeVisible({ timeout: 15_000 });
});
