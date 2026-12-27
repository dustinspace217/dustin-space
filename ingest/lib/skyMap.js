/**
 * skyMap.js — what a new picture needs for the map of the whole sky
 * (/where-this-light-comes-from/)
 *
 * The map finds a picture by its plate solution alone. To zoom INTO the picture there,
 * it also needs the picture cut into sky tiles, and two numbers that make the sky
 * around it as bright as its own. tools/sky_tiles.py makes both.
 *
 * Exports:
 *   makeSkyTiles(options)     — run the tool; returns the numbers for skyTiles.json
 *   saveSkyTiles(name, set)   — write them into src/_data/skyTiles.json, or take them out
 *   SKY_TILES_JSON            — absolute path to that file
 *   BACKGROUNDS               — names that no picture's sky tiles may have
 */

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { IMAGES_JSON } = require('./gallery');

const PROJECT_ROOT   = path.resolve(__dirname, '..', '..');
const TOOL           = path.join(PROJECT_ROOT, 'tools/sky_tiles.py');
// Next to images.json, wherever a test has put that.
const SKY_TILES_JSON = path.join(path.dirname(IMAGES_JSON), 'skyTiles.json');
// Folders under sky/ on R2 that belong to the map itself: its Milky Way
// (tools/sky_background.py) and earlier ones.
const BACKGROUNDS    = /^milky-way(-soft|-glow|-2020)?$/;
const MINUTES        = 15;

/**
 * makeSkyTiles — cut a picture into sky tiles, from its deep zoom on this computer.
 *
 * @param {object}   o
 * @param {string}   o.dzi    — absolute path to the .dzi file; its name names the tiles
 * @param {object}   o.wcs    — the plate solution, as images.json has it
 * @param {string}   o.outDir — receives sky/<name>/..., the same paths as on R2
 * @param {function} o.run    — exec.js's run, or a test's
 * @returns {Promise<{set: object, notes: string[]}>} set is {order, gamma, brightness};
 *          notes are remarks of the tool for the person who publishes
 * @throws {Error} when the tool fails or its answer makes no sense
 */
async function makeSkyTiles({ dzi, wcs, outDir, run }) {
	const name = path.basename(dzi, '.dzi');
	if (BACKGROUNDS.test(name)) throw new Error(`the name "${name}" belongs to the background of the map, so its tiles would overwrite that`);
	fs.mkdirSync(outDir, { recursive: true });
	const variant = path.join(path.dirname(outDir), 'sky-variant.json');
	fs.writeFileSync(variant, JSON.stringify({ dzi_url: pathToFileURL(dzi).href, wcs }));
	// uv brings Python and its packages along. The largest picture so far, 88 megapixels,
	// takes about two minutes, the first run on a computer a little longer. uv's installer
	// puts it into ~/.local/bin, which a program started from the desktop may not search.
	const { stdout, stderr, error } = await run('uv', ['run', '--quiet', TOOL, '--variant', variant, '--out', path.join(outDir, 'sky')],
		{ cwd: PROJECT_ROOT, timeout: MINUTES * 60 * 1000, env: { ...process.env, PATH: `${process.env.PATH}:${path.join(os.homedir(), '.local/bin')}` } });
	if (error) {
		if (error.code === 'ENOENT') throw new Error('"uv" is not installed, which runs tools/sky_tiles.py');
		if (error.killed) throw new Error(`cutting it into tiles took longer than ${MINUTES} minutes`);
		// The last line of a Python error says what happened.
		throw new Error(stderr.trim().split('\n').pop() || error.message);
	}
	const line = stdout.match(/^for src\/_data\/skyTiles\.json: +(.+)$/m);
	const set = line && JSON.parse(`{${line[1]}}`)[name];
	if (!set || !Number.isInteger(set.order) || !Number.isFinite(set.gamma) || !Number.isFinite(set.brightness)) {
		throw new Error(`tools/sky_tiles.py gave no numbers for "${name}"`);
	}
	return { set, notes: stdout.split('\n').filter(l => l.startsWith('note: ')).map(l => l.slice(6)) };
}

/**
 * saveSkyTiles — add or replace one line of skyTiles.json. Without a set it takes the line
 * out: an earlier try under this name may have left one, whose tiles are of another picture
 * or gone. Call it inside withImagesMutex, so that two jobs don't write at once.
 * @returns {boolean} whether the file was written
 */
function saveSkyTiles(name, set) {
	const all = fs.existsSync(SKY_TILES_JSON) ? JSON.parse(fs.readFileSync(SKY_TILES_JSON, 'utf8')) : {};
	if (!set && !all[name]) return false;
	if (set) all[name] = set;
	else delete all[name];
	const lines = Object.entries(all).map(([k, s]) => `\t${JSON.stringify(k)}: { "order": ${s.order}, "gamma": ${s.gamma}, "brightness": ${s.brightness} }`);
	const tmpPath = `${SKY_TILES_JSON}.tmp`;
	fs.writeFileSync(tmpPath, `{\n${lines.join(',\n')}\n}\n`, 'utf8');
	fs.renameSync(tmpPath, SKY_TILES_JSON);
	return true;
}

module.exports = { BACKGROUNDS, SKY_TILES_JSON, makeSkyTiles, saveSkyTiles };
