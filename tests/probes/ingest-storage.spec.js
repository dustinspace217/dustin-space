/**
 * Ingest page: what the user sees when the browser refuses to store the form
 * settings (issue #131), when an image was saved but not pushed, or pushed to a
 * branch that is not the live site, and when the Cancel button appears. The real ingest/public files run in a real browser;
 * only the server's /api answers are faked, so no ingest server, vips, git or
 * R2 is involved.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const PUBLIC_DIR = path.resolve(__dirname, '../../ingest/public');
// A made-up host: every request to it is answered by openIngest() below, so a
// real ingest server running on this machine can never receive a test job.
const ORIGIN = 'http://ingest.test';
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };

// The server's event stream for a job that published successfully.
const PUBLISHED = { type: 'done', slug: 'test-nebula', title: 'Test Nebula', pushed: true };

// Opens the ingest page from disk with a faked API. Receives the Playwright
// page, the one event the job's stream sends, and a promise that holds back the
// answer to the upload until it resolves. Returns an array that collects any
// uncaught page errors.
async function openIngest(page, event = PUBLISHED, uploaded = Promise.resolve()) {
	const pageErrors = [];
	page.on('pageerror', err => pageErrors.push(err.message));
	await page.route('**/*', async route => {
		const { origin, pathname } = new URL(route.request().url());
		// The page asks Google for its fonts; the test must not need the network.
		if (origin !== ORIGIN) return route.abort();
		if (pathname === '/api/process') {
			await uploaded;
			return route.fulfill({ json: { jobId: 'job-1' } });
		}
		if (pathname === '/api/progress/job-1') return route.fulfill({
			contentType: 'text/event-stream',
			body: `data: ${JSON.stringify(event)}\n\n`,
		});
		if (pathname === '/api/settings') return route.fulfill({ json: { port: 3333 } });
		if (pathname === '/api/check-slug') return route.fulfill({ json: { exists: false } });
		if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
		const file = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
		return route.fulfill({ contentType: TYPES[path.extname(file)], body: fs.readFileSync(file) });
	});
	await page.goto(`${ORIGIN}/`);
	return pageErrors;
}

// Fills this origin's localStorage until the browser itself refuses another
// byte, so the page meets a genuine QuotaExceededError rather than a mock.
async function fillStorage(page) {
	await page.evaluate(() => {
		// Each refusal halves the block, which closes the gap to the limit. 200
		// rounds is a safety cap; a quota of a few MB needs far fewer.
		let size = 1024 * 1024;
		for (let i = 0; i < 200 && size >= 1; i++) {
			try { localStorage.setItem(`filler-${i}`, 'x'.repeat(size)); } catch { size = Math.floor(size / 2); }
		}
	});
}

// Fills in the three required fields and clicks Publish.
async function publish(page) {
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-distance').fill('2,400');
	await page.locator('[name="jpg"]').setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') });
	await page.locator('#btn-publish').click();
}

test('@ci ingest: full storage is reported beside the title and keeps the form', async ({ page }) => {
	const pageErrors = await openIngest(page);
	await fillStorage(page);
	await page.locator('#f-telescope').fill('Eon 70');
	await publish(page);

	const notice = page.locator('#storage-error');
	await expect(notice).toBeVisible();
	await expect(notice).toContainText('not saved');
	await expect(notice).toContainText('storage for this page is full');
	await expect(notice).toContainText('To make room for the next pictures');
	// Someone returning to the title by keyboard must hear the notice too.
	await expect(page.locator('#f-title')).toHaveAccessibleDescription(/not saved/);
	await expect(page.locator('#f-telescope')).toHaveValue('Eon 70');
	await expect(page.locator('#f-title')).toHaveValue('Test Nebula');

	// Once there is room again, the next save works and the notice goes away.
	await expect(page.locator('#publish-status')).toContainText('Published');
	await page.evaluate(() => localStorage.clear());
	await publish(page);
	await expect(notice).toHaveText('');
	expect(await page.evaluate(() => JSON.parse(localStorage.getItem('ingest-form-test nebula')).telescope)).toBe('Eon 70');
	expect(pageErrors).toEqual([]);
});

test('@ci ingest: blocked storage is reported and throws nothing on the page', async ({ page }) => {
	// With site data blocked, merely reading window.localStorage throws.
	await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
		get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); },
	}));
	const pageErrors = await openIngest(page);
	await publish(page);
	await expect(page.locator('#storage-error')).toContainText('blocking storage');
	await expect(page.locator('#f-title')).toHaveValue('Test Nebula');
	expect(pageErrors).toEqual([]);
});

test('@ci ingest: a failed save does not hide that the picture was published', async ({ page }) => {
	const pageErrors = await openIngest(page);
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-distance').fill('2,400');
	await page.locator('#f-telescope').fill('Eon 70');
	await page.locator('[name="jpg"]').setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') });
	await fillStorage(page);
	await page.locator('#btn-publish').click();

	await expect(page.locator('#publish-status')).toHaveText('✓ Published');
	await expect(page.locator('#progress-log .log-done')).toContainText('published as /gallery/test-nebula/');
	await expect(page.locator('#progress-log .log-warn')).toContainText('not saved');
	await expect(page.locator('#progress-log .log-warn')).toContainText('publishing still works');
	await expect(page.locator('#btn-publish')).toBeEnabled();
	await expect(page.locator('#f-telescope')).toHaveValue('Eon 70');
	expect(pageErrors).toEqual([]);
});

test('@ci ingest: a working save shows no storage notice', async ({ page }) => {
	await openIngest(page);
	await publish(page);
	expect(await page.evaluate(() => localStorage.getItem('ingest-form-test nebula'))).toBeTruthy();
	await expect(page.locator('#storage-error')).toHaveText('');
});

test('@ci ingest: the storage notice goes when another title is typed', async ({ page }) => {
	await openIngest(page);
	await fillStorage(page);
	await publish(page);
	await expect(page.locator('#storage-error')).toContainText('not saved');
	await page.locator('#f-title').fill('Another');
	await expect(page.locator('#storage-error')).toHaveText('');
});

test('@ci ingest: any other storage failure shows the reason the browser gave', async ({ page }) => {
	await page.addInitScript(() => {
		Storage.prototype.setItem = () => { throw new DOMException('The disk failed.', 'UnknownError'); };
	});
	await openIngest(page);
	await publish(page);
	await expect(page.locator('#storage-error')).toContainText('the browser reported "The disk failed."');
});

test('@ci ingest: Restore says so when the saved settings are gone', async ({ page }) => {
	await openIngest(page);
	await page.evaluate(() => localStorage.setItem('ingest-form-test nebula', '{"telescope":"Eon 70"}'));
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();
	await expect(page.locator('#restore-banner')).toBeVisible();
	// The full-storage notice tells the user to clear the site data, which removes
	// the copy this banner is offering.
	await page.evaluate(() => localStorage.clear());
	await page.getByRole('button', { name: 'Restore', exact: true }).click();
	await expect(page.locator('#storage-error')).toHaveText('No saved settings could be read for this title.');
});

test('@ci ingest: a push that was not confirmed is called neither published nor not pushed', async ({ page }) => {
	for (const ending of [{ pushed: false, pushFailed: true }, { pushed: undefined }]) {
		await openIngest(page, { ...PUBLISHED, ...ending });
		await publish(page);
		await expect(page.locator('#publish-status')).toHaveText('Saved, push not confirmed');
		await expect(page.locator('#progress-log .log-done')).toContainText('not confirmed');
		await page.unrouteAll();
	}
});

test('@ci ingest: a push to another branch that was not confirmed does not point to the live site', async ({ page }) => {
	await openIngest(page, { ...PUBLISHED, pushed: false, pushFailed: true, otherBranch: 'preview/x' });
	await publish(page);
	await expect(page.locator('#progress-log .log-done')).toContainText('the live site shows only what is on main');
	await expect(page.locator('#progress-log .log-done')).not.toContainText('/gallery/');
});

test('@ci ingest: an image that was not pushed is not called published', async ({ page }) => {
	await openIngest(page, { ...PUBLISHED, pushed: false });
	await publish(page);
	await expect(page.locator('#publish-status')).toHaveText('Saved, not pushed');
	await expect(page.locator('#progress-log .log-done')).toContainText('saved on this computer as /gallery/test-nebula/, but not pushed');
	await expect(page.locator('#progress-log')).not.toContainText('published as');
});

test('@ci ingest: a push to another branch than main is not called published', async ({ page }) => {
	await openIngest(page, { ...PUBLISHED, otherBranch: 'preview/viewer' });
	await publish(page);
	await expect(page.locator('#publish-status')).toHaveText('Pushed to preview/viewer, not the live site');
	await expect(page.locator('#progress-log .log-done')).toContainText('was pushed to the branch "preview/viewer"');
	await expect(page.locator('#progress-log')).not.toContainText('published as');
});

test('@ci ingest: a version of a draft is not called published', async ({ page }) => {
	await openIngest(page, { ...PUBLISHED, draft: true });
	await publish(page);
	await expect(page.locator('#publish-status')).toHaveText('Pushed as a draft, not shown');
	await expect(page.locator('#progress-log .log-done')).toContainText('the site does not show it until');
	await expect(page.locator('#progress-log')).not.toContainText('published as');
});

test('@ci ingest: Cancel appears only once there is a job to cancel', async ({ page }) => {
	let finishUpload;
	await openIngest(page, { type: 'step', message: 'Working' }, new Promise(resolve => { finishUpload = resolve; }));
	await publish(page);
	await expect(page.locator('#publish-status')).toHaveText('Uploading files...');
	await expect(page.locator('#btn-cancel')).toBeHidden();
	finishUpload();
	await expect(page.locator('#btn-cancel')).toBeVisible();
	await expect(page.locator('#btn-cancel')).toBeEnabled();
});

test('@ci ingest: a late answer to a cancel leaves the next job its Cancel button', async ({ page }) => {
	for (const answer of [{ status: 200, json: {} }, { status: 404, json: { error: 'gone' } }, null]) {
		await openIngest(page);
		let asked, reply;
		const requested = new Promise(resolve => { asked = resolve; });
		const held = new Promise(resolve => { reply = resolve; });
		await page.route('**/api/jobs/job-a', async route => { asked(); await held; await (answer ? route.fulfill(answer) : route.abort()); });
		const state = page.evaluate(async () => {
			const button = document.getElementById('btn-cancel');
			activeJobId = 'job-a';
			button.classList.add('visible');
			const cancelling = cancelJob();
			// job-a ends by itself, job-b starts, and its own cancel is on its way
			// (which is why the button is off) before the answer arrives.
			activeJobId = 'job-b';
			await cancelling;
			return { visible: button.classList.contains('visible'), disabled: button.disabled, log: document.getElementById('progress-log').textContent };
		});
		await requested;
		reply();
		const after = await state;
		expect(after.visible).toBe(true);
		expect(after.disabled).toBe(true);
		expect(after.log).not.toContain('Cancel');
		await page.unrouteAll();
	}
});

test('@ci ingest: after a lost connection a reload can still find the job', async ({ page }) => {
	const marker = () => page.evaluate(() => sessionStorage.getItem('ingest-active-job'));
	const status = page.locator('#publish-status');

	// The connection drops and stays down. The first answer only shortens the
	// browser's own wait between its retries.
	await openIngest(page);
	let streams = 0;
	await page.route('**/api/progress/**', route => streams++ ? route.abort()
		: route.fulfill({ contentType: 'text/event-stream', body: 'retry: 20\ndata: {"type":"step","message":"working"}\n\n' }));
	await publish(page);
	await expect(status).toContainText('Lost connection');
	expect(await marker()).toBe('job-1');

	// The server answers, but not with the job: a new job keeps its marker, and a
	// job that a reload could not find is forgotten.
	await page.unrouteAll();
	await openIngest(page);
	await page.evaluate(() => sessionStorage.clear());
	await page.route('**/api/progress/**', route => route.fulfill({ status: 404, json: {} }));
	await publish(page);
	await expect(status).toContainText('Connection lost');
	expect(await marker()).toBe('job-1');
	await page.reload();
	await expect(status).toContainText('no longer available');
	expect(await marker()).toBe(null);
});

// ── Restore: brings back an earlier visit's settings and replaces nothing ─────

// Types a title and leaves the field, which triggers the offer.
async function enterTitle(page, title) {
	await page.locator('#f-title').fill(title);
	await page.locator('#f-title').blur();
}
// Stores settings as an earlier publish would have left them.
const seed = (page, title, settings) => page.evaluate(([key, value]) => localStorage.setItem(key, value),
	[`ingest-form-${title.toLowerCase()}`, JSON.stringify(settings)]);
const stored = (page, title) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), `ingest-form-${title.toLowerCase()}`);
const restoreButton = page => page.getByRole('button', { name: 'Restore', exact: true });
const FULL = { telescope: 'Eon 70', camera: 'QHY 268M', tags: ['emission-nebula'], catalogs: ['messier'],
	filterRows: [{ name: 'Ha', frames: '20', minutes: '100' }], gitpush: false, featured: true };

test('@ci ingest: Restore fills an empty form, but leaves the option switches', async ({ page }) => {
	await openIngest(page);
	await seed(page, 'Test Nebula', FULL);
	await enterTitle(page, 'Test Nebula');
	await enterTitle(page, 'Test Nebula'); // leaving the title must not overwrite what is on offer
	expect(await stored(page, 'Test Nebula')).toEqual(FULL);
	await restoreButton(page).click();
	await expect(page.locator('#f-telescope')).toHaveValue('Eon 70');
	await expect(page.locator('#f-camera')).toHaveValue('QHY 268M');
	await expect(page.locator('[name="tags"]:checked')).toHaveValue('emission-nebula');
	await expect(page.locator('[name="catalogs"]:checked')).toHaveValue('messier');
	await expect(page.locator('[name="filterName"]')).toHaveValue('Ha');
	await expect(page.locator('[name="filterFrames"]')).toHaveValue('20');
	await expect(page.locator('#opt-gitpush')).toBeChecked();
	await expect(page.locator('#f-featured')).not.toBeChecked();
	// Nothing is left to fill, so it is not offered again.
	await enterTitle(page, 'Test Nebula');
	await expect(page.locator('#restore-banner')).toBeHidden();
});

test('@ci ingest: Restore replaces nothing that is filled in', async ({ page }) => {
	await openIngest(page);
	await seed(page, 'Test Nebula', FULL);
	await page.locator('#f-telescope').fill('Planewave');
	await page.locator('[name="tags"][value="galaxy"]').check({ force: true });
	await page.locator('[name="catalogs"][value="caldwell"]').check({ force: true });
	await page.locator('.add-filter-row').click();
	await page.locator('[name="filterFrames"]').pressSequentially('1e'); // half a number, which reads as blank
	await enterTitle(page, 'Test Nebula');
	await restoreButton(page).click();
	await expect(page.locator('#f-telescope')).toHaveValue('Planewave');
	await expect(page.locator('#f-camera')).toHaveValue('QHY 268M');
	await expect(page.locator('[name="tags"]:checked')).toHaveValue('galaxy');
	await expect(page.locator('[name="catalogs"]:checked')).toHaveValue('caldwell');
	expect(await page.locator('[name="filterFrames"]').evaluate(box => box.validity.badInput)).toBe(true);
	await expect(page.locator('[name="filterName"]')).toHaveValue('');
});

test('@ci ingest: Restore is offered only when it would fill something, and not after Dismiss', async ({ page }) => {
	const banner = page.locator('#restore-banner');
	await openIngest(page);
	await seed(page, 'Blank', { telescope: '', camera: '', tags: [], catalogs: [], filterRows: [], gitpush: true });
	await seed(page, 'Scope', { telescope: 'Eon 70' });
	await seed(page, 'Test Nebula', FULL);
	await enterTitle(page, 'Blank');
	await expect(banner).toBeHidden();
	await page.locator('#f-telescope').fill('Planewave'); // left over from the last picture
	await enterTitle(page, 'Scope');
	await expect(banner).toBeHidden();
	await enterTitle(page, 'Test Nebula');
	await page.getByRole('button', { name: 'Dismiss' }).click();
	await enterTitle(page, 'test nebula'); // the same copy
	await expect(banner).toBeHidden();
	expect(await stored(page, 'Test Nebula')).toEqual(FULL);
	await page.reload();
	await enterTitle(page, 'Test Nebula');
	await expect(banner).toBeVisible();
});

test('@ci ingest: a title that comes from a TIF gets the offer too', async ({ page }) => {
	await openIngest(page);
	await seed(page, 'Test Nebula', FULL);
	await page.route('**/api/metadata', route => route.fulfill({ json: { object: 'Test Nebula' } }));
	await page.locator('[name="tif"]').setInputFiles({ name: 'a.tif', mimeType: 'image/tiff', buffer: Buffer.from('x') });
	await expect(page.locator('#restore-banner')).toBeVisible();
});

test('@ci ingest: Publish saves the settings, and nothing after it does', async ({ page }) => {
	let finish;
	const held = new Promise(resolve => { finish = resolve; });
	await openIngest(page);
	await page.route('**/api/progress/**', async route => {
		await held;
		await route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(PUBLISHED)}\n\n` });
	});
	await page.locator('#f-telescope').fill('Eon 70');
	await page.locator('.add-filter-row').click();
	await page.locator('[name="filterFrames"]').fill('7'); // the filter's name is still missing
	await publish(page);
	await expect(page.locator('#btn-cancel')).toBeVisible();
	const saved = await stored(page, 'Test Nebula');
	expect(saved.telescope).toBe('Eon 70');
	expect(saved.filterRows).toEqual([{ name: '', frames: '7', minutes: '' }]);

	// The next picture's equipment, while the old title is still there and the job runs.
	await page.locator('#f-telescope').fill('Planewave');
	await enterTitle(page, 'Test Nebula');
	finish();
	await expect(page.locator('#publish-status')).toContainText('Published');
	await enterTitle(page, 'Test Nebula');
	expect(await stored(page, 'Test Nebula')).toEqual(saved);
});

test('@ci ingest: Publish replaces only the saved settings that are filled in', async ({ page }) => {
	const { gitpush, featured, ...settings } = FULL;
	let posts = 0;
	await openIngest(page);
	page.on('request', request => { if (request.url().endsWith('/api/process')) posts++; });
	await seed(page, 'Test Nebula', FULL);
	await enterTitle(page, 'Test Nebula');
	await expect(page.locator('#restore-banner')).toBeVisible();
	await page.locator('#f-telescope').fill('Planewave');
	await publish(page);
	await expect(page.locator('#publish-status')).toContainText('Published');
	expect(await stored(page, 'Test Nebula')).toMatchObject({ ...settings, telescope: 'Planewave' });
	await expect(page.locator('#restore-banner')).toBeVisible(); // the camera can still be filled in

	// A variant of another picture, with this title left over in its field.
	await page.evaluate(() => { document.getElementById('f-mode').value = 'add-variant'; enablePictureFields(false, true); });
	await page.locator('#f-telescope').fill('Third');
	await page.locator('[name="jpg"]').setInputFiles({ name: 'b.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') });
	await page.locator('#btn-publish').click();
	await expect.poll(() => posts).toBe(2);
	expect((await stored(page, 'Test Nebula')).telescope).toBe('Planewave');
});

test('@ci ingest: an offer with nothing left to fill goes when Publish is pressed', async ({ page }) => {
	await openIngest(page);
	await seed(page, 'Test Nebula', { telescope: 'Eon 70' });
	await enterTitle(page, 'Test Nebula');
	await expect(page.locator('#restore-banner')).toBeVisible();
	await page.locator('#f-telescope').fill('Planewave');
	await page.locator('#f-distance').fill('2,400');
	await page.locator('[name="jpg"]').setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') });
	await page.locator('#btn-publish').click();
	await expect(page.locator('#restore-banner')).toBeHidden();
});
