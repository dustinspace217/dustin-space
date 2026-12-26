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

for (const viewport of [{ width: 1400, height: 850 }, { width: 390, height: 844 }]) {
	for (const { slug, want } of CASES) {
		test(`${slug} at ${viewport.width}px: right size, whole Moon in view, clean off`, async ({ page }, info) => {
			await page.setViewportSize(viewport);
			const button = await open(page, slug);
			await button.click();
			await expect(button).toHaveAttribute('aria-pressed', 'true');
			await page.waitForTimeout(1500);   // OSD's spring animation and tiles
			await page.screenshot({ path: info.outputPath('moon.png') });

			const moon = await page.locator('.osd-moon').boundingBox();
			const view = await page.locator('#osd-viewer').boundingBox();
			expect(Math.abs(moon.width - moon.height)).toBeLessThan(1);
			expect(moon.x).toBeGreaterThanOrEqual(view.x);
			expect(moon.y).toBeGreaterThanOrEqual(view.y);
			expect(moon.x + moon.width).toBeLessThanOrEqual(view.x + view.width);
			expect(moon.y + moon.height).toBeLessThanOrEqual(view.y + view.height);

			const ratio = moon.width / await pictureWidth(page) / want;
			expect(ratio, 'Moon size against the picture').toBeGreaterThan(0.98);
			expect(ratio, 'Moon size against the picture').toBeLessThan(1.02);

			// Scrolling out must not spring the view back in past the Moon.
			await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
			await page.mouse.wheel(0, 100);
			await page.waitForTimeout(1000);
			const later = await page.locator('.osd-moon').boundingBox();
			expect(later.width).toBeLessThanOrEqual(moon.width * 1.02);

			await button.click();
			await expect(page.locator('.osd-moon')).toHaveCount(0);
			await expect(button).toHaveAttribute('aria-pressed', 'false');
		});
	}
}

test('keyboard: Enter toggles; closing and reopening starts without the Moon', async ({ page }) => {
	const button = await open(page, 'veil-nebula');
	await button.focus();
	await page.keyboard.press('Enter');
	await expect(page.locator('.osd-moon')).toHaveCount(1);
	await page.keyboard.press('Escape');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-moon')).toHaveCount(0);
	await expect(page.locator('.osd-moon-btn')).toHaveCount(1);
	await expect(page.locator('.osd-objects-btn')).toHaveCount(1);
});
