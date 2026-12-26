// tests/probes/ingest-form.spec.js: dates and distance in the ingest form
// (issue #215). The real files of ingest/public in a real browser; the server's
// /api answers are faked, so no job runs and nothing is published.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const PUBLIC_DIR = path.resolve(__dirname, '../../ingest/public');
const ORIGIN = 'http://ingest.test';      // made up: a real ingest server can never get these jobs
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };

// A Seattle evening, when it is already the 27th in UTC.
test.use({ timezoneId: 'America/Los_Angeles' });

/** open: the form, with faked answers. Returns the bodies posted to /api/process. */
async function open(page, finished = Promise.resolve()) {
	const posted = [];
	await page.clock.setFixedTime(new Date('2026-12-27T04:00:00Z'));
	await page.route('**/*', async (route) => {
		const { origin, pathname } = new URL(route.request().url());
		if (origin !== ORIGIN) return route.abort();
		if (pathname === '/api/process') { posted.push(route.request().postDataBuffer().toString('latin1')); return route.fulfill({ json: { jobId: 'job-1' } }); }
		if (pathname === '/api/progress/job-1') await finished;
		if (pathname === '/api/progress/job-1') return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","slug":"test","title":"Test","pushed":true}\n\n' });
		if (pathname === '/api/metadata') return route.fulfill({ json: { telescop: 'Eon 70', dateObs: '2024-01-15T03:00:00' } });
		if (pathname === '/api/check-slug') return route.fulfill({ json: { exists: false } });
		if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
		const file = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
		return route.fulfill({ contentType: TYPES[path.extname(file)], body: fs.readFileSync(file) });
	});
	await page.goto(`${ORIGIN}/`);
	return posted;
}
const file = (name) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
/** field: one value of a posted form, or null when it was not sent. */
const field = (body, name) => (body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`)) || [null, null])[1];

test('@ci ingest form: today in local time, and a TIF does not change the dates', async ({ page }) => {
	await open(page);
	await page.locator('[name="tif"]').setInputFiles(file('a.tif'));
	await expect(page.locator('#f-telescope')).toHaveValue('Eon 70');      // the TIF was read
	await expect(page.locator('#f-date')).toHaveValue('2026-12-26');
	await expect(page.locator('#f-acquired')).toHaveValue('');
});

test('@ci ingest form: a slow answer about the first TIF does not fill in the second', async ({ page }) => {
	await open(page);
	let first;
	const held = new Promise((r) => { first = r; });
	let asked = 0;
	await page.route('**/api/metadata', async (route) => {
		const mine = ++asked;
		if (mine === 1) await held;
		return route.fulfill({ json: { ra: mine === 1 ? '10' : '20', dec: '5' } });
	});
	await page.locator('[name="tif"]').setInputFiles(file('a.tif'));
	await expect.poll(() => asked).toBe(1);
	await page.locator('[name="tif"]').setInputFiles(file('b.tif'));
	await expect(page.locator('#f-ra')).toHaveValue('20.0000');
	const late = page.waitForResponse('**/api/metadata');
	first();
	await late;
	await page.waitForTimeout(200);
	await expect(page.locator('#f-ra')).toHaveValue('20.0000');
});

// Chooses an equipment preset with the given field of view, and returns the field
// of view now in the box and the one that is sent.
async function preset(page, width) {
	await page.evaluate((fov_w_deg) => {
		equipmentData = { personal: [{ id: 'p', fov_w_deg }], itelescope: [] };
		const list = document.getElementById('equip-preset');
		list.innerHTML = '<option value="p">p</option>';
		list.value = 'p';
		applyPreset();
	}, width);
	return [await page.locator('#f-fov-manual').inputValue(), await page.locator('#f-fov-hint').inputValue()];
}
const openSky = (page) => page.getByRole('button', { name: /Sky Position/ }).click();
// Answers every metadata request with what `tif.data` holds at that moment.
async function answerTif(page) {
	const tif = { data: {} };
	await page.route('**/api/metadata', (route) => route.fulfill({ json: tif.data }));
	tif.drop = async (data) => {
		tif.data = data;
		const answer = page.waitForResponse('**/api/metadata');
		await page.locator('[name="tif"]').setInputFiles(file('x.tif'));
		await answer;
		await expect(page.locator('#tif-note')).not.toHaveText('Reading metadata…');
	};
	return tif;
}

test('@ci ingest form: a TIF or a preset replaces what one filled in, never what was typed', async ({ page }) => {
	await open(page);
	await openSky(page);
	const tif = await answerTif(page);
	const [ra, dec] = [page.locator('#f-ra'), page.locator('#f-dec')];
	await dec.fill('-31.5');
	await tif.drop({ ra: '10', dec: '5' });
	await expect(ra).toHaveValue('10.0000');
	await tif.drop({ ra: '20', dec: '5' });
	await expect(ra).toHaveValue('20.0000');
	await tif.drop({ object: 'No position in this one' });
	await expect(ra).toHaveValue('');
	await expect(dec).toHaveValue('-31.5');
	// The same text, but typed.
	await tif.drop({ ra: '20' });
	await ra.fill('');
	await ra.fill('20.0000');
	await tif.drop({ ra: '30' });
	await expect(ra).toHaveValue('20.0000');
	// Half a number reads as an empty box, but is there on the screen.
	await ra.fill('');
	await ra.pressSequentially('1e');
	await tif.drop({ ra: '30' });
	expect(await ra.evaluate((box) => box.validity.badInput)).toBe(true);
	// Emptied again: there is nothing left to keep.
	await ra.fill('');
	await tif.drop({ ra: '30' });
	await expect(ra).toHaveValue('30.0000');

	expect(await preset(page, 2)).toEqual(['2.00', '2.00']);
	expect(await preset(page, 3)).toEqual(['3.00', '3.00']);
	await page.locator('#f-fov-manual').fill('1.5');
	expect(await preset(page, 2)).toEqual(['1.5', '1.5']);
});

test('@ci ingest form: after a reload, what the browser brings back does not block a TIF', async ({ page }) => {
	await open(page);
	const tif = await answerTif(page);
	await page.evaluate(() => { document.getElementById('f-ra').value = '10.0000'; });
	await tif.drop({ ra: '20' });
	await expect(page.locator('#f-ra')).toHaveValue('20.0000');
	await page.evaluate(() => { typedIn.clear(); document.getElementById('f-ra').value = '10.0000'; });
	await tif.drop({ object: 'No position in this one' });
	await expect(page.locator('#f-ra')).toHaveValue('');
});

test('@ci ingest form: what belonged to the last picture gives way to the next', async ({ page }) => {
	let answer;
	const slow = new Promise((r) => { answer = r; });
	const posted = await open(page);
	await openSky(page);
	await page.route('**/api/metadata', async (route) => { await slow; await route.fulfill({ json: { ra: '10' } }); });
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('[name="tif"]').setInputFiles(file('a.tif'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-dec').fill('-31.5');
	await preset(page, 2);
	await page.locator('#f-fov-manual').fill('0.7');
	await page.locator('button[type="submit"]').first().click();
	await expect(page.locator('#publish-status')).toContainText('Published');
	expect(posted.length).toBe(1);
	expect(field(posted[0], 'fov_hint')).toBe('0.7');
	await expect(page.locator('#f-dec')).toHaveValue('');
	await expect(page.locator('#f-fov-manual')).toHaveValue('2.00');
	await expect(page.locator('#f-fov-hint')).toHaveValue('2.00');
	expect(await preset(page, 3)).toEqual(['3.00', '3.00']);
	// The answer about the first picture's TIF comes only now.
	const late = page.waitForResponse('**/api/metadata');
	answer();
	await late;
	await page.waitForTimeout(150);
	await expect(page.locator('#f-ra')).toHaveValue('');
	await expect(page.locator('#tif-note')).toHaveText('');
});

test('@ci ingest form: a revision leaves the coordinates typed for a new picture alone', async ({ page }) => {
	const posted = await open(page);
	await openSky(page);
	await page.locator('#f-dec').fill('-31.5');
	await page.evaluate(() => { document.getElementById('f-mode').value = 'add-revision'; enablePictureFields(false, false); });
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('button[type="submit"]').first().click();
	await expect(page.locator('#publish-status')).toContainText('Published');
	expect(field(posted[0], 'dec_deg')).toBe(null);
	await page.evaluate(() => clearTargetingMode());
	await expect(page.locator('#f-dec')).toBeEnabled();
	await expect(page.locator('#f-dec')).toHaveValue('-31.5');
	// It is still the typed one, and the revision's own TIF filled in nothing.
	const tif = await answerTif(page);
	await tif.drop({ dec: '5' });
	await expect(page.locator('#f-dec')).toHaveValue('-31.5');
	await page.evaluate(() => enablePictureFields(false, false));
	await tif.drop({ ra: '10' });
	await expect(page.locator('#f-ra')).toHaveValue('');
	// Equipment chosen meanwhile counts, and a TIF still being read does not.
	await preset(page, 2);
	let answer;
	const slow = new Promise((r) => { answer = r; });
	await page.route('**/api/metadata', async (route) => { await slow; await route.fulfill({ json: { ra: '10' } }); });
	await page.locator('[name="tif"]').setInputFiles(file('slow.tif'));
	await page.evaluate(() => clearTargetingMode());
	await expect(page.locator('#f-fov-manual')).toHaveValue('2.00');
	await expect(page.locator('#f-fov-hint')).toHaveValue('2.00');
	const late = page.waitForResponse('**/api/metadata');
	answer();
	await late;
	await page.waitForTimeout(150);
	await expect(page.locator('#f-ra')).toHaveValue('');
});

test('@ci ingest form: while a job runs, the next picture can be prepared', async ({ page }) => {
	let finish, accept;
	const accepted = new Promise((r) => { accept = r; });
	const posted = await open(page, new Promise((r) => { finish = r; }));
	await openSky(page);
	const tif = await answerTif(page);
	await page.route('**/api/process', async (route) => { posted.push(''); await accepted; await route.fulfill({ json: { jobId: 'job-1' } }); });
	const [ra, dec] = [page.locator('#f-ra'), page.locator('#f-dec')];
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await ra.fill('1');
	await dec.fill('2');
	await page.locator('#f-fov-manual').fill('1.5');
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => posted.length).toBe(1);
	await dec.fill('3'); // during the upload: the next picture's
	await page.locator('#f-fov-manual').fill('');
	await page.locator('#f-fov-manual').fill('1.5'); // the same again
	accept();
	await expect(page.locator('#btn-cancel')).toBeVisible();
	await tif.drop({ object: 'No position in this one' });
	await expect(ra).toHaveValue('1'); // the job may still fail, and then it is needed again
	await tif.drop({ ra: '10', dec: '20' });
	await expect(ra).toHaveValue('10.0000');
	await expect(dec).toHaveValue('3');
	finish();
	await expect(page.locator('#publish-status')).toContainText('Published');
	await expect(ra).toHaveValue('10.0000');
	await expect(dec).toHaveValue('3');
	await expect(page.locator('#f-fov-manual')).toHaveValue('1.5');
});

test('@ci ingest form: the files of a published picture do not stay for the next', async ({ page }) => {
	let finish;
	const posted = await open(page, new Promise((r) => { finish = r; }));
	const chosen = () => page.evaluate(() => ['jpg', 'tif', 'xisf'].map((type) => [document.getElementById(`input-${type}`).files[0]?.name || '', document.getElementById(`${type}-name`).textContent, document.getElementById(`${type}-drop`).classList.contains('has-file')]));
	await page.locator('#f-title').fill('Test');
	await page.locator('#f-distance').fill('11 million');
	for (const type of ['jpg', 'tif', 'xisf']) await page.locator(`[name="${type}"]`).setInputFiles(file(`a.${type}`));
	await expect(page.locator('#tif-note')).toContainText('applied');
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => posted.length).toBe(1);
	expect((await chosen())[2]).toEqual(['a.xisf', 'a.xisf', true]);      // the job may still fail
	finish();
	await expect(page.locator('#publish-status')).toContainText('Published');
	expect(await chosen()).toEqual([['', '', false], ['', '', false], ['', '', false]]);
	await expect(page.locator('#tif-note')).toHaveText('');
});

test('@ci ingest form: a new JPG drops the files sent with the last one, not those chosen since', async ({ page }) => {
	const posted = await open(page);
	const names = () => page.evaluate(() => ['jpg', 'tif', 'xisf'].map((type) => document.getElementById(`${type}-name`).textContent));
	const choose = (name) => page.locator(`[name="${name.split('.')[1]}"]`).setInputFiles(file(name));
	await page.route('**/api/progress/job-1', (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","slug":null,"error":"made-up"}\n\n' }));
	await page.locator('#f-title').fill('Test');
	await page.locator('#f-distance').fill('11 million');
	for (const name of ['a.xisf', 'a.jpg', 'a.tif']) await choose(name);
	expect(await names()).toEqual(['a.jpg', 'a.tif', 'a.xisf']);          // in any order before sending
	await page.locator('button[type="submit"]').first().click();
	await expect(page.locator('#publish-status')).toContainText('error');
	expect(posted.length).toBe(1);
	expect(await names()).toEqual(['a.jpg', 'a.tif', 'a.xisf']);          // for another try
	await choose('b.tif');
	await choose('b.jpg');
	expect(await names()).toEqual(['b.jpg', 'b.tif', '']);
});

test('@ci ingest form: after a job that published nothing, typed numbers are still typed', async ({ page }) => {
	await open(page);
	await openSky(page);
	const tif = await answerTif(page);
	await page.route('**/api/progress/job-1', (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","slug":null,"error":"made-up"}\n\n' }));
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-dec').fill('-31.5');
	await page.locator('button[type="submit"]').first().click();
	await expect(page.locator('#publish-status')).toContainText('error');
	await tif.drop({ dec: '5' });
	await expect(page.locator('#f-dec')).toHaveValue('-31.5');
});

test('@ci ingest form: after a lost connection, a value typed again survives the reload', async ({ page }) => {
	await open(page);
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.route('**/api/progress/job-1', (route) => route.fulfill({ status: 503, body: '' }));
	await page.locator('button[type="submit"]').first().click();
	await expect(page.locator('#publish-status')).toContainText('Connection lost');
	await page.locator('#f-acquired').fill('2026-12-19');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.unroute('**/api/progress/job-1');
	let finish;
	const held = new Promise((r) => { finish = r; });
	await page.route('**/api/progress/job-1', async (route) => { await held; await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","slug":"test","title":"Test","pushed":true}\n\n' }); });
	await page.reload();
	await page.evaluate(() => { document.getElementById('f-acquired').value = '2026-12-20'; document.getElementById('f-distance').value = '11 million'; });
	finish();
	await expect(page.locator('#f-distance')).toHaveValue('');
	await expect(page.locator('#f-acquired')).toHaveValue('2026-12-20');
});

test('@ci ingest form: a value typed again before a reload stays too', async ({ page }) => {
	let finish;
	const posted = await open(page, new Promise((r) => { finish = r; }));
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => posted.length).toBe(1);
	await expect(page.locator('#btn-cancel')).toBeVisible();
	await page.locator('#f-acquired').fill('2026-12-19');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.reload();
	await expect(page.locator('#publish-status')).toContainText('Reconnecting');
	// What the browser brings back.
	await page.evaluate(() => { document.getElementById('f-acquired').value = '2026-12-20'; document.getElementById('f-distance').value = '11 million'; });
	finish();
	await expect(page.locator('#f-distance')).toHaveValue('');
	await expect(page.locator('#f-acquired')).toHaveValue('2026-12-20');
});

test('@ci ingest form: sends what was typed, then forgets it for the next picture', async ({ page }) => {
	const posted = await open(page);
	const alerts = [];
	page.on('dialog', async (d) => { alerts.push(d.message()); await d.accept(); });
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	const publish = page.locator('button[type="submit"]').first();
	await publish.click();
	await expect.poll(() => alerts.length).toBe(1);
	expect(alerts[0]).toContain('distance');
	expect(posted).toEqual([]);

	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-date').fill('2026-12-24');
	await page.locator('#f-acquired').fill('2026-12-20');
	await expect(page.locator('#distance-note')).toHaveText('Will show as 11 million ly');
	await publish.click();
	await expect.poll(() => posted.length).toBe(1);
	expect([field(posted[0], 'distance'), field(posted[0], 'date'), field(posted[0], 'acquired')]).toEqual(['11 million', '2026-12-24', '2026-12-20']);

	await expect(page.locator('#f-distance')).toHaveValue('');
	await expect(page.locator('#distance-note')).toHaveText('');
	await expect(page.locator('#f-acquired')).toHaveValue('');
	await expect(page.locator('#f-date')).toHaveValue('2026-12-26');
});

test('@ci ingest form: the next picture, typed while a job runs, is left alone', async ({ page }) => {
	let finish;
	const posted = await open(page, new Promise((r) => { finish = r; }));
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => posted.length).toBe(1);
	await page.locator('#f-distance').fill('6,000');
	await page.locator('#f-date').fill('2026-12-10');
	finish();
	await expect(page.locator('#f-acquired')).toHaveValue('');           // still the old one: emptied
	await expect(page.locator('#f-distance')).toHaveValue('6,000');
	await expect(page.locator('#f-date')).toHaveValue('2026-12-10');
});

test('@ci ingest form: a value typed again for the next picture stays, even if it is the same', async ({ page }) => {
	let finish;
	const posted = await open(page, new Promise((r) => { finish = r; }));
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.route('**/api/metadata', (route) => route.fulfill({ json: { ra: '10' } }));
	await page.locator('[name="tif"]').setInputFiles(file('a.tif'));
	await expect(page.locator('#f-ra')).toHaveValue('10.0000');
	await page.getByRole('button', { name: /Sky Position/ }).click();
	await page.locator('#f-dec').fill('-31.5');
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => posted.length).toBe(1);
	await page.locator('#f-acquired').fill('2026-12-19');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.locator('[name="tif"]').setInputFiles(file('b.tif')); // the same field again
	await expect(page.locator('#tif-note')).toContainText('applied');
	finish();
	await expect(page.locator('#f-distance')).toHaveValue('');
	await expect(page.locator('#f-dec')).toHaveValue('');
	await expect(page.locator('#f-ra')).toHaveValue('10.0000');
	await expect(page.locator('#f-acquired')).toHaveValue('2026-12-20');
});

test('@ci ingest form: a rejected upload does not pass for the job that still runs', async ({ page }) => {
	let finish;
	const posted = await open(page, new Promise((r) => { finish = r; }));
	const publish = page.locator('button[type="submit"]').first();
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await publish.click();
	await expect.poll(() => posted.length).toBe(1);
	await expect(page.locator('#btn-cancel')).toBeVisible();
	// As after a lost connection: the job runs on, and Publish can be used again.
	await page.evaluate(() => { document.getElementById('btn-publish').disabled = false; });
	await page.route('**/api/process', (route) => route.fulfill({ status: 413, json: { error: 'too large' } }));
	await page.locator('#f-distance').fill('6,000');
	await publish.click();
	await expect(page.locator('#progress-log')).toContainText('too large');
	await page.reload();
	await expect(page.locator('#publish-status')).toContainText('Reconnecting');
	await page.evaluate(() => { document.getElementById('f-distance').value = '6,000'; }); // as the browser does
	finish();
	await expect(page.locator('#publish-status')).toContainText('Published');
	await expect(page.locator('#f-distance')).toHaveValue('6,000');
});

test('@ci ingest form: after a reload during a job, only what was sent is emptied', async ({ page }) => {
	let finish;
	const posted = await open(page, new Promise((r) => { finish = r; }));
	await page.locator('#f-title').fill('Test');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-distance').fill('11 million');
	await page.locator('#f-acquired').fill('2026-12-20');
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => posted.length).toBe(1);
	await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).length)).toBeGreaterThan(1);
	await page.reload();
	await expect(page.locator('#publish-status')).toContainText('Reconnecting');
	// A browser may bring back what was in the form: the old picture's last night,
	// and a distance already typed for the next one.
	await page.evaluate(() => { document.getElementById('f-acquired').value = '2026-12-20'; });
	await page.locator('#f-distance').fill('6,000');
	finish();
	await expect(page.locator('#f-acquired')).toHaveValue('');
	await expect(page.locator('#f-distance')).toHaveValue('6,000');
});

test('@ci ingest form: a half-typed date is not sent', async ({ page }) => {
	const posted = await open(page);
	const alerts = [];
	page.on('dialog', async (d) => { alerts.push(d.message()); await d.accept(); });
	await page.locator('#f-title').fill('Test');
	await page.locator('#f-distance').fill('2,400');
	await page.locator('[name="jpg"]').setInputFiles(file('a.jpg'));
	await page.locator('#f-acquired').focus();
	await page.keyboard.type('1220');            // month and day, no year
	await page.locator('button[type="submit"]').first().click();
	await expect.poll(() => alerts.length).toBe(1);
	expect(alerts[0]).toContain('half filled in');
	expect(posted).toEqual([]);
});

test('@ci ingest form: distance and last night are off where they would be ignored', async ({ page }) => {
	await open(page);
	page.on('dialog', (d) => d.accept('v2'));
	await page.evaluate(() => startAddRevision('nebula', 'default'));
	await expect(page.locator('#f-distance')).toBeDisabled();
	await expect(page.locator('#f-acquired')).toBeDisabled();
	await page.evaluate(() => startAddVariant('nebula', 'Nebula'));
	await expect(page.locator('#f-distance')).toBeDisabled();
	await expect(page.locator('#f-acquired')).toBeEnabled();
	await page.evaluate(() => clearTargetingMode());
	await expect(page.locator('#f-distance')).toBeEnabled();
});
