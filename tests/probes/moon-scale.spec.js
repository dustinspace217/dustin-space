// tests/probes/moon-scale.spec.js — the Moon-to-scale toggle in the deep-zoom
// viewer. Human-run (no @ci tag): it loads OpenSeadragon and real tiles from
// the network.
//
//   npx playwright test --config tests/probes/playwright.config.js moon-scale
//
// Paths are relative: the config supplies baseURL. Each size test leaves a
// screenshot in its output folder.
'use strict';
const { test, expect } = require('@playwright/test');

// Moon width in picture widths: 31.1 arcmin over the field from images.json.
const CASES = [
	{ slug: 'veil-nebula',      want: 31.1 / 60 / 3.77 },    // seven Moons wide
	{ slug: 'ngc-6914',         want: 31.1 / 60 / 3.53 },    // no plate solution: typed-in width
	{ slug: 'whirlpool-galaxy', want: 31.1 / 60 / 0.206 },   // Moon larger than the picture
];

/** open — load a detail page and open its viewer. Returns the Moon button. */
async function open(page, slug) {
	await page.goto(`/gallery/${slug}/`);
	await page.locator('.zoom-trigger').first().click();
	const button = page.locator('.osd-moon-btn');
	await expect(button).toBeVisible({ timeout: 15000 });
	return button;
}

/**
 * pictureWidth — the picture's width on screen, measured on the drawn tiles:
 * the span of canvas columns that hold any paint.
 */
function pictureWidth(page) {
	return page.evaluate(() => {
		const c = document.querySelector('#osd-viewer .openseadragon-canvas canvas');
		const k = c.width / c.getBoundingClientRect().width;
		const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
		let lo = Infinity, hi = -1;
		for (let y = 0; y < c.height; y += 4) {
			for (let x = 0; x < c.width; x += 1) {
				if (d[4 * (y * c.width + x) + 3] > 0) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
			}
		}
		return (hi - lo + 1) / k;
	});
}

/** inside — is box a wholly inside box b? */
const inside = (a, b) => a.x >= b.x && a.y >= b.y
	&& a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

/** settled — wait out OSD's spring animation, then measure Moon, label, view. */
async function settled(page) {
	await page.waitForTimeout(1500);
	const box = (sel) => page.locator(sel).boundingBox();
	return { moon: await box('.osd-moon'), label: await box('.osd-moon-label'), view: await box('#osd-viewer') };
}

const SCREENS = [
	{ width: 1400, height: 850 },
	{ width: 390, height: 844 },
	{ width: 667, height: 331 },     // small phone on its side: the least height for the label
];
/** percent — the viewer's zoom readout as a number; 100 is the fitted picture. */
const percent = async (page) => parseInt(await page.locator('#osd-coords-zoom').textContent(), 10);

for (const viewport of SCREENS) {
	for (const { slug, want } of CASES) {
		test(`${slug} at ${viewport.width}x${viewport.height}: right size, whole Moon in view, clean off`, async ({ page }, info) => {
			await page.setViewportSize(viewport);
			const button = await open(page, slug);
			await button.click();
			await expect(button).toHaveAttribute('aria-pressed', 'true');
			const { moon, label, view } = await settled(page);
			await page.screenshot({ path: info.outputPath('moon.png') });
			expect(Math.abs(moon.width - moon.height)).toBeLessThan(1);
			expect(inside(moon, view), 'whole Moon in view').toBe(true);
			expect(inside(label, view), 'whole label in view').toBe(true);

			const ratio = moon.width / await pictureWidth(page) / want;
			expect(ratio, 'Moon size against the picture').toBeGreaterThan(0.98);
			expect(ratio, 'Moon size against the picture').toBeLessThan(1.02);

			if (want < 1) {
				// It fits: the picture must not move, and the Moon is in its middle.
				expect(await percent(page)).toBe(100);
				expect(Math.abs(moon.x + moon.width / 2 - view.x - view.width / 2)).toBeLessThan(2);
				expect(Math.abs(moon.y + moon.height / 2 - view.y - view.height / 2)).toBeLessThan(2);
			} else {
				expect(await percent(page)).toBeLessThan(60);
				// Scrolling out must not spring the view back in past the Moon.
				await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
				await page.mouse.wheel(0, 100);
				await page.waitForTimeout(1000);
				const later = await page.locator('.osd-moon').boundingBox();
				expect(later.width).toBeLessThanOrEqual(moon.width * 1.02);
			}

			await button.click();
			await expect(page.locator('.osd-moon')).toHaveCount(0);
			await expect(button).toHaveAttribute('aria-pressed', 'false');
			expect(await percent(page)).toBe(100);
		});
	}
}

test('zoomed in: the Moon appears where the visitor is looking, and the view stays', async ({ page }) => {
	const button = await open(page, 'veil-nebula');
	await page.waitForTimeout(800);
	const view = await page.locator('#osd-viewer').boundingBox();
	await page.mouse.move(view.x + view.width * 0.3, view.y + view.height * 0.4);
	for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -100);
	await page.waitForTimeout(1200);
	const before = await percent(page);
	expect(before).toBeGreaterThan(150);
	await button.click();
	const { moon } = await settled(page);
	expect(await percent(page)).toBe(before);
	expect(Math.abs(moon.x + moon.width / 2 - view.x - view.width / 2)).toBeLessThan(2);
	await button.click();
	await page.waitForTimeout(800);
	expect(await percent(page)).toBe(before);
});

test('keyboard: Enter toggles; after closing and reopening, one press shows it again', async ({ page }) => {
	const button = await open(page, 'veil-nebula');
	await button.focus();
	await page.keyboard.press('Enter');
	await expect(page.locator('.osd-moon')).toHaveCount(1);
	await page.keyboard.press('Escape');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-moon')).toHaveCount(0);
	await expect(page.locator('.osd-moon-btn')).toHaveCount(1);
	await expect(page.locator('.osd-objects-btn')).toHaveCount(1);
	await page.waitForTimeout(1500);
	await page.locator('.osd-moon-btn').click();
	await expect(page.locator('.osd-moon')).toHaveCount(1);
});

test('keyboard: the toolbar does not fade while the Moon button has focus', async ({ page }) => {
	const button = await open(page, 'veil-nebula');
	// The pointer comes and goes, which starts OSD's fade.
	await page.locator('#osd-viewer').hover();
	await page.mouse.move(700, 10);
	await button.focus();
	// Pressing it moves the view, and OSD starts a fade after every move.
	await page.keyboard.press('Enter');
	await page.waitForTimeout(5500);
	const opacity = await button.evaluate((el) => {
		let o = 1;
		for (let n = el; n; n = n.parentElement) o *= parseFloat(getComputedStyle(n).opacity);
		return o;
	});
	expect(opacity).toBe(1);
});

test('Objects on: the filter chips leave the Moon button free', async ({ page }) => {
	const button = await open(page, 'veil-nebula');
	await page.waitForTimeout(6000);       // past the first-open label flash
	await page.locator('.osd-objects-btn').click();
	await expect(page.locator('.osd-filter-chips')).toBeVisible();
	// click() itself fails when another element would receive the click.
	await button.click({ timeout: 3000 });
	await expect(page.locator('.osd-moon')).toHaveCount(1);
});

test('a Moon larger than the picture: refitted when the phone turns, gone with Home', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const button = await open(page, 'whirlpool-galaxy');
	await button.click();
	for (const size of [{ width: 844, height: 390 }, { width: 390, height: 844 }]) {
		await page.setViewportSize(size);
		const { moon, label, view } = await settled(page);
		expect(inside(moon, view), `Moon in view at ${size.width}`).toBe(true);
		expect(inside(label, view), `label in view at ${size.width}`).toBe(true);
		await expect(page.locator('.osd-moon')).toHaveCount(1);
	}
	await page.getByTitle('Go home').first().click();
	await expect(page.locator('.osd-moon')).toHaveCount(0);
	await expect(button).toHaveAttribute('aria-pressed', 'false');
});

test('a Moon that fits stays put through Home and a turn of the phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const button = await open(page, 'veil-nebula');
	await button.click();
	await page.setViewportSize({ width: 844, height: 390 });
	await page.waitForTimeout(800);
	await page.getByTitle('Go home').first().click();
	const { moon, view } = await settled(page);
	expect(inside(moon, view)).toBe(true);
	await expect(button).toHaveAttribute('aria-pressed', 'true');
});

test('turning the phone keeps the view of a visitor who has zoomed in', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const button = await open(page, 'whirlpool-galaxy');
	await button.click();
	await page.waitForTimeout(1500);
	for (let i = 0; i < 6; i++) await page.getByTitle('Zoom in').first().click();
	await page.waitForTimeout(1000);
	expect(await percent(page)).toBeGreaterThan(200);
	await page.setViewportSize({ width: 844, height: 390 });
	await page.waitForTimeout(1500);
	expect(await percent(page)).toBeGreaterThan(120);
	await expect(page.locator('.osd-moon')).toHaveCount(1);
});

for (const turned of [false, true]) {
	test(`closing and reopening on a phone fits the picture again${turned ? ', turned in between' : ''}`, async ({ page }) => {
		await page.setViewportSize(turned ? { width: 844, height: 390 } : { width: 390, height: 844 });
		await open(page, 'veil-nebula');
		await page.keyboard.press('Escape');
		await page.setViewportSize({ width: 390, height: 844 });
		await page.waitForTimeout(800);        // long enough for OSD to notice the hidden box
		await page.locator('.zoom-trigger').first().click();
		await expect(page.locator('.osd-moon-btn')).toHaveCount(1);
		await page.waitForTimeout(1500);
		await expect(page.locator('#osd-coords-zoom')).toHaveText('100%');
	});
}

test('a revision that fails to load says so, and the viewer opens again', async ({ page }) => {
	await page.route('**/tarantula-nebula-v1.dzi', (route) => route.abort());
	await open(page, 'tarantula-nebula');
	await page.waitForTimeout(1000);
	await page.locator('.revision-btn', { hasText: 'v1' }).click();
	await expect(page.locator('.osd-error')).toBeVisible();
	await expect(page.locator('#osd-coords')).toBeHidden();      // no zoom reading for a dead viewer
	// The other revision still works from here.
	await page.locator('.revision-btn', { hasText: 'v2' }).click();
	await expect(page.locator('.osd-moon-btn')).toBeVisible({ timeout: 15000 });
	await expect(page.locator('.osd-error')).toHaveCount(0);
	await page.keyboard.press('Escape');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-moon-btn')).toBeVisible({ timeout: 15000 });
	await expect(page.locator('.osd-error')).toHaveCount(0);
});

test('viewer script fails, a retry is pending, Escape: the viewer stays closed', async ({ page }) => {
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	let asked = 0;
	await page.route('**/openseadragon.min.js', async (route) => {
		asked += 1;
		if (asked === 1) return route.abort();
		await gate;
		return route.continue();
	});
	await page.goto('/gallery/tarantula-nebula/');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-error')).toBeVisible();
	await page.locator('.revision-btn', { hasText: 'v1' }).click();
	await expect.poll(() => asked).toBe(2);
	await page.keyboard.press('Escape');
	await expect(page.locator('#zoom-lightbox')).toBeHidden();
	release();
	await page.waitForFunction(() => typeof OpenSeadragon !== 'undefined');
	await page.waitForTimeout(500);
	await expect(page.locator('#zoom-lightbox')).toBeHidden();
});
