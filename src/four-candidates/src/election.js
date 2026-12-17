// election.js — the constants and number formatting the page shows, kept free of the DOM so tests can pin them.

export const NAMES = 'ABCD';

// One of the two four-ranking sets whose best guarantee comes arbitrarily close to D0 (the other is a different set;
// they are the endpoints of one continuous family, per docs/astra-tight.md). Rankings 0123, 0213, 1230, 3210 from the
// search log, written with letters on the page.
export const RANKINGS = [[0, 1, 2, 3], [0, 2, 1, 3], [1, 2, 3, 0], [3, 2, 1, 0]];

// Group sizes at that set's maximiser as printed (six places) in the search log, times 100. At exactly these
// weights the best guarantee is 8877867109254605890369 / 4331567609827074189097 = 2.0495737130163438...
// (docs/astra-tight.md), just below D0 because the true maximiser has irrational weights.
export const HARDEST = [22.9997, 22.9997, 13.3257, 40.6749];

// Show a guarantee truncated, never rounded, to `places` decimals. Rounding could print a value above D0 (review
// TA-1 / CR-3: 2.04957371 rounded to six places reads "2.049574", above the ceiling printed beneath it).
export function formatGuarantee(d, places = 6) {
	if (!Number.isFinite(d)) throw new Error('not a number');
	const f = 10 ** places;
	return (Math.floor(d * f) / f).toFixed(places);
}
