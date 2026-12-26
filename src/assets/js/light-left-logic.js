/**
 * light-left-logic.js: the years on the page "When This Light Left".
 *
 * Pure functions, no DOM. Eleventy calls them while building the page (through
 * filters in .eleventy.js) and the browser calls clock() while the visitor
 * scrolls, so both print years the same way. Same two-environment wrapper as
 * now-imaging-logic.js.
 *
 * Distances are estimates, good to a few percent at best. So years are rounded,
 * and before 4500 BCE only an age is given, never a calendar year.
 */
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.LightLeft = factory();
}(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	var OLDEST = -4500;   // before 4500 BCE a calendar year says nothing: give an age

	/** round: y to the nearest step. */
	function round(y, step) { return Math.round(y / step) * step; }

	/** long: a long time in words, split as { n: '2.5', unit: 'million years ago' }. */
	function long(age) {
		if (age >= 1e9) return { n: (age / 1e9).toFixed(1), unit: 'billion years ago' };
		if (age >= 1e6) return { n: (age / 1e6).toFixed(age < 1e7 ? 1 : 0), unit: 'million years ago' };
		return { n: round(age, age < 1e5 ? 100 : 1000).toLocaleString('en-US'), unit: 'years ago' };
	}

	/** year: { n, bce } for a calendar year, rounded to ten. There is no year 0. */
	function year(y) {
		var r = round(y, 10);
		return r > 0 ? { n: String(r), bce: false } : { n: String(Math.max(-r, 10)), bce: true };
	}

	/**
	 * phrase: when the light left, for a sentence.
	 * @param {number} ly      - distance in light-years
	 * @param {number} arrived - year the picture was taken
	 * @returns {string} 'around 1580', 'around 380 BCE' or 'about 2.5 million years ago'
	 */
	function phrase(ly, arrived) {
		if (arrived - ly < OLDEST) { var l = long(ly); return 'about ' + l.n + ' ' + l.unit; }
		var y = year(arrived - ly);
		return 'around ' + y.n + (y.bce ? ' BCE' : '');
	}

	/**
	 * clock: the two lines of the large counter.
	 * @param {number} age - years before now
	 * @param {number} now - the current year
	 * @returns {string[]} [large line, small line]
	 */
	function clock(age, now) {
		if (age < 10) return [String(now), 'today'];   // less rounds to "0 years ago"
		if (now - age < OLDEST) { var l = long(age); return [l.n, l.unit]; }
		var ago = 'about ' + round(age, 10).toLocaleString('en-US') + ' years ago';
		var y = year(now - age);
		return [y.n, y.bce ? 'BCE, ' + ago : ago];
	}

	return { phrase: phrase, clock: clock };
}));
