/**
 * lib/filters.js — pure functions for Eleventy template filters.
 *
 * Extracted from `.eleventy.js` so they can be unit-tested with `node --test`
 * without spinning up the full Eleventy runtime. `.eleventy.js` requires
 * this module and registers each function via `eleventyConfig.addFilter`.
 *
 * Why a separate file: Eleventy filter callbacks are bound to the runtime's
 * filter context, and reading them out of `.eleventy.js` for testing
 * requires either stubbing the entire `eleventyConfig` API or re-running
 * the config function with a captured-filter shim. Both add fragility
 * proportional to how many filters there are. Separate-module extraction
 * is the boring choice and matches what every other 11ty starter does.
 *
 * NOTE: keep these as pure functions. Don't reach into `this` — Eleventy
 * does provide a `this.ctx` for filter callbacks, but our filters never
 * need it and depending on it would re-couple us to the runtime.
 */

'use strict';

const { pixelFracToSky } = require('../src/assets/js/wcs.js');

/**
 * readableDate — format a date for human display.
 *
 * @param {string | Date} dateInput — "YYYY-MM-DD" string or Date object
 * @returns {string} e.g. "November 14, 2025"
 *
 * Accepts two shapes because Eleventy passes Date objects for collection
 * page dates (e.g. guides listing) but our images.json stores ISO date
 * strings. The string branch parses at noon UTC so a date like
 * "2025-11-14" doesn't roll back to the 13th in negative-offset zones.
 */
function readableDate(dateInput) {
	const date = dateInput instanceof Date
		? dateInput
		: new Date(dateInput + 'T12:00:00Z');
	// Invalid-date guard, mirroring formatExposure's non-finite guard. An
	// unparseable input (undefined, null, a typo like "2025-13-99", a Date
	// built from garbage) yields an Invalid Date whose getTime() is NaN.
	// Return the same "—" em-dash placeholder rather than letting the
	// browser's literal "Invalid Date" string leak into the rendered page.
	if (Number.isNaN(date.getTime())) return '—';
	return date.toLocaleDateString('en-US', {
		year:     'numeric',
		month:    'long',
		day:      'numeric',
		timeZone: 'UTC',
	});
}

/**
 * formatExposure — format an integration time as "Xh Ym".
 *
 * Accepts either a number of minutes, or an array of acquisition filter
 * objects each with a `.minutes` field (sums across the array). Returns
 * "—" for null / 0 / non-finite input — used on solar / lucky-imaging
 * entries where a total integration is meaningless.
 *
 * Defensive guards (issue #85 / copilot-recommendations):
 *   - Negative input: rejected (returns "—"). Negative integration time
 *     is meaningless and the previous code returned "-1h -10m" for -10.
 *   - Non-finite (NaN, Infinity): rejected.
 *   - Non-integer: floored to whole minutes for display.
 *
 * @param {number | Array<{minutes:number}>} input
 * @returns {string}
 */
function formatExposure(input) {
	// Sum an array of filter objects (acquisition rows on the detail page).
	if (Array.isArray(input)) {
		const total = input.reduce(function (sum, f) {
			const m = Number(f && f.minutes);
			return sum + (Number.isFinite(m) && m > 0 ? m : 0);
		}, 0);
		if (total === 0) return '—';
		input = total;
	}
	// Reject zero, null, undefined, NaN, Infinity, negative.
	const n = Number(input);
	if (!Number.isFinite(n) || n <= 0) return '—';
	const total = Math.floor(n);
	const h = Math.floor(total / 60);
	const m = total % 60;
	if (h === 0) return m + 'm';
	if (m === 0) return h + 'h';
	return h + 'h ' + m + 'm';
}

/**
 * dumpSafe — JSON-stringify a value and `<`-escape so it's safe to embed
 * in a `<script type="application/json">` block.
 *
 * Replacing `<` with `\u003c` defeats `</script>` breakout, `<!--`,
 * `<![CDATA[`, and any other `<`-initiated parser state transition.
 * Stronger than the common "just escape `</script>`" pattern.
 *
 * Returns the escaped string. Caller (.eleventy.js) wraps it in an
 * Eleventy SafeString so Nunjucks' autoescape doesn't double-encode.
 *
 * @param {*} value
 * @returns {string}
 */
function dumpSafe(value) {
	return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * fieldOfView — the width and height of an image on the sky, in degrees.
 *
 * A plate-solved image is measured from its own solution (variant.wcs). The
 * stored sky.fov_* values are used only when there is no solution: several of
 * them did not match the image they describe (2026-12-24).
 *
 * @param {object} variant — one entry of an image's variants[] in images.json
 * @returns {{w: number|null, h: number|null, deg: number|null} | null}
 *          deg is the longer side; the result is null when the variant
 *          has neither a solution nor sky data
 */
function fieldOfView(variant) {
	const { wcs, sky } = variant || {};
	if (wcs) {
		// The CD matrix turns pixels into degrees on the sky, rotation included;
		// the square root of its determinant is the size of one pixel in degrees.
		// Not rounded here: fovArcmin rounds once, for display.
		const pixel = Math.sqrt(Math.abs(wcs.cd11 * wcs.cd22 - wcs.cd12 * wcs.cd21));
		const w = wcs.img_w * pixel;
		const h = wcs.img_h * pixel;
		return { w, h, deg: Math.max(w, h) };
	}
	return sky ? { w: sky.fov_w, h: sky.fov_h, deg: sky.fov_deg } : null;
}

/**
 * viewerData — what the page script (detail.js) needs to know about a picture, for the
 * <script id="image-data"> block on its page. Names change from the snake_case of
 * images.json to the camelCase of the script; a missing address, sky or solution
 * becomes null. Annotations and revisions are passed on as they are.
 *
 * @param {object} image — one picture from images.json
 * @param {object} [behind] — its entry in behind.json: the galaxies behind it
 * @returns {{variants: object[]}} one entry per variant; detail.js finds the active one
 *          by its id (the data-variant attribute of the zoom button)
 */
function viewerData(image, behind) {
	return { variants: image.variants.map(variant => {
		const { sky, wcs } = variant;
		const fov = fieldOfView(variant);
		return {
			id: variant.id,
			dziUrl: variant.dzi_url ?? null,
			annotatedDziUrl: variant.annotated_dzi_url ?? null,
			annotations: variant.annotations || [],
			// The sky atlas, and the coordinates of a picture without a plate solution.
			sky: sky && sky.aladin_target ? {
				containerId: `aladin-${variant.id}`,
				aladinTarget: sky.aladin_target,
				fovDeg: fov.deg,
				raDeg: sky.ra_deg,
				decDeg: sky.dec_deg,
				fovW: fov.w,
				fovH: fov.h,
			} : null,
			// The plate solution, in pixels of the picture that was solved (imgW, imgH),
			// for the sky grid and the coordinates under the pointer. See wcs.js.
			wcs: wcs ? {
				raDeg: wcs.ra_deg, decDeg: wcs.dec_deg, crpix1: wcs.crpix1, crpix2: wcs.crpix2,
				cd11: wcs.cd11, cd12: wcs.cd12, cd21: wcs.cd21, cd22: wcs.cd22,
				imgW: wcs.img_w, imgH: wcs.img_h,
			} : null,
			revisions: variant.revisions || [],
			// For the variant with the deep zoom that behind.json was made from.
			behind: behind && variant.dzi_url && variant.dzi_url.endsWith(`/${behind.picture}`) ? behind : null,
		};
	}) };
}

/**
 * skyPlace — where a picture lies on the sky, for "Where This Light Comes From".
 *
 * @param {object} image — one picture from images.json
 * @param {Object<string, {order: number, gamma: number, brightness: number}>} skyTiles —
 *        the deep zooms that have sky tiles: the finest order of each set, and how to
 *        make the sky of the survey as bright as the picture's (skyTiles.json)
 * @returns {{ra: number, dec: number, w: number, h: number, right: number[], top: number[], order: number, gamma: number, brightness: number, tiles: string|null, thumbnail: string} | null}
 *          center and size in degrees, the finest order of the tiles and their
 *          address; right and top are the middles of these edges, as [ra, dec], so the
 *          map can draw it at its true size, angle and side; null for a picture without
 *          a plate solution
 */
function skyPlace(image, skyTiles) {
	const variant = image.variants.find(v => v.primary) || image.variants[0];
	const { wcs, dzi_url: dziUrl } = variant;
	if (!wcs) return null;
	const { w, h } = fieldOfView(variant);
	const name = dziUrl && dziUrl.match(/([^/]+)\.dzi$/)[1];
	const set = skyTiles[name];
	const solution = viewerData({ variants: [variant] }).variants[0].wcs;
	const round = n => Number(n.toFixed(5));
	const at = (x, y) => { const p = pixelFracToSky(x, y, solution); return [round((p.ra + 360) % 360), round(p.dec)]; };
	const [ra, dec] = at(0.5, 0.5);
	return {
		ra, dec, w: round(w), h: round(h), right: at(1, 0.5), top: at(0.5, 0),
		...(set || { order: 0, gamma: 0, brightness: 0 }),
		tiles: set ? `https://tiles.dustin.space/sky/soft/${name}` : null,
		thumbnail: variant.thumbnail,
	};
}

module.exports = { readableDate, formatExposure, dumpSafe, fieldOfView, viewerData, skyPlace };
