// aperture-closure.test.js — the black-hole reconstruction of src/aperture-synthesis/src/closure.js.
// The claims a visitor relies on: station errors do not move the picture, the gradient is right, and
// invented skies come back as what they are (above all: a disk does not come back as a ring).
const test = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const data = JSON.parse(readFileSync(path.join(__dirname, '../src/aperture-synthesis/data/eht-m87-scans.json'), 'utf8'));
const load = async () => ({ ...await import('../src/aperture-synthesis/src/closure.js'), ...await import('../src/aperture-synthesis/src/skies.js'), ...await import('../tools/eht-test-objects.mjs') });

test('the data file holds the release: 7 stations, 4 nights, 2 bands kept apart', () => {
	assert.strictEqual(data.stations.length, 7);
	assert.strictEqual(data.nights.length, 4);
	assert.strictEqual(data.nVisibilities, 51119);
	const bands = new Map();
	for (const v of data.vis) { if (!bands.has(v[0])) bands.set(v[0], v[2]); assert.strictEqual(bands.get(v[0]), v[2], 'one scan mixes two bands'); }
	assert.deepStrictEqual([...new Set(bands.values())].sort(), [0, 1]);
});

test('closure phases ignore station phase errors', async () => {
	const m = await load(), opt = m.DEFAULTS;
	const turned = { ...data, vis: data.vis.map((v) => { const p = Math.sin(v[0] * 7 + v[3] * 3) * 3 - Math.sin(v[0] * 7 + v[4] * 3) * 3, c = Math.cos(p), s = Math.sin(p); return [...v.slice(0, 7), v[7] * c - v[8] * s, v[7] * s + v[8] * c, v[9]]; }) };
	const a = m.buildClosures(data, opt), b = m.buildClosures(turned, opt);
	assert.ok(a.triangles.length > 500);
	assert.strictEqual(a.triangles.length, b.triangles.length);
	a.triangles.forEach((t, i) => assert.ok(Math.abs(Math.sin((t[6] - b.triangles[i][6]) / 2)) < 1e-9));
});

test('the gradient of the data term matches a numerical derivative', async () => {
	const m = await load(), n = 16, px = 6, cl = m.buildClosures(data, { ...m.DEFAULTS, nights: [3] }), tr = m.makeTransform(cl.us, cl.vs, n, px);
	const img = m.drawSky(m.SKIES.crescent, n, px, 0.6).map((v) => v + 1e-4);
	const value = (im) => { const v = tr.forward(im), d = m.dataTerm(cl, v.re, v.im); return d.phase + d.amp; };
	const v = tr.forward(img), d = m.dataTerm(cl, v.re, v.im), g = tr.adjoint(d.wr, d.wi);
	for (const i of [40, 100, 119, 136, 200]) {
		const h = 1e-7, up = Float64Array.from(img), dn = Float64Array.from(img); up[i] += h; dn[i] -= h;
		const num = (value(up) - value(dn)) / (2 * h);
		assert.ok(Math.abs(num - g[i]) < 1e-3 * Math.abs(num) + 1e-3, `pixel ${i}: ${num} against ${g[i]}`);
	}
});

test('invented skies come back as themselves, and only rings as rings', async () => {
	const m = await load(), { n, pixel, flux } = m.DEFAULTS;
	const middle = {};
	for (const kind of ['ring', 'disk', 'double', 'crescent']) {
		const got = m.blurImage(m.run(m.observe(data, m.SKIES[kind], 3)).image, n, pixel, 15);
		const like = Object.fromEntries(['ring', 'disk', 'double', 'crescent'].map((k) => [k, m.likeness(m.blurImage(m.drawSky(m.SKIES[k], n, pixel, flux), n, pixel, 15), got, n)]));
		assert.ok(like[kind] > 0.96, `${kind}: likeness ${like[kind]}`);
		for (const other of Object.keys(like)) assert.ok(like[kind] >= like[other], `${kind} looks more like ${other}`);
		middle[kind] = m.measureRing(got, n, pixel);
	}
	// The two most tempting mistakes: a disk whose first null lies where a 42 µas ring has it, and a
	// smaller ring that a method biased towards 42 µas would enlarge.
	const seen = (kind) => { const got = m.blurImage(m.run(m.observe(data, m.SKIES[kind], 1)).image, n, pixel, 15), truth = m.blurImage(m.drawSky(m.SKIES[kind], n, pixel, flux), n, pixel, 15); return { like: m.likeness(truth, got, n), got: m.measureRing(got, n, pixel), truth: m.measureRing(truth, n, pixel) }; };
	const disk = seen('disk67'), small = seen('ring30');
	assert.ok(disk.like > 0.97 && (!disk.got || disk.got.hole > 0.75), `67 µas disk: ${disk.like}, middle ${disk.got?.hole}`);
	assert.ok(small.like > 0.95 && Math.abs(small.got.diameter - small.truth.diameter) < 2, `30 µas ring: ${small.like}, ${small.got?.diameter} against ${small.truth.diameter}`);
	assert.ok(middle.ring.hole < 0.45, `the ring's middle is not dark: ${middle.ring.hole}`);
	assert.ok(!middle.disk || middle.disk.hole > 0.75, `a hole was drawn into the disk: ${middle.disk?.hole}`);
});

test('real data: every night is explained to within the noise, and the picture is a south-bright ring', async () => {
	const m = await load(), { n, pixel } = m.DEFAULTS, f = m.run(data), r = m.measureRing(m.blurImage(f.image, n, pixel, 15), n, pixel);
	assert.ok(f.phase < 1.3 && f.amp < 1.3, `reduced chi-squares ${f.phase} and ${f.amp}`);
	assert.ok(r && r.diameter > 36 && r.diameter < 46, `diameter ${r?.diameter}`);
	assert.ok(r.hole < 0.5, `hole ${r.hole}`);
	assert.ok(r.angle > 90 && r.angle < 270, `bright side at ${r.angle} degrees`);
});
