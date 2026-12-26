// tests/probes/viewer-overlays.spec.js: objects, sky grid and Moon in the
// deep-zoom viewer: each has its own button, and all fade at one speed.
// Human-run, like moon-scale.spec.js (OpenSeadragon and tiles from the network).
'use strict';
const { test, expect } = require('@playwright/test');

const OVERLAYS = {
	objects: { button: '.osd-objects-btn', shown: '.osd-annotation' },
	grid:    { button: '.osd-grid-btn',    shown: '.osd-grid-canvas' },
	moon:    { button: '.osd-moon-btn',    shown: '.osd-moon' },
};

/** open: load the page, open the viewer, wait until the introductory flash is over. */
async function open(page) {
	await page.goto('/gallery/veil-nebula/');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-moon-btn')).toBeVisible({ timeout: 15000 });
	await expect(page.locator('.osd-grid-canvas')).toHaveCSS('opacity', '1', { timeout: 8000 });
	await expect(page.locator('.osd-grid-canvas')).toHaveCSS('opacity', '0', { timeout: 8000 });
}

/** opacity: of the first element of a kind, 0 when there is none. */
const opacity = (page, sel) => page.evaluate((s) => {
	const el = document.querySelector(s);
	return el ? Number(getComputedStyle(el).opacity) : 0;
}, sel);

/** press: click a button and record its overlay's opacity on every frame for a second. */
const press = (page, { button, shown }) => page.evaluate(([b, s]) => new Promise((done) => {
	const el = document.querySelector(b), frames = [];
	el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	const from = performance.now();
	(function look() {
		const o = document.querySelector(s);
		frames.push([performance.now() - from, o ? Number(getComputedStyle(o).opacity) : 0]);
		if (performance.now() - from < 1000) requestAnimationFrame(look); else done(frames);
	}());
}), [button, shown]);

test('each overlay has its own button, and shows and hides alone', async ({ page }) => {
	await open(page);
	for (const [name, one] of Object.entries(OVERLAYS)) {
		await press(page, one);
		for (const [other, o] of Object.entries(OVERLAYS)) {
			expect(await opacity(page, o.shown), `${name} pressed: ${other}`).toBe(other === name ? 1 : 0);
			await expect(page.locator(o.button)).toHaveAttribute('aria-pressed', String(other === name));
		}
		await press(page, one);
		expect(await opacity(page, one.shown)).toBe(0);
	}
	await expect(page.locator('.osd-moon')).toHaveCount(0);      // removed once faded
});

for (const [name, one] of Object.entries(OVERLAYS)) {
	test(`${name}: fades in and out over 0.7 seconds`, async ({ page }) => {
		await open(page);
		for (const way of ['in', 'out']) {
			const frames = await press(page, one);
			const up = way === 'in' ? (o) => o : (o) => 1 - o;
			const half = frames.find(([, o]) => up(o) >= 0.5), full = frames.find(([, o]) => up(o) >= 0.999);
			expect(half[0], `${way}: half way`).toBeGreaterThan(200);
			expect(half[0], `${way}: half way`).toBeLessThan(650);      // a busy machine starts late
			expect(full[0], `${way}: all the way`).toBeGreaterThan(550);
		}
	});
}

test('the Moon pressed twice in a row ends up gone, three times: there once', async ({ page }) => {
	await open(page);
	const button = page.locator('.osd-moon-btn');
	await button.press('Enter'); await button.press('Enter');
	await expect(page.locator('.osd-moon')).toHaveCount(0);
	await button.press('Enter'); await button.press('Enter'); await button.press('Enter');
	await expect(page.locator('.osd-moon')).toHaveCount(1);
	await expect(button).toHaveAttribute('aria-pressed', 'true');
	await expect(page.locator('.osd-moon')).toHaveCSS('opacity', '1');
});

test('closing the viewer in the middle of a fade leaves nothing behind', async ({ page }) => {
	const errors = [];
	page.on('pageerror', (e) => errors.push(String(e)));
	await open(page);
	for (const { button } of Object.values(OVERLAYS)) await page.locator(button).press('Enter');
	await page.waitForTimeout(900);
	await page.locator('.osd-moon-btn').press('Enter');
	await page.keyboard.press('Escape');
	await page.waitForTimeout(900);
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-grid-btn')).toHaveAttribute('aria-pressed', 'false', { timeout: 15000 });
	await expect(page.locator('.osd-moon')).toHaveCount(0);
	expect(errors).toEqual([]);
});

test('the grid writes nothing over the toolbar', async ({ page }) => {
	await page.setViewportSize({ width: 1300, height: 800 });      // the Veil reaches under the buttons
	await open(page);
	await press(page, OVERLAYS.grid);
	const paint = await page.evaluate(() => {
		const c = document.querySelector('.osd-grid-canvas'), k = c.width / c.getBoundingClientRect().width;
		const bar = document.querySelector('.osd-grid-btn').parentElement.getBoundingClientRect(), box = c.getBoundingClientRect();
		// Label boxes are the only paint this opaque; the lines are at most 0.8.
		const opaque = (x, y, w, h) => { const d = c.getContext('2d').getImageData(x * k, y * k, w * k, h * k).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 235) n++; return n; };
		return { toolbar: opaque(0, 0, bar.right - box.left, bar.bottom - box.top), beside: opaque(bar.right - box.left, 0, 600, 40) };
	});
	expect(paint.beside).toBeGreaterThan(100);        // control: there are labels to find
	expect(paint.toolbar).toBe(0);
});
