/* src/kink.js — the arithmetic behind "The Gate That Could Not Fail".
 *
 * Pure functions, no DOM, no state. Everything the page draws or prints comes
 * from here so that test/kink.test.js pins the demo: if the canvas ever shows
 * a number the tests cannot see, the page has started measuring itself — which
 * is the exact failure the page is about.
 *
 * Vocabulary (from unheard/probes/clickscan.py, the detector this page is
 * built around; clickscan cut the signal into fixed 5 ms blocks, the page
 * centres a window on each sample, and both windows contain the sample being
 * tested, which is all the bound below needs):
 *   samples  — a Float64Array of audio, one number per sample, |x| ≤ 1.
 *   kink     — the second difference k[i] = x[i+1] − 2·x[i] + x[i−1]. A smooth
 *              signal has a small kink everywhere; a discontinuity has a spike.
 *   floor    — a "typical kink nearby": a statistic (RMS or median of |k|) over
 *              a window of w samples centred on i. 5 ms at 44.1 kHz = 220.
 *   ratio    — |k[i]| ÷ floor. The detector fired when this exceeded a threshold.
 *
 * The bound the page demonstrates: if the window CONTAINS sample i, then
 *   floor_rms² = mean(k² over window) ≥ k[i]² / w   ⇒   ratio ≤ √w.
 * No input can push the RMS ratio above √w. A median floor has no such bound.
 */

/* Hard caps (Power of Ten rule 3: bound every buffer). A fixture longer than
 * MAX_SECONDS at 48 kHz or a window wider than MAX_W is a caller bug, not a
 * use case — the page uses 50 ms and w = 220. */
export const MAX_SECONDS = 3;
export const MAX_SR = 48000;
export const MAX_W = 4096;
export const MAX_CURVE_POINTS = 512;

/* Floor clamp: a window of pure zeros has RMS 0 and median 0, and dividing by
 * zero would print "Infinity" where the page wants a number. 1e-6 (≈ −120 dBFS)
 * is far below anything audible, and it is the same clamp clickscan.py uses,
 * so the demo's numbers match the detector's. */
export const FLOOR_MIN = 1e-6;

/* The two thresholds the copy talks about. asked: the 40x I chose on
 * 2026-09-16 for the RMS-floor detector. shipped: KINK_RATIO = 30.0 in
 * unheard/probes/clickscan.py, the median-floor detector's threshold,
 * set between the highest ratio measured on the four published renders (13.5x) and a synthetic click
 * (38.6x), per its docstring (checked 2026-12-10). Here rather than in
 * page.js so every number the chart prints comes from this tested module. */
export const THRESHOLDS = Object.freeze({ asked: 40, shipped: 30 });

/* The page's fixture, exported so test/kink.test.js pins the SAME numbers the
 * reader sees — a test that used its own fixture would let the demo drift.
 *   sr 44100, w 220         — the incident's rate and 5 ms window.
 *   seconds 0.05            — 2,205 samples; enough to centre a full window
 *                             at `at` with room either side to draw.
 *   freq 1000, amp 0.5      — a −6 dBFS sine (0.5 = −6.02 dBFS), as the copy
 *                             says. 1 kHz rather than 440 Hz is a design call:
 *                             a sine's own kink scales with freq², and at
 *                             440 Hz it is so small that the ratio saturates
 *                             in the first 4% of the slider — the "climbs and
 *                             then flattens" would be invisible. At 1 kHz the
 *                             climb spans the first third of the range.
 *   maxStep 0.5             — the slider's top; 0.5 + 0.5 keeps |x| ≤ 1.
 *   at 1102                 — mid-fixture, so the window is never clipped. */
export const DEMO = Object.freeze({
	sr: 44100, seconds: 0.05, freq: 1000, amp: 0.5, at: 1102, w: 220, maxStep: 0.5,
});

/* Builds the demo fixture: a sine of amplitude `amp` at `freq` Hz, `seconds`
 * long at sample rate `sr`, with a level STEP of size `step` added to every
 * sample from index `at` onward (0 → no step).
 *
 * Receives one options object (named fields so a call site cannot swap two
 * numbers silently). Returns a new Float64Array of length round(seconds·sr).
 *
 * Why a level step and not a single-sample glitch: the step is what the real
 * control click was (clickscan_control.py adds 0.05 to a run of samples), it
 * is what a bad buffer seam produces, and it is what a reader means by
 * "a click". It puts TWO equal kinks in the window (+step at at−1, −step at
 * at), which is why the RMS ratio for a step tops out at √(w/2), below the
 * lone-spike ceiling of √w — see stepBound() and the tests.
 *
 * Deterministic on purpose: no Math.random anywhere in this project. */
export function makeSine({ sr, seconds, freq, amp, step, at }) {
	if (!(sr > 0 && sr <= MAX_SR)) throw new RangeError(`sr out of range: ${sr}`);
	if (!(seconds > 0 && seconds <= MAX_SECONDS)) throw new RangeError(`seconds out of range: ${seconds}`);
	// A missing field would otherwise turn into NaN samples from `at` onward
	// and draw a silently empty chart (QA 2026-12-10 CR-8).
	for (const [name, v] of [["freq", freq], ["amp", amp], ["step", step]]) {
		if (!Number.isFinite(v)) throw new RangeError(`${name} must be a finite number, got ${v}`);
	}
	const n = Math.round(seconds * sr);
	if (!(Number.isInteger(at) && at >= 1 && at < n - 1)) throw new RangeError(`at=${at} must be an interior index of ${n} samples`);
	const out = new Float64Array(n);
	const omega = 2 * Math.PI * freq / sr; // radians advanced per sample
	for (let i = 0; i < n; i++) {
		out[i] = amp * Math.sin(omega * i) + (i >= at ? step : 0);
	}
	return out;
}

/* Second difference of a signal: k[i] = x[i+1] − 2·x[i] + x[i−1].
 *
 * Receives a Float64Array (or any indexable numeric array) of samples.
 * Returns a Float64Array of the same length; the two edge samples have no
 * both-sided neighbours and are set to 0 rather than dropped, so index i in
 * the kink array is the same sample as index i in the input — the page relies
 * on that alignment to draw the spike under the step. (clickscan.py used
 * np.diff(n=2), which shortens the array by two; same numbers, shifted index.) */
export function secondDifference(samples) {
	const n = samples.length;
	const k = new Float64Array(n);
	for (let i = 1; i < n - 1; i++) {
		k[i] = samples[i + 1] - 2 * samples[i] + samples[i - 1];
	}
	return k;
}

/* Returns [lo, hi) — the index range of the w-sample window centred on i,
 * clipped to the array. The window always CONTAINS i (that containment is
 * the whole bound) and never holds more than w samples; near either edge it
 * shrinks rather than sliding inward. (Until 2026-12-10 the left edge slid
 * instead, contrary to this comment; QA CR-4/TA-3. Interior windows, the only
 * kind the page draws, are unchanged.)
 *
 * Receives the array length n, the centre index i, the window width w
 * (integers). Returns [lo, hi]. Exported so the page shades exactly this
 * range and the tests pin it. */
export function windowRange(n, i, w) {
	const half = Math.floor(w / 2);
	const lo = Math.max(0, i - half);
	const hi = Math.min(n, i - half + w);
	return [lo, hi];
}

/* The window's length in milliseconds, for the labels. Receives w samples
 * and the rate sr; returns w / sr in ms (4.988... for 220 at 44.1 kHz, which
 * the page rounds to "5 ms"). */
export function windowMs(w, sr) {
	return (w / sr) * 1000;
}

/* The floor statistic at ONE index: RMS of the kink over the window (stat
 * "rms"), or the median of |kink| over it (stat "median"), clamped to
 * FLOOR_MIN. This is the primitive; windowFloor() maps it across a whole
 * array. Kept as its own function because the page only needs the floor at
 * the step, and computing 2,000 medians per slider tick for one readout
 * would be wasted work on a phone.
 *
 * Receives the kink array, index i, window width w, and the stat name.
 * Returns a number ≥ FLOOR_MIN. Throws on an unknown stat rather than
 * silently defaulting — a typo here must not become a quiet RMS floor,
 * which is precisely how a detector goes inert. */
export function floorAt(kink, i, w, stat) {
	// Integers only: a fractional w summed three samples and divided by 2.5
	// (QA 2026-12-10 CR-8/XK-6).
	if (!(Number.isInteger(w) && w >= 1 && w <= MAX_W)) throw new RangeError(`window w out of range: ${w}`);
	if (!(Number.isInteger(i) && i >= 0 && i < kink.length)) throw new RangeError(`index ${i} outside kink array of ${kink.length}`);
	const [lo, hi] = windowRange(kink.length, i, w);
	const count = hi - lo;
	let value;
	if (stat === "rms") {
		let sumSq = 0;
		for (let j = lo; j < hi; j++) sumSq += kink[j] * kink[j];
		value = Math.sqrt(sumSq / count);
	} else if (stat === "median") {
		// Copy |k| into a scratch buffer of exactly `count` entries and sort it.
		// Float64Array.prototype.sort is numeric ascending by default (unlike
		// Array.prototype.sort, which would sort as strings).
		const buf = new Float64Array(count);
		for (let j = 0; j < count; j++) buf[j] = Math.abs(kink[lo + j]);
		buf.sort();
		const mid = Math.floor(count / 2);
		value = count % 2 === 1 ? buf[mid] : (buf[mid - 1] + buf[mid]) / 2;
	} else {
		throw new RangeError(`unknown floor statistic: ${stat}`);
	}
	return Math.max(value, FLOOR_MIN);
}

/* The floor at EVERY index — the per-sample version of floorAt().
 *
 * Receives the kink array, window width w, stat name ("rms" | "median").
 * Returns a Float64Array of floors, index-aligned with the kink array.
 * O(n·w) with a sort per median window; fine for test fixtures and for a
 * 50 ms page fixture, not something to call per animation frame. */
export function windowFloor(kink, w, stat) {
	const n = kink.length;
	const out = new Float64Array(n);
	for (let i = 0; i < n; i++) out[i] = floorAt(kink, i, w, stat);
	return out;
}

/* Everything the readouts show for one sample: the kink there, the floor
 * around it, and their ratio.
 *
 * Receives samples, the index i to test, window width w, stat name.
 * Returns { kink, floor, ratio } — kink is |k[i]| (magnitude, as the
 * detector compared), floor ≥ FLOOR_MIN, ratio = kink / floor. */
export function measureAt(samples, i, w, stat) {
	const k = secondDifference(samples);
	const kink = Math.abs(k[i]);
	const floor = floorAt(k, i, w, stat);
	return { kink, floor, ratio: kink / floor };
}

/* The ratio alone — the number the detector compared with its threshold.
 * Receives the same arguments as measureAt(); returns kink / floor. */
export function ratioAt(samples, i, w, stat) {
	return measureAt(samples, i, w, stat).ratio;
}

/* The ceiling: no RMS-with-self ratio can exceed √w, because the window's
 * mean square is at least k[i]²/w. Receives w, returns √w (14.832… for 220).
 * Equality needs every OTHER kink in the window to be zero — a lone spike. */
export function bound(w) {
	return Math.sqrt(w);
}

/* What a level STEP approaches: a step contributes two kinks of equal size
 * to the same window, so on a SILENT background mean square ≥ 2·k²/w and the
 * ratio is at most √(w/2) (10.488… for 220). On a sine background the two
 * kinks are step ± the sine's own kink, so the ratio can land slightly
 * either side of √(w/2) depending on the phase at the step (QA TA-7 put it
 * near 10.58 at a sine peak); √w is the only hard ceiling. Receives w,
 * returns √(w/2). Exported so the chart can draw it and the tests pin it. */
export function stepBound(w) {
	return Math.sqrt(w / 2);
}

/* Sweeps the step size from 0 to maxStep in `points` equal increments and
 * returns the ratio at the step for each — the curve the chart draws.
 *
 * Receives an options object: the makeSine fields minus `step`, plus w,
 * stat, maxStep and points. Returns { steps, ratios } — two Float64Arrays
 * of length `points`, index-aligned.
 *
 * Built by re-running measureAt() on a fresh fixture per point rather than
 * by any closed-form formula, so the curve IS the measurement: a chart drawn
 * from a formula could disagree with the readout, and the reader would have
 * no way to tell which one to believe. */
export function sweep({ sr, seconds, freq, amp, at, w, stat, maxStep, points }) {
	if (!(Number.isInteger(points) && points >= 2 && points <= MAX_CURVE_POINTS)) throw new RangeError(`points out of range: ${points}`);
	if (!(Number.isFinite(maxStep) && maxStep > 0)) throw new RangeError(`maxStep must be a positive number, got ${maxStep}`);
	const steps = new Float64Array(points);
	const ratios = new Float64Array(points);
	for (let j = 0; j < points; j++) {
		const step = maxStep * j / (points - 1);
		const samples = makeSine({ sr, seconds, freq, amp, step, at });
		steps[j] = step;
		ratios[j] = ratioAt(samples, at, w, stat);
	}
	return { steps, ratios };
}
