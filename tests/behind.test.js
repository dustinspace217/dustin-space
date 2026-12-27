// tests/behind.test.js: "What's behind it", its words, its labels and its data.
'use strict';
const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { travel, pickLabels } = require('../src/assets/js/behind.js');
const { viewerData } = require('../lib/filters.js');
const images   = require('../src/_data/images.json');
const behind   = require('../src/_data/behind.json');

test('travel: in words a visitor reads at a glance', () => {
	assert.equal(travel(12.34), '12.3 billion years');
	assert.equal(travel(1), '1.0 billion years');
	assert.equal(travel(0.61), '610 million years');
	assert.equal(travel(0.057), '60 million years');
	assert.equal(travel(0.001), '10 million years');
});

test('pickLabels: the oldest first, none over another, more when closer', () => {
	const at = (x, y) => ({ x, y, text: '12.3 billion years' });
	const a = at(100, 100), b = at(110, 105), c = at(100, 200), d = at(990, 300);
	assert.deepEqual(pickLabels([a, b, c, d], 4, 10, 1000), [a, c]);       // b under a's label, d's would leave the canvas
	const row = Array.from({ length: 100 }, (_, k) => at(10, 20 * k));
	assert.equal(pickLabels(row, 4, 1, 1000).length, 5);
	assert.equal(pickLabels(row, 4, 4, 1000).length, 20);
	assert.equal(pickLabels(row, 4, 50, 1000).length, 40);
});

test('behind.json: places in the picture, possible ages, oldest first', () => {
	for (const [slug, d] of Object.entries(behind)) {
		assert.ok(images.some((i) => i.slug === slug), slug);
		assert.ok(d.name && d.galaxies.length && d.quasars.length, slug);
		for (const list of [d.galaxies, d.quasars]) {
			assert.ok(list.every(([x, y, age]) => x >= 0 && x <= 1 && y >= 0 && y <= 1 && age > 0 && age < 13.7), slug);
			assert.deepEqual(list, [...list].sort((p, q) => q[2] - p[2]), `${slug}: order`);
			assert.equal(new Set(list.map(([x, y]) => `${x} ${y}`)).size, list.length, `${slug}: one place twice`);
		}
	}
});

test('viewerData: the galaxies go only with the deep zoom they were found in', () => {
	const m101 = images.find((i) => i.slug === 'm101-pinwheel-galaxy'), data = behind[m101.slug];
	assert.equal(viewerData(m101, data).variants[0].behind, data);
	const later = { ...m101, variants: [{ ...m101.variants[0], dzi_url: 'https://tiles.dustin.space/m101-v2.dzi' }] };
	assert.equal(viewerData(later, data).variants[0].behind, null);
	assert.equal(viewerData(m101).variants[0].behind, null);
});
