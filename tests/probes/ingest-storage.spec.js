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

test('@ci ingest: full storage is reported beside the title and keeps the form', async ({ page }) => {
	const pageErrors = await openIngest(page);
	await fillStorage(page);
	await page.locator('#f-telescope').fill('Eon 70');
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();

	const notice = page.locator('#storage-error');
	await expect(notice).toBeVisible();
	await expect(notice).toContainText('not saved');
	await expect(notice).toContainText('storage for this page is full');
	// Making room saves nothing by itself, so the notice must say how to retry.
	await expect(notice).toContainText('then click in the Title field and out again to save');
	// Someone returning to the title by keyboard must hear the notice too.
	await expect(page.locator('#f-title')).toHaveAccessibleDescription(/not saved/);
	await expect(page.locator('#f-telescope')).toHaveValue('Eon 70');
	await expect(page.locator('#f-title')).toHaveValue('Test Nebula');

	// Once there is room again, the next save works and the notice goes away.
	await page.evaluate(() => localStorage.clear());
	await page.locator('#f-title').focus();
	await page.locator('#f-title').blur();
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
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();
	await expect(page.locator('#storage-error')).toContainText('blocking storage');
	await expect(page.locator('#f-title')).toHaveValue('Test Nebula');
	expect(pageErrors).toEqual([]);
});

test('@ci ingest: a failed save after publishing does not hide that it published', async ({ page }) => {
	const pageErrors = await openIngest(page);
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-distance').fill('2,400');
	await page.locator('#f-telescope').fill('Eon 70');
	await page.locator('[name="jpg"]').setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') });
	await fillStorage(page);
	// Records text in the order it reaches the notice and the log. Both are live
	// regions, so a failed save written first could be read out before "Done!".
	await page.evaluate(() => {
		window.announced = [];
		const observer = new MutationObserver(records => records.forEach(record =>
			record.addedNodes.forEach(node => window.announced.push(node.textContent))));
		for (const id of ['storage-error', 'progress-log']) observer.observe(document.getElementById(id), { childList: true });
	});
	await page.locator('#btn-publish').click();

	await expect(page.locator('#publish-status')).toHaveText('✓ Published');
	await expect(page.locator('#progress-log .log-done')).toContainText('published as /gallery/test-nebula/');
	await expect(page.locator('#progress-log .log-warn')).toContainText('not saved');
	const announced = await page.evaluate(() => window.announced);
	const done = announced.findIndex(text => text.includes('Done!'));
	const notSaved = announced.findIndex(text => text.includes('not saved'));
	expect(done, 'the publish is announced').toBeGreaterThanOrEqual(0);
	expect(done, 'the publish must be announced before the failed save').toBeLessThan(notSaved);
	await expect(page.locator('#btn-publish')).toBeEnabled();
	await expect(page.locator('#f-telescope')).toHaveValue('Eon 70');
	expect(pageErrors).toEqual([]);
});

test('@ci ingest: a working save shows no storage notice', async ({ page }) => {
	await openIngest(page);
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();
	expect(await page.evaluate(() => localStorage.getItem('ingest-form-test nebula'))).toBeTruthy();
	await expect(page.locator('#storage-error')).toHaveText('');
});

test('@ci ingest: emptying the title clears the storage notice', async ({ page }) => {
	await openIngest(page);
	await fillStorage(page);
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();
	await expect(page.locator('#storage-error')).toContainText('not saved');
	// With no title there is nothing to save, so nothing can have failed.
	await page.locator('#f-title').fill('');
	await page.locator('#f-title').blur();
	await expect(page.locator('#storage-error')).toHaveText('');
});

test('@ci ingest: any other storage failure shows the reason the browser gave', async ({ page }) => {
	await page.addInitScript(() => {
		Storage.prototype.setItem = () => { throw new DOMException('The disk failed.', 'UnknownError'); };
	});
	await openIngest(page);
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();
	await expect(page.locator('#storage-error')).toContainText('the browser reported "The disk failed."');
});

test('@ci ingest: Restore says so when the saved settings are gone', async ({ page }) => {
	await openIngest(page);
	// Smaller than a real save, so replacing it needs room that full storage lacks.
	await page.evaluate(() => localStorage.setItem('ingest-form-test nebula', '{"telescope":"Eon 70"}'));
	await fillStorage(page);
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-title').blur();
	await expect(page.locator('#restore-banner')).toBeVisible();
	// The full-storage notice tells the user to clear the site data, which removes
	// the copy this banner is offering.
	await page.evaluate(() => localStorage.clear());
	await page.getByRole('button', { name: 'Restore', exact: true }).click();
	await expect(page.locator('#storage-error')).toHaveText('No saved settings could be read for this title.');
});

// Fills in the three required fields and clicks Publish.
async function publish(page) {
	await page.locator('#f-title').fill('Test Nebula');
	await page.locator('#f-distance').fill('2,400');
	await page.locator('[name="jpg"]').setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpg') });
	await page.locator('#btn-publish').click();
}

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
