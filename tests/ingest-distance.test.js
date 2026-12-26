// tests/ingest-distance.test.js: distances as typed in the ingest form.
'use strict';
const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { parse, display } = require('../ingest/public/js/distance.js');

test('parse: the ways a distance is typed', () => {
	for (const [text, ly] of [
		['2400', 2400], ['2,400', 2400], [' 2,400 ly ', 2400], ['161000 light-years', 161000],
		['2.5 million', 2500000], ['2.537 Million ly', 2537000], ['11 million', 11000000],
		['2.4 billion', 2400000000], ['1,344', 1344],
	]) assert.equal(parse(text), ly, text);
});

test('parse: refuses what could be read two ways, or is no distance', () => {
	for (const text of ['', '   ', 'far', '0', '-5', '2,5 million', '24,00', '1.2.3', '2.5 million miles', '20 billion', '2.5', '2.400', '0.5', '5 kpc', null, undefined])
		assert.equal(parse(text), null, String(text));
});

test('display: as on the site', () => {
	for (const [ly, text] of [
		[444, '444 ly'], [2400, '2,400 ly'], [161000, '161,000 ly'], [1000000, '1 million ly'],
		[2537000, '2.5 million ly'], [11000000, '11 million ly'], [2400000000, '2.4 billion ly'],
	]) assert.equal(display(ly), text);
});
