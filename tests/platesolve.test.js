/**
 * tests/platesolve.test.js — unit tests for platesolve helpers.
 *
 * Pins the behavior of nameMatchesAllowlist after the #84 tightening
 * (regex-bounded short prefixes for B/C) and the skyToPixelFrac null-on-
 * degenerate contract from #79.
 */

'use strict';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');
const {
	parseXisfWcs,
	fitWcs,
	wcsForSite,
	nameMatchesAllowlist,
	skyToPixelFrac,
	buildAnnotations,
} = require('../ingest/lib/platesolve');

// ── nameMatchesAllowlist ─────────────────────────────────────────────────────

test('nameMatchesAllowlist: M 42 passes (Messier prefix)', () => {
	assert.equal(nameMatchesAllowlist('M 42'), true);
});

test('nameMatchesAllowlist: double-spaced M  42 still matches via normalization', () => {
	assert.equal(nameMatchesAllowlist('M  42'), true);
});

test('nameMatchesAllowlist: NGC 6992 passes', () => {
	assert.equal(nameMatchesAllowlist('NGC 6992'), true);
});

test('nameMatchesAllowlist: array of aliases — match on any element', () => {
	assert.equal(nameMatchesAllowlist(['NGC 6960', 'Veil Nebula west']), true);
});

test('nameMatchesAllowlist: empty / null / undefined return false', () => {
	assert.equal(nameMatchesAllowlist(''),        false);
	assert.equal(nameMatchesAllowlist(null),      false);
	assert.equal(nameMatchesAllowlist(undefined), false);
	assert.equal(nameMatchesAllowlist([]),        false);
});

test('nameMatchesAllowlist: survey-prefixed entries rejected', () => {
	assert.equal(nameMatchesAllowlist('[HL2008] 42'),         false);
	assert.equal(nameMatchesAllowlist('NAME OMC-2 FIR 3N'),   false);
	assert.equal(nameMatchesAllowlist('TGU H1234'),           false);
});

test('nameMatchesAllowlist: common-name token catches Pickering', () => {
	assert.equal(nameMatchesAllowlist("Pickering's Triangle"), true);
	assert.equal(nameMatchesAllowlist('Witch Head Nebula'),    true);
	assert.equal(nameMatchesAllowlist('North America Nebula'), true);
});

// ── Issue #84 regression tests ──────────────────────────────────────────────
// The previous bare 'B '/'C ' prefixes matched any name starting with those
// two characters. The regex tightening requires digits.

test('#84 regression: B 33 (Barnard 33 / Horsehead) still passes', () => {
	assert.equal(nameMatchesAllowlist('B 33'), true);
});

test('#84 regression: C 14 (Caldwell 14 / Double Cluster) still passes', () => {
	assert.equal(nameMatchesAllowlist('C 14'), true);
});

test('#84 regression: Betelgeuse no longer false-matches B-prefix', () => {
	// Previous code matched any name starting with 'B ' (had bare 'B ' in
	// CATALOG_ALLOWLIST). Betelgeuse doesn't have a space after the B but
	// 'B 1234' from arbitrary catalogs would have slipped through.
	assert.equal(nameMatchesAllowlist('B abc'),  false);
	assert.equal(nameMatchesAllowlist('B foo'),  false);
});

test('#84 regression: C abc no longer false-matches Caldwell-prefix', () => {
	assert.equal(nameMatchesAllowlist('C foo'),  false);
});

// ── skyToPixelFrac null-on-degenerate (issue #79) ───────────────────────────

test('#79 regression: degenerate WCS (zero CD matrix) returns null', () => {
	const wcs = {
		ra_deg: 100, dec_deg: 0,
		crpix1: 1000, crpix2: 1000,
		cd11: 0, cd12: 0, cd21: 0, cd22: 0,
	};
	assert.equal(skyToPixelFrac(100, 0, wcs, 2000, 2000), null);
});

test('#79 regression: well-conditioned WCS returns a fractional position', () => {
	// Identity-ish WCS: 1 pixel = 1 degree, image center is reference pixel.
	const wcs = {
		ra_deg: 0, dec_deg: 0,
		crpix1: 1000, crpix2: 1000,
		cd11: 1, cd12: 0, cd21: 0, cd22: 1,
	};
	const pos = skyToPixelFrac(0, 0, wcs, 2000, 2000);
	assert.ok(pos !== null);
	// crpix1=1000 is 0-indexed pixel 999.5? Actually FITS 1-indexed; the
	// fraction at the reference pixel is (crpix1 - 1) / imgW = 999/2000.
	assert.ok(Math.abs(pos.x - 0.4995) < 0.001);
	assert.ok(Math.abs(pos.y - 0.4995) < 0.001);
});

test('#79 regression: buildAnnotations warns on degenerate WCS', () => {
	const degenerate = {
		ra_deg: 100, dec_deg: 0,
		crpix1: 1000, crpix2: 1000,
		cd11: 0, cd12: 0, cd21: 0, cd22: 0,
	};
	const rows = [
		{ name: 'NGC 1', ra_deg: 100, dec_deg: 0, type: 'G', major_axis_arcmin: 5 },
		{ name: 'NGC 2', ra_deg: 101, dec_deg: 0, type: 'G', major_axis_arcmin: 5 },
	];
	// Capture console.warn
	const origWarn = console.warn;
	let warned = '';
	console.warn = (msg) => { warned += String(msg) + '\n'; };
	try {
		const annotations = buildAnnotations(rows, degenerate, 2000, 2000, 5);
		assert.equal(annotations.length, 0);
		assert.match(warned, /degenerate WCS/);
		assert.match(warned, /2 of 2 rows/);
	} finally {
		console.warn = origWarn;
	}
});

// ── plate solutions in XISF files (issue #225) ───────────────────────────────

// Writes a file with the start of a real XISF: signature, header length, header.
// Returns its path. `filler` pads the header, as a long processing history does.
function xisf(t, inner, { filler = 0, geometry = '5752:3676:3' } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xisf-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const header = Buffer.from(`<?xml version="1.0"?><xisf><Image geometry="${geometry}" sampleFormat="Float32">${' '.repeat(filler)}${inner}</Image></xisf>`);
	const start = Buffer.alloc(16);
	start.write('XISF0100', 'latin1');
	start.writeUInt32LE(header.length, 8);
	const file = path.join(dir, 'a.xisf');
	fs.writeFileSync(file, Buffer.concat([start, header, Buffer.from('pixels')]));
	return file;
}
const property = (name, type, values) => {
	const bytes = Buffer.alloc(values.length * 8);
	values.forEach((value, k) => bytes.writeDoubleLE(value, k * 8));
	return `<Property id="PCL:AstrometricSolution:${name}" type="${type}" location="inline:base64">${bytes.toString('base64')}</Property>`;
};
// The numbers in NGC 6914's finished file.
const SKY = [306.1938528847947, 42.44672004798361], MIDDLE = [2875.9459400548994, 1837.9123551308503];
const MATRIX = [0.0004986695853523735, -0.0003585476174210762, 0.0003585471913511201, 0.0004986848783754385];
const pcl = (matrix = MATRIX) => property('ReferenceCelestialCoordinates', 'F64Vector', SKY) + property('ReferenceImageCoordinates', 'F64Vector', MIDDLE) + property('LinearTransformationMatrix', 'F64Matrix', matrix);
const keywords = '<FITSKeyword name="CTYPE1" value="\'RA---TAN\'"/><FITSKeyword name="CRVAL1" value="10"/><FITSKeyword name="CRVAL2" value="20"/><FITSKeyword name="CRPIX1" value="100"/><FITSKeyword name="CRPIX2" value="50"/><FITSKeyword name="CD1_1" value="-0.001"/><FITSKeyword name="CD1_2" value="0"/><FITSKeyword name="CD2_1" value="0"/><FITSKeyword name="CD2_2" value="-0.001"/>';

test('parseXisfWcs reads the solution PixInsight stores as properties', t => {
	const { wcs, reason, size } = parseXisfWcs(xisf(t, keywords + pcl(), { filler: 300000 }));
	assert.equal(reason, null);
	assert.deepEqual(size, { width: 5752, height: 3676 });
	// What the site shows for that picture; an independent ASTAP solve agreed.
	assert.deepEqual(wcsForSite(wcs, 5752, 3676), {
		ra_deg: 306.1938528847947, dec_deg: 42.44672004798361, crpix1: 2876.4459400548994, crpix2: 1838.4123551308503,
		cd11: 0.0004986695853523735, cd12: -0.0003585476174210762, cd21: 0.0003585471913511201, cd22: 0.0004986848783754385,
		img_w: 5752, img_h: 3676, pix_scale_arcsec: 2.211078395581091,
	});
});

test('parseXisfWcs still reads older files, and says what is wrong with others', t => {
	const old = parseXisfWcs(xisf(t, keywords));
	assert.deepEqual([old.wcs.ra_deg, old.wcs.crpix2, old.wcs.cd22, old.reason], [10, 50, -0.001, null]);
	assert.equal(parseXisfWcs(xisf(t, '')).reason, 'no_solution');
	assert.equal(parseXisfWcs(xisf(t, pcl([1, 2, 3]))).reason, 'invalid_wcs');
	assert.equal(parseXisfWcs(xisf(t, pcl([NaN, 0, 0, 1]))).reason, 'invalid_wcs');
	assert.equal(parseXisfWcs(xisf(t, keywords.replace(/<FITSKeyword name="CD1_2"[^>]*>/, '<FITSKeyword name="CD1_2" value="x"/>'))).reason, 'invalid_wcs');
	assert.equal(parseXisfWcs('/nowhere/a.xisf').reason, 'io_error');
	// A second picture in the file, a rejection map for example, has its own.
	const second = parseXisfWcs(xisf(t, `</Image><Image geometry="10:10:1">${pcl()}`));
	assert.deepEqual([second.reason, second.size.width], ['no_solution', 5752]);
	const empty = xisf(t, '');
	const start = fs.readFileSync(empty).subarray(0, 8);
	const header = Buffer.from(`<xisf><Image geometry="4201:3000:1"/><Image geometry="10:10:1">${pcl()}</Image></xisf>`);
	const length = Buffer.alloc(8); length.writeUInt32LE(header.length, 0);
	fs.writeFileSync(empty, Buffer.concat([start, length, header]));
	assert.deepEqual([parseXisfWcs(empty).reason, parseXisfWcs(empty).size.width], ['no_solution', 4201], 'the first one closes itself');
	const withCd = (name, value) => parseXisfWcs(xisf(t, keywords.replace(new RegExp(`(name="${name}" value=")[^"]*`), `$1${value}`)));
	assert.equal(withCd('CD1_1', '-1.0D-03').wcs.cd11, -0.001);
	for (const value of ['2garbage', '', ' ']) assert.equal(withCd('CD1_2', value).reason, 'invalid_wcs', JSON.stringify(value));
});

test('fitWcs: a smaller export shows the same sky at the same place, a crop is refused', t => {
	const { wcs, size } = parseXisfWcs(xisf(t, pcl()));
	assert.deepEqual(fitWcs(wcs, size, 5752, 3676), wcs);
	assert.equal(fitWcs(wcs, null, 5752, 3676), null, 'of unknown size');
	const half = fitWcs(wcs, size, 2400, 1534);
	for (const [ra, dec] of [[306.19, 42.45], [304.5, 41.6], [307.9, 43.2]]) {
		const [a, b] = [skyToPixelFrac(ra, dec, wcs, 5752, 3676), skyToPixelFrac(ra, dec, half, 2400, 1534)];
		// A pixel's middle is half a pixel in, which weighs more in the smaller one.
		assert.ok(Math.abs((a.x + 0.5 / 5752) - (b.x + 0.5 / 2400)) < 1e-9 && Math.abs((a.y + 0.5 / 3676) - (b.y + 0.5 / 1534)) < 1e-9);
	}
	assert.ok(Math.abs(half.pixScaleArcsec * 2400 / (wcs.pixScaleArcsec * 5752) - 1) < 1e-6);
	assert.equal(fitWcs(wcs, size, 3352, 3176), null);
	assert.equal(fitWcs(wcs, size, 5752, 3600), null);
});

test('wcsForSite stores nothing it could not draw with', t => {
	const { wcs } = parseXisfWcs(xisf(t, pcl()));
	assert.equal(wcsForSite(null, 10, 10), null);
	assert.equal(wcsForSite(wcs, null, 10), null);
	assert.equal(wcsForSite({ ...wcs, cd11: 0, cd12: 0 }, 10, 10), null);
});
