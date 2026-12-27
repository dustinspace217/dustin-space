// tests/label-places.test.js: labels that don't cover each other.
'use strict';
const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { place } = require('../src/assets/js/label-places.js');

// A label of 60 x 20 beside a mark of 10 x 10.
const at = (x, y) => ({ mark: [x - 5, x + 5, y - 5, y + 5], places: { right: [x + 9, x + 69, y - 10, y + 10], left: [x - 69, x - 9, y - 10, y + 10] } });

test('place: the first side as long as it is free, then the next, then none', () => {
	assert.deepEqual(place([at(100, 100)]), ['right']);
	assert.deepEqual(place([at(100, 100), at(102, 108), at(100, 104)]), ['right', 'left', null]);
	assert.deepEqual(place([at(100, 100), at(100, 130)]), ['right', 'right'], 'far enough apart');
});

test('place: clear of other marks, but not of its own, and of other texts', () => {
	assert.deepEqual(place([at(100, 100), at(140, 100)]), ['left', 'right'], 'the second mark is in the way');
	const over = { mark: [90, 110, 90, 110], places: { on: [95, 105, 95, 105] } };
	assert.deepEqual(place([over]), ['on']);
	assert.deepEqual(place([at(100, 100)], [[120, 130, 95, 105]]), ['left']);
	// A mark that may be covered: the circle around a whole galaxy.
	assert.deepEqual(place([{ mark: null, places: { above: [70, 130, 60, 80] } }, at(100, 100)]), ['above', 'right']);
});
