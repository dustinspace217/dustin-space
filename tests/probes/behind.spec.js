// tests/probes/behind.spec.js: the "What's behind it" button in M101's viewer.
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
	// The farthest one: close up, with its story, and the button keeps the focus.
	const far = page.getByRole('button', { name: 'Show the farthest' });
	await far.focus();
	await page.keyboard.press('Enter');
	await expect(page.locator('.osd-behind-legend', { hasText: 'before there was a Sun' })).toBeVisible({ timeout: 10000 });
	await expect(page.locator('#osd-viewer [role="status"]')).toHaveText(/12\.3 billion years ago/);
	await expect(far).toBeFocused();
	// It is in the middle of the viewer: its diamond is drawn around the center.
	await expect.poll(() => page.locator('.osd-behind').evaluate((c) => {
		const box = document.getElementById('osd-viewer').getBoundingClientRect(), k = c.width / box.width;
		const at = (dx, dy) => c.getContext('2d').getImageData(Math.round((box.width / 2 + dx) * k) - 2, Math.round((box.height / 2 + dy) * k) - 2, 5, 5).data.some((v, i) => i % 4 === 3 && v > 60);
		return [at(27, 0), at(-27, 0), at(0, 27), at(0, -27), at(0, 0)].join();
	}), { timeout: 10000 }).toBe('true,true,true,true,false');
	await page.locator('[title="Go home"]').click();
	await expect(page.locator('.osd-behind-legend', { hasText: 'before there was a Sun' })).toBeHidden();
	await button.click();
	await expect(far).toBeHidden();
	await expect(button).toHaveAttribute('aria-pressed', 'false');
	await expect(page.locator('.osd-behind')).toBeHidden();
	await expect(legend).toBeHidden();
});

test('@ci behind M101: closed and opened again, there is one layer; other pictures have none', async ({ page }) => {
	await openViewer(page, 'm101-pinwheel-galaxy', 6252, 4176);
	await page.locator('.osd-behind-btn').click();
	await page.keyboard.press('Escape');
	await expect(page.locator('.osd-behind')).toHaveCount(0);
	await page.locator('.zoom-trigger').first().click();
	await expect(page.locator('.osd-behind-btn')).toHaveAttribute('aria-pressed', 'false');
	await expect(page.locator('.osd-behind')).toHaveCount(1);
	await openViewer(page, 'orion-nebula', 6179, 4081);
	await expect(page.locator('.osd-behind-btn')).toHaveCount(0);
});
