import { erase, evolve, exampleMessage, FIRST_EXAMPLE, LAST, NOISE, overlay, read, same, templates, transmit } from './model.js';

// Fail at the broken markup reference instead of running a partial demo.
/** @param {string} id */
function element(id) {
	const node = document.getElementById(id);
	if (!node) throw new Error('Missing page element ' + id);
	return node;
}

// Require a native input so valueAsNumber and checked are meaningful.
/** @param {string} id */
function input(id) {
	const node = element(id);
	if (!(node instanceof HTMLInputElement)) throw new Error('Expected input ' + id);
	return node;
}

// Return the selected radio, including choices made with arrow keys.
/** @param {string} name */
function choice(name) {
	const radio = document.querySelector('input[name="' + name + '"]:checked');
	if (!(radio instanceof HTMLInputElement)) throw new Error('Missing choice for ' + name);
	return radio;
}

// Build one labelled 4 × 4 sign. Only internal numbers and fixed names
// enter these SVG fragments. Rows in the label preserve the grid in text.
/** @param {number} glyph @param {string} name @param {number} [mark] */
function tile(glyph, name, mark = -1) {
	let cells = '';
	const rows = [];
	for (let r = 0; r < 4; r++) {
		const dots = [];
		for (let c = 0; c < 4; c++) {
			const i = r * 4 + c;
			const on = glyph & (1 << i);
			if (on) dots.push(c + 1);
			const coords = `cx="${12 + 20*c}" cy="${12 + 20*r}"`;
			cells += `<circle ${coords} r="${on ? 7.3 : 1.75}" fill="currentColor" opacity="${on ? 1 : .6}"/>`;
			if (on && mark === i) cells += `<circle ${coords} r="9" class="ring"/>`;
		}
		const label = dots.length === 1 ? ', column ' : ', columns ';
		rows.push('row ' + (r + 1) + (dots.length ? label + dots.join(', ') : ' empty'));
	}
	return `<svg role="img" aria-label="${name}. ${rows.join('. ')}" viewBox="0 0 84 84">${cells}</svg>`;
}

const names = 'ABCDEFGH';
const age = input('age');
const noise = input('noise');
const cut = input('cut');
const seed = element('seed');
if (!(seed instanceof HTMLSelectElement)) throw new Error('Missing seed list');

// Replay the first test run's 144th message, chosen for its wrong answer
// after erasure. Keep the test message independent of specimen changes.
let message = FIRST_EXAMPLE;
let histories = { seed: 1, turn: evolve(1, true), fixed: evolve(1, false) };

// Get the selected arm from the paired histories. No evolution runs
// while dragging the slider. Going backwards restores the same specimen.
function currentHistory() {
	return choice('training').value === 'turn' ? histories.turn : histories.fixed;
}

// Only button steps need a separate announcement. The slider itself
// reports its value and the outcome when visitors use its arrow keys.
/** @param {number[][]} history @param {boolean} announce */
function generation(history, announce) {
	const i = age.valueAsNumber;
	const change = i === 0 ? 'Starting signs' :
		history[i] === history[i - 1] ? 'Move rejected. Signs unchanged.' : 'Move accepted. One dot moved.';
	const summary = i + ' of ' + LAST + '. ' + change;
	age.setAttribute('aria-valuetext', summary);
	element('generation').textContent = age.value;
	element('change').textContent = change;
	element('feedback').textContent = announce ? 'Generation ' + summary : '';
	// Keep the pressed button in the tab order at the boundary. The click
	// handler below also guards activation, since aria-disabled alone won't.
	element('start').setAttribute('aria-disabled', String(i === 0));
	element('step').setAttribute('aria-disabled', String(i === LAST));
	element('end').setAttribute('aria-disabled', String(i === LAST));
}

// Draw the eight signs and their counts. The selected cell is in the
// canonical orientation, so it moves with the glyph in the reader.
function specimen(announce = false, readerAction = '') {
	const history = currentHistory();
	const glyphs = history[age.valueAsNumber];
	const { counts, peak, cell } = overlay(glyphs);
	element('condition').textContent = choice('training').value === 'turn'
		? 'Trained on messages that can arrive at any quarter turn.'
		: 'Trained on messages that always arrive upright.';
	generation(history, announce);
	element('glyphs').innerHTML = glyphs.map((g, i) =>
		`<div role="listitem"><span aria-hidden="true">${names[i]}</span>${tile(g, names[i], cell)}</div>`).join('');
	element('heat').innerHTML = counts.map((n, i) =>
		`<span aria-hidden="true" class="${i === cell ? 'hot' : ''}" style="--n:${n}">${n}</span>`).join('');
	element('peak').innerHTML = `<b>${peak} of 8</b> signs use the busiest spot`;
	element('ink-description').textContent = 'Busiest spot at row ' + (1 + (cell >> 2)) +
		', column ' + (1 + cell % 4) + '. Overlay counts by row. ' +
		[0, 4, 8, 12].map(i => counts.slice(i, i + 4).join(', ')).join('. ');
	reader(readerAction || null);
}

// Display the sent word, the noisy tiles and each angle's minimum cost.
// Changing the flip threshold uses the same random numbers in all slots.
// Pass null for a silent preview, or a prefix for New message and Restore.
/** @param {string|null} [action] */
function reader(action = '') {
	const base = currentHistory()[age.valueAsNumber];
	const glyphs = cut.checked ? erase(base, overlay(base).cell) : base;
	const angle = Number(choice('angle').value);
	const sets = templates(glyphs, true);
	const { ids, masks } = exampleMessage(message, noise.valueAsNumber);
	const tiles = transmit(sets[angle], ids, masks);
	const result = read(tiles, sets);
	element('rate').textContent = noise.value + '%';
	noise.setAttribute('aria-valuetext', noise.value + ' percent');
	element('sent').innerHTML = ids.map(id =>
		`<div role="listitem">${tile(glyphs[id], names[id])}<span aria-hidden="true">${names[id]}</span></div>`).join('');
	element('received').innerHTML = tiles.map((g, i) =>
		`<div role="listitem">${tile(g, 'Tile ' + (i + 1))}</div>`).join('');
	element('scores').innerHTML = result.guesses.map((guess, i) => {
		const lowest = guess.cost === result.cost;
		const unit = guess.cost === 1 ? 'difference' : 'differences';
		return `<div class="${lowest ? 'best' : ''}"><span>${90*i}°</span> <b>${guess.cost}</b>
			<span class="sr">${unit}${lowest ? ', lowest' : ''}</span></div>`;
	}).join('');
	// A single best angle can still leave several messages equally close.
	element('closest').textContent = 'Closest at ' + result.guesses.flatMap((g, i) => {
		if (g.cost !== result.cost) return [];
		const slots = g.matches.map(mask => [...names].filter((_, j) => mask & (1 << j)).join('/'));
		return [90*i + '° · ' + slots.join('  ')];
	}).join(' and at ');
	let answer = 'Tie';
	if (result.ids) {
		const verdict = same(ids, result.ids) ? 'Correct' : 'Wrong';
		answer = verdict + ' · ' + result.ids.map(id => names[id]).join(' ');
	}
	// Native controls already announce their values. Still announce the
	// letters and result on every committed action, even on repeated ties.
	const visible = element('answer');
	if (visible.textContent !== answer) visible.textContent = answer;
	const feedback = element('reader-feedback');
	if (action !== null) {
		const sent = ids.map(id => names[id]).join(' ');
		const prefix = action ? action + '. ' : '';
		feedback.textContent = prefix + 'Sent ' + sent + '. Reader’s answer. ' + answer;
	} else if (feedback.textContent) {
		feedback.textContent = '';
	}
}

// Rebuild only on seed changes. Cap history storage at a single pair.
/** @param {number} n */
function selectSeed(n, readerAction = '') {
	if (n !== histories.seed) histories = { seed: n, turn: evolve(n, true), fixed: evolve(n, false) };
	specimen(false, readerAction);
}

// Reset the entire example. Defining the arrow here keeps TypeScript's
// narrowing of seed after validation. Startup uses the same reset silently.
const restore = (announce = false) => {
	message = FIRST_EXAMPLE;
	age.valueAsNumber = LAST;
	noise.valueAsNumber = NOISE;
	cut.checked = false;
	for (const radio of document.querySelectorAll('input[type=radio]')) {
		if (radio instanceof HTMLInputElement) radio.checked = radio.defaultChecked;
	}
	seed.value = '1';
	selectSeed(1, announce ? 'Restored first example and type case. Seed 1, Turning, generation ' + LAST : '');
};

// The decorative compass uses the four actual rotations of seed 1's A.
// Keep it static even when scrubbing through generations.
element('stamps').innerHTML = templates(histories.turn[LAST], true).map((set, i) =>
	`<g transform="translate(${[0,79,0,-79][i]} ${[-79,0,79,0][i]})">
	<circle r="33" fill="var(--paper)"/><g transform="translate(-23 -23) scale(.548)">
	${tile(set[0], 'A').replace('<svg ', '<svg width="84" height="84" ')}</g></g>`).join('');

for (let i = 1; i <= 32; i++) seed.add(new Option(String(i), String(i)));
seed.addEventListener('change', () => selectSeed(Number(seed.value)));
age.addEventListener('input', () => specimen());
// During a drag, preview each input but wait for the range's change
// event to announce the result. Keyboard steps also commit changes.
noise.addEventListener('input', () => reader(null));
noise.addEventListener('change', () => reader());
cut.addEventListener('change', () => reader());
for (const radio of document.querySelectorAll('input[type=radio]')) {
	radio.addEventListener('change', () => {
		if (radio.getAttribute('name') === 'angle') reader();
		else specimen();
	});
}
element('another').addEventListener('click', () => {
	message = message % 256 + 1;
	reader('Message ' + message);
});
element('reset').addEventListener('click', () => restore(true));
for (const id of ['start', 'step', 'end']) {
	const button = element(id);
	button.addEventListener('click', () => {
		if (button.getAttribute('aria-disabled') === 'true') return;
		if (id === 'step') age.stepUp();
		else age.valueAsNumber = id === 'start' ? 0 : LAST;
		specimen(true);
	});
}
restore();
element('lab').hidden = false;
element('replay').hidden = false;
element('back').hidden = false;
