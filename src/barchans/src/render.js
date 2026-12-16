/* render.js — draw a sand height grid as a lit, top-down desert.
 *
 * Pure drawing: takes heights, returns pixels. No simulation here, so the tests can stay
 * on the model and this file stays small. Light comes from the upper left and a little
 * above, like late afternoon sun, so a dune's downwind face (on the right) falls into
 * shade and its shape reads at a glance.
 */

// Colours: bare desert floor, shaded sand, lit sand. Chosen to sit on the page's dark
// background without glowing; the lit colour is the page's accent.
const FLOOR = [46, 36, 33];
const SHADE = [92, 58, 48];
const LIT = [231, 169, 137];
// Outline at the 0.3-cell contour: drawn on cells above 0.3 that border a cell at or below
// 0.3. SHADE on FLOOR is only 1.5:1, so the shaded downwind side of a dune (where horns
// would be) nearly vanished; this edge colour is 4.7:1 on FLOOR (WCAG 1.4.11; QA AX-4).
// The contour is closed around every dune; thin scraps below 0.3 are not outlined.
const EDGE_LEVEL = 0.3;
const EDGE = [185, 132, 104];
// Light direction (x right, y down, z up), normalised once.
const LIGHT = normalise([-0.55, -0.45, 0.7]);

function normalise(v) {
	const n = Math.hypot(v[0], v[1], v[2]);
	return [v[0] / n, v[1] / n, v[2] / n];
}

/**
 * makePainter(canvas, width, rows) -> painter
 * Owns an offscreen canvas the size of the grid (one pixel per cell); paint() fills it
 * and draws it scaled up onto `canvas` with smoothing, so cells blend instead of showing
 * as squares. Returns { paint(h, heightScale, floor) , resize() }.
 *   h — heights (Float64Array or Int32Array), y*width + x
 *   heightScale — multiply h by this to get height in cell lengths (Werner slabs: 1/3)
 *   floor — below this height (in cells) a cell is drawn as bare floor
 */
export function makePainter(canvas, width, rows) {
	const off = document.createElement("canvas");
	off.width = width;
	off.height = rows;
	const offCtx = off.getContext("2d");
	const img = offCtx.createImageData(width, rows);
	const ctx = canvas.getContext("2d");

	function resize() {
		// Match the backing store to the displayed size (and pixel density) so the
		// scaled-up grid stays sharp on any screen.
		const r = canvas.getBoundingClientRect();
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		const w = Math.max(1, Math.round(r.width * dpr));
		const hgt = Math.max(1, Math.round(r.height * dpr));
		if (canvas.width !== w || canvas.height !== hgt) {
			canvas.width = w;
			canvas.height = hgt;
		}
	}

	function paint(h, heightScale, floor) {
		const data = img.data;
		for (let y = 0; y < rows; y++) {
			const yu = y > 0 ? y - 1 : rows - 1;
			const yd = y < rows - 1 ? y + 1 : 0;
			for (let x = 0; x < width; x++) {
				const i = y * width + x;
				const v = h[i] * heightScale;
				const o = i * 4;
				if (v <= floor) {
					data[o] = FLOOR[0]; data[o + 1] = FLOOR[1]; data[o + 2] = FLOOR[2]; data[o + 3] = 255;
					continue;
				}
				// Surface normal from central differences (one-sided at the open x edges).
				const xl = x > 0 ? x - 1 : x;
				const xr = x < width - 1 ? x + 1 : x;
				const gx = ((h[y * width + xr] - h[y * width + xl]) * heightScale) / (xr - xl || 1);
				const gy = ((h[yd * width + x] - h[yu * width + x]) * heightScale) / 2;
				// Lambert shading: dot(normal, light), the normal being (-gx, -gy, 1)
				// scaled to unit length. Inlined (no array per cell: this runs ~100k
				// times a frame).
				const inv = 1 / Math.sqrt(gx * gx + gy * gy + 1);
				let lum = (-gx * LIGHT[0] - gy * LIGHT[1] + LIGHT[2]) * inv;
				lum = Math.max(0, Math.min(1, (lum - 0.25) / 0.75));
				// A cell above the contour with a neighbour at or below it is on the outline.
				// (QA FR-6: the first version tested neighbours against the floor, which left
				// gaps wherever the faded margin sat between the floor and 0.3.)
				const edge = v > EDGE_LEVEL && (h[y * width + xl] * heightScale <= EDGE_LEVEL
					|| h[y * width + xr] * heightScale <= EDGE_LEVEL || h[yu * width + x] * heightScale <= EDGE_LEVEL
					|| h[yd * width + x] * heightScale <= EDGE_LEVEL);
				if (edge) {
					data[o] = EDGE[0]; data[o + 1] = EDGE[1]; data[o + 2] = EDGE[2]; data[o + 3] = 255;
					continue;
				}
				// Thin sand fades into the floor so edges are soft, not cut-out.
				const body = Math.min(1, v / 0.6);
				for (let c = 0; c < 3; c++) {
					const sand = SHADE[c] + (LIT[c] - SHADE[c]) * lum;
					data[o + c] = FLOOR[c] + (sand - FLOOR[c]) * body;
				}
				data[o + 3] = 255;
			}
		}
		offCtx.putImageData(img, 0, 0);
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
	}

	return { paint, resize };
}
