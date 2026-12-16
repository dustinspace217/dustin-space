/* fft.js — a hand-written radix-2 FFT, for the wind model in kroy.js.
 *
 * fft1d is copied from the Lenia Lab explorable (dustin-space src/lenia/src/core/fft.js,
 * where it is tested against a GPU engine); that file only does square grids, so the
 * rectangular 2D wrapper below is new. Hand-written rather than a library because the
 * Corner pages ship with no dependencies.
 */

/**
 * fft1d(re, im, n, inverse): in-place iterative radix-2 Cooley-Tukey FFT.
 *   re, im — Float64Arrays of length n (modified in place); n — a power of 2
 *   inverse — false: forward (e^-ikx); true: inverse, UNSCALED (fft2d divides once)
 */
export function fft1d(re, im, n, inverse) {
	if (!(n >= 1) || (n & (n - 1)) !== 0) throw new Error(`fft1d: length ${n} is not a power of 2`);
	// Bit-reversal permutation so the butterflies below work on adjacent pairs.
	for (let i = 1, j = 0; i < n; i++) {
		let bit = n >> 1;
		for (; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if (i < j) {
			let t = re[i]; re[i] = re[j]; re[j] = t;
			t = im[i]; im[i] = im[j]; im[j] = t;
		}
	}
	// Butterfly passes: log2(n) of them.
	for (let len = 2; len <= n; len <<= 1) {
		const ang = (inverse ? 2 : -2) * Math.PI / len;
		const wRe = Math.cos(ang), wIm = Math.sin(ang);
		for (let i = 0; i < n; i += len) {
			let curRe = 1, curIm = 0;
			const half = len >> 1;
			for (let k = 0; k < half; k++) {
				const a = i + k, b = i + k + half;
				const tRe = re[b] * curRe - im[b] * curIm;
				const tIm = re[b] * curIm + im[b] * curRe;
				re[b] = re[a] - tRe; im[b] = im[a] - tIm;
				re[a] += tRe; im[a] += tIm;
				const nRe = curRe * wRe - curIm * wIm;
				curIm = curRe * wIm + curIm * wRe;
				curRe = nRe;
			}
		}
	}
}

/**
 * makeFft2d(w, rows) -> { forward(re, im), inverse(re, im) } for a w x rows grid stored
 * row-major (index y*w + x). Both transform in place; inverse divides by w*rows so
 * inverse(forward(f)) == f. Scratch columns are allocated once per grid size.
 */
export function makeFft2d(w, rows) {
	const colRe = new Float64Array(rows);
	const colIm = new Float64Array(rows);
	const rowRe = new Float64Array(w);
	const rowIm = new Float64Array(w);
	function pass(re, im, inverse) {
		for (let y = 0; y < rows; y++) {
			const o = y * w;
			for (let x = 0; x < w; x++) { rowRe[x] = re[o + x]; rowIm[x] = im[o + x]; }
			fft1d(rowRe, rowIm, w, inverse);
			for (let x = 0; x < w; x++) { re[o + x] = rowRe[x]; im[o + x] = rowIm[x]; }
		}
		for (let x = 0; x < w; x++) {
			for (let y = 0; y < rows; y++) { colRe[y] = re[y * w + x]; colIm[y] = im[y * w + x]; }
			fft1d(colRe, colIm, rows, inverse);
			for (let y = 0; y < rows; y++) { re[y * w + x] = colRe[y]; im[y * w + x] = colIm[y]; }
		}
	}
	return {
		forward(re, im) { pass(re, im, false); },
		inverse(re, im) {
			pass(re, im, true);
			const s = 1 / (w * rows);
			for (let i = 0; i < re.length; i++) { re[i] *= s; im[i] *= s; }
		},
	};
}
