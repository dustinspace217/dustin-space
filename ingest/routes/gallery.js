/**
 * routes/gallery.js — Gallery data endpoint
 *
 * Serves the gallery data from the in-memory cache so the browse UI
 * can display existing targets, variants, and revisions without
 * reading images.json from disk on every request.
 *
 * Route:
 *   GET /api/gallery — returns the full images.json array from cache
 */

'use strict';

const { Router } = require('express');
const { loadGallery } = require('../lib/gallery');

const router = Router();

// ─── GET /gallery ────────────────────────────────────────────────────────────
// Returns images.json as it is on disk: it may have been edited by hand.
router.get('/gallery', (req, res) => {
	try {
		res.json(loadGallery());
	} catch (err) {
		console.error('[gallery] Could not load gallery data:', err.message);
		res.status(500).json({ error: `Could not load gallery data: ${err.message}` });
	}
});

module.exports = router;
