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

/** open: the page with a stand-in sky. Returns the paths asked for on tiles.dustin.space. */
async function open(page, hash = '') {
	const asked = [];
	const answer = (route) => {
		const url = new URL(route.request().url());
		if (url.host === 'tiles.dustin.space') asked.push(url.pathname);
		const headers = { 'access-control-allow-origin': '*' };
		if (url.pathname.endsWith('/properties')) return route.fulfill({ body: about(url), contentType: 'text/plain', headers });
		const type = (url.pathname.match(/Npix\d+\.(webp|jpg)$/) || [])[1];
		if (type) return route.fulfill({ body: tile(type), contentType: type === 'jpg' ? 'image/jpeg' : 'image/webp', headers });
		// Everything else, the overview Allsky too: Aladin does without.
		return route.fulfill({ status: 404, headers });
	};
	await page.route(/^https:\/\/([a-z0-9.-]+\.)?(unistra|u-strasbg)\.fr\//, answer);
	await page.route('https://tiles.dustin.space/sky/**', answer);
	await page.goto(PAGE + hash);
	await expect(page.locator('#smap-stage')).toHaveClass(/is-ready/, { timeout: 20000 });
	return asked;
}
const marks = (page) => page.locator('#smap-marks a:not([hidden])');

test.use({ launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } });

test('@ci sky map: every picture has its mark, one is chosen and comes up close, and back', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 850 });
	await page.emulateMedia({ reducedMotion: 'reduce' });   // jumps instead of flying
	const asked = await open(page);
	const count = await page.locator('#smap-list a').count();
	await expect(marks(page)).toHaveCount(count);
	expect(asked, 'no picture is loaded for the whole sky').toEqual([]);

	await page.locator('#smap-list a[data-slug="m101-pinwheel-galaxy"]').click();
	await expect(page.locator('#smap-card')).toBeVisible();
	await expect(page.locator('#smap-card-title')).toHaveText('M101 — The Pinwheel Galaxy');
	await expect(page.locator('#smap-card-link')).toHaveAttribute('href', /\/gallery\/m101-pinwheel-galaxy\/$/);
	expect(new URL(page.url()).hash).toBe('#m101-pinwheel-galaxy');
	await expect(marks(page), 'the picture itself replaces its mark').toHaveCount(0);
	// Tile 2858 of order 5 holds the middle of M101 (checked with astropy-healpix).
	await expect.poll(() => asked.some((p) => p.endsWith('/m101-pinwheel-galaxy/Norder5/Dir0/Npix2858.webp'))).toBe(true);
	expect(asked.filter((p) => !p.includes('/m101-pinwheel-galaxy/')), 'only the chosen picture is loaded').toEqual([]);

	await page.locator('#smap-back').click();
	await expect(marks(page)).toHaveCount(count);
	await expect(page.locator('#smap-card')).toBeHidden();
	expect(new URL(page.url()).hash).toBe('');
});

test('@ci sky map: the flight arrives, and a turn of the wheel goes deeper', async ({ page }) => {
	await page.setViewportSize({ width: 900, height: 700 });
	const asked = await open(page, '#orion-nebula');
	await expect(page.locator('#smap-card-title')).toHaveText('The Great Orion Nebula');
	const deepest = () => Math.max(0, ...asked.map((p) => Number((p.match(/orion-nebula\/Norder(\d+)\/Dir/) || [])[1] || 0)));
	await expect.poll(deepest, { timeout: 15000 }).toBeGreaterThanOrEqual(4);
	await expect(marks(page)).toHaveCount(0, { timeout: 15000 });
	const before = deepest();
	await page.mouse.move(450, 300);
	await expect.poll(async () => { await page.mouse.wheel(0, -400); return deepest(); }, { timeout: 15000 }).toBeGreaterThan(before + 1);
});

test('@ci sky map: with the keyboard, the focus goes along', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await open(page);
	await page.locator('#smap-list a[data-slug="veil-nebula"]').focus();
	await page.keyboard.press('Enter');
	await expect(page.locator('#smap-card-title')).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(page.locator('#smap-card-link')).toBeFocused();
});

test('@ci sky map: without the map the list still opens the pictures', async ({ page }) => {
	await page.route('**/aladin-3.8.2.js', (route) => route.abort());
	await page.goto(PAGE);
	await expect(page.locator('#smap-note')).toContainText('can’t be shown');
	await page.locator('#smap-list a').first().click();
	await expect(page).toHaveURL(/\/gallery\/[^/]+\/$/);
});
