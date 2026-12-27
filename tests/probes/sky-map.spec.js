// tests/probes/sky-map.spec.js: the map on "Where This Light Comes From".
//
// The sky surveys come from CDS in Strasbourg and the pictures' tiles from R2.
// Both are answered here, with one plain tile for everything, so the test needs
// neither. What the map asks for shows where it is looking: tile numbers are
// places on the sky.
'use strict';
const { test, expect } = require('@playwright/test');
const fs   = require('node:fs');
const path = require('node:path');

const PAGE = '/where-this-light-comes-from/';
const tile = (type) => fs.readFileSync(path.join(__dirname, 'fixtures', `sky-tile.${type}`));
// Aladin tells surveys apart by creator_did.
const about = ({ host, pathname }) => [`creator_did = ivo://test${pathname}`, 'obs_title = test', 'dataproduct_type = image', 'dataproduct_subtype = color', 'hips_version = 1.4',
	'hips_order = 9', 'hips_order_min = 0', 'hips_tile_width = 512', `hips_tile_format = ${host.startsWith('tiles') ? 'webp' : 'jpeg'}`,
	'hips_frame = equatorial', ''].join('\n');

/**
 * open: the page with a stand-in sky. Returns the paths asked for on
 * tiles.dustin.space, without those of the Milky Way.
 * @param {string} [hash]
 * @param {object} [how] - survey: false, CDS takes the question and never answers;
 *                         'once', it answers the first question and then no more
 */
async function open(page, hash = '', { survey = true } = {}) {
	const asked = [];
	asked.survey = [];
	const answer = (route) => {
		const url = new URL(route.request().url());
		if (url.host !== 'tiles.dustin.space') {
			expect(url.pathname, 'the page is reported to nobody').not.toMatch(/log|cgi/i);
			asked.survey.push(url.pathname);
			if (!survey) return undefined;
			if (survey === 'once' && asked.survey.length > 1) return route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } });
		} else if (!url.pathname.startsWith('/sky/milky-way')) asked.push(url.pathname);
		const headers = { 'access-control-allow-origin': '*' };
		if (url.pathname.endsWith('/properties')) return route.fulfill({ body: about(url), contentType: 'text/plain', headers });
		const type = (url.pathname.match(/Npix\d+\.(webp|jpg)$/) || [])[1];
		if (type) return route.fulfill({ body: tile(type), contentType: type === 'jpg' ? 'image/jpeg' : 'image/webp', headers });
		// Everything else, the overview Allsky too: Aladin does without.
		return route.fulfill({ status: 404, headers });
	};
	await page.route(/^https:\/\/([a-z0-9.-]+\.)?(unistra|u-strasbg)\.fr\//, answer);
	await page.route('https://tiles.dustin.space/sky/**', answer);
	// What Aladin says about itself: the widths of the view, and the layers that go.
	await page.addInitScript(() => {
		window.widths = [];
		window.gone = [];
		window.centers = [];
		document.addEventListener('DOMContentLoaded', () => {
			const map = document.getElementById('smap-map');
			if (!map) return;
			map.addEventListener('AL:zoom.changed', (e) => window.widths.push(e.detail.fovX));
			// Once a frame: a position that is tried and taken back at once is never seen.
			let center = null;
			map.addEventListener('AL:position.changed', (e) => { center = [e.detail.ra, e.detail.dec]; });
			(function look() {
				if (center && center !== window.centers.at(-1)) window.centers.push(center);
				requestAnimationFrame(look);
			}());
			map.addEventListener('AL:Layer.removed', (e) => window.gone.push(e.detail.layer.name));
		});
	});
	await page.goto(PAGE + hash);
	await expect(page.locator('#smap-stage')).toHaveClass(/is-ready/, { timeout: 30000 });
	return asked;
}
const marks = (page) => page.locator('#smap-marks a:not([hidden])');
const pick  = (page, slug) => page.locator(`#smap-list a[data-slug="${slug}"]`).click();

// Software WebGL on a busy machine is slow.
test.beforeEach(() => { test.setTimeout(90000); });

test.use({ launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } });

test('@ci sky map: every picture has its mark, one is chosen and comes up close, and back', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await page.emulateMedia({ reducedMotion: 'reduce' });   // jumps instead of flying
	const asked = await open(page);
	const count = await page.locator('#smap-list a').count();
	await expect(marks(page)).toHaveCount(count);
	expect([...asked], 'no picture is loaded for the whole sky').toEqual([]);
	expect(asked.survey, 'and nothing from CDS').toEqual([]);

	await pick(page, 'm101-pinwheel-galaxy');
	await expect(page.locator('#smap-card')).toBeVisible();
	await expect(page.locator('#smap-card-title')).toHaveText('M101 — The Pinwheel Galaxy');
	await expect(page.locator('#smap-card-link')).toHaveAttribute('href', /\/gallery\/m101-pinwheel-galaxy\/$/);
	expect(new URL(page.url()).hash).toBe('#m101-pinwheel-galaxy');
	await expect(marks(page), 'the picture itself replaces its mark').toHaveCount(0);
	// Tile 2858 of order 5 holds the middle of M101 (checked with astropy-healpix).
	await expect.poll(() => asked.some((p) => p.endsWith('/m101-pinwheel-galaxy/Norder5/Dir0/Npix2858.webp')), { timeout: 15000 }).toBe(true);
	expect(asked.filter((p) => !p.includes('/m101-pinwheel-galaxy/')), 'only the chosen picture is loaded').toEqual([]);
	await expect.poll(() => asked.survey.some((p) => /DSSColor\/Norder\d/.test(p)), { timeout: 15000 }).toBe(true);

	await page.locator('#smap-back').click();
	await expect(marks(page)).toHaveCount(count);
	await expect(page.locator('#smap-card')).toBeHidden();
	expect(new URL(page.url()).hash).toBe('');
	// The picture's address, typed or from the history, works later too.
	await page.evaluate(() => { location.hash = '#veil-nebula'; });
	await expect(page.locator('#smap-card-title')).toHaveText('The Veil Nebula');
});

test('@ci sky map: on the whole sky every picture is as large as the area it covers', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await open(page);
	const sizes = await page.evaluate(() => [...document.querySelectorAll('#smap-list a')].map((entry, k) => {
		const image = document.querySelectorAll('#smap-marks img')[k], [a, b, c, d] = image.style.transform.match(/-?[\d.]+/g).map(Number);
		return { slug: entry.dataset.slug, degrees: entry.dataset.w * entry.dataset.h, pixels: Math.abs(a * d - b * c) * image.offsetWidth * image.offsetHeight, width: Math.hypot(a, b) * image.offsetWidth };
	}));
	// The map is an equal-area one: everywhere the same number of pixels for a square degree.
	const large = sizes.filter((s) => s.width > 4), scale = large.map((s) => s.pixels / s.degrees);
	expect(large.length).toBeGreaterThan(7);
	expect(Math.max(...scale) / Math.min(...scale)).toBeLessThan(1.05);
	expect(sizes.find((s) => s.slug === 'veil-nebula').width).toBeGreaterThan(14);
	expect(sizes.find((s) => s.slug === 'whirlpool-galaxy').width, 'the smallest can still be seen').toBeGreaterThan(1);
});

test('@ci sky map: a survey that never answers holds up neither the map nor the pictures', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const asked = await open(page, '#omega-nebula', { survey: false });
	await expect.poll(() => asked.filter((p) => /omega-nebula\/Norder[5-9]\//.test(p)).length, { timeout: 15000 }).toBeGreaterThan(0);
});

test('@ci sky map: a survey that fails when it is added leaves the picture alone', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const asked = await open(page, '#omega-nebula', { survey: 'once' });
	await expect.poll(() => asked.survey.length, { timeout: 15000 }).toBeGreaterThan(1);
	await expect.poll(() => asked.filter((p) => /omega-nebula\/Norder[5-9]\//.test(p)).length, { timeout: 15000 }).toBeGreaterThan(0);
	await page.waitForTimeout(1500);
	expect(await page.evaluate(() => window.gone)).toEqual([]);
});

test('@ci sky map: another choice on the way, and the first picture is gone', async ({ page }) => {
	// Without the survey: adding it takes pictures off and on again, which would count here.
	const asked = await open(page, '', { survey: false });
	await pick(page, 'andromeda-galaxy');
	await expect.poll(() => asked.some((p) => p.includes('/andromeda-galaxy-srgb/')), { timeout: 15000 }).toBe(true);
	await pick(page, 'rosette-nebula');
	await expect(page.locator('#smap-card-title')).toHaveText('The Rosette Nebula');
	await expect.poll(() => asked.some((p) => /rosette-nebula\/Norder[5-9]\//.test(p)), { timeout: 20000 }).toBe(true);
	await expect.poll(() => page.evaluate(() => window.gone), { timeout: 15000 }).toContain('The Andromeda Galaxy');
	expect(await page.evaluate(() => window.gone)).not.toContain('The Rosette Nebula');
});

test('@ci sky map: a picture whose tiles fail keeps its mark, and the others still load', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const asked = await open(page);
	await page.route('**/sky/veil-nebula/properties', (route) => route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } }));
	await pick(page, 'veil-nebula');
	await expect(page.locator('#smap-card-title')).toHaveText('The Veil Nebula');
	await page.waitForTimeout(1500);
	await expect(marks(page)).toHaveText(['The Veil Nebula']);
	// The survey waits for pictures that are still loading. This one must not count as that for good.
	await expect.poll(() => asked.survey.some((p) => /DSSColor\/Norder\d/.test(p)), { timeout: 15000 }).toBe(true);
	await pick(page, 'omega-nebula');
	await expect.poll(() => asked.some((p) => /omega-nebula\/Norder[5-9]\//.test(p)), { timeout: 15000 }).toBe(true);
});

test('@ci sky map: a phone turned on its side, and every mark is where its picture is', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page);
	const places = () => page.evaluate(() => [...document.querySelectorAll('#smap-marks a:not([hidden])')].map((a) => `${a.textContent} ${a.style.transform.replace(/\.\d+/g, '')}`));
	const upright = await places();
	await page.setViewportSize({ width: 844, height: 390 });
	await expect.poll(async () => (await places()).join() !== upright.join()).toBe(true);
	await page.waitForTimeout(500);
	const turned = await places();
	expect(turned.length, 'more of the sky fits in now').toBeGreaterThan(upright.length);
	// The same view opened afresh at this size has them in the same places.
	await page.reload();
	await expect(page.locator('#smap-stage')).toHaveClass(/is-ready/, { timeout: 30000 });
	await expect.poll(places).toEqual(turned);
	// The pictures below the map must show, or nobody finds them.
	expect(await page.locator('#smap-list').evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(390 - 40);
});

test('@ci sky map: a picture without tiles keeps its mark close up, and the sky around it', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.route('**' + PAGE, async (route) => {
		const answer = await route.fetch();
		await route.fulfill({ response: answer, body: (await answer.text()).replace(/ data-order="[^>]* data-tiles="[^"]*ngc-6914"/, '') });
	});
	await open(page, '#ngc-6914');
	await expect(page.locator('#smap-card-title')).toHaveText('NGC 6914');
	await expect(marks(page)).toHaveText(['NGC 6914']);
	expect(await page.locator('#smap-list a[data-slug="ngc-6914"]').getAttribute('data-gamma')).toBe(null);
	// The survey as it is without a picture: 35 of 255 green, darkened.
	await expect.poll(async () => Math.abs((await color(page))[1] - 255 * (35 / 255) ** 1.4), { timeout: 20000 }).toBeLessThan(4);
	// The mark is large here and shows the picture. The map under it can still be dragged.
	const image = page.locator('#smap-marks a:not([hidden]) img'), before = await image.boundingBox();
	expect(before.width).toBeGreaterThan(200);
	const at = { x: before.x + before.width / 2 - 40, y: before.y + before.height / 2 + 50 };       // beside its ring and name
	await page.mouse.move(at.x, at.y);
	await page.mouse.down();
	await page.mouse.move(at.x + 90, at.y, { steps: 6 });
	await page.mouse.up();
	await expect.poll(async () => (await image.boundingBox()).x - before.x, { timeout: 10000 }).toBeGreaterThan(50);
});

test('@ci sky map: a picture at the rim of the sky does not stretch across it', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await open(page);
	const stage = await page.locator('#smap-stage').boundingBox(), y = stage.y + stage.height * 0.75;
	let widest = 0;
	// Once around the sky: every picture crosses the rim.
	for (let turns = 0; turns < 5; turns++) {
		await page.mouse.move(stage.x + 1000, y);
		await page.mouse.down();
		for (let x = 1000; x > 500; x -= 10) {
			await page.mouse.move(stage.x + x, y);
			await page.waitForTimeout(16);
			widest = Math.max(widest, ...await page.evaluate(() => [...document.querySelectorAll('#smap-marks a:not([hidden]) img')].map((i) => i.getBoundingClientRect().width)));
		}
		await page.mouse.up();
	}
	expect(widest).toBeLessThan(60);
});

test('@ci sky map: if the browser takes WebGL away, the links open the pictures again', async ({ page }) => {
	await open(page);
	await page.evaluate(() => document.querySelector('.aladin-imageCanvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
	await expect(page.locator('#smap-note')).toContainText('can’t be shown');
	await page.locator('#smap-list a').first().click();
	await expect(page).toHaveURL(/\/gallery\/[^/]+\/$/);
});

test('@ci sky map: the flight arrives, and a turn of the wheel goes deeper', async ({ page }) => {
	await page.setViewportSize({ width: 900, height: 700 });
	const asked = await open(page, '#orion-nebula');
	await expect(page.locator('#smap-card-title')).toHaveText('The Great Orion Nebula');
	const deepest = () => Math.max(0, ...asked.map((p) => Number((p.match(/orion-nebula\/Norder(\d+)\/Dir/) || [])[1] || 0)));
	await expect.poll(deepest, { timeout: 15000 }).toBeGreaterThanOrEqual(4);
	await expect(marks(page)).toHaveCount(0, { timeout: 15000 });
	// It flew: a jump has no view between the whole sky and the close-up.
	expect((await page.evaluate(() => window.widths)).some((w) => w > 10 && w < 150)).toBe(true);
	const before = deepest();
	await page.mouse.move(450, 300);
	await expect.poll(async () => { await page.mouse.wheel(0, -400); return deepest(); }, { timeout: 15000 }).toBeGreaterThan(before + 1);
});

/** turn: the wheel over a place, in or out, until the view is as wide as expected. A slow machine only takes longer. */
async function turn(page, at, width, way = -240) {
	await page.mouse.move(at.x, at.y);
	await expect.poll(async () => {
		for (let k = 0; k < 5; k++) { await page.mouse.wheel(0, way); await page.waitForTimeout(60); }
		return page.evaluate(() => window.widths.at(-1));
	}, { timeout: 60000, intervals: [100] }).toBeCloseTo(width, 2);
}
/** largestStep: by how many degrees the center of the view has moved at once, at most. */
const largestStep = (page) => page.evaluate(() => Math.max(0, ...window.centers.slice(1).map(([ra, dec], k) => {
	const r = Math.PI / 180, [ra0, dec0] = window.centers[k];
	return Math.acos(Math.min(1, Math.sin(dec * r) * Math.sin(dec0 * r) + Math.cos(dec * r) * Math.cos(dec0 * r) * Math.cos((ra - ra0) * r))) / r;
})));
const middleOf = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });

test('@ci sky map: the wheel over a mark leads into that picture, down to its finest tiles', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	const asked = await open(page);
	const mark = middleOf(await page.locator('#smap-marks a', { hasText: 'Veil' }).locator('img').boundingBox());
	await turn(page, mark, 0.209);
	// Its own tiles end at order 8, the stand-in ones at 9, and then 8 may be left out.
	await expect.poll(() => asked.some((p) => /\/veil-nebula\/Norder[89]\//.test(p)), { timeout: 15000 }).toBe(true);
	expect(asked.filter((p) => /Norder[5-9]/.test(p) && !p.includes('/veil-nebula/')), 'and into no other').toEqual([]);
});

test('@ci sky map: beside the middle of a mark the wheel still finds a tiny picture, and out again nothing leaps', async ({ page }) => {
	await page.setViewportSize({ width: 900, height: 850 });
	const failures = [];
	page.on('pageerror', (e) => failures.push(e.message));
	const asked = await open(page);
	// The Whirlpool is 0.2 degrees wide, a few pixels beside its middle are degrees here.
	// Between it and M101 both marks are in reach (18 pixels), and the nearer one counts.
	const [mark, other] = await Promise.all(['M51', 'M101'].map(async (name) => middleOf(await page.locator('#smap-marks a', { hasText: name }).locator('img').boundingBox())));
	const at = { x: mark.x + 0.45 * (other.x - mark.x), y: mark.y + 0.45 * (other.y - mark.y) };
	expect(Math.hypot(other.x - at.x, other.y - at.y), 'M101 is in reach').toBeLessThan(18);
	await turn(page, at, 0.067);
	await expect.poll(() => asked.some((p) => p.includes('/whirlpool-galaxy/Norder9/')), { timeout: 15000 }).toBe(true);
	// It lies near a pole of the map, where keeping a place can turn the view upside down.
	await page.evaluate(() => { window.centers = []; });
	await turn(page, { x: mark.x, y: mark.y + 230 }, 360, 240);
	expect(await largestStep(page)).toBeLessThan(5);
	await expect(marks(page)).toHaveCount(await page.locator('#smap-list a').count());
	// In a corner there is no sky to hold on to.
	const stage = await page.locator('#smap-stage').boundingBox();
	await page.mouse.move(stage.x + stage.width - 12, stage.y + 12);
	for (let k = 0; k < 5; k++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(60); }
	expect(failures).toEqual([]);
});

test('@ci sky map: near the edge of the sky the wheel goes in and out without leaps', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await open(page);
	const stage = await page.locator('#smap-stage').boundingBox();
	await page.mouse.move(stage.x + stage.width * 0.3, stage.y + stage.height * 0.12);
	for (const way of [-240, 240]) for (let k = 0; k < 45; k++) { await page.mouse.wheel(0, way); await page.waitForTimeout(35); }
	expect(await largestStep(page)).toBeLessThan(30);
});

test('@ci sky map: another window size after the wheel leaves the view where it is', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await open(page, '#veil-nebula');
	await expect(marks(page)).toHaveCount(0, { timeout: 20000 });
	const stage = await page.locator('#smap-stage').boundingBox();
	await turn(page, { x: stage.x + 1100, y: stage.y + 200 }, 0.104);       // beside the Veil
	const center = () => page.evaluate(() => window.centers.at(-1).map((n) => Number(n.toFixed(3))));
	const before = await center();
	await page.setViewportSize({ width: 800, height: 850 });
	await page.waitForTimeout(1500);
	expect(await center()).toEqual(before);
});

test('@ci sky map: where there is no picture it goes down to the detail of the survey', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	const { survey } = await open(page), stage = await page.locator('#smap-stage').boundingBox();
	await turn(page, { x: stage.x + stage.width * 0.3, y: stage.y + stage.height * 0.7 }, 0.104);
	await expect.poll(() => survey.some((p) => p.includes('/Norder9/')), { timeout: 15000 }).toBe(true);
});

test('@ci sky map: without the survey it stops at one degree', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await open(page, '', { survey: false });
	const stage = await page.locator('#smap-stage').boundingBox(), at = { x: stage.x + stage.width * 0.3, y: stage.y + stage.height * 0.7 };
	await turn(page, at, 1);
	for (let k = 0; k < 8; k++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(80); }
	expect(await page.evaluate(() => window.widths.at(-1))).toBeCloseTo(1, 2);
});

test('@ci sky map: two fingers keep the place between them', async ({ browser }) => {
	const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
	const asked = await open(page);
	const mark = await page.locator('#smap-marks a', { hasText: 'Andromeda' }).locator('img').boundingBox();
	const x = mark.x + mark.width / 2, y = mark.y + mark.height / 2, touch = await page.context().newCDPSession(page);
	const fingers = (type, apart) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: apart ? [{ x, y: y - apart }, { x, y: y + apart }] : [] });
	for (let k = 0; k < 6; k++) {
		await fingers('touchStart', 24);
		for (let apart = 30; apart <= 140; apart += 10) await fingers('touchMove', apart);
		await fingers('touchEnd', 0);
	}
	// It is still under the fingers, so it is Andromeda that has been loaded.
	await expect.poll(() => asked.some((p) => /andromeda-galaxy-srgb.Norder[5-9]/.test(p)), { timeout: 15000 }).toBe(true);
	await page.context().close();
});

/** color: of the map near its top right corner, as [red, green, blue]. */
async function color(page) {
	const { x, y, width } = await page.locator('#smap-stage').boundingBox();
	const shot = await page.screenshot({ clip: { x: x + width - 60, y: y + 60, width: 8, height: 8 } });
	return page.evaluate(async (data) => {
		const image = new Image();
		image.src = `data:image/png;base64,${data}`;
		await image.decode();
		const c = document.createElement('canvas').getContext('2d');
		c.drawImage(image, 0, 0);
		return [...c.getImageData(4, 4, 1, 1).data].slice(0, 3);
	}, shot.toString('base64'));
}

test('@ci sky map: the survey takes on the brightness of the sky in the picture', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await open(page);
	// Pictures without a single tile, so that the survey shows.
	await page.route(/tiles\.dustin\.space\/sky\/(?!milky-way).*Npix/, (route) => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } }));
	// Aladin: (color + brightness) ^ gamma. The stand-in survey is 35 of 255 green.
	const green = (gamma, brightness) => 255 * (35 / 255 + brightness) ** gamma;
	const skyTiles = require('../../src/_data/skyTiles.json');
	for (const [slug, name] of [['ngc-6914', 'ngc-6914'], ['hidden-galaxy', 'hidden-galaxy'], ['tarantula-nebula', 'tarantula-nebula-v2']]) {
		await pick(page, slug);
		await expect.poll(async () => Math.abs((await color(page))[1] - green(skyTiles[name].gamma, skyTiles[name].brightness)), { message: slug, timeout: 20000 }).toBeLessThan(4);
	}
});

test('@ci sky map: the picture itself keeps its colors', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await open(page, '#hidden-galaxy');         // where the survey changes most
	// Here the stand-in picture fills the sky. Its tile is 29, 35, 59.
	const off = async () => Math.max(...(await color(page)).map((n, k) => Math.abs(n - [29, 35, 59][k])));
	// When the survey is there, the picture is taken off and put back on top of it.
	await expect.poll(() => page.evaluate(() => window.gone), { timeout: 20000 }).toContain('The Hidden Galaxy');
	await expect.poll(off, { timeout: 20000 }).toBeLessThan(4);
});

test('@ci sky map: the link on a picture page leads to that picture on the map', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await open(page);                    // the stand-in sky, for the next page too
	await page.goto('/gallery/veil-nebula/');
	await page.getByRole('link', { name: 'See it on the map of the whole sky' }).click();
	await expect(page.locator('#smap-card-title')).toHaveText('The Veil Nebula', { timeout: 30000 });
});

test('@ci sky map: with the keyboard, the focus goes along', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await open(page);
	await page.locator('#smap-list a[data-slug="veil-nebula"]').focus();
	await page.keyboard.press('Enter');
	await expect(page.locator('#smap-card-title')).toBeFocused();
	await expect(page.locator('#smap-list a[data-slug="veil-nebula"]')).toHaveAttribute('aria-current', 'true');
	await page.keyboard.press('Tab');
	await expect(page.locator('#smap-card-link')).toBeFocused();
	await page.locator('#smap-back').focus();
	await page.keyboard.press('Enter');
	await expect(page.locator('#smap-list a[data-slug="veil-nebula"]'), 'not lost with the card').toBeFocused();
	// The arrow keys move the map by a sixth of its height: what is in the middle goes the other way.
	const place = () => page.locator('#smap-marks a', { hasText: 'Andromeda' }).evaluate((a) => a.style.transform.match(/-?[\d.]+/g).map(Number));
	await expect.poll(() => page.evaluate(() => window.widths.at(-1))).toBeGreaterThan(300);
	const [x, y] = await place(), step = (await page.locator('#smap-stage').boundingBox()).height / 6;
	await page.locator('#smap-map').focus();
	await page.keyboard.press('ArrowRight');
	await expect.poll(async () => Math.round((x - (await place())[0]) / step)).toBe(1);
	expect(Math.abs((await place())[1] - y)).toBeLessThan(step / 2);
	await page.keyboard.press('ArrowLeft');
	await page.keyboard.press('ArrowDown');
	await expect.poll(async () => Math.round((y - (await place())[1]) / step)).toBe(1);
	// The card says "press +", and the focus is on the card.
	await pick(page, 'veil-nebula');
	await expect(page.locator('#smap-card-title')).toBeFocused();
	const width = await page.evaluate(() => window.widths.at(-1));
	await page.keyboard.press('+');
	await expect.poll(() => page.evaluate(() => window.widths.at(-1))).toBeLessThan(width);
	await expect(page.getByRole('button', { name: 'Zoom in' })).toBeVisible();
});

test('@ci sky map: without the map the list still opens the pictures', async ({ page }) => {
	await page.route('**/aladin-3.8.2.js', (route) => route.abort());
	await page.goto(PAGE);
	await expect(page.locator('#smap-note')).toContainText('can’t be shown');
	await page.locator('#smap-list a').first().click();
	await expect(page).toHaveURL(/\/gallery\/[^/]+\/$/);
});
