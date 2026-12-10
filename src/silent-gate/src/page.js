/* src/page.js — DOM wiring for "The Gate That Could Not Fail".
 *
 * This file draws, formats and listens. Every measured number shown — the
 * kink, the floor, the ratio, both curves, the bounds, the thresholds, the
 * window, the pass/fail verdicts — comes from src/kink.js and src/vacuous.js,
 * which the node:test suites pin; this file only turns them into pixels and
 * text (toFixed, canvas coordinates). The chart's axis ticks (20× to 80×)
 * are layout, set here, not measurements. If a reader ever wonders whether the chart
 * is honest, the answer is "the same function the tests call produced it".
 */
import {
	DEMO, THRESHOLDS, bound, stepBound, makeSine, secondDifference, measureAt, sweep,
	windowRange, windowMs,
} from "./kink.js";
import { CIRCULAR, KNOWN, runPanel, sourceFor } from "./vacuous.js";

/* Chart: 101 points across the slider (one per 0.005 step, matching the
 * slider's own resolution) — bounded by MAX_CURVE_POINTS in kink.js. The
 * y-axis tops out at 80× so the 40× line sits mid-chart with headroom above
 * the median curve's top (about 69×). */
const CURVE_POINTS = 101;
const CHART_MAX_RATIO = 80;
/* Waveform: ±176 samples (±4 ms) around the step, so the 220-sample window
 * (±110) sits inside the drawn span with margin either side. */
const WAVE_HALF_SPAN = 176;

/* All page state in one place (Power of Ten rule 6: no scattered globals).
 * `moved` gates the bound sentence — design.md wants it rendered only once
 * the reader has moved the slider. `buggy` is Interactive B's formula
 * state; `width` and `dpr` remember the last drawn canvas width and pixel
 * ratio so a resize that changes neither (a phone's URL bar collapsing)
 * redraws nothing, while a browser zoom (which changes dpr) still does. */
const state = { step: 0, stat: "rms", moved: false, tab: CIRCULAR, buggy: false, width: 0, dpr: 0 };

/* Computed once at load (the curves do not depend on the slider — the slider
 * only picks a point on them). Filled by init(). */
const curves = { rms: null, median: null };

/* Shorthand for document.getElementById. Receives an id; returns the element
 * or throws — a missing id is a page bug, not something to draw around. */
function $(id) {
	const el = document.getElementById(id);
	if (!el) throw new Error(`missing element #${id}`);
	return el;
}

/* Reads a CSS custom property so the canvases use the stylesheet's palette
 * rather than a second copy of the colours. Receives "--name"; returns the
 * trimmed value string. */
function cssVar(name) {
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/* Draws one canvas label on a dark backing plate. Receives the context, the
 * text, the anchor x/y (baseline, in the context's current textAlign) and the
 * text colour; returns nothing. Why a plate: labels are drawn over the traces,
 * and at phone width the kink lane's label and the window label sat on top of
 * the |kink| curve and were hard to read (first-impression pass, 2026-12-10).
 * The plate is the canvas background at 85% opacity, so the trace still
 * shows faintly through it and the label reads first. Handles the two text
 * alignments this file uses, "left" and "right". */
function plateText(ctx, text, x, y, colour) {
	const width = ctx.measureText(text).width;
	const left = ctx.textAlign === "right" ? x - width : x;
	ctx.save();
	ctx.globalAlpha = 0.85;
	ctx.fillStyle = cssVar("--canvas");
	ctx.fillRect(left - 3, y - 11, width + 6, 15);  // 11px font: cap height above, descenders below
	ctx.restore();
	ctx.fillStyle = colour;
	ctx.fillText(text, x, y);
}

/* Sizes a canvas's backing store to its CSS box × devicePixelRatio (so lines
 * are crisp on a phone) and returns a context scaled to CSS pixels, plus the
 * CSS width/height to draw in. Receives the canvas element; returns
 * { ctx, w, h }. Re-run on every draw, which also handles resizes. */
function fitCanvas(canvas) {
	const dpr = Math.min(window.devicePixelRatio || 1, 3);
	const w = canvas.clientWidth;
	const h = canvas.clientHeight;
	canvas.width = Math.round(w * dpr);
	canvas.height = Math.round(h * dpr);
	const ctx = canvas.getContext("2d");
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	ctx.clearRect(0, 0, w, h);
	ctx.font = "11px " + cssVar("--mono");
	return { ctx, w, h };
}

/* Draws the waveform lane (top) and the |kink| lane (bottom) around the step,
 * with the floor window shaded. Receives the samples and their kink array
 * (both from kink.js); returns nothing. The kink lane is normalised to its own
 * maximum in the drawn span, so with no step the sine's ripple fills the lane
 * and with a step the spike flattens the ripple — the visual form of the RMS
 * argument (the spike dominates the window's mean square). */
function drawWave(samples, kink) {
	const { ctx, w, h } = fitCanvas($("wave"));
	const lo = DEMO.at - WAVE_HALF_SPAN, span = 2 * WAVE_HALF_SPAN;
	const x = (i) => ((i - lo) / span) * w;
	const laneTop = h * 0.6, laneBot = h - laneTop;
	// Floor window: exactly the range floorAt() averages over, both lanes.
	const [winLo, winHi] = windowRange(samples.length, DEMO.at, DEMO.w);
	ctx.fillStyle = cssVar("--accent-dim");
	ctx.fillRect(x(winLo), 0, x(winHi) - x(winLo), h);
	ctx.strokeStyle = cssVar("--line");
	ctx.beginPath(); ctx.moveTo(0, laneTop); ctx.lineTo(w, laneTop); ctx.stroke();
	// Waveform, ±1 full scale.
	ctx.strokeStyle = cssVar("--ink");
	ctx.lineWidth = 1.5;
	ctx.beginPath();
	for (let i = lo; i < lo + span; i++) {
		const y = laneTop / 2 - samples[i] * (laneTop / 2) * 0.9;
		if (i === lo) ctx.moveTo(x(i), y); else ctx.lineTo(x(i), y);
	}
	ctx.stroke();
	// |kink| lane, normalised to the largest kink in view. `peak` only scales
	// the drawing; it is not printed (QA CR-2: the label once showed it, a
	// number no test saw and that differed from the readout's kink).
	let peak = 1e-9;
	for (let i = lo; i < lo + span; i++) peak = Math.max(peak, Math.abs(kink[i]));
	ctx.strokeStyle = cssVar("--accent");
	ctx.lineWidth = 1;
	ctx.beginPath();
	for (let i = lo; i < lo + span; i++) {
		const y = h - (Math.abs(kink[i]) / peak) * laneBot * 0.85;
		if (i === lo) ctx.moveTo(x(i), y); else ctx.lineTo(x(i), y);
	}
	ctx.stroke();
	// Step marker and labels.
	ctx.strokeStyle = cssVar("--warn");
	ctx.setLineDash([3, 3]);
	ctx.beginPath(); ctx.moveTo(x(DEMO.at), 0); ctx.lineTo(x(DEMO.at), h); ctx.stroke();
	ctx.setLineDash([]);
	plateText(ctx, "signal", 8, 14, cssVar("--ink-dim"));
	plateText(ctx, "|kink|, scaled to the largest in view", 8, laneTop + 14, cssVar("--ink-dim"));
	plateText(ctx, `${Math.round(windowMs(DEMO.w, DEMO.sr))} ms window (${DEMO.w} samples)`, x(winLo) + 6, h - 6, cssVar("--accent"));
	plateText(ctx, "step", x(DEMO.at) + 5, 14, cssVar("--warn"));
	// The text alternative follows the picture: no spike is described at
	// step 0, where there is none (QA AX-5).
	$("wave").setAttribute("aria-label", state.step > 0
		? `Waveform: a sine with a step of ${state.step.toFixed(3)} at the marked sample, and below it the kink (second difference) at every sample, with a spike under the step. The shaded band is the ${DEMO.w}-sample window the floor is measured over.`
		: `Waveform: a sine with no step yet, and below it the kink (second difference) at every sample, a smooth ripple. The shaded band is the ${DEMO.w}-sample window the floor is measured over.`);
}

/* Draws one horizontal reference line with a label. Receives the context,
 * the chart geometry {w, h, left, y}, the ratio value, the label text, colour,
 * dash pattern, and an optional placement { below: true } — the default is
 * right-aligned just above the line; `below` puts it just under the line
 * instead. Returns nothing.
 *
 * Why the placement option: √w and √(w/2) sit only ~9 px apart on a phone-
 * width chart, so two above-the-line labels would overprint. The lower
 * bound's label goes below its line, where the only neighbour is the RMS
 * curve — which flattens ~1 px under that line, above the text's cap height.
 * (A first attempt put it below-LEFT; the curve ran straight through it.) */
function refLine(ctx, geo, value, text, colour, dash, place = {}) {
	const y = geo.y(value);
	ctx.strokeStyle = colour; ctx.fillStyle = colour;
	ctx.setLineDash(dash); ctx.lineWidth = 1;
	ctx.beginPath(); ctx.moveTo(geo.left, y); ctx.lineTo(geo.w - 6, y); ctx.stroke();
	ctx.setLineDash([]);
	// Anchor 16 px in, so the text ends left of the slider marker (drawn at
	// geo.x(maxStep) = w − 10) when the slider is at its top.
	ctx.textAlign = "right";
	plateText(ctx, text, geo.w - 16, place.below ? y + 13 : y - 4, colour);
	ctx.textAlign = "left";
}

/* Draws one ratio-vs-step curve. Receives the context, geometry, the sweep
 * result { steps, ratios }, colour and line width; returns nothing. Both
 * DEMO curves stay under CHART_MAX_RATIO (the median tops out near 69×);
 * geo.y clamps anything higher to the top edge rather than drawing off it.
 * (An exit-marker branch for a curve leaving the top was removed 2026-12-10:
 * unreachable with DEMO, QA CR-3.) */
function curveLine(ctx, geo, curve, colour, width) {
	ctx.strokeStyle = colour; ctx.lineWidth = width;
	ctx.beginPath();
	for (let j = 0; j < curve.steps.length; j++) {
		const px = geo.x(curve.steps[j]), py = geo.y(curve.ratios[j]);
		if (j === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
	}
	ctx.stroke();
}

/* The chart's text alternative, built from the same tested numbers the
 * chart draws (QA AX-1: the static label named neither bound, the 30×
 * line, nor where the median curve ends). Receives nothing; returns the
 * label string. */
function chartLabel() {
	const rmsTop = curves.rms.ratios[curves.rms.ratios.length - 1];
	const medTop = curves.median.ratios[curves.median.ratios.length - 1];
	return `Chart of the ratio against the injected step size, 0 to ${DEMO.maxStep}. `
		+ `The RMS-floor curve climbs, then flattens at about ${rmsTop.toFixed(1)} times, near square root `
		+ `of w over 2, ${stepBound(DEMO.w).toFixed(2)}, where a step on silence levels off, `
		+ `and under the RMS ceiling square root of w, `
		+ `${bound(DEMO.w).toFixed(2)}, and far below the ${THRESHOLDS.asked} times threshold I asked for. `
		+ `The median-floor curve keeps rising through the ${THRESHOLDS.shipped} times threshold that shipped `
		+ `and through ${THRESHOLDS.asked} times, reaching about ${medTop.toFixed(0)} times at the top of the slider.`;
}

/* Draws the ratio-vs-step chart: both curves (the selected statistic bright),
 * the two threshold lines, the two bounds, and a marker at the slider's
 * current step. Receives the current { ratio } measurement so the marker sits
 * on exactly the number the readout prints; returns nothing. */
function drawChart(current) {
	const { ctx, w, h } = fitCanvas($("chart"));
	const left = 34, bottom = h - 22, top = 10;
	const geo = {
		w, h, left,
		x: (s) => left + (s / DEMO.maxStep) * (w - left - 10),
		y: (r) => bottom - (Math.min(r, CHART_MAX_RATIO) / CHART_MAX_RATIO) * (bottom - top),
	};
	// Axes and y ticks.
	ctx.strokeStyle = cssVar("--line"); ctx.fillStyle = cssVar("--ink-dim"); ctx.lineWidth = 1;
	ctx.beginPath(); ctx.moveTo(left, top); ctx.lineTo(left, bottom); ctx.lineTo(w - 10, bottom); ctx.stroke();
	for (let r = 20; r <= CHART_MAX_RATIO; r += 20) {
		ctx.textAlign = "right"; ctx.fillText(`${r}×`, left - 4, geo.y(r) + 4); ctx.textAlign = "left";
	}
	ctx.fillText("0", geo.x(0) - 3, h - 6);
	ctx.fillText("injected step size →", left + 14, h - 6);
	ctx.textAlign = "right"; ctx.fillText(`${DEMO.maxStep}`, geo.x(DEMO.maxStep), h - 6); ctx.textAlign = "left";
	// Reference lines, drawn dim-to-bright so the ones the copy names sit on
	// top. Labels shorten on a phone-width chart (the long forms overprinted
	// each other at 390 px); the numbers themselves never change.
	const short = w < 560;
	refLine(ctx, geo, stepBound(DEMO.w),
		short ? `√(w/2) = ${stepBound(DEMO.w).toFixed(2)} — a step` : `√(w/2) = ${stepBound(DEMO.w).toFixed(2)} — a step (two kinks share the window)`,
		cssVar("--ink-dim"), [2, 3], { below: true });
	refLine(ctx, geo, bound(DEMO.w),
		short ? `√w = ${bound(DEMO.w).toFixed(2)} — RMS ceiling` : `√w = ${bound(DEMO.w).toFixed(2)} — the RMS ceiling: the spike inside its own floor`,
		cssVar("--accent"), [2, 3]);
	refLine(ctx, geo, THRESHOLDS.shipped,
		short ? `${THRESHOLDS.shipped}× — what shipped instead` : `${THRESHOLDS.shipped}× — what shipped instead (median floor)`,
		cssVar("--ink-dim"), [6, 4]);
	refLine(ctx, geo, THRESHOLDS.asked,
		short ? `${THRESHOLDS.asked}× — what I asked for` : `${THRESHOLDS.asked}× — the threshold I asked for`,
		cssVar("--warn"), []);
	// Curves: the selected statistic bright, the other dim for contrast.
	const sel = state.stat, other = sel === "rms" ? "median" : "rms";
	curveLine(ctx, geo, curves[other], cssVar("--ink-dim"), 1);
	curveLine(ctx, geo, curves[sel], cssVar("--accent"), 2);
	ctx.fillStyle = cssVar("--ink-dim");
	ctx.fillText(`bright: ${sel} floor · dim: ${other} floor`, left + 6, top + 12);
	// Marker on the selected curve at the current step and measured ratio.
	ctx.strokeStyle = cssVar("--warn"); ctx.fillStyle = cssVar("--warn");
	ctx.setLineDash([3, 3]);
	ctx.beginPath(); ctx.moveTo(geo.x(state.step), top); ctx.lineTo(geo.x(state.step), bottom); ctx.stroke();
	ctx.setLineDash([]);
	ctx.beginPath(); ctx.arc(geo.x(state.step), geo.y(current.ratio), 4, 0, 2 * Math.PI); ctx.fill();
	$("chart").setAttribute("aria-label", chartLabel());
}

/* Writes the measurement into the readouts and reveals the bound sentence
 * after the first slider move. Receives { kink, floor, ratio } from
 * measureAt(); returns nothing. */
function updateReadouts(m) {
	$("step-val").textContent = state.step.toFixed(3);
	$("ro-kink").textContent = m.kink.toFixed(4);
	// Both statistics are taken over the same window, which contains the step
	// (the Window line says so); the label names only the statistic (QA FR-7).
	$("ro-floor-label").textContent = `floor (${state.stat})`;
	$("ro-floor").textContent = m.floor.toFixed(4);
	$("ro-ratio").textContent = `${m.ratio.toFixed(2)}×`;
	$("ro-ceiling").textContent = `${bound(DEMO.w).toFixed(2)}×`;
	$("bound").hidden = !state.moved;
	// A screen reader hears the slider's own value text on each move, so the
	// ratio rides there instead of a live region over all four cells (QA AX-2).
	$("step").setAttribute("aria-valuetext",
		`step ${state.step.toFixed(3)}, ${state.stat} ratio ${m.ratio.toFixed(2)} times`);
}

/* The current measurement for the slider/toggle state. Receives nothing
 * (reads `state`); returns { samples, kink, m } from kink.js. */
function measure() {
	const samples = makeSine({ ...DEMO, step: state.step });
	return { samples, kink: secondDifference(samples), m: measureAt(samples, DEMO.at, DEMO.w, state.stat) };
}

/* Recomputes the fixture for the current slider/toggle state and redraws
 * everything. Receives nothing (reads `state`); returns the measurement
 * { kink, floor, ratio } so a caller can announce it. */
function render() {
	const { samples, kink, m } = measure();
	state.width = $("chart").clientWidth;
	state.dpr = window.devicePixelRatio || 1;
	drawWave(samples, kink);
	drawChart(m);
	updateReadouts(m);
	return m;
}

/* Window resize: redraw only when the canvas width or the pixel ratio
 * really changed. Mobile browsers fire resize when the URL bar collapses on
 * scroll, which changes neither (QA CR-7); a browser zoom changes the pixel
 * ratio and needs a sharp redraw (QA FR-4). Receives nothing. */
function onResize() {
	if ($("chart").clientWidth === state.width && (window.devicePixelRatio || 1) === state.dpr) return;
	render();
}

/* Hooks the slider, the radio toggle and window resize.
 * Receives nothing; returns nothing. */
function wireControls() {
	$("step").addEventListener("input", (ev) => {
		state.step = Number(ev.target.value);
		state.moved = true;
		render();
	});
	$("controls").addEventListener("change", (ev) => {
		if (ev.target.name !== "stat") return;
		state.stat = ev.target.value;
		const m = render();
		// One polite announcement for a change of statistic: the new ratio,
		// in the same words as the slider's value text (QA FR-7).
		$("stat-note").textContent = `Floor statistic ${state.stat}: ratio ${m.ratio.toFixed(2)} times.`;
	});
	// Ranges submit nothing, but Enter in a form would reload the page.
	$("controls").addEventListener("submit", (ev) => ev.preventDefault());
	window.addEventListener("resize", onResize);
}

/* Renders Interactive B for the current tab and formula state: the source
 * text, the verdict line, the panel's border class, and the tab/button
 * state. Receives nothing (reads `state`); returns nothing. */
function renderPanel() {
	const result = runPanel({ tab: state.tab, buggy: state.buggy });
	$("panel-src").textContent = sourceFor({ tab: state.tab, buggy: state.buggy });
	$("panel-status").textContent = result.message;
	const panel = $("code-panel");
	panel.classList.toggle("is-pass", result.pass);
	panel.classList.toggle("is-fail", !result.pass);
	panel.setAttribute("aria-labelledby", state.tab === CIRCULAR ? "tab-circular" : "tab-known");
	// Roving tabindex: only the selected tab is in the Tab order; the arrow
	// keys move between tabs (the WAI-ARIA tabs pattern, QA AX-3/XK-4).
	for (const [id, tab] of [["tab-circular", CIRCULAR], ["tab-known", KNOWN]]) {
		$(id).setAttribute("aria-selected", String(state.tab === tab));
		$(id).tabIndex = state.tab === tab ? 0 : -1;
	}
	// The label says what the button will do; the colour is a class, not
	// aria-pressed, because a label that changes AND a pressed state read as
	// "Fix the formula, pressed" (QA AX-4).
	const btn = $("bug-toggle");
	btn.classList.toggle("is-on", state.buggy);
	btn.textContent = state.buggy ? "Fix the formula" : "Put a bug in the formula";
}

/* Selects a tab and optionally moves focus to it. Receives the tab id
 * (CIRCULAR | KNOWN) and whether to focus; returns nothing. */
function selectTab(tab, focus) {
	state.tab = tab;
	renderPanel();
	if (focus) $(tab === CIRCULAR ? "tab-circular" : "tab-known").focus();
}

/* Hooks the two tabs (click and arrow keys) and the bug toggle to
 * renderPanel(). Receives nothing; returns nothing. With two tabs, Left and
 * Right both move to the other one; Home and End go to the first and last. */
function wirePanel() {
	$("tab-circular").addEventListener("click", () => selectTab(CIRCULAR, false));
	$("tab-known").addEventListener("click", () => selectTab(KNOWN, false));
	$("tab-circular").parentElement.addEventListener("keydown", (ev) => {
		// Alt+Left is the browser's Back and Cmd+Left a text shortcut: leave
		// modified keys alone (QA FR-5).
		if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
		const other = state.tab === CIRCULAR ? KNOWN : CIRCULAR;
		const target = { ArrowLeft: other, ArrowRight: other, Home: CIRCULAR, End: KNOWN }[ev.key];
		if (target === undefined) return; // any other key keeps its normal meaning
		ev.preventDefault();
		selectTab(target, true);
	});
	$("bug-toggle").addEventListener("click", () => { state.buggy = !state.buggy; renderPanel(); });
}

/* Entry point: compute both curves once, wire the controls, draw.
 * Receives nothing; returns nothing. */
function init() {
	curves.rms = sweep({ ...DEMO, stat: "rms", points: CURVE_POINTS });
	curves.median = sweep({ ...DEMO, stat: "median", points: CURVE_POINTS });
	wireControls();
	wirePanel();
	render();
	renderPanel();
}

init();
