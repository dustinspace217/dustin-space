// tests/probes/nav-geometry.spec.js — ON-DEMAND Playwright geometry probes.
//
// Issue #96, item 4. These probe the pixel geometry of the header nav and hero
// wordmark at the collapse boundary (1300px, per the #95 range-syntax fix).
// They are NOT part of `npm test`; those tagged "@ci" run on GitHub:
//   - the `.spec.js` extension + `tests/probes/` location keep them out of the
//     `node:test` glob (`tests/**/*.test.js`);
//   - tests/playwright-probes.md says how to run them on demand.
//
// All probes are implemented (issue #118 W7 finished the former `test.fixme`
// skeletons). Those tagged "@ci" are the stable geometry probes wired into CI
// via `--grep @ci` (see tests/probes/playwright.config.js). The rest (keyboard
// focus, root-font, nav-state) are the slower/flakier human-run
// class, run on demand.
//
// Run all:  npx playwright test --config tests/probes/playwright.config.js
// CI subset: npx playwright test --config tests/probes/playwright.config.js --grep @ci

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

// Where the served site lives. Defaults to the Eleventy dev server (`npm start`,
// port 8080); override with BASE_URL to point at a preview deploy or a served
// _site/ build.
// 127.0.0.1 not localhost — must stay in lockstep with playwright.config.js,
// where the IPv4 literal avoids the CI runners' IPv6-first localhost
// resolution (readiness probe hitting ::1 while Eleventy binds IPv4).
const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:8080';

// Vertical center of a bounding box — the value all three header items must share
// so they read as one centered row (the production 2026-06-10 bug was a header
// item dropping out of the centered row).
function verticalCenter(box) {
	return box.y + box.height / 2;
}

test.describe('header geometry at the collapse boundary', () => {

	test('@ci header vertical centering: logo and both clusters share one centered row', async ({ page }) => {
		// Just above the boundary the full nav is shown as two flanking clusters
		// plus the centered logo — all three must sit on the same centered row.
		await page.setViewportSize({ width: 1310, height: 680 });
		await page.goto(BASE_URL + '/');

		await expect(page.locator('#nav-toggle-btn')).toBeHidden();   // no menu to open here

		const logo  = await page.locator('.site-logo').boundingBox();
		const left  = await page.locator('.nav-cluster--left').boundingBox();
		const right = await page.locator('.nav-cluster--right').boundingBox();
		expect(logo && left && right, 'all three header items must be visible above the boundary').toBeTruthy();

		// Centers must agree within 1px (sub-pixel rounding tolerance).
		expect(Math.abs(verticalCenter(left)  - verticalCenter(logo))).toBeLessThanOrEqual(1);
		expect(Math.abs(verticalCenter(right) - verticalCenter(logo))).toBeLessThanOrEqual(1);
	});

	test('@ci descent clearance at 1310×680: hero title never overlaps a nav cluster while scrolling', async ({ page }) => {
		// The homepage hero title DESCENDS toward the header as the page scrolls,
		// so overlap can appear at an intermediate scroll position, not only at
		// rest — the original probe measured a single at-rest frame and would miss
		// a mid-descent collision. This scrolls through a bounded ladder of
		// positions and asserts horizontal clearance at each. 1310×680 is the
		// issue's probe geometry (short viewport = least shrink runway).
		await page.setViewportSize({ width: 1310, height: 680 });
		await page.goto(BASE_URL + '/');

		// The header (and its flanking clusters) is sticky, so measure the flanks
		// once — they don't move as the body scrolls under them.
		const left  = await page.locator('.nav-cluster--left').boundingBox();
		const right = await page.locator('.nav-cluster--right').boundingBox();
		expect(left && right, 'both nav clusters must be visible above the boundary').toBeTruthy();

		// Bounded scroll ladder (Power-of-Ten rule 2: fixed count, fixed step).
		const STEPS = 12;
		const STEP_PX = 60;
		for (let i = 0; i <= STEPS; i++) {
			const y = i * STEP_PX;
			await page.evaluate(scrollY => window.scrollTo(0, scrollY), y);
			// Let the scroll-driven title animation settle before measuring.
			await page.waitForTimeout(50);

			const title = await page.locator('.hero-logo').boundingBox();
			// Once the title snaps into the header it leaves the .hero-logo layout;
			// with nothing left to overlap, the descent phase is over.
			if (!title) break;

			// Horizontal clearance only matters while the title VERTICALLY
			// intersects the sticky header band. At rest the title is hero-sized
			// (its x-range spans well past both flanks) but sits far below the
			// header — by design it SHRINKS as it descends and must fit the
			// center gap only once it arrives. Asserting at every step without
			// this gate fails at scrollY=0 on the intended resting layout
			// (caught on this probe's first real run, 2026-07-13).
			const bandBottom = Math.max(left.y + left.height, right.y + right.height);
			if (title.y > bandBottom) continue;

			// No horizontal overlap (1px subpixel-rounding tolerance): the title's
			// right edge stays left of the right flank, its left edge right of the
			// left flank.
			expect(title.x + title.width, `hero title overlaps the right nav cluster at scrollY=${y}`)
				.toBeLessThanOrEqual(right.x + 1);
			expect(left.x + left.width, `left nav cluster overlaps the hero title at scrollY=${y}`)
				.toBeLessThanOrEqual(title.x + 1);
		}
	});
});

test.describe('collapsed / expanded nav layout', () => {

	test('@ci at 1250: nav is collapsed and opened links are full-width tap targets', async ({ page }) => {
		// Below the boundary the nav collapses to the hamburger; opening it must
		// stack the links full-width with ≥44px tap targets (a real bug this
		// round shrink-wrapped them).
		await page.setViewportSize({ width: 1250, height: 800 });
		await page.goto(BASE_URL + '/');

		await expect(page.locator('#nav-toggle-btn')).toBeVisible();
		await page.locator('#nav-toggle-btn').click();

		const links = page.locator('.site-nav a');
		const count = await links.count();
		expect(count).toBeGreaterThan(0);
		// Bounded loop over a known-small link list (the header nav).
		for (let i = 0; i < count; i++) {
			const box = await links.nth(i).boundingBox();
			expect(box, `nav link ${i} has no box when the menu is open`).toBeTruthy();
			expect(box.height, `nav link ${i} tap target is under 44px`).toBeGreaterThanOrEqual(44);
		}
	});

	test('@ci at 1920: two nav clusters sit in the outer grid columns, logo centered', async ({ page }) => {
		await page.setViewportSize({ width: 1920, height: 1000 });
		await page.goto(BASE_URL + '/');

		const left  = await page.locator('.nav-cluster--left').boundingBox();
		const logo  = await page.locator('.site-logo').boundingBox();
		const right = await page.locator('.nav-cluster--right').boundingBox();
		expect(left && logo && right).toBeTruthy();

		// Left cluster is left of the logo, right cluster is right of it.
		expect(left.x + left.width).toBeLessThanOrEqual(logo.x);
		expect(logo.x + logo.width).toBeLessThanOrEqual(right.x);
	});

	test('keyboard: at 1250 with nav closed, Tab never focuses a zero-height nav element', async ({ page }) => {
		// When collapsed and closed the nav links are hidden; keyboard focus must
		// skip them rather than land on a zero-height, invisible target.
		await page.setViewportSize({ width: 1250, height: 800 });
		await page.goto(BASE_URL + '/');

		// Tab a bounded number of times and check focus never sits on a hidden
		// (zero-height) element inside the collapsed nav.
		for (let i = 0; i < 12; i++) {
			await page.keyboard.press('Tab');
			const focusedHeight = await page.evaluate(() => {
				const el = document.activeElement;
				if (!el) return null;
				const inNav = el.closest('.site-nav');
				return inNav ? el.getBoundingClientRect().height : -1; // -1 = not in nav, fine
			});
			if (focusedHeight !== -1 && focusedHeight !== null) {
				expect(focusedHeight, `Tab ${i} landed on a zero-height nav element`).toBeGreaterThan(0);
			}
		}
	});
});

test.describe('boundary edge cases', () => {

	// Browser zoom can make the page a fraction of a pixel wide. At 1299.64 the browser
	// reports innerWidth as 1300, so a script that compares it with the collapse width
	// disagrees with main.css. Real zoom, set in the browser's profile: the CSS property
	// `zoom` doesn't change the width that media queries see.
	for (const [zoom, windowWidth, width] of [[1.25, 1624, 1299.2], [1.375, 1787, 1299.64]]) {
		test(`@ci at ${zoom * 100}% zoom and ${width}px the nav is collapsed, and an open menu docks the title until it closes`, async ({ playwright }, info) => {
			const profile = info.outputPath('profile');
			fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
			// Chromium stores zoom as a power of 1.2.
			fs.writeFileSync(path.join(profile, 'Default/Preferences'),
				JSON.stringify({ partition: { default_zoom_level: { x: Math.log(zoom) / Math.log(1.2) } } }));
			const context = await playwright.chromium.launchPersistentContext(profile, {
				channel: 'chromium', viewport: null, args: [`--window-size=${windowWidth},1000`, '--hide-scrollbars'],
			});
			try {
				const page = context.pages()[0];
				await page.goto(BASE_URL + '/');
				expect(await page.evaluate(() => visualViewport.width), 'the browser did not take the zoom or the window size').toBeCloseTo(width, 1);
				const docked = () => page.evaluate(() =>
					document.querySelector('.hero-logo').getBoundingClientRect().bottom <= document.getElementById('site-header').getBoundingClientRect().bottom);
				await expect(page.locator('.hero-logo')).toBeVisible();
				expect(await docked()).toBe(false);

				await page.locator('#nav-toggle-btn').click();
				await expect(page.locator('#site-nav a').first()).toBeVisible();
				await expect.poll(docked).toBe(true);
				await page.keyboard.press('Escape');
				await expect.poll(docked).toBe(false);

				// One pixel wider, the nav is expanded. At 137.5%, innerWidth is 1300 before and after.
				await page.locator('#nav-toggle-btn').click();
				await expect.poll(docked).toBe(true);
				const cdp = await context.newCDPSession(page);
				const { windowId } = await cdp.send('Browser.getWindowForTarget');
				await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: windowWidth + 1 } });
				await expect(page.locator('#nav-toggle-btn')).toBeHidden();
				await expect(page.locator('#site-header')).not.toHaveClass(/nav-open/);
				await expect.poll(docked).toBe(false);
			} finally {
				await context.close();
			}
		});
	}

	test('20px root font-size: breakpoints still gate on px width, not rem', async ({ page }) => {
		// Media queries are px-based, so enlarging the root font must NOT move the
		// collapse boundary. At 1310px (just above 1300) the nav stays expanded
		// even with a 20px root; if a rem-based media query slipped in, the 20px
		// root would shift the effective breakpoint and wrongly collapse the nav.
		await page.setViewportSize({ width: 1310, height: 800 });
		await page.goto(BASE_URL + '/');
		await page.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
		await page.waitForTimeout(50);

		// Above the boundary: hamburger hidden, both clusters shown.
		await expect(page.locator('#nav-toggle-btn')).toBeHidden();
		await expect(page.locator('.nav-cluster--left')).toBeVisible();
	});

	test('nav-state: resizing across the boundary does not stick the nav open/closed', async ({ page }) => {
		// Open the nav below the boundary, cross above it, and assert the desktop
		// layout returns (hamburger gone, clusters shown) rather than staying stuck
		// open — then cross back below and confirm the hamburger returns.
		await page.setViewportSize({ width: 1250, height: 800 });
		await page.goto(BASE_URL + '/');
		await expect(page.locator('#nav-toggle-btn')).toBeVisible();
		await page.locator('#nav-toggle-btn').click(); // open the menu below the boundary

		// Cross ABOVE the boundary — the collapsed menu must give way to the desktop nav.
		await page.setViewportSize({ width: 1400, height: 800 });
		await page.waitForTimeout(100);
		await expect(page.locator('#nav-toggle-btn')).toBeHidden();
		await expect(page.locator('#site-header')).not.toHaveClass(/nav-open/);
		await expect(page.locator('.nav-cluster--left')).toBeVisible();

		// Cross BACK below — the hamburger returns and nothing is stuck.
		await page.setViewportSize({ width: 1250, height: 800 });
		await page.waitForTimeout(100);
		await expect(page.locator('#nav-toggle-btn')).toBeVisible();
	});
});

test.describe('the hero title when the window changes', () => {
	/** gap — from the bottom of the title to the top of the line below it, in whole pixels. */
	const gap = (page) => page.evaluate(() => Math.round(document.querySelector('.hero-tagline').getBoundingClientRect().top
		- document.querySelector('.hero-logo').getBoundingClientRect().bottom));
	/** docked — whether the title is inside the header. */
	const docked = (page) => page.evaluate(() => {
		const title = document.querySelector('.hero-logo').getBoundingClientRect();
		return title.top >= 0 && title.bottom <= document.getElementById('site-header').getBoundingClientRect().bottom;
	});
	/** drawn — wait until the page has drawn itself again. */
	const drawn = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	/** resize — change the height, or the width too, and wait until the page has drawn itself again. */
	const resize = async (page, height, width = page.viewportSize().width) => {
		await page.evaluate(() => { window.drawn = new Promise((done) => addEventListener('resize',
			() => requestAnimationFrame(() => requestAnimationFrame(done)), { once: true })); });
		await page.setViewportSize({ width, height });
		await page.evaluate(() => window.drawn);
	};

	test('@ci only the height: it moves with the text around it', async ({ page }) => {
		await page.setViewportSize({ width: 1400, height: 1000 });
		await page.goto(BASE_URL + '/');
		const atLoad = await gap(page);
		expect(atLoad).toBeGreaterThan(0);
		for (const height of [650, 900]) {
			await resize(page, height);
			expect(await gap(page), `at ${height}px`).toBe(atLoad);
		}
		// Partly scrolled, its top edge is at the top of the empty space that holds its place.
		await page.evaluate(() => window.scrollTo({ top: 120, behavior: 'instant' }));
		await resize(page, 650);
		expect(await page.locator('.hero-logo').evaluate((el) => Math.round(el.getBoundingClientRect().top
			- el.previousElementSibling.getBoundingClientRect().top))).toBe(0);
		// Scrolled past it, it stays in the header.
		await page.evaluate(() => window.scrollTo({ top: 1200, behavior: 'instant' }));
		await expect.poll(() => docked(page)).toBe(true);
		await resize(page, 900);
		expect(await docked(page)).toBe(true);
	});

	for (const [name, options, sizes] of [
		['a window made wider and narrower', { viewport: { width: 500, height: 900 } }, [[1400, 900], [800, 900], [500, 900]]],
		['a phone turned', { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true }, [[915, 412], [412, 915]]],
		['a small phone turned', { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, [[740, 360], [360, 740]]],
	]) {
		test(`@ci ${name}: it grows and shrinks without covering the line below`, async ({ browser }) => {
			const context = await browser.newContext(options);
			const page = await context.newPage();
			await page.goto(BASE_URL + '/');
			await page.evaluate(() => document.fonts.ready);
			// What the stylesheet asks for.
			const wanted = await page.locator('.hero-logo').evaluate((el) => parseFloat(getComputedStyle(el).marginBottom));
			expect(wanted).toBeGreaterThan(0);
			for (const [width, height] of sizes) {
				await resize(page, height, width);
				expect(Math.abs(await gap(page) - wanted), `at ${width} x ${height}`).toBeLessThanOrEqual(1);
			}
			// Partly scrolled, the title is drawn smaller; its space must not shrink with it.
			await page.evaluate(() => window.scrollTo({ top: 120, behavior: 'instant' }));
			await resize(page, ...sizes[0].toReversed());
			expect(await page.locator('.hero-logo').evaluate((el) => {
				const space = el.previousElementSibling.getBoundingClientRect();
				const off = [space.height - parseFloat(getComputedStyle(el).height), space.top - el.getBoundingClientRect().top];
				return { position: getComputedStyle(el).position, off: Math.round(Math.max(...off.map(Math.abs))) };
			}), 'fixed, at the top of a space of its own height').toEqual({ position: 'fixed', off: 0 });
			await context.close();
		});
	}

	test('@ci on narrow phones it is in its place from the start', async ({ browser }) => {
		for (const fonts of ['the fonts of the site', 'fonts that never arrive']) {
			for (const width of [360, 390, 412]) {
				const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
				if (fonts === 'fonts that never arrive') await context.route('**/*.woff2', () => {});
				const page = await context.newPage();
				await page.goto(BASE_URL + '/', { waitUntil: 'domcontentloaded' });
				if (fonts === 'the fonts of the site') await page.evaluate(() => document.fonts.ready);
				await drawn(page);
				const wanted = await page.locator('.hero-logo').evaluate((el) => parseFloat(getComputedStyle(el).marginBottom));
				expect(Math.abs(await gap(page) - wanted), `at ${width}px with ${fonts}`).toBeLessThanOrEqual(1);
				await context.close();
			}
		}
	});

	for (const scrolled of [0, 1200]) {
		test(`@ci the text around it changes height, ${scrolled ? 'with the title in the header' : 'at the top of the page'}: no frame shows it in the wrong place`, async ({ browser }) => {
			const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
			const page = await context.newPage();
			await page.goto(BASE_URL + '/');
			await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), scrolled);
			await drawn(page);
			expect(await docked(page)).toBe(scrolled > 0);
			const { moved, before, after } = await page.evaluate(async (inHeader) => {
				const title = document.querySelector('.hero-logo');
				const top = (el) => el.getBoundingClientRect().top;
				const look = () => {
					const off = Math.round(top(title) - (inHeader ? 0 : top(title.previousElementSibling)));
					return `${off}px, Home link ${document.querySelector('.site-logo').tabIndex === 0 ? 'on' : 'off'}`;
				};
				const before = look();
				const spaceBefore = top(title.previousElementSibling);
				// A taller line below the title moves everything as another wrap would, on every machine.
				document.querySelector('.hero-tagline').style.paddingBottom = '24px';
				const moved = Math.round(top(title.previousElementSibling) - spaceBefore);
				const after = new Set();
				for (let frame = 0; frame < 5; frame++) {
					// The message arrives after the frame has been drawn.
					await new Promise((done) => requestAnimationFrame(() => {
						const { port1, port2 } = new MessageChannel();
						port1.onmessage = done;
						port2.postMessage(null);
					}));
					after.add(look());
				}
				return { moved, before, after: [...after] };
			}, scrolled > 0);
			expect(moved, 'the text moved').toBe(-12);
			expect(before).toMatch(scrolled ? /Home link on$/ : /^-?0px, Home link off$/);
			expect(after).toEqual([before]);
			if (scrolled) {
				// Loaded again halfway down, it goes back into the header.
				await page.reload();
				await expect.poll(() => docked(page)).toBe(true);
				await expect(page.locator('.site-logo')).toHaveJSProperty('tabIndex', 0);
			}
			await context.close();
		});
	}

	test('@ci with the menu open it stays in the header, and comes back to the right place', async ({ page }) => {
		await page.setViewportSize({ width: 1250, height: 1000 });
		await page.goto(BASE_URL + '/');
		const atLoad = await gap(page);
		await page.locator('#nav-toggle-btn').click();
		await expect.poll(() => docked(page)).toBe(true);
		await resize(page, 650);
		await expect.poll(() => docked(page)).toBe(true);
		await page.keyboard.press('Escape');
		await expect.poll(() => gap(page)).toBe(atLoad);
	});

	test('@ci it stays put when the address bar of a phone comes and goes', async ({ browser }) => {
		const context = await browser.newContext({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
		const page = await context.newPage();
		await page.goto(BASE_URL + '/');
		await page.evaluate(() => document.fonts.ready);
		// On a phone the bar doesn't change 100vh. Here it would, so the hero gets a fixed height.
		await page.addStyleTag({ content: '.hero { height: 760px !important; }' });
		await drawn(page);
		await page.evaluate(() => {
			const title = document.querySelector('.hero-logo');
			window.seen = new Set([title.getBoundingClientRect().top]);
			(function look() { window.seen.add(title.getBoundingClientRect().top); requestAnimationFrame(look); }());
		});
		for (const height of [840, 760]) await resize(page, height);
		expect(await page.evaluate(() => [...window.seen].length), 'places the title was drawn at').toBe(1);
		await context.close();
	});
});
