/**
 * tests/images.test.js — the pictures the ingest tool makes have the right colours.
 * Runs the real vips; skipped where it isn't installed, as on GitHub.
 */

'use strict';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const fs       = require('node:fs');
const os       = require('node:os');
const path     = require('node:path');
const { spawnSync } = require('node:child_process');

const images = require('../ingest/lib/images');

const vips = (...args) => {
	const { status, stdout, stderr } = spawnSync('vips', args, { encoding: 'utf8', timeout: 30000 });
	assert.equal(status, 0, stderr);
	return stdout;
};
const skip = spawnSync('vips', ['--version']).status === 0 ? false : 'vips is not installed';

test('ingest pictures: a wide-colour export and a plain one come out in the same colours', { skip }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-colours-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const at = name => path.join(dir, name);
	// One flat colour, as an untagged file, as a usual sRGB JPG and as a 16-bit Display P3 TIF.
	const colour = [200, 90, 40];
	fs.writeFileSync(at('flat.ppm'), Buffer.concat([Buffer.from('P6 300 200 255\n'), Buffer.alloc(300 * 200 * 3, Buffer.from(colour))]));
	vips('copy', at('flat.ppm'), at('plain.tif'));
	vips('icc_transform', at('flat.ppm'), at('usual.jpg'), 'srgb', '--input-profile', 'srgb');
	vips('icc_transform', at('flat.ppm'), at('wide.tif'), 'p3', '--input-profile', 'srgb', '--depth', '16');
	const pixel = file => vips('getpoint', file, '100', '100').trim().split(/\s+/).map(Number);
	const near = (file, what) => pixel(file).slice(0, 3).forEach((value, i) => assert.ok(Math.abs(value - colour[i]) <= 4, `${what}: ${pixel(file)}, not ${colour}`));
	assert.ok(Math.abs(pixel(at('wide.tif'))[0] / 257 - colour[0]) > 8, 'the wide file stores other numbers for this colour');

	for (const file of ['plain.tif', 'usual.jpg', 'wide.tif']) {
		const { name } = path.parse(file);
		for (const make of ['generatePreviewWebp', 'generatePreview1200Webp', 'generateThumbWebp']) {
			await images[make](at(file), at(`${name}-${make}.webp`));
			near(at(`${name}-${make}.webp`), `${name} ${make}`);
		}
		fs.mkdirSync(at(name));
		await images.generateDzi(at(file), at(`${name}/x`));
		near(at(`${name}/x_files/9/0_0.jpg`), `${name} generateDzi`);
		assert.deepEqual(fs.readdirSync(at(name)).sort(), ['x.dzi', 'x_files'], 'nothing else is left to upload');
	}
});

test('ingest pictures: a floating-point TIF is refused, because its tiles would be black', { skip }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-colours-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const tif = path.join(dir, 'float.tif');
	vips('gaussnoise', tif, '64', '64', '--mean', '0.5', '--sigma', '0.1');
	await assert.rejects(images.generateDzi(tif, path.join(dir, 'x')), /16-bit TIF/);
});
