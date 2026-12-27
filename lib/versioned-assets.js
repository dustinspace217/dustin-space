/**
 * lib/versioned-assets.js — addresses of static files that change with their content.
 *
 * Cloudflare and browsers keep a stylesheet or script under its address for a year
 * (src/_headers). So the address must change whenever the content does. It carries
 * the first eight characters of the content's MD5 in the FILE NAME:
 *   src/assets/js/detail.js  →  /assets/js/detail.88d48bd5.js
 *
 * Why not in the query (detail.js?v=88d48bd5), as until 2026-12-26: while a new
 * version of the site goes live, a new page can still get its files from the old
 * one for a few seconds. That one ignores the query and answered with the OLD file,
 * which was then kept under the NEW address for a year (issue #229). An unknown
 * file name gets a 404 instead, and Cloudflare doesn't keep those.
 *
 * To add a file: add it to ASSETS and write {{ assetUrl.<key> }} in the template.
 * Used by src/_data/assetUrl.js (the addresses) and .eleventy.js (the copies).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SRC = path.join(__dirname, '..', 'src');

// Template name → path under src/.
const ASSETS = {
	mainCss:  'assets/css/main.css',
	fontsCss: 'assets/fonts/fonts.css',
	galleryJs: 'assets/js/gallery.js',
	detailJs:  'assets/js/detail.js',
	// The pure-logic modules, extracted for unit testing (council W7), load in the
	// browser as separate <script> tags.
	wcsJs: 'assets/js/wcs.js',
	galleryFilterLogicJs: 'assets/js/gallery-filter-logic.js',
	nowImagingLogicJs: 'assets/js/now-imaging-logic.js',
	nowImagingJs: 'assets/js/now-imaging.js',
	lightLeftLogicJs: 'assets/js/light-left-logic.js',
	lightLeftJs: 'assets/js/light-left.js',
	// The two rig photos on My Setup are replaced in place now and then, and
	// /assets/img/* is kept for a day (2026-11-15: old photo under new alt text).
	rigWideImg: 'assets/img/setup/rig-wide.webp',
	rigDetailImg: 'assets/img/setup/rig-detail.webp',
};

// versionedPath: 'assets/js/detail.js' → 'assets/js/detail.88d48bd5.js'. Throws when
// the file is missing: a page without its stylesheet must not be published. MD5 is
// enough here; it tells versions apart and protects nothing.
function versionedPath(file) {
	const hash = crypto.createHash('md5').update(fs.readFileSync(path.join(SRC, file))).digest('hex').slice(0, 8);
	const { dir, name, ext } = path.posix.parse(file);
	return `${dir}/${name}.${hash}${ext}`;
}

// assetUrls: template name → address, for the files as they are now.
function assetUrls() {
	return Object.fromEntries(Object.entries(ASSETS).map(([key, file]) => [key, `/${versionedPath(file)}`]));
}

// writeVersionedCopies: puts each file into the built site under its versioned name.
// outputDir: the folder the site was built into. The files also stay there under
// their plain names, so that a page still open from before keeps working.
function writeVersionedCopies(outputDir) {
	for (const file of Object.values(ASSETS)) {
		const target = path.join(outputDir, versionedPath(file));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(SRC, file), target);
	}
}

module.exports = { ASSETS, assetUrls, writeVersionedCopies };
