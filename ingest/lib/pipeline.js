/**
 * pipeline.js — Ingest pipeline orchestrator with targeting mode support
 *
 * Processes one ingest job end-to-end. Supports three targeting modes:
 *   new-target   — creates a new top-level gallery entry
 *   add-variant  — adds a variant to an existing target
 *   add-revision — adds a revision to an existing variant
 *
 * Progress is streamed to the browser via SSE events through jobEmit().
 *
 * Performance improvements over the original inline pipeline:
 *   1. Preview + thumbnail WebP generation run in parallel (Promise.all)
 *   2. WebP generation overlaps with the plate-solve + Simbad chain
 *      (both branches run concurrently, results joined with Promise.all)
 *
 * Exports:
 *   runPipeline(jobId, files, body) — the main pipeline function
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');

const { getConfig }    = require('./config');
// exec is required as a NAMESPACE (not destructured) for the same reason the
// three side-effect modules below are: runPipeline binds function-local
// overridable copies of run/runOrThrow (the DI seam), and `const run = deps.run
// || run` would self-reference and throw in the temporal dead zone.
const execLib = require('./exec');
const { jobEmit, isCancelled, CancelledError, withImagesMutex } = require('./jobs');
const { raToStr, decToStr } = require('./coordinates');
const platesolveLib = require('./platesolve');
const { parseXisfWcs, sameShape, fitWcs, wcsForSite, isWcsDegenerate, skyToPixelFrac, buildAnnotations } = platesolveLib;
const { simbadSearch }      = require('./simbad');
const { loadCatalog, lookupSize } = require('./catalog');
const { SUN, parse: parseDistance, display: displayDistance } = require('../public/js/distance');
// These three modules hold every side-effecting dependency the pipeline can be
// run against a fake in tests (see the DI seam at the top of runPipeline). They
// are required as NAMESPACES so runPipeline can bind function-local overridable
// copies WITHOUT a same-name temporal-dead-zone clash (`const foo = deps.foo ||
// foo` self-references and throws). The non-injectable constants (the R2 URLs,
// the images.json path) are pulled out directly here since nothing overrides them.
const imagesLib  = require('./images');
const r2Lib      = require('./r2');
const galleryLib = require('./gallery');
const { BACKGROUNDS, SKY_TILES_JSON, makeSkyTiles, saveSkyTiles } = require('./skyMap');
const { R2_BASE_URL, R2_BUCKET } = r2Lib;
const { IMAGES_JSON }            = galleryLib;
// Namespace require (see the exec note above): validateBuild is injectable via
// the runPipeline deps seam so tests can force a passing/failing build gate.
const validateBuildLib = require('./validateBuild');

// Human-readable reasons for a failed XISF plate-solve read. parseXisfWcs (W3)
// returns { wcs, reason }; this maps the machine `reason` to a message the owner
// can act on — an I/O failure ("re-export the file") reads differently from a
// file that was simply never plate-solved ("solve it in PixInsight first").
const XISF_FAIL_REASONS = {
	io_error:    'the file could not be read (missing or permission denied)',
	no_solution: 'it was never plate-solved',
	no_wcs:      'it is marked solved but carries no CD/CDELT scale keywords',
	invalid_wcs: 'it is marked solved, but its numbers could not be read',
	other_frame: 'its shape is unknown or differs from the JPG, as when one of them is cropped',
};

// ─── paths ──────────────────────────────────────────────────────────────────
// The dustin-space project root is two levels up from lib/ (lib → ingest → project root).
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const GALLERY_DIR  = path.join(PROJECT_ROOT, 'src/assets/img/gallery');

/**
 * normalizeAnnotationName — normalize an object name for dedup comparison.
 *
 * Collapses whitespace, converts all dash variants (em-dash, en-dash) to
 * hyphens, case-folds to lowercase, strips suffixes after " - ".
 * This handles Simbad quirks like "M  42" and manual annotations with
 * em-dashes like "NGC 6992 — Eastern Veil".
 *
 * @param {string} name — annotation name from Simbad or manual input
 * @returns {string} normalized name for comparison
 */
function normalizeAnnotationName(name) {
	return name
		.replace(/[\u2014\u2013]/g, '-')   // em-dash (—) and en-dash (–) to hyphen
		.replace(/\s+/g, ' ')              // collapse whitespace
		.replace(/\s+-\s+.*$/, '')          // strip suffix after " - " (e.g. " — Eastern Veil")
		.trim()
		.toLowerCase();
}

/**
 * isDay — is this a real day of this century, written YYYY-MM-DD? 2026-02-31 is
 * not, and neither is 0026-12-20, which a date box makes of "26".
 */
function isDay(text) {
	const d = new Date(`${text}T12:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text && text >= '2000-01-01';
}

/**
 * allSettledOrThrow — like Promise.all, but a failure waits until the others have
 * finished too. The job's clean-up runs right after: a branch still at work would
 * leave a file behind it, and log lines after the job's last one.
 *
 * @param {Promise[]} branches
 * @param {function} [onFailure] — called at once when a branch fails
 * @returns {Promise<Array>} their results in order; throws the first failure
 */
async function allSettledOrThrow(branches, onFailure = () => {}) {
	let failure = null;
	const results = await Promise.all(branches.map(branch =>
		branch.catch(err => { failure = failure || { err }; onFailure(); })));
	if (failure) throw failure.err;
	return results;
}

/**
 * runPipeline — process one ingest job end-to-end.
 *
 * @param {string} jobId — UUID string from POST /api/process
 * @param {object} files — req.files from multer: { jpg: [File], tif: [File], xisf: [File] }
 * @param {object} body  — req.body form fields. Mode-specific fields:
 *
 *   All modes:
 *     slug, title, date (finished), telescope, camera, mount, guider, filterList,
 *     location, software, filterName[], filterFrames[], filterMinutes[],
 *     platesolve, simbad, dzi, gitpush, fov_hint, annotations
 *
 *   new-target only:
 *     catalog, tags, catalogs, featured, description, astrobin_id, ra_deg, dec_deg,
 *     distance (light-years, as typed), acquired
 *
 *   add-variant:
 *     mode='add-variant', parentSlug, variantId, variantLabel, acquired
 *
 *   add-revision:
 *     mode='add-revision', parentSlug, parentVariantId, revisionId,
 *     revisionLabel, revisionNote, isFinal
 */
async function runPipeline(jobId, files, body, deps) {
	// ── dependency-injection seam (W2/W7) ────────────────────────────────────────
	// The optional 4th `deps` argument lets tests exercise the whole orchestrator
	// without touching R2, vips, git, or the checked-in images.json: each member
	// OVERRIDES the real module function when present, otherwise the real import is
	// used. Bound as function-local consts so every existing call site below
	// resolves to the injected fake with no per-call changes. The tests detect this
	// seam by runPipeline's declared arity (>= 4) — so `deps` has NO default value
	// (a defaulted trailing param is excluded from Function.length, which would
	// read 3 and keep the tests skipped); it's normalized to {} on the next line.
	deps = deps || {};
	const getImageDimensions   = deps.getImageDimensions   || imagesLib.getImageDimensions;
	const solveWithAstrometry  = deps.solveWithAstrometry  || platesolveLib.solveWithAstrometry;
	const generatePreviewWebp  = deps.generatePreviewWebp  || imagesLib.generatePreviewWebp;
	const generateThumbWebp    = deps.generateThumbWebp    || imagesLib.generateThumbWebp;
	const generateDzi          = deps.generateDzi          || imagesLib.generateDzi;
	const uploadDziToR2        = deps.uploadDziToR2         || r2Lib.uploadDziToR2;
	const addTarget            = deps.addTarget            || galleryLib.addTarget;
	const addVariant           = deps.addVariant           || galleryLib.addVariant;
	const addRevision          = deps.addRevision          || galleryLib.addRevision;
	const findTarget           = deps.findTarget           || galleryLib.findTarget;
	const slugExists           = deps.slugExists           || galleryLib.slugExists;
	const getGallery           = deps.getGallery           || galleryLib.getGallery;
	const loadGallery          = deps.loadGallery          || galleryLib.loadGallery;
	// The 1200px generator is newer (W6) than the DI test contract, so a caller
	// that injects the 2400px preview generator (a fake/test context) but not the
	// 1200 one falls back to that injected 2400 generator rather than the real
	// vips call — which would fail on a fake/empty source. Production (no deps)
	// still uses the real 1200 generator. Explicit deps.generatePreview1200Webp
	// wins over both when a test wants to assert on it specifically.
	const generatePreview1200Webp = deps.generatePreview1200Webp || deps.generatePreviewWebp || imagesLib.generatePreview1200Webp;
	// exec + build-gate seam (W2). run drives exiftool; runOrThrow drives the git
	// add/commit/push; validateBuild is the pre-push production-build gate. Injected
	// so the gitpush-path tests can fake the build result and capture git calls
	// WITHOUT spawning real git or Eleventy. Production (no deps) uses the reals.
	const run          = deps.run          || execLib.run;
	const runOrThrow   = deps.runOrThrow   || execLib.runOrThrow;
	const validateBuild = deps.validateBuild || validateBuildLib.validateBuild;

	const emit = (type, message) => jobEmit(jobId, { type, message });

	const step = msg => emit('step',     msg);
	const ok   = msg => emit('ok',       msg);
	const warn = msg => emit('warn',     msg);
	const prog = msg => emit('progress', msg);
	// The job's last event. The page stops listening at 'done', so it is sent from
	// the finally block, after the cleanup and its warnings.
	let doneEvent = null;
	// fail() emits an error event and sets the done event so the frontend
	// always receives a terminal event. Without the done event, early
	// returns (missing JPG, duplicate slug, etc.) would deadlock the UI:
	// publish button stays disabled, timer counts forever, status stuck.
	// Also to the server log, because the page may be closed by then.
	const fail = msg => {
		emit('error', msg);
		console.error(`[pipeline] ${msg}`);
		doneEvent = { type: 'done', slug: null, error: msg };
	};
	// Receives the name an image's tiles have in R2; returns the slug of the image
	// in images.json that uses them, or undefined. Another job with the same name
	// can publish while this one uploads.
	const tileOwner = prefix => getGallery().find(target => target.variants.some(variant =>
		[variant, ...(variant.revisions || [])].some(record =>
			[record.dzi_url, record.annotated_dzi_url].includes(`${R2_BASE_URL}/${prefix}.dzi`))))?.slug;
	// The advice for that case, in place of the one to delete the tiles.
	const keepTiles = owner => `Do not delete them: the image "${owner}" in images.json uses them. `
		+ `This job wrote to the same names, so check that image's deep zoom.`;
	// The advice when no image in images.json uses them. That file cannot show a job
	// that has not saved yet, or an image that is only on main, so the user checks.
	const deleteTiles = prefix => `Delete them only if no other job with this name is running, and no image on the live site or in ${IMAGES_JSON} uses this name: `
		+ `"wrangler r2 object delete ${R2_BUCKET}/${prefix}.dzi --remote" for the descriptor, `
		+ `and what is under ${BACKGROUNDS.test(prefix) ? `the prefix "${prefix}_files/"` : `the prefixes "${prefix}_files/" and "sky/${prefix}/"`} via the Cloudflare dashboard or an S3-compatible bulk delete.`;

	const tmpDir = path.join(os.tmpdir(), `ingest-${jobId}`);
	fs.mkdirSync(tmpDir, { recursive: true });

	// Temp WebP paths (jobId-prefixed) live in the outer scope so the finally
	// block can always clean them up on cancel/failure/dup-slug, even if an
	// error fires before the mode-specific rename runs. Set once filePrefix is
	// known (below). Issue #67.
	let previewTmpPath = null, thumbTmpPath = null, preview1200TmpPath = null;

	// Tracks R2 upload state so the cancel handler (catch block below) can tell
	// the owner which tiles are orphaned. R2 has no transactional rollback — a
	// cancel after tiles are uploaded leaves them in the bucket. Null until the
	// DZI upload starts, then { prefix, uploadedCount }. Issue #73.
	let r2OrphanInfo = null;

	// What a job that stops before its commit leaves on this computer and how to
	// remove it. Null until images.json is written; the catch block below shows it.
	let savedEntryMsg = null;

	try {
		// ── 0. determine mode and validate inputs ────────────────────────────
		const mode = body.mode || 'new-target';
		const jpgFile  = files.jpg?.[0];
		const tifFile  = files.tif?.[0];
		const xisfFile = files.xisf?.[0];

		if (!jpgFile) {
			fail('No JPG file provided. JPG is required for preview, thumbnail, and plate-solve.');
			return;
		}

		// Slug is the target slug for new-target, or the parent slug for add-variant/add-revision.
		const slug = mode === 'new-target'
			? (body.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-')
			: (body.parentSlug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
		const title = (body.title || 'Untitled').trim();

		if (!slug) {
			fail(mode === 'new-target' ? 'No slug provided.' : 'No parent slug provided.');
			return;
		}

		// The server keeps images.json in memory, and the user may have edited the
		// file since, for example to remove a cancelled image. Read it again so the
		// checks below see the file as it is. This needs no mutex: the writers in
		// gallery.js wait for no I/O between reading the file and writing it, so a
		// job that starts cannot replace the copy they are changing. Waiting for the
		// mutex would hold a new job up while another one commits.
		loadGallery();

		// Mode-specific IDs and validation.
		let variantId, revisionId, distanceLy, distanceDisplay;

		// The finish date orders the gallery. The last night of exposures is
		// optional, and a version (revision) of a picture has none of its own.
		const today    = new Date().toLocaleDateString('en-CA');   // local, YYYY-MM-DD
		const finished = body.date || today;
		const acquired = mode === 'add-revision' ? '' : (body.acquired || '').trim();
		for (const [what, day] of [['finish date', finished], ['last night of exposures', acquired]]) {
			if (day && !isDay(day)) { fail(`The ${what} "${day}" is not a date (YYYY-MM-DD).`); return; }
		}
		if (finished > today) {
			fail(`The finish date (${finished}) is in the future.`);
			return;
		}
		if (acquired > finished) {
			fail(`The last night of exposures (${acquired}) is after the finish date (${finished}).`);
			return;
		}

		if (mode === 'new-target') {
			// Checked here, before any upload: "When This Light Left" needs it, and
			// GitHub's tests refuse a published picture without one (issue #215).
			const solar = (body.tags || '').trim() === 'solar';   // its only tag, as in the form
			const typed = (body.distance || '').trim();
			if (solar && typed) {
				fail('Leave the distance empty for the Sun, or untick the tag "solar".');
				return;
			}
			distanceLy      = solar ? SUN.ly : parseDistance(typed);
			distanceDisplay = solar ? SUN.display : distanceLy && displayDistance(distanceLy);
			if (!distanceLy) {
				fail('Distance is missing or can\'t be read. Type whole light-years, like 2,400, or like 2.5 million.');
				return;
			}
			step(`Starting pipeline for "${title}" (${slug})`);
			if (slugExists(slug)) {
				fail(`Slug "${slug}" already exists in images.json. Choose a unique slug.`);
				return;
			}
		} else if (mode === 'add-variant') {
			variantId = (body.variantId || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
			if (!variantId) { fail('No variant ID provided.'); return; }
			const target = findTarget(slug);
			if (!target) { fail(`Target "${slug}" not found in images.json.`); return; }
			if (target.variants.some(v => v.id === variantId)) {
				fail(`Variant "${variantId}" already exists on target "${slug}".`);
				return;
			}
			step(`Adding variant "${variantId}" to "${target.title}" (${slug})`);
		} else if (mode === 'add-revision') {
			// Sanitize parentVariantId the same way as other IDs.
			const parentVariantId = (body.parentVariantId || 'default').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
			revisionId = (body.revisionId || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
			if (!revisionId) { fail('No revision ID provided.'); return; }
			const target = findTarget(slug);
			if (!target) { fail(`Target "${slug}" not found in images.json.`); return; }
			const variant = target.variants.find(v => v.id === parentVariantId);
			if (!variant) {
				fail(`Variant "${parentVariantId}" not found on target "${slug}".`);
				return;
			}
			// Array.isArray guard: legacy variants predate revisions[] and may have it
			// undefined, so a bare `.some` here throws a raw TypeError before the mutex
			// even runs. Mirrors the advisory re-check at line ~549 and the authoritative
			// normalization in gallery.js addRevision. A missing revisions[] means zero
			// existing revisions, so the dup-check is simply skipped. Issue W3/SOL-CONF.
			if (Array.isArray(variant.revisions) && variant.revisions.some(r => r.id === revisionId)) {
				fail(`Revision "${revisionId}" already exists on variant "${parentVariantId}".`);
				return;
			}
			variantId = parentVariantId; // used for context in messages
			step(`Adding revision "${revisionId}" to "${target.title}" / ${parentVariantId}`);
		} else {
			fail(`Unknown mode: "${mode}". Expected new-target, add-variant, or add-revision.`);
			return;
		}

		// File prefix determines output filenames for WebP, DZI, and R2 keys.
		// new-target:   slug                    → horsehead-nebula-preview.webp
		// add-variant:  slug-variantId           → horsehead-nebula-widefield-preview.webp
		// add-revision: slug-variantId-revisionId → horsehead-nebula-hoo-v2-preview.webp
		const filePrefix = mode === 'new-target'   ? slug
			: mode === 'add-variant'  ? `${slug}-${variantId}`
			:                           `${slug}-${variantId}-${revisionId}`;

		// IDs can still join to the same name (target "nebula-hoo" versus
		// variant "hoo" of "nebula"). Protect only paths this job writes, and
		// leave all existing URLs in place. A WebP-only job does not claim DZI.
		const outputNames = ['preview.webp', 'preview-1200.webp', 'thumb.webp'].map(suffix => `${filePrefix}-${suffix}`);
		const outputUrls = new Set(outputNames.map(name => `/assets/img/gallery/${name}`));
		if (tifFile && body.dzi === 'true') outputUrls.add(`${R2_BASE_URL}/${filePrefix}.dzi`);
		// Receives no arguments; checks this job's destinations against files and
		// gallery references; returns nothing or throws before an overwrite. Reused before upload
		// and inside the existing gallery mutex so a completed writer is seen.
		const assertUnusedAssets = () => {
			const existingFile = outputNames.find(name => fs.existsSync(path.join(GALLERY_DIR, name)));
			if (existingFile) throw new Error(`Asset "${existingFile}" already exists. Choose a different slug, variant ID, or revision ID.`);
			for (const target of getGallery()) {
				for (const variant of target.variants) {
					for (const record of [variant, ...(variant.revisions || [])]) {
						const collision = [record.thumbnail, record.preview_url, record.preview_1200_url,
							record.full_url, record.annotated_url, record.dzi_url, record.annotated_dzi_url]
							.find(url => outputUrls.has(url));
						if (collision) throw new Error(`Asset "${collision}" is already referenced by "${target.slug}". Choose a different slug, variant ID, or revision ID.`);
					}
				}
			}
		};
		assertUnusedAssets();

		// Assign the jobId-prefixed temp WebP paths now that filePrefix is known.
		// The jobId makes them unique per run so two concurrent same-slug jobs
		// never collide on the temp files either; the ".tmp-" prefix marks them
		// as transient scratch files (the finally block always clears them). Issue #67.
		previewTmpPath     = path.join(GALLERY_DIR, `.tmp-${jobId}-${filePrefix}-preview.webp`);
		preview1200TmpPath = path.join(GALLERY_DIR, `.tmp-${jobId}-${filePrefix}-preview-1200.webp`);
		thumbTmpPath       = path.join(GALLERY_DIR, `.tmp-${jobId}-${filePrefix}-thumb.webp`);

		// Plate-solve and Simbad are skipped for revisions — the data is
		// inherited from the parent variant (same target, same field of view).
		const doPlatesolve = mode !== 'add-revision' && body.platesolve === 'true';
		const doSimbad     = mode !== 'add-revision' && body.simbad === 'true';

		// ── init event: total step count for the progress bar ────────────────
		{
			let totalSteps = 2; // start + images.json write
			if (tifFile)                          totalSteps += 1; // EXIF
			if (doPlatesolve)                     totalSteps += 1; // plate-solve (XISF or astrometry.net)
			if (doPlatesolve && doSimbad)          totalSteps += 1; // Simbad
			totalSteps += 1; // WebP generation (preview + thumb run in parallel, count as 1)
			if (tifFile && body.dzi === 'true')   totalSteps += 2; // DZI + R2
			if (tifFile && body.dzi === 'true' && (mode === 'new-target' ? doPlatesolve : body.isFinal === 'true')) totalSteps += 1; // sky map
			if (body.gitpush === 'true')          totalSteps += 2; // build validation + git push
			jobEmit(jobId, { type: 'init', totalSteps });
		}

		// ── 1. read FITS/EXIF metadata from TIF (optional) ──────────────────
		if (tifFile) {
			step('Reading FITS/EXIF metadata from TIF...');
			const { stdout, error } = await run('exiftool', ['-j', '-a', tifFile.path]);
			if (!error && stdout.trim()) {
				try {
					const parsed = JSON.parse(stdout);
					ok(`Metadata read: ${Object.keys(parsed[0] || {}).length} fields`);
				} catch {
					warn('Could not parse exiftool output; skipping metadata autofill.');
				}
			} else {
				warn('exiftool not installed or returned no data.');
			}
		}

		if (isCancelled(jobId)) throw new CancelledError();

		// ── 2-3. plate-solve + Simbad (parallel with WebP generation) ────────
		// These two branches run concurrently:
		//   skyBranch:  plate-solve (XISF or astrometry.net) → Simbad cone-search → sky data
		//   webpBranch: preview WebP + thumbnail WebP in parallel
		// The branches are joined before DZI generation.

		let anyFailed = false;

		// --- sky branch (plate-solve + Simbad) ---
		const skyBranch = (async () => {
			// The solving stops when the user cancels, or when the job has failed anyway.
			const stopped = () => isCancelled(jobId) || anyFailed;
			let wcs = null;
			let imgW = null, imgH = null;
			let annotations = [];
			// annotations_status is hoisted to skyBranch scope so the return
			// statement always carries it (defaults to 'no_simbad' when the
			// Simbad step is skipped entirely; gets reassigned inside the
			// `if (wcs && doSimbad)` block when Simbad runs). Issue #85.
			let annotationsStatus = 'no_simbad';
				try {
					annotations = JSON.parse(body.annotations || '[]');
				} catch {
					warn('Could not parse annotations JSON; starting with empty list.');
					annotations = [];
				}

			// Read image dimensions once — used by both plate-solve and Simbad.
			// Done early so we can pass them to solveWithAstrometry if needed.
			if (doPlatesolve || doSimbad) {
				const dims = await getImageDimensions(jpgFile.path);
				imgW = dims.width;
				imgH = dims.height;
				if (!imgW || !imgH) {
					warn(`Could not read image dimensions from JPG — plate-solve and Simbad may be inaccurate.`);
				}
			}

			if (doPlatesolve) {
				// Strategy: use uploaded companion XISF first (PixInsight plate
				// solution), then fall back to the astrometry.net API.
				const fovHint = parseFloat(body.fov_hint || '0') || 3.0;

				// ── Try 1: Uploaded XISF companion from PixInsight ──
				if (xisfFile) {
					step('Reading plate solution from uploaded XISF...');
					// parseXisfWcs now returns { wcs, reason } (W3 contract change) —
					// destructure so `wcs` gets the inner solution (or null), not the
					// always-truthy wrapper object that would make `if (wcs)` fire on a
					// failed read and then dereference an undefined ra_deg. `xisfReason`
					// feeds the human failure message in the else branch below.
					const { wcs: xisfWcs, reason, size } = parseXisfWcs(xisfFile.path);
					// The solution counts in the XISF's pixels, everything below in the JPG's.
					wcs = xisfWcs && imgW && imgH ? fitWcs(xisfWcs, size, imgW, imgH) : xisfWcs;
					const xisfReason = xisfWcs && !wcs ? 'other_frame' : reason;

					if (wcs && size && imgW && size.width !== imgW) {
						step(`The JPG is ${(100 * imgW / size.width).toFixed(1)}% as wide as the XISF. It is taken as the same picture resized, not cropped.`);
					}
					if (wcs) {
						ok(`XISF plate-solve: RA=${wcs.ra_deg.toFixed(4)}° Dec=${wcs.dec_deg.toFixed(4)}° scale=${wcs.pixScaleArcsec.toFixed(2)}"/px`);
					} else {
						warn(`XISF uploaded but no usable plate solution: ${XISF_FAIL_REASONS[xisfReason] || xisfReason}.`);
					}
				}

				// ── Try 2: astrometry.net API fallback ──
				if (!wcs) {
					const apiKey = (getConfig().astrometry_api_key || '').trim();
					if (apiKey) {
						if (!imgW || !imgH) {
							warn('Cannot run astrometry.net without image dimensions — skipping.');
						} else {
							step('Falling back to astrometry.net plate-solve...');
							try {
								wcs = await solveWithAstrometry(
									jpgFile.path, apiKey,
									imgW, imgH,
									fovHint,
									msg => prog(msg),
									stopped
								);
								if (wcs) {
									ok(`astrometry.net solve: RA=${wcs.ra_deg.toFixed(4)}° Dec=${wcs.dec_deg.toFixed(4)}° scale=${wcs.pixScaleArcsec.toFixed(2)}"/px`);
								} else if (!stopped()) {
									warn('astrometry.net could not solve the field.');
								}
							} catch (err) {
								warn(`astrometry.net error: ${err.message}`);
							}
						}
					} else {
						warn('No astrometry.net API key configured — skipping fallback solve. Set it in Settings or ingest/config.json.');
					}
				}
			}

			// W3: a degenerate CD matrix (determinant ≈ 0, non-invertible) can't
			// project sky→pixel, so every Simbad annotation would silently drop
			// inside buildAnnotations. Detect it ONCE here, flag the whole solution
			// as wcs_degenerate, warn the owner, and skip the projection — rather
			// than discovering it row-by-row in a server-console-only log. The enum
			// value is registered in validateImages.js so the write isn't rejected.
			const wcsDegenerate = isWcsDegenerate(wcs);
			if (wcs && wcsDegenerate) {
				warn('Plate solution is degenerate (non-invertible CD matrix) — annotations cannot be projected. Marking annotations_status = wcs_degenerate.');
				annotationsStatus = 'wcs_degenerate';
			}

			if (wcs && doSimbad && !wcsDegenerate && !stopped()) {
				step('Querying Simbad for objects in field of view...');
				const effImgW = imgW || 6000;
				const effImgH = imgH || 4000;
				if (!imgW || !imgH) {
					warn(`Could not read image dimensions — using defaults (${effImgW}×${effImgH}). Simbad search radius and annotation positions may be inaccurate.`);
				}
				const fovW = effImgW * wcs.pixScaleDeg;
				const fovH = effImgH * wcs.pixScaleDeg;
				const searchRadius = Math.sqrt(fovW * fovW + fovH * fovH) / 2;

				// Step 1: Query Simbad for objects in the FOV.
				let objects = [];
				// Optimistic default — flip to 'simbad_failed' on catch so the
				// status field on the variant tells "Simbad returned zero" apart
				// from "Simbad failed silently." Issue #85.
				annotationsStatus = 'ok';
				try {
					objects = await simbadSearch(wcs.ra_deg, wcs.dec_deg, searchRadius);
					ok(`Simbad found ${objects.length} non-stellar objects in field`);
				} catch (err) {
					warn(`Simbad search failed: ${err.message}`);
					annotationsStatus = 'simbad_failed';
				}

				// Step 2: Enrich Simbad results with angular sizes from local catalogs.
				// Simbad's galdim_majaxis is galaxy-only; the local CSVs cover all types.
				if (objects.length > 0) {
					try {
						loadCatalog();
						let enriched = 0;
						for (const obj of objects) {
							if (obj.major_axis_arcmin == null) {
								const size = lookupSize(obj.name);
								if (size) {
									obj.major_axis_arcmin = size.diameter;
									if (size.axisRatio != null) {
										// Derive minor axis from diameter and axis ratio.
										// axisRatio = major / minor, so minor = major / axisRatio.
										obj.minor_axis_arcmin = size.diameter / size.axisRatio;
									}
									if (size.posAngle != null) {
										obj.position_angle = size.posAngle;
									}
									enriched++;
								}
							}
						}
						ok(`Enriched ${enriched} objects with angular sizes from local catalog`);
					} catch (err) {
						warn(`Local catalog lookup failed: ${err.message}`);
					}

					// Step 3: Build filtered annotation objects with radius fractions.
					const fromSimbad = buildAnnotations(objects, wcs, effImgW, effImgH, fovW);
					ok(`${fromSimbad.length} in-frame objects with pixel coordinates`);

					// Step 4: Merge with manual annotations (dedup by normalized name).
					// Manual annotations keep their hand-placed x/y but gain radius/type
					// from Simbad+catalog if a match is found.
					const manualByName = new Map();
					for (const ann of annotations) {
						ann.source = ann.source || 'manual';
						manualByName.set(normalizeAnnotationName(ann.name), ann);
					}

					const merged = [];
					for (const sAnn of fromSimbad) {
						const key = normalizeAnnotationName(sAnn.name);
						const manual = manualByName.get(key);
						if (manual) {
							// Manual annotation exists: keep hand-placed position and name,
							// enrich with catalog data (only fill null fields).
							if (manual.radius == null)            manual.radius             = sAnn.radius;
							if (manual.type == null)              manual.type               = sAnn.type;
							if (manual.major_axis_arcmin == null) manual.major_axis_arcmin  = sAnn.major_axis_arcmin;
							if (manual.minor_axis_arcmin == null) manual.minor_axis_arcmin  = sAnn.minor_axis_arcmin;
							if (manual.position_angle == null)    manual.position_angle     = sAnn.position_angle;
							manualByName.delete(key); // consumed — don't add again below
						} else {
							merged.push(sAnn);
						}
					}
					// Simbad annotations first, then remaining manual annotations on top.
					annotations = [...merged, ...manualByName.values()];
				}
			}

			return { wcs, imgW, imgH, annotations, annotationsStatus };
		})();

		// --- WebP branch (preview + thumbnail in parallel) ---
		const webpBranch = (async () => {
			await fs.promises.mkdir(GALLERY_DIR, { recursive: true });

			step('Generating WebP preview + thumbnail...');
			const previewPath     = path.join(GALLERY_DIR, `${filePrefix}-preview.webp`);
			const preview1200Path = path.join(GALLERY_DIR, `${filePrefix}-preview-1200.webp`);
			const thumbPath       = path.join(GALLERY_DIR, `${filePrefix}-thumb.webp`);

			// Generate to temp paths first; the final rename happens inside the
			// images.json mutex (via the addTarget/addVariant/addRevision onCommit
			// hook below) so the file placement is atomic with the dup-slug check.
			// Writing straight to previewPath/thumbPath here let two concurrent
			// same-slug jobs overwrite each other's files before the check. Issue #67.
			// Run preview (2400 + 1200) and thumbnail generation in parallel — all
			// three read the same JPG but write to different outputs. vips is safe here.
			// The 1200px rendition (W6) is the small member of the detail-hero srcset
			// so phones don't download the full 2400px hero.
			await allSettledOrThrow([
				generatePreviewWebp(jpgFile.path, previewTmpPath),
				generatePreview1200Webp(jpgFile.path, preview1200TmpPath),
				// Revisions don't need a new thumbnail — the variant's existing
				// thumbnail stays. But we generate one anyway in case the user
				// wants to update it (it's cheap and avoids a missing file).
				generateThumbWebp(jpgFile.path, thumbTmpPath),
			], () => { anyFailed = true; }); // no need to go on solving
			ok('WebP preview (2400 + 1200) + thumbnail generated');

			// W6: read the REAL pixel dimensions of the generated 2400px preview so
			// the detail template can set explicit width/height and eliminate the
			// hero layout shift (CLS). LOUD fail (throw) if they can't be read — a
			// persisted null would silently reintroduce the very CLS this rendition
			// exists to fix, and the template's srcset/aspect math would emit NaN.
			const dims = await getImageDimensions(previewTmpPath);
			if (!dims.width || !dims.height) {
				throw new Error('Could not read preview dimensions after WebP generation — aborting before images.json write so the entry is not persisted with null dimensions (would reintroduce hero layout shift).');
			}

			return { previewPath, preview1200Path, thumbPath, previewWidth: dims.width, previewHeight: dims.height };
		})();

		// Join both branches.
		const [skyResult, webpResult] = await allSettledOrThrow([skyBranch, webpBranch], () => { anyFailed = true; });
		const { wcs, imgW, imgH, annotations, annotationsStatus } = skyResult;
		const { previewPath, preview1200Path, thumbPath, previewWidth, previewHeight } = webpResult;

		// Sub-1200px sources get NO 1200 rendition URL (QA 2026-08-06, issue
		// #135.1 sibling fix — the backfill tool got this branch first). The
		// generator's `--size down` never upscales, so for these sources the
		// "-1200" file is a same-width duplicate; persisting its URL would make
		// the validator's cross-field rule fail the write, and before that rule
		// existed it produced whirlpool's lying "1200w" srcset descriptor. The
		// redundant file itself is still generated/committed (accepted residue —
		// conditionalizing commitWebp/rollback/staging was judged not worth the
		// blast radius); only the DATA now tells the truth, and the template
		// builds a srcset only when preview_width > 1200 agrees.
		const preview1200Url = previewWidth > 1200
			? `/assets/img/gallery/${filePrefix}-preview-1200.webp`
			: null;

		// Two things to know before anything is uploaded.
		const target = mode === 'new-target' ? null : findTarget(slug);
		const draft = !!target && target.published === false;
		if (draft) {
			warn(`"${slug}" is a draft ("published": false in images.json). The site doesn't show it, or this version of it.`);
		}
		// Revisions aren't plate-solved. The variant keeps the position, field of view and
		// labels of its first version, and a crop shows other sky at the same place.
		const solved = mode === 'add-revision' && target && (target.variants.find(v => v.id === variantId) || {}).wcs;
		if (solved) {
			const sizes = [{ width: previewWidth, height: previewHeight }];
			if (tifFile && body.dzi === 'true') sizes.push(await getImageDimensions(tifFile.path));
			const crop = sizes.find(size => size.width && !sameShape(size.width, size.height, solved.img_w, solved.img_h));
			if (crop) warn(`This version is cropped differently (${crop.width} x ${crop.height}) from the one that was plate-solved (${solved.img_w} x ${solved.img_h}). The page keeps the field of view, the labels and the sky atlas of the old one, so they may not fit. Added as a new variant instead, it would be solved afresh.`);
		}

		if (isCancelled(jobId)) throw new CancelledError();

		// ── 6-7. generate DZI + upload to R2 ────────────────────────────────
		let dziUrl = null;
		if (tifFile && body.dzi === 'true') {
			step('Generating DZI tile tree from TIF...');
			const dziTmp    = path.join(tmpDir, 'dzi');
			const dziTarget = path.join(dziTmp, filePrefix);
			fs.mkdirSync(dziTmp, { recursive: true });

			await generateDzi(tifFile.path, dziTarget);
			ok('DZI tiles generated');
			// Generating takes minutes, and the upload would leave tiles behind.
			if (isCancelled(jobId)) throw new CancelledError();

			// SOL-CONF item 4 — advisory slug/target re-check immediately before the
			// R2 upload. R2 keys derive from filePrefix (slug-based), so a concurrent
			// same-slug job would upload to the SAME keys and clobber. This best-effort
			// check reads the in-memory cache (kept warm by other jobs' mutex writes,
			// which loadGallery() inside the mutex) and aborts the common case early.
			// It is NOT the enforcement layer: addTarget/addVariant/addRevision re-check
			// inside the images.json mutex, which protects JSON and local assets.
			// Residual window: two uploads can overlap before either JSON commit.
			// They can overwrite the same R2 keys; the local mutex cannot roll back
			// remote writes. The pre-upload checks protect already-published assets.
			if (mode === 'new-target' && slugExists(slug)) {
				throw new Error(`Slug "${slug}" was published by a concurrent job — aborting before R2 upload to avoid clobbering its tiles.`);
			} else if (mode === 'add-variant') {
				const t = findTarget(slug);
				if (t && t.variants.some(v => v.id === variantId)) {
					throw new Error(`Variant "${variantId}" on "${slug}" was published by a concurrent job — aborting before R2 upload.`);
				}
			} else if (mode === 'add-revision') {
				const t = findTarget(slug);
				const v = t && t.variants.find(x => x.id === variantId);
				if (v && Array.isArray(v.revisions) && v.revisions.some(r => r.id === revisionId)) {
					throw new Error(`Revision "${revisionId}" was published by a concurrent job — aborting before R2 upload.`);
				}
			}

			assertUnusedAssets();
			step('Uploading DZI tiles to Cloudflare R2...');
			// Record the R2 prefix before uploading so a cancel detected right
			// after the upload can report exactly what was orphaned. Issue #73.
			r2OrphanInfo = { prefix: filePrefix, uploadedCount: 0 };
			const { uploadedKeys, failed } = await uploadDziToR2(dziTmp, prog);
			r2OrphanInfo.uploadedCount = uploadedKeys.length;
			// W2: abort the publish if ANY tile failed to upload after retries.
			// Writing dziUrl into images.json with an incomplete tile tree would
			// deploy a detail page whose deep-zoom viewer 404s mid-pan. Throwing here
			// (before dziUrl / images.json / git push) is the gate. The tiles that DID
			// upload orphan in R2 (reported in the message); a re-run overwrites them.
			if (failed.length > 0) {
				r2OrphanInfo = null; // This message names the leftover tiles itself.
				const owner = tileOwner(filePrefix);
				throw new Error(`R2 upload incomplete: ${failed.length} of ${uploadedKeys.length + failed.length} tile object(s) failed after retries. Aborting before images.json write so no entry with a broken tile tree is published. The ${uploadedKeys.length} uploaded object(s) under "${filePrefix}_files/" `
					+ (owner ? `are still in R2. ${keepTiles(owner)}` : `are now orphaned in R2 — re-run to overwrite them. ${deleteTiles(filePrefix)}`));
			}
			dziUrl = `${R2_BASE_URL}/${filePrefix}.dzi`;
			ok(`DZI live at ${dziUrl}`);
		}

		if (isCancelled(jobId)) throw new CancelledError();

		// ── 8. build sky data ────────────────────────────────────────────────
		// Parse filter rows from the form.
		const filterNames   = [].concat(body.filterName   || []);
		const filterFrames  = [].concat(body.filterFrames || []);
		const filterMinutes = [].concat(body.filterMinutes || []);
		const filters = filterNames
			.map((name, i) => ({
				name:    name.trim(),
				frames:  parseInt(filterFrames[i], 10) || null,
				minutes: parseInt(filterMinutes[i], 10) || null,
			}))
			.filter(f => f.name);

		// Use Number.isFinite instead of || null — parseFloat("0") || null
		// would discard RA=0 (vernal equinox) and Dec=0 (celestial equator),
		// which are valid sky coordinates.
		const rawRa   = parseFloat(body.ra_deg);
		const rawDec  = parseFloat(body.dec_deg);
		const rawFovW = parseFloat(body.fov_w);
		const rawFovH = parseFloat(body.fov_h);
		const manualRa   = Number.isFinite(rawRa)   ? rawRa   : null;
		const manualDec  = Number.isFinite(rawDec)   ? rawDec  : null;
		const manualFovW = Number.isFinite(rawFovW)  ? rawFovW : null;
		const manualFovH = Number.isFinite(rawFovH)  ? rawFovH : null;

		const finalRa  = wcs?.ra_deg  ?? manualRa;
		const finalDec = wcs?.dec_deg ?? manualDec;

		let skyData = null;
		if (finalRa != null && finalDec != null) {
			let fovW = manualFovW;
			let fovH = manualFovH;
			if (wcs && (!fovW || !fovH) && imgW && imgH) {
				fovW = imgW * wcs.pixScaleDeg;
				fovH = imgH * wcs.pixScaleDeg;
			}
			skyData = {
				ra:            raToStr(finalRa),
				dec:           decToStr(finalDec),
				fov_deg:       (fovW > 0 || fovH > 0) ? parseFloat(Math.max(fovW || 0, fovH || 0).toFixed(3)) : null,
				aladin_target: (body.catalog || '').split('/')[0].trim() || null,
				ra_deg:        parseFloat(finalRa.toFixed(4)),
				dec_deg:       parseFloat(finalDec.toFixed(4)),
				fov_w:         fovW ? parseFloat(fovW.toFixed(3)) : null,
				fov_h:         fovH ? parseFloat(fovH.toFixed(3)) : null,
			};
		}

		// For the sky grid, the coordinates under the pointer and the sky atlas.
		const storedWcs = wcsForSite(wcs, imgW, imgH);
		if (storedWcs && dziUrl) {
			// The grid is drawn on the tiles, which come from the TIF. The page checks
			// this too and leaves the grid out; here it can still be put right.
			const tif = await getImageDimensions(tifFile.path);
			if (tif.width && !sameShape(tif.width, tif.height, imgW, imgH)) {
				warn(`The TIF (${tif.width} x ${tif.height}) and the JPG (${imgW} x ${imgH}) are cropped differently, so the page shows no sky grid. Labels may be off. Export both from the same picture.`);
			}
		}

		// ── 8b. the map of the whole sky ─────────────────────────────────────
		// "Where This Light Comes From" shows the main version of each picture. Its place
		// there comes from the plate solution alone; this step is for zooming into it.
		// Without it the picture is still complete, so trouble here never stops a publish.
		const main = solved && (target.variants.find(v => v.primary) || target.variants[0]);
		const mapWcs = mode === 'new-target' ? storedWcs
			: body.isFinal === 'true' && main && main.id === variantId ? solved : null;
		// Also to the server log: the page may be closed by now.
		const tell = msg => { warn(msg); console.warn(`[pipeline] ${msg}`); };
		const placeOnly = 'The sky map will show where this picture is, but not zoom into it';
		const byHand = more => `run "cd ${PROJECT_ROOT} && uv run tools/sky_tiles.py ${slug} --out /tmp/sky-tiles-${jobId}${more}", put the line it prints into src/_data/skyTiles.json, and commit and push that file`;
		let skySet = null;
		if (dziUrl && mapWcs) {
			step('Preparing the picture for the sky map...');
			const size = await getImageDimensions(tifFile.path);
			if (BACKGROUNDS.test(filePrefix)) {
				tell(`${placeOnly}: the map's own background has the name "${filePrefix}". With another slug it can.`);
			} else if (size.width && !sameShape(size.width, size.height, mapWcs.img_w, mapWcs.img_h)) {
				// A crop would lie in the wrong place there. PixInsight drops the solution when it
				// crops, but a new version keeps that of the first one: it isn't solved again.
				tell(`${placeOnly}: its shape differs from the plate-solved picture.`);
			} else {
				try {
					const outDir = path.join(tmpDir, 'sky-tiles');
					const made = await makeSkyTiles({ dzi: path.join(tmpDir, 'dzi', `${filePrefix}.dzi`), wcs: mapWcs, outDir, run });
					for (const note of made.notes) tell(`${note}. To match it later, ${byHand('')}.`);
					if (isCancelled(jobId)) throw new CancelledError();
					const { failed } = await uploadDziToR2(outDir, prog);
					if (failed.length > 0) throw new Error(`${failed.length} of its files could not be uploaded`);
					skySet = made.set;
					ok('Ready to zoom into on the sky map');
				} catch (err) {
					if (err instanceof CancelledError) throw err;
					tell(`${placeOnly}: ${err.message}. Everything else is fine. To add it later, ${byHand(' --upload')}.`);
				}
			}
			if (isCancelled(jobId)) throw new CancelledError();
		}
		const skyLine = skySet ? ` Take the line "${filePrefix}" out of ${SKY_TILES_JSON} as well.` : '';

		// ── 9. build and write the entry ─────────────────────────────────────
		step('Writing images.json entry...');

		// commitWebp — moves the temp WebP files into their final paths. Passed
		// to addTarget/addVariant/addRevision so the rename runs INSIDE the
		// images.json mutex, after the dup-slug/variant/revision check passes.
		// This makes file placement atomic with the entry write: the job that
		// loses the dup-check throws before this runs and never overwrites the
		// winner's files (the finally block clears its temp files). Issue #67.
		const commitWebp = async () => {
			// The job may have waited for another one: a cancel in that time still
			// stops it here, before anything is saved.
			if (isCancelled(jobId)) throw new CancelledError();
			assertUnusedAssets();
			try {
				fs.renameSync(previewTmpPath, previewPath);
				fs.renameSync(preview1200TmpPath, preview1200Path);
				fs.renameSync(thumbTmpPath, thumbPath);
			} catch (renameErr) {
				// gallery.js rolls back only when the images.json write fails. This must
				// not cover assertUnusedAssets() above: when that refuses, the files at
				// these paths belong to another image.
				await rollbackWebp();
				throw renameErr;
			}
		};

		// rollbackWebp — undo commitWebp. Passed as the onRollback hook to
		// addTarget/addVariant/addRevision (W2): if the images.json write fails
		// AFTER commitWebp already renamed the files into place (a validation error
		// or a disk error), this deletes the just-placed WebPs so a failed publish
		// doesn't leave orphan preview/1200/thumb files pointing at an entry that
		// was never written. Best-effort — force:true makes a missing file a no-op;
		// a delete failure is reported but must not mask the original error the
		// caller needs to see (gallery.js commitOrRollback wraps this in its own
		// try/catch for exactly that reason).
		const rollbackWebp = async () => {
			for (const p of [previewPath, preview1200Path, thumbPath]) {
				try {
					fs.rmSync(p, { force: true });
				} catch (rmErr) {
					console.error(`[pipeline] Asset rollback failed for ${p}:`, rmErr.message);
					warn(`Could not remove ${p} (${rmErr.message}). It is left over from this job. Delete it before you retry, or the retry is refused because the file already exists.`);
				}
			}
		};

		// Equipment object — shared by new-target and add-variant modes.
		const equipment = {
			telescope: (body.telescope || '').trim() || null,
			camera:    (body.camera    || '').trim() || null,
			mount:     (body.mount     || '').trim() || null,
			guider:    (body.guider    || '').trim() || null,
			filters:   (body.filterList|| '').trim() || null,
			location:  (body.location  || '').trim() || null,
			software:  (body.software  || '').trim() || null,
		};

		if (mode === 'new-target') {
			const tags     = (body.tags || '').split(',').map(t => t.trim()).filter(Boolean);
			const catalogs = [].concat(body.catalogs || []).filter(Boolean);
			const astrobinId = (body.astrobin_id || '').trim() || null;

			const newEntry = {
				slug,
				title,
				target:      (body.catalog || '').split('/')[0].trim() || null,
				catalog:     (body.catalog || '').trim() || null,
				tags,
				catalogs:    catalogs.length ? catalogs : [],
				featured:    body.featured === 'true',
				astrobin_id: astrobinId,
				distance_ly:      distanceLy,
				distance_display: distanceDisplay,
				description: (body.description || '').trim() || null,
				variants: [{
					id:                'default',
					label:             null,
					primary:           true,
					date:              finished,
					...(acquired && { acquired }),
					thumbnail:         `/assets/img/gallery/${filePrefix}-thumb.webp`,
					preview_url:       `/assets/img/gallery/${filePrefix}-preview.webp`,
					// W6 detail-hero srcset: the 1200px rendition + the 2400px
					// preview's REAL dimensions (measured above, never assumed) so the
					// template can serve a smaller hero to phones and reserve exact
					// space to kill the layout shift.
					preview_1200_url:  preview1200Url,
					preview_width:     previewWidth,
					preview_height:    previewHeight,
					full_url:          null,
					dzi_url:           dziUrl,
					annotated_dzi_url: null,
					annotated_url:     null,
					annotations:       annotations.length ? annotations : [],
					// Records why annotations[] is what it is — distinguishes
					// genuine empty FOV ('ok') from skipped Simbad step
					// ('no_simbad') from network failure ('simbad_failed'), or a
					// degenerate WCS ('wcs_degenerate'). Issue #85 / W3.
					annotations_status: annotationsStatus,
					equipment,
					acquisition: filters.length ? { filters } : { filters: [] },
					sky:         skyData,
					...(storedWcs && { wcs: storedWcs }),
					revisions:   [],
				}],
			};
			await addTarget(newEntry, commitWebp, rollbackWebp);

		} else if (mode === 'add-variant') {
			const newVariant = {
				id:                variantId,
				label:             (body.variantLabel || '').trim() || null,
				primary:           false,
				date:              finished,
				...(acquired && { acquired }),
				thumbnail:         `/assets/img/gallery/${filePrefix}-thumb.webp`,
				preview_url:       `/assets/img/gallery/${filePrefix}-preview.webp`,
				// W6 detail-hero srcset — see the new-target variant above.
				preview_1200_url:  preview1200Url,
				preview_width:     previewWidth,
				preview_height:    previewHeight,
				full_url:          null,
				dzi_url:           dziUrl,
				annotated_dzi_url: null,
				annotated_url:     null,
				annotations:       annotations.length ? annotations : [],
				annotations_status: annotationsStatus,
				equipment,
				acquisition: filters.length ? { filters } : { filters: [] },
				sky:         skyData,
				...(storedWcs && { wcs: storedWcs }),
				revisions:   [],
			};
			await addVariant(slug, newVariant, commitWebp, rollbackWebp);

		} else if (mode === 'add-revision') {
			const parentVariantId = (body.parentVariantId || 'default').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
			const newRevision = {
				id:                revisionId,
				label:             (body.revisionLabel || '').trim() || null,
				date:              finished,
				is_final:          body.isFinal === 'true',
				// thumbnail (W2): the pipeline always generates a thumb (thumbTmpPath)
				// and commitWebp renames it into place, but the revision object never
				// referenced it — so gallery.js's is_final promotion had no thumbnail
				// to lift onto the variant. Attach it here. preview_1200_url + real
				// dims (W6) so a final revision promoted to the variant carries a
				// working hero srcset too.
				thumbnail:         `/assets/img/gallery/${filePrefix}-thumb.webp`,
				preview_url:       `/assets/img/gallery/${filePrefix}-preview.webp`,
				preview_1200_url:  preview1200Url,
				preview_width:     previewWidth,
				preview_height:    previewHeight,
				dzi_url:           dziUrl,
				annotated_dzi_url: null,
				note:              (body.revisionNote || '').trim() || null,
			};
			await addRevision(slug, parentVariantId, newRevision, commitWebp, rollbackWebp);
		}

		ok('images.json updated');

		// Nothing undoes this write: a failed build leaves the entry in place too, so
		// a later cancel or failure reports it instead. The git command carries a
		// condition because images.json can also hold other unpublished images, and
		// --staged because a commit can fail after git add.
		const savedEntry = mode === 'new-target' ? `the entry "${slug}"`
			: mode === 'add-variant' ? `variant "${variantId}" of "${slug}"`
			: `revision "${revisionId}" of variant "${variantId}" of "${slug}"`;
		const alsoRestore = mode === 'add-revision' && body.isFinal === 'true'
			? ` and put back that variant's earlier fields, which this final revision replaced (thumbnail, preview_url, preview_1200_url, preview_width, preview_height and, if it has a deep zoom, dzi_url), and set is_final back to true on the revision that had it, if any` : '';
		savedEntryMsg = `The job stopped before the image was committed, so nothing was published. The image is still saved on this computer, and publishing any other image is refused until it is committed or removed. To remove it: `
			+ `(1) delete ${savedEntry} from ${IMAGES_JSON}${alsoRestore}; if that file has no other uncommitted changes, "git -C ${PROJECT_ROOT} restore --staged --worktree src/_data/images.json" does this step. `
			+ `(2) Delete these files: ${[previewPath, preview1200Path, thumbPath].join(', ')}.`
			+ (dziUrl ? ` (3) Only after steps 1 and 2, because the saved image uses them: its deep-zoom tiles in R2. ${deleteTiles(filePrefix)}` : '');

		// Before the build, which reads it.
		let skySaved = false;
		if (dziUrl) {
			try {
				skySaved = await withImagesMutex(async () => saveSkyTiles(filePrefix, skySet));
				if (skySaved) ok('skyTiles.json updated');
				savedEntryMsg += skyLine;
			} catch (err) {
				tell(`${SKY_TILES_JSON} could not be read or written (${err.message}). If it is broken, the site can't be built until it is put right.${skySet ? ` To zoom into this picture on the sky map, add this line there, then commit and push that file: "${filePrefix}": ${JSON.stringify(skySet)}` : ''}`);
			}
		}

		// How far publishing got: the text is for a cancel that arrives too late to
		// stop it, the other two tell the page whether it may say "Published".
		let pushed = false;
		let pushFailed = false; // Tried, and not confirmed: it may still have arrived.
		let otherBranch; // Set when the push went to a branch that is not the live site.
		let outcome = 'the image is saved on this computer and nothing was pushed';

		// ── 10. git add / commit / push ──────────────────────────────────────
		if (body.gitpush === 'true') {
			// W2: prove the site still BUILDS with the new entry before the
			// irreversible push. The pre-write validator (validateImages) caught
			// SHAPE corruption; this catches a structurally-valid value that trips a
			// template at build time (a date a Nunjucks filter chokes on, a missing
			// referenced asset). Runs AFTER the images.json write — the build must
			// see the real file — but BEFORE commit/push, so a build break stops here
			// with the entry only on the local working tree, never deployed.
			step('Validating: production build before push...');
			const build = await validateBuild(PROJECT_ROOT, prog);
			// A cancel is tested first: after a failed build too, the user still needs
			// the steps that remove the saved image.
			if (isCancelled(jobId)) {
				if (!build.ok) warn(`The production build failed as well:\n${build.error}`);
				throw new CancelledError();
			}
			if (!build.ok) {
				throw new Error(`Production build failed — NOT pushing. images.json was updated on the local working tree but the site does not build:\n${build.error}`);
			}
			ok('Production build passed');

			step('Committing and pushing to GitHub...');

			// Stage images.json, both preview renditions, and the thumbnail.
			// Revision thumbnails are generated too (in case the user wants to
			// update the variant's thumbnail) so always stage them.
			const gitFiles = [IMAGES_JSON, previewPath, preview1200Path, thumbPath, ...(skySaved ? [SKY_TILES_JSON] : [])];

			const commitLabel = mode === 'new-target' ? `Add image: ${title}`
				: mode === 'add-variant' ? `Add variant ${variantId} to ${slug}`
				: `Add revision ${revisionId} to ${slug}`;
			const msgFile = path.join(tmpDir, 'commit-msg.txt');
			fs.writeFileSync(msgFile, `${commitLabel}\n\nCo-Authored-By: Claude Sonnet 4.6 <noreply@anthropic.com>`);
			// Cloudflare deploys the live site from main only, and "git push" sends
			// whichever branch is checked out here.
			const branch = (await runOrThrow('git', ['-C', PROJECT_ROOT, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 60000 })).trim();
			const live = branch === 'main';
			// The build can see other local-only captures. Check the actual commit's
			// asset coverage, not disk existence, before selecting the shared JSON.
			// Hold the same-process gallery mutex through commit so no ingest writer
			// can change that JSON after this check. Bound each Git command under
			// the lock; network push and R2 uploads remain outside it.
			await withImagesMutex(async () => {
				const tree = await runOrThrow('git', ['-C', PROJECT_ROOT, 'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', 'src/'], { timeout: 60000 });
				const available = new Set(tree.split('\0'));
				for (const file of gitFiles) available.add(path.relative(PROJECT_ROOT, file).split(path.sep).join('/'));
				const missing = new Set();
				const persisted = JSON.parse(fs.readFileSync(IMAGES_JSON, 'utf8'));
				for (const target of persisted) {
					if (target.published === false) continue;   // a draft: no page asks for its files
					for (const variant of target.variants) {
						for (const record of [variant, ...(variant.revisions || [])]) {
							for (const url of [record.thumbnail, record.preview_url, record.preview_1200_url,
								record.full_url, record.annotated_url, record.dzi_url, record.annotated_dzi_url]) {
								if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) continue;
								const file = `src${url}`;
								if (!available.has(file)) missing.add(file);
							}
						}
					}
				}
				if (missing.size > 0) {
					throw new Error(`Cannot publish: other unpublished captures have assets missing from this commit:\n${[...missing].join('\n')}\nCommit those assets before retrying publish or, if you cancelled that image, remove its entry from images.json and its files instead. All captures remain local.`);
				}
				// The file can have been edited by hand since this job saved its image.
				const records = persisted.flatMap(target => target.variants.flatMap(variant => [variant, ...(variant.revisions || [])]));
				if (!records.some(record => record.preview_url === `/assets/img/gallery/${filePrefix}-preview.webp`)) {
					savedEntryMsg = `This job's files are still on this computer: ${[previewPath, preview1200Path, thumbPath].join(', ')}. Delete them before you publish this image again.`
						+ (dziUrl ? ` Its deep-zoom tiles are still in R2. ${deleteTiles(filePrefix)}` : '') + skyLine;
					throw new Error(`This image is no longer in ${IMAGES_JSON}. The file was changed while the job ran, so nothing is committed.`);
				}
				// A variant or revision would take its parent along. If the parent was
				// never committed (cancelled, or saved without publishing), it must not
				// go online unannounced.
				if (mode !== 'new-target') {
					const committed = JSON.parse(await runOrThrow('git', ['-C', PROJECT_ROOT, 'show', 'HEAD:src/_data/images.json'], { timeout: 60000 }));
					const parent = committed.find(target => target.slug === slug);
					if (!parent || (mode === 'add-revision' && !parent.variants.some(variant => variant.id === variantId))) {
						throw new Error(`"${slug}"${parent ? `, variant "${variantId}",` : ''} itself was never published from this computer. Publish or remove it first: publishing this would put it online too.`);
					}
				}
				// git refuses this kind of commit in the middle of a merge or cherry-pick (a
				// stopped rebase counts as one), and cleaning up after the refusal would
				// undo what the user has already sorted out.
				for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
					const busy = await runOrThrow('git', ['-C', PROJECT_ROOT, 'rev-parse', '-q', '--verify', ref], { timeout: 60000 }).then(() => true, () => false);
					if (busy) throw new Error(`A git merge, cherry-pick or rebase is in progress in ${PROJECT_ROOT}. Finish it, remove the saved image as described above, and publish it again.`);
				}
				const readHead = async () => (await runOrThrow('git', ['-C', PROJECT_ROOT, 'rev-parse', 'HEAD'], { timeout: 60000 })).trim();
				const headBefore = await readHead();
				// The last point where a cancel works: nothing below waits until git add
				// starts. Stopping after that would leave a staged change or a local
				// commit, and the next push would publish the commit anyway.
				if (isCancelled(jobId)) throw new CancelledError();
				try {
					await runOrThrow('git', ['-C', PROJECT_ROOT, 'add', ...gitFiles], { timeout: 60000 });
					// Explicit paths keep unrelated staged work out of this publish commit.
					await runOrThrow('git', ['-C', PROJECT_ROOT, 'commit', '-F', msgFile, '--', ...gitFiles], { timeout: 60000 });
				} catch (commitErr) {
					// git can report an error after the commit is made, for example when the
					// disk is full or its own clean-up runs into the time limit. A new HEAD
					// alone could be someone else's commit, so look for this image in it.
					const committed = await readHead().catch(() => headBefore) !== headBefore
						&& await runOrThrow('git', ['-C', PROJECT_ROOT, 'ls-tree', '--name-only', 'HEAD', '--', path.relative(PROJECT_ROOT, previewPath)], { timeout: 60000 }).catch(() => '') !== '';
					if (committed) {
						savedEntryMsg = `The image is committed on this computer but was not pushed, because git reported a problem afterwards. The next image you publish takes it along, or run "git -C ${PROJECT_ROOT} push".`;
						throw commitErr;
					}
					// What stays staged would go out with the next ordinary commit. This
					// changes no file, only what git has set aside.
					const unstage = ['-C', PROJECT_ROOT, 'reset', '-q', '--', ...gitFiles];
					try {
						await runOrThrow('git', unstage, { timeout: 60000 });
					} catch (resetErr) {
						const left = `Git still has this image set aside for the next commit (${resetErr.message}). Before you commit anything else, run: git ${unstage.join(' ')}`;
						warn(left);
						console.warn(`[pipeline] ${left}`);
					}
					throw commitErr;
				}
			});
			// "The push failed" and not "was not pushed": a push that ran into its time
			// limit may still have reached GitHub.
			outcome = 'the image is committed on this computer and the push failed, so the next publish or "git push" will '
				+ (live ? 'put it online' : `send it to the branch "${branch}", not to the live site`);
			if (!live) otherBranch = branch;
			// Local-only writes cannot change HEAD, and another ingest publisher
			// must pass the same completeness guard. A slow push need not block them.
			try {
				// A pre-push hook that lets the push through can still warn, for example
				// that it could not scan the commits. The rest of stderr is git's progress.
				await runOrThrow('git', ['-C', PROJECT_ROOT, 'push'], { timeout: 120000, onStderr: text => {
					for (const line of text.split('\n')) if (line.startsWith('pre-push:')) warn(line);
				} });
				ok('Pushed to GitHub');
				pushed = true;
				outcome = draft ? 'the image was pushed, but it is a draft, which the site does not show'
					: live ? 'the image was pushed and will go live' : `the image was pushed to the branch "${branch}", not to the live site`;
			} catch (pushErr) {
				// The commit succeeded but the push failed — images.json is already
				// updated locally. Tell the user how to recover instead of crashing.
				pushFailed = true;
				const pushMsg = `Git push failed: ${pushErr.message}. Check on GitHub whether it arrived; if not, run "git -C ${PROJECT_ROOT} push" to retry. The image is committed on this computer, so the next one you publish takes it along.`;
				warn(pushMsg);
				console.warn(`[pipeline] ${pushMsg}`); // The page may be closed by now.
			}
		}

		// ── done ─────────────────────────────────────────────────────────────
		if (isCancelled(jobId)) warn(`The cancel came too late to stop this job: ${outcome}.`);
		doneEvent = { type: 'done', slug, title, pushed, pushFailed, otherBranch, draft };

	} catch (err) {
		// If DZI tiles reached R2 before the job stopped, they're orphaned unless
		// another job's image uses them — R2 has no rollback, so tell the owner
		// exactly what to remove. Only
		// the single .dzi descriptor can be deleted with `wrangler r2 object
		// delete`; the tile tree under <prefix>_files/ holds many objects
		// that wrangler can't prefix-delete in one command (dashboard or an
		// S3-compatible bulk tool). Issue #73 (Option 2: report, don't auto-delete).
		// how — 'Cancelled' or 'Failed', the first word of the message.
		const warnOrphanTiles = how => {
			const owner = tileOwner(r2OrphanInfo.prefix);
			const uploaded = `${how} after uploading ${r2OrphanInfo.uploadedCount} tile object(s) to R2`;
			const orphanMsg = owner ? `${uploaded}. ${keepTiles(owner)}`
				: `${uploaded} — these are now orphaned. ${deleteTiles(r2OrphanInfo.prefix)}`;
			warn(orphanMsg);
			console.warn(`[pipeline] ${orphanMsg}`);
		};
		if (savedEntryMsg) {
			warn(savedEntryMsg);
			// Also to the server log, which the launcher keeps in a file: the page
			// may be closed by now.
			console.warn(`[pipeline] ${savedEntryMsg}`);
		}
		// Once the entry is saved it uses the tiles, so they are not orphaned, and the
		// message above says when they can go.
		if (r2OrphanInfo && r2OrphanInfo.uploadedCount > 0 && !savedEntryMsg) {
			warnOrphanTiles(err instanceof CancelledError ? 'Cancelled' : 'Failed');
		}
		if (err instanceof CancelledError) {
			doneEvent = { type: 'done', slug: null, cancelled: true };
		} else {
			// fail() also sets the done event, so none is needed here.
			fail(`Pipeline error: ${err.message}`);
		}
	} finally {
		// Cleanup: remove temp directory, temp WebPs, and uploaded input files.
		// W3: collect every failure into ONE aggregated browser warning instead of
		// N console-only lines, so the owner sees leftover scratch files in the UI.
		// Each removal is individually guarded so one failure doesn't abort the rest.
		const cleanupErrors = [];

		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch (cleanupErr) {
			cleanupErrors.push(`temp dir ${path.basename(tmpDir)}: ${cleanupErr.message}`);
		}

		// Remove any leftover temp WebP files. After a successful commit the
		// rename consumed them, so force:true makes this a no-op; on cancel,
		// failure, or a lost dup-slug check it clears the orphaned temps. Issue #67.
		for (const p of [previewTmpPath, preview1200TmpPath, thumbTmpPath]) {
			if (!p) continue;
			try {
				fs.rmSync(p, { force: true });
			} catch (cleanupErr) {
				cleanupErrors.push(`temp WebP ${path.basename(p)}: ${cleanupErr.message}`);
			}
		}

		// Uploaded input files. Switched from the old async fs.rm (fire-and-forget,
		// console-only) to sync fs.rmSync so a failure joins the aggregate below and
		// is surfaced to the owner rather than lost to the server log.
		for (const key of Object.keys(files)) {
			for (const f of files[key]) {
				try {
					fs.rmSync(f.path, { force: true });
				} catch (cleanupErr) {
					cleanupErrors.push(`upload ${path.basename(f.path)}: ${cleanupErr.message}`);
				}
			}
		}

		// Surface all cleanup failures as one warning, before the 'done' event below
		// at which the page stops listening. These are scratch
		// files under the OS temp dir / gallery temp prefix; the published entry is
		// unaffected, so they're safe to remove by hand.
		if (cleanupErrors.length > 0) {
			const msg = `Post-run cleanup left ${cleanupErrors.length} item(s) behind: ${cleanupErrors.join('; ')}. Safe to delete manually.`;
			warn(msg);
			console.error(`[pipeline] ${msg}`);
		}
		// Null only if the catch block itself threw; the route then sends 'done'.
		if (doneEvent) jobEmit(jobId, doneEvent);
	}
}

module.exports = { runPipeline };
