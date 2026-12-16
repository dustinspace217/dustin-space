/* katsuki.js — the saltation-and-avalanche dune model of Katsuki, Nishimori, Endo and
 * Taniguchi, "Collision Dynamics of Two Barchan Dunes Simulated Using a Simple Model",
 * J. Phys. Soc. Jpn. 74, 538 (2005), arXiv cond-mat/0403312. Re-implemented here from
 * the paper's text; their code was not available to me.
 *
 * The ground is a grid of square cells; h(x, y) is the sand height in each cell, a
 * continuous number in cell-length units. The wind blows toward +x. One time step:
 *   1. Saltation. Every cell on the upwind face of the sand sends q = 0.1 of sand
 *      (or all it has, if less) a distance L downwind, where
 *          L = a + b*h - c*h^2,  a = 1, b = 1, c = 0.01   (paper eq. 1)
 *      so sand leaving a high crest flies further. All cells move at once.
 *   2. Avalanche. Wherever the surface is steeper than the angle of repose, 34°,
 *      sand slides down the steepest slope until it is not.
 *
 * Choices the paper leaves open, made here and stated so a reader can disagree:
 *   - "Upwind face" is read literally: a cell saltates only if the surface does not
 *     drop toward the next cell downwind (h[x+1] >= h[x]). Two other readings were
 *     tried on 2026-12-16 and rejected on measurements (docs/design.md, "Probe log"):
 *     "not in a 15° wind shadow" let a moving film strip a lone dune away in ~2,700
 *     steps, and a centred slope (h[x+1] >= h[x-1]) lost a sixth of a dune in 5,000.
 *     Costs of this reading, measured: the dune comes out as a walking pyramid with no
 *     horns (Probe log item 6); my guess at why, not tested, is that sand on the downwind
 *     half can move only by avalanching, never by the wind, so nothing runs out along the
 *     flanks. And a scrap whose downwind neighbour is lower cannot move until sand lands in
 *     front of it, which on bare floor is rarely, so a
 *     dune sheds about 0.7-1% of its sand per 1,000 steps into grounded scraps behind it.
 *   - A non-integer L splits the sand between the two cells it falls between, in
 *     proportion, so a jump of 2.3 cells puts 70% at +2 and 30% at +3. The companion
 *     paper (Katsuki, Kikuchi & Endo, cond-mat/0412693) says L is rounded UP to whole
 *     cells; built that way here, dunes dissolved or smeared out (Probe log, item 5).
 *   - L stops growing past its maximum (h = 50, where the -c*h^2 term turns it round),
 *     as the paper says; dunes here never get near that height.
 *   - Boundaries: open along the wind (sand blown past the downwind edge is gone, as in
 *     the paper's collision runs) and periodic across it. To keep dunes on screen the
 *     caller may shift the whole field upwind (`recentre`); sand shifted off the upwind
 *     edge is counted as lost too, though in practice that strip is bare.
 * Sand is conserved up to what leaves the field: total() + lost stays constant. The
 * model has no randomness at all: the same start gives the same run on any machine.
 */

export const KATSUKI_PARAMS = Object.freeze({
	a: 1.0,
	b: 1.0,
	c: 0.01,
	q: 0.1,
	repose: Math.tan((34 * Math.PI) / 180),	// 0.6745 height per cell
	// Avalanche relaxation stops when no slope exceeds repose by more than this.
	// Smaller is more exact and slower; 1e-3 of a cell is far below anything drawn.
	tolerance: 1e-3,
});

// Hard caps: a run that hits one throws instead of hanging (Power of Ten rule 2).
// A step on these grids makes a few thousand avalanche moves; this is far above that.
const MAX_RELAX_MOVES = 50000000;

/**
 * SandField: one grid of sand heights plus the model's parameters.
 *   new SandField(width, height, { params, heights })
 *   width — cells along the wind; height — cells across it (named `rows` below, to
 *   keep it apart from sand height)
 *   heights — optional Float64Array(width*rows) of starting heights (copied)
 * `this.h` is the grid, indexed y*width + x. `this.lost` is sand that has left.
 */
export class SandField {
	constructor(width, rows, { params = {}, heights = null } = {}) {
		if (!Number.isInteger(width) || !Number.isInteger(rows) || width < 16 || rows < 8) {
			throw new Error(`SandField: bad size ${width}x${rows}`);
		}
		this.width = width;
		this.rows = rows;
		this.params = { ...KATSUKI_PARAMS, ...params };
		this.h = new Float64Array(width * rows);
		if (heights !== null) {
			if (heights.length !== this.h.length) throw new Error("SandField: heights has the wrong length");
			for (let i = 0; i < heights.length; i++) {
				if (!(heights[i] >= 0 && Number.isFinite(heights[i]))) throw new Error("SandField: heights must be finite and >= 0");
			}
			this.h.set(heights);
		}
		this.lost = 0;
		this.steps = 0;
		this.offset = 0;	// cells the field has been shifted upwind by recentre()
		// Open along the wind (false) for this model. A subclass whose field is periodic
		// both ways (the wind model, kroy.js) sets it true so avalanches cross the x seam.
		this.wrapX = false;
		// Tracer sand (kroy.js): null, or per-cell heights of sand by origin. When set, an
		// avalanche moves each tag with the sand, in proportion to the giving cell's mix.
		this._tags = null;
		this._delta = new Float64Array(width * rows);
		// Avalanche worklist: a ring buffer of cell indexes plus an "already queued" flag,
		// so each cell is in the queue at most once and the ring never needs more than
		// one slot per cell.
		this._queue = new Int32Array(width * rows);
		this._queued = new Uint8Array(width * rows);
		this._qHead = 0;
		this._qLen = 0;
	}

	/** Sand on the field now. total() + this.lost is constant for the life of a field. */
	total() {
		let s = 0;
		for (let i = 0; i < this.h.length; i++) s += this.h[i];
		return s;
	}

	/** jumpLength(h) -> saltation length L for sand leaving a column of height h (eq. 1). */
	jumpLength(h) {
		const { a, b, c } = this.params;
		// Past the top of the parabola (dL/dh = 0 at h = b/2c) L is held flat, as the
		// paper says. With c = 0 there is no top.
		const hTop = c > 0 ? b / (2 * c) : Infinity;
		const hh = h < hTop ? h : hTop;
		return a + b * hh - c * hh * hh;
	}

	/** step(): one time step, saltation then avalanche. */
	step() {
		this._saltate();
		this.relax();
		this.steps++;
	}

	/** Saltation for every cell at once, through the _delta buffer. */
	_saltate() {
		const { width, rows, h } = this;
		const q = this.params.q;
		const delta = this._delta;
		delta.fill(0);
		for (let y = 0; y < rows; y++) {
			const r = y * width;
			for (let x = 0; x < width; x++) {
				const i = r + x;
				const hi = h[i];
				if (hi <= 0) continue;
				// Upwind face only: skip where the surface drops toward the next cell.
				if ((x + 1 < width ? h[i + 1] : 0) < hi) continue;
				const m = hi < q ? hi : q;
				const L = this.jumpLength(hi);
				const k = Math.floor(L);
				const frac = L - k;
				delta[i] -= m;
				// Land between x+k and x+k+1; past the downwind edge the sand is lost.
				const x1 = x + k;
				const x2 = x1 + 1;
				if (x1 < width) delta[r + x1] += m * (1 - frac);
				else this.lost += m * (1 - frac);
				if (frac > 0) {
					if (x2 < width) delta[r + x2] += m * frac;
					else this.lost += m * frac;
				}
			}
		}
		for (let i = 0; i < h.length; i++) {
			if (delta[i] === 0) continue;
			const v = h[i] + delta[i];
			// Round-off can leave a column a hair below zero; clamp and keep the books.
			if (v < 0) {
				// Raising v (negative) to 0 adds |v| of sand to the field; take the same
				// amount off `lost` so total() + lost stays put. (QA CR-11: this read
				// `lost -= v`, the wrong sign; the error was round-off sized.)
				this.lost += v;
				h[i] = 0;
			} else {
				h[i] = v;
			}
			// Only columns that changed can have made a slope too steep: they and their
			// neighbours are where the avalanche pass has to look.
			this._enqueue(i);
			this._enqueueNeighbours(i);
		}
	}

	/** Put cell i on the avalanche worklist unless it is already there. */
	_enqueue(i) {
		if (this._queued[i]) return;
		this._queued[i] = 1;
		const n = this._queue.length;
		this._queue[(this._qHead + this._qLen) % n] = i;
		this._qLen++;
	}

	/** Put i's four neighbours on the worklist (along x open unless wrapX; wrapping across). */
	_enqueueNeighbours(i) {
		const width = this.width;
		const n = this.h.length;
		const x = i % width;
		if (x > 0) this._enqueue(i - 1);
		else if (this.wrapX) this._enqueue(i + width - 1);
		if (x < width - 1) this._enqueue(i + 1);
		else if (this.wrapX) this._enqueue(i - width + 1);
		this._enqueue(i >= width ? i - width : i - width + n);
		this._enqueue(i + width < n ? i + width : i + width - n);
	}

	/**
	 * relax(): avalanche until no slope between 4-neighbours exceeds the angle of repose
	 * (within tolerance). Works through the worklist: a queued cell that stands too far
	 * above its steepest-lower neighbour hands it half the excess (half, so the pair
	 * lands on the repose slope instead of overshooting), and then the cell, that
	 * neighbour, and the cell's other neighbours (which may now be too steep toward it)
	 * are queued again. First in, first out, so the order, and the result, is fixed.
	 * Returns the number of moves. Throws if the cap is hit.
	 */
	relax() {
		const { width, rows, h } = this;
		const n = h.length;
		const T = this.params.repose;
		const tol = this.params.tolerance;
		const queue = this._queue;
		let moves = 0;
		while (this._qLen > 0) {
			const i = queue[this._qHead];
			this._qHead = (this._qHead + 1) % n;
			this._qLen--;
			this._queued[i] = 0;
			const hi = h[i];
			if (hi <= 0) continue;
			const x = i % width;
			const y = (i - x) / width;
			let best = -1;
			let bestDrop = T + tol;
			// left, right (open edges unless wrapX: no neighbour past them), up, down (wrapping)
			const left = x > 0 ? i - 1 : this.wrapX ? i + width - 1 : -1;
			const right = x < width - 1 ? i + 1 : this.wrapX ? i - width + 1 : -1;
			if (left >= 0 && hi - h[left] > bestDrop) { bestDrop = hi - h[left]; best = left; }
			if (right >= 0 && hi - h[right] > bestDrop) { bestDrop = hi - h[right]; best = right; }
			const up = y > 0 ? i - width : i - width + n;
			const down = y < rows - 1 ? i + width : i + width - n;
			if (hi - h[up] > bestDrop) { bestDrop = hi - h[up]; best = up; }
			if (hi - h[down] > bestDrop) { bestDrop = hi - h[down]; best = down; }
			if (best < 0) continue;
			let move = (bestDrop - T) / 2;
			if (move > hi) move = hi;
			h[i] -= move;
			h[best] += move;
			if (this._tags !== null) {
				for (const tag of this._tags) {
					const mk = tag[i] * (move / hi);	// hi > 0: zero cells were skipped above
					tag[i] -= mk;
					tag[best] += mk;
				}
			}
			if (++moves > MAX_RELAX_MOVES) throw new Error("SandField: avalanche did not settle");
			this._enqueue(i);
			this._enqueue(best);
			this._enqueueNeighbours(i);
		}
		return moves;
	}

	/** relaxAll(): queue every cell and avalanche; for a freshly built starting field. */
	relaxAll() {
		for (let i = 0; i < this.h.length; i++) this._enqueue(i);
		return this.relax();
	}

	/**
	 * recentre(shift): move every column `shift` cells upwind (toward -x), as if the
	 * camera followed the dunes. Sand pushed past the upwind edge is added to `lost`;
	 * the strip opened at the downwind edge is bare. Returns nothing.
	 */
	recentre(shift) {
		if (!Number.isInteger(shift) || shift <= 0) return;
		const { width, rows, h } = this;
		for (let y = 0; y < rows; y++) {
			const r = y * width;
			for (let x = 0; x < shift && x < width; x++) this.lost += h[r + x];
			for (let x = 0; x < width; x++) h[r + x] = x + shift < width ? h[r + x + shift] : 0;
		}
		this.offset += shift;
	}
}

/**
 * gaussianPile(field, cx, cy, mass, sigma): add a round Gaussian heap of sand holding
 * `mass` (height × cell area) centred at (cx, cy), spread `sigma` cells. The paper
 * starts every barchan from a Gaussian pile; it reshapes itself under the wind.
 */
export function gaussianPile(field, cx, cy, mass, sigma) {
	const { width, rows, h } = field;
	const peak = mass / (2 * Math.PI * sigma * sigma);
	const reach = Math.ceil(4 * sigma);
	for (let dy = -reach; dy <= reach; dy++) {
		const y = (((Math.round(cy) + dy) % rows) + rows) % rows;
		for (let dx = -reach; dx <= reach; dx++) {
			const x = Math.round(cx) + dx;
			if (x < 0 || x >= width) continue;
			const ex = x - cx;
			const ey = Math.round(cy) + dy - cy;
			h[y * width + x] += peak * Math.exp(-(ex * ex + ey * ey) / (2 * sigma * sigma));
		}
	}
}
