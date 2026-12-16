/* kroy.js — a dune model with the wind in it: the "minimal model" of Kroy, Sauermann and
 * Herrmann, "Minimal model for aeolian sand dunes", Phys. Rev. E 66, 031302 (2002),
 * arXiv cond-mat/0203040, the model family behind the 2003-2005 collision papers.
 * Re-implemented here from the paper's text, in grid units (cells, and a time unit set by
 * the flat-ground flux). Where this differs from the paper, the comment says so.
 *
 * Each step:
 *   1. Separation bubble. Behind every brink where the ground drops off steeper than 14°,
 *      the air flow separates. The paper models the separating streamline as a cubic that
 *      leaves the brink smoothly and falls at most 14° (its eqs. 27-29). The dune plus its
 *      bubbles is the "envelope" the wind sees; inside a bubble the wind exerts no drag.
 *   2. Wind drag (shear stress). For a smooth hill, the drag's relative change is, in
 *      Fourier space (eq. 12), tau_hat(k) = A kx (kx + i B |kx|) / |k| * h_env(k), with
 *      A = 4, B = 0.25. Its 1D form is A (|k| + i B k): a Hilbert transform of the slope
 *      plus B times the slope, which puts the peak drag slightly UPWIND of the crest.
 *      The paper names that shift as one of two "key ingredients" for dunes to form at all;
 *      the other is the saturation transient of step 3.
 *   3. Sand flux. The sand carried, q, relaxes toward what the wind can carry, q_s(tau),
 *      over the saturation length l_s (eq. 30): l_s dq/dx = q (1 - q / q_s). Bare ground
 *      cannot be eroded. Inside a bubble the wind carries nothing and the sand drops out.
 *   4. Mass conservation: dh/dt = -dq/dx.
 *   5. Optional, off by default: a sideways push on the moving sand (`lateral`, after the
 *      lateral stress of Schwammle & Herrmann 2005) and a downhill pull across the wind
 *      (`gamma`, after the gravity term of the same paper and of Duran et al. 2005). Both
 *      are my adaptations, not the papers' equations: the sand's direction follows the
 *      total push, and the strengths are numbers I set (see KROY_PARAMS). Without them
 *      each row moves its sand straight downwind and the horns run away (docs/design.md
 *      Probe log 26); with them a big dune settles into a nearly steady crescent-shaped
 *      mound (item 26; small ones lose sand at the page's influx).
 *   6. Avalanches at 34° (inherited from SandField; across the x seam only when periodic).
 * What is mine, not the paper's: the flux laws are simplified and dimensionless. Eq. 31's
 * grain speed depends on the drag through eq. 32; here the transport speed is just
 * sqrt(tau) and the saturation length keeps a constant numerator l0 (QA WP-5). The flux
 * is stepped cell to cell with
 * the exact solution of eq. 30 over one cell (stable for any l_s); deposition inside a
 * bubble happens over depositLength saturation lengths.
 * Two upwind boundaries (KROY_PARAMS.influx):
 *   - open (a number): a constant influx enters every row at x = 0 and what leaves the
 *     downwind edge is gone (booked in `lost`), as in Duran et al. 2005's collisions. The
 *     page and its measurements use this, with recentre() as a co-moving camera that keeps
 *     the inlet in bare ground upwind of every dune.
 *   - re-injection (null): the outflow comes back in at x = 0 spread evenly across the
 *     rows (the quasi-periodic boundary of Schwammle & Herrmann 2005: "the sand outflux at
 *     the outlet is integrated and the same amount of sand enters the field inlet as a
 *     constant influx"), held in `inFlight` meanwhile. That field is periodic both ways
 *     and cannot be recentred. QA (2026-12-16, XA-1) found the spreading seam reshapes any
 *     dune that crosses it: in the probe runs checked, a merged dune split exactly where it
 *     straddled the seam, so the page's first collision numbers are not trusted and were
 *     re-measured on the open boundary (docs/design.md Probe log, part 2, items 23-27).
 * total() + inFlight + lost is constant to rounding either way.
 * Tracer sand (setTags, open boundary only): optional per-cell heights of sand by origin
 * (the page tags the small pile's sand and the big pile's). Erosion takes a cell's mix,
 * deposition drops the moving sand's mix, sideways transfers and avalanches move the
 * giver's mix, and sand blown in carries no tag. So for each tag, its sand on the ground
 * plus tagLost (gone downwind or cut by the camera) is constant to rounding. It answers
 * whose sand a dune is made of, which masses alone cannot (QA WP-1, 2026-12-16).
 */

import { SandField } from "./katsuki.js";
import { makeFft2d } from "./fft.js";

export const KROY_PARAMS = Object.freeze({
	A: 4,	// eq. 12: "For definiteness we often work with the values A = 4 and B = 0.25"
	B: 0.25,
	threshold: 0.5,	// tau_t / tau_0: on flat ground the wind is at twice the threshold
	l0: 3,	// saturation length on flat ground, in cells
	Q: 1,	// saturated flux on flat ground (cells^2 per time unit)
	separation: Math.tan((14 * Math.PI) / 180),	// 0.249: steepest drop the flow follows
	depositLength: 1,	// saturation lengths (l0) over which sand settles out inside a bubble
	brinkFloor: 0.3,	// in l0: a drop from lower than this is a film's edge, not a brink
	seed: 1e-4,	// residual flux where sand lies but none is moving yet (paper: "small residual influx")
	maxDh: 0.02,	// largest height change per step, cells (sets the time step)
	// Upwind boundary: null = re-inject the outflow evenly (quasi-periodic); a number =
	// a constant influx, as a fraction of Q, on every row, with the outflow lost
	// (the open boundary with constant influx that Duran et al. 2005 used for collisions).
	influx: null,
	// Sideways push: Schwammle & Herrmann (Eur. Phys. J. E 16, 57, 2005; arXiv
	// cond-mat/0304695) eq. 3 gives tau_y = 2/U^2 * kx ky/|k| * h, the leading factor of
	// their tau_x, whose log correction Kroy's A = 4 folds in. Here tau_y uses A times this
	// factor; lateral = 1 is the same multiplier as along the wind, not a derived value.
	// 0 = off: every row moves its sand straight downwind.
	lateral: 0,
	// Downhill pull on moving grains, across the wind only: the -g grad h force in the
	// grains' momentum balance (S&H 2005 eq. 8; Duran et al. 2005 eq. 3), adapted here as
	// gamma * dh/dy taken off the sideways push. Its strength is my setting: the papers'
	// value is in physical units this grid does not have. 0 = off.
	gamma: 0,
});

// Largest step-to-step growth of the time step (see _dtPrev).
const DT_GROWTH = 1.05;
// Below this push (relative to flat ground) no sideways flux is computed: q is ~0 there
// anyway (the threshold is 0.5), and q * tau_y / tau would blow up as tau -> 0.
const LATERAL_MIN_TAU = 0.05;

/**
 * saturatedFlux(tau, kp), saturationLength(tau, kp): eq. 31's shape in this grid's units.
 *   tau — drag relative to flat ground; kp — merged KROY_PARAMS (threshold r, Q, l0).
 * Saturated flux q_s = Q (tau - r) sqrt(tau) / (1 - r): (tau - tau_t) times a transport
 * speed that grows like sqrt(tau), normalised so flat ground (tau = 1) carries Q.
 * Saturation length l_s = l0 / (tau / r - 1): l0 on flat ground when r = 0.5, shorter
 * in stronger wind. Both are for tau > r (below the threshold nothing moves).
 */
export function saturatedFlux(tau, kp) {
	return (kp.Q * (tau - kp.threshold) * Math.sqrt(tau)) / (1 - kp.threshold);
}
export function saturationLength(tau, kp) {
	return kp.l0 / (tau / kp.threshold - 1);
}

/**
 * checkParams(kp): throw on parameter values the model cannot run with (Power of Ten 5).
 * kp: merged KROY_PARAMS. Returns nothing.
 */
function checkParams(kp) {
	const bad = [];
	if (!(kp.threshold > 0 && kp.threshold < 1)) bad.push("threshold must be in (0, 1)");
	for (const k of ["l0", "Q", "maxDh", "depositLength", "brinkFloor", "seed", "separation", "A"]) {
		if (!(kp[k] > 0 && Number.isFinite(kp[k]))) bad.push(`${k} must be finite and > 0`);
	}
	for (const k of ["B", "lateral"]) if (!Number.isFinite(kp[k])) bad.push(`${k} must be finite`);
	if (!(kp.gamma >= 0 && Number.isFinite(kp.gamma))) bad.push("gamma must be finite and >= 0");
	if (kp.influx !== null && !(kp.influx >= 0 && Number.isFinite(kp.influx))) bad.push("influx must be null or finite and >= 0");
	if (bad.length) throw new Error(`WindField: ${bad.join("; ")}`);
}

/**
 * WindField: SandField whose step() is the wind-driven model above.
 *   new WindField(width, rows, { kroy, heights }) — width and rows powers of 2 (FFT)
 * Adds this.time (model time, the unit set by Q), this.inFlight (sand between leaving the
 * downwind edge and re-entering upwind), and the per-cell this.tau (relative drag,
 * 1 = flat), this.bubble (1 inside a separation bubble) and this.q (downwind flux),
 * which the tests read.
 */
export class WindField extends SandField {
	constructor(width, rows, { kroy = {}, heights = null } = {}) {
		super(width, rows, { heights });
		if ((width & (width - 1)) !== 0 || (rows & (rows - 1)) !== 0) {
			throw new Error(`WindField: ${width}x${rows} must be powers of 2 (FFT)`);
		}
		this.kp = { ...KROY_PARAMS, ...kroy };
		checkParams(this.kp);
		// Avalanches cross the x seam only when the field is periodic (re-injection); with
		// the open boundary sand past the downwind edge must not slide in at the inlet.
		this.wrapX = this.kp.influx === null;
		const n = width * rows;
		this.time = 0;
		this.inFlight = 0;
		this.outflow = 0;	// total flux leaving the downwind edge in the last step (all rows)
		// The previous step's time step. The downwind march caps each cell's erosion at
		// what it holds over this (times DT_GROWTH), and the next step may grow by at most
		// DT_GROWTH, so erosion cannot dig below bare ground (beyond float rounding).
		this._dtPrev = 0.01;
		// Sand created by raising a cell that the step drove below zero. The erosion cap
		// keeps this at float rounding (the tests pin < 1e-12); `lost` books it either way.
		this.clamped = 0;
		this.env = new Float64Array(n);
		this.bubble = new Uint8Array(n);
		this.tau = new Float64Array(n);
		this.tauY = new Float64Array(n);
		this.q = new Float64Array(n);
		this._dh = new Float64Array(n);
		this._re = new Float64Array(n);
		this._im = new Float64Array(n);
		this._yRe = new Float64Array(n);
		this._yIm = new Float64Array(n);
		this._qy = new Float64Array(n);
		this.cut = 0;	// sand the co-moving camera has cut off upwind (the tests require 0)
		this.tags = null;	// set by setTags: per-cell sand heights by origin
		this.tagLost = null;	// per tag: sand gone downwind or cut by the camera
		this._fft = makeFft2d(width, rows);
		this._kernel(width, rows);
	}

	/**
	 * Precompute eq. 12's multiplier for every (kx, ky): real and imaginary parts, and the
	 * sideways kernel. The odd parts (kx |kx| and kx ky) are zeroed on the Nyquist lines,
	 * where the sign of k is undefined and a real field would get an imaginary response
	 * (QA XA-10).
	 */
	_kernel(w, rows) {
		const { A, B, lateral } = this.kp;
		this._kRe = new Float64Array(w * rows);
		this._kIm = new Float64Array(w * rows);
		this._kY = new Float64Array(w * rows);
		for (let my = 0; my < rows; my++) {
			const ky = (2 * Math.PI * (my < rows / 2 ? my : my - rows)) / rows;
			for (let mx = 0; mx < w; mx++) {
				const kx = (2 * Math.PI * (mx < w / 2 ? mx : mx - w)) / w;
				const k = Math.hypot(kx, ky);
				if (k === 0) continue;
				const i = my * w + mx;
				this._kRe[i] = (A * kx * kx) / k;
				if (mx !== w / 2) this._kIm[i] = (A * B * kx * Math.abs(kx)) / k;
				if (mx !== w / 2 && my !== rows / 2) this._kY[i] = (lateral * A * kx * ky) / k;
			}
		}
	}

	/**
	 * recentre(shift): the co-moving camera. With the open boundary (influx a number) the
	 * field is shifted `shift` cells upwind as SandField does it: the upwind strip is cut
	 * off (its sand is booked as lost and in this.cut; the camera, followWind, shifts at most
	 * to the first sand above the dune floor) and bare ground appears downwind. The inlet then stays in bare ground upwind of every dune,
	 * as in Duran et al. 2005's collisions. With re-injection (influx null) it is refused:
	 * that field is periodic, and moving the dunes relative to the fixed seam where the
	 * outflow is spread over the rows changes what happens (QA XA-1, 2026-12-16).
	 */
	recentre(shift) {
		if (this.kp.influx === null) {
			throw new Error("WindField: a re-injecting (periodic) field cannot be recentred; use an open boundary (influx)");
		}
		if (Number.isInteger(shift) && shift > 0) {
			for (let y = 0; y < this.rows; y++) {
				for (let x = 0; x < shift && x < this.width; x++) this.cut += this.h[y * this.width + x];
			}
		}
		if (this.tags !== null && Number.isInteger(shift) && shift > 0) {
			const { width: w, rows } = this;
			this.tags.forEach((tag, k) => {
				for (let y = 0; y < rows; y++) {
					const r = y * w;
					for (let x = 0; x < shift && x < w; x++) this.tagLost[k] += tag[r + x];
					for (let x = 0; x < w; x++) tag[r + x] = x + shift < w ? tag[r + x + shift] : 0;
				}
			});
		}
		super.recentre(shift);
	}

	/**
	 * setTags(layers): start tracking sand by origin. layers: an array of arrays, one per
	 * origin, each the per-cell height of that origin's sand; together they may not exceed
	 * h anywhere (the rest is untagged). They are COPIED: the field owns its tag storage, so
	 * no tag can alias h, another tag or a working buffer (QA F2-5, F3-6); read them back
	 * from this.tags. Open boundary only: re-injection would need the tags carried in
	 * flight too. Returns nothing.
	 */
	setTags(layers) {
		if (this.kp.influx === null) throw new Error("WindField: tracer sand needs the open boundary (influx)");
		const n = this.h.length;
		for (const layer of layers) if (layer.length !== n) throw new Error("WindField: bad tag array");
		const tags = layers.map((layer) => Float64Array.from(layer));
		for (let i = 0; i < n; i++) {
			let s = 0;
			for (const tag of tags) {
				if (!(tag[i] >= 0 && Number.isFinite(tag[i]))) throw new Error("WindField: bad tag array");
				s += tag[i];
			}
			if (s > this.h[i] * (1 + 1e-12) + 1e-12) throw new Error(`WindField: tags exceed the sand at cell ${i}`);
		}
		this.tags = tags;
		this._tags = tags;	// SandField's avalanche moves them
		this.tagLost = tags.map(() => 0);
		this._tagD = tags.map(() => new Float64Array(n));
		this._tagFlux = new Float64Array(tags.length);
		this._tagOut = new Float64Array(tags.length);
	}

	/** tagTotal(k) -> tag k's sand on the ground now. */
	tagTotal(k) {
		let s = 0;
		for (const v of this.tags[k]) s += v;
		return s;
	}

	/** step(): one model step (bubbles, drag, flux, move sand, sideways move, avalanche). */
	step() {
		this._bubbles();
		this._drag();
		const dt = this._flux();
		if (this.kp.lateral !== 0 || this.kp.gamma !== 0) this._lateral(dt);
		this.time += dt;
		this.relax();
		this.steps++;
	}

	/**
	 * _bubbles(): fill this.env (dune + bubbles) and this.bubble (1 inside one), row by
	 * row. A brink is a sand cell taller than brinkFloor * l0 whose next cell downwind is
	 * lower by more than the separation slope, while the cell before it is not such a
	 * drop. Each bubble runs until the cubic of eq. 28 reaches zero or meets ground that
	 * stands above it (it has reattached there, and scanning for brinks resumes at that
	 * cell, so a second dune's brink inside the first one's shadow is still found:
	 * QA XA-7). On the periodic field a bubble may wrap across the x seam, and where bubbles
 * overlap there the higher one wins; on the open field it ends at the outlet.
	 */
	_bubbles() {
		const { width: w, rows, h, env, bubble } = this;
		const sep = this.kp.separation;
		const floor = this.kp.brinkFloor * this.kp.l0;
		env.set(h);
		bubble.fill(0);
		for (let y = 0; y < rows; y++) {
			const r = y * w;
			for (let x = 0; x < w; x++) {
				const hd = h[r + x];
				// Past an open edge there is bare ground, not the far side (QA FR-3/WP-4). (At the
				// last column the bubble has no cells on the open field anyway; QA MU-8.)
				const ahead = x + 1 < w || this.wrapX ? h[r + ((x + 1) % w)] : 0;
				const behind = x > 0 || this.wrapX ? h[r + ((x - 1 + w) % w)] : 0;
				if (hd < floor || hd - ahead <= sep || behind - hd > sep) continue;
				// Eq. 29 (small-slope form) for the bubble length, eq. 28 for its shape.
				// nu is clamped to +-0.9, so Lb stays under 8 brink heights.
				const hdp = hd - behind;
				const nu = Math.max(-0.9, Math.min(0.9, hdp / sep));
				const Lb = (3 * hd / (2 * sep)) * (1 + nu / 4 + (nu * nu) / 8);
				const a3 = 2 * hd + hdp * Lb;
				const a2 = -(3 * hd + 2 * hdp * Lb);
				const a1 = hdp * Lb;
				// Cells x+1 .. x+last lie inside z <= 1; on the open field the bubble ends at
				// the outlet instead of wrapping onto the inlet.
				const last = this.wrapX ? Math.floor(Lb) : Math.min(Math.floor(Lb), w - 1 - x);
				let j = 1;
				for (; j <= last; j++) {
					const z = j / Lb;
					const s = ((a3 * z + a2) * z + a1) * z + hd;
					const i = r + ((x + j) % w);
					if (s <= h[i]) break;	// reattached on the ground here
					if (s > env[i]) env[i] = s;
					bubble[i] = 1;
				}
				x += j - 1;	// the loop's x++ lands on the reattachment cell
			}
		}
	}

	/**
	 * _drag(): this.tau = 1 + tau_hat from eq. 12 on the envelope; 0 inside bubbles.
	 * With lateral != 0 also this.tauY, the sideways push, from the same spectrum.
	 */
	_drag() {
		const { _re: re, _im: im, _kRe: kRe, _kIm: kIm, env, tau, bubble } = this;
		const lateral = this.kp.lateral !== 0;
		re.set(env);
		im.fill(0);
		this._fft.forward(re, im);
		const { _yRe: yRe, _yIm: yIm, _kY: kY } = this;
		for (let i = 0; i < re.length; i++) {
			const a = re[i], b = im[i];
			if (lateral) { yRe[i] = a * kY[i]; yIm[i] = b * kY[i]; }	// kY is real
			re[i] = a * kRe[i] - b * kIm[i];
			im[i] = a * kIm[i] + b * kRe[i];
		}
		this._fft.inverse(re, im);
		for (let i = 0; i < tau.length; i++) tau[i] = bubble[i] ? 0 : Math.max(0, 1 + re[i]);
		if (!lateral) return;
		this._fft.inverse(yRe, yIm);
		for (let i = 0; i < tau.length; i++) this.tauY[i] = bubble[i] ? 0 : yRe[i];
	}

	/**
	 * _lateral(dt): the sideways part of the sand flux. The sand moves along the total push
	 * (1 + tau_hat_x, tau_y - gamma dh/dy), so its sideways flux is that ratio times q.
	 * Every transfer between neighbouring rows is computed from the heights as they stand
	 * before this pass (edge flux = mean of the two cells'), capped at half of what the
	 * giving cell held, then all are applied together: so no cell gives more than it had,
	 * total sand is unchanged, and the sweep order cannot bias the result (QA XA-6). Every
	 * changed cell and its neighbours go on the avalanche worklist. Rows wrap.
	 */
	_lateral(dt) {
		const { width: w, rows, h, q, tau, tauY, _qy: qy, _dh: d } = this;
		const g = this.kp.gamma;
		for (let i = 0; i < q.length; i++) {
			if (!(h[i] > 0 && tau[i] > LATERAL_MIN_TAU)) { qy[i] = 0; continue; }
			const y = (i / w) | 0, x = i - y * w;
			const slopeY = (h[((y + 1) % rows) * w + x] - h[((y - 1 + rows) % rows) * w + x]) / 2;
			qy[i] = (q[i] * (tauY[i] - g * slopeY)) / tau[i];
		}
		d.fill(0);
		for (let y = 0; y < rows; y++) {
			const r = y * w;
			const s = ((y + 1) % rows) * w;	// the row on the +y side of this edge
			for (let x = 0; x < w; x++) {
				const f = (dt * (qy[r + x] + qy[s + x])) / 2;	// > 0: sand moves from row y to y+1
				if (f === 0) continue;
				const from = f > 0 ? r + x : s + x;
				const to = f > 0 ? s + x : r + x;
				const m = Math.min(Math.abs(f), h[from] / 2);
				if (m <= 0) continue;
				d[from] -= m;
				d[to] += m;
				if (this.tags !== null) this._moveTags(from, to, m / h[from]);
			}
		}
		for (let i = 0; i < h.length; i++) {
			if (d[i] === 0) continue;
			h[i] = Math.max(0, h[i] + d[i]);	// >= 0 by the cap; max() only guards rounding
			this._enqueue(i);
			this._enqueueNeighbours(i);
		}
		if (this.tags !== null) this._applyTags();
	}

	/** Book a share of cell `from`'s tagged sand (as it stood before the pass) to `to`. */
	_moveTags(from, to, share) {
		this.tags.forEach((tag, k) => {
			const mk = tag[from] * share;
			this._tagD[k][from] -= mk;
			this._tagD[k][to] += mk;
		});
	}

	/**
	 * _applyTags(): add the booked tag changes (this._tagD), then keep every cell's tags
	 * within its sand: never below zero, and scaled down if rounding left them above h.
	 * Clears the bookings. Returns nothing.
	 */
	_applyTags() {
		const { h, tags, _tagD: tagD } = this;
		for (let i = 0; i < h.length; i++) {
			let s = 0;
			for (let k = 0; k < tags.length; k++) {
				if (tagD[k][i] !== 0) { tags[k][i] = Math.max(0, tags[k][i] + tagD[k][i]); tagD[k][i] = 0; }
				s += tags[k][i];
			}
			if (s > h[i]) {
				const f = s > 0 ? h[i] / s : 0;
				for (let k = 0; k < tags.length; k++) tags[k][i] *= f;
			}
		}
	}

	/**
	 * _marchTags(i, fluxIn, fluxOut): carry the tags through cell i of the downwind march.
	 * Erosion (fluxOut > fluxIn) picks up the cell's mix; deposition drops a share of the
	 * moving sand's mix equal to the share of the flux that settles. Books the rate of
	 * change of each tag at i in this._tagD (scaled by dt once dt is known).
	 */
	_marchTags(i, fluxIn, fluxOut) {
		const { tags, _tagFlux: tf, _tagD: tagD, h } = this;
		for (let k = 0; k < tags.length; k++) {
			let change = 0;
			if (fluxOut > fluxIn) {
				change = h[i] > 0 ? ((fluxOut - fluxIn) * tags[k][i]) / h[i] : 0;
				tf[k] += change;
				change = -change;
			} else if (fluxOut < fluxIn) {
				const settle = tf[k] * (1 - fluxOut / fluxIn);
				tf[k] -= settle;
				change = settle;
			}
			tagD[k][i] = change;
		}
	}

	/**
	 * _flux(): march the sand flux downwind along every row, then move sand by mass
	 * conservation with a time step that keeps every height change under maxDh.
	 * Returns the time step taken.
	 */
	_flux() {
		const { width: w, rows, h, tau, q, _dh: dh } = this;
		const kp = this.kp;
		const { seed, threshold: r, Q, l0 } = kp;
		const dropRate = Math.exp(-1 / (this.kp.depositLength * l0));
		// Inflow per row this step. Re-injection draws the sand in flight down over the
		// step; dividing by the largest dt this step can take means it never draws more
		// than is in flight.
		const qIn = this.kp.influx === null ? this.inFlight / (rows * this._dtPrev * DT_GROWTH) : this.kp.influx * Q;
		let worst = 0;
		let outflow = 0;
		const tags = this.tags;
		if (tags !== null) this._tagOut.fill(0);
		for (let y = 0; y < rows; y++) {
			const row = y * w;
			let flux = qIn;
			let prev = flux;
			if (tags !== null) this._tagFlux.fill(0);	// sand blowing in carries no tag
			for (let x = 0; x < w; x++) {
				const i = row + x;
				const t = tau[i];
				if (t <= r) {
					flux *= dropRate;	// no wind above the threshold: the sand drops out
				} else {
					const qs = saturatedFlux(t, kp);
					const ls = saturationLength(t, kp);
					const f = flux < seed && flux < qs ? seed : flux;
					const next = qs / (1 + (qs / f - 1) * Math.exp(-1 / ls));	// eq. 30 over one cell
					// Erosion is the flux gained here; it may not exceed what the cell holds.
					// On bare ground (h = 0) that caps the gain at zero, so bare ground is never
					// dug and flux below saturation carries on unchanged (QA MU-2: a separate
					// bare-ground branch here was redundant with this cap).
					flux = Math.min(next, flux + h[i] / (this._dtPrev * DT_GROWTH));
				}
				q[i] = flux;
				dh[i] = -(flux - prev);
				if (tags !== null) this._marchTags(i, prev, flux);
				prev = flux;
				const m = Math.abs(dh[i]);
				if (m > worst) worst = m;
			}
			outflow += flux;
			if (tags !== null) for (let k = 0; k < tags.length; k++) this._tagOut[k] += this._tagFlux[k];
		}
		const dt = Math.min(worst > 0 ? Math.min(1, this.kp.maxDh / worst) : 1, this._dtPrev * DT_GROWTH);
		this._dtPrev = dt;
		this.outflow = outflow;
		// The ground gains dt * (inflow - outflow) this step; the other side is booked so
		// total() + inFlight + lost stays constant: in flight with re-injection, lost (sand
		// gone downwind minus sand supplied upwind) with the open boundary.
		const net = dt * (outflow - qIn * rows);
		if (this.kp.influx === null) this.inFlight += net;
		else this.lost += net;
		if (tags !== null) {
			for (let k = 0; k < tags.length; k++) {
				this.tagLost[k] += dt * this._tagOut[k];
				const D = this._tagD[k];
				for (let i = 0; i < D.length; i++) D[i] *= dt;	// rates -> amounts this step
			}
		}
		for (let i = 0; i < h.length; i++) {
			if (dh[i] === 0) continue;
			const v = h[i] + dt * dh[i];
			if (v < 0) {
				// Raising v (negative) to 0 adds |v| of sand; take it off `lost` so
				// the sum stays put (the sign CR-11 caught in katsuki.js).
				this.lost += v;
				this.clamped -= v;
				h[i] = 0;
			} else {
				h[i] = v;
			}
			this._enqueue(i);
			this._enqueueNeighbours(i);
		}
		if (tags !== null) this._applyTags();
		return dt;
	}
}
