/**
 * tests/build-smoke.test.js — end-to-end build smoke test for the Eleventy site.
 *
 * Issue #96: the unit tests pin individual functions and data shapes, but
 * nothing exercised the actual build. This runs `@11ty/eleventy` into the
 * default _site/ and asserts the things that have silently broken before
 * (numbered 1-6 in the test body; the list below covers the original three):
 *   1. the homepage renders with the hero wordmark (<h1 class="hero-logo">,
 *      added this session) — catches a broken index template or missing partial;
 *   2. the projects page renders one <article> per project of Dustin's plus the newest
 *      three LLM Corner pieces, and /corner/ renders every Corner piece
 *      (count DERIVED from the data, never hardcoded) — catches a template that
 *      drops or duplicates rows when the data grows;
 *   3. the projects page does NOT pull in gallery.js — that script is gated on
 *      `galleryPage` front matter and must stay off non-gallery pages (keeps
 *      them lean; a stray include would mean the gate regressed).
 *
 * This is an integration test: it shells out to a real build, so it's slower
 * than the unit suite and can be skipped with SKIP_BUILD_TESTS=1 (e.g. during
 * fast inner-loop test runs where the build was already verified).
 */

'use strict';

const { test }    = require('node:test');
const assert      = require('node:assert/strict');
const fs          = require('node:fs');
const os          = require('node:os');
const path        = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto      = require('node:crypto');
const { readableDate, viewerData } = require('../lib/filters');
const { ASSETS } = require('../lib/versioned-assets');

const REPO_ROOT     = path.join(__dirname, '..');
const PROJECTS_JSON = path.join(REPO_ROOT, 'src', '_data', 'projects.json');

// Skip switch for fast inner-loop runs. node:test's `skip` option takes a
// string reason (shown in output) or false to run.
const skipReason = process.env.SKIP_BUILD_TESTS === '1' ? 'SKIP_BUILD_TESTS=1' : false;

/**
 * Is `bounded-run` on PATH? Locally the build is wrapped in it (a systemd
 * --user resource-capping scope); in CI it doesn't exist and we call npx
 * directly. Scans PATH for an executable named bounded-run.
 */
function hasBoundedRun() {
	const dirs = (process.env.PATH || '').split(path.delimiter);
	return dirs.some(dir => {
		try {
			fs.accessSync(path.join(dir, 'bounded-run'), fs.constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

/**
 * Are we ALREADY inside a bounded-run scope? bounded-run runs its command in a
 * transient systemd scope whose cgroup leaf looks like `run-p<pid>-i<inv>.scope`.
 * When this whole test suite is launched via `bounded-run npm test`, wrapping
 * the build in a SECOND bounded-run nests scopes and fails on a unit-name
 * collision — so if we detect we're already scoped, we skip the wrapper (the
 * outer scope's caps already apply). Reads the cgroup on Linux; anything else
 * (missing /proc, non-Linux CI) counts as not-scoped.
 */
function insideBoundedScope() {
	try {
		const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8');
		return /\/run-p\d+-i\d+\.scope\s*$/m.test(cgroup);
	} catch {
		return false;
	}
}

test('build smoke: eleventy build produces expected pages', { skip: skipReason, timeout: 180000 }, () => {
	// Build into a UNIQUE temp output dir rather than the repo's default _site/.
	// Why: a concurrent `npm start`/dev build, another test, or a parallel CI
	// job could otherwise read a half-written or stale _site/ — and the smoke
	// test would clobber the developer's live dev output. A per-run mkdtemp dir
	// isolates this build completely; the finally block removes it.
	const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dustin-site-'));
	try {
		// Decide how to invoke the build. Use bounded-run only when it exists AND we
		// aren't already inside one — otherwise a bare npx (CI, or the nested case).
		// `--output <dir>` points eleventy at the isolated temp dir.
		const useBounded = hasBoundedRun() && !insideBoundedScope();
		const cmd  = useBounded ? 'bounded-run' : 'npx';
		const eleventyArgs = ['@11ty/eleventy', '--output', siteDir];
		const args = useBounded ? ['npx', ...eleventyArgs] : eleventyArgs;

		// Run synchronously from the repo root so eleventy finds .eleventy.js and
		// src/. Generous timeout tolerates a cold first build.
		const result = spawnSync(cmd, args, {
			cwd: REPO_ROOT,
			timeout: 120000,
			encoding: 'utf8',
		});

		assert.equal(result.error, undefined,
			`build failed to spawn (${cmd}): ${result.error && result.error.message}`);
		assert.equal(result.status, 0,
			`eleventy build exited ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);

		// 1. Homepage renders with the hero wordmark.
		const indexPath = path.join(siteDir, 'index.html');
		assert.ok(fs.existsSync(indexPath), 'index.html was not generated');
		const indexHtml = fs.readFileSync(indexPath, 'utf8');
		assert.ok(indexHtml.includes('<h1 class="hero-logo"'),
			'index.html is missing the <h1 class="hero-logo"> hero wordmark');
		const homeHead = indexHtml.match(/<head>([\s\S]*?)<\/head>/)[1];
		assert.equal((homeHead.match(/<link rel="preload" as="image"/g) || []).length, 2,
			'both responsive homepage preloads must be inside the actual head');

		// 2. Projects page: Dustin's projects plus the newest three Corner pieces; all pieces on /corner/.
		//    Count is derived from the data, so adding a project keeps this honest.
		//    The regex requires a tag-terminating char after "article" (`<article>`,
		//    `<article class=…`, `<article/>`) so a hypothetical custom element like
		//    `<article-card>` can't inflate the count.
		const projects = JSON.parse(fs.readFileSync(PROJECTS_JSON, 'utf8'));
		const projectsPath = path.join(siteDir, 'projects', 'index.html');
		assert.ok(fs.existsSync(projectsPath), 'projects/index.html was not generated');
		const projectsHtml = fs.readFileSync(projectsPath, 'utf8');
		const articleCount = (projectsHtml.match(/<article[\s/>]/g) || []).length;
		// Every top-level page in the sitemap must be allowed by robots.txt: a page listed in one and
		// blocked by the other is never read (When This Light Left was, until 2026-12-27).
		const allowed = fs.readFileSync(path.join(siteDir, 'robots.txt'), 'utf8').match(/^Allow: .*$/gm).map((l) => l.slice(7));
		const sitemapPages = [...fs.readFileSync(path.join(siteDir, 'sitemap.xml'), 'utf8').matchAll(/<loc>https?:\/\/[^/]+(\/[^/<]+\/)<\/loc>/g)].map((m) => m[1]);
		assert.ok(sitemapPages.length >= 4, `only ${sitemapPages.length} top-level pages found in the sitemap`);
		assert.deepEqual(sitemapPages.filter((page) => !allowed.includes(page)), [], 'in the sitemap but not allowed by robots.txt');
		const pieces = projects.filter((p) => p.claudeDriven);
		assert.equal(articleCount, projects.length - pieces.length + 3,
			`projects page has ${articleCount} <article>s, expected ${projects.length - pieces.length} projects and 3 Corner cards`);
		const cornerHtml = fs.readFileSync(path.join(siteDir, 'corner', 'index.html'), 'utf8');
		const cardLinks = (html) => [...html.matchAll(/corner-card-name"><a href="([^"]+)"/g)].map((m) => m[1]);
		const cornerLinks = cardLinks(cornerHtml);
		assert.deepEqual(cardLinks(projectsHtml), cornerLinks.slice(0, 3), '/projects/ must show the first three pieces');
		// Every card carries its own words; an empty paragraph means a renamed field.
		assert.equal((cornerHtml.match(/class="corner-card-(?:summary|model)">[^<\s]/g) || []).length, pieces.length * 2, 'a card is missing its summary or model');
		assert.deepEqual(cornerLinks, pieces.map((p) => p.links[0].url), '/corner/ must link every piece once, in file order');
		assert.ok(projectsHtml.includes(`<a href="/corner/">See all ${pieces.length} pieces`), 'the link to /corner/ must give the real count');

		// 3. Projects page must not pull in the gallery.js SCRIPT (gated on galleryPage
		//    front matter). Match the <script src="…gallery.js…"> tag, not the bare
		//    string — the base layout carries an HTML comment that names gallery.js in
		//    prose, and that comment is expected output, not a regression.
		assert.ok(!/src="[^"]*\/gallery\./.test(projectsHtml),
			'projects/index.html unexpectedly includes the gallery.js script tag — the galleryPage gate regressed');

		// 4. See Also coverage, DERIVED from the data through the real
		//    relatedImages function (QA 2026-08-06, Discussion #145, TA-2d/TA-5).
		//    Why derived: the section is conditionally rendered, so a broken
		//    pool reference that made relatedImages return [] everywhere would
		//    just make the feature vanish — indistinguishable from the
		//    legitimate empty state (the Veil page) without an expectation
		//    computed from images.json. Using the real function means this
		//    catches TEMPLATE-side breakage (guard, include, stash/restore);
		//    the algorithm itself is pinned by tests/see-also.test.js.
		const imagesData = JSON.parse(fs.readFileSync(
			path.join(REPO_ROOT, 'src', '_data', 'images.json'), 'utf8'));
		// Replicates src/_data/publishedImages.js: only explicit false is a draft.
		const published = imagesData.filter(img => img.published !== false);
		const relatedImages = require(path.join(
			REPO_ROOT, 'src', 'gallery', 'gallery.11tydata.js'))
			.eleventyComputed.relatedImages;

		// NOTE deliberately absent: an alias-restore assertion. A drafted check
		// ("lightbox aria-label below the strip carries the page's own title")
		// was red-green tested by deleting the restore lines — and it PASSED,
		// i.e. it was vacuous: `image` is a pagination CONTEXT variable that
		// cannot leak (probe-verified), and the genuinely leakable `pv` only
		// surfaces on a strip+no-DZI page, which no current data produces. A
		// build assertion cannot exercise that path; the mechanism note lives
		// in image.njk's see-also comment.
		for (const img of published) {
			const pagePath = path.join(siteDir, 'gallery', img.slug, 'index.html');
			assert.ok(fs.existsSync(pagePath), `gallery/${img.slug}/ was not generated`);
			const html = fs.readFileSync(pagePath, 'utf8');
			const head = html.match(/<head>([\s\S]*?)<\/head>/)[1];
			const preload = head.match(/<link rel="preload" as="image"[^>]*>/);
			assert.ok(preload, `gallery/${img.slug}/: hero preload is missing from the head`);
			const heroSource = preload[0].match(/ href="([^"]+)"/)[1];
			const hero = [...html.matchAll(/<img\s[^>]*>/g)]
				.find(match => match[0].includes(`src="${heroSource}"`) && match[0].includes('fetchpriority="high"'));
			assert.ok(hero, `gallery/${img.slug}/: preload must point to the actual hero image`);
			assert.equal(preload[0].match(/ imagesrcset="([^"]+)"/)?.[1],
				hero[0].match(/\ssrcset="([^"]+)"/)?.[1],
				`gallery/${img.slug}/: preload and hero must choose from identical renditions`);
			assert.equal(preload[0].match(/ imagesizes="([^"]+)"/)?.[1],
				hero[0].match(/\ssizes="([^"]+)"/)?.[1],
				`gallery/${img.slug}/: preload and hero must use the same viewport sizing`);

			// Hero srcset iff the data warrants it (QA 2026-08-06, issue #135.1):
			// a page ships a responsive hero exactly when its primary variant has
			// a real 1200 rendition AND a known width > 1200 — otherwise the
			// template must fall back to single-source (a "1200w" descriptor on a
			// narrower file inverts browser density selection; the whirlpool bug).
			// Keyed on `imagesrcset=` (the hero preload link) rather than bare
			// `srcset=`: it's emitted by exactly one line in the codebase and
			// mirrors the <img> srcset by construction, so this stays immune to
			// srcset ever being added to the shared gallery-card thumbs.
			const hpv = img.variants.find(v => v.primary) || img.variants[0];
			const wantSrcset = Boolean(hpv.preview_1200_url
				&& typeof hpv.preview_width === 'number' && hpv.preview_width > 1200);
			assert.equal(html.includes('imagesrcset='), wantSrcset,
				`gallery/${img.slug}/: hero imagesrcset presence (${html.includes('imagesrcset=')}) `
				+ `doesn't match the data (preview_1200_url=${hpv.preview_1200_url}, `
				+ `preview_width=${hpv.preview_width}) — either the template guard or the `
				+ `rendition data regressed`);

			// OpenSeadragon is lazy-loaded (council D5, issue #125, landed
			// 2026-09-20): a page with tiles carries the inert #osd-loader JSON
			// (pinned URL + SRI hash for detail.js to inject on zoom intent) and
			// must NOT carry an eager <script src=…openseadragon…> tag; a page
			// without tiles carries neither. The SRI check is what keeps the
			// CDN-compromise protection when the tag moved into JS, so the hash
			// must be present, not just the URL.
			//    Dormancy note (QA 2026-09-20, TA-4): every currently published image
			//    has a DZI (the only dzi_url:null variants belong to unpublished
			//    entries), so the hasDzi === false arm of this iff is untested by
			//    construction until a no-tiles page is published. The loader block
			//    sits right at the {% if variantsWithDzi %} boundary in image.njk; a
			//    move below the endif would not be caught here today.
			const hasDzi = img.variants.some(v => v.dzi_url);
			// Matched on the id only: attribute order is a template style choice
			// (#image-data spells it the other way round) and must not fail this.
			const loader = html.match(/<script[^>]*id="osd-loader"[^>]*>([\s\S]*?)<\/script>/);
			assert.equal(Boolean(loader), hasDzi,
				`gallery/${img.slug}/: #osd-loader presence (${Boolean(loader)}) must match hasDzi (${hasDzi})`);
			if (loader) {
				// The block is only inert because of its type: a plain <script>
				// with this body would be parsed as JavaScript (ST-9c).
				assert.match(loader[0], /^<script[^>]*type="application\/json"/,
					`gallery/${img.slug}/: #osd-loader must be type="application/json"`);
				const cfg = JSON.parse(loader[1]);
				// Whole URL, not a prefix: detail.js refuses anything else, so a
				// template edit that drifts from this shape kills the viewer on
				// every page while a prefix check here stays green (SR-5/ST-5).
				assert.equal(cfg.src,
					'https://cdn.jsdelivr.net/npm/openseadragon@6.0.2/build/openseadragon/openseadragon.min.js',
					`gallery/${img.slug}/: #osd-loader src is not the pinned 6.0.2 CDN URL`);
				assert.match(cfg.integrity, /^sha384-[A-Za-z0-9+/]{64}$/,
					`gallery/${img.slug}/: #osd-loader integrity is not a sha384 SRI hash`);
			}
			//    Also refuses <link rel="preload"|"modulepreload" href=…openseadragon…>:
			//    a preload re-adds the eager download D5 removed (TA-3). The JSON
			//    loader block has neither src nor href, so it passes.
			assert.ok(!/<(?:script|link)[^>]*(?:src|href)=["'][^"']*openseadragon/.test(html),
				`gallery/${img.slug}/: an eager OpenSeadragon <script src>/<link href> is back — D5 lazy-load regressed`);

			// The viewer's data arrives whole. Check 7 covers the hashes in its picture names.
			const data = html.match(/<script id="image-data" type="application\/json">([\s\S]*?)<\/script>/)[1];
			assert.deepEqual(JSON.parse(data.replace(/\/immutable(\/img\/[^"]+)\.[0-9a-f]{8}(\.\w+")/g, '$1$2')),
				JSON.parse(JSON.stringify(viewerData(img, require('../src/_data/behind.json')[img.slug]))), `gallery/${img.slug}/: #image-data`);

			// The structured data parses, and names whoever took the exposures when
			// that was not Dustin.
			const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
			assert.equal(ld.contributor && ld.contributor.name, img.data_credit,
				`gallery/${img.slug}/: contributor in the structured data`);
			for (const url of [ld.contentUrl, ld.thumbnailUrl]) assert.match(url, /^https:\/\/dustin\.space\/assets\/img\//, `gallery/${img.slug}/: search engines keep this address`);

			// The page shows the last night of exposures when it is known, and the
			// finish date otherwise. The structured data carries both.
			assert.equal(ld.datePublished, hpv.date, `gallery/${img.slug}/: datePublished`);
			assert.equal(ld.dateCreated, hpv.acquired, `gallery/${img.slug}/: dateCreated`);
			if (img.variants.length === 1) {
				const shown = html.match(/class="image-date">\s*([^<\n]*?)\s*[<\n]/)[1];
				const want = hpv.acquired ? `Acquired ${readableDate(hpv.acquired)}` : readableDate(hpv.date);
				assert.ok(shown.startsWith(want), `gallery/${img.slug}/: shows "${shown}", expected "${want}"`);
			}

			// A picture with a plate solution shows its field of view, with or without
			// exposure rows. (Every published picture has rows since 2026-12-26, so
			// "without" is no longer exercised here.) Multi-variant pages show it
			// elsewhere, so only single-variant pages are checked.
			if (img.variants.length === 1 && hpv.wcs) {
				assert.match(html, /class="stat-value">\d+&#39; × \d+&#39;<\/span>\s*<span class="stat-label">Field of View/,
					`gallery/${img.slug}/: solved picture without a field of view`);
			}

			const expectCards = relatedImages(
				{ image: img, publishedImages: published }).length;
			const sectionCount = (html.match(/class="see-also"/g) || []).length;
			assert.equal(sectionCount, expectCards > 0 ? 1 : 0,
				`gallery/${img.slug}/: ${sectionCount} see-also sections rendered, `
				+ `but relatedImages yields ${expectCards} cards`);
			if (expectCards === 0) continue;

			// Section integrity on every page that has one: the labelling id
			// exists exactly once, and every card thumb carries a non-empty alt
			// (the section reuses the shared card partial — an alt regression
			// there would surface here).
			assert.equal((html.match(/id="see-also-heading"/g) || []).length, 1,
				`gallery/${img.slug}/: see-also-heading id count != 1`);
			const section = html.slice(html.indexOf('class="see-also"'),
				html.indexOf('class="comments-section"'));
			assert.ok(!/<img(?![^>]*alt="[^"]+")/.test(section),
				`gallery/${img.slug}/: a see-also thumb is missing a non-empty alt`);
		}

		// The gallery is ordered by finish date, newest first, whatever the pages
		// show. Dates are compared, not slugs: two pictures share a finish date.
		const listing = fs.readFileSync(path.join(siteDir, 'gallery', 'index.html'), 'utf8');
		const listed = [...listing.matchAll(/href="\/gallery\/([^"/]+)\/" class="gallery-card"/g)]
			.map((m) => published.find((t) => t.slug === m[1]).variants[0].date);
		assert.equal(listed.length, published.length, 'gallery/: one card per published picture');
		assert.deepEqual(listed, [...listed].sort().reverse(), 'gallery/: cards are not in finish-date order');

		// "When This Light Left" shows every published picture once, nearest first.
		const light = fs.readFileSync(path.join(siteDir, 'when-this-light-left', 'index.html'), 'utf8');
		for (const t of published) assert.ok(t.distance_ly > 0, `${t.slug}: add distance_ly and distance_display in images.json`);
		const far = published.filter((t) => t.distance_ly >= 1).sort((x, y) => x.distance_ly - y.distance_ly);
		const sections = light.split('<section class="ll-stop"').slice(1);
		assert.deepEqual(sections.map((s) => s.match(/<h2><a href="\/gallery\/([^"/]+)\/">/)[1]), far.map((t) => t.slug),
			'when-this-light-left/: pictures missing or out of order');
		const lightWords = require('../src/_data/lightLeft.json');
		far.forEach((t, k) => {
			const v = t.variants.find((x) => x.primary) || t.variants[0], w = lightWords[t.slug];
			assert.ok(sections[k].includes(`arrived in ${(v.acquired || v.date).slice(0, 4)}.`), `when-this-light-left/: ${t.slug}: year of arrival`);
			const src = sections[k].match(/<img src="([^"]+)" alt="[^"]+"/);
			assert.ok(src && fs.existsSync(path.join(siteDir, src[1])), `when-this-light-left/: ${t.slug}: its picture`);
			if (w) assert.ok(sections[k].includes(`<p>${w.earth}</p>`) && sections[k].includes(`<p>${w.sky}</p>`), `when-this-light-left/: ${t.slug}: its words (in lightLeft.json write ’, not ')`);
		});

		// "Where This Light Comes From" lists every published picture that has a plate
		// solution, as a link that works without its script.
		const sky = fs.readFileSync(path.join(siteDir, 'where-this-light-comes-from', 'index.html'), 'utf8');
		const onMap = [...sky.matchAll(/<a href="\/gallery\/([^"/]+)\/" data-slug="([^"]+)" data-ra="([\d.]+)" data-dec="(-?[\d.]+)"/g)];
		assert.deepEqual(onMap.map((m) => m[1]).sort(), published.filter((t) => t.variants.some((v) => v.wcs)).map((t) => t.slug).sort(),
			'where-this-light-comes-from/: pictures missing');
		for (const t of published) {
			const page = fs.readFileSync(path.join(siteDir, 'gallery', t.slug, 'index.html'), 'utf8');
			assert.equal(page.includes(`href="/where-this-light-comes-from/#${t.slug}"`), onMap.some((m) => m[1] === t.slug), `gallery/${t.slug}/: its link to the map`);
		}
		assert.ok(onMap.every((m) => m[1] === m[2]), 'where-this-light-comes-from/: a link and its data-slug differ');

		// 5. Currently-imaging section ships on the homepage, HIDDEN, with its
		//    dialog — and does NOT appear on the projects page (spec §6.1). The
		//    `hidden` attribute is the no-JS/no-status contract: if a future edit
		//    drops it, the empty card would render on every visit.
		assert.match(indexHtml, /<section class="now-imaging" id="now-imaging" hidden/,
			'index.html is missing the hidden now-imaging section');
		assert.ok(indexHtml.includes('<dialog class="now-dialog" id="now-dialog"'),
			'index.html is missing the What\'s-this dialog');
		assert.ok(!projectsHtml.includes('id="now-imaging"'),
			'projects page unexpectedly carries the now-imaging section');

		assert.ok(/src="[^"]*now-imaging-logic\.[0-9a-f]{8}\.js"/.test(indexHtml) && /src="[^"]*now-imaging\.[0-9a-f]{8}\.js"/.test(indexHtml),
			'index.html must include both now-imaging scripts');
		assert.ok(!/src="[^"]*now-imaging\./.test(projectsHtml),
			'projects page unexpectedly includes now-imaging.js — the homePage gate regressed');

		// 6. Every stylesheet and script a page links from /assets/ is there, under a
		//    name that carries its content's hash. Cloudflare keeps these for a year,
		//    so a plain name would go stale, and so would a version in the query (#229).
		//    Not seen here: files that scripts load themselves (Aladin, whose name
		//    carries its version).
		assert.ok(fs.existsSync(path.join(siteDir, '404.html')),
			'without a 404 page, Cloudflare answers an unknown file name with the home page and keeps that for a year');
		const linked = new Set(fs.readdirSync(siteDir, { recursive: true }).filter(name => name.endsWith('.html'))
			.flatMap(name => [...fs.readFileSync(path.join(siteDir, name), 'utf8').matchAll(/(?:src|href)="(\/assets\/[^"]+?\.(?:css|js)[^"]*)"/g)].map(m => m[1])));
		assert.equal(linked.size, Object.keys(ASSETS).length, [...linked].join('\n'));
		for (const url of linked) {
			const [, hash] = url.match(/\.([0-9a-f]{8})\.\w+$/) || [];
			assert.ok(hash, `${url} has no content hash in its name`);
			const content = fs.readFileSync(path.join(siteDir, url));
			assert.equal(crypto.createHash('md5').update(content).digest('hex').slice(0, 8), hash, `${url} holds other content`);
		}

		// 7. The same for pictures: every one a page shows has its content's hash in its
		// name (issue #123), and full addresses, which other sites keep, are plain names.
		// Not seen here: the Moon and the viewer's buttons, named by main.css and detail.js.
		const own = new Set(), full = new Set();
		for (const name of fs.readdirSync(siteDir, { recursive: true }).filter(name => name.endsWith('.html'))) {
			for (const [, site, url] of fs.readFileSync(path.join(siteDir, name), 'utf8').matchAll(/(https:\/\/dustin\.space)?(\/assets\/(?:immutable\/)?img\/[^\s"'<>)&,]+)/g)) (site ? full : own).add(url);
		}
		assert.ok(own.size > 40 && full.size > 10, `${own.size} pictures and ${full.size} full addresses found`);
		for (const url of own) {
			const [, hash] = url.match(/^\/assets\/immutable\/img\/.+\.([0-9a-f]{8})\.\w+$/) || [];
			assert.ok(hash, `${url} has no content hash in its name`);
			const content = fs.readFileSync(path.join(siteDir, url));
			assert.equal(crypto.createHash('md5').update(content).digest('hex').slice(0, 8), hash, `${url} holds other content`);
		}
		for (const url of full) {
			assert.ok(!url.includes('/immutable/'), `${url} is gone once the picture is replaced`);
			assert.ok(fs.existsSync(path.join(siteDir, url)), `${url} does not exist`);
		}
	} finally {
		// Always remove the isolated build output, even on assertion failure.
		fs.rmSync(siteDir, { recursive: true, force: true });
	}
});

test('build smoke: a picture without deep-zoom tiles shows its preview', { skip: skipReason, timeout: 180000 }, () => {
	// No published picture is like this, so the site is built from a copy in which
	// one is (issue #220). Its own folder, because the data file must differ.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dustin-no-tiles-'));
	try {
		for (const name of ['.eleventy.js', 'package.json', 'lib', 'src']) fs.cpSync(path.join(REPO_ROOT, name), path.join(root, name), { recursive: true });
		fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const file = path.join(root, 'src/_data/images.json');
		const images = JSON.parse(fs.readFileSync(file, 'utf8'));
		const image = images.find(i => i.published !== false && i.variants.length === 1 && i.variants[0].preview_url && i.variants[0].dzi_url);
		Object.assign(image.variants[0], { dzi_url: null, annotated_dzi_url: null, full_url: null });
		fs.writeFileSync(file, JSON.stringify(images));
		const result = spawnSync('npx', ['@11ty/eleventy', '--quiet'], { cwd: root, timeout: 120000, encoding: 'utf8' });
		assert.equal(result.status, 0, result.stderr);

		const html = fs.readFileSync(path.join(root, '_site/gallery', image.slug, 'index.html'), 'utf8');
		const hero = html.match(/<div class="image-hero-wrap[\s\S]*?<!-- \/\.image-hero-wrap -->|<div class="image-hero-wrap[\s\S]*?<\/div>/)[0];
		const { name } = path.parse(image.variants[0].preview_url);
		assert.match(hero, new RegExp(`<img\\s[^>]*src="/assets/immutable/img/gallery/${name}\\.[0-9a-f]{8}\\.webp"[^>]*fetchpriority="high"`));
		assert.ok(!hero.includes('✦'), 'no placeholder where the picture should be');
		assert.ok(!hero.includes('zoom-trigger'), 'nothing to zoom into');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
