// tests/sky-map.test.js: the arithmetic of the sky map, and the places it gets from images.json.
'use strict';
const { test } = require('node:test');
const assert   = require('node:assert/strict');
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
	assert.ok(L.oval(120, 1000) > 1000);
});

test('inView: only pictures on screen and large enough, two at most, nearest first', () => {
	const all = Object.values(places).filter(Boolean), m101 = places['m101-pinwheel-galaxy'];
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

test('placeLabels: right if there is room, else left, else nowhere', () => {
	const mark = (x, y) => ({ x, y, width: 100 });
	assert.deepEqual(L.placeLabels([mark(500, 100)], 1000), ['right']);
	assert.deepEqual(L.placeLabels([mark(950, 100)], 1000), ['left']);
	assert.deepEqual(L.placeLabels([mark(60, 100)], 130), [null]);
	assert.deepEqual(L.placeLabels([mark(500, 100), mark(560, 100)], 1000), ['left', 'right']);
	assert.deepEqual(L.placeLabels([mark(500, 100), mark(500, 104), mark(500, 108)], 1000), ['right', 'left', null]);
});

test('skyPlace: the middle of each picture, and the tiles of its deep zoom', () => {
	for (const image of images) {
		const p = places[image.slug], v = image.variants.find((x) => x.primary) || image.variants[0];
		if (!v.wcs) { assert.equal(p, null, image.slug); continue; }
		// sky.ra_deg is where the telescope pointed: inside the picture, if not its middle.
		assert.ok(L.separation(p, { ra: v.sky.ra_deg, dec: v.sky.dec_deg }) < Math.hypot(p.w, p.h) / 2, `${image.slug}: ${p.ra} ${p.dec}`);
		assert.ok(p.ra >= 0 && p.ra < 360, image.slug);
		const name = v.dzi_url.split('/').pop().replace('.dzi', '');
		assert.equal(p.tiles, skyTiles[name] ? `https://tiles.dustin.space/sky/${name}` : null, image.slug);
		// The finest tiles are at least as fine as the picture at the size it was plate-solved.
		if (p.tiles) assert.ok(p.pixel > 0 && p.pixel <= p.w / v.wcs.img_w, `${image.slug}: ${p.pixel}`);
	}
	assert.equal(skyPlace(images.find((i) => i.slug === 'orion-nebula'), {}).tiles, null);
	near(places['m101-pinwheel-galaxy'].pixel * 3600, 0.805, 0.001, 'order 9, arcseconds');
});
