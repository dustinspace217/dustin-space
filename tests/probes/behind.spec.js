// tests/probes/behind.spec.js: the "What's behind it" button in the viewers that have one.
'use strict';
const { test, expect } = require('@playwright/test');
const fs   = require('node:fs');
const path = require('node:path');
const tile = fs.readFileSync(path.join(__dirname, 'fixtures', 'sky-tile.jpg'));

/** openViewer: a picture's viewer, with one plain tile for all of the deep zoom. */
async function openViewer(page, slug, width, height) {
	await page.route('https://tiles.dustin.space/**', (route) => (route.request().url().endsWith('.dzi')
		? route.fulfill({ contentType: 'application/xml', headers: { 'access-control-allow-origin': '*' }, body: '<?xml version="1.0"?><Image xmlns="http://schemas.microsoft.com/deepzoom/2008" '
			+ `Format="jpg" Overlap="0" TileSize="512"><Size Width="${width}" Height="${height}"/></Image>` })
		: route.fulfill({ contentType: 'image/jpeg', headers: { 'access-control-allow-origin': '*' }, body: tile })));
	await page.goto(`/gallery/${slug}/`);
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-moon-btn')).toBeVisible({ timeout: 15000 });
}
const data = require('../../src/_data/behind.json');
const oldest = (({ quasars, galaxies }) => [...quasars, ...galaxies].sort((a, b) => b[2] - a[2])[0].slice(0, 2))(data['m101-pinwheel-galaxy']);
/** middle: the place in the picture that is in the middle of the viewer, in thousandths of its size. */
const middle = (page) => page.evaluate(() => {
	const viewer = OpenSeadragon.getViewer('osd-viewer'), item = viewer.world.getItemAt(0), size = item.getContentSize();
	const at = item.viewportToImageCoordinates(viewer.viewport.getCenter(true));
	return [at.x / size.x, at.y / size.y].map((n) => Math.round(n * 1000));
});
/** inked: how many pixels of the layer are drawn on. */
const inked = (page) => page.locator('.osd-behind').evaluate((c) => {
	const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
	let n = 0;
	for (let k = 3; k < d.length; k += 4) if (d[k]) n++;
	return n;
});

test('@ci behind M101: the button rings the galaxies and says what they are, and takes them away again', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await openViewer(page, 'm101-pinwheel-galaxy', 6252, 4176);
	const button = page.locator('.osd-behind-btn'), legend = page.locator('.osd-behind-legend').first();
	await expect(button).toHaveAttribute('aria-label', 'Show What’s Behind It');
	expect(await inked(page), 'nothing is drawn before').toBe(0);
	await button.focus();
	await page.keyboard.press('Enter');
	await expect(button).toHaveAttribute('aria-pressed', 'true');
	await expect(legend).toBeVisible();
	await expect(legend).toHaveText(/^Behind M101 this picture shows +\d{3} galaxies and +\d{2} quasars/);
	await expect(page.locator('#osd-viewer [role="status"]')).toHaveText(/^Behind M101/);
	expect(await inked(page)).toBeGreaterThan(5000);
	// The rings go along when the picture moves.
	const before = await page.locator('.osd-behind').evaluate((c) => c.toDataURL());
	await page.locator('[title="Zoom in"]').click();
	await expect.poll(() => page.locator('.osd-behind').evaluate((c) => c.toDataURL())).not.toBe(before);
	// The farthest one, with the keyboard: Tab leads from the toolbar to its button.
	const far = page.getByRole('button', { name: 'Show the farthest' });
	await button.focus();
	for (let k = 0; k < 12 && !(await far.evaluate((el) => el === document.activeElement)); k++) await page.keyboard.press('Tab');
	await expect(far).toBeFocused();
	await page.keyboard.press('Enter');
	const story = page.locator('.osd-behind-legend', { hasText: 'before there was a Sun' });
	await expect(story).toBeVisible({ timeout: 10000 });
	await expect(page.locator('#osd-viewer [role="status"]')).toHaveText(/12\.3 billion light-years to get here/);
	await expect(far).toBeFocused();
	// The viewer's middle is the oldest place in the data, and a diamond is drawn around it.
	await expect.poll(() => middle(page)).toEqual(oldest.map((n) => Math.round(n * 1000)));
	await expect.poll(() => page.locator('.osd-behind').evaluate((c) => {
		const box = document.getElementById('osd-viewer').getBoundingClientRect(), k = c.width / box.width;
		const at = (dx, dy) => c.getContext('2d').getImageData(Math.round((box.width / 2 + dx) * k) - 2, Math.round((box.height / 2 + dy) * k) - 2, 5, 5).data.some((v, i) => i % 4 === 3 && v > 60);
		return [at(27, 0), at(-27, 0), at(0, 27), at(0, -27), at(0, 0)].join();
	}), { timeout: 10000 }).toBe('true,true,true,true,false');
	// Moved away, "in the middle" is no longer true.
	const v = await page.locator('#osd-viewer').boundingBox();
	await page.mouse.move(v.x + v.width / 2, v.y + v.height / 3);
	await page.mouse.down();
	await page.mouse.move(v.x + v.width / 2 + 200, v.y + v.height / 3, { steps: 8 });
	await page.mouse.up();
	await expect(story).toBeHidden();
	await expect(page.locator('#osd-viewer [role="status"]')).toHaveText('');
	// The whole picture again: the explanation is back, also for screen readers.
	await page.locator('[title="Go home"]').click();
	await expect(page.locator('#osd-viewer [role="status"]')).toHaveText(/590 galaxies/, { timeout: 10000 });
	await button.click();
	await expect(far).toBeHidden();
	await expect(button).toHaveAttribute('aria-pressed', 'false');
	await expect(page.locator('.osd-behind')).toBeHidden();
	await expect(legend).toBeHidden();
});

test('@ci behind M101: on a phone on its side nothing covers the farthest one', async ({ page }) => {
	await page.setViewportSize({ width: 844, height: 390 });
	await openViewer(page, 'm101-pinwheel-galaxy', 6252, 4176);
	await page.locator('.osd-behind-btn').click();
	const far = page.getByRole('button', { name: 'Show the farthest' });
	const story = page.locator('.osd-behind-legend', { hasText: 'before there was a Sun' });
	// The last two are what is left with the browser's address bar, and a very small phone.
	for (const [width, height] of [[844, 390], [667, 375], [780, 280], [568, 320]]) {
		await page.setViewportSize({ width, height });
		await far.click();
		await expect.poll(() => middle(page), { timeout: 10000 }).toEqual(oldest.map((n) => Math.round(n * 1000)));
		await expect(story).toBeVisible();
		const v = await page.locator('#osd-viewer').boundingBox(), x = v.x + v.width / 2, y = v.y + v.height / 2;
		for (const el of [story, far]) {
			const b = await el.boundingBox(), where = `${width} x ${height}: ${JSON.stringify(b)}`;
			expect(b.x > x + 27 || b.x + b.width < x - 27 || b.y > y + 27 || b.y + b.height < y - 27, where).toBe(true);
			expect(b.x >= v.x && b.x + b.width <= v.x + v.width && b.y >= v.y && b.y + b.height <= v.y + v.height, 'inside the viewer, ' + where).toBe(true);
		}
	}
	// A page magnified to 400%: no room for both, and the text must be readable.
	await page.setViewportSize({ width: 320, height: 256 });
	await expect.poll(async () => (await story.boundingBox()).width).toBeGreaterThan(250);
});

test('@ci behind M101: closed and opened again, there is one layer; other pictures have none', async ({ page }) => {
	await openViewer(page, 'm101-pinwheel-galaxy', 6252, 4176);
	await page.locator('.osd-behind-btn').click();
	await page.keyboard.press('Escape');
	await expect(page.locator('.osd-behind')).toHaveCount(0);
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-behind-btn')).toHaveAttribute('aria-pressed', 'false');
	await expect(page.locator('.osd-behind')).toHaveCount(1);
	await openViewer(page, 'omega-nebula', 5269, 5348);
	await expect(page.locator('.osd-behind-btn')).toHaveCount(0);
});

for (const [slug, width, height, says, number, button, story] of [
	['andromeda-galaxy', 6242, 4171, /^Behind Andromeda this picture shows +99 galaxies and +2 quasars .*“About” means an estimate/, '10.7 billion light-years', 'Show the farthest',
		/^The faint blue speck .* measured here, a quasar\. .* 10\.7 billion light-years .* before there was a Sun\.$/],
	['hidden-galaxy', 4508, 2963, /^Behind the Hidden Galaxy this picture shows +18 galaxies\. .*“About” means an estimate/, 'about 2 billion light-years', 'Show the farthest measured',
		/^The bright oval .* measured here, a galaxy\. .* traveled 500 million light-years to get here\.$/],
	['orion-nebula', 6179, 4081, /^Behind the Orion Nebula this picture shows +7 galaxies\. /, 'about 2 billion light-years', 'Show the farthest measured',
		/^The small golden smudge .* measured here, a galaxy\. .* traveled 890 million light-years to get here\.$/],
	['veil-nebula', 6142, 4065, /^Behind the Veil Nebula this picture shows +10 galaxies\. /, '1.1 billion light-years', 'Show the farthest',
		/^The faint smudge .* measured here, a galaxy\. .* traveled 1\.1 billion light-years to get here\.$/],
]) {
	test(`@ci behind ${slug}: what the button says, on a phone`, async ({ page }) => {
		// What is written and how many circles are drawn on the layer.
		await page.addInitScript(() => {
			window.written = new Set();
			window.circles = 0;
			const P = CanvasRenderingContext2D.prototype, { fillText, arc } = P, ours = (c) => c.canvas.className.includes('osd-behind');
			P.fillText = function (text, ...rest) { if (ours(this)) window.written.add(text); return fillText.call(this, text, ...rest); };
			P.arc = function (...rest) { if (ours(this)) window.circles++; return arc.call(this, ...rest); };
		});
		await page.setViewportSize({ width: 390, height: 844 });
		await openViewer(page, slug, width, height);
		await page.locator('.osd-behind-btn').click();
		const legend = page.locator('.osd-behind-legend').first();
		await expect(legend).toHaveText(says);
		expect(await legend.locator('i').evaluateAll((all) => all.map((i) => i.className))).toEqual(says.source.includes('quasars') ? ['', 'is-quasar'] : ['']);
		// There is room for it once the names that show at first have faded.
		await expect.poll(() => page.evaluate(() => [...window.written]), { timeout: 12000 }).toContain(number);
		const { galaxies, quasars } = data[slug];
		expect(await page.evaluate(() => window.circles)).toBeGreaterThanOrEqual(galaxies.length);
		// The longest text there is must not reach the toolbar or leave the screen.
		const box = await legend.boundingBox(), bar = await page.locator('.osd-behind-btn').boundingBox();
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(390);
		expect(box.y).toBeGreaterThan(bar.y + bar.height);
		await page.getByRole('button', { name: button, exact: true }).click();
		await expect(page.locator('.osd-behind-found')).toBeVisible({ timeout: 10000 });
		await expect(page.locator('.osd-behind-found')).toHaveText(story);
		const far = [...quasars, ...galaxies].filter((o) => o.length === 3).sort((p, q) => q[2] - p[2])[0];
		await expect.poll(async () => Math.hypot(...(await middle(page)).map((n, k) => n - far[k] * 1000))).toBeLessThan(3);
	});
}

test('@ci behind M101: with the picture mirrored (F key) the rings go along', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await openViewer(page, 'm101-pinwheel-galaxy', 6252, 4176);
	await page.locator('.osd-behind-btn').click();
	/** ink: whether something in the quasars' blue is drawn around the oldest one, or around its mirror image. */
	const ink = () => page.locator('.osd-behind').evaluate((c, [x, y]) => {
		const viewer = OpenSeadragon.getViewer('osd-viewer'), item = viewer.world.getItemAt(0), size = item.getContentSize(), k = window.devicePixelRatio;
		const p = item.imageToViewerElementCoordinates(new OpenSeadragon.Point(x * size.x, y * size.y));
		return [p.x, c.clientWidth - p.x].map((at) => {
			const d = c.getContext('2d').getImageData((at - 8) * k, (p.y - 8) * k, 16 * k, 16 * k).data;
			for (let n = 0; n < d.length; n += 4) if (d[n + 3] > 100 && d[n + 2] > d[n] + 60) return true;
			return false;
		});
	}, oldest);
	expect(await ink()).toEqual([true, false]);
	await page.locator('#osd-viewer .openseadragon-canvas').first().focus();
	await page.keyboard.press('f');
	await expect.poll(ink).toEqual([false, true]);
});

test('@ci the Moon: on the middle of the picture as long as that is in view, and never cut off', async ({ page }) => {
	test.setTimeout(90000);          // many places, and it waits for the view to rest at each
	await page.setViewportSize({ width: 390, height: 844 });
	await openViewer(page, 'veil-nebula', 6142, 4065);
	const button = page.locator('.osd-moon-btn'), moon = page.locator('.osd-moon');
	const { width: W, height: H } = await page.locator('#osd-viewer').boundingBox();
	/** place: put the picture's middle there, or as near as the viewer lets it be dragged. */
	const place = (x, y) => page.evaluate(([x, y]) => {
		const v = OpenSeadragon.getViewer('osd-viewer'), box = v.viewport.getContainerSize();
		const c = v.world.getItemAt(0).getBounds().getCenter(), pixel = v.viewport.getBounds().width / box.x;
		v.viewport.panTo(new OpenSeadragon.Point(c.x + (box.x / 2 - x) * pixel, c.y + (box.y / 2 - y) * pixel), true).applyConstraints(true);
	}, [x, y]);
	/** rest: once nothing moves, where the picture's middle and the Moon's are in the viewer. */
	const rest = async (time = 700) => {
		await page.waitForTimeout(time);
		return page.evaluate(() => {
			const v = OpenSeadragon.getViewer('osd-viewer'), at = document.getElementById('osd-viewer').getBoundingClientRect();
			const p = v.viewport.viewportToViewerElementCoordinates(v.world.getItemAt(0).getBounds().getCenter()), m = document.querySelector('.osd-moon').getBoundingClientRect();
			return { picture: [p.x, p.y], moon: [m.x + m.width / 2 - at.x, m.y + m.height / 2 - at.y] };
		});
	};
	const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
	// Where the picture's middle is, and whether the view must move for the Moon and its label.
	for (const [x, y, moves] of [[W / 2 + 40, H / 2 + 30, false], [75, H / 2, false], [55, H / 2, true], [W - 75, H / 2, false], [W - 55, H / 2, true],
		[W / 2, 75, false], [W / 2, 55, true], [W / 2, H - 75, false], [W / 2, H - 55, true],
		[W * 2, H / 2, true], [-W, H / 2, true], [W / 2, H * 2, true], [W / 2, -H, true]]) {
		const where = `${x}, ${y}`;
		await place(x, y);
		await button.click();
		const { picture, moon: at } = await rest();
		expect(gap(at, picture), `${where}: on the picture's middle`).toBeLessThan(2);
		if (moves) expect(gap(picture, [W / 2, H / 2]), `${where}: the view has moved`).toBeLessThan(2);
		else expect(gap(picture, [x, y]), `${where}: the view has not moved`).toBeLessThan(2);
		await button.click();
		await expect(moon).toHaveCount(0);
	}
	// Pressed while the wheel still zooms around a point: the picture's middle comes to the right place all the same.
	await place(55, H / 2);
	const goal = await page.evaluate(() => {
		const v = OpenSeadragon.getViewer('osd-viewer').viewport, b = v.getBounds(), zoom = v.getZoom() * 1.15;
		[v.zoomSpring, v.centerSpringX, v.centerSpringY].forEach((spring) => { spring.animationTime = 2; });
		v.zoomTo(zoom, new OpenSeadragon.Point(b.x + b.width, b.y + b.height * 0.6));
		return zoom;
	});
	await button.click();
	const zoomed = await rest(3000);
	expect(gap(zoomed.picture, [W / 2, H / 2]), 'during a zoom').toBeLessThan(2);
	expect(gap(zoomed.moon, zoomed.picture), 'during a zoom: on the middle').toBeLessThan(2);
	expect(await page.evaluate(() => OpenSeadragon.getViewer('osd-viewer').viewport.getZoom(true))).toBeCloseTo(goal, 3);
	await button.click();
	// Pressed during a glide (a slow one, for this test) that takes the picture's middle out of view:
	// the Moon goes to where the visitor will be looking.
	await place(W / 2, H / 2);
	await page.evaluate(() => {
		const v = OpenSeadragon.getViewer('osd-viewer').viewport;
		[v.zoomSpring, v.centerSpringX, v.centerSpringY].forEach((spring) => { spring.animationTime = 4; });
		v.zoomTo(v.getHomeZoom() * 4);
		v.panTo(new OpenSeadragon.Point(0.15, 0.3));
	});
	await button.click();
	const { moon: at } = await rest(5000);
	expect(gap(at, [W / 2, H / 2]), 'zoomed in on a corner').toBeLessThan(2);
});

for (const [width, height] of [[1400, 850], [390, 844]]) {
	test(`@ci objects in M101, ${width} wide: no name covers another, and going closer brings them all`, async ({ page }) => {
		test.setTimeout(90000);
		await page.setViewportSize({ width, height });
		// Where the numbers of "What's behind it" are written, too.
		await page.addInitScript(() => {
			const write = CanvasRenderingContext2D.prototype.fillText, clear = CanvasRenderingContext2D.prototype.clearRect;
			window.numbers = [];
			CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
				if (this.canvas.className.includes('osd-behind')) window.numbers.push([x, x + this.measureText(text).width, y - 7, y + 7]);
				return write.apply(this, arguments);
			};
			CanvasRenderingContext2D.prototype.clearRect = function (x, y, w) {
				if (this.canvas.className.includes('osd-behind') && !x && !y && w >= this.canvas.clientWidth) window.numbers = [];
				return clear.apply(this, arguments);
			};
		});
		// One more galaxy, whose number would lie on the name of M101 above its circle.
		const m101 = require('../../src/_data/images.json').find((i) => i.slug === 'm101-pinwheel-galaxy').variants[0].annotations.find((a) => a.name.replace(/\s+/g, '') === 'M101');
		await page.route('**/gallery/m101-pinwheel-galaxy/', async (route) => {
			const answer = await route.fetch(), html = await answer.text();
			const top = m101.y - m101.radius * 6252 / 4176 - (width > 1000 ? 0.018 : 0.05);
			expect(html).toContain('"galaxies":[');
			await route.fulfill({ response: answer, body: html.replace('"galaxies":[', `"galaxies":[[${m101.x - 0.05},${top},13.5],`) });
		});
		await openViewer(page, 'm101-pinwheel-galaxy', 6252, 4176);
		await page.locator('.osd-behind-btn').click();
		const lone = await page.evaluate(() => window.numbers.length);
		expect(lone).toBeGreaterThan(0);
		await page.locator('.osd-objects-btn').click();
		const names = page.locator('.osd-annotation:not(.osd-overlay--hidden) .osd-annotation-label:not([data-side="none"])');
		/** clash: two names, or a name and a number, that lie over each other; empty if none do. */
		const clash = () => page.evaluate(() => {
			const box = document.getElementById('osd-viewer').getBoundingClientRect();
			const names = [...document.querySelectorAll('.osd-annotation:not(.osd-overlay--hidden) .osd-annotation-label:not([data-side="none"])')]
				.map((el) => { const r = el.getBoundingClientRect(); return [r.left - box.left, r.right - box.left, r.top - box.top, r.bottom - box.top, el.textContent]; });
			const over = (a, b) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > 1 && Math.min(a[3], b[3]) - Math.max(a[2], b[2]) > 1;
			return names.flatMap((a, i) => names.slice(i + 1).concat(window.numbers).filter((b) => over(a, b)).map((b) => `${a[4]} / ${b[4] || 'a number'}`));
		});
		await expect(names.first()).toBeVisible();
		await expect.poll(clash, { timeout: 10000 }).toEqual([]);
		const first = await names.count();
		expect(first).toBeGreaterThan(width > 1000 ? 7 : 2);
		await expect(names.filter({ hasText: /^M\s*101/ }), 'the galaxy itself is always named').toHaveCount(1);
		// Another window size, and a kind of object switched off and on.
		await page.setViewportSize({ width: width + 90, height: height - 120 });
		await expect.poll(clash, { timeout: 10000 }).toEqual([]);
		await page.setViewportSize({ width, height });
		await expect.poll(clash, { timeout: 10000 }).toEqual([]);
		const chip = page.locator('.osd-filter-chip').first();
		await chip.click();
		await expect.poll(clash, { timeout: 10000 }).toEqual([]);
		await chip.click();
		await expect(names).toHaveCount(first);
		await page.evaluate(() => {
			const v = OpenSeadragon.getViewer('osd-viewer').viewport;
			v.zoomTo(v.getHomeZoom() * 12);
		});
		await expect(names).toHaveCount(11, { timeout: 10000 });
		await expect.poll(clash, { timeout: 10000 }).toEqual([]);
	});
}
