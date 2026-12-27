// tests/sky-map.test.js: the arithmetic of the sky map, and the places it gets from images.json.
'use strict';
const { test } = require('node:test');
const assert   = require('node:assert/strict');
const fs       = require('node:fs');
const path     = require('node:path');
const L        = require('../src/assets/js/sky-map-logic.js');
const { skyPlace } = require('../lib/filters.js');
const images   = require('../src/_data/images.json').filter((i) => i.published !== false);
const skyTiles = require('../src/_data/skyTiles.json');

const near = (a, b, within, what) => assert.ok(Math.abs(a - b) <= within, `${what}: ${a}, not ${b}`);
const places = Object.fromEntries(images.map((i) => [i.slug, skyPlace(i, skyTiles)]));

test('separation: known angles, also across 0h and at the poles', () => {
	near(L.separation({ ra: 10, dec: 0 }, { ra: 20, dec: 0 }), 10, 1e-9, 'along the equator');
	near(L.separation({ ra: 359, dec: 0 }, { ra: 1, dec: 0 }), 2, 1e-9, 'across 0h');
	near(L.separation({ ra: 0, dec: 89 }, { ra: 180, dec: 89 }), 2, 1e-9, 'over the pole');
	near(L.separation({ ra: 5, dec: 5 }, { ra: 5, dec: 5 + 1e-5 }), 1e-5, 1e-11, 'a tiny angle');
});

test('along: starts, ends and stays on the shortest path', () => {
	const a = { ra: 350, dec: 10 }, b = { ra: 20, dec: -30 }, whole = L.separation(a, b);
	for (const part of [0, 0.25, 0.5, 1]) near(L.separation(a, L.along(a, b, part)), part * whole, 1e-9, `at ${part}`);
	assert.deepEqual(L.along(a, a, 0.5), { ra: 350, dec: 10 });
});

test('flight: from one view exactly to the other, out and in again, without a jump', () => {
	for (const [from, to, distance] of [[360, 3, 60], [3, 5, 90], [0.2, 4, 9], [3, 360, 60], [2, 2, 0.5], [5, 0.3, 0]]) {
		const path = L.flight(from, to, distance), name = `${from} to ${to} over ${distance}`;
		assert.ok(path.length > 0, name);
		near(path.at(0).fov, from, from * 1e-6, `${name}, first width`);
		near(path.at(1).fov, to, to * 1e-6, `${name}, last width`);
		if (distance) { near(path.at(0).part, 0, 1e-6, `${name}, start`); near(path.at(1).part, 1, 1e-6, `${name}, end`); }
		for (let k = 1; k <= 200; k++) {
			const a = path.at((k - 1) / 200), b = path.at(k / 200);
			assert.ok(b.part >= a.part - 1e-9, `${name}: goes back at ${k}`);
			assert.ok(Math.abs(Math.log(b.fov / a.fov)) < 0.12, `${name}: jumps at ${k}`);
			// Never faster across the screen than a tenth of it per step of 1/200.
			assert.ok((b.part - a.part) * distance / b.fov < 0.1, `${name}: rushes at ${k}`);
		}
	}
	assert.ok(L.flight(3, 3, 90).at(0.5).fov > 60, 'a long way goes over a wide view');
});

test('oval: the whole sky is as wide as a view of 360 degrees', () => {
	near(L.oval(360, 1000), 500, 1e-9, 'half the width');
	near(L.oval(120, 1000), 1366, 1, 'at 120 degrees');
});

test('the views: the whole sky fills a wide or a tall map, a picture fits at any angle, and the zoom ends at its finest tiles', () => {
	assert.equal(L.wholeSky(1400, 650), 360);
	near(L.wholeSky(390, 648), 117, 1, 'a phone: as high as the map');
	const p = { w: 3, h: 4, order: 9 };
	near(L.closeUp(p, 500, 1000), 5.1, 1e-9, 'the diagonal, across a tall map');
	near(L.closeUp(p, 1000, 500), 10.2, 1e-9, 'the diagonal, over the height of a wide map');
	near(L.closest(p, 1000) * 3600, 0.805 * 1000 / 3, 1, 'arcseconds');
	for (const [slug, x] of Object.entries(places)) if (x && x.tiles) assert.ok(L.closest(x, 1400) < L.closeUp(x, 1400, 650) / 2, `${slug}: nothing to zoom into`);
});

test('inView: only pictures on screen and large enough, two at most, nearest first', () => {
	// Fixed sizes: a new picture nearby must not decide this.
	const m101 = places['m101-pinwheel-galaxy'], all = [{ ...places['whirlpool-galaxy'], w: 0.206, h: 0.275 }, m101, places['veil-nebula']];
	const at = (p, fov) => ({ ra: p.ra, dec: p.dec, fov, width: 1400, height: 650 });
	assert.deepEqual(L.inView(at(m101, 360), all), []);
	assert.deepEqual(L.inView(at(m101, 5), all), [m101]);
	// The Whirlpool is 9 degrees away and so small that it still isn't worth loading.
	assert.deepEqual(L.inView(at(m101, 25), all), [m101]);
	const row = [0, 1, 2, 3].map((k) => ({ ra: k, dec: 0, w: 1, h: 1, tiles: 'x', k }));
	assert.deepEqual(L.inView({ ra: 0.9, dec: 0, fov: 8, width: 1000, height: 600 }, row).map((p) => p.k), [1, 0]);
	assert.deepEqual(L.inView(at(m101, 5), [{ ...m101, tiles: '' }]), []);
	// Zoomed into a corner of a picture, its center is off screen.
	assert.deepEqual(L.inView({ ra: m101.ra, dec: m101.dec + m101.h * 0.6, fov: 0.3, width: 1400, height: 650 }, all), [m101]);
});

test('presence: all of it close up, none far away or once the picture has left', () => {
	const p = { ra: 10, dec: 20, w: 2, h: 1 }, at = (fov, ra = 10) => ({ ra, dec: 20, fov, width: 1000, height: 600 });
	assert.equal(L.presence(at(5), p), 1);
	assert.equal(L.presence(at(0.2), p), 1);
	assert.equal(L.presence(at(50), p), 0, '40 pixels wide');
	near(L.presence(at(2000 / 120), p), 0.5, 1e-9, 'half way, 120 pixels');
	assert.equal(L.presence(at(5, 11), p), 1, 'moved a little');
	assert.equal(L.presence(at(5, 15), p), 0, 'gone');
	const leaving = [11.5, 12, 12.5, 13, 13.5].map((ra) => L.presence(at(5, ra), p));
	assert.ok(leaving.every((n, i) => !i || n <= leaving[i - 1]) && leaving[4] < leaving[0], `gently: ${leaving}`);
});

test('limit: down to the detail there is, and no view is thrown out', () => {
	const at = (fov) => ({ ra: 0, dec: 0, fov, width: 1400, height: 650 });
	near(L.limit(at(20), { order: 8 }), 0.209, 1e-3);
	near(L.limit(at(20), { order: 9 }), 0.104, 1e-3);
	assert.equal(L.limit(at(20), null), 1, 'the Milky Way alone');
	assert.equal(L.limit(at(0.12), { order: 8 }), 0.12, 'from the survey into a coarser picture');
	assert.equal(L.limit(at(0.12), null), 0.12);
});

test('tone: that of the picture close up, the usual one far away, a mixture between two', () => {
	const a = { ra: 10, dec: 0, w: 1, h: 1, tiles: 'x', gamma: 1.4, brightness: 0.2 }, b = { ...a, ra: 12, gamma: 2.4, brightness: 0 };
	const at = (ra, fov) => ({ ra, dec: 0, fov, width: 1000, height: 600 });
	assert.deepEqual(L.tone(at(10, 2), [a, b], 1.4), { gamma: 1.4, brightness: 0.2 });
	assert.deepEqual(L.tone(at(10, 90), [a, b], 1.4), { gamma: 1.4, brightness: 0 });
	// A new picture that has no sky tiles yet has no numbers either, and must not spoil the rest.
	const fresh = { ...a, tiles: '', gamma: NaN, brightness: NaN };
	assert.deepEqual(L.tone(at(10, 2), [fresh], 1.4), { gamma: 1.4, brightness: 0 });
	assert.deepEqual(L.tone(at(10, 2), [fresh, a], 1.4), { gamma: 1.4, brightness: 0.2 });
	const both = L.tone(at(11, 4), [a, b], 1.4);
	near(both.gamma, 1.9, 1e-9);
	near(both.brightness, 0.1, 1e-9);
	// M101 and the Whirlpool are neighbors: no jump while zooming with both in view.
	const all = [places['m101-pinwheel-galaxy'], { ...places['whirlpool-galaxy'], w: 0.206, h: 0.275 }];
	let last = null;
	for (let fov = 30; fov > 3; fov *= 0.99) {
		const t = L.tone({ ra: 206.24, dec: 50.77, fov, width: 1920, height: 960 }, all, 1.4);
		if (last) assert.ok(Math.abs(t.brightness - last.brightness) < 0.01, `at ${fov}: ${last.brightness} to ${t.brightness}`);
		last = t;
	}
});

test('the tool and the map mean the same gamma', () => {
	const read = (file, pattern) => Number(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').match(pattern)[1]);
	assert.equal(read('tools/sky_tiles.py', /^GAMMA = ([\d.]+)/m), read('src/assets/js/sky-map.js', /SURVEY_GAMMA = ([\d.]+)/));
});

test('placeLabels: right if there is room, else left, else nowhere', () => {
	const mark = (x, y) => ({ x, y, width: 100 });
	assert.deepEqual(L.placeLabels([mark(500, 100)], 1000), ['right']);
	assert.deepEqual(L.placeLabels([mark(950, 100)], 1000), ['left']);
	assert.deepEqual(L.placeLabels([mark(60, 100)], 130), [null]);
	assert.deepEqual(L.placeLabels([mark(500, 100), mark(560, 100)], 1000), ['left', 'right']);
	assert.deepEqual(L.placeLabels([mark(500, 100)], 1000, [[520, 700, 90, 130]]), ['left'], 'clear of the title');
	assert.deepEqual(L.placeLabels([mark(500, 100), mark(500, 104), mark(500, 108)], 1000), ['right', 'left', null]);
});

test('skyPlace: the middle of each picture, and the tiles of its deep zoom', () => {
	for (const image of images) {
		const p = places[image.slug], v = image.variants.find((x) => x.primary) || image.variants[0];
		if (!v.wcs) { assert.equal(p, null, image.slug); continue; }
		// The plate solution's own point, moved from its pixel to the middle one.
		const w = v.wcs, dx = w.img_w / 2 - (w.crpix1 - 1), dy = w.img_h / 2 - (w.crpix2 - 1);
		const away = Math.hypot(w.cd11 * dx + w.cd12 * dy, w.cd21 * dx + w.cd22 * dy);
		near(L.separation(p, { ra: w.ra_deg, dec: w.dec_deg }), away, 0.002, `${image.slug}: ${p.ra} ${p.dec}`);
		assert.ok(p.ra >= 0 && p.ra < 360, image.slug);
		// The middles of its right and upper edge, a quarter turn apart.
		const edge = ([ra, dec]) => ({ ra, dec });
		near(L.separation(p, edge(p.right)), p.w / 2, p.w * 0.01, `${image.slug}: right`);
		near(L.separation(p, edge(p.top)), p.h / 2, p.h * 0.01, `${image.slug}: top`);
		near(L.separation(edge(p.right), edge(p.top)), Math.hypot(p.w, p.h) / 2, p.w * 0.01, `${image.slug}: corner`);
		const name = v.dzi_url ? v.dzi_url.split('/').pop().replace('.dzi', '') : '';
		assert.equal(p.tiles, skyTiles[name] ? `https://tiles.dustin.space/sky/${name}` : null, image.slug);
		assert.equal(p.order, skyTiles[name] ? skyTiles[name].order : 0, image.slug);
		assert.ok(!p.tiles || (p.gamma >= 1.4 && p.gamma <= 2.6 && p.brightness >= 0 && p.brightness < 1), `${image.slug}: tone`);
	}
	assert.equal(skyPlace(images.find((i) => i.slug === 'orion-nebula'), {}).tiles, null);
});
