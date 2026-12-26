/**
 * Cache-busting content hashes for static assets.
 *
 * Why: Cloudflare's edge cache and browsers cache CSS/JS by URL. When we
 * deploy a new version of main.css to the same URL, edge POPs that
 * already have the old version cached keep serving it until their cache
 * expires — leading to inconsistent state where reloading hits different
 * versions depending on which POP responds. Browser caches behave the
 * same way at the user level.
 *
 * Fix: hash each cache-able asset's CONTENT and append the hash as a
 * `?v=` query string in the link/script tag (see base.njk). When the
 * file content changes, the hash changes, the URL changes, and every
 * cache layer treats it as a new resource → guaranteed fresh fetch.
 * When the file is unchanged, the hash is identical, so caches stay
 * warm and there's no waste.
 *
 * Eleventy data files run at build time and the result is shared across
 * all pages in a build. So a single content hash is computed once per
 * build, embedded in every page's <link> tag.
 *
 * To add a new asset to the hash list: add a key here pointing to the
 * source-relative path, then reference `{{ assetHash.<key> }}` wherever
 * you build the URL. See the existing entries below.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Compute first 8 chars of an MD5 hash of the file's contents.
// 8 hex chars = ~4 billion possibilities, far more than enough to
// distinguish builds. MD5 is fine for cache busting (no security role).
function hashOf(relativePath) {
	const fullPath = path.join(__dirname, '..', relativePath);
	try {
		const content = fs.readFileSync(fullPath);
		return crypto.createHash('md5').update(content).digest('hex').slice(0, 8);
	} catch (err) {
		// File missing during a partial build / typo in the path.
		// Returning a dev-marker is better than crashing the build —
		// the link still works (just no cache-bust), and the value is
		// obvious in DevTools when something's wrong.
		console.warn('[assetHash] Could not read', relativePath, '—', err.message);
		return 'missing';
	}
}

module.exports = {
	mainCss: hashOf('assets/css/main.css'),
	fontsCss: hashOf('assets/fonts/fonts.css'),
	galleryJs: hashOf('assets/js/gallery.js'),
	// detail.js was previously served with no ?v= while sitting under the
	// 1-year immutable /assets/js/* cache rule — a stale-JS trap after any
	// edit. Versioning it closes that gap (council W1, 2026-07-12).
	detailJs: hashOf('assets/js/detail.js'),
	// wcs.js and gallery-filter-logic.js are the pure-logic modules extracted
	// for unit testing (council W7). They load in the browser as separate
	// <script> tags, so they need the same content-hash cache-busting.
	// hashOf() returns 'missing' (not a crash) if a file isn't present yet
	// during a partial build — see the catch above.
	wcsJs: hashOf('assets/js/wcs.js'),
	galleryFilterLogicJs: hashOf('assets/js/gallery-filter-logic.js'),
	// Currently-imaging card (spec 2026-09-01): pure logic + DOM wiring, both
	// gated on `homePage` front matter, both under the immutable /assets/js/* rule.
	nowImagingLogicJs: hashOf('assets/js/now-imaging-logic.js'),
	nowImagingJs: hashOf('assets/js/now-imaging.js'),
	// "When This Light Left": pure logic + the counter, gated on `lightLeftPage`.
	lightLeftLogicJs: hashOf('assets/js/light-left-logic.js'),
	lightLeftJs: hashOf('assets/js/light-left.js'),
	// The two rig photos on My Setup keep fixed file names, and /assets/img/* is
	// cached for 24 h. Replacing them in place (2026-11-15) left the edge serving
	// the old patio photo under the new alt text, so they are versioned too.
	rigWideImg: hashOf('assets/img/setup/rig-wide.webp'),
	rigDetailImg: hashOf('assets/img/setup/rig-detail.webp'),
};
