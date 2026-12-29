/**
 * detail.js — Image detail page behaviour
 *
 * Handles three independent concerns for gallery detail pages:
 *   1. OpenSeadragon (OSD) lightbox — deep zoom viewer with annotations
 *   2. Keyboard navigation — arrow keys, zoom, escape inside the lightbox
 *   3. Aladin Lite sky atlas — lazy-loaded via IntersectionObserver
 *
 * Template data is passed via a <script id="image-data" type="application/json">
 * block in image.njk. This file reads that JSON at script execution time (the
 * script is loaded with `defer`, which runs after parsing but before
 * DOMContentLoaded) and passes the parsed object to each init function. This
 * keeps Nunjucks template syntax entirely out of the JavaScript file.
 *
 * Phase 3: the JSON bridge now contains a `variants` array. Each variant has
 * its own DZI URL, annotations, and sky coordinates. The lightbox is shared
 * across all variants — the zoom trigger's `data-variant` attribute tells
 * detail.js which variant's tiles to load.
 *
 * Loaded with `defer` — runs after the DOM is parsed, before DOMContentLoaded fires.
 */

(function () {
	'use strict';

	// The pure WCS/formatting math lives in wcs.js, loaded as a plain <script>
	// before this file (the template has its address from assetUrl.wcsJs). It attaches to
	// window.DSWcs. We hold one reference so all the DOM/OSD glue below calls
	// through it — the projection and sexagesimal-formatting logic is unit-tested
	// in tests/wcs.test.js, which this file cannot be (it needs the DOM + OSD).
	var DSWcs = window.DSWcs;

	// If wcs.js failed to load, DSWcs is undefined and every projection call below
	// (grid, annotation placement, coord readout) would throw a cryptic TypeError
	// deep inside an OSD event handler. Fail loudly and bail up front instead —
	// same pattern as gallery.js's GalleryFilterLogic guard. wcs.js is wired before
	// this file on every detail page, so a miss means a genuine template/asset break.
	if (!DSWcs) {
		console.error('detail.js: window.DSWcs is not loaded — wcs.js must load before detail.js.');
		return;
	}

	// ── Read the JSON data bridge ─────────────────────────────────────────────
	// The <script type="application/json"> block is rendered by Nunjucks in image.njk.
	// It contains per-variant data: DZI URLs, annotations, sky coordinates, etc.
	var dataEl = document.getElementById('image-data');
	if (!dataEl) return;

	var data;
	try {
		data = JSON.parse(dataEl.textContent);
	} catch (e) {
		// If the JSON is malformed, bail — the page still renders static content,
		// but lightbox/aladin/comparison-slider interactivity will be unavailable.
		// Log the error so developers can diagnose template issues.
		console.error('detail.js: failed to parse #image-data JSON', e);
		// Belt-and-braces user-facing message (issue #85): the dev console is
		// invisible to a visitor, and a single dumpSafe regression in the
		// template can disable every detail page at once. Surface a small
		// status note next to the affected interactive features so the user
		// (or you on mobile) knows the failure is real and reload-fixable.
		try {
			var brokenTargets = document.querySelectorAll(
				'.zoom-trigger, .aladin-lite-container, .comparison-slider'
			);
			if (brokenTargets.length) {
				var notice = document.createElement('div');
				notice.setAttribute('role', 'status');
				notice.setAttribute('aria-live', 'polite');
				notice.style.cssText = 'padding:0.75rem;background:rgba(160,40,40,0.15);border-left:3px solid #c44;color:#eee;margin:1rem 0;font-size:0.875rem;';
				notice.textContent = 'Interactive features unavailable on this page — please reload.';
				// Insert before the first broken-feature element so it's seen
				// in context rather than orphaned at the top of the document.
				var first = brokenTargets[0];
				if (first.parentNode) first.parentNode.insertBefore(notice, first);
			}
		} catch (insertErr) {
			// If even this fails (DOM not ready, etc.), there's nothing more
			// to do — the console.error above is the only signal left.
		}
		return;
	}

	// Pull the variants array from the bridge. Each entry has:
	//   id, dziUrl, annotatedDziUrl, annotations[], sky (or null)
	var variants = data.variants || [];
	if (!variants.length) return;

	// Build a lookup map: variant ID → variant data object.
	// Used by the lightbox to find the right DZI/annotations when a
	// zoom trigger is clicked (reads data-variant from the button).
	var variantMap = {};
	variants.forEach(function (v) {
		variantMap[v.id] = v;
	});

	// ── Initialize each concern ───────────────────────────────────────────────
	// Lightbox: only if at least one variant has DZI tiles
	var hasAnyDzi = variants.some(function (v) { return v.dziUrl; });
	if (hasAnyDzi) {
		initLightbox(variantMap);
	}

	// Aladin: one sky atlas per variant that has sky data.
	// Each variant's sky object includes a containerId pointing to its
	// unique <div> in the template (e.g. "aladin-default", "aladin-narrowfield").
	variants.forEach(function (variant) {
		if (variant.sky) {
			initAladin(variant.sky, variant.wcs);
		}
	});

	// Comparison sliders: initialize any before/after revision sliders on the page.
	// The slider containers are rendered by Nunjucks when a variant has 2+ revisions
	// with preview_url set. The JS reads data attributes and builds the interactive DOM.
	initComparisonSliders();


	// ═══════════════════════════════════════════════════════════════════════════
	//  LIGHTBOX — OpenSeadragon deep zoom viewer
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * initLightbox — sets up the full-viewport OSD lightbox.
	 *
	 * Receives the variant lookup map so it can resolve any variant's data
	 * by ID. Multiple zoom triggers on the page (.zoom-trigger buttons) each
	 * carry a data-variant attribute. Clicking one opens the lightbox with
	 * that variant's DZI tiles and annotations.
	 *
	 * Phase 4 additions: when a variant has revisions (multiple processing
	 * versions of the same raw data), a filmstrip of revision buttons appears
	 * below the viewer. Clicking a revision button swaps the OSD tile source
	 * and updates the URL query parameter ?r=variantId:revisionId via
	 * history.replaceState. On page load, if ?r= is present, the lightbox
	 * auto-opens at that variant+revision.
	 *
	 * OSD is loaded lazily — it doesn't initialise until the first click.
	 * The lightbox covers 100vw × 100vh with body scroll locked.
	 * Escape key or the Close button dismisses it.
	 *
	 * @param {Object} variantMap - Map of variant ID → variant data
	 */
	function initLightbox(variantMap) {
		var lightbox   = document.getElementById('zoom-lightbox');
		var closeBtn   = document.getElementById('lightbox-close');
		var annotBtn   = document.getElementById('annotate-toggle');
		// objectsBtn is created dynamically as an OSD toolbar button (see below).
		// osdObjectsButton holds the OpenSeadragon.Button instance for cleanup;
		// objectsBtn points to its wrapper element for ARIA/class manipulation.
		var objectsBtn = null;
		var osdObjectsButton = null;

		// Moon-to-scale overlay. moonEl is set only while it shows.
		// moonOldMinZoom is set only while the Moon needs the view further out
		// than the fitted picture: it is OSD's zoom-out floor, to restore
		// afterwards. moonFitZoom, read only then, is the zoom that fits the Moon.
		var osdMoonButton  = null;
		var moonPicture    = null;   // loaded with the first viewer, so that the disc can fade in
		var moonEl         = null;
		var moonFitZoom    = null;
		var moonOldMinZoom = null;

		// Revision filmstrip containers — rendered in image.njk, populated by JS
		var revisionStrip = document.getElementById('revision-strip');
		var revisionNote  = document.getElementById('revision-note');

		// All zoom triggers on the page — one per variant (or one at page hero for single-variant)
		var triggers = document.querySelectorAll('.zoom-trigger');

		if (!lightbox || !triggers.length) return;

		// OSD instance — created on each open, destroyed on close; revision
		// switches while it is open reuse it
		var viewer = null;

		// ── OSD script loader (council D5, issue #125) ──────────────────────
		// The OpenSeadragon bundle (measured 2026-09-20: 86 KB brotli on the wire,
		// 345 KB decoded) used to ship on every detail page as
		// a deferred <script>. Most visitors never open the viewer, so it is now
		// fetched on ZOOM INTENT: warmed on the first hover/focus of a zoom
		// trigger (so a click that follows usually finds it ready) and forced by
		// the click itself. image.njk keeps the pinned URL + SRI hash in an inert
		// JSON block (#osd-loader); we build the <script> element from it with
		// the same integrity/crossorigin attributes, so the CDN-compromise guard
		// is identical to the old tag — the browser still rejects a hash mismatch.
		// Alternative rejected: <link rel="preload"> — it downloads eagerly, which
		// is exactly the cost being removed.
		//
		// The in-flight (or succeeded) load, shared by every caller that arrives
		// while it exists. A FAILED load clears it (see onload/onerror below), so
		// the next click starts a fresh download instead of inheriting a stale
		// rejection — a hover warm-up that failed on a flaky connection minutes
		// ago must not decide what a later click shows (QA 2026-09-20, CR-1/SR-2).
		var osdLoadPromise = null;

		/**
		 * loadOsd — inject the OpenSeadragon script and resolve once it has run
		 * and defined its global. Callers that arrive while a load is in flight
		 * (or after it succeeded) share one Promise; after a failure the next
		 * call starts a new attempt. Resolves immediately if OSD is already
		 * defined. Rejects on a refused config, a network/hash error, or a script
		 * that loaded without defining OpenSeadragon; openLightbox then shows the
		 * "viewer failed to load" notice.
		 *
		 * @returns {Promise<void>}
		 */
		function loadOsd() {
			if (typeof OpenSeadragon !== 'undefined') return Promise.resolve();
			if (osdLoadPromise) return osdLoadPromise;
			var cfgEl = document.getElementById('osd-loader');
			var cfg = null;
			try {
				cfg = cfgEl ? JSON.parse(cfgEl.textContent) : null;
			} catch (e) {
				cfg = null;
			}
			// The block is trusted only for what the template is allowed to say:
			// the pinned jsDelivr OpenSeadragon path and a sha384 SRI hash. With
			// the site's current CSP ('unsafe-inline' in script-src) an attacker
			// who can write to the DOM can already run code, so this adds no
			// capability today — but the day the CSP is tightened to nonces, a
			// loader that injects whatever URL sits under id="osd-loader" would be
			// the easiest remaining route to arbitrary jsDelivr code (QA
			// 2026-09-20, SA-1). Validating content, not the element id, narrows
			// that seam now, on the same failure path as a missing block. The
			// WHOLE path is matched, not just a prefix: URL parsing collapses
			// "../", so ".../openseadragon@6.0.2/../other@1.0.0/x.js" would pass a
			// prefix check and fetch a different package (SR-5/ST-5, probed).
			var srcOk = !!cfg && typeof cfg.src === 'string'
				&& /^https:\/\/cdn\.jsdelivr\.net\/npm\/openseadragon@\d+\.\d+\.\d+\/build\/openseadragon\/openseadragon\.min\.js$/.test(cfg.src);
			var sriOk = !!cfg && typeof cfg.integrity === 'string'
				&& /^sha384-[A-Za-z0-9+/]{64}$/.test(cfg.integrity);
			if (!srcOk || !sriOk) {
				// Template regression: no loader block, or a malformed one. Fail
				// loudly for developers and let the caller show the visitor notice.
				console.error('detail.js: #osd-loader is missing or malformed; cannot load OpenSeadragon');
				return Promise.reject(new Error('osd-loader missing'));
			}
			osdLoadPromise = new Promise(function (resolve, reject) {
				var s = document.createElement('script');
				// Integrity metadata before src: the fetch starts at insertion
				// (appendChild), not at src assignment, so either order works —
				// this order just makes the guard visibly precede the URL.
				s.integrity = cfg.integrity;
				s.crossOrigin = 'anonymous';
				s.src = cfg.src;
				s.async = true;
				s.onload = function () {
					// A load event says the bytes arrived and passed the hash check.
					// It does not say the script ran far enough to define its
					// global. If it did not, treat that as a failed load, so the
					// visitor gets the notice and a later click can try again.
					if (typeof OpenSeadragon === 'undefined') {
						console.error('detail.js: OpenSeadragon script loaded but did not define its global');
						osdLoadPromise = null;
						reject(new Error('OpenSeadragon loaded without defining its global'));
						return;
					}
					resolve();
				};
				s.onerror = function () {
					// Network failure or SRI mismatch. Clearing the shared promise is
					// what lets the next click fetch again; a newer promise cannot be
					// clobbered here, because one is only created after this one was
					// cleared, and each script element fires at most one of these.
					osdLoadPromise = null;
					reject(new Error('OpenSeadragon failed to load'));
				};
				document.head.appendChild(s);
			});
			return osdLoadPromise;
		}

		// The variant whose tiles are currently loaded in the lightbox.
		// Updated every time the lightbox opens for a (possibly different) variant.
		var activeVariant = null;

		// The currently displayed revision object (from variant.revisions[]).
		// null when the variant has no revisions — the variant-level DZI is used directly.
		var activeRevision = null;

		// The zoom trigger button that opened the lightbox. Used to return
		// focus on close so keyboard users aren't stranded.
		var lastTrigger = null;

		// Annotation overlay elements for the current variant — div elements
		// positioned by OSD at the annotation's image coordinates.
		var annotationEls    = [];
		// For each of them {el, label, x, y, r}: its place and radius in viewport units.
		var annotationSpots  = [];
		var showingObjects   = false;
		var lastDzi          = null;   // what the viewer was last told to open
		var showingAnnotated = false;

		// ── Annotation type filters (issue #148) ─────────────────────────────
		// Each annotation carries a raw SIMBAD otype code ("HII", "Y*O", "OpC"…)
		// — meaningful to astronomers, opaque to visitors. This table folds the
		// 25 distinct codes present in the live data (censused 2026-08-07:
		// 24 mapped here + the literal "?") into five visitor-facing buckets
		// for the filter chips. The mapping lives HERE at
		// runtime rather than being baked into images.json at build time so
		// future ingests get categorized without regenerating data, and so one
		// table serves every variant. Codes were verified against the actual
		// objects, not guessed from the code names alone — e.g. "sh" is the
		// Veil East HI shell (a nebula to any visitor), "As*" is M31's NGC 206
		// star cloud (a stellar association → cluster), and "PoG"/"H2G" are
		// HII knots in M101 (galaxy-scale objects → galaxies).
		// Unknown codes, SIMBAD's literal "?", and the type-less ASTAP
		// annotations all fall to "other" — honest "uncategorized", never a
		// silent guess.
		var OTYPE_CATEGORY = {
			HII: 'nebulae', DNe: 'nebulae', ISM: 'nebulae', RNe: 'nebulae',
			GNe: 'nebulae', sh: 'nebulae', SNR: 'nebulae',
			'Y*O': 'stars', 'Or*': 'stars', '*': 'stars', 'SB*': 'stars',
			'Be*': 'stars', 'PM*': 'stars', 'Ae*': 'stars',
			OpC: 'clusters', 'Cl*': 'clusters', 'As*': 'clusters',
			AGN: 'galaxies', G: 'galaxies', GiP: 'galaxies', GiG: 'galaxies',
			Sy2: 'galaxies', H2G: 'galaxies', PoG: 'galaxies'
		};
		// Display order + labels for the chip bar. Order is fixed (not
		// insertion order of whatever variant loaded first) so the chips read
		// the same on every page.
		var CATEGORY_ORDER = ['nebulae', 'clusters', 'galaxies', 'stars', 'other'];
		var CATEGORY_LABEL = {
			nebulae: 'Nebulae', clusters: 'Clusters', galaxies: 'Galaxies',
			stars: 'Stars', other: 'Other'
		};

		/**
		 * categoryFor — resolve an annotation object to its filter bucket.
		 * Receives the raw annotation from images.json; returns one of the
		 * CATEGORY_ORDER strings. Type wins when known; anything unmapped
		 * (including SIMBAD "?" and ASTAP's type-less entries) is "other".
		 */
		function categoryFor(ann) {
			return OTYPE_CATEGORY[ann.type] || 'other';
		}

		// Which categories are currently visible. Reset to all-active at every
		// chip-bar build (buildFilterChips, which runs whenever a variant's
		// annotations are added) so filters never leak between variants — each
		// image starts with everything shown, matching the flash behavior and
		// the Objects button's promise. Known inert residue: a variant with
		// ZERO annotations returns from addAnnotations before the rebuild, so
		// the previous variant's values linger — unobservable (no elements
		// exist to filter) and overwritten by the next build (QA CR-3).
		var activeCategories = {};
		// The chip bar element for the current variant, or null. Built by
		// buildFilterChips() inside addAnnotations, removed in clearAnnotations.
		var filterChipBar = null;

		// RA/Dec gridline canvas overlay. Created once per OSD viewer (lazy on
		// first variant with WCS), reused across variants. Shown and hidden by its
		// own toolbar button (showingGrid). drawGrid is rebound to the active
		// variant's WCS each time addAnnotations runs.
		var gridCanvas      = null;
		var gridCtx         = null;
		var gridDrawHandler = null; // OSD event handler ref for cleanup
		var gridResizeHandler = null;
		var showingGrid     = false;
		var osdGridButton   = null;
		var osdBehindButton = null;    // "What's behind it", and its layer (behind.js)
		var behind          = null;
		// One-shot tracker: variants for which we've already warned about an
		// unusable WCS (every corner projects non-finite). Prevents flooding
		// console.warn during 60fps OSD animation events. Issue #90.
		var warnedUnusableWcsForVariant = Object.create(null);

		// Tracks whether the annotation "flash" has been shown. On the first
		// lightbox open for a variant with annotations, we briefly show the
		// overlays (2 seconds) then fade them out so users know they exist.
		// Only fires once per page session; does NOT touch the button state.
		var hasFlashedAnnotations = false;
		// Set only while the flash is showing. endFlash and clearAnnotations stop it.
		var flashTimer = null;
		// How long an overlay takes to fade, in milliseconds. The fade itself is
		// CSS: keep it equal to --overlay-fade in main.css.
		var OVERLAY_FADE = 700;

		// Flag to ensure annotBtn/objectsBtn listeners are registered only once.
		// Without this guard, an open-failed → viewer=null → reopen cycle re-runs
		// the if(!viewer) block and adds duplicate handlers on every reopen.
		var listenersRegistered = false;

		// Monotonic tile-source token. Every swap (variant change, revision
		// change, first open) bumps it and captures the value; the deferred OSD
		// 'open' handler runs its overlay rebuild only if the token still matches.
		// Rapidly clicking between variants/revisions queues several open handlers
		// that all fire in order — without this the last tiles win but an earlier
		// callback repaints the wrong variant's overlays on top (the cross-painting
		// race). The counter never resets and can't realistically overflow
		// (Number.MAX_SAFE_INTEGER clicks), so no wraparound guard is needed. (W4)
		var openToken = 0;

		// The coord-readout MouseTracker, held so destroyViewer can tear it down.
		// Without a handle, the open-failed → reopen path builds a fresh tracker on
		// the same persistent #osd-viewer element each cycle, stacking duplicate
		// move/leave handlers (MouseTracker stacking). (W4)
		var coordTracker = null;

		// ── Open lightbox ────────────────────────────────────────────────────

		/**
		 * notifyVariantUnavailable — surface a polite, reload-free notice next to
		 * the trigger the user activated when its variant id can't be resolved.
		 * The message goes in a role=status / aria-live=polite element so assistive
		 * tech announces it; a bare console.warn is invisible to a visitor and the
		 * click would otherwise read as a broken button. Idempotent per trigger —
		 * a repeat activation replaces the prior notice rather than stacking. (W4)
		 *
		 * @param {HTMLElement|null} triggerEl - the zoom trigger that was activated
		 */
		function notifyVariantUnavailable(triggerEl) {
			// Anchor next to the activated trigger; fall back to the first zoom
			// trigger on the page if the caller didn't pass one (e.g. a deep link).
			var anchor = triggerEl || document.querySelector('.zoom-trigger');
			if (!anchor || !anchor.parentNode) return;
			// Replace any prior notice from an earlier failed activation so repeats
			// don't accumulate duplicate status messages.
			var prior = anchor.parentNode.querySelector('.zoom-unavailable-notice');
			if (prior) prior.parentNode.removeChild(prior);
			var notice = document.createElement('div');
			notice.className = 'zoom-unavailable-notice';
			notice.setAttribute('role', 'status');
			notice.setAttribute('aria-live', 'polite');
			// Inline style so the notice is visible without depending on main.css
			// (a missing rule must never make the only error signal invisible).
			notice.style.cssText = 'margin:0.5rem 0;padding:0.5rem 0.75rem;background:rgba(160,40,40,0.15);border-left:3px solid #c44;color:#eee;font-size:0.875rem;';
			notice.textContent = 'That image view is unavailable — try reloading the page.';
			anchor.parentNode.insertBefore(notice, anchor.nextSibling);
		}

		/**
		 * Opens the lightbox for the specified variant, optionally at a specific revision.
		 *
		 * When the variant has revisions, a filmstrip of buttons appears below the
		 * OSD viewer. The default revision is whichever has is_final: true (or the
		 * first one if none is marked final). Passing revisionId overrides this —
		 * used when restoring state from the ?r= URL parameter.
		 *
		 * @param {string} variantId   - The variant ID (from data-variant attribute)
		 * @param {HTMLElement} triggerEl - The button that was clicked (for focus return)
		 * @param {string} [revisionId]  - Optional revision ID to open directly
		 * @param {boolean} [afterLoad]  - Internal: true only on the re-entry that
		 *   follows a lazy OSD load attempt (see the guard below). Event handlers
		 *   and the ?r= restore never pass it.
		 */
		function openLightbox(variantId, triggerEl, revisionId, afterLoad) {
			var variant = variantMap[variantId];
			if (!variant) {
				// Unknown variant id. Template-rendered triggers always carry a
				// valid data-variant, but a stale or hand-edited ?r= deep link can
				// reference a variant that no longer exists. Warn for developers
				// and surface a visitor-facing polite notice instead of a silent
				// no-op that reads as a dead button. (W4)
				console.warn('detail.js: openLightbox called with unknown variant id "' + variantId + '"');
				notifyVariantUnavailable(triggerEl);
				return;
			}
			// Known variant but no tiles to show — nothing to open, and there is
			// no user-actionable recovery, so stay silent (the zoom trigger is
			// only rendered for variants that have a DZI, so this is defensive).
			if (!variant.dziUrl) return;

			// Lazy OSD (D5): on the first open the script is usually still in
			// flight (or not requested yet if the visitor keyboard-navigated
			// straight to Enter). Wait for it, then re-enter this function with
			// the same arguments; nothing below has run yet, so the retry is a
			// clean first open. On failure we ALSO re-enter, and the existing
			// `typeof OpenSeadragon === 'undefined'` check further down shows the
			// visitor-facing notice — one error path, not two.
			//
			// afterLoad is what bounds this: the re-entry passes true, so it can
			// never come back through here, whatever state the load left behind
			// (failed, or "loaded" without defining the global). One call from a
			// click means at most one load attempt and one re-entry; several
			// clicks queued on one failing load each land on the notice and none
			// of them refetches by itself (SR-1, SR-4). A state flag did this job
			// before and missed the loaded-without-global case.
			//
			// aria-busy marks the trigger while we wait; main.css keys the wait
			// cursor and the zoom hint off it.
			if (typeof OpenSeadragon === 'undefined' && !afterLoad) {
				if (triggerEl) triggerEl.setAttribute('aria-busy', 'true');
				// A retry from inside the open lightbox: if the visitor closes it
				// while the script loads, it must not come back by itself.
				var wasOpen = !lightbox.hidden;
				var reopen = function () {
					if (triggerEl) triggerEl.removeAttribute('aria-busy');
					if (wasOpen && lightbox.hidden) return;
					openLightbox(variantId, triggerEl, revisionId, true);
				};
				loadOsd().then(reopen, reopen);
				return;
			}

			activeVariant = variant;
			lastTrigger   = triggerEl;
			lightbox.hidden = false;

			// Lock page scroll so the user can't accidentally scroll
			// the page while panning inside the lightbox
			document.body.style.overflow = 'hidden';

			// ── Determine which revision to show (if any) ────────────────
			// Revisions are optional — most variants have none. When present,
			// the revision's DZI overrides the variant-level DZI in the viewer.
			var revisions = variant.revisions || [];
			activeRevision = null;

			if (revisions.length > 0) {
				if (revisionId) {
					// Caller requested a specific revision (e.g. from ?r= URL param).
					// Array.find isn't used here — forEach works in older browsers.
					revisions.forEach(function (r) {
						if (r.id === revisionId) activeRevision = r;
					});
				}
				if (!activeRevision) {
					// Default: the revision marked is_final, or first in the array.
					// is_final means this is the most recent/best processing version.
					revisions.forEach(function (r) {
						if (r.is_final && !activeRevision) activeRevision = r;
					});
					if (!activeRevision) activeRevision = revisions[0];
				}
			}

			// The DZI to open: revision-level if the active revision has its own
			// DZI, otherwise fall back to the variant-level tiles. The `|| variant.dziUrl`
			// matters — a revision entry can carry annotations/notes but no DZI of
			// its own (it re-processes only the annotated layer, say), and without
			// the fallback dziToOpen would be undefined and OSD would open nothing. (W4)
			var dziToOpen = activeRevision
				? (activeRevision.dzi_url || variant.dziUrl)
				: variant.dziUrl;

			// Show/hide annotation buttons based on this variant's data.
			// Different variants may have different annotated DZIs and object labels.
			// When viewing a specific revision, use that revision's annotated DZI
			// (falls back to variant-level if the revision doesn't have one).
			var currentAnnotatedDzi = activeRevision
				? (activeRevision.annotated_dzi_url || variant.annotatedDziUrl)
				: variant.annotatedDziUrl;

			if (annotBtn) {
				annotBtn.hidden = !currentAnnotatedDzi;
			}
			// objectsBtn visibility is managed after OSD creates it (see below)

			// Reset annotation toggle state for the new variant
			showingAnnotated = false;
			showingObjects   = false;
			if (annotBtn) {
				annotBtn.textContent = 'Show Annotations';
				annotBtn.setAttribute('aria-pressed', 'false');
			}

			// ── Render revision filmstrip ─────────────────────────────────
			renderFilmstrip(variant, activeRevision);

			// ── Update URL state ─────────────────────────────────────────
			updateUrlState(variantId, activeRevision);

			if (!viewer) {
				// ── First open: create the OSD viewer ────────────────────────

				// VERSION CROSS-REFERENCE: the toolbar-button, tile-source, and
				// MouseTracker code below targets the OpenSeadragon v6.0.2 API,
				// pinned (with its SRI hash) by the #osd-loader JSON block in image.njk. If
				// that pin is bumped, re-verify this file against the OSD release
				// notes. image.njk carries the reciprocal note (council W8).

				// Guard: if the CDN script failed to load, OpenSeadragon won't exist.
				// Without this check, the constructor throws a ReferenceError and the
				// user sees a blank black lightbox with no explanation.
				if (typeof OpenSeadragon === 'undefined') {
					var errDiv = document.createElement('div');
					errDiv.className = 'osd-error';
					errDiv.textContent = 'Deep zoom viewer failed to load. Please refresh or try again later.';
					var container = document.getElementById('osd-viewer');
					container.textContent = '';
					container.appendChild(errDiv);
					// Nothing to re-arm here: a failed load already cleared the
					// shared promise (loadOsd), so the next click downloads again.
					// A genuine SRI mismatch is simply blocked again on each retry,
					// same as the refresh the notice asks for.
					// Focus as on a good open: on a retry, the button that had it
					// was just rebuilt with the revision strip.
					if (closeBtn) closeBtn.focus();
					return;
				}

				// A previous failed attempt left its notice in this container —
				// either the script-load notice from the branch above or the
				// tile-load notice from the open-failed handler below — and
				// OpenSeadragon appends its own element beside whatever is already
				// there. Without this, a successful retry leaves the old failure
				// text in the DOM next to a working viewer (seen in the live retry
				// check, 2026-09-20).
				var viewerBox = document.getElementById('osd-viewer');
				var staleErr = viewerBox.querySelector('.osd-error');
				if (staleErr) viewerBox.removeChild(staleErr);

				lastDzi = dziToOpen;
				viewer = OpenSeadragon({
					id: 'osd-viewer',
					prefixUrl: 'https://cdn.jsdelivr.net/npm/openseadragon@6.0.2/build/openseadragon/images/',
					tileSources: dziToOpen,

					// Minimap
					showNavigator:       true,
					navigatorPosition:   'BOTTOM_RIGHT',
					navigatorSizeRatio:  0.12,

					// CORS required for R2-hosted tiles (different origin from the page)
					crossOriginPolicy: 'Anonymous',

					showZoomControl:     true,
					showHomeControl:     true,
					showFullPageControl: false,  // we ARE the fullscreen; redundant here
					showRotationControl: false,

					animationTime: 0.4,
					blendTime:     0.1,

					// Default zoomPerClick is 2.0 (doubles/halves each press — too jumpy).
					// 1.4 zooms by 40% per button click, which feels gradual and controlled.
					// zoomPerScroll controls the mouse wheel step; 1.15 is slightly finer
					// than the default 1.2 to match the more precise button feel.
					zoomPerClick:  1.4,
					zoomPerScroll: 1.15,

					// How far past native resolution the user can zoom.
					// OSD's default is 1.1 — max zoom = 10% beyond the DZI top level's
					// native pixel count (one source pixel maps to ~1.1 screen pixels).
					// 2.2 doubles that ceiling, giving users meaningful detail
					// inspection at the cost of visible pixelation at max zoom — a
					// deliberate trade: users zooming past 1.5x are usually looking
					// for faint structure / noise patterns, and the blur is an
					// honest indicator that they've crossed the captured-detail
					// threshold. Controls max zoom relatively (scales with each
					// image's resolution) rather than maxZoomLevel, which would
					// behave inconsistently across variable-sized images.
					maxZoomPixelRatio: 2.2,

					// Fit the whole image on first load
					defaultZoomLevel: 0,

					gestureSettingsMouse: {
						scrollToZoom:   true,
						clickToZoom:    false,
						dblClickToZoom: true,
						dragToPan:      true,
					},
					gestureSettingsTouch: {
						pinchToZoom:  true,
						dragToPan:    true,
						flickEnabled: true,
					},

					// Cap the number of decoded tiles OSD keeps in memory. Lowered
					// from OSD's higher defaults to 150 as a memory bound for mobile:
					// each cached tile holds a decoded bitmap, so an unbounded cache
					// on a phone with a large DZI can push the tab toward an OOM kill.
					// 150 is enough to keep the current viewport plus a little pan
					// headroom warm without hoarding off-screen tiles.
					maxImageCacheCount: 150,
				});

				// Block right-click save on the canvas. A property and not
				// addEventListener: this box outlives the viewers, and listeners
				// would pile up on it with every opening.
				document.getElementById('osd-viewer').oncontextmenu = function (e) {
					e.preventDefault();
				};

				// ── Coordinate readout + zoom indicator ─────────────────────
				// Shows RA/Dec of the cursor position and zoom percentage in a
				// small overlay at the bottom-left of the lightbox. Only active
				// when the variant has sky data (raDeg, decDeg, fovW, fovH).
				setupCoordOverlay();
				watchMoon();
				viewer.addHandler('animation-finish', placeAnnotationLabels);
				// OSD raises 'resize' before it applies the new size.
				viewer.addHandler('resize', function () { requestAnimationFrame(placeAnnotationLabels); });

				// Tile load error — reset viewer so the next openLightbox() call
				// reinitialises OSD. Also reset annotation/toggle state so the
				// buttons don't appear stuck in their last state after recovery.
				viewer.addHandler('open-failed', function (event) {
					// A version the visitor has already left: the one on screen is fine.
					// OSD's source is a TileSource holding the address, or the address itself.
					var failed = event && event.source && (event.source.url || event.source);
					// open() empties the world, so a picture in it is the wanted one.
					if (viewer.world.getItemCount() > 0 || (typeof failed === 'string' && failed !== lastDzi)) {
						viewer._hideMessage();   // OSD has already written its own error over the picture
						return;
					}
					// Developer-facing detail (which DZI failed and why) goes to the
					// console — OSD's open-failed event carries .message/.source. The
					// on-screen text below stays visitor-facing (no R2/upload jargon).
					console.error('detail.js: OSD open-failed', event && event.message, event && event.source);
					var el = document.getElementById('osd-viewer');
					// Full teardown — viewer + coord tracker + grid handlers +
					// toolbar button + overlays — so the next openLightbox() rebuilds
					// from scratch instead of stacking a second tracker/handler set
					// on the survivors. destroyViewer nulls viewer/objectsBtn/
					// osdObjectsButton and bumps openToken for us. (W4)
					destroyViewer();
					showingAnnotated = false;
					if (annotBtn) {
						annotBtn.textContent = 'Show Annotations';
						annotBtn.setAttribute('aria-pressed', 'false');
					}
					showingObjects = false;
					var errEl = document.createElement('div');
					errEl.className = 'osd-error';
					errEl.textContent = 'Unable to load the full-resolution image right now. Please try again later.';
					el.textContent = '';
					el.appendChild(errEl);
				});

				// After the first tile set loads, add annotation overlays for the
				// initial variant. Token-guarded like every other swap so a rapid
				// close+reopen or immediate variant switch can't let this stale
				// first-open handler paint over newer tiles. (W4)
				var firstOpenToken = ++openToken;
				viewer.addOnceHandler('open', function () {
					if (firstOpenToken !== openToken || !viewer) return;
					placeOnSky(variant);
					addAnnotations(variant);
					setupObjectsButton(variant);
					setupGridButton(placed);
					setupMoonButton(placed);
					setupBehindButton(variant);
					flashAnnotations(variant);
				});

			} else {
				// ── Viewer already up: swap tile source (token-guarded) ───────
				// Rare, since closing destroys it: two clicks queued on one
				// script load, for example.
				// swapTileSource clears the previous overlays, opens dziToOpen
				// (which accounts for the active revision), and rebuilds overlays
				// once ready — only if no newer swap superseded this one. (W4)
				swapTileSource(dziToOpen, variant, true);
			}

			// ── Register click handlers once ─────────────────────────────────
			// Kept outside the if(!viewer) block so an open-failed → viewer=null →
			// reopen cycle does not add duplicate listeners on each reopen.
			if (!listenersRegistered) {
				listenersRegistered = true;

				// Tile-source annotation toggle — swaps between the clean and
				// annotated DZI tile sets for the currently active variant/revision.
				// When a revision is active, uses the revision's annotated DZI
				// (falling back to the variant-level one if the revision lacks it).
				if (annotBtn) {
					annotBtn.addEventListener('click', function () {
						if (!viewer || !activeVariant) return;
						showingAnnotated = !showingAnnotated;

						// Resolve the correct clean and annotated DZI URLs.
						// If viewing a specific revision, prefer its URLs over the variant's.
						var cleanDzi = activeRevision
							? (activeRevision.dzi_url || activeVariant.dziUrl)
							: activeVariant.dziUrl;
						var annotDzi = activeRevision
							? (activeRevision.annotated_dzi_url || activeVariant.annotatedDziUrl)
							: activeVariant.annotatedDziUrl;

						// Bump the open-token so any in-flight variant/revision swap
						// handler invalidates — otherwise its deferred rebuild could
						// repaint overlays over these annotated/clean tiles (the
						// annotate-toggle orphaning case). This open() intentionally
						// has no rebuild handler: the annotated DZI carries baked-in
						// labels, so no overlay re-add is wanted here. (W4)
						++openToken;
						clearMoon();   // OSD drops overlays on open(); keep our state in step
						clearBehind();
						lastDzi = showingAnnotated ? annotDzi : cleanDzi;
						viewer.open(lastDzi);
						annotBtn.textContent = showingAnnotated ? 'Hide Annotations' : 'Show Annotations';
						annotBtn.setAttribute('aria-pressed', showingAnnotated ? 'true' : 'false');
					});
				}

				// objectsBtn is now created as an OSD toolbar button inside
				// setupObjectsButton() — no separate listener registration needed.
			}

			// Return focus to close button for keyboard accessibility
			if (closeBtn) closeBtn.focus();
		}

		/**
		 * swapTileSource — swap the OSD tile source and rebuild overlays for the
		 * given variant, guarded by the monotonic open-token.
		 *
		 * Every caller that changes what the reused viewer shows (variant switch,
		 * revision switch) routes through here so the clear → open → rebuild
		 * sequence and the token discipline live in ONE place. The token is
		 * captured before viewer.open(); the deferred 'open' handler rebuilds only
		 * if no newer swap superseded it and the viewer still exists. That kills
		 * the cross-painting race where a stale callback repaints the previous
		 * variant's overlays over the new tiles. (W4)
		 *
		 * @param {string} dziUrl  - tile source to open
		 * @param {Object} variant - variant whose overlays to rebuild once loaded
		 * @param {boolean} flash  - run the one-shot annotation flash after load
		 */
		function swapTileSource(dziUrl, variant, flash) {
			if (!viewer || !dziUrl) return;
			var token = ++openToken;
			// Clear the outgoing variant's overlays + grid before the new tiles
			// load so nothing from the previous variant lingers during the swap.
			clearAnnotations();
			placed = NOWHERE;
			// The coordinates of the old picture would stay until the pointer moves.
			['osd-coords-ra', 'osd-coords-dec'].forEach(function (id) {
				var el = document.getElementById(id);
				if (el) el.textContent = '';
			});
			lastDzi = dziUrl;
			viewer.open(dziUrl);
			viewer.addOnceHandler('open', function () {
				// Bail if a newer swap superseded this one, or the viewer was torn
				// down (open-failed / close) before this deferred handler fired.
				if (token !== openToken || !viewer) return;
				placeOnSky(variant);
				addAnnotations(variant);
				setupObjectsButton(variant);
				setupGridButton(placed);
				setupMoonButton(placed);
				setupBehindButton(variant);
				if (flash) flashAnnotations(variant);
			});
		}

		/**
		 * destroyViewer — full teardown of the OSD viewer and everything attached
		 * to it, so a later reopen rebuilds cleanly instead of stacking a second
		 * tracker / grid-handler / toolbar-button set on the survivors. Called on
		 * every close, and from the open-failed recovery path (where OSD is
		 * unusable and must be rebuilt).
		 *
		 * Order matters: tear down the things that reference the viewer while it is
		 * still alive (tracker, grid handlers, overlays), THEN destroy the viewer,
		 * THEN null every ref so the `if (!viewer)` guards take the create-fresh
		 * path next time. Bumps openToken so any in-flight deferred 'open' handler
		 * captured against the dying viewer no-ops. (W4)
		 */
		function destroyViewer() {
			// Invalidate any queued open-handler so it doesn't run against a
			// half-torn-down viewer.
			openToken++;
			// MouseTracker: destroy() detaches its pointer listeners from the
			// persistent #osd-viewer element (else they stack across reopens).
			if (coordTracker) {
				if (typeof coordTracker.destroy === 'function') coordTracker.destroy();
				coordTracker = null;
			}
			// Grid canvas + its OSD animation handlers and the window resize
			// listener. Remove the OSD handlers while the viewer still exists.
			if (viewer && gridDrawHandler) {
				viewer.removeHandler('animation', gridDrawHandler);
				viewer.removeHandler('animation-finish', gridDrawHandler);
			}
			gridDrawHandler = null;
			if (gridResizeHandler) {
				window.removeEventListener('resize', gridResizeHandler);
				gridResizeHandler = null;
			}
			if (gridCanvas && gridCanvas.parentNode) {
				gridCanvas.parentNode.removeChild(gridCanvas);
			}
			gridCanvas = null;
			gridCtx = null;
			// Overlays + pending flash timers (viewer still alive for removeOverlay).
			clearAnnotations();
			// Our toolbar buttons, after clearAnnotations, whose clearMoon still
			// touches one. They must leave OSD's button group before
			// viewer.destroy(): a button that is destroyed but still listed there
			// makes that call throw, and the visitor gets a blank viewer instead
			// of the error message.
			removeToolbarButton(osdObjectsButton);
			osdObjectsButton = null;
			objectsBtn = null;
			removeToolbarButton(osdGridButton);
			osdGridButton = null;
			removeToolbarButton(osdMoonButton);
			osdMoonButton = null;
			// Finally the viewer itself.
			if (viewer) {
				viewer.destroy();
				viewer = null;
			}
			// Its zoom and position readout. The next viewer's first zoom event
			// shows it again.
			['osd-coords-ra', 'osd-coords-dec', 'osd-coords-zoom'].forEach(function (id) {
				var el = document.getElementById(id);
				if (el) el.textContent = '';
			});
			var coordsEl = document.getElementById('osd-coords');
			if (coordsEl) coordsEl.hidden = true;
		}

		// ── WCS sky/pixel projection helpers ────────────────────────────────
		// The projection math (precomputeWcs, skyToPixelFrac, pixelFracToSky)
		// and the sexagesimal formatters now live in wcs.js as DSWcs — pure,
		// DOM-free, and unit-tested in tests/wcs.test.js (council W7, 2026-07-13).
		// This file calls DSWcs.* below and keeps only the OSD/canvas glue.
		//
		// Contract reminder: all wcs fields are in the pixels of the picture that was
		// solved (variant.wcs.imgW/imgH), which can be smaller than the tiles. Annotations
		// stored as fractions are coordinate-system-independent, so the same
		// fractional positions render correctly on the higher-res DZI tiles.
		// skyToPixelFrac returns null on a degenerate CD matrix (det ~ 0).

		// ── Gridline canvas overlay ─────────────────────────────────────────
		// Renders RA/Dec grid lines onto a transparent canvas overlaid on the
		// OSD viewer. It has its own toolbar button, and flashes together with
		// the annotations on the first lightbox open.
		//
		// Lines are sampled at 20 points each (drawn as polylines) so any
		// curvature from the tangent-plane projection at wide FOVs renders
		// smoothly. Grid spacing auto-picks a "nice" value (1', 5', 10', 30',
		// 1°, 2°, 5°, 10°) so 5–10 lines are visible at the current zoom.

		// Grid spacing selection (pickGridSpacing) lives in wcs.js — pure math,
		// called via DSWcs.pickGridSpacing in drawGrid below.

		/**
		 * setupGridCanvas — lazily create the grid canvas inside the OSD viewer
		 * container. Called from addAnnotations() the first time a variant with
		 * WCS opens. Hooks OSD's animation events so the grid redraws on every
		 * pan/zoom; hooks window resize so the canvas pixel buffer stays sized
		 * to the OSD container's CSS dimensions (with devicePixelRatio scaling
		 * for HiDPI screens).
		 */
		function setupGridCanvas() {
			if (gridCanvas || !viewer) return;
			var osdEl = document.getElementById('osd-viewer');
			if (!osdEl) return;

			gridCanvas = document.createElement('canvas');
			gridCanvas.className = 'osd-grid-canvas osd-overlay--hidden';
			gridCanvas.setAttribute('aria-hidden', 'true');
			// Append as the LAST child of #osd-viewer so the grid sits above
			// OSD's own .openseadragon-container in both DOM order and paint
			// order. OSD's container establishes a stacking context that
			// ignores external z-index, so DOM-order appending is the only
			// reliable way to overlay content on top of the rendered image.
			// Annotations are OSD overlays nested inside the container and
			// still paint correctly above the image; the grid just sits on
			// top of everything including those annotations (pointer-events
			// is none, so the grid doesn't intercept mouse events).
			osdEl.appendChild(gridCanvas);
			gridCtx = gridCanvas.getContext('2d');

			function resizeCanvas() {
				if (!gridCanvas || !osdEl) return;
				var rect = osdEl.getBoundingClientRect();
				var dpr  = window.devicePixelRatio || 1;
				// Pixel buffer scaled for HiDPI; CSS size matches container
				gridCanvas.width  = Math.round(rect.width  * dpr);
				gridCanvas.height = Math.round(rect.height * dpr);
				gridCanvas.style.width  = rect.width  + 'px';
				gridCanvas.style.height = rect.height + 'px';
				// setTransform so subsequent ctx ops use logical pixels
				gridCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
			}
			gridResizeHandler = resizeCanvas;
			resizeCanvas();
			window.addEventListener('resize', gridResizeHandler);

			// Redraw on every viewport change. 'animation' fires continuously
			// during pan/zoom; 'animation-finish' fires once when settled.
			gridDrawHandler = function () { drawGrid(); };
			viewer.addHandler('animation', gridDrawHandler);
			viewer.addHandler('animation-finish', gridDrawHandler);
			viewer.addHandler('resize', function () {
				resizeCanvas();
				drawGrid();
			});
		}

		/**
		 * skyToCanvasPoint — sky (RA, Dec) → canvas-pixel (x, y), composing
		 * skyToPixelFrac with OSD's image→viewport→window coord transforms.
		 * Returns null if the WCS projection is degenerate or OSD isn't ready.
		 *
		 * @param {number} raDeg
		 * @param {number} decDeg
		 * @param {Object} wcs
		 * @param {{x:number,y:number}} contentSize — OSD's getContentSize()
		 * @returns {{x:number, y:number} | null}
		 */
		function skyToCanvasPoint(raDeg, decDeg, wcs, contentSize) {
			// Guard the OSD derefs: during teardown/open-failed the viewport can
			// be gone even though a queued animation handler still fires. Bail
			// rather than throw on viewer.viewport.* below.
			if (!viewer || !viewer.viewport) return null;
			var frac = DSWcs.skyToPixelFrac(raDeg, decDeg, wcs);
			if (!frac) return null;
			// Use OSD's number-overload of imageToViewportCoordinates to
			// skip allocating the input Point — saves one allocation per
			// call (~360 calls/frame). The two return Points still come
			// back from OSD; we extract their .x/.y immediately into the
			// returned plain object so they become eligible for GC at the
			// next yield. Issue #82.
			var vpPt = viewer.viewport.imageToViewportCoordinates(
				frac.x * contentSize.x,
				frac.y * contentSize.y
			);
			// pixelFromPoint returns position in OSD-container-relative
			// coordinates already (not screen-relative), so no rect.left
			// subtraction needed. This matches what OSD overlays use.
			var pixPt = viewer.viewport.pixelFromPoint(vpPt, true);
			return { x: pixPt.x, y: pixPt.y };
		}

		/**
		 * sampleSkyLine — sample N+1 evenly-spaced points along a sky line
		 * segment and return them as canvas-pixel positions. For the FOVs in
		 * the gallery (all under 4°), tangent-plane curvature is small but
		 * not zero — a sampled polyline produces smooth curves vs. the
		 * straight-line look of just-two-endpoints.
		 *
		 * Returned as {x,y}[] so the SAME sample set can be used for both the
		 * canvas path (strokePolyline) and the label-anchor search
		 * (findEdgeAnchor). That guarantees the label sits on the actual
		 * drawn line rather than at a re-projected point that may drift due
		 * to rotation/curvature.
		 */
		function sampleSkyLine(ra1, dec1, ra2, dec2, wcs, contentSize, samples) {
			samples = samples || 20;
			var points = [];
			for (var i = 0; i <= samples; i++) {
				var t = i / samples;
				var ra  = ra1  + (ra2  - ra1)  * t;
				var dec = dec1 + (dec2 - dec1) * t;
				var pt = skyToCanvasPoint(ra, dec, wcs, contentSize);
				if (pt) points.push(pt);
			}
			return points;
		}

		/**
		 * strokePolyline — append a polyline to the current canvas path.
		 * Caller owns beginPath/stroke so many lines can share one path and
		 * get stroked in two passes (dark halo + cyan).
		 */
		function strokePolyline(points) {
			if (points.length < 2) return;
			gridCtx.moveTo(points[0].x, points[0].y);
			for (var i = 1; i < points.length; i++) {
				gridCtx.lineTo(points[i].x, points[i].y);
			}
		}

		/**
		 * findEdgeAnchor — find the point in a polyline closest to one edge
		 * of the clip rect, considering only points that lie inside the rect.
		 * Used to anchor a grid label to where its line actually enters the
		 * image (not where a straight line would cross, which can differ by
		 * tens of pixels on rotated fields).
		 *
		 * @param {{x:number,y:number}[]} points
		 * @param {{x:number,y:number,w:number,h:number}} clip
		 * @param {'top'|'left'|'bottom'|'right'} edge
		 * @returns {{x:number,y:number}|null}
		 */
		function findEdgeAnchor(points, clip, edge) {
			var best = null, bestDist = Infinity;
			for (var i = 0; i < points.length; i++) {
				var p = points[i];
				// Only consider points strictly inside the visible image rect.
				if (p.x < clip.x || p.x > clip.x + clip.w) continue;
				if (p.y < clip.y || p.y > clip.y + clip.h) continue;
				var d;
				if      (edge === 'top')    d = p.y - clip.y;
				else if (edge === 'left')   d = p.x - clip.x;
				else if (edge === 'bottom') d = (clip.y + clip.h) - p.y;
				else                        d = (clip.x + clip.w) - p.x;
				if (d < bestDist) { best = p; bestDist = d; }
			}
			return best;
		}

		/**
		 * drawLabelAtEdge — AstroBin-style axis label: short tick mark at the
		 * grid-line/edge intersection, plus a faint dark box with the
		 * RA or Dec value. The letters have a dark outline: at 12px the cyan
		 * text would vanish against bright nebulosity without one.
		 *
		 * anchorX / anchorY is the point ON the grid line inside the image,
		 * NOT on the clip edge — the tick is drawn from there toward the edge
		 * and the label is placed just inside the edge with a small offset
		 * along the line direction so consecutive labels don't stack up.
		 *
		 * @param {string} text       label text (e.g. "5h30m")
		 * @param {number} anchorX    x of the point on the line we're labeling
		 * @param {number} anchorY    y of the point on the line we're labeling
		 * @param {{x:number,y:number,w:number,h:number}} clip
		 * @param {'top'|'left'} edge  which edge to label on
		 * @returns {boolean} false when left out, because the toolbar is there
		 */
		function drawLabelAtEdge(text, anchorX, anchorY, clip, edge) {
			var metrics = gridCtx.measureText(text);
			var tw = Math.ceil(metrics.width);
			var th = 12;       // font pixel size
			var padX = 4, padY = 2;
			var tickLen = 6;
			var bx, by, tx1, ty1, tx2, ty2;

			if (edge === 'top') {
				// Tick: from the edge inward, at anchor's x
				tx1 = anchorX;           ty1 = clip.y;
				tx2 = anchorX;           ty2 = clip.y + tickLen;
				// Box: to the right of the tick, just inside the top edge
				bx = anchorX + 3;
				by = clip.y + 2;
				// Clamp box horizontally inside the clip so the label never
				// vanishes off the right edge for the rightmost grid line.
				var maxBx = clip.x + clip.w - (tw + padX * 2) - 2;
				if (bx > maxBx) bx = maxBx;
			} else { // 'left'
				tx1 = clip.x;            ty1 = anchorY;
				tx2 = clip.x + tickLen;  ty2 = anchorY;
				bx = clip.x + 3;
				by = anchorY - (th + padY * 2) - 1;
				var minBy = clip.y + 2;
				if (by < minBy) by = anchorY + 3; // fall below the tick near top corner
			}

			// Never over the toolbar, which holds the button that turns this off.
			// The canvas and the toolbar share the viewer's top left corner.
			var bar = (viewer.buttonGroup || viewer.buttons || {}).element;
			if (bar && bx < bar.offsetWidth && by < bar.offsetHeight) return false;

			// Tick mark (drawn first so the label box overlaps its base cleanly)
			gridCtx.strokeStyle = 'rgba(180, 230, 235, 0.85)';
			gridCtx.lineWidth = 1.2;
			gridCtx.beginPath();
			gridCtx.moveTo(tx1, ty1);
			gridCtx.lineTo(tx2, ty2);
			gridCtx.stroke();

			// A light backing, so that the picture shows through (Dustin,
			// 2026-12-26). The letters' own dark outline keeps them readable over
			// bright nebulosity (issue #86). Same look as --label-* in main.css.
			gridCtx.fillStyle = 'rgba(0, 0, 0, 0.3)';
			gridCtx.fillRect(bx, by, tw + padX * 2, th + padY * 2);
			gridCtx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
			gridCtx.lineWidth = 3;
			gridCtx.lineJoin = 'round';
			gridCtx.strokeText(text, bx + padX, by + padY);

			// Cyan label
			gridCtx.fillStyle = 'rgba(180, 230, 235, 0.95)';
			gridCtx.fillText(text, bx + padX, by + padY);
			return true;
		}

		/**
		 * Compact axis labels (formatRaShort / formatDecShort) now live in wcs.js.
		 * They drop seconds so strings don't crowd the canvas, and carry the
		 * 60.0-rollover fix (W7). detail.js calls them via DSWcs.* in the label
		 * pass below.
		 */

		// The position in the sky of the tiles on screen: the variant's plate solution
		// and field size, or nothing. The grid, the Moon and the RA/Dec readout use it.
		var NOWHERE = { wcs: null, sky: null };
		var placed  = NOWHERE;

		/**
		 * placeOnSky — take over the variant's position if it fits the tiles that have
		 * just opened. A revision can be cropped differently from the picture that was
		 * plate-solved; a grid stretched over it would be wrong, so there is none then.
		 */
		function placeOnSky(variant) {
			var item = viewer.world.getItemAt(0);
			var size = item && item.getContentSize();
			var wcs  = variant.wcs;
			placed = !wcs || (size && DSWcs.sameShape(wcs.imgW, wcs.imgH, size.x, size.y)) ? variant : NOWHERE;
		}

		/**
		 * drawGrid — recompute and render the RA/Dec grid for the current
		 * viewport. Bails out cleanly if WCS or viewer aren't ready.
		 *
		 * Algorithm:
		 *   1. Get the visible image-pixel bounds from OSD's viewport.
		 *   2. Project the four corners back to sky (RA/Dec).
		 *   3. Pick a "nice" grid spacing for both axes.
		 *   4. Draw constant-RA lines (sample 20 points each) and labels.
		 *   5. Draw constant-Dec lines and labels.
		 *
		 * Cost: ~50 line draws + sampling per redraw. OSD pan/zoom can fire
		 * 'animation' at 60fps — drawing 20-point polylines via canvas2d on a
		 * laptop is well under 1ms, so no throttling needed.
		 */
		function drawGrid() {
			if (!gridCanvas || !gridCtx || !viewer || !activeVariant) return;
			if (!placed.wcs) return;

			var wcs = placed.wcs;
			var item = viewer.world.getItemAt(0);
			if (!item) return;
			var contentSize = item.getContentSize();

			// Clear the full canvas first (DPR-scaled ctx means we use logical px)
			var dpr = window.devicePixelRatio || 1;
			gridCtx.clearRect(0, 0, gridCanvas.width / dpr, gridCanvas.height / dpr);

			// ── Clip to image bounds ────────────────────────────────────────
			// Grid should only render WITHIN the actual image rectangle, never
			// in the black letterbox bars where the image doesn't fill the
			// viewport. getItemAt(0).getBounds() returns the image's position
			// in viewport coords — convert to canvas pixels via pixelFromPoint.
			var imgViewport = item.getBounds(true);
			var imgTopLeft = viewer.viewport.pixelFromPoint(
				new OpenSeadragon.Point(imgViewport.x, imgViewport.y), true);
			var imgBotRight = viewer.viewport.pixelFromPoint(
				new OpenSeadragon.Point(imgViewport.x + imgViewport.width,
				                        imgViewport.y + imgViewport.height), true);
			// Image bounding rect on the canvas, intersected with visible viewport
			// (no point drawing off-canvas).
			var clipX = Math.max(0, imgTopLeft.x);
			var clipY = Math.max(0, imgTopLeft.y);
			var clipW = Math.min(gridCanvas.width / dpr, imgBotRight.x) - clipX;
			var clipH = Math.min(gridCanvas.height / dpr, imgBotRight.y) - clipY;
			if (clipW <= 0 || clipH <= 0) return; // image entirely off-screen

			gridCtx.save();
			gridCtx.beginPath();
			gridCtx.rect(clipX, clipY, clipW, clipH);
			gridCtx.clip();

			// ── Compute visible sky range ────────────────────────────────────
			// Use the INTERSECTION of image bounds + viewport bounds, not just
			// the viewport — avoids picking a spacing based on letterbox area.
			// Visible image-pixel bounds: clamp the viewport to the image rect.
			var bounds = viewer.viewport.getBounds(true);
			var topLeftVp  = new OpenSeadragon.Point(
				Math.max(bounds.x, imgViewport.x),
				Math.max(bounds.y, imgViewport.y));
			var botRightVp = new OpenSeadragon.Point(
				Math.min(bounds.x + bounds.width,  imgViewport.x + imgViewport.width),
				Math.min(bounds.y + bounds.height, imgViewport.y + imgViewport.height));
			var topLeftIm  = viewer.viewport.viewportToImageCoordinates(topLeftVp);
			var botRightIm = viewer.viewport.viewportToImageCoordinates(botRightVp);

			// Convert all 4 corners to sky. Use min/max to find the bounding
			// box of (potentially-rotated) sky region currently visible. Lines of
			// equal declination bulge a little past the corners; rounding the range
			// outward to whole grid lines (below) covers that.
			var corners = [
				DSWcs.pixelFracToSky(topLeftIm.x  / contentSize.x, topLeftIm.y  / contentSize.y, wcs),
				DSWcs.pixelFracToSky(botRightIm.x / contentSize.x, topLeftIm.y  / contentSize.y, wcs),
				DSWcs.pixelFracToSky(topLeftIm.x  / contentSize.x, botRightIm.y / contentSize.y, wcs),
				DSWcs.pixelFracToSky(botRightIm.x / contentSize.x, botRightIm.y / contentSize.y, wcs),
			];

			// Detect malformed WCS: every corner returns non-finite RA/Dec
			// means the CD matrix can't be inverted. drawGrid would then
			// silently paint nothing, with the user just seeing a
			// Sky Grid button that does nothing. One-shot console.warn so the failure
			// surfaces in DevTools without flooding the 60fps redraw loop.
			// Issue #90.
			var allNonFinite = corners.every(function (c) {
				return !c || !Number.isFinite(c.ra) || !Number.isFinite(c.dec);
			});
			if (allNonFinite) {
				// Dedupe on activeVariant.id — the JSON bridge emits `id`, never
				// `slug`, so the old `activeVariant.slug || 'unknown'` collapsed
				// every variant onto the single 'unknown' bucket and silently
				// suppressed the warning for all but the first bad variant. (W4)
				var vid = activeVariant.id || 'unknown';
				if (!warnedUnusableWcsForVariant[vid]) {
					warnedUnusableWcsForVariant[vid] = true;
					console.warn(
						'drawGrid: WCS for variant "' + vid + '" is unusable ' +
						'(all 4 corners projected to non-finite RA/Dec). Grid + label overlay will be empty. ' +
						'Likely a degenerate CD matrix from the plate solve.'
					);
				}
				// Restore the clip pushed by gridCtx.save() above before bailing.
				// Without this, every frame that hits the non-finite path (60fps
				// during a pan on a bad WCS) leaked a save onto the canvas state
				// stack, growing it unbounded. (W4 drawGrid save/restore leak.)
				gridCtx.restore();
				return;
			}

			var ras  = corners.map(function (c) { return c.ra;  });
			var decs = corners.map(function (c) { return c.dec; });
			var decMin = Math.min.apply(null, decs), decMax = Math.max.apply(null, decs);

			// ── RA wraparound handling (issue #80) ───────────────────────────
			// For fields crossing RA=0h/24h, raw corner RA values come back as
			// e.g. {359.5, 0.5, 359.2, 0.8}. A naive Math.min/max gives
			// raMin≈0.5, raMax≈359.5 — pickGridSpacing then picks 10° and
			// the loop draws ~36 lines across the entire sky. Detect the wrap
			// case and shift sub-180° corners by +360° so the range becomes
			// contiguous; emitted RA values are unwrapped mod 360 in
			// formatRaShort. One-shot console.warn so a heuristic-pick error
			// surfaces in the field rather than as silent visual breakage.
			var raMin = Math.min.apply(null, ras);
			var raMax = Math.max.apply(null, ras);
			var wrapped = false;
			if (raMax - raMin > 180) {
				var shifted = ras.map(function (r) { return r < 180 ? r + 360 : r; });
				raMin = Math.min.apply(null, shifted);
				raMax = Math.max.apply(null, shifted);
				wrapped = true;
				var wid = activeVariant.id || 'unknown'; // dedupe on id, not slug (W4)
				if (!warnedUnusableWcsForVariant['_wrap_' + wid]) {
					warnedUnusableWcsForVariant['_wrap_' + wid] = true;
					console.warn('drawGrid: RA wraparound detected on variant "' + wid + '" — applied 360° shift heuristic. Verify grid spacing visually.');
				}
			}

			// Pick spacings. RA range is in raw RA-degrees but one degree of
			// RA subtends only cos(dec) degrees on the sky, so multiply the
			// span by cos(meanDec) before picking spacing — otherwise high-
			// declination fields get sparse RA gridlines (~half density at
			// Dec=+60°). Issue #80.
			var meanDecRad = (decMin + decMax) / 2 * Math.PI / 180;
			var cosMeanDec = Math.cos(meanDecRad);
			// Guard against pathological dec ranges that produce cosMeanDec
			// near 0 (entirely-on-pole field); fall back to raw range.
			var raSkySpan = (raMax - raMin) * (cosMeanDec > 0.05 ? cosMeanDec : 1);
			var raSpacing  = DSWcs.pickGridSpacing(raSkySpan);
			var decSpacing = DSWcs.pickGridSpacing(decMax - decMin);
			var raStart  = Math.floor(raMin  / raSpacing)  * raSpacing;
			var raEnd    = Math.ceil(raMax   / raSpacing)  * raSpacing;
			var decStart = Math.floor(decMin / decSpacing) * decSpacing;
			var decEnd   = Math.ceil(decMax  / decSpacing) * decSpacing;

			// Cap iteration counts to prevent runaway loops if WCS is corrupted
			// (e.g. NaN or extreme values). At a sensible grid this is well under 30.
			var maxLines = 50;

			// Cyan/teal palette matching the annotation circles. Draw with two
			// passes for readability against bright and dark parts of the image:
			//   1. A thin dark halo (rgba(0,0,0,0.55), width 2.2) — gives contrast
			//      against light nebulosity where pure cyan would wash out.
			//   2. The cyan line itself (rgba(100,215,225,0.55), width 1.0) — still
			//      subtle enough not to compete with annotation circles.
			// Two strokes on one path is cheap; the halo pass runs first so the
			// cyan draws over it without double-stroking the edges.
			// 12px sans-serif with a dark backing box reads reliably at any zoom
			// — the previous 11px + 3px stroke halo turned glyphs into blobs
			// because the stroke was wider than the font.
			gridCtx.font         = '12px ui-sans-serif, system-ui, -apple-system, "Helvetica Neue", sans-serif';
			gridCtx.textBaseline = 'top';

			// Sample every grid line ONCE into canvas-pixel polylines. We use the
			// same samples for stroking the grid AND for finding the point where
			// each line crosses the image edge — that guarantees labels sit on
			// the actually-rendered curve, not a re-projected approximation that
			// could drift by tens of pixels on rotated fields.
			var raLines  = [];
			var decLines = [];
			var i = 0;
			for (var ra = raStart; ra <= raEnd && i < maxLines; ra += raSpacing, i++) {
				raLines.push({
					value:  ra,
					points: sampleSkyLine(ra, decStart, ra, decEnd, wcs, contentSize),
				});
			}
			i = 0;
			for (var dec = decStart; dec <= decEnd && i < maxLines; dec += decSpacing, i++) {
				decLines.push({
					value:  dec,
					points: sampleSkyLine(raStart, dec, raEnd, dec, wcs, contentSize),
				});
			}

			// Build a single path containing all RA + Dec polylines, then stroke
			// it twice — first with a dark halo for contrast, then with cyan on top.
			gridCtx.beginPath();
			raLines.forEach(function (l) { strokePolyline(l.points); });
			decLines.forEach(function (l) { strokePolyline(l.points); });
			// Dark halo pass
			gridCtx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
			gridCtx.lineWidth = 2.2;
			gridCtx.stroke();
			// Cyan pass on top
			gridCtx.strokeStyle = 'rgba(100, 215, 225, 0.55)';
			gridCtx.lineWidth = 1.0;
			gridCtx.stroke();

			// ── Labels (AstroBin-style) ──────────────────────────────────────
			// Find where each grid line enters the image along the top (for RA)
			// or left (for Dec) edge, then draw a short tick mark + dark-boxed
			// cyan label at that anchor. Overlap prevention: track every placed
			// anchor on each edge and skip a new label if it would land within
			// `minSep` pixels of any existing one. Tracking ALL (not just the
			// previous) is essential because grid lines aren't always sorted
			// by screen position — RA increases east, but east can be either
			// left-of-center OR right-of-center depending on the field rotation,
			// and similarly Dec direction can flip in flipped-mount images.
			var clip = { x: clipX, y: clipY, w: clipW, h: clipH };
			var placedRaX  = [];
			var placedDecY = [];
			var raMinSep   = 34;
			var decMinSep  = 22;
			raLines.forEach(function (l) {
				var a = findEdgeAnchor(l.points, clip, 'top');
				if (!a) return;
				for (var k = 0; k < placedRaX.length; k++) {
					if (Math.abs(a.x - placedRaX[k]) < raMinSep) return;
				}
				if (drawLabelAtEdge(DSWcs.formatRaShort(l.value), a.x, a.y, clip, 'top')) placedRaX.push(a.x);
			});
			decLines.forEach(function (l) {
				var a = findEdgeAnchor(l.points, clip, 'left');
				if (!a) return;
				for (var k = 0; k < placedDecY.length; k++) {
					if (Math.abs(a.y - placedDecY[k]) < decMinSep) return;
				}
				if (drawLabelAtEdge(DSWcs.formatDecShort(l.value), a.x, a.y, clip, 'left')) placedDecY.push(a.y);
			});

			gridCtx.restore(); // pop the clip
		}

		/** applyGridVisibility — show or hide the grid as its button says. */
		function applyGridVisibility() {
			if (!gridCanvas) return;
			// While tiles load there is nothing to draw on yet, and an empty canvas
			// would use up the fade. addAnnotations comes back here once they are open.
			var on = showingGrid && !!viewer.world.getItemAt(0);
			if (on) drawGrid();
			gridCanvas.classList.toggle('osd-overlay--hidden', !on);
		}

		/**
		 * destroyGridCanvas — clean teardown for variant switches.
		 * The OSD viewer persists across variant switches, so here we only clear
		 * and hide; destroyViewer removes the canvas when the lightbox closes.
		 */
		function clearGrid() {
			if (gridCtx && gridCanvas) {
				var dpr = window.devicePixelRatio || 1;
				gridCtx.clearRect(0, 0, gridCanvas.width / dpr, gridCanvas.height / dpr);
			}
			if (!gridCanvas) return;
			// At once, without a fade: the next picture redraws the grid as soon as
			// it moves, and a canvas still fading out would show it again.
			gridCanvas.style.transition = 'none';
			gridCanvas.classList.add('osd-overlay--hidden');
			void gridCanvas.offsetWidth;
			gridCanvas.style.transition = '';
		}

		// ── OSD toolbar "Objects" button ────────────────────────────────────

		/**
		 * addToolbarButton — put one of our own toggles into OSD's toolbar, in
		 * line with zoom-in / zoom-out / home. Used by the Objects, Grid and Moon
		 * buttons. Needs a live viewer.
		 *
		 * The look comes from self-hosted PNG sprites, <sprite>_rest.png and so
		 * on: an icon drawn onto OSD's own blank buttons, so ours match the
		 * built-in ones pixel for pixel.
		 *
		 * @param {string} sprite     - file name stem under /assets/img/
		 * @param {string} tooltip    - text OSD shows on hover
		 * @param {string} label      - name for screen readers
		 * @param {Function} onToggle - called on click, tap, Enter and Space
		 * @returns {OpenSeadragon.Button} its .element is the wrapper <div>
		 */
		function addToolbarButton(sprite, tooltip, label, onToggle) {
			var src = '/assets/img/' + sprite + '_';
			var button = new OpenSeadragon.Button({
				tooltip:  tooltip,
				srcRest:  src + 'rest.png',
				srcGroup: src + 'grouphover.png',
				srcHover: src + 'hover.png',
				srcDown:  src + 'pressed.png',
			});

			// OSD fires 'release' on mouse-up within the button.
			button.addHandler('release', function () { onToggle(); });

			var el = button.element;
			el.setAttribute('aria-label', label);
			el.setAttribute('aria-pressed', 'false');
			// OSD's Button creates a <div>, not a <button>. Add an explicit
			// role so AT announces it correctly and not as a generic group.
			// Issue #86.
			el.setAttribute('role', 'button');
			// A <div> is not in the tab order by default, so keyboard users could
			// never reach the toggle (the keydown handler below is dead without
			// focus). Explicit tabindex=0 puts it in the natural tab sequence
			// alongside the native zoom/home buttons. (W4)
			el.setAttribute('tabindex', '0');

			// OSD's internal MouseTracker handles pointer events but
			// keyboard activation (Enter / Space) is not consistently wired
			// to the 'release' handler across OSD versions. Belt-and-braces:
			// listen for keydown directly on the button element. Issue #86.
			el.addEventListener('keydown', function (e) {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					onToggle();
				}
			});

			// OSD fades its toolbar when the pointer leaves the viewer, when focus
			// leaves one of its own buttons, and after every animation that ends
			// with the pointer outside. It cannot know that focus is on ours, so
			// the fade is off while it is.
			el.addEventListener('focus', function () {
				if (!viewer) return;
				viewer.autoHideControls = false;
				viewer.controlsShouldFade = false;      // one may already be under way
				viewer.controls.forEach(function (c) { if (c.autoFade) c.setOpacity(1); });
			});
			el.addEventListener('blur', function () {
				if (viewer) viewer.autoHideControls = true;
			});

			// OSD 6.x renamed viewer.buttons → viewer.buttonGroup.
			var btnGroup = viewer.buttonGroup || viewer.buttons;
			if (btnGroup && btnGroup.element) {
				btnGroup.buttons.push(button);
				btnGroup.element.appendChild(el);
			} else {
				// Fallback if the ButtonGroup isn't accessible
				viewer.addControl(el, { anchor: OpenSeadragon.ControlAnchor.TOP_LEFT });
			}
			return button;
		}

		/**
		 * removeToolbarButton — undo addToolbarButton: element, group entry and
		 * OSD's own mouse/touch trackers. A null button is fine (nothing to do).
		 */
		function removeToolbarButton(button) {
			if (!button) return;
			// If it goes while focused, not every browser fires the blur that
			// would turn the toolbar's fade back on.
			if (viewer) viewer.autoHideControls = true;
			// Remove from the OSD ButtonGroup's internal list so grouphover
			// state tracking doesn't reference a destroyed button.
			var btnGroup = viewer && (viewer.buttonGroup || viewer.buttons);
			if (btnGroup) {
				var idx = btnGroup.buttons.indexOf(button);
				if (idx >= 0) btnGroup.buttons.splice(idx, 1);
			}
			if (button.element && button.element.parentNode) {
				button.element.parentNode.removeChild(button.element);
			}
			if (typeof button.destroy === 'function') button.destroy();
		}

		/**
		 * Creates or updates the "Show Objects" button in the OSD toolbar.
		 * Uses OpenSeadragon.Button — OSD's native image-button class — so
		 * the button has the same 4-state hover/press behavior and visual
		 * style as the built-in zoom-in / zoom-out / home controls.
		 *
		 * The SVG data URIs render a bullseye icon (concentric circles) on
		 * the same rounded-rect backdrop that the native OSD sprites use:
		 * semi-transparent white at rest, orange on hover/press (35×34px).
		 *
		 * The button is appended to viewer.buttons (the existing ButtonGroup)
		 * so it flows inline as a 4th toolbar button. If the ButtonGroup
		 * isn't accessible, falls back to viewer.addControl().
		 *
		 * @param {Object} variant - Variant data with annotations array
		 */
		function setupObjectsButton(variant) {
			var hasAnnotations = variant.annotations && variant.annotations.length > 0;
			removeToolbarButton(osdObjectsButton);
			osdObjectsButton = null;
			objectsBtn = null;

			if (!hasAnnotations || !viewer) return;

			osdObjectsButton = addToolbarButton('objects', 'Show Objects (' + variant.annotations.length + ')', 'Show Objects', toggleObjects);
			// objectsBtn points to the wrapper element so toggleObjects()
			// can manipulate ARIA attributes and the active-state CSS class.
			objectsBtn = osdObjectsButton.element;
			objectsBtn.classList.add('osd-objects-btn');
			// Pressed while the tiles were still loading: the new button says so.
			if (showingObjects) syncToggle(objectsBtn, 'Objects', true);
		}

		/** setupGridButton — the same for the RA/Dec grid, which needs a plate solution. */
		function setupGridButton(variant) {
			removeToolbarButton(osdGridButton);
			osdGridButton = null;
			if (!variant.wcs || !viewer) return;
			osdGridButton = addToolbarButton('grid', 'Show Sky Grid', 'Show Sky Grid', toggleGrid);
			osdGridButton.element.classList.add('osd-grid-btn');
			if (showingGrid) syncToggle(osdGridButton.element, 'Sky Grid', true);
		}

		/**
		 * setupBehindButton — the toggle for the galaxies behind the picture. The
		 * data belongs to one deep zoom (behind.picture): no button for a revision
		 * or a later version, where the places would be wrong.
		 */
		function setupBehindButton(variant) {
			clearBehind();
			var data = variant.behind;
			if (!data || !viewer || lastDzi.split('/').pop() !== data.picture) return;
			behind = DSBehind.create(viewer, document.getElementById('osd-viewer'), data);
			var what = 'What’s Behind It';
			osdBehindButton = addToolbarButton('behind', 'Show ' + what, 'Show ' + what, function () {
				syncToggle(osdBehindButton.element, what, behind.toggle());
			});
			osdBehindButton.element.classList.add('osd-behind-btn');
		}

		/** clearBehind — remove that button and its layer. */
		function clearBehind() {
			removeToolbarButton(osdBehindButton);
			osdBehindButton = null;
			if (behind) behind.destroy();
			behind = null;
		}

		/**
		 * syncToggle — make a toolbar toggle say what it will do next.
		 * @param {Element} el   - the button's wrapper element
		 * @param {string}  what - 'Objects' or 'Sky Grid'
		 * @param {boolean} on   - is the overlay showing?
		 */
		function syncToggle(el, what, on) {
			el.setAttribute('aria-pressed', on ? 'true' : 'false');
			el.title = (on ? 'Hide ' : 'Show ') + what;
			el.setAttribute('aria-label', el.title);
			el.classList.toggle('osd-toggle--active', on);
		}

		// ── The Moon, to scale ──────────────────────────────────────────────

		/**
		 * setupMoonButton — (re)build the Moon toggle for a variant. Same life
		 * as setupObjectsButton: called after every tile-source open. No button
		 * when the picture's width on the sky is unknown.
		 *
		 * The answer is in the button's name, not only in the picture, so that a
		 * screen reader user learns it too.
		 */
		function setupMoonButton(variant) {
			removeToolbarButton(osdMoonButton);
			osdMoonButton = null;
			var width = DSWcs.moonWidthFrac(variant.sky && variant.sky.fovW);
			if (!width || !viewer) return;
			var fact = width < 1
				? 'This picture is ' + (1 / width).toFixed(1) + ' Moons wide'
				: 'The Moon is ' + width.toFixed(1) + ' times as wide as this picture';
			osdMoonButton = addToolbarButton('moon', 'Show the Moon to scale', 'Show the Moon to scale. ' + fact, toggleMoon);
			osdMoonButton.element.classList.add('osd-moon-btn');
			if (!moonPicture) {
				moonPicture = new Image();
				moonPicture.src = '/assets/img/moon.webp';   // the same file as in main.css
			}
		}

		/** toggleMoon — the Moon button's action. */
		function toggleMoon() {
			if (!moonEl) { showMoon(); return; }
			var zoomedOut = moonOldMinZoom !== null && viewer.viewport.getZoom() < viewer.viewport.getHomeZoom();
			clearMoon(true);
			// Back to the picture, if the Moon had moved the view out.
			if (zoomedOut) viewer.viewport.goHome();
		}

		/**
		 * showMoon — lay a translucent Moon over the picture, at its scale.
		 *
		 * It goes to the middle of the picture, or, when that is out of view, to
		 * the middle of what the visitor is looking at. Always the latter, as it
		 * was at first, put it beside the galaxy after a small drag on a phone.
		 * The view stays where it is. It moves only when the Moon and its label
		 * would be cut off there, or nearly (then the middle comes along), or do
		 * not fit on the screen: the Moon is larger than the picture (Tarantula,
		 * Whirlpool), or the visitor is zoomed in close. A Moon that fills the
		 * whole screen is a gray wash and shows no size at all.
		 *
		 * All numbers are OSD viewport units: the picture is 1 wide.
		 *
		 * @param {boolean} [refit]    - it was showing already: no fade
		 * @param {boolean} [keepView] - never move the view
		 */
		function showMoon(refit, keepView) {
			var item = viewer && viewer.world.getItemAt(0);
			if (!item || !activeVariant) return;             // tiles are still opening

			var pic   = item.getBounds();
			var view  = viewer.viewport.getBoundsNoRotate();    // the R key turns the picture
			var pixel = view.width / viewer.viewport.getContainerSize().x;
			var size  = DSWcs.moonWidthFrac(activeVariant.sky.fovW) * pic.width;
			var large = size > Math.min(pic.width, pic.height);
			// How far the middle of the picture is from the middle of the view, in
			// pixels to the right and down. Of the view as it will be once it has
			// come to rest, like all other numbers here.
			var look  = viewer.viewport.getCenter();
			var away  = pic.getCenter().minus(look).rotate(viewer.viewport.getRotation()).divide(pixel);
			var box   = viewer.viewport.getContainerSize();
			// OSD lets the picture be dragged half out of view. Its middle is then
			// right on the edge, and still counts: hence the 2 pixels.
			var seen  = Math.abs(away.x) < box.x / 2 + 2 && Math.abs(away.y) < box.y / 2 + 2;
			// Out of view, for a visitor who has zoomed in: to the middle of the
			// view, but with the Moon's center on the picture.
			var mid   = large || seen ? pic.getCenter() : new OpenSeadragon.Point(
				Math.min(Math.max(look.x, pic.x), pic.x + pic.width),
				Math.min(Math.max(look.y, pic.y), pic.y + pic.height)
			);
			var place = new OpenSeadragon.Rect(mid.x - size / 2, mid.y - size / 2, size, size);

			moonEl = document.createElement('div');
			moonEl.className = large ? 'osd-moon osd-moon--large' : 'osd-moon';
			moonEl.setAttribute('role', 'img');
			moonEl.setAttribute('aria-label', 'The Moon at the same scale, laid over the picture');
			var label = document.createElement('span');
			label.className = 'osd-moon-label';
			label.textContent = 'The Moon, to scale';
			var credit = document.createElement('small');
			credit.textContent = 'NASA/GSFC/ASU';
			label.appendChild(credit);
			moonEl.appendChild(label);
			if (!refit) moonEl.classList.add('osd-overlay--hidden');
			viewer.addOverlay({ element: moonEl, location: place });
			if (!refit) {
				// Fade in once the picture is there, or the disc would pop in
				// halfway. If it can't be loaded, the label still shows the size.
				var el = moonEl;
				var reveal = function () {
					if (el === moonEl) el.classList.remove('osd-overlay--hidden');
				};
				moonPicture.decode().then(reveal, reveal);
			}
			osdMoonButton.element.setAttribute('aria-pressed', 'true');
			osdMoonButton.element.classList.add('osd-toggle--active');

			// The label hangs under the Moon at a fixed size, about 43 screen
			// pixels, whatever the zoom.
			if (!large && size <= view.width && size + 2 * 45 * pixel <= view.height) {
				// It fits. Is it cut off where it lies? The label needs its 45 pixels
				// on any side, because it turns with the picture (R key). (Not covered:
				// a turned label beside a Moon nearly as wide as the view.)
				var room = Math.max(size / 2 / pixel + 45, 65);
				if (seen && !keepView && (Math.abs(away.x) > box.x / 2 - room || Math.abs(away.y) > box.y / 2 - room)) {
					// A zoom that is still running around a point would shift the
					// target. zoomTo with the same goal lets go of that point.
					viewer.viewport.zoomTo(viewer.viewport.getZoom()).panTo(mid);
				}
				return;
			}

			// need = how wide the view must be to hold a box.
			var aspect = viewer.viewport.getAspectRatio();
			var need = function (box) { return Math.max(box.width, box.height * aspect); };
			// Room around the Moon, and around the picture too if that is inside
			// it. Asking for 70 pixels leaves the label its 43 on any viewer over
			// 220 pixels tall: the room itself makes the view zoom out further,
			// which shrinks it.
			var frame = large ? pic.union(place) : place;
			pixel = need(frame) / viewer.viewport.getContainerSize().x;
			var pad = Math.max(0.06 * Math.max(frame.width, frame.height), 70 * pixel);
			frame = new OpenSeadragon.Rect(frame.x - pad, frame.y - pad, frame.width + 2 * pad, frame.height + 2 * pad);

			var fit  = 1 / need(frame);
			var home = viewer.viewport.getHomeZoom();
			if (fit < home) {
				// OSD stops zooming out at 0.9 of the home view, and would spring
				// back to that on the next scroll. Lower the floor just enough for
				// this box; clearMoon puts it back.
				moonFitZoom = fit;
				moonOldMinZoom = viewer.viewport.minZoomImageRatio;
				viewer.viewport.minZoomImageRatio = Math.min(moonOldMinZoom, 0.95 * fit / home);
			}
			if (!keepView) viewer.viewport.fitBounds(frame);
		}

		/**
		 * watchMoon — keep a Moon that needs the view zoomed out right when that
		 * view changes. Called once per viewer, right after it is created. Any
		 * other Moon needs none of this: it is fixed to the picture.
		 */
		function watchMoon() {
			// OSD's Home button fits the picture, which would leave the visitor
			// looking at a small patch of the Moon, so the Moon goes.
			viewer.addHandler('home', function () {
				if (moonOldMinZoom !== null) clearMoon(true);
			});
			// Turning a phone changes how far out the view must go. OSD raises
			// 'resize' before it applies its own zoom: the zoom read here is
			// still the visitor's, and the new fit waits a frame. A visitor who
			// has zoomed in on something keeps their view.
			viewer.addHandler('resize', function () {
				if (moonOldMinZoom === null) return;
				var zoomedIn = viewer.viewport.getZoom() > 1.05 * moonFitZoom;
				requestAnimationFrame(function () {
					if (moonOldMinZoom === null) return;     // closed in the meantime
					// Still waiting for its picture: then the new one waits too.
					var shown = !moonEl.classList.contains('osd-overlay--hidden');
					clearMoon();
					showMoon(shown, zoomedIn);
				});
			});
		}

		/**
		 * clearMoon — take the Moon away and give OSD its zoom floor back. Does
		 * nothing when it is not showing. Runs from clearAnnotations, so every
		 * variant switch, revision switch and teardown passes through here.
		 *
		 * @param {boolean} [fade] - let it fade out. Our state is cleared at once all
		 *   the same: only the element stays, until it can no longer be seen.
		 */
		function clearMoon(fade) {
			if (!moonEl) return;
			if (viewer) {
				if (fade) fadeAway(moonEl); else viewer.removeOverlay(moonEl);
				if (moonOldMinZoom !== null) viewer.viewport.minZoomImageRatio = moonOldMinZoom;
			}
			moonEl = null;
			moonOldMinZoom = null;
			if (osdMoonButton) {
				osdMoonButton.element.setAttribute('aria-pressed', 'false');
				osdMoonButton.element.classList.remove('osd-toggle--active');
			}
		}

		/** fadeAway — fade an overlay out, then remove it, unless its viewer is gone by then. */
		function fadeAway(el) {
			var from = viewer;
			el.classList.add('osd-overlay--hidden');
			el.setAttribute('aria-hidden', 'true');   // a new one may already be there
			setTimeout(function () {
				if (viewer === from) from.removeOverlay(el);
			}, OVERLAY_FADE + 50);
		}

		// ── Coordinate readout + zoom indicator ────────────────────────────

		/**
		 * setupCoordOverlay — wires OSD mouse-move and zoom handlers to
		 * update the coordinate readout overlay at the bottom-left of the
		 * lightbox. Shows RA/Dec of the cursor position (when the variant
		 * has sky data) and zoom percentage (always).
		 *
		 * Pixel → sky conversion uses the plate solution (DSWcs.pixelFracToSky).
		 * A picture without one gets a rough linear model instead:
		 *   - Image center (0.5, 0.5) maps to (raDeg, decDeg)
		 *   - FOV width/height in degrees maps to (0…1, 0…1) in image fraction
		 *   - RA offset is divided by cos(dec)
		 *
		 * Called once when the OSD viewer is first created.
		 */
		function setupCoordOverlay() {
			var coordsEl = document.getElementById('osd-coords');
			var raEl     = document.getElementById('osd-coords-ra');
			var decEl    = document.getElementById('osd-coords-dec');
			var zoomEl   = document.getElementById('osd-coords-zoom');
			if (!coordsEl || !viewer) return;

			// RA/Dec readout formatting (formatRA -> "RA 5h 30m 12.3s",
			// formatDec -> "Dec +41 16 09") both moved to wcs.js as DSWcs.* (W7).
			// They are unit-tested in tests/wcs.test.js and carry the 60.0-rollover
			// carry the old local copies here did NOT. The mouse-move handler below
			// calls DSWcs.formatRA / DSWcs.formatDec directly.

			/**
			 * Converts an OSD viewport point to sky coordinates using the
			 * active variant's sky data. Returns null if sky data is missing.
			 *
			 * @param {OpenSeadragon.Point} viewportPoint - point in OSD viewport coords
			 * @returns {{ ra: number, dec: number } | null}
			 */
			function viewportToSky(viewportPoint) {
				if (!activeVariant || !viewer || !viewer.viewport) return null;

				// Convert viewport coords → image fraction (0–1)
				var imagePoint  = viewer.viewport.viewportToImageCoordinates(viewportPoint);
				// Guard the world deref: getItemAt(0) is null before tiles finish
				// loading and during a swap/teardown, when a queued mouse-move
				// handler can still fire. Bail rather than throw on .getContentSize(). (W4)
				var item = viewer.world.getItemAt(0);
				if (!item) return null;
				var contentSize = item.getContentSize();
				var fx = imagePoint.x / contentSize.x;
				var fy = imagePoint.y / contentSize.y;

				// Prefer full WCS when present — handles rotation correctly and
				// uses the actual plate-solved CD matrix instead of assuming
				// north-up alignment + linear scale. See DSWcs.pixelFracToSky (wcs.js).
				if (placed.wcs) {
					// DSWcs.* — the projection math moved to wcs.js (W7). A bare
					// pixelFracToSky() here is a ReferenceError now that the local
					// copy is gone, which would blank the RA/Dec readout for every
					// WCS-solved variant.
					return DSWcs.pixelFracToSky(fx, fy, placed.wcs);
				}

				// Fallback: flat-sky approximation from sky.fovW/H. Good enough
				// for narrow FOVs when the image is roughly north-up.
				var sky = placed.sky;
				if (!sky || sky.raDeg == null || sky.decDeg == null || !sky.fovW || !sky.fovH) return null;
				var dx = fx - 0.5;
				var dy = fy - 0.5;
				// RA increases east (image-left in standard orientation), so negate dx.
				// cos(dec) corrects RA foreshortening at the field center.
				var cosDec = Math.cos(sky.decDeg * Math.PI / 180);
				var raDeg  = sky.raDeg - (dx * sky.fovW) / cosDec;
				var decDeg = sky.decDeg - (dy * sky.fovH);
				return { ra: raDeg, dec: decDeg };
			}

			/**
			 * Updates the zoom percentage display. Reads the current zoom from
			 * OSD and converts it to a user-friendly percentage where "fit to
			 * screen" = the zoom level when the full image fits the viewport.
			 */
			function updateZoom() {
				if (!viewer) return;
				// The home zoom, where the image fits the viewport, is our 100%.
				// getZoom() is where the view is heading. getZoom(true), the value
				// on screen, is one step behind here: OSD raises 'zoom' as the
				// animation starts.
				var homeZoom = viewer.viewport.getHomeZoom();
				var pct = Math.round((viewer.viewport.getZoom() / homeZoom) * 100);
				zoomEl.textContent = pct + '%';
			}

			// ── Mouse-move handler: update RA/Dec readout ──────────────────
			// OSD's 'mouse-move' event gives us the position in OSD web coords.
			// We convert to viewport coords, then to sky coords.
			// Uses a tracker on the OSD container element for reliable mouse events.
			var osdContainer = document.getElementById('osd-viewer');
			// Held in the initLightbox-scoped coordTracker so destroyViewer can
			// tear it down on the open-failed → reopen path (else a fresh tracker
			// stacks on this same element each cycle — MouseTracker stacking). (W4)
			coordTracker = new OpenSeadragon.MouseTracker({
				element: osdContainer,
				// moveHandler fires on every mouse movement over the OSD canvas.
				moveHandler: function (event) {
					if (!activeVariant) return;
					// hasSky: either full WCS (preferred — rotation-aware, plate-solved)
					// or the simpler sky.raDeg/fovW approximation works.
					var hasSky = !!placed.wcs ||
						(placed.sky && placed.sky.raDeg != null);

					// Show the overlay if we have sky data or just zoom
					if (!coordsEl.hidden) {
						// Already visible — just update
					} else if (hasSky) {
						coordsEl.hidden = false;
					}

					if (hasSky) {
						// Convert the DOM pixel position to OSD viewport coordinates
						var webPoint = new OpenSeadragon.Point(event.position.x, event.position.y);
						var viewportPoint = viewer.viewport.pointFromPixel(webPoint);
						var sky = viewportToSky(viewportPoint);
						if (sky && Number.isFinite(sky.ra)) {   // NaN: an unusable plate solution
							// DSWcs.* — both formatters moved to wcs.js (W7) and carry
							// the 60.0-rollover carry. Bare formatRA() was a
							// ReferenceError; the local formatDec() shipped the
							// un-carried bug the extraction exists to kill.
							raEl.textContent = DSWcs.formatRA(sky.ra);
							decEl.textContent = DSWcs.formatDec(sky.dec);
						}
					} else {
						raEl.textContent = '';
						decEl.textContent = '';
					}
				},
			});
			coordTracker.setTracking(true);

			// ── Zoom handler: update percentage ────────────────────────────
			viewer.addHandler('zoom', function () {
				updateZoom();
				// Show the overlay with just zoom % even without sky data
				if (coordsEl.hidden) coordsEl.hidden = false;
			});

			// Initial zoom display once tiles are loaded
			viewer.addOnceHandler('open', function () {
				updateZoom();
			});

			// Hide when mouse leaves the OSD container. A property, for the same
			// reason as oncontextmenu above.
			osdContainer.onmouseleave = function () {
				// Keep showing zoom only — clear RA/Dec
				raEl.textContent = '';
				decEl.textContent = '';
			};
		}

		/**
		 * Toggles annotation overlay visibility on/off.
		 * Receives no arguments; updates overlays and the toolbar state.
		 * Called by the OSD toolbar "Objects" button click handler.
		 */
		function toggleObjects() {
			endFlash();   // the visitor takes over from the introductory flash
			showingObjects = !showingObjects;
			// Visibility routes through the shared predicate so active category
			// filters survive an off/on cycle of the Objects button (#148).
			applyAnnotationVisibility();
			// The chip bar rides the Objects toggle: filters are meaningless
			// while nothing is shown, so the bar appears and disappears with
			// the overlays rather than sitting as dead chrome. The `hidden`
			// attribute is the one visibility mechanism — it drives the CSS
			// AND keeps the hidden chips out of the focus trap's list
			// (CR-1≡AA-1).
			if (filterChipBar) {
				filterChipBar.hidden = !showingObjects;
			}
			if (objectsBtn) syncToggle(objectsBtn, 'Objects', showingObjects);
		}

		/** toggleGrid — the Sky Grid button's action. */
		function toggleGrid() {
			endFlash();
			showingGrid = !showingGrid;
			applyGridVisibility();
			if (osdGridButton) syncToggle(osdGridButton.element, 'Sky Grid', showingGrid);
		}

		/** endFlash — stop the introductory flash, if it is showing: back to what the buttons say. */
		function endFlash() {
			if (flashTimer === null) return;
			clearTimeout(flashTimer);
			flashTimer = null;
			applyAnnotationVisibility();
			applyGridVisibility();
		}

		/**
		 * Briefly shows annotation overlays when the lightbox first opens
		 * for a variant with annotations. Shows for 2 seconds, then fades
		 * out. Only fires once per page session.
		 *
		 * Operates directly on annotation elements without calling
		 * toggleObjects(), so the toolbar button stays in its normal
		 * rest state throughout the flash.
		 *
		 * @param {Object} variant - Variant data with annotations array
		 */
		function flashAnnotations(variant) {
			if (hasFlashedAnnotations) return;
			// Flash if the variant has annotations OR a grid: it shows what the two
			// buttons are for.
			var hasAnyOverlay = (variant.annotations && variant.annotations.length) || placed.wcs;
			if (!hasAnyOverlay) return;

			// WCAG 2.2.2 / 2.3.3: skip the auto-reveal entirely when the user
			// has expressed a reduced-motion preference. The Objects button is
			// still discoverable in the toolbar, and the visually-hidden
			// catalog list (added by addAnnotations) still surfaces the
			// annotations to assistive tech. Issue #86.
			if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
				hasFlashedAnnotations = true;
				return;
			}
			hasFlashedAnnotations = true;

			// Show annotation overlays + grid directly (no button state change)
			annotationEls.forEach(function (el) {
				el.classList.remove('osd-overlay--hidden');
			});
			if (placed.wcs && gridCanvas) {
				drawGrid();
				gridCanvas.classList.remove('osd-overlay--hidden');
			}
			// Two seconds in full view, after the fade in. Hiding them fades them out.
			flashTimer = setTimeout(endFlash, OVERLAY_FADE + 2000);
		}

		// ── Annotation overlay helpers ───────────────────────────────────────

		/**
		 * Creates OSD overlay elements for the given variant's annotations.
		 * Called after tiles load (via the 'open' handler) so getContentSize()
		 * returns the correct image dimensions.
		 *
		 * @param {Object} variant - Variant data with annotations array
		 */
		/**
		 * buildAccessibleCatalogList — emit a visually-hidden list of every
		 * annotation name (Simbad DSO, ASTAP common name, bright Bayer star)
		 * for the active variant so screen-reader users get the same
		 * identification info as sighted users see in the canvas overlay.
		 * Issue #83.
		 *
		 * Mounted once per addAnnotations call inside #osd-viewer; previous
		 * list (if any) is removed before re-creating so variant switches
		 * don't accumulate stale entries.
		 *
		 * @param {Object} variant
		 */
		function buildAccessibleCatalogList(variant) {
			var osdEl = document.getElementById('osd-viewer');
			if (!osdEl) return;
			// Remove any prior list (variant switch).
			var prior = osdEl.querySelector('.osd-annotation-catalog');
			if (prior) prior.parentNode.removeChild(prior);

			var ul = document.createElement('ul');
			ul.className = 'osd-annotation-catalog visually-hidden';
			ul.setAttribute('aria-label', 'Cataloged objects in this image');

			if (!variant.annotations || !variant.annotations.length) {
				// Empty-state message so AT users hear "no cataloged objects"
				// rather than silence (silent-failure cross-exam).
				var empty = document.createElement('li');
				empty.textContent = 'No cataloged objects in this frame';
				ul.appendChild(empty);
			} else {
				variant.annotations.forEach(function (ann) {
					var li = document.createElement('li');
					var typeHint = ann.source === 'simbad-star' ? 'star' :
					               (ann.type ? '(' + ann.type + ')' : 'object');
					// Format: "<catalog name> — <common name> — <typeHint>" when
					// a colloquial name exists (e.g. "NGC 6960 — Veil Nebula
					// West — (ISM)"). Falls back to "<catalog name> — <typeHint>"
					// when there's no common_name. textContent is the safe
					// sink — name + common_name come from external catalog
					// data and must never reach the HTML setter.
					var label = ann.common_name && ann.common_name !== ann.name
						? ann.name + ' — ' + ann.common_name + ' — ' + typeHint
						: ann.name + ' — ' + typeHint;
					li.textContent = label;
					ul.appendChild(li);
				});
			}
			osdEl.appendChild(ul);
		}

		function addAnnotations(variant) {
			// Set up the gridline canvas + initial draw if this variant has WCS.
			// Idempotent — setupGridCanvas only creates the canvas once per OSD
			// viewer; subsequent calls no-op. drawGrid uses placed.wcs, which
			// placeOnSky sets before anyone invokes us.
			if (placed.wcs) {
				setupGridCanvas();
				applyGridVisibility();   // its button may have been pressed while tiles loaded
			}

			// ── Visually-hidden catalog list for assistive tech (issue #83) ──
			// Annotations on the canvas are aria-hidden=true (decorative
			// positional artifacts). Build a parallel screen-reader-only list
			// of object names so AT users get the same identification info as
			// sighted users. Same data array, single source of truth — drift
			// between the two is impossible.
			//
			// SECURITY: textContent only (per Phase B sec/silent cross-exam).
			// Catalog names from Simbad/ASTAP are external data; using
			// the HTML setter would open an XSS path that doesn't exist today.
			buildAccessibleCatalogList(variant);

			if (!variant.annotations || !variant.annotations.length) return;
			if (!viewer || !viewer.world.getItemAt(0)) return;

			// getContentSize() returns the pixel dimensions of the loaded image.
			// Used to convert fractional positions (0-1) to image-pixel coordinates.
			var imgSize = viewer.world.getItemAt(0).getContentSize();

			// Format the visible label as "<catalog name> — <common name>"
			// when both are present (e.g. "NGC 6960 — Veil Nebula West"),
			// otherwise fall back to just the catalog name. Skips the join
			// when common_name happens to equal name (Pickering's Triangle
			// has only the one alias).
			function formatLabel(ann) {
				return ann.common_name && ann.common_name !== ann.name
					? ann.name + ' — ' + ann.common_name
					: ann.name;
			}

			variant.annotations.forEach(function (ann) {
				if (ann.radius != null && ann.radius > 0) {
					// ── Circle annotation ──────────────────────────────────────
					// ann.radius is a fraction of image WIDTH.
					// Convert to pixels, build a square bounding box (OSD + border-radius:50% = circle).
					var el = document.createElement('div');
					el.className = 'osd-annotation osd-overlay--hidden osd-annotation-circle';
					el.setAttribute('data-annotation-type', 'circle');
					// Source tag lets CSS/future code differentiate DSO circles
					// from stars (once stars ever grow to have radius — none do today).
					el.setAttribute('data-annotation-source', ann.source || 'simbad');
					el.setAttribute('aria-hidden', 'true');

					var labelEl = document.createElement('span');
					labelEl.className = 'osd-annotation-label';
					labelEl.textContent = formatLabel(ann);
					el.appendChild(labelEl);

					// Convert the width-fraction radius to pixels.
					// Both the circle's width and height in pixels are the same (it's a circle).
					var rx_px = ann.radius * imgSize.x;

					// imageToViewportRectangle(x, y, w, h) takes image-pixel coordinates
					// and returns a viewport Rect. By passing equal width and height in pixels,
					// the resulting Rect is a visual square — border-radius:50% makes it a circle.
					// No manual aspect correction needed.
					var rect = viewer.viewport.imageToViewportRectangle(
						ann.x * imgSize.x - rx_px,    // left edge in pixels
						ann.y * imgSize.y - rx_px,    // top edge in pixels
						rx_px * 2,                     // width in pixels
						rx_px * 2                      // height in pixels (same = circle)
					);
					viewer.addOverlay({ element: el, location: rect });
					annotationSpots.push({ el: el, label: labelEl, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, r: rect.width / 2 });

				} else {
					// ── Point annotation ───────────────────────────────────────
					// Zero-size div + 7px dot + label. Used for both unsized
					// DSOs and bright Bayer stars (source='simbad-star'); the
					// source attribute lets CSS style the star dots distinctly
					// from generic DSO points (e.g. smaller, diamond marker,
					// gold tint) without touching the JS structure.
					var el = document.createElement('div');
					el.className = 'osd-annotation osd-overlay--hidden';
					el.setAttribute('data-annotation-type', 'point');
					el.setAttribute('data-annotation-source', ann.source || 'simbad');
					el.setAttribute('aria-hidden', 'true');

					var dot = document.createElement('span');
					dot.className = 'osd-annotation-dot';
					var labelEl = document.createElement('span');
					labelEl.className = 'osd-annotation-label';
					labelEl.textContent = formatLabel(ann);
					el.appendChild(dot);
					el.appendChild(labelEl);

					// Convert 0-1 fraction -> image pixels -> OSD viewport coordinates.
					var vpPt = viewer.viewport.imageToViewportCoordinates(
						ann.x * imgSize.x,
						ann.y * imgSize.y
					);
					viewer.addOverlay({ element: el, location: vpPt });
					annotationSpots.push({ el: el, label: labelEl, x: vpPt.x, y: vpPt.y, r: 0 });
				}

				// Filter-bucket stamp (issue #148): `el` is var-hoisted across
				// both creation branches, so one stamp here covers circles and
				// points alike. applyAnnotationVisibility() reads this back.
				el.setAttribute('data-object-category', categoryFor(ann));
				annotationEls.push(el);
			});

			// Build the filter chip bar for this variant's mix of categories.
			// Runs after the elements exist so the counts match what's on
			// screen; single-category variants get no bar (nothing to filter).
			buildFilterChips(variant);
			placeAnnotationLabels();        // after the chips: they reset what is filtered out

			// Reconcile element visibility with the CURRENT toggle state. This
			// runs in swapTileSource's deferred 'open' handler, and the Objects
			// toolbar button stays clickable during the tile-load gap — a user
			// can re-toggle Objects on before this code runs (QA 2026-08-07,
			// CR-2/AA-1 cross-exam traced the race). Elements above are created
			// hidden, so without this line that race ends desynced: button
			// pressed, chips visible, annotations invisible.
			applyAnnotationVisibility();
		}

		/**
		 * buildFilterChips — create the per-variant category filter bar
		 * (issue #148). Receives the active variant; counts its annotations
		 * per bucket and renders one toggle chip per present category, in
		 * fixed CATEGORY_ORDER. All categories start active.
		 *
		 * The bar only exists when there are 2+ categories — a single-bucket
		 * variant has nothing to filter, and an always-on lone chip would be
		 * decoration. Visibility (vs existence) is separate: the bar shows
		 * only while the Objects toggle is on, driven by the hidden
		 * ATTRIBUTE (set at creation below and in toggleObjects()) — the
		 * attribute, not a class, so the focus trap's [hidden] filter
		 * excludes the chips whenever the bar is hidden.
		 *
		 * Accessibility: real <button>s with aria-pressed inside a labelled
		 * group — keyboard and screen-reader operable for free. The
		 * visually-hidden catalog list (issue #83) deliberately stays
		 * COMPLETE rather than following the filters: it exists to give AT
		 * users the full identification info, and pruning it in sync would
		 * subtract information to mirror a visual convenience.
		 *
		 * Hidden-state mechanism: the `hidden` ATTRIBUTE, not a CSS class —
		 * the lightbox focus trap filters focusables by [hidden] specifically
		 * (see its comment), so a class-hidden bar would leave unfocusable
		 * buttons in the trap's list and break Tab wrapping in both
		 * directions (QA 2026-08-07, CR-1≡AA-1). Same pattern as
		 * `.osd-coords[hidden]` and the lightbox itself.
		 */
		function buildFilterChips(variant) {
			removeFilterChips();
			// Reset to all-active for the new variant — filters never leak
			// across variant switches.
			activeCategories = {};

			var counts = {};
			(variant.annotations || []).forEach(function (ann) {
				var cat = categoryFor(ann);
				counts[cat] = (counts[cat] || 0) + 1;
			});
			var present = CATEGORY_ORDER.filter(function (cat) { return counts[cat]; });
			present.forEach(function (cat) { activeCategories[cat] = true; });
			if (present.length < 2) return;

			var bar = document.createElement('div');
			bar.className = 'osd-filter-chips';
			bar.setAttribute('role', 'group');
			// "visible object markers", not "identified objects": the chips
			// filter the visual overlays only — the AT catalog list stays
			// complete — so the label must not promise AT-perceivable
			// filtering it can't deliver (AA-3).
			bar.setAttribute('aria-label', 'Filter visible object markers by type');
			// Rides the Objects toggle from birth. In the common path
			// showingObjects is false here (clearAnnotations reset it); in the
			// re-toggle-during-tile-load race it is already true and the bar
			// must appear immediately — see the reconcile note in
			// addAnnotations.
			bar.hidden = !showingObjects;

			present.forEach(function (cat) {
				var chip = document.createElement('button');
				chip.type = 'button';
				chip.className = 'osd-filter-chip';
				chip.setAttribute('aria-pressed', 'true');
				chip.setAttribute('data-category', cat);
				// Label text + count in a muted span — textContent throughout
				// (same no-HTML-setter discipline as the annotation labels).
				chip.textContent = CATEGORY_LABEL[cat];
				var countEl = document.createElement('span');
				countEl.className = 'osd-filter-chip-count';
				countEl.textContent = String(counts[cat]);
				chip.appendChild(countEl);
				// Visually-hidden unit so AT announces "Nebulae, 7 objects"
				// instead of a bare trailing number (AA-4). Kept in content
				// rather than aria-label so the accessible name stays derived
				// from what's actually in the button.
				var unitEl = document.createElement('span');
				unitEl.className = 'visually-hidden';
				unitEl.textContent = ' objects';
				chip.appendChild(unitEl);
				chip.addEventListener('click', function () {
					activeCategories[cat] = !activeCategories[cat];
					chip.setAttribute('aria-pressed', activeCategories[cat] ? 'true' : 'false');
					chip.classList.toggle('osd-filter-chip--off', !activeCategories[cat]);
					placeAnnotationLabels();        // the names that are left have more room
					applyAnnotationVisibility();
				});
				bar.appendChild(chip);
			});

			// Anchor inside #osd-viewer (position:relative), not the lightbox,
			// so the CSS top/left offsets track the native OSD button group
			// regardless of the top controls bar's height. Safe pattern: the
			// grid canvas and OSD's own controls are children of this element;
			// clicks on the bar never reach the canvas MouseTracker (sibling).
			// removeFilterChips guards parentNode, so viewer teardown wiping
			// the container can't double-remove.
			var osdViewerEl = document.getElementById('osd-viewer');
			if (osdViewerEl) {
				osdViewerEl.appendChild(bar);
				filterChipBar = bar;
			}
		}

		/**
		 * removeFilterChips — drop the current chip bar (variant switch or
		 * lightbox teardown). Chips are per-variant, so rebuild-from-scratch
		 * beats trying to diff them.
		 */
		function removeFilterChips() {
			if (filterChipBar && filterChipBar.parentNode) {
				filterChipBar.parentNode.removeChild(filterChipBar);
			}
			filterChipBar = null;
		}

		/**
		 * applyAnnotationVisibility — the single visibility predicate for
		 * annotation overlays: an element is visible iff the Objects toggle is
		 * on AND its category filter is active. Extracted from toggleObjects()
		 * when the filters landed so both the toggle and the chips route
		 * through one rule — two writers of the same class were how the
		 * flash/toggle pair originally desynced.
		 */
		function applyAnnotationVisibility() {
			annotationEls.forEach(function (el) {
				var cat = el.getAttribute('data-object-category');
				var visible = showingObjects && activeCategories[cat] !== false;
				el.classList.toggle('osd-overlay--hidden', !visible);
			});
			if (behind) behind.draw();       // its numbers keep clear of the names
		}

		/**
		 * placeAnnotationLabels — puts each name where it covers no other name and no
		 * dot: right of its own dot or above its circle as long as there is room, on
		 * another side if not. The largest object chooses first. A name without room waits until zooming in makes some.
		 * Runs when the names are made, when a zoom has ended, and when the filters or
		 * the window change. The view may be anywhere: only distances count.
		 */
		function placeAnnotationLabels() {
			if (!viewer || !annotationSpots.length) return;
			// How many pixels a viewport unit, the width of the picture, takes on screen.
			var scale = viewer.viewport.getZoom(true) * viewer.viewport.getContainerSize().x;
			var spots = annotationSpots.filter(function (s) { return activeCategories[s.el.getAttribute('data-object-category')] !== false; })
				.sort(function (a, b) { return b.r - a.r; });
			LabelPlaces.place(spots.map(function (s) {
				var x = s.x * scale, y = s.y * scale, r = s.r * scale, w = s.label.offsetWidth, h = s.label.offsetHeight;
				// The distances are those of .osd-annotation-label in main.css.
				if (r) return { mark: null, places: {
					above: [x - w / 2, x + w / 2, y - r - 2 - h, y - r - 2],
					below: [x - w / 2, x + w / 2, y + r + 2, y + r + 2 + h],
				} };
				return { mark: [x - 5, x + 5, y - 5, y + 5], places: {
					right: [x + 9, x + 9 + w, y - h / 2, y + h / 2],
					left:  [x - 9 - w, x - 9, y - h / 2, y + h / 2],
					above: [x - w / 2, x + w / 2, y - 7 - h, y - 7],
					below: [x - w / 2, x + w / 2, y + 7, y + 7 + h],
					'right above': [x + 5, x + 5 + w, y - 5 - h, y - 5],
					'right below': [x + 5, x + 5 + w, y + 5, y + 5 + h],
					'left above':  [x - 5 - w, x - 5, y - 5 - h, y - 5],
					'left below':  [x - 5 - w, x - 5, y + 5, y + 5 + h],
				} };
			})).forEach(function (side, i) { spots[i].label.setAttribute('data-side', side || 'none'); });
		}

		/**
		 * Removes all annotation overlays from the viewer.
		 * Called before switching to a different variant's tiles.
		 */
		function clearAnnotations() {
			// Cancel any pending flash timers so they don't fire against
			// the next variant's annotation elements after a switch.
			clearTimeout(flashTimer);
			flashTimer = null;

			annotationEls.forEach(function (el) {
				if (viewer) viewer.removeOverlay(el);
				if (el.parentNode) el.parentNode.removeChild(el);
			});
			annotationEls = [];
			annotationSpots = [];
			showingObjects = false;
			showingGrid = false;
			if (objectsBtn) syncToggle(objectsBtn, 'Objects', false);
			if (osdGridButton) syncToggle(osdGridButton.element, 'Sky Grid', false);
			clearMoon();
			clearBehind();
			// Chip bar is per-variant — drop it with the annotations it
			// filtered; addAnnotations builds the next variant's bar (#148).
			removeFilterChips();
			// Clear + hide the grid canvas (matches the toggle state reset).
			// The canvas itself stays in the DOM and gets re-used + redrawn
			// when addAnnotations runs against the next variant.
			clearGrid();
			// Remove the visually-hidden catalog list (issue #83) so a variant
			// switch doesn't leave the previous variant's names announced to AT.
			var osdEl = document.getElementById('osd-viewer');
			var prior = osdEl && osdEl.querySelector('.osd-annotation-catalog');
			if (prior) prior.parentNode.removeChild(prior);
		}

		// ── Revision filmstrip helpers ───────────────────────────────────────

		/**
		 * Renders revision buttons in the filmstrip strip below the OSD viewer.
		 *
		 * Each button shows the revision's label (e.g. "v2 — PixInsight reprocess").
		 * The active revision gets the .active class (accent border via CSS).
		 * Clicking a button swaps the OSD tile source to that revision's DZI,
		 * updates the note text, and calls history.replaceState to update the URL.
		 *
		 * When the variant has 0 or 1 revisions, the filmstrip stays hidden —
		 * there's nothing to switch between.
		 *
		 * @param {Object} variant  - The active variant object
		 * @param {Object|null} currentRevision - The initially active revision
		 */
		function renderFilmstrip(variant, currentRevision) {
			if (!revisionStrip || !revisionNote) return;

			// Clear any previous filmstrip content from a prior lightbox open
			clearFilmstrip();

			var revisions = variant.revisions || [];

			// Only show the filmstrip when there are 2+ revisions to choose from.
			// A single revision means there's only one processing version — no toggle needed.
			if (revisions.length < 2) return;

			// Build one button per revision
			revisions.forEach(function (rev) {
				var btn = document.createElement('button');
				btn.className = 'revision-btn';
				btn.textContent = rev.label;

				// Mark the initially active revision
				if (currentRevision && rev.id === currentRevision.id) {
					btn.classList.add('active');
				}

				// Click handler — swap the OSD tile source to this revision's DZI
				btn.addEventListener('click', function () {
					switchRevision(variant, rev);
				});

				revisionStrip.appendChild(btn);
			});

			// Show the filmstrip and the processing note for the active revision
			revisionStrip.hidden = false;
			if (currentRevision && currentRevision.note) {
				revisionNote.textContent = currentRevision.note;
				revisionNote.hidden = false;
			}
		}

		/**
		 * Switches the lightbox to display a different revision's tiles.
		 *
		 * Called when the user clicks a filmstrip button. This:
		 *   1. Opens the new revision's DZI in OSD (seamless tile swap)
		 *   2. Updates the active button styling in the filmstrip
		 *   3. Updates the note text below the filmstrip
		 *   4. Resets the annotation toggle (annotated DZI may differ per revision)
		 *   5. Updates the URL via history.replaceState
		 *
		 * @param {Object} variant  - The parent variant (for fallback URLs and annotations)
		 * @param {Object} revision - The revision to switch to
		 */
		function switchRevision(variant, revision) {
			if (!revision) return;
			// No viewer: the last revision failed to load and took it down, or the
			// viewer script itself never arrived. Start again with this one, or
			// the strip's buttons would do nothing.
			if (!viewer) { openLightbox(variant.id, lastTrigger, revision.id); return; }

			activeRevision = revision;

			// Swap tile source — OSD handles this seamlessly, loading new tiles
			// into the existing viewport without destroying the viewer instance.
			// Annotations are variant-level (same across all revisions of the same
			// raw data), so swapTileSource rebuilds them from the variant. It also
			// re-runs setupObjectsButton (idempotent for the same variant) and is
			// token-guarded so a fast revision-then-variant sequence can't cross-
			// paint. flash=false — no auto-reveal on a revision toggle. (W4)
			var newDzi = revision.dzi_url || variant.dziUrl;
			swapTileSource(newDzi, variant, false);

			// Reset annotation toggle state since the annotated DZI may
			// differ between revisions
			showingAnnotated = false;
			if (annotBtn) {
				var newAnnotDzi = revision.annotated_dzi_url || variant.annotatedDziUrl;
				annotBtn.hidden = !newAnnotDzi;
				annotBtn.textContent = 'Show Annotations';
				annotBtn.setAttribute('aria-pressed', 'false');
			}

			// Update filmstrip active state — remove .active from all buttons,
			// add it to the one matching this revision
			var buttons = revisionStrip.querySelectorAll('.revision-btn');
			var revisions = variant.revisions || [];
			for (var i = 0; i < buttons.length; i++) {
				// Buttons are rendered in the same order as revisions array,
				// so index correspondence tells us which button matches which revision
				if (revisions[i] && revisions[i].id === revision.id) {
					buttons[i].classList.add('active');
				} else {
					buttons[i].classList.remove('active');
				}
			}

			// Update the note text below the filmstrip
			if (revisionNote) {
				if (revision.note) {
					revisionNote.textContent = revision.note;
					revisionNote.hidden = false;
				} else {
					revisionNote.textContent = '';
					revisionNote.hidden = true;
				}
			}

			// Update URL to reflect the new revision
			updateUrlState(variant.id, revision);
		}

		/**
		 * Clears the filmstrip — removes all buttons and hides the containers.
		 * Called when closing the lightbox and before rendering a new filmstrip.
		 */
		function clearFilmstrip() {
			if (revisionStrip) {
				revisionStrip.textContent = '';
				revisionStrip.hidden = true;
			}
			if (revisionNote) {
				revisionNote.textContent = '';
				revisionNote.hidden = true;
			}
		}

		/**
		 * Updates the URL query parameter to reflect the current lightbox state.
		 *
		 * Format: ?r=variantId:revisionId (e.g. ?r=narrowfield:v2)
		 * When no revision is active: ?r=variantId (e.g. ?r=default)
		 *
		 * Uses history.replaceState (not pushState) so switching revisions
		 * doesn't pollute the browser back-button history — the filmstrip
		 * is a view-state toggle, not a navigation event.
		 *
		 * @param {string} variantId - The active variant's ID
		 * @param {Object|null} revision - The active revision, or null
		 */
		function updateUrlState(variantId, revision) {
			if (!window.history || !history.replaceState) return;

			var url = new URL(window.location);
			var rValue = variantId;
			if (revision) {
				rValue += ':' + revision.id;
			}
			url.searchParams.set('r', rValue);
			history.replaceState(null, '', url.pathname + '?' + url.searchParams.toString() + url.hash);
		}

		// ── Close lightbox ───────────────────────────────────────────────────
		function closeLightbox() {
			// Build a new viewer for every opening. A viewer kept while hidden
			// resizes to 1x1, or misses a turn of the phone, and either way shows
			// the picture at the wrong zoom when it comes back (155% on a phone).
			// Little is lost: OSD drops its tiles on every open() anyway.
			destroyViewer();
			lightbox.hidden = true;
			document.body.style.overflow = '';

			// Clear the revision filmstrip so it doesn't show stale buttons
			// the next time the lightbox opens for a different variant
			clearFilmstrip();

			// Remove the ?r= query parameter from the URL so a page reload
			// doesn't re-open the lightbox unexpectedly
			if (window.history && history.replaceState) {
				var url = new URL(window.location);
				url.searchParams.delete('r');
				// Build clean URL: pathname + remaining params (if any) + hash
				var cleanUrl = url.pathname;
				var remaining = url.searchParams.toString();
				if (remaining) cleanUrl += '?' + remaining;
				if (url.hash) cleanUrl += url.hash;
				history.replaceState(null, '', cleanUrl);
			}

			// Return focus to the trigger that opened the lightbox
			// so keyboard users aren't stranded
			if (lastTrigger) lastTrigger.focus();
			lastTrigger    = null;
			activeVariant  = null;
			activeRevision = null;
		}

		// ── bfcache restore cleanup ──────────────────────────────────────────
		// When the user navigates away with the lightbox open and hits the back
		// button, the browser restores the page from bfcache — with body scroll
		// still locked. The pageshow event fires on bfcache restore (persisted=true)
		// and lets us clean up the leftover state.
		window.addEventListener('pageshow', function (e) {
			if (e.persisted && !lightbox.hidden) {
				closeLightbox();
			}
		});

		// ── Event wiring ─────────────────────────────────────────────────────
		// Wire up all zoom triggers — each has a data-variant attribute that
		// tells us which variant's DZI to load. querySelectorAll returns all
		// .zoom-trigger buttons on the page (one for single-variant, one per
		// variant section for multi-variant).
		Array.prototype.forEach.call(triggers, function (trigger) {
			trigger.addEventListener('click', function () {
				var variantId = this.getAttribute('data-variant');
				openLightbox(variantId, this);
			});
			// Zoom INTENT, not action: a hover or keyboard focus on a trigger is
			// the earliest honest signal the visitor may zoom, so start the OSD
			// download then — the click that follows typically finds it ready.
			// pointerenter covers mouse and pen; touch has no hover, so touch
			// users pay the load on tap (the click path above). Rejections are
			// swallowed here on purpose: a warm-up that fails is not an error the
			// visitor needs to see. If they do zoom, the click reports the outcome:
			// of this same download if it is still in flight, or of a fresh one if
			// this one already failed. Each listener is one-shot, so a trigger
			// starts at most two warm-ups (one hover, one focus) even on a page
			// whose hash genuinely mismatches; after that only a click retries.
			var warm = function () { loadOsd().then(null, function () {}); };
			trigger.addEventListener('pointerenter', warm, { once: true });
			trigger.addEventListener('focus', warm, { once: true });
		});
		if (closeBtn) closeBtn.addEventListener('click', closeLightbox);

		// ── Background (backdrop) click ──────────────────────────────────────
		// The OSD viewer and controls sit on top of the full-viewport lightbox;
		// a click whose target is the lightbox element itself landed on the
		// letterbox backdrop, not on any control. Deliberately REFOCUS the close
		// button rather than close the lightbox: the deep-zoom view is expensive
		// state to rebuild and a stray letterbox click mid-pan shouldn't discard
		// it. Refocusing also re-arms the focus trap if the backdrop click blurred
		// a control to <body>. (Alternative — close-on-backdrop — rejected for the
		// state-loss reason; Escape and the Close button remain the dismiss paths.) (W4)
		lightbox.addEventListener('click', function (e) {
			if (e.target === lightbox && closeBtn) closeBtn.focus();
		});

		// ── Keyboard navigation + focus trap ─────────────────────────────────
		// Handled at the document level so the user doesn't need to click into
		// the viewer first — any key press while the lightbox is open works.
		//
		// Tab / Shift+Tab: focus trap — cycle only through lightbox controls
		// Arrow keys: pan the viewport by 10% per press
		// + / = : zoom in  |  - / _ : zoom out
		// Escape: close lightbox
		document.addEventListener('keydown', function (e) {
			if (lightbox.hidden) return;

			// ── Focus trap ─────────────────────────────────────────────────────
			if (e.key === 'Tab') {
				var focusable = Array.prototype.slice.call(
					lightbox.querySelectorAll(
						':is(button, [role="button"], a[href], [tabindex="0"]):not([disabled], [tabindex="-1"])'
					)
				).filter(function (el) {
					// Drop anything hidden via the `hidden` attribute or nested
					// inside a `[hidden]` ancestor. closest('[hidden]') matches the
					// element itself AND any hidden ancestor, so it covers both.
					// We deliberately use the attribute rather than offsetParent:
					// the lightbox is position:fixed, so its descendants have a null
					// offsetParent even when fully visible — an offsetParent test
					// would wrongly drop every control. The annotate button is
					// `hidden` whenever the active variant has no annotated DZI, and
					// the whole lightbox is `hidden` between opens, so without this
					// filter Tab could land on an invisible control. (W4)
					return !el.closest('[hidden]');
				});
				if (focusable.length === 0) { e.preventDefault(); return; }
				var first = focusable[0];
				var last  = focusable[focusable.length - 1];
				if (e.shiftKey) {
					if (document.activeElement === first) { e.preventDefault(); last.focus(); }
				} else {
					if (document.activeElement === last) { e.preventDefault(); first.focus(); }
				}
				return;
			}

			if (e.key === 'Escape') { closeLightbox(); return; }

			// Remaining shortcuts require the viewer to be initialised
			if (!viewer) return;

			var vp      = viewer.viewport;
			var panStep = 0.1; // fraction of viewport per keypress

			switch (e.key) {
				case 'ArrowLeft':
					e.preventDefault();
					vp.panBy(new OpenSeadragon.Point(-panStep, 0));
					break;
				case 'ArrowRight':
					e.preventDefault();
					vp.panBy(new OpenSeadragon.Point(panStep, 0));
					break;
				case 'ArrowUp':
					e.preventDefault();
					vp.panBy(new OpenSeadragon.Point(0, -panStep));
					break;
				case 'ArrowDown':
					e.preventDefault();
					vp.panBy(new OpenSeadragon.Point(0, panStep));
					break;
				case '+':
				case '=':
					vp.zoomBy(1.4);
					vp.applyConstraints();
					break;
				case '-':
				case '_':
					vp.zoomBy(1 / 1.4);
					vp.applyConstraints();
					break;
			}
		});

		// ── Auto-open from URL state ─────────────────────────────────────────
		// If the URL contains ?r=variantId or ?r=variantId:revisionId, auto-open
		// the lightbox at that state. This supports shareable deep links into
		// specific revision views.
		//
		// Format: ?r=narrowfield:v2  → open narrowfield variant at revision v2
		//         ?r=default         → open default variant at its final revision
		//
		// The trigger element is found by matching [data-variant="variantId"]
		// so focus return on close still works correctly.
		(function autoOpenFromUrl() {
			var params = new URLSearchParams(window.location.search);
			var rParam = params.get('r');
			if (!rParam) return;

			// Split on the first colon: "narrowfield:v2" → ["narrowfield", "v2"]
			// A bare "default" (no colon) means open that variant at its final revision.
			var colonIdx  = rParam.indexOf(':');
			var variantId = colonIdx === -1 ? rParam : rParam.substring(0, colonIdx);
			var revId     = colonIdx === -1 ? null   : rParam.substring(colonIdx + 1);

			// Validate: the variant must exist in our data
			if (!variantMap[variantId]) return;

			// Find the matching zoom trigger so focus can return to it on close.
			// querySelectorAll returns all .zoom-trigger buttons; we want the one
			// whose data-variant matches our variant ID.
			var matchingTrigger = null;
			Array.prototype.forEach.call(triggers, function (t) {
				if (t.getAttribute('data-variant') === variantId) {
					matchingTrigger = t;
				}
			});

			openLightbox(variantId, matchingTrigger, revId || undefined);
		})();
	}


	// ═══════════════════════════════════════════════════════════════════════════
	//  ALADIN LITE — Sky atlas widget
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * atlasFootprint — receives variant sky/WCS data and the atlas width/height
	 * ratio. Returns its corner coordinates, optional solved center and starting
	 * view width. Reuses the image projection rather than a separate rotation
	 * approximation; fitting the solved bounds keeps wider frames such as
	 * Pleiades from being clipped by the old target-based starting zoom.
	 */
	function atlasFootprint(sky, wcs, aspect) {
		// Use the same plate solution as the image's coordinate readout.
		// The separate sky fields can describe the target or equipment,
		// rather than this image's framing, and omit its rotation.
		var corners = null;
		if (wcs) {
			corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(function (corner) {
				var point = DSWcs.pixelFracToSky(corner[0], corner[1], wcs);
				return [point.ra, point.dec];
			});
			if (wcs._degenerate || !corners.every(function (corner) {
				return Number.isFinite(corner[0]) && Number.isFinite(corner[1]);
			})) throw new Error('The image plate solution cannot define its sky footprint.');
		} else if (sky.fovW && sky.fovH && sky.raDeg != null && sky.decDeg != null) {
			// Unsolved images retain the approximate, north-up footprint.
			// RA offset includes cos(dec) for high-declination fields.
			var hw     = sky.fovW / 2;
			var hh     = sky.fovH / 2;
			var cosDec = Math.cos(sky.decDeg * Math.PI / 180);
			var dRa    = hw / cosDec;

			corners = [
				[sky.raDeg + dRa, sky.decDeg + hh],
				[sky.raDeg - dRa, sky.decDeg + hh],
				[sky.raDeg - dRa, sky.decDeg - hh],
				[sky.raDeg + dRa, sky.decDeg - hh],
			];
		}

		var center = null;
		var fov = sky.fovDeg || 1.5;
		if (wcs) {
			if (!Number.isFinite(aspect) || aspect <= 0) throw new Error('Sky atlas has no visible area.');
			center = DSWcs.pixelFracToSky(0.5, 0.5, wcs);
			var width = Math.abs(wcs.cd11) * wcs.imgW + Math.abs(wcs.cd12) * wcs.imgH;
			var height = Math.abs(wcs.cd21) * wcs.imgW + Math.abs(wcs.cd22) * wcs.imgH;
			fov = Math.max(fov, 1.1 * width, 1.1 * height * aspect);
		}
		return { corners: corners, center: center, fov: fov };
	}

	/**
	 * initAladin — lazy-loads Aladin Lite via IntersectionObserver for one variant.
	 *
	 * Called once per variant that has sky data. Each variant's sky object includes
	 * a containerId pointing to its unique <div> in the template (e.g.
	 * "aladin-default", "aladin-narrowfield"). Multi-variant pages can have
	 * multiple sky atlases at different coordinates.
	 *
	 * Receives the variant's sky object. Expects:
	 *   sky.containerId  — DOM id of the Aladin container div
	 *   sky.aladinTarget — Simbad-resolvable name (e.g. "M42")
	 *   sky.fovDeg       — field of view in degrees
	 *   sky.raDeg        — RA in decimal degrees (for FoV rectangle)
	 *   sky.decDeg       — Dec in decimal degrees
	 *   sky.fovW         — camera FoV width in degrees
	 *   sky.fovH         — camera FoV height in degrees
	 *
	 * The Aladin Lite library (~1MB) is loaded via dynamic import() only
	 * when the widget scrolls near the viewport (300px margin).
	 *
	 * @param {Object} sky - The variant's sky data object from the JSON bridge
	 * @param {Object|null} wcs - The same variant's optional plate solution
	 * @returns {void} The observer constructs the atlas when it approaches view.
	 */
	function initAladin(sky, wcs) {
		var el = document.getElementById(sky.containerId);
		if (!el || !sky.aladinTarget) return;

		// IntersectionObserver defers initialisation until the widget is
		// near the viewport — saves ~1MB of JS on pages where the user
		// never scrolls down to the sky atlas section.
		var observer = new IntersectionObserver(function (entries, obs) {
			if (!entries[0].isIntersecting) return;
			obs.disconnect();

			(async function () {
				try {
					// Dynamic import() loads Aladin Lite from a self-hosted copy.
					// Self-hosted (not CDN) so we can serve the WASM binary as a
					// separate .wasm file with correct MIME type — avoids needing
					// 'unsafe-eval' in the CSP for Firefox's sync WASM fallback.
					// Version: 3.8.2 — the filename carries the version so the
					// /assets/js/* immutable cache rule can apply safely (a version
					// bump changes the URL, so caches never serve a stale pair). Keep
					// this path, the two aladin-3.8.2.* files, and the NOTICE + image.njk
					// version cross-ref in sync when bumping (council W1, 2026-07-13).
					var mod = await import('/assets/js/aladin-3.8.2.js');
					var A = mod.default;

					// A.init is a Promise that resolves once the WASM module
					// has been fetched and instantiated. Must await it before
					// calling A.aladin() — the widget constructor accesses
					// WASM exports (WebClient) that aren't available until init
					// completes. Without this, the 1.4MB network fetch for the
					// .wasm file creates a race that the constructor always loses.
					await A.init;

					// Mark the container as a labelled landmark region so screen
					// readers announce it as a sky atlas rather than generic content.
					// role=region (NOT application): application-mode hands arrow/tab
					// keys straight to the widget, but this container div is not
					// focusable and Aladin wires its own keyboard on inner canvases —
					// so application mode traps AT users on an element that ignores
					// their keys. region is the correct passive-landmark role. (W5)
					el.setAttribute('role', 'region');
					el.setAttribute('aria-label', 'Interactive sky atlas — ' + sky.aladinTarget);

					// Initialise the Aladin Lite widget. A.aladin() is synchronous
					// (returns the instance directly, not a Promise).
					var footprint = atlasFootprint(sky, wcs, el.clientWidth / el.clientHeight);
					var aladin = A.aladin('#' + sky.containerId, {
						log: false,            // by default Aladin reports the address of the page to CDS
						survey: 'P/DSS2/color',
						fov: footprint.fov,
						target: footprint.center ? footprint.center.ra + ' ' + footprint.center.dec : sky.aladinTarget,
						showReticle: false,
						showZoomControl: true,
						showFullscreenControl: false,
						showLayersControl: false,
						showGotoControl: false,
					});


					// Aladin gives its zoom buttons no name.
					el.querySelectorAll('button.aladin-zoom-in').forEach(function (b) { b.setAttribute('aria-label', 'Zoom in'); });
					el.querySelectorAll('button.aladin-zoom-out').forEach(function (b) { b.setAttribute('aria-label', 'Zoom out'); });

					if (footprint.corners) {
						var overlay = A.graphicOverlay({
							color:     'rgba(100, 210, 220, 0.7)',
							lineWidth: 1.5,
						});
						aladin.addOverlay(overlay);
						overlay.add(A.polygon(footprint.corners));
					}

				} catch (e) {
					// If import() / A.init / WASM instantiation / overlay
					// construction fails, log the actual error so DevTools
					// surfaces what broke, then show a user-facing fallback
					// instead of a blank widget. Without the console.error,
					// every failure mode looked identical (CDN outage, MIME
					// mismatch, API drift after upgrade, ReferenceError in
					// the try-body) — impossible to triage in the field.
					// Issue #85.
					console.error('Aladin init failed:', e);
					var msg = document.createElement('div');
					msg.className = 'aladin-na';
					msg.setAttribute('role', 'status');     // a11y: AT announces on inject
					msg.setAttribute('aria-live', 'polite');
					msg.textContent = 'Sky atlas unavailable.';
					el.textContent = '';
					el.appendChild(msg);
				}
			})();
		}, { rootMargin: '300px' });

		observer.observe(el);
	}


	// ═══════════════════════════════════════════════════════════════════════════
	//  COMPARISON SLIDER — before/after revision comparison
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * initComparisonSliders — builds interactive before/after comparison sliders.
	 *
	 * Finds all .comparison-slider containers on the page and creates the
	 * interactive DOM inside each one:
	 *   - Two stacked images: "after" (full, behind) and "before" (clipped, on top)
	 *   - A vertical handle that the user drags left/right to reveal more of one side
	 *   - Labels identifying the before/after versions
	 *
	 * The "before" image uses CSS `clip-path: inset()` to clip its right edge at the
	 * handle position. This keeps both images pixel-aligned — critical for revision
	 * comparison where processing differences are subtle.
	 *
	 * Supports mouse drag, touch drag, and keyboard (arrow keys) input.
	 * The handle is a focusable element with ARIA slider role for screen readers.
	 */
	function initComparisonSliders() {
		// querySelectorAll returns a NodeList — convert to array for .forEach
		var sliders = document.querySelectorAll('.comparison-slider');
		if (!sliders.length) return;

		// activeSlider: tracks which slider (if any) is being dragged.
		// Set by mousedown/touchstart on a handle, cleared by mouseup/touchend.
		// The shared document-level listeners (below the loop) check this reference
		// instead of each slider registering its own document listeners.
		var activeSlider = null;

		sliders.forEach(function (container) {
			// Read the image URLs and labels from data attributes set by Nunjucks
			var beforeSrc   = container.dataset.before;
			var afterSrc    = container.dataset.after;
			var beforeLabel = container.dataset.beforeLabel;
			var afterLabel  = container.dataset.afterLabel;

			// Both images must exist for the slider to work
			if (!beforeSrc || !afterSrc) return;

			// ── Build the DOM structure ──────────────────────────────────────
			// wrapper: position:relative container holding both images and the handle
			var wrapper = document.createElement('div');
			wrapper.className = 'cs-wrapper';

			// "After" image — sits behind, fully visible. This is the newer revision.
			// loading="lazy" prevents these ~2400px WebPs from loading until the
			// slider is near the viewport (it's usually below the fold).
			var afterImg = document.createElement('img');
			afterImg.src = afterSrc;
			afterImg.alt = afterLabel;
			afterImg.className = 'cs-img cs-img--after';
			afterImg.loading = 'lazy';

			// "Before" image — sits on top, clipped from the right by clip-path.
			// At 50% position, the left half shows "before", right half shows "after".
			var beforeImg = document.createElement('img');
			beforeImg.src = beforeSrc;
			beforeImg.alt = beforeLabel;
			beforeImg.loading = 'lazy';
			beforeImg.className = 'cs-img cs-img--before';

			// Handle — the draggable vertical line with a circular grip.
			// role="slider" + aria attributes let screen readers announce it.
			// tabIndex=0 makes it focusable for keyboard navigation.
			var handle = document.createElement('div');
			handle.className = 'cs-handle';
			handle.setAttribute('role', 'slider');
			handle.setAttribute('aria-label', 'Comparison slider');
			handle.setAttribute('aria-valuemin', '0');
			handle.setAttribute('aria-valuemax', '100');
			handle.setAttribute('aria-valuenow', '50');
			handle.tabIndex = 0;

			// Left/right arrows inside the handle grip for visual affordance
			var grip = document.createElement('span');
			grip.className = 'cs-grip';
			grip.setAttribute('aria-hidden', 'true');
			grip.textContent = '◄ ►';
			handle.appendChild(grip);

			wrapper.appendChild(afterImg);
			wrapper.appendChild(beforeImg);
			wrapper.appendChild(handle);

			// ── Labels — "v1 — First light" / "v2 — PixInsight reprocess" ────
			var lBefore = document.createElement('span');
			lBefore.className = 'cs-label cs-label--before';
			lBefore.textContent = beforeLabel;
			var lAfter = document.createElement('span');
			lAfter.className = 'cs-label cs-label--after';
			lAfter.textContent = afterLabel;
			wrapper.appendChild(lBefore);
			wrapper.appendChild(lAfter);

			// Replace the <noscript> content with the interactive slider
			container.textContent = '';
			container.appendChild(wrapper);

			// ── Slider interaction ───────────────────────────────────────────
			// position: percentage from left (0 = all "after", 100 = all "before")
			var position = 50;

			/**
			 * Set the slider position.
			 * Clamps to 0–100, updates the clip-path on the before image,
			 * moves the handle, and updates the ARIA value.
			 *
			 * @param {number} pct - Percentage from the left edge (0–100)
			 */
			function setPosition(pct) {
				pct = Math.max(0, Math.min(100, pct));
				position = pct;
				// clip-path: inset(top right bottom left)
				// We clip from the right edge by (100 - pct)% to reveal that much "after"
				beforeImg.style.clipPath = 'inset(0 ' + (100 - pct) + '% 0 0)';
				handle.style.left = pct + '%';
				handle.setAttribute('aria-valuenow', Math.round(pct));
			}

			// Start at 50% — half "before", half "after"
			setPosition(50);

			// slider: object that the shared document-level listeners use to
			// call back into this closure. onMove converts a clientX pixel
			// position to a 0–100 percentage relative to this slider's wrapper,
			// then calls setPosition. This avoids each slider registering its
			// own document-level mousemove/touchmove listeners (4N → 4 total).
			var slider = {
				onMove: function (clientX) {
					var rect = wrapper.getBoundingClientRect();
					setPosition(((clientX - rect.left) / rect.width) * 100);
				}
			};

			// ── Mouse drag ──────────────────────────────────────────────────
			// mousedown on the handle sets this slider as the active one.
			// Document-level move/up listeners are shared across all sliders
			// (registered once outside the loop — see below).
			handle.addEventListener('mousedown', function (e) {
				activeSlider = slider;
				e.preventDefault(); // prevent text selection while dragging
			});

			// ── Touch drag ──────────────────────────────────────────────────
			// passive: false allows e.preventDefault() to stop page scrolling
			// while dragging the handle on touch devices
			handle.addEventListener('touchstart', function (e) {
				activeSlider = slider;
				e.preventDefault();
			}, { passive: false });

			// ── Keyboard ────────────────────────────────────────────────────
			// Arrow keys move the slider by 2% per press for fine control
			handle.addEventListener('keydown', function (e) {
				if (e.key === 'ArrowLeft') {
					setPosition(position - 2);
					e.preventDefault();
				}
				if (e.key === 'ArrowRight') {
					setPosition(position + 2);
					e.preventDefault();
				}
			});
		});

		// ── Shared document-level listeners ─────────────────────────────
		// Registered once regardless of slider count. Each listener checks
		// the activeSlider reference (set by mousedown/touchstart above).
		// This avoids accumulating 4N listeners for N sliders.

		// mousemove on document (not wrapper) so dragging continues even if
		// the cursor moves outside the slider during a fast swipe
		document.addEventListener('mousemove', function (e) {
			if (!activeSlider) return;
			activeSlider.onMove(e.clientX);
		});

		document.addEventListener('mouseup', function () {
			activeSlider = null;
		});

		// passive: false on touchmove allows e.preventDefault() to stop
		// page scrolling while the user drags the slider handle horizontally
		document.addEventListener('touchmove', function (e) {
			if (!activeSlider) return;
			e.preventDefault();
			activeSlider.onMove(e.touches[0].clientX);
		}, { passive: false });

		document.addEventListener('touchend', function () {
			activeSlider = null;
		});
	}

}());
