/**
 * Exercise the production annotation-state functions with a deterministic
 * clock. OpenSeadragon and image downloads are irrelevant to the timer race.
 * Extracting the existing closure functions keeps their behavior intact while
 * avoiding a new public application API solely for this regression test.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/assets/js/detail.js'), 'utf8');

/** Read one complete named closure function; fail if its source boundary changes. */
function extract(name) {
	const start = source.indexOf('\t\tfunction ' + name + '(');
	assert.ok(start >= 0, `missing production function: ${name}`);
	const end = source.indexOf('\n\t\t}', start);
	assert.ok(end > start, `missing function boundary: ${name}`);
	return source.slice(start, end + '\n\t\t}'.length);
}

/** Build isolated DOM-class and clock state, returning the real toggle functions. */
function harness() {
	const classes = new Set(['osd-overlay--hidden']);
	const grid = new Set(['osd-overlay--hidden']);
	const classList = set => ({
		add: name => { set.add(name); },
		remove: name => { set.delete(name); },
		toggle: (name, on) => { if (on) set.add(name); else set.delete(name); },
	});
	const timers = new Map();
	let nextTimer = 0;
	const context = {
		hasFlashedAnnotations: false, showingObjects: false,
		activeCategories: { stars: true }, filterChipBar: { hidden: true },
		gridCanvas: { classList: classList(grid) }, objectsBtn: null, flashTimer: null, OVERLAY_FADE: 700,
		showingGrid: false, osdGridButton: null, drawGrid: () => {}, placed: { wcs: {} }, behind: null,
		viewer: { world: { getItemAt: () => (context.loading ? undefined : {}) } }, loading: false,
		annotationEls: [{
			getAttribute: () => 'stars',
			classList: classList(classes),
		}],
		window: { matchMedia: () => ({ matches: false }) },
		setTimeout: (callback, delay) => {
			assert.ok(timers.size < 1, 'the flash has one timer');
			timers.set(++nextTimer, { callback, delay });
			return nextTimer;
		},
		clearTimeout: id => { timers.delete(id); },
	};
	vm.createContext(context);
	vm.runInContext(['flashAnnotations', 'endFlash', 'toggleObjects', 'toggleGrid', 'applyAnnotationVisibility', 'applyGridVisibility'].map(extract).join('\n'), context, { timeout: 1000 });
	return { context, classes, grid, timers };
}

const HIDDEN = 'osd-overlay--hidden';

/** Let the flash's timer run out. */
function finish(context, timers) {
	const timer = timers.get(context.flashTimer);
	timers.delete(context.flashTimer);
	timer.callback();
}

test('the flash shows objects and grid, then hides both', () => {
	const { context, classes, grid, timers } = harness();
	context.flashAnnotations({ annotations: [{}], wcs: {} });
	assert.equal(classes.has(HIDDEN), false);
	assert.equal(grid.has(HIDDEN), false);
	finish(context, timers);
	assert.equal(classes.has(HIDDEN), true);
	assert.equal(grid.has(HIDDEN), true);
	assert.equal(context.showingObjects || context.showingGrid, false);
});

for (const phase of ['reveal', 'finished']) {
	test(`Objects takes control (${phase}): the grid goes, category selection stays`, () => {
		const { context, classes, grid, timers } = harness();
		context.flashAnnotations({ annotations: [{}], wcs: {} });
		if (phase === 'finished') finish(context, timers);
		context.toggleObjects();
		assert.equal(context.showingObjects, true);
		assert.equal(timers.size, 0, 'automatic flash must stop once the visitor takes control');
		assert.equal(classes.has(HIDDEN), false);
		assert.equal(grid.has(HIDDEN), true, 'the grid has its own button');
		assert.equal(context.filterChipBar.hidden, false);
		context.activeCategories.stars = false;
		context.toggleObjects();
		context.toggleObjects();
		assert.equal(classes.has(HIDDEN), true, 'off/on preserves disabled categories');
	});

	test(`Sky Grid takes control (${phase}): the objects go`, () => {
		const { context, classes, grid, timers } = harness();
		context.flashAnnotations({ annotations: [{}], wcs: {} });
		if (phase === 'finished') finish(context, timers);
		context.toggleGrid();
		assert.equal(context.showingGrid, true);
		assert.equal(timers.size, 0);
		assert.equal(grid.has(HIDDEN), false);
		assert.equal(classes.has(HIDDEN), true);
		assert.equal(context.filterChipBar.hidden, true);
		context.toggleGrid();
		assert.equal(grid.has(HIDDEN), true);
	});
}

test('Sky Grid pressed while tiles load: hidden until there is a picture to draw on', () => {
	const { context, grid } = harness();
	context.loading = true;
	context.toggleGrid();
	assert.equal(grid.has(HIDDEN), true);
	context.loading = false;
	context.applyGridVisibility();        // what addAnnotations does once they are open
	assert.equal(grid.has(HIDDEN), false);
});

test('the fade takes as long in detail.js as in main.css', () => {
	const css = fs.readFileSync(path.join(__dirname, '../src/assets/css/main.css'), 'utf8');
	assert.equal(source.match(/OVERLAY_FADE = (\d+)/)[1], css.match(/--overlay-fade:\s*(\d+)ms/)[1]);
});
