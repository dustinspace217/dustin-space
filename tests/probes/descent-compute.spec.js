/**
 * Exercise the vendored computation with the portfolio's real CSP. Eleventy's
 * local server does not apply Pages _headers, so the navigation response gets
 * that policy explicitly. A plain-server test missed the blocked module worker.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

test('@ci Descent computes its corrected result under the portfolio CSP', async ({ page }) => {
	test.setTimeout(45000);
	const headers = fs.readFileSync(path.resolve(__dirname, '../../src/_headers'), 'utf8');
	const csp = headers.match(/^\s+Content-Security-Policy: (.+)$/m)[1];
	await page.route('**/descent/', async route => {
		const response = await route.fetch();
		await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
	});
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const errors = [];
	let startedWorkers = 0;
	page.on('pageerror', error => errors.push(error.message));
	page.on('worker', () => { startedWorkers++; });
	const response = await page.goto('/descent/');
	expect(response.headers()['content-security-policy']).toBe(csp);
	await expect(page.locator('#stage')).toBeVisible({ timeout: 40000 });
	// The ladder has five steps since the 2026-12-24 correction (0.43 was wrong).
	await page.locator('[data-step="4"]').click();
	await expect(page.locator('#mi-value')).toHaveText('0.24');
	await expect(page.locator('#summary-body')).toContainText('400 pairs');
	// Every shuffle of the last step is exact now, so no approximation note may show.
	await expect(page.locator('#rung-failed-nulls')).toBeHidden();
	await expect(page.locator('#summary-failed-nulls')).toHaveText('');
	await expect(page.getByText('Correction, 24 December 2026.')).toBeVisible();
	await expect(page.locator('#load-failure')).toBeHidden();
	expect(startedWorkers).toBe(1);
	await expect.poll(() => page.workers().length).toBe(0);
	expect(errors).toEqual([]);
});
