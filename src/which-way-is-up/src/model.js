// A glyph is a 16-bit integer. Bit 0 is top left, bit 15 bottom right.
// The reader scores three slots in order, even when their contents turn.
const SIZE = 8;
export const DRAW_STEP = 0x6D2B79F5;
export const LAST = 240;
export const NOISE = 18;
export const TEST_OFFSET = 100000;
// The demo deliberately holds the test stream fixed across alphabet seeds.
const EXAMPLE_STREAM = 1 + TEST_OFFSET;
export const FIRST_EXAMPLE = 144;

// Return a private Mulberry32 stream. Separate streams keep the test set
// independent of how many training generations the visitor has requested.
/** @param {number} seed */
export function random(seed) {
	return () => {
		seed = (seed + DRAW_STEP) | 0;
		let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
		x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
}

// Return the bit of the nth available position, counting from zero.
/** @param {number} mask @param {number} n */
function pick(mask, n) {
	for (let i = 0; i < 16; i++) {
		const bit = 1 << i;
		if (mask & bit) {
			if (n === 0) return bit;
			n--;
		}
	}
	throw new RangeError('No such cell in this glyph');
}

// Draw six dots without replacement for each identity. Duplicate glyphs
// are allowed, so the reader must deal with genuine indistinguishability.
/** @param {()=>number} draw */
export function alphabet(draw) {
	return Array.from({ length: SIZE }, () => {
		let glyph = 0;
		for (let i = 0; i < 6; i++) glyph |= pick(~glyph, Math.floor(draw() * (16 - i)));
		return glyph;
	});
}

// Return a child of this alphabet with the same ink budget.
/** @param {number[]} parent @param {()=>number} draw */
function move(parent, draw) {
	const child = parent.slice();
	const slot = Math.floor(draw() * SIZE);
	const g = parent[slot];
	// Every training move preserves six inked cells and ten empty ones.
	// The two rank draws below depend on that invariant.
	if (count(g) !== 6) throw new RangeError('Training requires six dots per sign');
	const from = pick(g, Math.floor(draw() * 6));
	const to = pick(~g, Math.floor(draw() * 10));
	child[slot] = g ^ from ^ to;
	return child;
}

// Turn one tile clockwise. Row r, column c moves to row c, column 3-r.
/** @param {number} glyph */
export function turn(glyph) {
	let rotated = 0;
	for (let i = 0; i < 16; i++) {
		if (glyph & (1 << i)) rotated |= 1 << (4 * (i % 4) + 3 - (i >> 2));
	}
	return rotated;
}

// Return templates for each allowed angle, keeping identity order fixed.
/** @param {number[]} glyphs @param {boolean} rotating */
export function templates(glyphs, rotating) {
	const sets = [glyphs];
	if (rotating) {
		for (let i = 1; i < 4; i++) sets.push(sets[i - 1].map(turn));
	}
	return sets;
}

// Count differing cells by stripping the lowest set bit each time.
/** @param {number} bits */
function count(bits) {
	let n = 0;
	for (; bits !== 0; bits &= bits - 1) n++;
	return n;
}

// At a fixed angle slots are independent. Return one minimizing identity
// string and a bit mask of all minimizing identities for each slot.
/** @param {number[]} received @param {number[]} set */
function atAngle(received, set) {
	const ids = [];
	const matches = [];
	let cost = 0;
	for (const tile of received) {
		let best = 17;
		let winner = 0;
		// A bit per identity lets the page name all tied letters without
		// expanding every possible message during a training run.
		let mask = 0;
		for (let id = 0; id < set.length; id++) {
			const distance = count(tile ^ set[id]);
			if (distance < best) {
				best = distance;
				winner = id;
				mask = 1 << id;
			} else if (distance === best) {
				mask |= 1 << id;
			}
		}
		ids.push(winner);
		cost += best;
		matches.push(mask);
	}
	return { cost, ids, matches };
}

// Compare identity strings without conflating a missing slot with zero.
/** @param {number[]} a @param {number[]} b */
export function same(a, b) {
	return a.length === b.length && a.every((id, i) => id === b[i]);
}

// Return the unique best message or null on ambiguity, plus all angle costs.
// Two angles agreeing on one unique message are still a successful read.
/** @param {number[]} received @param {number[][]} sets */
export function read(received, sets) {
	const guesses = sets.map(set => atAngle(received, set));
	const cost = Math.min(...guesses.map(g => g.cost));
	const best = guesses.filter(g => g.cost === cost);
	const first = best[0].ids;
	// Every best angle must offer exactly the same single letter per slot.
	const ambiguous = best.some(g => g.matches.some((mask, i) => mask !== (1 << first[i])));
	return { ids: ambiguous ? null : first, cost, guesses };
}

// Return three damage masks. Reusing the same draw sequence with higher
// noise adds damage without moving existing flips around.
/** @param {()=>number} draw @param {number} noise */
export function damage(draw, noise) {
	return Array.from({ length: 3 }, () => {
		let mask = 0;
		for (let i = 0; i < 16; i++) {
			if (draw() * 100 < noise) mask |= 1 << i;
		}
		return mask;
	});
}

// Generate the challenge independently of the alphabet to be tested.
/** @param {()=>number} draw @param {number} length */
export function batch(draw, length, noise = NOISE) {
	if (!Number.isInteger(length) || length < 1 || length > 4096) throw new RangeError('Invalid batch size');
	return Array.from({ length }, () => ({
		ids: Array.from({ length: 3 }, () => Math.floor(draw() * SIZE)),
		angle: Math.floor(draw() * 4),
		masks: damage(draw, noise)
	}));
}

// Replay a one-based message from seed 1's test stream with the visitor's noise.
/** @param {number} number @param {number} [noise] */
export function exampleMessage(number, noise = NOISE) {
	return batch(random(EXAMPLE_STREAM), number, noise)[number - 1];
}

// Apply receiver-frame noise after rotation. Return the three observed tiles.
/** @param {number[]} set @param {number[]} ids @param {number[]} masks */
export function transmit(set, ids, masks) {
	return ids.map((id, i) => set[id] ^ masks[i]);
}

// Count unambiguous whole-message hits. Supplying the true angle is
// equivalent to undoing it and uses the identical damaged message.
/** @param {number[]} glyphs @param {ReturnType<typeof batch>} trials @param {boolean} rotating */
export function hits(glyphs, trials, rotating, given = false) {
	const sets = templates(glyphs, rotating);
	let correct = 0;
	for (const trial of trials) {
		const set = sets[rotating ? trial.angle : 0];
		const received = transmit(set, trial.ids, trial.masks);
		const { ids } = read(received, given ? [set] : sets);
		if (ids && same(ids, trial.ids)) correct++;
	}
	return correct;
}

// Return an immutable-by-convention history for one arm. Draw the same
// number of random values regardless of selection to keep arms paired.
// The offline observer sees the same comparison, including rejected moves.
// It does not consume random numbers or participate in selection.
/**
 * @param {number} seed @param {boolean} rotating @param {number} [steps]
 * @param {(parent:number[], child:number[], trials:ReturnType<typeof batch>)=>void} [observe]
 */
export function evolve(seed, rotating, steps = LAST, observe) {
	if (!Number.isInteger(steps) || steps < 0 || steps > LAST) throw new RangeError('Invalid generation');
	const draw = random(seed);
	const history = [alphabet(draw)];
	for (let i = 0; i < steps; i++) {
		const parent = history[i];
		const child = move(parent, draw);
		const trials = batch(draw, 128);
		history.push(hits(child, trials, rotating) > hits(parent, trials, rotating) ? child : parent);
		observe?.(parent, child, trials);
	}
	return history;
}

// Count ink by location and identify the first most occupied cell.
/** @param {number[]} glyphs */
export function overlay(glyphs) {
	const counts = Array.from({ length: 16 }, (_, i) =>
		glyphs.filter(g => g & (1 << i)).length);
	const peak = Math.max(...counts);
	return { counts, peak, cell: counts.indexOf(peak) };
}

// Remove a particular position from all the templates, including the
// sender's. The erased version never goes back into training.
/** @param {number[]} glyphs @param {number} cell */
export function erase(glyphs, cell) {
	return glyphs.map(g => g & ~(1 << cell));
}
