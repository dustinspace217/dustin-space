// tests/light-left.test.js: the years on "When This Light Left".
'use strict';
const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { phrase, clock } = require('../src/assets/js/light-left-logic.js');
const images = require('../src/_data/images.json').filter((i) => i.published !== false);
const words  = require('../src/_data/lightLeft.json');

test('phrase: a year, a year BCE, or an age', () => {
	assert.equal(phrase(444, 2024), 'around 1580');
	assert.equal(phrase(1500, 2024), 'around 520');           // 524, to the nearest ten
	assert.equal(phrase(2400, 2024), 'around 380 BCE');
	assert.equal(phrase(5200, 2023), 'around 3180 BCE');
	assert.equal(phrase(161000, 2024), 'about 161,000 years ago');
	assert.equal(phrase(2537000, 2024), 'about 2.5 million years ago');
	assert.equal(phrase(23000000, 2024), 'about 23 million years ago');
});

test('phrase: never the year 0, which does not exist', () => {
	for (let ly = 2010; ly < 2040; ly++) assert.doesNotMatch(phrase(ly, 2024), /around 0/);
});

test('clock: both lines, in every range', () => {
	assert.deepEqual(clock(0, 2026), ['2026', 'today']);
	assert.deepEqual(clock(446, 2026), ['1580', 'about 450 years ago']);
	assert.deepEqual(clock(2402, 2026), ['380', 'BCE, about 2,400 years ago']);
	assert.deepEqual(clock(161002, 2026), ['161,000', 'years ago']);
	assert.deepEqual(clock(23000002, 2026), ['23', 'million years ago']);
});

test('clock and phrase name the same year for every picture', () => {
	for (const i of images) {
		const v = i.variants[0], arrived = Number((v.acquired || v.date).slice(0, 4));
		const [n, unit] = clock(2026 - (arrived - i.distance_ly), 2026);
		const said = phrase(i.distance_ly, arrived);
		assert.ok(said.includes(i.distance_ly > 6500 ? `${n} ${unit}` : n.replace(',', '')), `${i.slug}: ${said} / ${n} ${unit}`);
	}
});

test('the words belong to pictures that exist, and both paragraphs are there', () => {
	const all = require('../src/_data/images.json').map((i) => i.slug);
	for (const [slug, w] of Object.entries(words)) {
		assert.ok(all.includes(slug), `lightLeft.json: no picture called "${slug}"`);
		assert.ok(w.earth && w.sky, `lightLeft.json: ${slug} needs "earth" and "sky"`);
	}
});
