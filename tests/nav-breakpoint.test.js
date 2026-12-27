/**
 * tests/nav-breakpoint.test.js — drift guard for the nav collapse breakpoint.
 *
 * The width at which the header nav collapses to the hamburger is in two media
 * queries in main.css: the collapse tier and the compact tier above it. They must
 * meet at one point. No script repeats the number (issue #96, and 2026-12-27).
 *
 * The extraction doubles as a drift detector: each pattern must match EXACTLY
 * once. If a refactor reverts the media query to the old
 * max-width form, or duplicates either, the match count changes and the test
 * fails loudly rather than silently reading a stale or ambiguous value.
 */

'use strict';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const fs       = require('node:fs');
const path     = require('node:path');

const MAIN_CSS = path.join(__dirname, '..', 'src', 'assets', 'css', 'main.css');

// Read as plain text: a real CSS parser would hide exactly the drift (comment vs.
// rule, old vs. new syntax) this guard exists to catch.
const cssText = fs.readFileSync(MAIN_CSS, 'utf8');

/**
 * Pull a single integer out of `text` using `regex` (which must have one
 * capture group for the digits). Asserts the pattern matches exactly once —
 * that != 1 assertion is the drift detector, so a caller never silently reads
 * the wrong occurrence. Returns the captured number.
 */
function extractExactlyOne(text, regex, label) {
	// Collect every match so we can report the actual count on drift.
	const matches = [...text.matchAll(regex)];
	assert.equal(
		matches.length, 1,
		`${label}: expected exactly 1 occurrence, found ${matches.length} — ` +
		`the breakpoint encoding drifted (renamed, duplicated, or its media-query syntax changed).`
	);
	return Number(matches[0][1]);
}

/**
 * Marker-anchored extraction: find a `marker` substring, then read the FIRST
 * `valueRegex` match that follows it. Returns the captured number, or null if
 * the marker isn't present (signalling the caller to fall back to whole-file
 * extraction).
 *
 * Why markers: the whole-file `extractExactlyOne` breaks the moment a SECOND
 * range query of the same shape is added anywhere in main.css (e.g. a new
 * `@media (width < Npx)` tier) — the count goes to 2 and the test fails as a
 * false alarm even though the nav boundary is unchanged. A marker comment
 * placed directly above the nav-collapse / compact media queries lets the test
 * anchor on THAT specific query regardless of how many other range queries the
 * stylesheet grows. See the "MARKER CONTRACT" note at the bottom of this file
 * for the exact comment lines the source files should carry.
 */
function extractAfterMarker(text, marker, valueRegex, label) {
	const idx = text.indexOf(marker);
	if (idx === -1) return null; // marker absent → caller falls back
	// Bounded window (issue #135.3): an unbounded slice-to-EOF would silently
	// match a LATER, unrelated media query if someone ever inserted one between
	// the marker comment and its rule — the test would then compare the wrong
	// boundary and pass or fail on the wrong number. 300 chars comfortably
	// covers the marker comment's own tail plus the @media line it annotates,
	// while being far too short to reach the next tier's query.
	const WINDOW = 300;
	const after = text.slice(idx, idx + WINDOW);
	const m = valueRegex.exec(after);
	assert.ok(m,
		`${label}: marker "${marker}" found but no "${valueRegex}" within ${WINDOW} ` +
		`chars of it — the marker drifted away from its media query (or something ` +
		`was inserted between them; keep the marker directly above its rule).`);
	return Number(m[1]);
}

test('nav breakpoint: the compact tier starts exactly where the collapse tier ends', () => {
	// The collapse tier is `@media (width < 1300px)`.
	// PREFER the marker anchor; fall back to whole-file exact-one when the marker
	// isn't present.
	const collapseBoundary =
		extractAfterMarker(cssText, 'nav-collapse-breakpoint', /@media \(width < (\d+)px\)/, 'collapse-tier marker (main.css)')
		?? extractExactlyOne(cssText, /@media \(width < (\d+)px\)/g, 'collapse-tier @media (main.css)');

	// Compact tier just above the collapse point: `@media (width >= 1300px)`.
	const compactStart =
		extractAfterMarker(cssText, 'nav-compact-breakpoint', /@media \(width >= (\d+)px\)/, 'compact-tier marker (main.css)')
		?? extractExactlyOne(cssText, /@media \(width >= (\d+)px\)/g, 'compact-tier @media (main.css)');

	// The two intervals meet at one point with no gap or overlap — the whole
	// reason #95 moved to range syntax.
	assert.equal(
		compactStart, collapseBoundary,
		`compact tier starts at ${compactStart} but collapse ends at ${collapseBoundary} ` +
		`— a gap or overlap at the boundary reopens the fractional-width fall-through #95 closed.`
	);
});

/*
 * ── MARKER CONTRACT (add these to the source files to activate marker anchoring) ──
 * This test PREFERS marker-anchored extraction and falls back to whole-file
 * exact-one extraction when the markers are absent, so it is green either way.
 * To make it future-proof against a second same-shape range query being added
 * to main.css, add these one-line marker comments (owned by the CSS/template
 * author, agent E):
 *
 *   src/assets/css/main.css — directly ABOVE the compact tier
 *     (`@media (width >= 1300px) and (width < 1450px) {`):
 *       // nav-compact-breakpoint (drift test anchor — tests/nav-breakpoint.test.js)
 *     …written as a CSS comment:  /* nav-compact-breakpoint … *\/
 *
 *   src/assets/css/main.css — directly ABOVE the collapse tier
 *     (`@media (width < 1300px) {`):
 *       /* nav-collapse-breakpoint (drift test anchor) *\/
 *
 * The marker substrings this test looks for are exactly "nav-compact-breakpoint"
 * and "nav-collapse-breakpoint". Placement matters: each marker must sit
 * immediately before its media query (the test reads the FIRST matching query
 * after the marker).
 */
