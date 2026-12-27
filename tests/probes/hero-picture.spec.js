// tests/probes/hero-picture.spec.js: the home page's large picture.
'use strict';
const { test, expect } = require('@playwright/test');

// Each screen size has its own crop. The page preloads it and the stylesheet paints it;
// if the two ever name different addresses, visitors download the picture twice. The
// wrong crop can also be downloaded beside the right one, but not in every visit (until
// 2026-12-27, phones got both in about half), so this looks at ten visits at once.
for (const [name, options, crop] of [
	['desktop', { viewport: { width: 1400, height: 850 } }, 'hero-bg-veil-srgb'],
	['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, 'hero-bg-veil-west-srgb'],
]) {
	test(`@ci hero picture: one download, and it is the one shown (${name})`, async ({ browser }) => {
		await Promise.all(Array.from({ length: 10 }, async () => {
			const context = await browser.newContext(options);
			await context.route('https://live.dustin.space/**', (route) => route.fulfill({ status: 404 }));
			const page = await context.newPage();
			// Requests, because a download that is broken off never gets a response.
			const asked = [], failed = [];
			page.on('request', (r) => { if (r.url().includes('/hero-bg-')) asked.push(new URL(r.url()).pathname); });
			page.on('response', (r) => { if (r.url().includes('/hero-bg-') && r.status() !== 200) failed.push(r.url()); });
			page.on('requestfailed', (r) => failed.push(`${r.url()} ${r.failure().errorText}`));
			// Loaded, not 'networkidle': on a busy machine that can come before main.css.
			await page.goto('/');
			expect(failed, 'downloads that failed').toEqual([]);
			const { painted, onElement, preloaded } = await page.evaluate(() => {
				const el = document.querySelector('.hero-bg');
				return {
					painted: getComputedStyle(el).backgroundImage,
					onElement: el.style.backgroundImage,
					preloaded: [...document.querySelectorAll('link[rel=preload][as=image]')]
						.filter((link) => matchMedia(link.media).matches).map((link) => new URL(link.href).pathname),
				};
			});
			expect(painted, 'no picture is painted').toContain('url(');
			const shown = new URL(painted.match(/url\("(.+?)"\)/)[1]).pathname;
			expect(shown).toMatch(new RegExp(`^/assets/immutable/img/${crop}\\.[0-9a-f]{8}\\.webp$`));
			expect(onElement, 'a picture on the element itself may be downloaded before main.css replaces it').toBe('');
			expect(preloaded).toEqual([shown]);
			expect(asked).toEqual([shown]);
			await context.close();
		}));
	});
}
