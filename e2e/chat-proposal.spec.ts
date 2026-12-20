import { expect, test } from '@playwright/test';

test('chat keeps model JSON out of streaming replies and restored history', async ({ page }, testInfo) => {
  const intro = 'Here is a sphere with a 12 mm radius.';
  const outro = 'Its diameter is 24 mm.';
  const deltas = [
    intro + '\n', '`', '``js', 'on\n{"action":"replace",',
    '"tree":{"kind":"sphere","params":{"radius":12},"children":[]}}',
    '\n```\n', outro,
  ];
  await page.route('**/v1/messages', route => route.fulfill({
    contentType: 'text/event-stream',
    body: deltas.map(text => 'data: ' + JSON.stringify({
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
