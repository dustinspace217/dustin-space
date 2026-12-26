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
	assert.equal(phrase(7500, 2026), 'about 7,500 years ago');
	assert.equal(phrase(161000, 2024), 'about 161,000 years ago');
	assert.equal(phrase(2537000, 2024), 'about 2.5 million years ago');
	assert.equal(phrase(23000000, 2024), 'about 23 million years ago');
	assert.equal(phrase(2.4e9, 2024), 'about 2.4 billion years ago');
});

test('phrase: never the year 0, which does not exist', () => {
	for (let ly = 2010; ly < 2040; ly++) assert.doesNotMatch(phrase(ly, 2024), /around 0/);
});

test('clock: both lines, in every range', () => {
	assert.deepEqual(clock(0, 2026), ['2026', 'today']);
	assert.deepEqual(clock(3, 2026), ['2026', 'today']);
	assert.deepEqual(clock(446, 2026), ['1580', 'about 450 years ago']);
	assert.deepEqual(clock(2402, 2026), ['380', 'BCE, about 2,400 years ago']);
	assert.deepEqual(clock(161002, 2026), ['161,000', 'years ago']);
	assert.deepEqual(clock(23000002, 2026), ['23', 'million years ago']);
});

test('clock and phrase switch from a year to an age at the same distance', () => {
	for (let ly = 6000; ly < 7000; ly += 1) {
		for (const now of [2026, 2027, 2060]) {
			assert.equal(/ago$/.test(phrase(ly, 2026)), /^years ago$/.test(clock(now - (2026 - ly), now)[1]), `${ly} ly, seen in ${now}`);
		}
	}
});

test('clock and phrase name the same year for every picture', () => {
	// Under 8 light-years the counter still says "today" two years on.
	for (const i of images.filter((x) => x.distance_ly >= 8)) {
		const v = i.variants[0], arrived = Number((v.acquired || v.date).slice(0, 4));
		const said = phrase(i.distance_ly, arrived);
		// Two years on, the counter must still show the same calendar year. An age
		// is compared as it was: two years can tip it over a rounding step.
		const later = said.endsWith('ago') ? 0 : 2;
		const [n, unit] = clock(i.distance_ly + later, arrived + later);
		assert.ok(said.includes(said.endsWith('ago') ? `${n} ${unit}` : n), `${i.slug}: ${said} / ${n} ${unit}`);
	}
});

test('the words belong to a picture, and to the distance it still has', () => {
	const all = require('../src/_data/images.json');
	for (const [slug, w] of Object.entries(words)) {
		const picture = all.find((i) => i.slug === slug);
		assert.ok(picture, `lightLeft.json: no picture called "${slug}"`);
		assert.ok(w.earth && w.sky, `lightLeft.json: ${slug} needs "earth" and "sky"`);
		assert.equal(w.ly, picture.distance_ly, `${slug}: the distance changed. Check that the words in lightLeft.json still fit, then update "ly" there`);
	}
});

test('the distance in words and in numbers agree', () => {
	for (const i of images.filter((x) => x.distance_ly >= 1)) {
		const m = (i.distance_display || '').match(/^([\d.,]+)( million| billion)? ly$/);
		assert.ok(m, `${i.slug}: distance_display "${i.distance_display}"`);
		const n = Number(m[1].replace(/,/g, '')) * ({ ' million': 1e6, ' billion': 1e9 }[m[2]] || 1);
		assert.ok(Math.abs(n / i.distance_ly - 1) < 0.05, `${i.slug}: ${i.distance_display} against ${i.distance_ly}`);
	}
});
