// solver.js — the best guarantee ("distortion") a randomized voting rule can promise for one four-candidate
// election, computed the same way the proof does it, in plain JavaScript.
//
// An election here is four groups of voters, each with a ranking of candidates A-D and a share (weight).
// The proof shows a lottery p over candidates meets a guarantee D exactly when 26 explicit linear inequalities
// hold (docs/astra-reduction.md, section 7). For each test vector x and ranking r:
//   B_{r,c}(x) = u_{r,c}(x) - (D - 1) * t_r(x),
//   u = smallest x_j among c and every candidate ranked after c;  t = half the largest drop x_i - x_j with i ranked
//   ahead of j (0 if none).  Row x of the election is  L_x = sum over groups of weight * B_{r}(x), and p is good
//   when L_x . p <= 0 for all 26 x.
// The best guarantee D* is the smallest D for which some lottery is good. Feasibility only gets easier as D grows,
// so D* is found by bisection, with a small linear program deciding each step.
//
// Floating point throughout: this page is a window onto the result, not the proof. The proof's numbers are
// certified separately in exact rational arithmetic (src/check_cert.py in the research repository).

export const N = 4;

// The 26 test vectors: the 14 non-constant 0/1 vectors and the 12 arrangements of (0, 1, 1, 2).
export const TEST_VECTORS = (() => {
	const out = [];
	for (let m = 1; m < 15; m++) out.push([0, 1, 2, 3].map(i => (m >> i) & 1));
	const seen = new Set();
	// Recursive permutation of 4 entries: depth is bounded by the array length (4).
	const perm = (arr, k) => {
		if (k === arr.length) { const s = arr.join(''); if (!seen.has(s)) { seen.add(s); out.push(arr.slice()); } return; }
		for (let i = k; i < arr.length; i++) { [arr[k], arr[i]] = [arr[i], arr[k]]; perm(arr, k + 1); [arr[k], arr[i]] = [arr[i], arr[k]]; }
	};
	perm([0, 1, 1, 2], 0);
	if (out.length !== 26) throw new Error('expected 26 test vectors');
	return out;
})();

// B_{r,c}(x) for one ranking r (array of candidate indices, best first) at guarantee D. Returns 4 numbers.
export function bRow(rank, x, D) {
	let drop = 0;
	for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) drop = Math.max(drop, x[rank[i]] - x[rank[j]]);
	const out = new Array(N);
	for (let k = 0; k < N; k++) {
		let u = Infinity;
		for (let j = k; j < N; j++) u = Math.min(u, x[rank[j]]);
		out[rank[k]] = u - (D - 1) * drop / 2;
	}
	return out;
}

// The 26 x 4 matrix of rows L_x for rankings with weights at guarantee D.
export function rows(rankings, weights, D) {
	return TEST_VECTORS.map(x => {
		const r = [0, 0, 0, 0];
		rankings.forEach((rank, g) => bRow(rank, x, D).forEach((v, c) => { r[c] += weights[g] * v; }));
		return r;
	});
}

// Smallest possible "worst row" for a lottery: min over lotteries p of max over rows of L_x . p. Returns { value, p }.
// This is the value of a zero-sum matrix game, solved by the classic positive-matrix reformulation: shift every entry
// by K so the matrix M = A + K is positive; then  min_p max_x M_x.p = 1 / max{ sum(z) : M z <= 1, z >= 0 }  with
// p = z / sum(z). That LP starts feasible at z = 0 with slack basis and is bounded, so one simplex phase with
// Bland's rule suffices. Why this form: a first version used a two-phase simplex with a free variable split into two
// columns and returned non-lotteries on some inputs; this form has no free variable and no phase 1.
// Hand-written because the site has no dependencies; the problem is tiny (26 constraints, 4 unknowns).
export function minMaxRow(A) {
	let lo = Infinity;
	for (const row of A) for (const v of row) lo = Math.min(lo, v);
	const K = 1 - lo;                                // every entry of A + K is >= 1
	const m = A.length, n = N, nv = n + m;           // z0..z3, slacks
	const T = A.map((row, i) => {
		const r = new Array(nv + 1).fill(0);
		for (let c = 0; c < n; c++) r[c] = row[c] + K;
		r[n + i] = 1; r[nv] = 1;
		return r;
	});
	const basis = A.map((_, i) => n + i);
	const cost = new Array(nv).fill(0);
	for (let c = 0; c < n; c++) cost[c] = -1;        // minimise -sum(z)
	const MAX_PIVOTS = 500;                          // tiny problem; reaching this means a bug, reported loudly
	let pivots = 0;
	for (;;) {
		if (++pivots > MAX_PIVOTS) throw new Error('simplex did not converge');
		let enter = -1;
		for (let j = 0; j < nv; j++) {                // Bland: lowest-index column with negative reduced cost
			let rc = cost[j];
			for (let i = 0; i < m; i++) rc -= cost[basis[i]] * T[i][j];
			if (rc < -1e-9) { enter = j; break; }
		}
		if (enter < 0) break;
		let leave = -1, best = Infinity;
		for (let i = 0; i < m; i++) {
			if (T[i][enter] > 1e-9) {
				const ratio = T[i][nv] / T[i][enter];
				if (ratio < best - 1e-15 || (Math.abs(ratio - best) <= 1e-15 && basis[i] < basis[leave])) { best = ratio; leave = i; }
			}
		}
		// A positive matrix makes the LP bounded, so a column with no usable pivot here is rounding noise posing as an
		// improving direction. Stop. The lottery below may then be suboptimal; its measured value (not the tableau's) is
		// what gets reported. That keeps the page honest in one direction only: the guarantee shown can come out a hair
		// HIGH (a real lottery achieves it), never low by more than ~1e-11 (the bisection's acceptance tolerance).
		if (leave < 0) break;
		const pv = T[leave][enter];
		for (let j = 0; j <= nv; j++) T[leave][j] /= pv;
		for (let i = 0; i < m; i++) {
			if (i === leave || T[i][enter] === 0) continue;
			const f = T[i][enter];
			for (let j = 0; j <= nv; j++) T[i][j] -= f * T[leave][j];
		}
		basis[leave] = enter;
	}
	const z = [0, 0, 0, 0];
	basis.forEach((b, i) => { if (b < n) z[b] = Math.max(0, T[i][nv]); });
	const total = z.reduce((a, b) => a + b, 0);
	if (!(total > 0)) throw new Error('LP failed: empty solution');
	const lottery = z.map(v => v / total);
	// Report the lottery's measured worst row (not the tableau's claim), so every guarantee shown is backed by a
	// lottery that really achieves it in floating point.
	const worst = Math.max(...A.map(row => row.reduce((acc, v, c) => acc + v * lottery[c], 0)));
	return { value: worst, p: lottery };
}

// Best guarantee D* for an election, and a lottery achieving it. Bisection on D between 1 and 3 (Random Dictatorship
// guarantees 3, so D* <= 3); 50 halvings give well under 1e-12 of width.
export function bestGuarantee(rankings, weights) {
	if (rankings.length !== weights.length || rankings.some(r => r.length !== N || ![...r].sort((a, b) => a - b).every((c, i) => c === i))) {
		throw new Error('each ranking must be a permutation of the four candidates, one per weight');
	}
	const s = weights.reduce((a, b) => a + b, 0);
	if (!(s > 0) || weights.some(w => w < 0)) throw new Error('weights must be non-negative and not all zero');
	const w = weights.map(v => v / s);
	// Start from hi = 3 only after checking it (Random Dictatorship guarantees 3, so this should always pass).
	const start = minMaxRow(rows(rankings, w, 3));
	if (start.value > 1e-12) throw new Error('no lottery meets 3: solver error');
	let lo = 1, hi = 3, p = start.p;
	for (let i = 0; i < 50; i++) {
		const mid = (lo + hi) / 2;
		const r = minMaxRow(rows(rankings, w, mid));
		if (r.value <= 1e-12) { hi = mid; p = r.p; } else lo = mid;
	}
	return { dstar: hi, lottery: p };
}
