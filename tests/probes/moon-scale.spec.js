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
	{ slug: 'ngc-6914',         want: 31.1 / 60 / 3.53 },
	{ slug: 'omega-nebula',     want: 31.1 / 60 / 0.608 },   // nearly as large as the picture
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

/** pictureBox — the picture on screen, measured on the drawn tiles. */
function pictureBox(page) {
	return page.evaluate(() => {
		const c = document.querySelector('#osd-viewer .openseadragon-canvas canvas');
		const r = c.getBoundingClientRect(), k = c.width / r.width;
		const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
		let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
		for (let y = 0; y < c.height; y += 2) {
			for (let x = 0; x < c.width; x += 1) {
				if (d[4 * (y * c.width + x) + 3] === 0) continue;
				x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
			}
		}
		return { x: r.x + x0 / k, y: r.y + y0 / k, width: (x1 - x0 + 1) / k, height: (y1 - y0 + 1) / k };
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

			const ratio = moon.width / (await pictureBox(page)).width / want;
			expect(ratio, 'Moon size against the picture').toBeGreaterThan(0.98);
			expect(ratio, 'Moon size against the picture').toBeLessThan(1.02);

			// The disc is a layer of its own, which the boxes above do not see.
			const disc = await page.locator('.osd-moon').evaluate(async (el) => {
				const c = getComputedStyle(el, '::before');
				const url = c.backgroundImage.slice(5, -2);
				return { width: parseFloat(c.width), opacity: c.opacity, loaded: /moon\.webp$/.test(url) && (await fetch(url)).ok };
			});
			expect(Math.abs(disc.width - moon.width)).toBeLessThan(1);
			expect(disc).toMatchObject({ opacity: want < 1 ? '0.5' : '0.28', loaded: true });

			// Omega's Moon and label need more height than a phone on its side has.
			if (want < 1 && !(slug === 'omega-nebula' && viewport.height < 400)) {
				// It fits: the picture must not move, and the Moon is in its middle.
				expect(await percent(page)).toBe(100);
				expect(Math.abs(moon.x + moon.width / 2 - view.x - view.width / 2)).toBeLessThan(2);
				expect(Math.abs(moon.y + moon.height / 2 - view.y - view.height / 2)).toBeLessThan(2);
			} else {
				expect(await percent(page)).toBeLessThan(slug === 'omega-nebula' ? 100 : 60);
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

test('zoomed in on a corner: the Moon appears where the visitor is looking, and nothing moves', async ({ page }) => {
	const button = await open(page, 'veil-nebula');
	await page.waitForTimeout(800);
	const view = await page.locator('#osd-viewer').boundingBox();
	await page.mouse.move(view.x + view.width * 0.1, view.y + view.height * 0.3);
	for (let i = 0; i < 6; i++) {
		await page.mouse.wheel(0, -100);
		await page.waitForTimeout(100);           // the viewer skips turns that come too fast
	}
	await page.waitForTimeout(1200);
	const before = await percent(page);
	// The sky position under a resting pointer: it changes if the view moves at all.
	const sky = () => page.locator('#osd-coords').innerText();
	await page.mouse.move(view.x + 300, view.y + 300);
	const spot = await sky();
	expect(spot).toMatch(/RA .*Dec /s);
	expect(before).toBeGreaterThan(220);
	await button.click();
	const { moon, label } = await settled(page);
	expect(await percent(page)).toBe(before);
	expect(Math.abs(moon.x + moon.width / 2 - view.x - view.width / 2)).toBeLessThan(2);
	expect(Math.abs(moon.y + moon.height / 2 - view.y - view.height / 2)).toBeLessThan(2);
	expect(inside(label, view)).toBe(true);
	await page.mouse.move(view.x + 300, view.y + 300);
	expect(await sky()).toBe(spot);
	await button.click();
	await page.waitForTimeout(1000);
	await page.mouse.move(view.x + 300, view.y + 300);
	expect(await sky()).toBe(spot);
});

/** drag — move the picture with a finger's worth of steps, and let it come to rest. */
async function drag(page, x, y) {
	const view = await page.locator('#osd-viewer').boundingBox();
	const from = [view.x + view.width / 2, view.y + view.height / 2];
	await page.mouse.move(...from);
	await page.mouse.down();
	await page.mouse.move(from[0] + x, from[1] + y, { steps: 10 });
	await page.waitForTimeout(300);
	await page.mouse.up();
	await page.waitForTimeout(1500);
}

test('on a phone, after a small drag: the Moon lies on the middle of the picture, over the galaxy', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const button = await open(page, 'm101-pinwheel-galaxy');
	await page.waitForTimeout(800);
	await drag(page, 40, 30);
	const pic = await pictureBox(page), view = await page.locator('#osd-viewer').boundingBox();
	expect(pic.x - view.x, 'control: the picture has moved').toBeGreaterThan(25);
	await button.click();
	const { moon } = await settled(page);
	expect(Math.abs(moon.y + moon.height / 2 - pic.y - pic.height / 2)).toBeLessThan(2);
	// Its right edge is off screen, so measured from the left: the picture is as wide as the view.
	expect(Math.abs(moon.x + moon.width / 2 - pic.x - view.width / 2)).toBeLessThan(2);
});

test('zoomed in close: the view goes out until the whole Moon shows', async ({ page }) => {
	const button = await open(page, 'omega-nebula');
	await page.waitForTimeout(800);
	for (let i = 0; i < 4; i++) await page.getByTitle('Zoom in').first().click();
	await page.waitForTimeout(1000);
	expect(await percent(page)).toBeGreaterThan(300);
	await button.click();
	const { moon, label, view } = await settled(page);
	expect(inside(moon, view)).toBe(true);
	expect(inside(label, view)).toBe(true);
});

test('picture dragged half away: the Moon lands on its middle, and the view comes along', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const button = await open(page, 'veil-nebula');
	await page.waitForTimeout(800);
	await page.mouse.move(195, 430);
	await page.mouse.down();
	await page.mouse.move(195, 800, { steps: 12 });
	await page.waitForTimeout(300);
	await page.mouse.up();
	await page.waitForTimeout(1500);
	const pic = await pictureBox(page);
	expect(pic.y).toBeGreaterThan(440);        // control: the view's middle is off the picture
	await button.click();
	const { moon, label, view } = await settled(page), now = await pictureBox(page);
	expect(Math.abs(moon.y + moon.height / 2 - now.y - now.height / 2)).toBeLessThan(2);
	expect(inside(moon, view) && inside(label, view)).toBe(true);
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
	const button = await open(page, 'whirlpool-galaxy');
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

for (const width of [1280, 610, 390]) test(`Objects on: the filter chips leave the other buttons free (${width} wide)`, async ({ page }) => {
	await page.setViewportSize({ width, height: 800 });
	const button = await open(page, 'veil-nebula');
	await page.waitForTimeout(6000);       // past the first-open label flash
	await page.locator('.osd-objects-btn').click();
	await expect(page.locator('.osd-filter-chips')).toBeVisible();
	// click() itself fails when another element would receive the click.
	await button.click({ timeout: 3000 });
	await expect(page.locator('.osd-moon')).toHaveCount(1);
	await page.locator('.osd-grid-btn').click({ timeout: 3000 });
	await expect(page.locator('.osd-grid-btn')).toHaveAttribute('aria-pressed', 'true');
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

test('a Moon that fits stays on its spot of the sky through Home and a turn of the phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const button = await open(page, 'veil-nebula');
	await page.waitForTimeout(800);
	// Off center first, which takes a zoom into a corner: a Moon that is placed anew would go to the middle.
	const view = await page.locator('#osd-viewer').boundingBox();
	await page.mouse.move(view.x + 40, view.y + view.height / 2 - 40);
	for (let i = 0; i < 10; i++) {
		await page.mouse.wheel(0, -100);
		await page.waitForTimeout(100);           // the viewer skips turns that come too fast
	}
	await page.waitForTimeout(1200);
	await button.click();
	await page.getByTitle('Go home').first().click();
	const spot = async () => {
		const { moon } = await settled(page);
		const pic = await pictureBox(page);
		return (moon.x + moon.width / 2 - pic.x) / pic.width;
	};
	const first = await spot();
	expect(Math.abs(first - 0.5)).toBeGreaterThan(0.08);
	await page.setViewportSize({ width: 844, height: 390 });
	await page.waitForTimeout(800);
	await page.getByTitle('Go home').first().click();
	expect(Math.abs(await spot() - first)).toBeLessThan(0.01);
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
