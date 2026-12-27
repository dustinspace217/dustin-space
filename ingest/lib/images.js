/**
 * images.js — vips image-processing wrappers for the ingest pipeline
 *
 * Wraps libvips CLI calls for the three image operations the pipeline needs:
 *   1. Generate preview WebP (2400px wide, Q=82) from a JPG
 *   2. Generate thumbnail WebP (600px wide, Q=80) from a JPG
 *   3. Generate DZI (Deep Zoom Image) tile tree from a TIF
 *   4. Read image pixel dimensions (width × height)
 *
 * All calls go through runOrThrow() from lib/exec.js, which uses execFile
 * (no shell) — so file paths with special characters are safe.
 *
 * vips is the CLI frontend for libvips, a fast image processing library.
 * It processes images in streaming/tiled fashion, so even multi-GB TIFs
 * don't require the whole file in memory.
 *
 * Exports:
 *   generatePreviewWebp(jpgPath, outputPath)       — 2400px preview
 *   generatePreview1200Webp(jpgPath, outputPath)    — 1200px preview (srcset small)
 *   generateThumbWebp(jpgPath, outputPath)          — 600px thumbnail
 *   generateDzi(tifPath, outputBase, opts)          — DZI tile tree
 *   getImageDimensions(imagePath)                   — { width, height }
 */

'use strict';

const { runOrThrow } = require('./exec');

// Metadata-strip flag appended to every WebP save option string.
// `keep=none` (libvips ≥ 8.15; verified 8.18.3 on this machine) tells vips to
// write NO metadata into the output — no EXIF (camera, GPS, timestamps), no XMP,
// no IPTC. These web previews are public deliverables, so stripping the source's
// capture metadata removes both bloat and any incidental privacy leak.
//
// `keep=none` also drops the ICC colour profile. Browsers take an untagged image as
// sRGB, so the pixels have to be sRGB by then: see TO_SRGB. Without that, a ProPhoto
// export came out dark and greenish (Andromeda, fixed 2026-12-27).
// Older libvips (< 8.15) lacks the `keep` enum and would error — see the fallback
// note where this constant is used. Ruling: council W8.
const KEEP_NONE = ',keep=none';

// Arguments for `vips thumbnail`: convert from the file's own colour profile to sRGB.
// Files that are sRGB already, or have no profile, come out unchanged.
const TO_SRGB = ['--output-profile', 'srgb'];

/**
 * generatePreviewWebp — create a 2400px-wide WebP preview from a JPG.
 *
 * Uses vips thumbnail, which handles orientation, colour management,
 * and shrink-on-load (reads only the pixels needed for the target size).
 *
 * @param {string} jpgPath    — absolute path to the source JPG
 * @param {string} outputPath — absolute path for the output WebP
 *   (e.g. /path/to/gallery/slug-preview.webp)
 * @returns {Promise<string>} stdout from vips (usually empty on success)
 *
 * vips thumbnail args:
 *   [Q=82,keep=none] — WebP quality 82 (good balance of size vs. detail),
 *                      strip all metadata (see KEEP_NONE above)
 *   2400       — target width in pixels
 *   --size down — only shrink, never upscale (if source < 2400px, keep original width)
 */
async function generatePreviewWebp(jpgPath, outputPath) {
	return runOrThrow(
		'vips', ['thumbnail', jpgPath, `${outputPath}[Q=82${KEEP_NONE}]`, '2400', '--size', 'down', ...TO_SRGB]
	);
}

/**
 * generatePreview1200Webp — create a 1200px-wide WebP preview from a JPG.
 *
 * The small member of the detail-hero srcset (W6). The 2400px preview is sharp
 * on high-DPI/desktop but is ~2400×1600 — on a phone it's a needless multi-MB
 * download and a source of layout shift. This 1200px rendition is the srcset
 * candidate browsers pick on narrow viewports, cutting the hero payload roughly
 * to a quarter while staying crisp at typical mobile widths.
 *
 * @param {string} jpgPath    — absolute path to the source JPG
 * @param {string} outputPath — absolute path for the output WebP
 *   (e.g. /path/to/gallery/slug-preview-1200.webp)
 * @returns {Promise<string>} stdout from vips
 *
 * Same Q and metadata-strip as the 2400px preview so the two renditions are
 * visually consistent; only the target width differs.
 */
async function generatePreview1200Webp(jpgPath, outputPath) {
	return runOrThrow(
		'vips', ['thumbnail', jpgPath, `${outputPath}[Q=82${KEEP_NONE}]`, '1200', '--size', 'down', ...TO_SRGB]
	);
}

/**
 * generateThumbWebp — create a 600px-wide WebP thumbnail from a JPG.
 *
 * Same approach as generatePreviewWebp but smaller and slightly lower quality.
 *
 * @param {string} jpgPath    — absolute path to the source JPG
 * @param {string} outputPath — absolute path for the output WebP
 *   (e.g. /path/to/gallery/slug-thumb.webp)
 * @returns {Promise<string>} stdout from vips
 *
 * vips thumbnail args:
 *   [Q=80,keep=none] — WebP quality 80 (slightly more compression for
 *                      thumbnails), strip all metadata (see KEEP_NONE above)
 *   600        — target width in pixels
 *   --size down — never upscale
 */
async function generateThumbWebp(jpgPath, outputPath) {
	return runOrThrow(
		'vips', ['thumbnail', jpgPath, `${outputPath}[Q=80${KEEP_NONE}]`, '600', '--size', 'down', ...TO_SRGB]
	);
}

/**
 * generateDzi — create a DZI (Deep Zoom Image) tile tree from a TIF.
 *
 * DZI is the tile format consumed by OpenSeadragon. vips creates:
 *   {outputBase}.dzi        — XML descriptor (tile size, overlap, dimensions)
 *   {outputBase}_files/     — directory tree of JPEG tile images
 *
 * @param {string} tifPath    — absolute path to the source TIF
 * @param {string} outputBase — base path for output (without .dzi extension).
 *   vips appends .dzi and _files/ automatically.
 *   e.g. /tmp/ingest-<id>/dzi/horsehead → horsehead.dzi + horsehead_files/
 * @param {object} [opts]     — optional overrides
 * @param {number} [opts.timeout=1200000] — timeout in ms (default 20 minutes;
 *   large TIFs can take several minutes to tile)
 * @returns {Promise<string>} stdout from vips
 *
 * One vips command converts to sRGB, as TO_SRGB does for the web sizes, and writes the
 * tiles. A TIF without a profile is taken as sRGB. Options in the output name:
 *   container=fs     — separate files, not one zip
 *   tile-size=256    — standard OpenSeadragon tile size
 *   overlap=1        — 1-pixel overlap between tiles (OSD default)
 *   depth=onepixel   — include a 1×1 pixel tile at the top of the pyramid
 *   suffix=.jpg[Q=90] — JPEG tiles at quality 90
 * --depth 16 keeps a 16-bit TIF at 16 bits until the JPEG tiles are written.
 */
async function generateDzi(tifPath, outputBase, opts = {}) {
	const timeout = opts.timeout || 20 * 60 * 1000; // 20 min default
	// vips reads the 0 to 1 of a floating-point TIF as 0 to 255: black tiles, no error.
	const format = await runOrThrow('vipsheader', ['-f', 'format', tifPath]);
	if (!/uchar|ushort/i.test(format)) {
		throw new Error('The TIF is neither 8-bit nor 16-bit (32-bit, perhaps), so its deep zoom would have the wrong colours. Save it as a 16-bit TIF and try again.');
	}
	return runOrThrow('vips', ['icc_transform', tifPath,
		`${outputBase}.dz[container=fs,tile-size=256,overlap=1,depth=onepixel,suffix=.jpg[Q=90]]`,
		'srgb', '--embedded', '--depth', '16'], { timeout });
}

/**
 * getImageDimensions — read the pixel width and height of an image file.
 *
 * Uses the dedicated `vipsheader` binary with `-f <field>`, which prints a
 * single value per field. The older `vips header <file>` ACTION was removed
 * in vips 8.x (it now errors "unknown action header"), so the previous
 * implementation silently returned null on current installs — which made the
 * pipeline fall back to default 6000×4000 dimensions and misplace Simbad
 * annotations. `vipsheader` reads only the header, not the pixel data.
 * Works with JPG, TIF, WebP, PNG, and any other format vips supports.
 *
 * @param {string} imagePath — absolute path to the image file
 * @returns {Promise<{width: number|null, height: number|null}>}
 *   Returns { width, height } in pixels, or { width: null, height: null }
 *   if vips can't read the file or parse the output.
 */
async function getImageDimensions(imagePath) {
	try {
		// Two single-field reads (run in parallel) — each prints just the integer,
		// so there's no multi-line format to regex and nothing to drift if vips
		// changes its default header layout.
		const [wOut, hOut] = await Promise.all([
			runOrThrow('vipsheader', ['-f', 'width',  imagePath]),
			runOrThrow('vipsheader', ['-f', 'height', imagePath]),
		]);
		const width  = parseInt(String(wOut).trim(), 10);
		const height = parseInt(String(hOut).trim(), 10);
		return {
			width:  Number.isFinite(width)  ? width  : null,
			height: Number.isFinite(height) ? height : null,
		};
	} catch (err) {
		// vips couldn't read the file — return nulls so callers can fall back.
		// Log the error so it's visible in the server console for debugging.
		console.error(`[images] Could not read dimensions of ${imagePath}:`, err.message);
		return { width: null, height: null };
	}
}

module.exports = { generatePreviewWebp, generatePreview1200Webp, generateThumbWebp, generateDzi, getImageDimensions };
