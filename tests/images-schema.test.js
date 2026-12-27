/**
 * tests/images-schema.test.js — schema guard for src/_data/images.json, run
 * through the SHARED validator the ingest pipeline uses before writing.
 *
 * Issue #118 (Fix Wave 2 W2/W7): W2 introduces one canonical images.json
 * validator (ingest/lib/validateImages.js) called pre-write in the ingest
 * gallery layer; W7 wires that SAME validator into CI so the checked-in
 * images.json can never drift from the shape the pipeline enforces. Sharing one
 * validator (rather than a second, parallel schema here) means the test and the
 * write path can't disagree — a change to the contract updates both at once.
 *
 * Wave-2 stabilization: the earlier version of this file SKIPPED when the
 * validator module was absent, and asserted nothing but "the real file passes".
 * A no-op validator would sail through that. This version now:
 *   1. HARD-requires the module and asserts its exports exist (no skip — a
 *      revert that deletes/breaks validateImages.js turns this suite RED, not
 *      skipped);
 *   2. adds mutation-style NEGATIVE cases — known-bad objects that assertValidImages
 *      must throw on, each check naming the offending field. A vacuous validator
 *      (always-accept) fails every one of these.
 */

'use strict';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const fs       = require('node:fs');
const path     = require('node:path');

const IMAGES_JSON  = path.join(__dirname, '..', 'src', '_data', 'images.json');

// Hard require: no defensive skip. If the module is missing or fails to load,
// this require throws and the whole suite goes RED — which is exactly what a
// wholesale revert of the W2 validator should do. The seam is not optional.
const validator = require('../ingest/lib/validateImages');
const { fieldOfView } = require('../lib/filters');
const { skyToPixelFrac } = require('../ingest/lib/platesolve');

test('validateImages module exports the shared validator API', () => {
	assert.equal(typeof validator.validateImages, 'function',
		'validateImages(data) must be exported');
	assert.equal(typeof validator.assertValidImages, 'function',
		'assertValidImages(data) must be exported');
	assert.ok(Array.isArray(validator.ANNOTATIONS_STATUS_VALUES),
		'ANNOTATIONS_STATUS_VALUES enum must be exported');
});

test('images.json passes the shared ingest validator', () => {
	const images = JSON.parse(fs.readFileSync(IMAGES_JSON, 'utf8'));
	const { valid, errors } = validator.validateImages(images);
	assert.ok(valid,
		`the checked-in images.json failed the shared validator:\n  ${errors.join('\n  ')}`);
});

// ── plate solutions ───────────────────────────────────────────────────────────
// fieldOfView (lib/filters.js) turns variant.wcs into the size shown on the page.
// An incomplete solution would give NaN there, and one in the wrong unit a size
// thousands of times too large. pix_scale_arcsec states the same pixel size a
// second time, so the two must agree.

/**
 * wcsProblem — what is wrong with a plate solution, or null when it is usable.
 *
 * @param {object} wcs — variant.wcs from images.json; the CD matrix is in degrees
 * @returns {string|null}
 */
function wcsProblem(wcs) {
	const needed = ['cd11', 'cd12', 'cd21', 'cd22', 'img_w', 'img_h', 'pix_scale_arcsec'];
	const missing = needed.filter((key) => !Number.isFinite(wcs[key]));
	if (missing.length) return `not a number: ${missing.join(', ')}`;
	const { deg } = fieldOfView({ wcs });
	const arcsec = (deg * 3600) / Math.max(wcs.img_w, wcs.img_h);
	return Math.abs(arcsec / wcs.pix_scale_arcsec - 1) < 0.01
		? null
		: `the CD matrix gives ${arcsec} arcsec per pixel, pix_scale_arcsec says ${wcs.pix_scale_arcsec}`;
}

test('images.json: every plate solution is complete and in degrees', () => {
	const images = JSON.parse(fs.readFileSync(IMAGES_JSON, 'utf8'));
	const solved = images.flatMap((img) =>
		img.variants.filter((v) => v.wcs).map((v) => ({ slug: img.slug, wcs: v.wcs })));
	assert.ok(solved.length > 0, 'no plate solutions found, so nothing was checked');
	for (const { slug, wcs } of solved) assert.equal(wcsProblem(wcs), null, slug);

	// The check itself must notice both kinds of damage.
	const { wcs } = solved[0];
	assert.match(wcsProblem({ ...wcs, cd21: undefined }), /cd21/);
	const inArcsec = { ...wcs };
	for (const key of ['cd11', 'cd12', 'cd21', 'cd22']) inArcsec[key] *= 3600;
	assert.match(wcsProblem(inArcsec), /arcsec per pixel/);
});

// ── mutation-style negative cases ─────────────────────────────────────────────
// Each starts from a minimally-valid gallery and mutates ONE thing into a known
// bad state, then asserts assertValidImages THROWS with a message naming the
// offending field. A validator stubbed to always-accept fails every assert.throws
// below — that's the point: these de-vacuous the coverage.

/**
 * minimalValid — the smallest images.json array the validator accepts: one
 * target with a slug, a title, and one variant carrying only its required id.
 * Deep-cloned per call so a test can mutate its copy without leaking into the next.
 *
 * @returns {Array} a fresh, valid images array
 */
function minimalValid() {
	return [
		{ slug: 'alpha', title: 'Alpha', variants: [{ id: 'default' }] },
	];
}

test('validator rejects a target missing the required slug', () => {
	const bad = minimalValid();
	delete bad[0].slug;
	assert.throws(() => validator.assertValidImages(bad), /slug/,
		'a target with no slug must be rejected, naming slug');
});

test('validator rejects a target missing the required variants array', () => {
	const bad = minimalValid();
	delete bad[0].variants;
	assert.throws(() => validator.assertValidImages(bad), /variants/,
		'a target with no variants[] must be rejected, naming variants');
});

test('validator checks a plate solution when there is one', () => {
	const wcs = Object.fromEntries(['ra_deg', 'dec_deg', 'crpix1', 'crpix2', 'cd11', 'cd12', 'cd21', 'cd22', 'img_w', 'img_h', 'pix_scale_arcsec'].map(key => [key, 1]));
	const withWcs = value => { const images = minimalValid(); images[0].variants[0].wcs = value; return images; };
	assert.doesNotThrow(() => validator.assertValidImages(withWcs(wcs)));
	assert.doesNotThrow(() => validator.assertValidImages(withWcs(null)), 'not solved');
	for (const bad of [{}, { ...wcs, cd21: undefined }, { ...wcs, ra_deg: NaN }, { ...wcs, img_h: 0 }]) {
		assert.throws(() => validator.assertValidImages(withWcs(bad)), /wcs/);
	}
});

test('validator rejects a variant whose id is the wrong type', () => {
	const bad = minimalValid();
	bad[0].variants[0].id = 42; // must be a non-empty string
	assert.throws(() => validator.assertValidImages(bad), /variant\.id/,
		'a numeric variant.id must be rejected, naming variant.id');
});

test('validator rejects a wrongly-typed optional field (preview_url)', () => {
	const bad = minimalValid();
	bad[0].variants[0].preview_url = 123; // must be string or null when present
	assert.throws(() => validator.assertValidImages(bad), /preview_url/,
		'a numeric preview_url must be rejected, naming preview_url');
});

test('validator rejects a 1200 rendition URL on a sub-1200px source (cross-field)', () => {
	// The whirlpool bug (#135.1) at its data root: preview_1200_url non-null
	// with preview_width <= 1200 means a same-width duplicate file and a lying
	// "1200w" srcset descriptor. The cross-field rule makes both the ingest
	// write gate and CI fail loudly instead of leaning on the template guard.
	const bad = minimalValid();
	bad[0].variants[0].preview_1200_url = '/assets/img/gallery/alpha-preview-1200.webp';
	bad[0].variants[0].preview_width = 803;
	bad[0].variants[0].preview_height = 1072;
	assert.throws(() => validator.assertValidImages(bad), /preview_1200_url.*not > 1200/,
		'a 1200 URL paired with width <= 1200 must be rejected by the cross-field rule');
});

test('validator accepts the consistent pairs the cross-field rule must not over-fire on', () => {
	// Both legitimate states: null URL on a narrow source (whirlpool today),
	// and a real URL on a wide source (every other entry).
	const ok = minimalValid();
	ok[0].variants[0].preview_1200_url = null;
	ok[0].variants[0].preview_width = 803;
	validator.assertValidImages(ok);
	const ok2 = minimalValid();
	ok2[0].variants[0].preview_1200_url = '/assets/img/gallery/alpha-preview-1200.webp';
	ok2[0].variants[0].preview_width = 2400;
	validator.assertValidImages(ok2);
});

test('no picture was finished before its last exposure', () => {
	const images = JSON.parse(fs.readFileSync(IMAGES_JSON, 'utf8'));
	const dated = images.flatMap((t) => t.variants.map((v) => ({ slug: t.slug, ...v }))).filter((v) => v.acquired);
	assert.ok(dated.length > 0, 'at least one picture has an acquired date');
	for (const v of dated) {
		// 2023-18-11 has the right shape and sorts early, but is no day.
		assert.equal(new Date(`${v.acquired}T12:00:00Z`).toJSON()?.slice(0, 10), v.acquired, `${v.slug}: not a real date`);
		assert.ok(v.acquired <= v.date, `${v.slug}: acquired ${v.acquired}, finished ${v.date}`);
	}
});

test('validator rejects an acquired date that is not YYYY-MM-DD', () => {
	const bad = minimalValid();
	bad[0].variants[0].acquired = 'August 5, 2024';
	assert.throws(() => validator.assertValidImages(bad), /acquired/);
	bad[0].variants[0].acquired = '2024-08-05';
	assert.doesNotThrow(() => validator.assertValidImages(bad));
});

test('validator rejects an out-of-enum annotations_status', () => {
	const bad = minimalValid();
	bad[0].variants[0].annotations_status = 'definitely-not-a-status';
	assert.throws(() => validator.assertValidImages(bad), /annotations_status/,
		'an unknown annotations_status must be rejected, naming annotations_status');
});

test('validator rejects duplicate slugs across targets', () => {
	const bad = minimalValid();
	// A second target reusing the first's slug — collides on the generated
	// detail-page URL, which the validator treats as a hard invariant.
	bad.push({ slug: 'alpha', title: 'Alpha II', variants: [{ id: 'default' }] });
	assert.throws(() => validator.assertValidImages(bad), /duplicate slug/,
		'two targets with the same slug must be rejected, naming the duplicate');
});

test('validator accepts the minimal valid shape (guards against always-throw)', () => {
	// Symmetry check: a validator that throws on EVERYTHING would pass all the
	// negative cases above for the wrong reason. Assert the minimal valid array
	// does NOT throw, so the negatives are meaningful.
	assert.doesNotThrow(() => validator.assertValidImages(minimalValid()));
});

/** webpSize — width and height from the first bytes of a WebP file, in either of its two lossy forms. */
function webpSize(file) {
	const b = fs.readFileSync(file);
	const form = b.toString('latin1', 12, 16);
	if (form === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
	assert.equal(form, 'VP8 ', `${file}: a WebP form this test cannot read`);
	return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
}

test('images.json: the stored preview size is the size of the file', () => {
	// The page reserves room from these numbers; a crop changes the file only.
	const variants = JSON.parse(fs.readFileSync(IMAGES_JSON, 'utf8')).filter(i => i.published !== false).flatMap(i => i.variants.flatMap(v => [v, ...(v.revisions || [])])).filter(v => v.preview_width);
	assert.ok(variants.length > 10, `${variants.length} sizes to check`);
	for (const v of variants) {
		assert.deepEqual([v.preview_width, v.preview_height], webpSize(path.join(__dirname, '../src', v.preview_url)), v.preview_url);
		// The plate solution belongs to the same crop: at this width, the same height.
		if (v.wcs) assert.ok(Math.abs(v.wcs.img_h * v.preview_width / v.wcs.img_w - v.preview_height) <= 1, `${v.preview_url}: the plate solution is for a picture of another shape`);
	}
});

test('images.json: labels sit where the tangent-plane projection puts their object', () => {
	// The two stars are at their catalogue positions; the others were recovered from the
	// labels on 2026-12-26 and came out as round catalogue values. Issue #226.
	const images = JSON.parse(fs.readFileSync(IMAGES_JSON, 'utf8'));
	for (const [slug, name, ra, dec] of [
		['pleiades-cluster', '* q Tau', 56.30206, 24.46728], ['pleiades-cluster', 'IC  354', 58.25, 23],
		['flaming-star-nebula', 'LBN 172.07-02.72', 78.5, 34.1], ['rosette-nebula', 'LBN 205.92-01.34', 98.5, 5.7],
		['orion-nebula', '* iot Ori', 83.85826, -5.90990], ['ngc-6914', 'LDN 902', 305.43, 43.33594],
	]) {
		const { wcs, annotations } = images.find(i => i.slug === slug).variants[0];
		const label = annotations.find(a => a.name === name);
		const at = skyToPixelFrac(ra, dec, wcs, wcs.img_w, wcs.img_h);
		assert.ok(Math.hypot(label.x - at.x, label.y - at.y) < 1e-4, `${slug}: ${name}`);
	}
});
