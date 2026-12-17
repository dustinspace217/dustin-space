// page.js — wires the "hardest election" interactive: four group-size sliders -> best guarantee and a best lottery.
// All numbers come from solver.js; constants and formatting come from election.js. This file only reads controls and
// writes the display. innerHTML below only ever receives fixed letters and computed numbers.
import { bestGuarantee } from './solver.js';
import { NAMES, RANKINGS, HARDEST, D0_CAP, formatGuarantee } from './election.js';

// Fail loudly on a broken page rather than half-working.
function el(id) {
	const node = document.getElementById(id);
	if (!node) throw new Error('missing element ' + id);
	return node;
}

const groups = el('groups');
const sliders = RANKINGS.map((rank, g) => {
	const row = document.createElement('div');
	row.className = 'group';
	const label = document.createElement('label');
	label.htmlFor = 'g' + g;
	label.innerHTML = `Size of group ${g + 1} <span class="ranks">(prefers <b>${rank.map(c => NAMES[c]).join(', then ')}</b>)</span>`;
	const input = document.createElement('input');
	// Step 1 (not 0.1): each arrow press changes the announced share visibly; the exact hardest sizes
	// live in `weights`, so the coarser step costs nothing at reset.
	input.type = 'range'; input.id = 'g' + g; input.min = '0'; input.max = '100'; input.step = '1';
	input.setAttribute('aria-describedby', 'sizes-hint');
	const out = document.createElement('output');
	out.htmlFor = 'g' + g; out.setAttribute('aria-live', 'off');
	row.append(label, input, out);
	groups.append(row);
	return { input, out };
});

// Exact group sizes live here, not in the sliders: a range input rounds to its step, which would move the hardest
// election off its maximiser. Sliders write into this array; reset writes the exact values.
const weights = HARDEST.slice();

// Speak a short result once, 700 ms after the last committed change: a range fires 'change' on every arrow press,
// so announcing each one would queue a sentence per key.
let speakTimer = 0;
function announce(text) {
	clearTimeout(speakTimer);
	speakTimer = setTimeout(() => { el('announce').textContent = text; }, 700);
}

// Recompute and draw. `speak` requests a (debounced) screen-reader announcement.
function update(speak) {
	clearTimeout(speakTimer);           // a newer state supersedes any queued announcement
	const total = weights.reduce((a, b) => a + b, 0);
	sliders.forEach((s, g) => {
		const pct = total > 0 ? (100 * weights[g] / total).toFixed(1) : '0.0';
		s.out.textContent = pct + '%';
		s.input.setAttribute('aria-valuetext', pct + ' percent of voters');
	});
	if (total <= 0) {
		el('dstar').textContent = '(no voters)';
		el('lottery').innerHTML = '';
		el('lottery-text').textContent = 'Move a slider up to add voters.';
		if (speak) announce('No voters. Move a slider up.');
		return;
	}
	let result;
	try {
		result = bestGuarantee(RANKINGS, weights);
		// The theorem caps every election at D0; a number above it would mean a solver failure, not a
		// counterexample, so route it through the same failure path instead of printing it.
		if (result.dstar > D0_CAP) throw new Error('solver returned ' + result.dstar + ', above D0');
	} catch (err) {
		// Never leave the previous election's numbers on screen as if they belonged to this one.
		el('dstar').textContent = '(could not compute)';
		el('lottery').innerHTML = '';
		el('lottery-text').textContent = 'The solver failed on these sizes; try moving a slider.';
		console.error(err);
		if (speak) announce('Could not compute for these sizes.');
		return;
	}
	const { dstar, lottery } = result;
	const shown = formatGuarantee(dstar);
	el('dstar').textContent = shown;
	el('lottery').innerHTML = lottery.map((p, c) =>
		`<div class="bar"><span class="name">${NAMES[c]}</span><span class="fill" style="width:${(100 * p).toFixed(1)}%"></span><span class="pct">${(100 * p).toFixed(1)}%</span></div>`).join('');
	el('lottery-text').textContent = 'A best lottery: pick ' + lottery.map((p, c) => `${NAMES[c]} with ${(100 * p).toFixed(1)}% chance`).join(', ') + '.';
	if (speak) announce(`Worst-case distortion ${shown}.`);
}

function reset(speak) {
	sliders.forEach((s, g) => { weights[g] = HARDEST[g]; s.input.value = String(HARDEST[g]); });
	update(speak);
}

sliders.forEach((s, g) => {
	s.input.addEventListener('input', () => { weights[g] = Number(s.input.value); update(false); });
	s.input.addEventListener('change', () => { weights[g] = Number(s.input.value); update(true); });
});
el('reset').addEventListener('click', () => reset(true));
reset(false);
