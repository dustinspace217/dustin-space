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
async function open(page, slug = 'veil-nebula') {
	await page.goto(`/gallery/${slug}/`);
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

/** painted: how many of the viewer's pixels (one in 100) hold any picture. */
const painted = (page) => page.evaluate(() => {
	const c = document.querySelector('#osd-viewer .openseadragon-canvas canvas');
	if (!c) return 0;
	const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
	let n = 0;
	for (let i = 3; i < d.length; i += 400) if (d[i] > 0) n++;
	return n;
});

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
	// And all three together, taken away one by one.
	for (const one of Object.values(OVERLAYS)) await press(page, one);
	const left = Object.entries(OVERLAYS);
	while (left.length) {
		for (const [name, o] of left) expect(await opacity(page, o.shown), name).toBe(1);
		await press(page, left.shift()[1]);
	}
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
			// A slope, not a late jump.
			expect(full[0] - half[0], `${way}: second half`).toBeGreaterThan(200);
			expect(frames.filter(([, o]) => o > 0.05 && o < 0.95).length, `${way}: steps`).toBeGreaterThan(5);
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
	// At once: the old viewer's removal is still to come, and must not touch the new one.
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-grid-btn')).toHaveAttribute('aria-pressed', 'false', { timeout: 15000 });
	await expect(page.locator('.osd-moon')).toHaveCount(0);
	await page.locator('.osd-moon-btn').press('Enter');
	await page.waitForTimeout(1500);
	expect(await opacity(page, '.osd-moon')).toBe(1);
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

test('a slow Moon picture: nothing shows until it is there, then it fades', async ({ page }) => {
	let release;
	const wait = new Promise((r) => { release = r; });
	await page.route('**/moon.webp', async (route) => { await wait; await route.continue(); });
	await open(page);
	await page.locator('.osd-moon-btn').press('Enter');
	await page.waitForTimeout(1200);
	expect(await opacity(page, '.osd-moon')).toBe(0);
	release();
	await expect(page.locator('.osd-moon')).toHaveCSS('opacity', '1', { timeout: 5000 });
});

/** pick: click a version and wait until its own tiles have arrived and are drawn. */
async function pick(page, strip, version) {
	const answered = page.waitForResponse((r) => r.url().endsWith(`-${version}.dzi`) && r.ok(), { timeout: 15000 });
	const tile = page.waitForResponse((r) => r.url().includes(`-${version}_files/`) && r.ok(), { timeout: 15000 });
	await strip.filter({ hasText: version }).first().click();
	await Promise.all([answered, tile]);
	await expect.poll(() => painted(page), { timeout: 15000 }).toBeGreaterThan(1000);
}

/** The one picture with versions: hold back the tiles of the first one. */
async function switchVersion(page, answer) {
	await open(page, 'tarantula-nebula');
	const strip = page.locator('.revision-btn');
	await press(page, OVERLAYS.grid);
	await page.route('**/*.dzi', answer);
	await strip.filter({ hasText: /v1/ }).first().click();
	return strip;
}

test('switching versions: the buttons say off at once, and a grid pressed meanwhile fades in later', async ({ page }) => {
	let release;
	const wait = new Promise((r) => { release = r; });
	await switchVersion(page, async (route) => { await wait; await route.continue(); });
	const grid = page.locator('.osd-grid-btn');
	await expect(grid).toHaveAttribute('aria-pressed', 'false');
	await grid.press('Enter');
	await page.waitForTimeout(1000);
	expect(await opacity(page, '.osd-grid-canvas')).toBe(0);
	release();
	await expect(page.locator('.osd-grid-canvas')).toHaveCSS('opacity', '1', { timeout: 10000 });
	await expect(grid).toHaveAttribute('aria-pressed', 'true');
});

test('a version that fails after the visitor left it does not close the one on screen', async ({ page }) => {
	let fail;
	const wait = new Promise((r) => { fail = r; });
	const strip = await switchVersion(page, async (route) => {
		if (/v2/.test(route.request().url())) return route.continue();
		await wait; return route.abort();
	});
	await pick(page, strip, 'v2');
	fail();
	await page.waitForTimeout(1000);
	await expect(page.locator('.osd-error, .openseadragon-message')).toHaveCount(0);
	expect(await painted(page)).toBeGreaterThan(1000);
});

test('v1, v2, v1 again: the first request failing late changes nothing', async ({ page }) => {
	let fail, asked = 0;
	const wait = new Promise((r) => { fail = r; });
	const strip = await switchVersion(page, async (route) => {
		if (!/v1/.test(route.request().url()) || ++asked > 1) return route.continue();
		await wait; return route.abort();
	});
	await pick(page, strip, 'v2');
	await pick(page, strip, 'v1');
	expect(asked, 'v1 was asked for twice').toBe(2);
	fail();
	await page.waitForTimeout(1000);
	await expect(page.locator('.osd-error, .openseadragon-message')).toHaveCount(0);
	expect(await painted(page)).toBeGreaterThan(1000);
});

test('a quick version switch takes the grid away at once', async ({ page }) => {
	await open(page, 'tarantula-nebula');
	await press(page, OVERLAYS.grid);
	await page.locator('.revision-btn', { hasText: 'v1' }).click();
	expect(await opacity(page, '.osd-grid-canvas')).toBe(0);
});

test('phone turned before the Moon picture is there: it still waits for it', async ({ page }) => {
	let release;
	const wait = new Promise((r) => { release = r; });
	await page.route('**/moon.webp', async (route) => { await wait; await route.continue(); });
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/gallery/whirlpool-galaxy/');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-moon-btn')).toBeVisible({ timeout: 15000 });
	await page.locator('.osd-moon-btn').press('Enter');
	await page.setViewportSize({ width: 844, height: 390 });
	await page.waitForTimeout(1200);
	await expect(page.locator('.osd-moon')).toHaveCount(1);
	expect(await opacity(page, '.osd-moon')).toBe(0);
	release();
	await expect(page.locator('.osd-moon')).toHaveCSS('opacity', '1', { timeout: 5000 });
});

test('tiles of another shape than the solved picture get no grid, Moon or coordinates', async ({ page }) => {
	for (const [height, fits] of [[4065, true], [3000, false]]) {
		await page.route('**/veil-nebula*.dzi', async (route) => {
			const text = await (await route.fetch()).text();
			await route.fulfill({ contentType: 'application/xml', headers: { 'access-control-allow-origin': '*' }, body: text.replace(/Height="\d+"/, `Height="${height}"`) });
		});
		await page.goto('/gallery/veil-nebula/');
		await page.locator('.zoom-trigger').first().click();
		await expect(page.locator('.osd-objects-btn')).toBeVisible({ timeout: 15000 });
		await expect(page.locator('.osd-grid-btn')).toHaveCount(fits ? 1 : 0);
		await expect(page.locator('.osd-moon-btn')).toHaveCount(fits ? 1 : 0);
		const box = await page.locator('#osd-viewer').boundingBox();
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2);
		await page.waitForTimeout(200);
		expect(await page.locator('#osd-coords-ra').textContent()).toMatch(fits ? /RA \d/ : /^$/);
		await page.unrouteAll();
	}
});

test('the coordinates of one version do not stay on the next', async ({ page }) => {
	await page.goto('/gallery/tarantula-nebula/');
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-grid-btn')).toBeVisible({ timeout: 15000 });
	const box = await page.locator('#osd-viewer').boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2);
	await expect(page.locator('#osd-coords-ra')).toHaveText(/RA \d/);
	await page.locator('.revision-btn:not(.active)').first().press('Enter');   // the pointer stays where it is
	await expect(page.locator('#osd-coords-ra')).toHaveText('');
	await expect(page.locator('#osd-coords-dec')).toHaveText('');
});
