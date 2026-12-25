// eht-test-objects.mjs — is the closure imaging honest? Invented skies, seen through the real EHT
// telescopes: the same scans, the same (u,v), the same noise, a random phase for every station and
// scan, and wrong amplitudes (10 %; the LMT 30 % and mostly too low). Used by
// tests/aperture-closure.test.js; the page's "Data" buttons use the same skies, from src/skies.js.
import { imageNights, blurImage } from '../src/aperture-synthesis/src/closure.js';
import { SKIES, observe } from '../src/aperture-synthesis/src/skies.js';
export { SKIES, observe, blurImage };

// run — drive the generator to its end; returns the last frame.
export function run(data, options) { let last = null; for (const f of imageNights(data, options)) last = f; return { ...last, image: last.average() }; }

// likeness — best normalised correlation of two images over shifts up to ±12 px. Closure phases
// cannot tell where on the sky the source is, so a shifted copy is a perfect answer.
export function likeness(a, b, n) {
	let best = -1; const mean = (x) => x.reduce((s, v) => s + v, 0) / x.length, ma = mean(a), mb = mean(b);
	const sa = Math.sqrt(a.reduce((s, v) => s + (v - ma) ** 2, 0)), sb = Math.sqrt(b.reduce((s, v) => s + (v - mb) ** 2, 0));
	for (let dy = -12; dy <= 12; dy++) for (let dx = -12; dx <= 12; dx++) {
		let s = 0;
		for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
			const q = r + dy, p = c + dx, v = q >= 0 && q < n && p >= 0 && p < n ? b[q * n + p] : 0;
			s += (a[r * n + c] - ma) * (v - mb);
		}
		best = Math.max(best, s / (sa * sb));
	}
	return best;
}

// measureRing — find the centre from which the brightest radius is most even, then read off:
// diameter (peak radius ×2), width (full width at half maximum), hole (mean brightness within 5 µas of the
// centre ÷ mean on the ring) and angle (direction of the bright side, degrees from north through east).
export function measureRing(img, n, pixel) {
	const at = (y, x) => { const r = Math.floor(y), c = Math.floor(x); if (r < 0 || c < 0 || r + 1 >= n || c + 1 >= n) return 0; const f = y - r, g = x - c, i = r * n + c;
		return (1 - f) * ((1 - g) * img[i] + g * img[i + 1]) + f * ((1 - g) * img[i + n] + g * img[i + n + 1]); };
	const A = 72, radii = []; for (let r = 0; r <= 50; r += 0.5) radii.push(r);
	const profile = (cy, cx, a) => radii.map((r) => at(cy - r / pixel * Math.cos(a), cx - r / pixel * Math.sin(a)));
	let best = null;
	const mid = (n - 1) / 2;
	for (let cy = mid - 8; cy <= mid + 8; cy += 0.5) for (let cx = mid - 8; cx <= mid + 8; cx += 0.5) {
		const pk = []; for (let k = 0; k < A; k += 3) { const p = profile(cy, cx, 2 * Math.PI * k / A); let m = 16; for (let i = 16; i < p.length; i++) if (p[i] > p[m]) m = i; pk.push(radii[m]); }
		if (pk.filter((v) => v === 8).length > 4) continue;   // peaks at the inner limit: this centre is on a blob, not in a ring
		const m = pk.reduce((s, v) => s + v, 0) / pk.length, sd = Math.sqrt(pk.reduce((s, v) => s + (v - m) ** 2, 0) / pk.length);
		if (!best || sd / m < best.q) best = { q: sd / m, cy, cx, r: m };
	}
	if (!best) return null;   // no ring to measure
	let hole = 0, k5 = 0, ring = 0, wid = 0, sr = 0, sx = 0;
	for (let k = 0; k < A; k++) {
		const a = 2 * Math.PI * k / A, p = profile(best.cy, best.cx, a); let m = 16; for (let i = 16; i < p.length; i++) if (p[i] > p[m]) m = i;
		for (let i = 0; i <= 10; i++) { hole += p[i] * radii[i]; k5 += radii[i]; }
		ring += p[m] / A; sr += p[m] * Math.cos(a); sx += p[m] * Math.sin(a);
		let lo = m, hi = m; while (lo > 0 && p[lo] > p[m] / 2) lo--; while (hi < p.length - 1 && p[hi] > p[m] / 2) hi++; wid += (hi - lo) / 2 / A;
	}
	return { diameter: 2 * best.r, width: wid, hole: hole / k5 / ring, angle: (Math.atan2(sx, sr) * 180 / Math.PI + 360) % 360, contrast: 2 * Math.hypot(sr, sx) / A / ring, uneven: best.q };
}
