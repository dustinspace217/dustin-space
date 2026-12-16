/* scenarios.js — the starting fields the page and the tests use.
 *
 * Every dune starts as a round Gaussian pile of sand, as in Katsuki et al.; the wind
 * shapes it. Pile height grows as the cube root of its mass (similar shapes), so a big
 * pile starts taller as well as wider. A first version gave every pile the same peak,
 * and that hid how speed depends on size (docs/design.md, Probe log item 3).
 */

import { SandField, gaussianPile } from "./katsuki.js";
import { WindField } from "./kroy.js";
import { World, settle } from "./model.js";
import { findDunes } from "./dunes.js";

// Reference: a pile of 6,000 (height x cell area) starts 12 cells tall.
const REF_MASS = 6000;
const REF_PEAK = 12;

/** pileShape(mass) -> { peak, sigma }: the starting peak height and spread for a pile. */
export function pileShape(mass) {
	if (!(mass > 0)) throw new Error("pileShape: mass must be > 0");
	const peak = REF_PEAK * Math.cbrt(mass / REF_MASS);
	return { peak, sigma: Math.sqrt(mass / (2 * Math.PI * peak)) };
}

/**
 * katsukiPile(width, rows, mass, params) -> SandField with one pile, a fifth of the way
 * in from the upwind edge and centred across the wind, settled to the angle of repose.
 */
export function katsukiPile(width, rows, mass, params = {}) {
	const f = new SandField(width, rows, { params });
	const { sigma } = pileShape(mass);
	gaussianPile(f, Math.max(width * 0.2, sigma * 3), rows / 2, mass, sigma);
	f.relaxAll();
	return f;
}

/**
 * race(width, laneRows, masses, params) -> SandField with one pile per lane, all
 * with their centres on the same start line. Lane k covers rows [k*laneRows, (k+1)*laneRows).
 * Lanes must be wide enough that piles never touch (the caller sizes them).
 */
export function race(width, laneRows, masses, params = {}) {
	const f = new SandField(width, laneRows * masses.length, { params });
	let start = 0;
	for (const m of masses) start = Math.max(start, pileShape(m).sigma * 3);
	masses.forEach((m, k) => {
		gaussianPile(f, start, k * laneRows + laneRows / 2, m, pileShape(m).sigma);
	});
	f.relaxAll();
	return f;
}

/**
 * collision(width, rows, bigMass, ratio, offset, params) -> SandField with a big pile
 * downwind and a small pile (ratio x bigMass) upwind of it, the small one's centre moved
 * across the wind by offset x 4 x the big pile's starting spread (4 sigma: 45 cells for a
 * pile of 12,000, whose dune is about 72 cells wide, so offset 0.6 is about 0.38 of the
 * dune's width; QA FR-7: this comment first said "about its full width"). The gap
 * between the two piles' edges (3 spreads out from each centre) is 10 cells, so they
 * meet after the small one has gained about that much. Settled to repose.
 */
export function collision(width, rows, bigMass, ratio, offset, params = {}) {
	if (!(ratio > 0 && ratio < 1)) throw new Error("collision: ratio must be in (0, 1)");
	const f = new SandField(width, rows, { params });
	const sb = pileShape(bigMass);
	const ss = pileShape(bigMass * ratio);
	const xs = 3 * ss.sigma + 5;
	const xb = xs + 3 * ss.sigma + 3 * sb.sigma + 10;
	gaussianPile(f, xs, rows / 2 + offset * 4 * sb.sigma, bigMass * ratio, ss.sigma);
	gaussianPile(f, xb, rows / 2, bigMass, sb.sigma);
	f.relaxAll();
	return f;
}

/**
 * windCollision(width, rows, bigMass, smallMass, offset, kroy) -> WindField with a big pile
 * at 0.5 of the width and a small one at 0.25, `offset` rows to the side, settled.
 * smallMass 0 gives a lone dune (the speed measurements use that). Start peaks are
 * 4 * l0 * cbrt(mass / (3,000 * l0^3)), so lengths and heights scale with l0 and sand with
 * l0^3: the page's half-scale field (l0 = 0.5, masses / 8) starts the same shapes as the
 * full-scale probes, which run through this same builder (Probe log items 23-25). With
 * the open boundary each pile's sand is tagged (tags[0] small, tags[1] big).
 */
export const WIND_TUNING = Object.freeze({ lateral: 1, gamma: 1 });
export function windCollision(width, rows, bigMass, smallMass, offset, kroy = {}) {
	const params = { l0: 1, ...WIND_TUNING, ...kroy };
	const f = new WindField(width, rows, { kroy: params });
	const s = params.l0;
	const sigma = (m) => {
		const peak = 4 * s * Math.cbrt(m / (3000 * s ** 3));
		return Math.sqrt(m / (2 * Math.PI * peak));
	};
	// Each pile is built on its own layer, so on the open boundary its sand can be tagged
	// (tracer sand, kroy.js): tags[0] = the small pile's sand, tags[1] = the big pile's.
	const n = width * rows;
	const big = { width, rows, h: new Float64Array(n) };
	const small = { width, rows, h: new Float64Array(n) };
	gaussianPile(big, width * 0.5, rows / 2, bigMass, sigma(bigMass));
	if (smallMass > 0) gaussianPile(small, width * 0.25, rows / 2 + offset, smallMass, sigma(smallMass));
	for (let i = 0; i < n; i++) f.h[i] = big.h[i] + small.h[i];
	if (params.influx !== null && params.influx !== undefined) f.setTags([small.h, big.h]);
	f.relaxAll();
	return f;
}

/**
 * WIND_PAGE: the page's wind collision, in one place so the page (main.js) and the tests
 * run the same thing (QA TA-6). Half the probes' scale: 256 x 64 cells, l0 = 0.5, piles
 * of 1,500 and 375 (the probes' 12,000 and 3,000 divided by 8). Open boundary with an
 * influx of 0.34 Q, which keeps the lone big dune's sand nearly steady (Probe log item 24:
 * 0.32 shrinks it, 0.36 grows it; Duran et al. 2005 set the influx to the big dune's own
 * outflux). The offsets (rows) are the page's three choices. The camera checks for dunes
 * every `every` steps and ignores patches under `minMass`.
 */
export const WIND_PAGE = Object.freeze({
	width: 256, rows: 64, big: 1500, small: 375,
	kroy: Object.freeze({ l0: 0.5, influx: 0.34 }),
	offsets: Object.freeze([0, 5, 12]),
	every: 50, minMass: 37.5,
});

/**
 * followWind(field, minMass) -> { dunes, atEdge }: the wind collision's co-moving camera,
 * shared by the page and the tests. When the rearmost dune's centre passes 0.4 of the
 * width the field is shifted so it sits at 0.3 (WindField.recentre: only bare ground is
 * cut, upwind, where the constant influx enters; the field must use the open boundary).
 * Dunes are then found on the shifted field (so positions and atEdge are current: QA
 * CR-10f), sorted front (downwind) to back. atEdge: the front dune's centre is past
 * WIND_EDGE of the width, where its nose would soon reach the outlet; the page stops there.
 */
export const WIND_EDGE = 0.85;
export function followWind(field, minMass) {
	const find = () => measureDunes(field, minMass);
	let dunes = find();
	if (dunes.length > 0) {
		const rear = dunes[dunes.length - 1].cx;
		if (rear > field.width * 0.4) {
			// Never shift past the first column holding sand above the dune floor, so the camera
			// cuts at most a thin film, by construction rather than by luck of the field's size
			// (QA FR-2: on a small field the old rule cut dune sand). A shift limited to fully
			// bare columns stalled the page's camera: sand below the floor lay somewhere upwind
			// (where from, I did not pin down). What is cut is booked in field.cut; the tests
			// bound it (the page's runs cut ~1e-17).
			const shift = Math.min(Math.floor(rear - field.width * 0.3), firstSandColumn(field, DUNE_FLOOR));
			if (shift > 0) {
				field.recentre(shift);
				dunes = find();	// positions after the shift (QA CR-10f); only when it moved (FR-8)
			}
		}
	}
	return { dunes, atEdge: dunes.length > 0 && dunes[0].cx > field.width * WIND_EDGE };
}

/** firstSandColumn(field, floor) -> the lowest x holding more than `floor` of sand in any row (width if none). */
function firstSandColumn(field, floor) {
	const { width, rows, h } = field;
	let first = width;
	for (let y = 0; y < rows; y++) {
		const r = y * width;
		for (let x = 0; x < first; x++) if (h[r + x] > floor) { first = x; break; }
	}
	return first;
}

/**
 * measureDunes(field, minMass) -> the dunes on an open-ended field as they stand (no camera
 * move), front (downwind) to back, with their tags if the field has tracer sand. Used by
 * the cameras and by a paused widget to refresh its readouts (QA WP-3).
 */
export function measureDunes(field, minMass) {
	const tags = field.tags ?? null;
	const d = findDunes(field.h, field.width, field.rows, minMass, { floor: DUNE_FLOOR, wrapX: false, tags });
	return d.sort((a, b) => b.cx - a.cx);
}

/**
 * wernerPile(width, rows, mass, seed) -> World (Werner slab model) with a cone of about
 * `mass` slabs, 3 slabs per cell of height (Werner's slab ratio), settled.
 * Same footprint as katsukiPile's pile of mass/3 cells, so the two models start alike.
 */
export function wernerPile(width, rows, mass, seed = 1) {
	const h = new Int32Array(width * rows);
	const { peak, sigma } = pileShape(mass / 3);
	const cx = Math.max(width * 0.2, sigma * 3);
	const cy = rows / 2;
	for (let y = 0; y < rows; y++) {
		for (let x = 0; x < width; x++) {
			const r2 = (x - cx) ** 2 + (y - cy) ** 2;
			h[y * width + x] = Math.round(3 * peak * Math.exp(-r2 / (2 * sigma * sigma)));
		}
	}
	return settle(new World(width, rows, { heights: h, seed }));
}

// A cell counts as dune, not moving film, above this height (cells): well above the
// thin film the model leaves (q = 0.1 per step, mostly far thinner) and far below any
// crest drawn on the page (4-16 cells).
export const DUNE_FLOOR = 0.05;

/**
 * laneCrests(field, laneRows, lanes) -> per lane { x, h }: where the crest is and how
 * tall it is. h is the lane's tallest column. x is the sand-weighted mean x of the cells
 * within 90% of that height (plus field.offset, so it keeps counting after a recentre),
 * a sub-cell position: the tallest single cell jumps a whole cell at a time, which made
 * live speeds over 1,000 steps only good to 0.001 (QA CR-6). x is null for an empty lane.
 * The crest, not the centre of mass, because stranded scraps behind the horns drag a
 * centre of mass backward, most for the smallest dune (probe, 2026-12-16).
 */
export function laneCrests(field, laneRows, lanes) {
	const { width, h } = field;
	const out = [];
	for (let k = 0; k < lanes; k++) {
		let peak = 0;
		for (let y = k * laneRows; y < (k + 1) * laneRows; y++) {
			for (let x = 0; x < width; x++) if (h[y * width + x] > peak) peak = h[y * width + x];
		}
		let m = 0;
		let mx = 0;
		if (peak > DUNE_FLOOR) {
			const cut = peak * 0.9;
			for (let y = k * laneRows; y < (k + 1) * laneRows; y++) {
				for (let x = 0; x < width; x++) {
					const v = h[y * width + x];
					if (v >= cut) {
						m += v;
						mx += v * x;
					}
				}
			}
		}
		out.push({ x: m > 0 ? mx / m + field.offset : null, h: peak });
	}
	return out;
}

/**
 * followRear(field, laneRows, lanes, keepFrac, toFrac): the race camera. If the rearmost
 * crest has moved past keepFrac of the width, shift the field so it sits at toFrac.
 * Shared by the page and the tests, so the tests run the page's camera. Returns the
 * crests it measured (so the caller need not measure twice).
 */
export function followRear(field, laneRows, lanes, keepFrac = 0.35, toFrac = 0.15) {
	const crests = laneCrests(field, laneRows, lanes);
	const xs = crests.map((c) => c.x).filter((x) => x !== null);
	if (xs.length > 0) {
		const rear = Math.min(...xs) - field.offset;
		if (rear > field.width * keepFrac) field.recentre(Math.floor(rear - field.width * toFrac));
	}
	return crests;
}

/**
 * crestSpeeds(history) -> per lane speed in cells per step, or null when it cannot be
 * known yet. history: [{ steps, c: [x per lane] }, ...] oldest first (crest x from
 * laneCrests, which already includes field.offset). Speed = distance / steps between
 * the oldest and newest record.
 */
export function crestSpeeds(history) {
	if (history.length < 2) return null;
	const a = history[0];
	const b = history[history.length - 1];
	if (b.steps <= a.steps) return null;
	return b.c.map((x, k) => (x === null || a.c[k] === null ? null : (x - a.c[k]) / (b.steps - a.steps)));
}

/** tallest(h) -> the tallest column's height (in whatever units h holds). */
export function tallest(h) {
	let m = 0;
	for (let i = 0; i < h.length; i++) if (h[i] > m) m = h[i];
	return m;
}

/**
 * followDunes(field, minMass, keepFrac, toFrac) -> the dunes on the field (findDunes,
 * above DUNE_FLOOR, at least minMass), sorted front (downwind) to back. Like the race
 * camera, shifts the field once the rearmost dune passes keepFrac of the width.
 * Positions returned are field coordinates before any shift made by this call.
 */
export function followDunes(field, minMass, keepFrac = 0.3, toFrac = 0.15) {
	const dunes = findDunes(field.h, field.width, field.rows, minMass, { floor: DUNE_FLOOR, wrapX: false });
	dunes.sort((a, b) => b.cx - a.cx);
	if (dunes.length > 0) {
		const rear = dunes[dunes.length - 1].cx;
		if (rear > field.width * keepFrac) field.recentre(Math.floor(rear - field.width * toFrac));
	}
	return dunes;
}

/**
 * frontVerdict(dunes) -> which dune is in front, as the page words it: "one dune",
 * "the bigger dune", "the smaller dune", or null with no dunes. dunes: front to back, as
 * followDunes returns them. Front is compared with the rearmost (QA FR-8: this lived in
 * main.js, untested).
 */
export function frontVerdict(dunes) {
	if (dunes.length === 0) return null;
	if (dunes.length === 1) return "one dune";
	return dunes[0].mass > dunes[dunes.length - 1].mass ? "the bigger dune" : "the smaller dune";
}

/** crestLead(crests, offset) -> the front-most crest's x in field coordinates, or null. */
export function crestLead(crests, offset) {
	const xs = crests.map((c) => c.x).filter((x) => x !== null);
	return xs.length ? Math.max(...xs) - offset : null;
}
