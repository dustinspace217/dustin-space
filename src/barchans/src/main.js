/* main.js — wires the four interactives to the models. No physics and no measurement
 * here: every number the page shows comes from src/core (tested); this file reads it,
 * draws it and writes it into the page.
 *
 * One requestAnimationFrame loop serves all four widgets. Each frame, every widget that
 * is playing AND on screen runs model steps until it has done its share or used its slice
 * of a shared frame budget, then redraws. The budget is split between the widgets that are
 * active that frame, so a slow phone drops speed rather than frames and no widget starves.
 */
import {
	katsukiPile, wernerPile, windCollision, followWind, measureDunes, WIND_PAGE, race, collision, laneCrests, followRear, followDunes, crestSpeeds, tallest,
	frontVerdict, crestLead, DUNE_FLOOR,
} from "./core/scenarios.js";
import { findDunes } from "./core/dunes.js";
import { makePainter } from "./render.js";

// A visitor who asked the system for less motion gets every widget paused until they
// press play themselves.
const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
// Model stepping per 60 Hz frame, split equally between the widgets active that frame
// (QA CR-8: one first-come slice let the first widget starve the others; QA FR-5: a fixed
// 6 ms each overran the frame with three widgets on screen). Drawing comes on top.
const FRAME_BUDGET_MS = 10;
const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------ sand table --- */
// Pile sizes (height x cell area). Heights at the start: about 7, 10 and 13 cells.
const TABLE_SIZES = { small: 1500, medium: 4000, large: 9000 };
const TABLE_W = 300;
const TABLE_ROWS = 130;
// What each model's picture shows, for the canvas's text alternative (QA AX-3). Kept in
// step with the page's "What I saw" paragraph.
const TABLE_LABELS = {
	katsuki: "Top-down view, wind from the left. The pile becomes a pointed sand pyramid, nose into the wind, with no horns, walking right and leaving two thin trails of stranded sand behind it.",
	werner: "Top-down view, wind from the left. The pile becomes a thin chevron with horns pointing downwind, then flattens and spreads, leaving bands of scattered grains.",
};

function makeTable() {
	const canvas = $("table-canvas");
	const painter = makePainter(canvas, TABLE_W, TABLE_ROWS);
	const w = {
		canvas, section: $("table"), playing: !REDUCED, visible: false, frame: 0,
		sim: null, kind: "katsuki", start: 0, status: $("table-status"),
		perFrame: () => Number($("table-speed").value),
	};
	w.build = () => {
		const size = document.querySelector('input[name="table-size"]:checked').value;
		w.kind = document.querySelector('input[name="table-model"]:checked').value;
		// Werner counts sand in slabs of 1/3 cell: 3x the slabs for the same volume.
		w.sim = w.kind === "katsuki" ? katsukiPile(TABLE_W, TABLE_ROWS, TABLE_SIZES[size]) : wernerPile(TABLE_W, TABLE_ROWS, TABLE_SIZES[size] * 3, 1);
		w.start = w.kind === "katsuki" ? w.sim.total() : w.sim.totalSand();
		w.frame = 0;
		canvas.setAttribute("aria-label", TABLE_LABELS[w.kind]);
		w.status.textContent = `Sand table restarted: ${w.kind === "katsuki" ? "Katsuki" : "Werner"} model, ${size} pile.`;
		w.draw(true);
	};
	w.step = () => {
		w.sim.step();
		// Katsuki's field is open-ended: follow the crest to keep the dune on screen.
		// Werner's wraps around, so its dune just comes back on the left.
		if (w.kind === "katsuki" && w.sim.steps % 50 === 0) followRear(w.sim, TABLE_ROWS, 1, 0.55, 0.3);
	};
	w.draw = (force = false) => {
		painter.resize();
		const scale = w.kind === "katsuki" ? 1 : 1 / 3;
		painter.paint(w.sim.h, scale, DUNE_FLOOR);
		if (force || w.frame++ % 15 === 0) tableReadout(w, scale);
	};
	return w;
}

/** tableReadout: steps, tallest point, and how much of the sand is still in one dune. */
function tableReadout(w, scale) {
	const { h } = w.sim;
	const dunes = findDunes(h, TABLE_W, TABLE_ROWS, w.start * 0.02, {
		floor: w.kind === "katsuki" ? DUNE_FLOOR : 0,
		wrapX: w.kind === "werner",
	});
	const kept = dunes.length ? dunes[0].mass / w.start : 0;
	$("t-steps").textContent = String(w.sim.steps);
	$("t-peak").textContent = (tallest(h) * scale).toFixed(1);
	$("t-kept").textContent = `${Math.round(kept * 100)}%`;
	$("t-count").textContent = String(dunes.length);
}

/* ------------------------------------------------------------------ race --- */
const RACE_W = 420;
const LANE_ROWS = 90;
const RACE_MASSES = [800, 4000, 12000];
// Speeds are measured over a sliding window, after the piles have had time to become
// dunes (a pile's first moves are reshaping, not travelling).
const FORMING_STEPS = 1500;
const WINDOW_STEPS = 1000;
// The camera follows the REAR crest; the small dune is slightly faster, so after a
// long run it would reach the open downwind edge and lose its sand. Stop first (QA CR-10).
const EDGE_MARGIN = 40;

function makeRace() {
	const canvas = $("race-canvas");
	const painter = makePainter(canvas, RACE_W, LANE_ROWS * RACE_MASSES.length);
	const w = {
		canvas, section: $("race"), playing: !REDUCED, visible: false, frame: 0,
		sim: null, history: [], announcedReady: false, status: $("race-status"),
		perFrame: () => Number($("race-speed").value),
	};
	w.build = () => {
		const b = Number($("race-b").value);
		showB(b);
		w.sim = race(RACE_W, LANE_ROWS, RACE_MASSES, { b });
		w.history = [];
		w.frame = 0;
		w.announcedReady = false;
		w.blocked = null;
		w.status.textContent = `Race restarted at b = ${b.toFixed(2)}. Speeds appear after ${FORMING_STEPS + WINDOW_STEPS} steps.`;
		w.draw(true);
	};
	w.step = () => {
		w.sim.step();
		if (w.sim.steps % 100 !== 0) return;
		const crests = followRear(w.sim, LANE_ROWS, RACE_MASSES.length);
		w.history.push({ steps: w.sim.steps, c: crests.map((c) => c.x) });
		if (w.history.length > WINDOW_STEPS / 100 + 1) w.history.shift();
		const lead = crestLead(crests, w.sim.offset);
		if (lead !== null && lead > RACE_W - EDGE_MARGIN) {
			w.playing = false;
			w.blocked = "The race has stopped at the edge of the field. Press Reset to run it again.";
			w.status.textContent = "The race stopped: the front dune reached the edge of the field. Press Reset to run it again.";
			w.syncButton();
		}
	};
	w.draw = (force = false) => {
		painter.resize();
		painter.paint(w.sim.h, 1, DUNE_FLOOR);
		if (force || w.frame++ % 15 === 0) raceReadout(w);
	};
	return w;
}

/** Show b beside the slider and give the slider a spoken value (QA AX-6). */
function showB(b) {
	$("race-b-val").textContent = b.toFixed(2);
	$("race-b").setAttribute("aria-valuetext", `b = ${b.toFixed(2)}`);
}

/** raceReadout: each lane's crest height, and its crest speed over the last window. */
function raceReadout(w) {
	$("r-steps").textContent = String(w.sim.steps);
	const crests = laneCrests(w.sim, LANE_ROWS, RACE_MASSES.length);
	const ready = w.sim.steps >= FORMING_STEPS + WINDOW_STEPS;
	const v = ready ? crestSpeeds(w.history) : null;
	RACE_MASSES.forEach((_, k) => {
		$(`r-h${k}`).textContent = crests[k].h.toFixed(1);
		$(`r-v${k}`).textContent = v === null || v[k] === null ? "forming…" : v[k].toFixed(4);
	});
	if (v !== null && !w.announcedReady) {
		w.announcedReady = true;
		w.status.textContent = "Race speeds are ready.";
	}
}

/* ------------------------------------------------------------- collision --- */
// The same setup as the six runs reported on the page (docs/design.md Probe log item 9),
// so what a visitor sees is exactly what was measured: the model has no randomness.
const COLL_W = 360;
const COLL_ROWS = 160;
const COLL_BIG = 12000;

function makeCollision() {
	const canvas = $("coll-canvas");
	const painter = makePainter(canvas, COLL_W, COLL_ROWS);
	const w = {
		canvas, section: $("collide"), playing: !REDUCED, visible: false, frame: 0,
		sim: null, ratio: 0.3, dunes: [], status: $("coll-status"),
		perFrame: () => Number($("coll-speed").value),
	};
	w.build = () => {
		w.ratio = Number(document.querySelector('input[name="coll-ratio"]:checked').value);
		const offset = Number(document.querySelector('input[name="coll-offset"]:checked').value);
		w.sim = collision(COLL_W, COLL_ROWS, COLL_BIG, w.ratio, offset);
		w.dunes = followDunes(w.sim, COLL_BIG * w.ratio * 0.1);
		w.frame = 0;
		const label = document.querySelector('input[name="coll-offset"]:checked').parentElement.textContent.trim();
		w.status.textContent = `Collision restarted: small dune ${w.ratio} of the big one, ${label}.`;
		w.draw(true);
	};
	w.step = () => {
		w.sim.step();
		if (w.sim.steps % 100 === 0) w.dunes = followDunes(w.sim, COLL_BIG * w.ratio * 0.1);
	};
	w.remeasure = () => { w.dunes = measureDunes(w.sim, COLL_BIG * w.ratio * 0.1); };
	w.draw = (force = false) => {
		painter.resize();
		painter.paint(w.sim.h, 1, DUNE_FLOOR);
		if (force || w.frame++ % 15 === 0) collisionReadout(w);
	};
	return w;
}

/** collisionReadout: steps, how many dunes, and which one is in front. */
function collisionReadout(w) {
	const d = w.dunes;
	$("c-steps").textContent = String(w.sim.steps);
	$("c-count").textContent = String(d.length);
	$("c-front").textContent = d.length === 0 ? "—" : Math.round(d[0].mass).toLocaleString("en-US");
	$("c-back").textContent = d.length < 2 ? "—" : Math.round(d[d.length - 1].mass).toLocaleString("en-US");
	$("c-who").textContent = frontVerdict(d) ?? "—";
}

/* ------------------------------------------------------------- the wind --- */
// The model with the air in it (kroy.js), set up as WIND_PAGE says (scenarios.js): half
// the probes' scale, open boundary with a steady influx, co-moving camera. The run stops
// when the front dune nears the downwind edge (where the sand leaves the field).
// What each start does, from the page-scale runs (Probe log item 25); the tests pin it.
const WIND_LABELS = {
	0: "Top-down view, wind from the left: a small dune runs head-on into a bigger one and they merge. Then a dune leaves from the front, smaller than the one left behind but bigger than the small dune was; it moves ahead and splits in two, and the run stops near the right edge.",
	5: "Top-down view, wind from the left: a small dune runs into a bigger one a little to the side and they merge. Then a smaller dune leaves from the front, drifts sideways and shrinks away, leaving one dune.",
	12: "Top-down view, wind from the left: a small dune runs into the side of a bigger one and they merge. A small piece breaks off the front and soon shrinks away, leaving one dune.",
};
const WIND_HEIGHT_SCALE = 1 / WIND_PAGE.kroy.l0;	// draw half-scale heights as at full scale

function makeWind() {
	const canvas = $("wind-canvas");
	const painter = makePainter(canvas, WIND_PAGE.width, WIND_PAGE.rows);
	const w = {
		canvas, section: $("wind"), playing: !REDUCED, visible: false, frame: 0,
		sim: null, dunes: [], blocked: null, status: $("wind-status"), split: false, lastVerdict: null,
		perFrame: () => Number($("wind-speed").value),
	};
	w.build = () => {
		const offset = Number(document.querySelector('input[name="wind-offset"]:checked').value);
		const P = WIND_PAGE;
		w.sim = windCollision(P.width, P.rows, P.big, P.small, offset, P.kroy);
		w.dunes = followWind(w.sim, P.minMass).dunes;
		w.blocked = null;
		w.split = false;
		w.lastVerdict = frontVerdict(w.dunes);
		w.frame = 0;
		canvas.setAttribute("aria-label", WIND_LABELS[offset]);
		const label = document.querySelector('input[name="wind-offset"]:checked').parentElement.textContent.trim();
		w.status.textContent = `Wind collision restarted, ${label}.`;
		w.draw(true);
	};
	w.step = () => {
		w.sim.step();
		if (w.sim.steps % WIND_PAGE.every !== 0) return;
		const seen = followWind(w.sim, WIND_PAGE.minMass);
		// Say the moment the hint asks visitors to watch for, once (QA AX-8).
		// The announcement compares camera checks with each other, not with w.dunes, which a
		// pause may have re-measured in between (QA F2-4).
		const verdict = frontVerdict(seen.dunes);
		const was = w.lastVerdict;
		w.lastVerdict = verdict;
		if (verdict === "the smaller dune" && !w.split && was === "one dune") {
			w.split = true;
			// Worded to be true for the 12-row case too, where only a short-lived piece
			// breaks off (QA FR-6).
			w.status.textContent = "Sand has broken away from the front of the merged dune.";
		}
		w.dunes = seen.dunes;
		if (seen.atEdge) {
			w.playing = false;
			w.blocked = "The front dune reached the right edge, where sand leaves the field; the run stops here. Reset to run it again.";
			w.syncButton();
			w.status.textContent = "";
			w.status.textContent = w.blocked;
		}
	};
	w.draw = (force = false) => {
		painter.resize();
		// The floor is compared after scaling, so scale it too: the drawn sand then matches
		// the sand the readouts count (QA WP-7).
		painter.paint(w.sim.h, WIND_HEIGHT_SCALE, DUNE_FLOOR * WIND_HEIGHT_SCALE);
		if (force || w.frame++ % 15 === 0) {
			const d = w.dunes;
			$("w-time").textContent = w.sim.time.toFixed(0);
			$("w-count").textContent = String(d.length);
			$("w-front").textContent = d.length === 0 ? "—" : Math.round(d[0].mass).toLocaleString("en-US");
			$("w-back").textContent = d.length < 2 ? "—" : Math.round(d[d.length - 1].mass).toLocaleString("en-US");
			$("w-who").textContent = frontVerdict(d) ?? "—";
			$("w-mix").textContent = d.length === 0 ? "—" : mixText(d[0]);
		}
	};
	w.remeasure = () => { w.dunes = measureDunes(w.sim, WIND_PAGE.minMass); };
	return w;
}

/**
 * mixText(dune) -> the front dune's sand by origin, as the readout shows it: percent from
 * the small dune, from the big dune, and blown in (tracer sand, kroy.js).
 */
function mixText(dune) {
	const pct = (v) => Math.round((100 * v) / dune.mass);
	const small = pct(dune.tags[0]), big = pct(dune.tags[1]);
	return `${small}% small, ${big}% big, ${100 - small - big}% blown in`;
}

/* ------------------------------------------------------------------ loop --- */
function wire(w, prefix) {
	const play = $(`${prefix}-play`);
	// The label says what pressing does; no aria-pressed beside a changing label, which
	// would read "Pause, pressed" (QA AX-2, as on silent-gate). The first child is the
	// visible word; a visually hidden suffix names the widget (QA AX-9).
	w.syncButton = () => { play.firstChild.textContent = w.playing ? "Pause" : "Play"; };
	play.addEventListener("click", () => {
		// After the race's edge stop, Play would run a few more steps and stop again;
		// say why instead (QA FR-10).
		if (!w.playing && w.blocked) {
			w.status.textContent = "";
			w.status.textContent = w.blocked;
			return;
		}
		w.playing = !w.playing;
		w.syncButton();
		// Readouts match the frozen picture (QA XA-6): the collision widgets measure their
		// dunes only every 50-100 steps, so re-measure first (QA WP-3).
		if (!w.playing) {
			if (w.remeasure) w.remeasure();
			w.draw(true);
		}
	});
	$(`${prefix}-reset`).addEventListener("click", () => {
		$("error-note").hidden = true;	// the note says "Reset to start again" (QA FR-9)
		w.build();
		// Reset means run again (QA WP-3). Under reduced motion it keeps whatever the visitor
		// chose; only a running widget stays running (QA FX-2).
		if (!REDUCED) w.playing = true;
		w.syncButton();
	});
	w.syncButton();
	// Animate while any part of the widget is on screen, not only the canvas: at high
	// zoom the readouts sit a screen below the canvas (QA AX-1).
	new IntersectionObserver((entries) => {
		for (const e of entries) w.visible = e.isIntersecting;
	}).observe(w.section);
	window.addEventListener("resize", () => w.draw(true));
}

function loop(widgets) {
	const note = $("error-note");
	const tick = () => {
		// Next frame first, so one bad frame cannot stop the clock (QA CR-8).
		requestAnimationFrame(tick);	// intentionally endless: the page's animation clock
		const active = widgets.filter((w) => w.playing && w.visible);
		const slice = active.length ? FRAME_BUDGET_MS / active.length : 0;
		for (const w of active) {
			const t0 = performance.now();
			try {
				const want = w.perFrame();
				for (let k = 0; k < want && w.playing && performance.now() - t0 < slice; k++) w.step();
				// A widget that stopped itself this frame (an edge stop) draws its final
				// readouts now; otherwise they could be up to 14 frames old (QA XA-9).
				w.draw(!w.playing);
			} catch (err) {
				// A model cap was hit (see katsuki.js / model.js). Stop this widget and say
				// so on the page rather than freezing without a word.
				w.playing = false;
				w.syncButton();
				note.hidden = false;
				note.textContent = `A simulation stopped with an error: ${err.message}. Reset it to start again.`;
			}
		}
	};
	requestAnimationFrame(tick);
}

function main() {
	const table = makeTable();
	const raceW = makeRace();
	const coll = makeCollision();
	const wind = makeWind();
	wire(table, "table");
	wire(raceW, "race");
	wire(coll, "coll");
	wire(wind, "wind");
	for (const el of document.querySelectorAll('input[name="wind-offset"]')) {
		el.addEventListener("change", () => wind.build());
	}
	for (const el of document.querySelectorAll('input[name="coll-ratio"], input[name="coll-offset"]')) {
		el.addEventListener("change", () => coll.build());
	}
	for (const el of document.querySelectorAll('input[name="table-model"], input[name="table-size"]')) {
		el.addEventListener("change", () => table.build());
	}
	$("race-b").addEventListener("change", () => raceW.build());
	$("race-b").addEventListener("input", () => showB(Number($("race-b").value)));
	table.build();
	raceW.build();
	coll.build();
	wind.build();
	// The first builds wrote "... restarted" into the status regions; nobody restarted
	// anything yet, so clear them in the same tick, before a screen reader announces them
	// (QA AX-7).
	for (const w of [table, raceW, coll, wind]) w.status.textContent = "";
	if (REDUCED) $("motion-note").hidden = false;
	loop([table, raceW, coll, wind]);
}

main();
