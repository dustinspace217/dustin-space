// skies.js — invented skies for checking the closure imaging, and a stand-in EHT to observe them.
import { makeTransform } from './closure.js';

const box = (x, y, w) => Math.exp(-(x * x + y * y) / (2 * w * w));

// Each sky gives the brightness at (x, y): µas from the centre, x to the EAST, y to the NORTH.
export const SKIES = {
	ring: (x, y) => { const d = (Math.hypot(x, y) - 21) / 4; return Math.exp(-d * d / 2); },
	disk: (x, y) => 1 / (1 + Math.exp((Math.hypot(x, y) - 28) / 1.5)),
	double: (x, y) => box(x - 14, y - 12, 6) + 0.6 * box(x + 14, y + 12, 6),
	// bright side to the north-west, where M87*'s is not
	crescent: (x, y) => { const h = Math.hypot(x, y), d = (h - 21) / 4; return Math.exp(-d * d / 2) * (1 + 0.8 * (y - x) / (Math.SQRT2 * Math.max(h, 1e-9))); },
	point: (x, y) => box(x, y, 3),
	ring30: (x, y) => { const d = (Math.hypot(x, y) - 15) / 4; return Math.exp(-d * d / 2); },
	// brighter in the south; its size puts the first gap in its signal where a 42 µas ring has one
	disk67: (x, y) => { const h = Math.hypot(x, y); return h > 50 ? 0 : (1 - 0.3 * y / 33.5) / (1 + Math.exp((h - 33.5) / 1.5)); },
};

// drawSky — a sky as an n×n image with total brightness `flux`; column 0 east, row 0 north.
export function drawSky(sky, n, pixel, flux) {
	const img = new Float64Array(n * n), mid = (n - 1) / 2; let sum = 0;
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) sum += img[r * n + c] = sky((mid - c) * pixel, (mid - r) * pixel);
	return img.map((v) => v * flux / sum);
}

// observe — what the EHT would have recorded of `sky`: `data` with the measured numbers replaced.
// The (u,v), the scans and the noise levels are the real ones. The station errors are invented: any
// phase at all, and amplitudes off by 10 % (the LMT by 30 %, and on average 20 % too low).
export function observe(data, sky, seed = 1, flux = 0.6) {
	let s = seed | 0;
	const rnd = () => { s = s + 0x6d2b79f5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
	const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
	const n = 128, pixel = 1, m = makeTransform(data.vis.map((v) => v[5]), data.vis.map((v) => v[6]), n, pixel).forward(drawSky(sky, n, pixel, flux));
	const lmt = data.stations.indexOf('LM'), errors = new Map();
	const errorOf = (scan, st) => { const key = scan * 10 + st; if (!errors.has(key)) errors.set(key, [Math.exp(st === lmt ? 0.3 * gauss() - 0.2 : 0.1 * gauss()), 2 * Math.PI * rnd()]); return errors.get(key); };
	const vis = data.vis.map((v, k) => {
		const [ga, pa] = errorOf(v[0], v[3]), [gb, pb] = errorOf(v[0], v[4]), g = ga * gb, co = Math.cos(pa - pb), si = Math.sin(pa - pb);
		return [...v.slice(0, 7), g * (m.re[k] * co - m.im[k] * si) + v[9] * gauss(), g * (m.re[k] * si + m.im[k] * co) + v[9] * gauss(), v[9]];
	});
	return { ...data, vis };
}
