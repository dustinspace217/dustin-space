/**
 * distance.js: a distance as typed in the form, as a number, and as shown.
 *
 * Loaded twice, by the form in the browser and by lib/pipeline.js in Node, so
 * that the preview under the field is exactly what will be stored.
 */
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.Distance = factory();
}(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	// The Sun is the one target without a distance in light-years worth typing.
	const SUN = { ly: 0.0000158, display: '93 million mi' };
	const FARTHEST = 14e9;      // light from farther away has not arrived

	/**
	 * parse: "2,400", "161000 ly", "2.5 million", "1.2 billion light-years".
	 * Refused, because it would be stored wrong: "2,5 million" (commas only go
	 * between groups of three), and decimals without million or billion ("2.5"
	 * with the word forgotten, "2.400" for 2,400).
	 * @param {string} text
	 * @returns {number|null} light-years, or null when it is not a distance
	 */
	function parse(text) {
		const m = String(text || '').trim()
			.match(/^(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(million|billion)?\s*(?:ly|light[- ]years?)?$/i);
		if (!m || (m[2] && !m[3])) return null;
		const unit = { million: 1e6, billion: 1e9 }[(m[3] || '').toLowerCase()] || 1;
		const ly = Math.round(Number(m[1].replace(/,/g, '') + (m[2] || '')) * unit);
		return ly >= 1 && ly <= FARTHEST ? ly : null;
	}

	/**
	 * display: 2400 -> "2,400 ly", 2537000 -> "2.5 million ly", 11e6 -> "11 million ly".
	 * @param {number} ly
	 * @returns {string}
	 */
	function display(ly) {
		if (ly < 1e6) return ly.toLocaleString('en-US') + ' ly';
		const [size, word] = ly < 1e9 ? [1e6, 'million'] : [1e9, 'billion'];
		const n = ly / size;
		return Number(n.toFixed(n < 10 ? 1 : 0)) + ' ' + word + ' ly';
	}

	return { SUN, parse, display };
}));
