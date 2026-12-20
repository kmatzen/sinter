import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

async function mockChat(page: Page, ...replies: string[][]) {
  await page.route('**/v1/messages', route => route.fulfill({
    contentType: 'text/event-stream',
    body: replies.shift()!.map(text => 'data: ' + JSON.stringify({
      type: 'content_block_delta', delta: { type: 'text_delta', text },
    }) + '\n\n').join(''),
  }));
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
    localStorage.setItem('sinter_llm_settings', JSON.stringify({
      version: 2, provider: 'anthropic',
      byProvider: { anthropic: { apiKey: 'mock', apiEndpoint: location.origin } },
    }));
  });
}

test('chat keeps model JSON out of streaming replies and restored history', async ({ page }, testInfo) => {
  const intro = 'Here is a sphere with a 12 mm radius.';
  const outro = 'Its diameter is 24 mm.';
  const deltas = [
    intro + '\n', '`', '``js', 'on\n{"action":"replace",',
    '"tree":{"kind":"sphere","params":{"radius":12},"children":[]}}',
    '\n```\n', outro,
  ];
  await mockChat(page, deltas);
  await page.addInitScript(() => {
    // route.fulfill buffers the whole reply. Deliver one SSE event per frame
    // so the UI has to handle an unfinished fence and incomplete model JSON.
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (!response.url.endsWith('/v1/messages')) return response;
      const events = (await response.text()).trimEnd().split('\n\n');
      return new Response(new ReadableStream({
        async pull(controller) {
          await new Promise(requestAnimationFrame);
          const event = events.shift();
          if (event) controller.enqueue(new TextEncoder().encode(event + '\n\n'));
          else controller.close();
        },
      }), { headers: response.headers });
    };

    // A final text assertion alone misses a flash during streaming. Preserve
    // the first visible fragment across reload, including restored history.
    new MutationObserver(() => {
      if (sessionStorage.getItem('chat-json-leak')) return;
      const leak = document.body?.innerText.match(/[`{}]|"action"|"tree"|"params"|"radius"/);
      if (leak) sessionStorage.setItem('chat-json-leak', leak[0]);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });

  await page.goto('/app');
  const openChat = page.getByRole('button', { name: 'Toggle AI Chat' });
  await openChat.click();
  await page.getByPlaceholder('Describe your model...').fill('Make a sphere');
  await page.getByRole('button', { name: 'Send message' }).click();

  const review = page.getByText('Review proposed model changes');
  const sphere = page.getByRole('treeitem', { name: 'Sphere' });
  const leaked = () => page.evaluate(() => sessionStorage.getItem('chat-json-leak'));
  await expect(review).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(intro)).toBeVisible();
  await expect(page.getByText(outro)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('chat-review.png') });
  expect(await leaked()).toBeNull();
  await expect(sphere).toHaveCount(0);
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(review).toBeHidden();
  await expect(sphere).toBeVisible();
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();

  await page.reload();
  await openChat.click();
  await expect(page.getByText(intro)).toBeVisible();
  await expect(page.getByText(outro)).toBeVisible();
  await expect(review).toBeHidden();
  expect(await leaked()).toBeNull();
});

test('attaching four viewport images to a follow-up keeps the model visible without orbiting', async ({ page }, testInfo) => {
  await mockChat(page,
    ['{"action":"replace","tree":{"id":"ball","kind":"sphere","params":{"radius":12},"children":[]}}'],
    ['{"action":"modify","changes":[{"update":"ball","params":{"radius":15}}]}'],
  );
  await page.goto('/app');
  await page.getByRole('button', { name: 'Toggle AI Chat' }).click();
  const prompt = page.getByPlaceholder('Describe your model...');
  const send = page.getByRole('button', { name: 'Send message' });
  await prompt.fill('Make a sphere');
  await send.click();

  // Read the composited viewport, away from the chat drawer and controls.
  // Calling the engine's screenshot helper would redraw the missing model.
  const canvas = (await page.locator('canvas').first().boundingBox())!;
  const clip = {
    x: Math.round(canvas.x + canvas.width / 2) - 180,
    y: Math.round(canvas.y + canvas.height / 2) - 180,
    width: 360, height: 360,
  };
  const empty = await page.screenshot({ clip });
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Attach viewport images' }).check();
  await prompt.fill('Increase the radius to 15 mm');
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();

  // Wait for framing and the high-quality render to settle before capture.
  let before = empty;
  await expect.poll(async () => {
    const current = await page.screenshot({ clip });
    const settled = !current.equals(empty) && current.equals(before);
    before = current;
    return settled;
  }, { intervals: [350], timeout: 15_000 }).toBe(true);
  await writeFile(testInfo.outputPath('before-capture.png'), before);

  const followUp = page.waitForRequest('**/v1/messages');
  await send.click();
  const blocks = (await followUp).postDataJSON().messages.at(-1).content;
  expect(blocks.filter((block: { type: string }) => block.type === 'image')).toHaveLength(4);
  await expect(page.getByText('Review proposed model changes')).toBeVisible();
  const thumbnails = page.locator('img[src^="data:image/"]');
  await expect(thumbnails).toHaveCount(4);
  await expect.poll(() => thumbnails.evaluateAll(nodes =>
    nodes.every(node => (node as HTMLImageElement).naturalWidth === 256))).toBe(true);

  const after = await page.screenshot({ clip, path: testInfo.outputPath('after-capture.png') });
  await page.screenshot({ path: testInfo.outputPath('chat-after.png') });
  expect(after.equals(before), 'The settled viewport should survive capture').toBe(true);
});
