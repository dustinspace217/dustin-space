// tests/probes/light-left.spec.js: the year counter on "When This Light Left".
'use strict';
const { test, expect } = require('@playwright/test');

/** toHeading: scroll picture n's heading to the middle of the screen. */
async function toHeading(page, n) {
	await page.locator('.ll-stop h2').nth(n).evaluate((el) => {
		const r = el.getBoundingClientRect();
		window.scrollBy({ top: r.top + r.height / 2 - innerHeight / 2, behavior: 'instant' });
	});
}

for (const [name, size] of [['desktop', { width: 1400, height: 850 }], ['phone', { width: 390, height: 844 }]]) {
	test(`@ci light left: the counter shows each picture's own date (${name})`, async ({ page }) => {
		await page.setViewportSize(size);
		await page.goto('/when-this-light-left/');
		await expect(page.locator('#ll-clock')).toContainText('today');
		const count = await page.locator('.ll-stop').count();
		for (let n = 0; n < count; n++) {
			const said = await page.locator('.ll-when').nth(n).innerText();
			// "around 380 BCE" against "380 BCE, about ..."; "about 11 million years ago".
			const want = said.match(/left (?:around|about) (.+?) and arrived/)[1].replace(' BCE', '');
			await toHeading(page, n);
			await expect(async () => {
				const shown = (await page.locator('#ll-clock').innerText()).replace(/\s+/g, ' ');
				expect(shown.replace(',', '').startsWith(want.replace(',', '')), `${said} | counter: ${shown}`).toBe(true);
			}).toPass({ timeout: 4000 });
			await expect(page.locator('#ll-clock b')).toBeInViewport({ ratio: 1 });
		}
		// Nothing wider than the screen.
		expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
	});
}

test('@ci light left: the counter only ever runs backward on the way down', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await page.goto('/when-this-light-left/');
	const age = async () => {
		const [n, unit] = (await page.locator('#ll-clock').innerText()).split(/\n+/);
		const v = Number(n.replace(/,/g, ''));
		if (/million/.test(unit)) return v * 1e6;
		if (/^years/.test(unit)) return v;
		return 2026 - (/BCE/.test(unit) ? -v : v);
	};
	expect(await age()).toBe(0);
	let last = -1;
	const end = await page.evaluate(() => document.documentElement.scrollHeight);
	for (let y = 0; y < end; y += 100) {
		await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y);
		await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
		const a = await age();
		expect(a).toBeGreaterThanOrEqual(last);
		last = a;
	}
	expect(last).toBe(23e6);
});

test('@ci light left: without scripts every date is still in the text', async ({ browser }) => {
	const page = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
	await page.goto('/when-this-light-left/');
	await expect(page.locator('#ll-clock')).toBeHidden();
	await expect(page.locator('.ll-when').first()).toContainText('around 1580');
});

test('@ci light left: the phone counter stays one line high, and leaves a sideways phone alone', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto('/when-this-light-left/');
	const clock = page.locator('#ll-clock');
	const high = (await clock.boundingBox()).height;
	await toHeading(page, 5);                      // "3,480 BCE, about 5,500 years ago", the longest
	await expect(clock).toContainText('BCE');
	expect((await clock.boundingBox()).height).toBe(high);
	await page.setViewportSize({ width: 844, height: 390 });
	await expect(clock).toBeHidden();
});
