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
 * file name gets a 404 instead, and Cloudflare doesn't keep those. That holds only
 * while the site has a 404.html (src/404.njk): without one, Pages answers unknown
 * names with the home page, which would be kept.
 *
 * To add a stylesheet or script: add it to ASSETS and write {{ assetUrl.<key> }} in
 * the template. Used by src/_data/assetUrl.js (the addresses) and .eleventy.js.
 *
 * Pictures need no list. Templates and images.json name them plainly, and
 * versionImages() replaces the /assets/img/ addresses in a finished page:
 *   /assets/img/gallery/veil-nebula-thumb.webp
 *     →  /assets/immutable/img/gallery/veil-nebula-thumb.88d48bd5.webp
 * They get a folder of their own because src/_headers can tell folders apart, but not
 * hashed names from plain ones. The plain addresses stay, for links from elsewhere
 * and for the Moon and the viewer's buttons, which main.css and detail.js name.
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
	labelPlacesJs: 'assets/js/label-places.js',
	behindJs: 'assets/js/behind.js',
	galleryFilterLogicJs: 'assets/js/gallery-filter-logic.js',
	nowImagingLogicJs: 'assets/js/now-imaging-logic.js',
	nowImagingJs: 'assets/js/now-imaging.js',
	lightLeftLogicJs: 'assets/js/light-left-logic.js',
	lightLeftJs: 'assets/js/light-left.js',
	skyMapLogicJs: 'assets/js/sky-map-logic.js',
	skyMapJs: 'assets/js/sky-map.js',
};

// versionedPath: 'assets/js/detail.js' → 'assets/js/detail.88d48bd5.js'. Throws when
// the file is missing: a page without its stylesheet or a picture must not be
// published. MD5 is enough here; it tells versions apart and protects nothing.
function versionedPath(file) {
	const hash = crypto.createHash('md5').update(fs.readFileSync(path.join(SRC, file))).digest('hex').slice(0, 8);
	const { dir, name, ext } = path.posix.parse(file);
	return `${dir}/${name}.${hash}${ext}`;
}

// assetUrls: template name → address, for the files as they are now.
function assetUrls() {
	return Object.fromEntries(Object.entries(ASSETS).map(([key, file]) => [key, `/${versionedPath(file)}`]));
}

// versionedImage: 'assets/img/moon.webp' → 'assets/immutable/img/moon.88d48bd5.webp'.
function versionedImage(file) {
	return versionedPath(file).replace('assets/', 'assets/immutable/');
}

// versionImages: gives the pictures in a finished page their versioned addresses.
// page: the page's HTML. Returns the new HTML. Full addresses (https://dustin.space/…,
// in link previews and search data) stay plain: other sites keep those for years, and
// a versioned one is gone after the picture is replaced. The (?<![\w.]) skips them.
function versionImages(page) {
	return page.replace(/(?<![\w.])\/assets\/img\/[\w./-]+\.\w+/g, address => `/${versionedImage(address.slice(1))}`);
}

// writeVersionedCopies: puts the files above, and every picture, into the built site
// under their versioned names. outputDir: the folder the site was built into. The plain
// names are there too, from the copy of src/assets.
function writeVersionedCopies(outputDir) {
	const images = fs.readdirSync(path.join(SRC, 'assets/img'), { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile())
		.map(entry => path.relative(SRC, path.join(entry.parentPath, entry.name)));
	const copies = [
		...Object.values(ASSETS).map(file => [file, versionedPath(file)]),
		...images.map(file => [file, versionedImage(file)]),
	];
	for (const [file, name] of copies) {
		const target = path.join(outputDir, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(SRC, file), target);
	}
}

module.exports = { ASSETS, assetUrls, versionImages, writeVersionedCopies };
