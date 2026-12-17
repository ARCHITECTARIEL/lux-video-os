import { expect, test } from '@playwright/test';
import { createServer } from '../../server/index.js';

async function withRouteAdapter(run) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('landing page renders conservative workflow and credit copy with working sign-in CTAs', async ({ page, request }) => {
  await withRouteAdapter(async (baseUrl) => {
    const welcome = await request.get(`${baseUrl}/welcome`);
    expect(welcome.ok()).toBe(true);
    expect(welcome.headers()['cache-control']).toBe('no-store');
    expect(await welcome.text()).toContain('<title>LUX Video OS');
  });

  await page.goto('/landing.html');
  await expect(page.locator('h1')).toContainText('Professional business videos.');

  const startLinks = page.getByRole('link', { name: 'Sign in to start' });
  await expect(startLinks).toHaveCount(4);
  for (const cta of await startLinks.all()) {
    await expect(cta).toHaveAttribute('href', '/?signin=1');
  }
  await expect(page.locator('.lp-nav-actions a', { hasText: 'Log in' })).toHaveAttribute('href', '/?signin=1');
  await expect(page.getByRole('link', { name: 'Sign in to review your workspace' })).toHaveAttribute('href', '/?signin=1');
  expect((await request.get('/?signin=1')).ok()).toBe(true);

  await expect(page.locator('.lp-example-card')).toHaveCount(2);
  await expect(page.locator('.lp-tier-card')).toHaveCount(1);
  await expect(page.locator('.lp-price-card')).toHaveCount(0);
  await expect(page.locator('body')).toContainText('Rendering requires credits; no complimentary render or automatic trial credits are included.');
  await expect(page.locator('body')).toContainText('Regular new accounts start with zero render credits.');
  await expect(page.locator('body')).toContainText('Studio shows a server-issued credit quote for the workflow and format you select before you confirm a render.');
  await expect(page.locator('body')).toContainText('An optional AI Copywriter may be available separately in your workspace.');
  await expect(page.locator('body')).toContainText('Credit purchasing is not available from this Welcome page.');
  await expect(page.locator('body')).not.toContainText(/90 credits|≈\s*\d+ videos|\$\s*\d+(?:[.,]\d{1,2})?|Choose (Starter|Growth|Studio)/i);
  await expect(page.locator('body')).not.toContainText(/owned by you|you own|belongs to you|never shared|nothing is shared|not shared with anyone|used to train other models|tied to that render only|do I own/i);

  await page.route('**/api/video-os-lite/session', (route) => route.fulfill({ json: { ok: true, signedIn: false } }));
  await startLinks.first().click();
  await expect(page).toHaveURL(/\/\?signin=1$/);
  await expect(page.locator('#auth-modal')).toBeVisible();
  await expect(page.locator('#auth-modal-title')).toHaveText('Welcome back');
});

test('Welcome videos use the new media and the hero video includes captions', async ({ page, request }) => {
  await page.goto('/landing.html');
  const media = [
    ['lp-hero-video', 'owner-kristian', "Kristian welcome video"],
    ['lp-example-faq', 'customer-qa', 'Customer question and answer example video'],
    ['lp-example-product', 'product-preview', 'Product preview example video'],
  ];
  for (const [id, basename, accessibleName] of media) {
    const video = page.locator(`#${id}`);
    await expect(video).toHaveAccessibleName(accessibleName);
    await expect(video).toHaveAttribute('poster', `/assets/showcase/${basename}.webp`);
    await expect(video.locator('source')).toHaveAttribute('src', `/assets/showcase/${basename}.mp4`);
    await expect(page.locator(`[data-play="${id}"]`)).toBeVisible();
    expect((await request.get(`/assets/showcase/${basename}.webp`)).ok()).toBe(true);
    expect((await request.get(`/assets/showcase/${basename}.mp4`)).ok()).toBe(true);
  }
  await expect(page.locator('#lp-hero-video track')).toHaveAttribute('src', '/assets/showcase/owner-kristian.vtt');
  expect((await request.get('/assets/showcase/owner-kristian.vtt')).ok()).toBe(true);
});

test('FAQ accordion opens and closes independently', async ({ page }) => {
  await page.goto('/landing.html');
  const first = page.locator('.lp-faq-item').first();
  const second = page.locator('.lp-faq-item').nth(1);
  await expect(first).not.toHaveJSProperty('open', true);

  await first.locator('summary').click();
  await expect(first).toHaveJSProperty('open', true);
  await expect(second).not.toHaveJSProperty('open', true);

  await second.locator('summary').click();
  await expect(second).toHaveJSProperty('open', true);
});

test('nav "How it works" link scrolls to the steps section', async ({ page }) => {
  await page.goto('/landing.html');
  await page.locator('.lp-nav-links a', { hasText: 'How it works' }).click();
  await expect(page.locator('#how-it-works')).toBeInViewport();
});

test('nav "Examples" link scrolls to the example section', async ({ page }) => {
  await page.goto('/landing.html');
  await page.locator('.lp-nav-links a', { hasText: 'Examples' }).click();
  await expect(page.locator('#examples')).toBeInViewport();
});

test('pricing is discoverable from Welcome and displays credit packs with checkout unavailable', async ({ page }) => {
  await withRouteAdapter(async (baseUrl) => {
    await page.goto(`${baseUrl}/welcome`);
    await page.getByRole('link', { name: 'Compare credit packs' }).click();
    await expect(page).toHaveURL(`${baseUrl}/pricing`);
    await expect(page.getByRole('heading', { name: 'Video OS credit packs' })).toBeVisible();
    const listedPacks = [
      { packageId: 'credits_500', name: 'Starter', credits: 500, amountCents: 3000 },
      { packageId: 'credits_1000', name: 'Growth', credits: 1000, amountCents: 4800 },
      { packageId: 'credits_2000', name: 'Studio', credits: 2000, amountCents: 9000 },
    ];
    for (const pack of listedPacks) {
      const card = page.locator(`[data-package-id="${pack.packageId}"]`);
      await expect(card.getByRole('heading', { name: pack.name, exact: true })).toBeVisible();
      await expect(card.locator('.pricing-amount')).toHaveText(`$${pack.amountCents / 100}`);
      await expect(card.locator('.pricing-credits')).toHaveText(`${pack.credits.toLocaleString('en-US')} LUX credits`);
    }
    const studioPack = page.locator('[data-package-id="credits_2000"]');
    await expect(studioPack).toContainText('4.5¢ per credit');
    await expect(studioPack).toContainText('Save $6 over two Growth packs');
    await expect(studioPack).toContainText('2 Luxify clips with 400 credits left');

    const comparison = page.getByRole('region', { name: 'What you can make for your business' });
    await expect(comparison.getByRole('heading', { name: 'Standard', exact: true })).toBeVisible();
    await expect(comparison.locator('[data-render-tier="standard"]')).toContainText('See your price in Studio');
    await expect(comparison.locator('[data-render-tier="premium"]')).toContainText('90 LUX credits');
    await expect(comparison.locator('[data-render-tier="premium"]')).toContainText('on-screen captions for customers watching on mute');
    await expect(comparison.locator('[data-render-tier="premium"]')).toContainText('Soft background music');
    await expect(comparison.locator('[data-render-tier="premium"]')).toContainText('Uses $4.05 worth of credits from a Studio pack');
    await expect(comparison.locator('[data-render-tier="luxify"]')).toContainText('800 LUX credits');
    await expect(comparison.locator('[data-render-tier="luxify"]')).toContainText('Uses $36.00 worth of credits from a Studio pack');
    await expect(page.getByText('Credit checkout is currently unavailable.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Studio' })).toHaveAttribute('href', '/?signin=1');
  });
});

test('pricing keeps all three cards and controls usable at narrow widths', async ({ page }) => {
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/pricing.html');
    const cards = page.locator('.pricing-pack');
    await expect(cards).toHaveCount(3);
    const starter = await cards.first().boundingBox();
    const growth = await cards.nth(1).boundingBox();
    expect(growth.y).toBeGreaterThanOrEqual(starter.y + starter.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect((await page.getByRole('link', { name: 'Open Studio' }).boundingBox()).height).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to pricing' })).toBeFocused();
  }
});

test('mobile header stays on one line with no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/landing.html');
  const nav = page.locator('.lp-nav');
  const box = await nav.boundingBox();
  // A wrapped header (logo + actions on separate rows) roughly doubles this
  // height; a single-line header stays comfortably under 80px regardless of
  // exact font metrics.
  expect(box.height).toBeLessThan(80);
  await expect(page.locator('.lp-nav-actions a', { hasText: 'Log in' })).toBeVisible();
  await expect(page.locator('.lp-nav-actions a', { hasText: 'Sign in to start' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

async function disableWebGL(page) {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (['webgl', 'experimental-webgl'].includes(type)) return null;
      return getContext.call(this, type, ...args);
    };
  });
}

test('the highlighted welcome video stays keyboard-playable with reduced motion and no WebGL', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await disableWebGL(page);

  await page.goto('/landing.html');
  const video = page.locator('#lp-hero-video');
  const watch = page.getByRole('link', { name: 'Watch a welcome from Kristian' });
  const play = page.getByRole('button', { name: "Play Kristian's welcome video" });

  await expect(video).toHaveJSProperty('paused', true);
  await expect(video.locator('track[kind="captions"]')).toHaveAttribute('src', '/assets/showcase/owner-kristian.vtt');
  const backlight = await page.locator('.lp-hero-media').evaluate((media) => {
    const style = getComputedStyle(media, '::before');
    return { background: style.backgroundImage, pointerEvents: style.pointerEvents, animation: style.animationName };
  });
  expect(backlight.background).toContain('radial-gradient');
  expect(backlight.pointerEvents).toBe('none');
  expect(backlight.animation).toBe('none');
  await expect(page.locator('.lp-hero')).toHaveAttribute('data-ripple-motion', 'off');
  await expect(page.getByRole('button', { name: 'Pause background motion' })).toBeHidden();
  const ripple = await page.locator('.lp-hero-media').evaluate((media) => getComputedStyle(media, '::after').animationName);
  expect(ripple).toBe('none');

  await watch.focus();
  await expect(watch).toHaveCSS('outline-style', 'solid');
  await watch.press('Enter');
  await expect(video).toHaveJSProperty('paused', false);
  await video.evaluate((player) => player.pause());
  await expect(play).toBeVisible();
  await play.focus();
  await expect(play).toHaveCSS('outline-style', 'solid');
  await play.press('Space');
  await expect(video).toHaveJSProperty('paused', false);
});

test('the eight-second CSS ripple can pause and follows live reduced-motion changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 920 });
  await disableWebGL(page);
  await page.goto('/landing.html');
  const hero = page.locator('.lp-hero');
  const video = page.locator('#lp-hero-video');
  const pause = page.getByRole('button', { name: 'Pause background motion' });
  const readWave = () => page.locator('.lp-hero-media').evaluate((media) => {
    const style = getComputedStyle(media, '::after');
    return { animation: style.animationName, duration: style.animationDuration, repeats: style.animationIterationCount };
  });

  await expect(hero).toHaveAttribute('data-ripple-renderer', 'css');
  await expect(hero).toHaveAttribute('data-ripple-motion', 'running');
  expect(await readWave()).toEqual({ animation: 'lp-video-ripple', duration: '8s', repeats: 'infinite' });
  await pause.focus();
  await expect(pause).toHaveCSS('outline-style', 'solid');
  await pause.press('Space');
  const resume = page.getByRole('button', { name: 'Resume background motion' });
  await expect(resume).toBeFocused();
  await expect(hero).toHaveAttribute('data-ripple-motion', 'off');
  expect((await readWave()).animation).toBe('none');
  await resume.press('Space');
  await expect(hero).toHaveAttribute('data-ripple-motion', 'running');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(hero).toHaveAttribute('data-ripple-motion', 'paused');
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(hero).toHaveAttribute('data-ripple-motion', 'running');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(hero).toHaveAttribute('data-ripple-motion', 'off');
  await expect(pause).toBeHidden();
  expect((await readWave()).animation).toBe('none');
  await expect(video).toHaveJSProperty('paused', true);
});
