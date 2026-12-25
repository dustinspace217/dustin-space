// closure.js — an image from the quantities the telescopes' own errors cannot touch.
//
// Every EHT station adds an unknown phase to what it records: the water vapour over the dish changes
// it within seconds. For a pair (a,b) the recorded phase is  true + error_a − error_b. Go round a
// triangle a→b, b→c, c→a and add the three phases: every error appears once with + and once with −
// and drops out. That sum is the CLOSURE PHASE, and it depends on the sky alone.
//
// Amplitudes have a similar weakness: each station's sensitivity is known only to about 10 %, and
// the LMT's much worse. Here the unknown gains are not solved for; they are averaged over
// (marginalised). In the limit of completely unknown gains that is the same as using closure
// amplitudes only, and with a stated uncertainty it also keeps what the calibration does know.
//
// So the fit never needs a corrected phase. It asks: which image, seen through these telescopes,
// gives these closure phases and these amplitudes? Many images do, because the coverage is so thin;
// a regularizer picks a smooth, compact one among them. The settings in DEFAULTS were chosen on
// invented test objects (tools/eht-test-objects.mjs). The published image is never used; the size of
// those objects, the assumed 0.6 Jy and the error sizes come from the EHT's papers. Known limit: an
// invented ring 60 µas across comes back too small and partly filled; 30 and 42 µas come back right.
//
// Row layout of data.vis (written by tools/eht-scan-average.py):
//   [scan, night, band, station1, station2, u, v, re, im, sigma]   u,v in Gλ; re, im, sigma in Jy

const UAS = Math.PI / 180 / 3600 / 1e6;   // one microarcsecond in radians

export const DEFAULTS = {
	n: 48,             // image side in pixels
	pixel: 2.5,        // µas per pixel, so the field is 120 µas wide
	flux: 0.6,         // Jy in the compact source: assumed, from the EHT's papers, not measured here
	startFwhm: 50,     // µas; the fit starts from a plain round Gaussian, which is also the entropy prior
	tsv: 0.3, mem: 0.3,      // weights of the two regularizers, see regularize()
	gainSigma: 0.2,    // assumed amplitude uncertainty per station (natural log)
	lmtSigma: 0.4,     // the same for the LMT, whose pointing was unreliable in 2017
	rounds: 3, evals: 120,   // restarts from a blurred copy, and gradient evaluations per round
};

// gaussianImage — a round Gaussian of the given full width (µas) with total brightness `flux`.
export function gaussianImage(n, pixel, fwhm, flux) {
	const out = new Float64Array(n * n), s = fwhm / 2.3548 / pixel, mid = (n - 1) / 2;
	let sum = 0;
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
		const w = Math.exp(-((r - mid) ** 2 + (c - mid) ** 2) / (2 * s * s)) + 1e-6;
		out[r * n + c] = w; sum += w;
	}
	for (let i = 0; i < out.length; i++) out[i] *= flux / sum;
	return out;
}

// makeTransform — the van Cittert–Zernike sum for a list of exact (u,v) points, both ways.
//   forward(img) → the complex visibility of the image at every point
//   adjoint(wr, wi) → for each pixel, Re Σ w·e, which is what the gradient needs
// Column 0 is east and row 0 is north, as on every sky picture, and the exponent is +2πi, the
// convention of the EHT release (checked against eht-imaging's ftmatrix). There is no grid and no
// rounding of (u,v): the points are few enough to sum directly.
export function makeTransform(us, vs, n, pixel) {
	const K = us.length, mid = (n - 1) / 2, step = pixel * UAS * 1e9 * 2 * Math.PI;
	const xr = new Float64Array(K * n), xi = new Float64Array(K * n), yr = new Float64Array(K * n), yi = new Float64Array(K * n);
	for (let k = 0; k < K; k++) for (let i = 0; i < n; i++) {
		const px = us[k] * (mid - i) * step, py = vs[k] * (mid - i) * step;
		xr[k * n + i] = Math.cos(px); xi[k * n + i] = Math.sin(px); yr[k * n + i] = Math.cos(py); yi[k * n + i] = Math.sin(py);
	}
	const forward = (img) => {
		const re = new Float64Array(K), im = new Float64Array(K);
		for (let k = 0; k < K; k++) {
			const o = k * n; let sr = 0, si = 0;
			for (let r = 0; r < n; r++) {
				let a = 0, b = 0; const q = r * n;
				for (let c = 0; c < n; c++) { const p = img[q + c]; a += p * xr[o + c]; b += p * xi[o + c]; }
				sr += a * yr[o + r] - b * yi[o + r]; si += a * yi[o + r] + b * yr[o + r];
			}
			re[k] = sr; im[k] = si;
		}
		return { re, im };
	};
	const adjoint = (wr, wi) => {
		const out = new Float64Array(n * n);
		for (let k = 0; k < K; k++) {
			const o = k * n;
			for (let r = 0; r < n; r++) {
				const a = wr[k] * yr[o + r] - wi[k] * yi[o + r], b = wr[k] * yi[o + r] + wi[k] * yr[o + r], q = r * n;
				for (let c = 0; c < n; c++) out[q + c] += a * xr[o + c] - b * xi[o + c];
			}
		}
		return out;
	};
	return { forward, adjoint };
}

// invert — inverse of a small symmetric positive matrix (at most 21×21: seven stations make 21
// pairs), by Gauss–Jordan elimination. m is an array of rows; it is not changed.
export function invert(m) {
	const s = m.length, a = m.map((row, i) => [...row, ...row.map((_, j) => (i === j ? 1 : 0))]);
	for (let i = 0; i < s; i++) {
		const p = a[i][i];
		if (!(Math.abs(p) > 1e-300)) throw new Error('invert: matrix is singular');
		for (let j = 0; j < 2 * s; j++) a[i][j] /= p;
		for (let r = 0; r < s; r++) if (r !== i && a[r][i] !== 0) { const f = a[r][i]; for (let j = 0; j < 2 * s; j++) a[r][j] -= f * a[i][j]; }
	}
	return a.map((row) => row.slice(s));
}

// buildClosures — turn the scan averages into what the fit uses.
// Returns { us, vs, triangles, blocks, nPhase, nAmp }:
//   triangles : [k1, s1, k2, s2, k3, s3, phase, weight]; k = row, s = ±1 for the direction of travel
//   blocks    : one per scan, { ks, logAmp, inv }; inv is the inverse covariance with the gains averaged out
export function buildClosures(data, opt) {
	const lmt = data.stations.indexOf('LM');
	// Pairs on the same mountain (ALMA–APEX, JCMT–SMA) see the whole galaxy core, about twice the
	// brightness of the compact source, and nothing of its shape. They are left out.
	const rows = data.vis.filter((v) => Math.hypot(v[5], v[6]) > 0.1 && (opt.nights ? opt.nights.includes(v[1]) : true)
		&& Math.hypot(v[7], v[8]) > 1.5 * v[9]);
	const us = rows.map((v) => v[5]), vs = rows.map((v) => v[6]);
	const scans = new Map();
	rows.forEach((v, k) => { if (!scans.has(v[0])) scans.set(v[0], []); scans.get(v[0]).push(k); });
	const triangles = [], blocks = [];
	let nPhase = 0, nAmp = 0;
	for (const ks of scans.values()) {
		// closure phases on every triangle of this scan
		const at = new Map(), st = new Set();
		for (const k of ks) { const a = rows[k][3], b = rows[k][4]; at.set(a * 10 + b, [k, 1]); at.set(b * 10 + a, [k, -1]); st.add(a); st.add(b); }
		const S = [...st].sort((p, q) => p - q), found = [];
		for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length; j++) for (let l = j + 1; l < S.length; l++) {
			const sides = [at.get(S[i] * 10 + S[j]), at.get(S[j] * 10 + S[l]), at.get(S[l] * 10 + S[i])];
			if (sides.some((s) => !s)) continue;
			let ph = 0, va = 0.035 ** 2;   // 2° of error that does not close, the size the EHT found (Paper III)
			for (const [k, s] of sides) { const v = rows[k]; ph += s * Math.atan2(v[8], v[7]); va += v[9] ** 2 / (v[7] ** 2 + v[8] ** 2); }
			found.push([...sides.flat(), ph, 1 / va]);
		}
		// n stations give n(n−1)(n−2)/6 triangles but only (n−1)(n−2)/2 independent ones: share the weight
		const indep = Math.min(found.length, (S.length - 1) * (S.length - 2) / 2);
		for (const t of found) { t[7] *= indep / found.length; triangles.push(t); }
		nPhase += indep;
		// log amplitudes, gains averaged out
		const use = ks.filter((k) => Math.hypot(rows[k][7], rows[k][8]) > 3 * rows[k][9]);
		if (!use.length) continue;
		const g2 = (s) => (s === lmt ? opt.lmtSigma : opt.gainSigma) ** 2;
		const logAmp = [], cov = use.map((k, i) => {
			const v = rows[k], amp2 = v[7] ** 2 + v[8] ** 2 - v[9] ** 2;   // noise always adds to an amplitude; take it off
			logAmp.push(0.5 * Math.log(amp2));
			return use.map((q, j) => {
				let c = i === j ? v[9] ** 2 / amp2 + 0.02 ** 2 : 0;
				for (const s of [v[3], v[4]]) if (s === rows[q][3] || s === rows[q][4]) c += g2(s);
				return c;
			});
		});
		blocks.push({ ks: use, logAmp, inv: invert(cov) }); nAmp += use.length;
	}
	return { us, vs, triangles, blocks, nPhase, nAmp };
}

// dataTerm — how badly an image with model visibilities (re, im) misses the data.
// Returns the reduced chi-squares of the phases and of the amplitudes, and wr, wi: the weights
// that adjoint() turns into the gradient of their sum.
export function dataTerm(cl, re, im) {
	const K = re.length, dA = new Float64Array(K), dP = new Float64Array(K);
	const p2 = new Float64Array(K), arg = new Float64Array(K);
	for (let k = 0; k < K; k++) { p2[k] = Math.max(1e-14, re[k] ** 2 + im[k] ** 2); arg[k] = Math.atan2(im[k], re[k]); }
	let phase = 0, amp = 0;
	for (const [k1, s1, k2, s2, k3, s3, ph, w] of cl.triangles) {
		const d = s1 * arg[k1] + s2 * arg[k2] + s3 * arg[k3] - ph;
		phase += 2 * w * (1 - Math.cos(d));            // = w·d² for small d, and blind to whole turns
		const g = 2 * w * Math.sin(d) / cl.nPhase; dP[k1] += s1 * g; dP[k2] += s2 * g; dP[k3] += s3 * g;
	}
	for (const { ks, logAmp, inv } of cl.blocks) {
		const d = ks.map((k, i) => 0.5 * Math.log(p2[k]) - logAmp[i]);
		for (let i = 0; i < ks.length; i++) {
			let s = 0; for (let j = 0; j < ks.length; j++) s += inv[i][j] * d[j];
			amp += s * d[i]; dA[ks[i]] += 2 * s / cl.nAmp;
		}
	}
	const wr = new Float64Array(K), wi = new Float64Array(K);   // (dA − i·dP)·conj(M)/|M|²
	for (let k = 0; k < K; k++) { wr[k] = (dA[k] * re[k] - dP[k] * im[k]) / p2[k]; wi[k] = (-dA[k] * im[k] - dP[k] * re[k]) / p2[k]; }
	return { phase: phase / cl.nPhase, amp: amp / cl.nAmp, wr, wi };
}

// regularize — the taste that chooses among all the images the data allow. Adds its gradient to
// `grad` and returns its value. Neither part knows about rings.
//   tsv: squared differences between neighbours ("total squared variation"), prefers smooth;
//   mem: relative entropy ("maximum entropy"), prefers to stay near the starting Gaussian.
function regularize(img, prior, opt, grad) {
	const n = opt.n, F = opt.flux, mean = F / 200;   // a scale only: 200 pixels sharing the light
	const kS = opt.tsv / (200 * mean * mean);
	let val = 0, sum = 0;
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
		const i = r * n + c, dx = c + 1 < n ? img[i + 1] - img[i] : 0, dy = r + 1 < n ? img[i + n] - img[i] : 0;
		val += kS * (dx * dx + dy * dy); grad[i] -= 2 * kS * (dx + dy);
		if (c + 1 < n) grad[i + 1] += 2 * kS * dx;
		if (r + 1 < n) grad[i + n] += 2 * kS * dy;
	}
	for (let i = 0; i < img.length; i++) {
		const l = Math.log(img[i] / prior[i]);
		val += opt.mem / F * (img[i] * l - img[i] + prior[i]); grad[i] += opt.mem / F * l; sum += img[i];
	}
	const off = (sum - F) / (0.1 * F);                 // total brightness, held to about 10 %
	val += off * off; for (let i = 0; i < grad.length; i++) grad[i] += 2 * off / (0.1 * F);
	return val;
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// lbfgs — minimise fun(x) → { f, g } by L-BFGS with step halving. A generator: it yields after every
// accepted step, so the page can draw the image while it forms. maxEval bounds the work.
export function* lbfgs(fun, x0, maxEval, memory = 10) {
	let x = x0, cur = fun(x), evals = 1; const S = [], Y = [];
	while (evals < maxEval) {
		const q = Float64Array.from(cur.g), al = [];
		for (let i = S.length - 1; i >= 0; i--) { al[i] = dot(S[i], q) / dot(S[i], Y[i]); for (let j = 0; j < q.length; j++) q[j] -= al[i] * Y[i][j]; }
		const last = S.length - 1, sc = last >= 0 ? dot(S[last], Y[last]) / dot(Y[last], Y[last]) : 0.3 / Math.max(1e-12, Math.max(...cur.g.map(Math.abs)));
		for (let j = 0; j < q.length; j++) q[j] *= sc;
		for (let i = 0; i < S.length; i++) { const be = dot(Y[i], q) / dot(S[i], Y[i]); for (let j = 0; j < q.length; j++) q[j] += (al[i] - be) * S[i][j]; }
		const slope = -dot(q, cur.g);
		let t = 1, next = null, xn = null;
		for (let tries = 0; tries < 12 && evals < maxEval; tries++, t /= 2) {
			const tt = t; xn = x.map((v, j) => v - Math.max(-1.5, Math.min(1.5, tt * q[j])));   // at most ×4.5 per pixel and step
			next = fun(xn); evals++;
			if (next.f <= cur.f + 1e-4 * t * slope) break;
			next = null;
		}
		if (!next) return x;
		const s = xn.map((v, j) => v - x[j]), y = next.g.map((v, j) => v - cur.g[j]);
		if (dot(s, y) > 1e-14) { S.push(s); Y.push(y); if (S.length > memory) { S.shift(); Y.shift(); } }
		x = xn; cur = next;
		yield { x, evals, info: next.info };
	}
	return x;
}

// blurImage — Gaussian blur of the given full width in µas; brightness beyond the edge counts as zero.
export function blurImage(img, n, pixel, fwhm) {
	const s = fwhm / 2.3548 / pixel, R = Math.ceil(3.5 * s), ker = [];
	for (let i = -R; i <= R; i++) ker.push(Math.exp(-i * i / (2 * s * s)));
	const sum = ker.reduce((a, b) => a + b, 0), t = new Float64Array(n * n), out = new Float64Array(n * n);
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) { let a = 0; for (let i = -R; i <= R; i++) if (c + i >= 0 && c + i < n) a += img[r * n + c + i] * ker[i + R]; t[r * n + c] = a / sum; }
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) { let a = 0; for (let i = -R; i <= R; i++) if (r + i >= 0 && r + i < n) a += t[(r + i) * n + c] * ker[i + R]; out[r * n + c] = a / sum; }
	return out;
}

// imageFromClosures — the whole reconstruction, as a generator of progress frames
// { image, progress (0..1), phase, amp }; the last two are the reduced chi-squares of that image.
// The unknown is the logarithm of each pixel, so brightness can never go negative.
export function* imageFromClosures(data, options = {}) {
	const opt = { ...DEFAULTS, ...options }, { n, pixel } = opt;
	const cl = buildClosures(data, opt), tr = makeTransform(cl.us, cl.vs, n, pixel);
	const prior = gaussianImage(n, pixel, opt.startFwhm, opt.flux);
	const fun = (x) => {
		const img = x.map(Math.exp), m = tr.forward(img), d = dataTerm(cl, m.re, m.im), g = tr.adjoint(d.wr, d.wi);
		const f = d.phase + d.amp + regularize(img, prior, opt, g);
		for (let i = 0; i < g.length; i++) g[i] *= img[i];   // chain rule for the logarithm
		return { f, g, info: { phase: d.phase, amp: d.amp } };
	};
	let x = prior.map(Math.log);
	for (let round = 0; round < opt.rounds; round++) {
		// Start again from a blurred copy: it keeps what was found and shakes the fit out of a corner.
		if (round > 0) x = blurImage(x.map(Math.exp), n, pixel, 15).map((v) => Math.log(v + 1e-7 * opt.flux));
		for (const it of lbfgs(fun, x, opt.evals)) {
			x = it.x;
			yield { image: x.map(Math.exp), progress: (round + it.evals / opt.evals) / opt.rounds, ...it.info };
		}
	}
}

// alignTo — shift `img` by whole pixels (up to ±8) to overlap `ref` best. Closure phases do not know
// where the source sits, so each night's image may land a little off the others.
export function alignTo(ref, img, n) {
	const shifted = (dy, dx) => {
		const out = new Float64Array(n * n);
		for (let r = Math.max(0, -dy); r < Math.min(n, n - dy); r++) for (let c = Math.max(0, -dx); c < Math.min(n, n - dx); c++) out[r * n + c] = img[(r + dy) * n + c + dx];
		return out;
	};
	let best = -Infinity, out = img;
	for (let dy = -8; dy <= 8; dy++) for (let dx = -8; dx <= 8; dx++) { const s = shifted(dy, dx), v = dot(ref, s); if (v > best) { best = v; out = s; } }
	return out;
}

// imageNights — one independent reconstruction per night, all advanced in step, and their average.
// Fitting the four nights as one image works badly: the reduced chi-square of its closure phases is
// about 2.8, against about 0.9 for a night alone. That is
// consistent with M87* changing during the week.
// Yields { progress, phase, amp, average }: mean reduced chi-squares of the nights, and a function that
// lines the nights up and averages them. It is a function because only drawn frames need the work.
export function* imageNights(data, options = {}) {
	const { n } = { ...DEFAULTS, ...options };
	const runs = data.nights.map((_, i) => ({ it: imageFromClosures(data, { ...options, nights: [i] }), last: null, done: false }));
	while (runs.some((r) => !r.done)) {
		for (const r of runs) { if (r.done) continue; const s = r.it.next(); if (s.done) r.done = true; else r.last = s.value; }
		const last = runs.map((r) => r.last), mean = (key) => last.reduce((s, l) => s + l[key], 0) / last.length;
		const average = () => {
			const image = new Float64Array(n * n);
			for (const l of last) { const im = alignTo(last[0].image, l.image, n); for (let i = 0; i < image.length; i++) image[i] += im[i] / last.length; }
			return image;
		};
		yield { progress: runs.every((r) => r.done) ? 1 : Math.min(...last.map((l) => l.progress)), phase: mean('phase'), amp: mean('amp'), average };
	}
}

// centred — cut an m×m window out of the n×n image so that everything brighter than 40 % of the peak
// sits in its middle. Only for display: the data say nothing about the position (see alignTo).
export function centred(img, n, m) {
	let peak = 0, r0 = n, r1 = 0, c0 = n, c1 = 0;
	for (const v of img) if (v > peak) peak = v;
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (img[r * n + c] > 0.4 * peak) { r0 = Math.min(r0, r); r1 = Math.max(r1, r); c0 = Math.min(c0, c); c1 = Math.max(c1, c); }
	const top = Math.round((r0 + r1 - m + 1) / 2), left = Math.round((c0 + c1 - m + 1) / 2), out = new Float64Array(m * m);
	for (let r = 0; r < m; r++) for (let c = 0; c < m; c++) { const q = r + top, p = c + left; if (q >= 0 && q < n && p >= 0 && p < n) out[r * m + c] = img[q * n + p]; }
	return out;
}
