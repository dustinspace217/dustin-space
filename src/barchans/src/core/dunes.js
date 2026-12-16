/* dunes.js — find and measure the dunes on a sand grid.
 *
 * A "dune" is a connected patch of columns holding sand (4-neighbour connectivity,
 * wrapping at the grid edges like the model does) whose total sand passes a floor.
 * The floor matters: on bare floor the model leaves single stray slabs lying about
 * (rule 3 lets a slab stick to bare ground), and those are sand in transit, not dunes.
 *
 * Positions use a circular mean, because the grid wraps: a dune straddling the right
 * edge has cells at x = 1 and x = width-2, and a plain average would put it in the
 * middle of the empty grid.
 */

/**
 * findDunes(h, width, height, minMass, options) -> array of dunes, largest first.
 *   h        — heights, indexed y*width + x (World.h slabs, or SandField.h floats)
 *   minMass  — components holding less sand than this are ignored (stray sand)
 *   options.floor — a cell counts as sand only above this height (default 0). The
 *                   continuous model leaves a thin moving film almost everywhere; without
 *                   a floor every dune would be "connected" through it.
 *   options.wrapX — connect the left and right edges (true for the periodic Werner
 *                   grid, false for the open-ended Katsuki field). Default true.
 *   options.tags  — optional per-cell tag heights (kroy.js tracer sand); each dune then
 *                   carries `tags`, its sand by tag.
 * Each dune: { mass, peak, cells, cx, cy }
 *   mass  — sand in it; peak — tallest column; cells — columns covered
 *   cx, cy — sand-weighted circular-mean position (cells, in [0, width) / [0, height))
 */
export function findDunes(h, width, height, minMass, { floor = 0, wrapX = true, tags = null } = {}) {
	const n = width * height;
	const label = new Int32Array(n).fill(-1);
	const queue = new Int32Array(n);
	const dunes = [];
	let next = 0;
	for (let s = 0; s < n; s++) {
		if (h[s] <= floor || label[s] !== -1) continue;
		// Breadth-first flood fill from s. The queue holds each cell once (it is
		// labelled when pushed), so it never needs more than n slots.
		let head = 0;
		let tail = 0;
		queue[tail++] = s;
		label[s] = next;
		while (head < tail) {
			const i = queue[head++];
			const x = i % width;
			// -1 marks "no neighbour" at an open edge.
			const nbs = [
				x === 0 ? (wrapX ? i + width - 1 : -1) : i - 1,
				x === width - 1 ? (wrapX ? i - width + 1 : -1) : i + 1,
				i - width >= 0 ? i - width : i - width + n,
				i + width < n ? i + width : i + width - n,
			];
			for (const j of nbs) {
				if (j >= 0 && h[j] > floor && label[j] === -1) {
					label[j] = next;
					queue[tail++] = j;
				}
			}
		}
		const dune = measure(h, width, height, queue, tail, tags);
		if (dune.mass >= minMass) dunes.push(dune);
		next++;
	}
	dunes.sort((a, b) => b.mass - a.mass);
	return dunes;
}

/**
 * measure(...) -> one dune's numbers from the list of its cells (queue[0..count)). With
 * `tags` (an array of per-cell sand heights by origin, kroy.js tracer sand) the dune also
 * gets `tags`: how much of its sand carries each tag.
 */
function measure(h, width, height, cellsList, count, tags) {
	let mass = 0;
	let peak = 0;
	let sx = 0, cxs = 0, sy = 0, cys = 0;
	const kx = (2 * Math.PI) / width;
	const ky = (2 * Math.PI) / height;
	for (let k = 0; k < count; k++) {
		const i = cellsList[k];
		const v = h[i];
		const x = i % width;
		const y = (i - x) / width;
		mass += v;
		if (v > peak) peak = v;
		sx += v * Math.sin(kx * x);
		cxs += v * Math.cos(kx * x);
		sy += v * Math.sin(ky * y);
		cys += v * Math.cos(ky * y);
	}
	const cx = wrap(Math.atan2(sx, cxs) / kx, width);
	const cy = wrap(Math.atan2(sy, cys) / ky, height);
	const dune = { mass, peak, cells: count, cx, cy };
	if (tags !== null) {
		dune.tags = tags.map((tag) => {
			let s = 0;
			for (let k = 0; k < count; k++) s += tag[cellsList[k]];
			return s;
		});
	}
	return dune;
}

/** wrap(v, size) -> v folded into [0, size). */
export function wrap(v, size) {
	const r = v % size;
	return r < 0 ? r + size : r;
}

