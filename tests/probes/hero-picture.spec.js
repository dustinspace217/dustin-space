// tests/probes/hero-picture.spec.js: the home page's large picture.
'use strict';
const { test, expect } = require('@playwright/test');

// Each screen size has its own crop. The page preloads it and the stylesheet paints it;
// if the two ever name different addresses, visitors download the picture twice.
for (const [name, size, crop] of [
	['desktop', { width: 1400, height: 850 }, 'hero-bg-veil-srgb'],
	['phone', { width: 390, height: 844 }, 'hero-bg-veil-west-srgb'],
]) {
	test(`@ci hero picture: one download, and it is the one shown (${name})`, async ({ page }) => {
		const asked = [];
		page.on('response', (r) => { if (r.url().includes('/hero-bg-')) asked.push([new URL(r.url()).pathname, r.status()]); });
		await page.setViewportSize(size);
		await page.goto('/', { waitUntil: 'networkidle' });
		const painted = await page.locator('.hero-bg').evaluate((el) => getComputedStyle(el).backgroundImage);
		const shown = new URL(painted.match(/url\("(.+?)"\)/)[1]).pathname;
		expect(shown).toMatch(new RegExp(`^/assets/immutable/img/${crop}\\.[0-9a-f]{8}\\.webp$`));
		expect(asked).toEqual([[shown, 200]]);
	});
}
