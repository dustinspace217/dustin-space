/**
 * tests/filters.test.js — unit tests for Eleventy filter implementations
 * extracted to lib/filters.js. Run with `npm test`.
 *
 * Issue #87: pin the filter contracts so a future refactor doesn't
 * silently change rendered date strings or summed exposure times.
 */

'use strict';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { readableDate, formatExposure, dumpSafe, fieldOfView, viewerData } = require('../lib/filters');

// ── readableDate ─────────────────────────────────────────────────────────────
test('readableDate: ISO date string formats to en-US long form', () => {
	assert.equal(readableDate('2025-11-14'), 'November 14, 2025');
});

test('readableDate: noon-UTC parsing avoids timezone day rollover', () => {
	// 2025-01-01 parsed as midnight UTC would shift to Dec 31 in PST.
	// Noon UTC keeps the date stable in any reasonable timezone.
	assert.equal(readableDate('2025-01-01'), 'January 1, 2025');
});

test('readableDate: Date object passes through unchanged', () => {
	const d = new Date('2024-03-15T12:00:00Z');
	assert.equal(readableDate(d), 'March 15, 2024');
});

test('readableDate: returns dash for null / undefined / garbage', () => {
	// Pins the guard the gallery card partial leans on when a variant has no
	// date (QA 2026-08-06, CR-5 cross-exam): a missing primary-variant date
	// must degrade to the placeholder, not a crash or "Invalid Date".
	assert.equal(readableDate(null),        '—');
	assert.equal(readableDate(undefined),   '—');
	assert.equal(readableDate('not-a-date'), '—');
});

// ── formatExposure ───────────────────────────────────────────────────────────
test('formatExposure: scalar minutes formats hours + minutes', () => {
	assert.equal(formatExposure(380), '6h 20m');
	assert.equal(formatExposure(60),  '1h');
	assert.equal(formatExposure(45),  '45m');
});

test('formatExposure: array of filter objects sums minutes', () => {
	const filters = [
		{ name: 'L', minutes: 60 },
		{ name: 'R', minutes: 45 },
		{ name: 'G', minutes: 45 },
		{ name: 'B', minutes: 30 },
	];
	assert.equal(formatExposure(filters), '3h');
});

test('formatExposure: returns dash for null / undefined / 0', () => {
	assert.equal(formatExposure(null),      '—');
	assert.equal(formatExposure(undefined), '—');
	assert.equal(formatExposure(0),         '—');
});

test('formatExposure: negative input returns dash (defensive)', () => {
	// Defensive guard — negative integration time is meaningless.
	// Previous implementation returned bizarre output like "-1h -10m".
	assert.equal(formatExposure(-10),  '—');
	assert.equal(formatExposure(-300), '—');
});

test('formatExposure: NaN and Infinity return dash', () => {
	assert.equal(formatExposure(NaN),      '—');
	assert.equal(formatExposure(Infinity), '—');
});

test('formatExposure: floating-point input floors to whole minutes', () => {
	// "6.5m" would surprise readers; floor to "6m".
	assert.equal(formatExposure(6.5),    '6m');
	assert.equal(formatExposure(380.7),  '6h 20m');
});

test('formatExposure: array with mixed valid + invalid filters', () => {
	// Skip null minutes / negative minutes / NaN, keep the rest.
	const filters = [
		{ name: 'L', minutes: 60 },
		{ name: 'R', minutes: null },
		{ name: 'G', minutes: -10 },
		{ name: 'B', minutes: 30 },
	];
	assert.equal(formatExposure(filters), '1h 30m');
});

test('formatExposure: array of all-zero minutes returns dash', () => {
	const filters = [{ name: 'L', minutes: 0 }, { name: 'R', minutes: 0 }];
	assert.equal(formatExposure(filters), '—');
});

// ── dumpSafe ─────────────────────────────────────────────────────────────────
test('dumpSafe: escapes < to \\u003c so </script> can\'t break out', () => {
	const result = dumpSafe({ name: '<script>alert(1)</script>' });
	// The unescaped < character must not appear; \u003c must.
	assert.ok(!result.includes('<'), 'output still contains literal <');
	assert.ok(result.includes('\\u003c'), 'output missing \\u003c escape');
});

test('dumpSafe: also defeats <!-- and <![CDATA[ parser transitions', () => {
	const result = dumpSafe({ a: '<!-- comment', b: '<![CDATA[' });
	assert.ok(!result.includes('<!'));
});

test('dumpSafe: preserves all non-< characters', () => {
	const obj = { name: 'NGC 6992', value: 42, list: [1, 2, 3] };
	const result = dumpSafe(obj);
	const parsed = JSON.parse(result.replace(/\\u003c/g, '<'));
	assert.deepEqual(parsed, obj);
});

// ── fieldOfView ──────────────────────────────────────────────────────────────
// Whole arcminutes, as the page shows them.
const arcmin = ({ w, h, deg }) => [w, h, deg].map((x) => Math.round(x * 60));

test('fieldOfView: the plate solution wins over the stored numbers', () => {
	// Orion as it was: the stored field was half again too wide. Its height is
	// 85.499 arcminutes, so rounding to three decimals of a degree first gives 86.
	const variant = {
		wcs: {
			img_w: 2400, img_h: 1585,
			cd11: 0.00012050887452270682, cd12: 0.000890928444129325,
			cd21: 0.000890928444129325, cd22: -0.00012050887452270682,
		},
		sky: { fov_w: 3.21, fov_h: 2.14, fov_deg: 3.21 },
	};
	assert.deepEqual(arcmin(fieldOfView(variant)), [129, 85, 129]);
});

test('fieldOfView: deg is the longer side of a portrait image', () => {
	// M51, rotated about 27 degrees: one matrix entry alone would be too small.
	const variant = {
		wcs: {
			img_w: 803, img_h: 1072,
			cd11: 0.0002280424577242256, cd12: 0.00011656577915794161,
			cd21: -0.00011656577915794161, cd22: 0.0002280424577242256,
		},
	};
	assert.deepEqual(arcmin(fieldOfView(variant)), [12, 16, 16]);
});

test('fieldOfView: an unsolved image uses the stored numbers, no data gives null', () => {
	const sky = { fov_w: 3.53, fov_h: 2.26, fov_deg: 3.53 };
	assert.deepEqual(fieldOfView({ sky }), { w: 3.53, h: 2.26, deg: 3.53 });
	assert.equal(fieldOfView({ sky: null }), null);
	assert.equal(fieldOfView(null), null);
});

// ── viewerData ───────────────────────────────────────────────────────────────

test('viewerData: names change, and what is missing becomes null or empty', () => {
	const sky = { aladin_target: 'M 42', ra_deg: 83.8, dec_deg: -5.4, fov_w: 2, fov_h: 1, fov_deg: 2 };
	// All different, so that two swapped fields show. 1 x 4 - 5 x -1 = 9: 3 degrees a pixel.
	const wcs = { ra_deg: 84, dec_deg: -5, crpix1: 50.5, crpix2: 25.5, cd11: 1, cd12: 5, cd21: -1, cd22: 4, img_w: 100, img_h: 50, pix_scale_arcsec: 10800 };
	const [full, bare, noTarget] = viewerData({ variants: [
		{ id: 'a', dzi_url: 'a.dzi', annotated_dzi_url: 'b.dzi', annotations: [{ name: 'M 42' }], sky, wcs, revisions: [{ id: 'v2' }], equipment: {} },
		{ id: 'b' }, { id: 'c', sky: { ...sky, aladin_target: null } },
	] }).variants;
	assert.deepEqual(full, {
		id: 'a', dziUrl: 'a.dzi', annotatedDziUrl: 'b.dzi', annotations: [{ name: 'M 42' }],
		sky: { containerId: 'aladin-a', aladinTarget: 'M 42', fovDeg: 300, raDeg: 83.8, decDeg: -5.4, fovW: 300, fovH: 150 },
		wcs: { raDeg: 84, decDeg: -5, crpix1: 50.5, crpix2: 25.5, cd11: 1, cd12: 5, cd21: -1, cd22: 4, imgW: 100, imgH: 50 },
		revisions: [{ id: 'v2' }],
		behind: null,
	});
	assert.deepEqual(bare, { id: 'b', dziUrl: null, annotatedDziUrl: null, annotations: [], sky: null, wcs: null, revisions: [], behind: null });
	assert.equal(noTarget.sky, null, 'no target, no sky atlas');
	const [unsolved] = viewerData({ variants: [{ id: 'd', sky: { ...sky, fov_w: 1, fov_h: 2, fov_deg: 3 } }] }).variants;
	assert.deepEqual([unsolved.sky.fovW, unsolved.sky.fovH, unsolved.sky.fovDeg], [1, 2, 3]);
});
