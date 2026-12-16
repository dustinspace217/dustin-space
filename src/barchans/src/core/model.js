/* model.js — the Werner (1995) slab model of wind-blown sand.
 *
 * The world is a grid of columns. Each column holds an integer number of "slabs" of
 * sand. The wind blows toward +x. The grid wraps around in both directions (sand that
 * leaves the right edge comes back on the left), so a dune can travel forever.
 *
 * Werner's rule set, which is all there is to the model:
 *   1. Pick a random column. If it is empty, or sheltered from the wind (in the "shadow"
 *      of a taller column upwind), nothing happens.
 *   2. Otherwise lift one slab off it and carry it `hop` cells downwind.
 *   3. Where it lands, it sticks with some probability: always in a shadow, pSand on
 *      sand, pBare on bare floor. If it does not stick, it hops again.
 *   4. Wherever sand was removed or added, let it avalanche: no column may stand more
 *      than `repose` slabs above a neighbour (the angle of repose).
 * Nothing in the rules says "make a crescent". Barchans, if they appear, are emergent.
 *
 * Units: one slab is 1/3 of a cell length (Werner's ratio), so `repose` = 2 slabs per
 * cell is a slope of 2/3, about 34 degrees, close to dry sand's angle of repose; the
 * 15-degree shadow slope is tan(15°) * 3 = 0.804 slabs per cell.
 *
 * Every random draw comes from the seeded generator passed in, so a run is exactly
 * repeatable from (width, height, params, initial heights, seed). Sand is conserved:
 * every slab lifted is put down somewhere in the same pick. The tests pin both.
 */

import { makeRng } from "./rng.js";

// Defaults follow Werner 1995 (pSand 0.6, pBare 0.4, 15° shadow) except `hop`, which
// he varied; 3 cells keeps dunes tens of cells long on a grid a browser can run live.
export const DEFAULT_PARAMS = Object.freeze({
	hop: 3,
	pSand: 0.6,
	pBare: 0.4,
	repose: 2,
	shadowSlope: 0.8038,
});

// Bounds that turn a runaway loop into a loud error instead of a hung tab (Power of
// Ten rule 2). Neither is reachable with sane parameters: a slab that never sticks
// would need pSand and pBare both near zero, and one avalanche moves a few hundred
// slabs at most on these grids.
const MAX_HOPS_PER_SLAB = 100000;
const MAX_AVALANCHE_MOVES = 200000;

/**
 * World: one sand grid plus the generator and parameters that drive it.
 * Constructed by `new World(width, height, { params, seed, heights })`:
 *   width  — cells along the wind (x); height — cells across it (y)
 *   params — overrides for DEFAULT_PARAMS
 *   seed   — integer seed for the generator
 *   heights — optional Int32Array(width*height) of starting slab counts (copied)
 * The grid is `this.h`, indexed y*width + x. The page draws it; dunes.js measures it.
 */
export class World {
	constructor(width, height, { params = {}, seed = 1, heights = null } = {}) {
		if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8) {
			throw new Error(`World: width and height must be integers >= 8 (got ${width}x${height})`);
		}
		this.width = width;
		this.height = height;
		this.params = { ...DEFAULT_PARAMS, ...params };
		const p = this.params;
		if (!(p.hop >= 1 && Number.isInteger(p.hop))) throw new Error("World: hop must be an integer >= 1");
		if (!(p.pSand > 0 && p.pSand <= 1 && p.pBare > 0 && p.pBare <= 1)) {
			throw new Error("World: pSand and pBare must be in (0, 1]");
		}
		this.h = new Int32Array(width * height);
		if (heights !== null) {
			if (heights.length !== this.h.length) throw new Error("World: heights has the wrong length");
			this.h.set(heights);
		}
		this.seed = seed;
		this.rng = makeRng(seed);
		this.steps = 0;
		// Upper bound on the tallest column, so the shadow scan knows when to stop.
		// Raised on every deposit; recomputed exactly once per step (it only ever
		// over-estimates in between, which costs a little time and nothing else).
		this.maxH = 0;
		for (let i = 0; i < this.h.length; i++) if (this.h[i] > this.maxH) this.maxH = this.h[i];
		// Reused stack for avalanches, so a step allocates nothing.
		this._stack = new Int32Array(64);
	}

	/** Total slabs on the grid. Constant for the life of a World (the conservation law). */
	totalSand() {
		let s = 0;
		for (let i = 0; i < this.h.length; i++) s += this.h[i];
		return s;
	}

	/**
	 * inShadow(i) -> boolean: is column i sheltered by a taller column upwind?
	 * Looks back along -x, one row only (the wind is along x). A column d cells upwind
	 * shelters i if it stands more than shadowSlope*d slabs above it. The scan stops at
	 * the distance where even the tallest column on the grid could no longer reach.
	 */
	inShadow(i) {
		const w = this.width;
		const x = i % w;
		const rowStart = i - x;
		const hi = this.h[i];
		const slope = this.params.shadowSlope;
		const reach = this.maxH - hi;
		for (let d = 1; slope * d < reach && d < w; d++) {
			const xu = x - d >= 0 ? x - d : x - d + w;
			if (this.h[rowStart + xu] - hi > slope * d) return true;
		}
		return false;
	}

	/**
	 * step(): one model time unit = width*height random picks, so on average every
	 * column is visited once. Advances this.steps. Returns nothing; the grid changes.
	 */
	step() {
		const n = this.h.length;
		for (let k = 0; k < n; k++) this._pick();
		let m = 0;
		for (let i = 0; i < n; i++) if (this.h[i] > m) m = this.h[i];
		this.maxH = m;
		this.steps++;
	}

	/** One pick: rules 1-4 above for one random column. */
	_pick() {
		const h = this.h;
		const i = Math.floor(this.rng() * h.length);
		if (h[i] === 0 || this.inShadow(i)) return;
		h[i]--;
		// The hole may let the columns around it slide in.
		this._avalancheAround(i);
		this._carry(i, this.params.hop);
	}

	/**
	 * _carry(from, hopLen): move one lifted slab downwind from column `from` until it
	 * sticks, hopLen cells per hop, along its own row, wrapping at the edge.
	 */
	_carry(from, hopLen) {
		const h = this.h;
		const w = this.width;
		const { pSand, pBare } = this.params;
		const rowStart = from - (from % w);
		let x = from % w;
		for (let hops = 0; hops < MAX_HOPS_PER_SLAB; hops++) {
			x = (x + hopLen) % w;
			const j = rowStart + x;
			const p = h[j] > 0 ? pSand : pBare;
			if (this.inShadow(j) || this.rng() < p) {
				h[j]++;
				if (h[j] > this.maxH) this.maxH = h[j];
				this._avalanche(j);
				return;
			}
		}
		throw new Error(`World: a slab hopped ${MAX_HOPS_PER_SLAB} times without sticking (check pSand/pBare)`);
	}

	/** After lowering column i, let each neighbour that is now too steep slide toward it. */
	_avalancheAround(i) {
		// Copy first: _neighbours returns a shared scratch array that _avalanche reuses.
		const nb = this._neighbours(i);
		const a = nb[0], b = nb[1], c = nb[2], d = nb[3];
		this._avalanche(a);
		this._avalanche(b);
		this._avalanche(c);
		this._avalanche(d);
	}

	/**
	 * _neighbours(i) -> [left, right, up, down] indexes, wrapping at the edges.
	 * Returns a shared scratch array: read it before calling again.
	 */
	_neighbours(i) {
		const w = this.width;
		const n = this.h.length;
		const x = i % w;
		const nb = this._nb || (this._nb = new Int32Array(4));
		nb[0] = x === 0 ? i + w - 1 : i - 1;
		nb[1] = x === w - 1 ? i - w + 1 : i + 1;
		nb[2] = i - w >= 0 ? i - w : i - w + n;
		nb[3] = i + w < n ? i + w : i + w - n;
		return nb;
	}

	/**
	 * _avalanche(start): restore the angle of repose around `start`.
	 * While any column on the stack stands more than `repose` slabs above a neighbour,
	 * move one slab to its steepest-lower neighbour; both columns, and the lowered
	 * column's other neighbours (which may now be too steep toward it), go back on the
	 * stack. Ties between equally steep neighbours are broken by a random starting
	 * direction, so the avalanche has no built-in left/right bias.
	 * Iterative with an explicit stack (no recursion), bounded by MAX_AVALANCHE_MOVES.
	 */
	_avalanche(start) {
		const h = this.h;
		const repose = this.params.repose;
		let stack = this._stack;
		let top = 0;
		stack[top++] = start;
		let moves = 0;
		const order = this._order || (this._order = new Int32Array(4));
		while (top > 0) {
			const c = stack[--top];
			const nb = this._neighbours(c);
			const r = Math.floor(this.rng() * 4);
			let best = -1;
			let bestDrop = repose;
			for (let k = 0; k < 4; k++) {
				const m = nb[(k + r) & 3];
				order[k] = m;
				const drop = h[c] - h[m];
				if (drop > bestDrop) {
					bestDrop = drop;
					best = m;
				}
			}
			if (best < 0) continue;
			h[c]--;
			h[best]++;
			if (++moves > MAX_AVALANCHE_MOVES) throw new Error("World: avalanche did not settle");
			// c may still be too steep; best may now be; c's other neighbours may now be
			// too steep toward c. At most 5 pushes per move (6 checked, to be safe).
			if (top + 6 > stack.length) {
				const bigger = new Int32Array(stack.length * 2);
				bigger.set(stack);
				stack = this._stack = bigger;
			}
			stack[top++] = c;
			stack[top++] = best;
			for (let k = 0; k < 4; k++) if (order[k] !== best) stack[top++] = order[k];
		}
	}
}

/**
 * settle(world): avalanche every column until the whole grid is at or below the angle
 * of repose. Used once on a freshly drawn initial pile. Returns the world.
 */
export function settle(world) {
	for (let pass = 0; pass < 1000; pass++) {
		const before = world.h.slice();
		for (let i = 0; i < world.h.length; i++) world._avalanche(i);
		let same = true;
		for (let i = 0; i < before.length; i++) {
			if (before[i] !== world.h[i]) {
				same = false;
				break;
			}
		}
		if (same) return world;
	}
	throw new Error("settle: grid did not settle in 1000 passes");
}
