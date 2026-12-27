/**
 * Runs the real ingest pipeline and gallery writer in a temporary project.
 * Image generation and R2 are faked; git commits run only in that project.
 * This catches overwrites and staging mistakes that orchestration spies miss.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Copies the small library into a disposable project so its real __dirname
// paths stay off the working tree. Receives test cleanup and initial data;
// returns the real modules, fake R2 store, and an end-to-end job runner.
function fixture(t, initial = []) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-publish-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const lib = path.join(root, 'ingest/lib');
	fs.mkdirSync(lib, { recursive: true });
	const source = path.resolve(__dirname, '../ingest/lib');
	const files = fs.readdirSync(source).filter(name => name.endsWith('.js'));
	assert.ok(files.length <= 40, 'bound the copied library inventory');
	for (const name of files) fs.copyFileSync(path.join(source, name), path.join(lib, name));
	fs.mkdirSync(path.join(root, 'ingest/public/js'), { recursive: true });
	fs.copyFileSync(path.join(source, '../public/js/distance.js'), path.join(root, 'ingest/public/js/distance.js'));
	fs.symlinkSync(path.resolve(__dirname, '../ingest/node_modules'), path.join(root, 'ingest/node_modules'), 'dir');
	const galleryDir = path.join(root, 'src/assets/img/gallery');
	const imagesPath = path.join(root, 'src/_data/images.json');
	fs.mkdirSync(galleryDir, { recursive: true });
	fs.mkdirSync(path.dirname(imagesPath), { recursive: true });
	fs.writeFileSync(imagesPath, JSON.stringify(initial));
	const pipeline = require(path.join(lib, 'pipeline'));
	const gallery = require(path.join(lib, 'gallery'));
	const { jobs } = require(path.join(lib, 'jobs'));
	assert.equal(gallery.IMAGES_JSON, imagesPath, 'the real gallery must stay inside scratch');
	const remote = new Map();
	let sequence = 0;
	// Copy tagged bytes instead of encoding images; callers inspect every output
	// to prove one valid ingest cannot alter a previous ingest's assets.
	const generate = async (input, output) => fs.copyFileSync(input, output);
	// Runs one job using the real writer, with optional failures at DI seams.
	// Receives form fields and source bytes; returns the terminal event and trace.
	async function run(body, bytes = 'image', overrides = {}) {
		// Unique across test runs too: the job's temp folder is named after it.
		const id = `${path.basename(root)}-${++sequence}`;
		const input = path.join(root, `${id}.jpg`);
		const tif = path.join(root, `${id}.tif`);
		fs.writeFileSync(input, bytes);
		fs.writeFileSync(tif, bytes);
		jobs.set(id, { events: [], listeners: [], status: 'running', cancelled: false });
		await pipeline.runPipeline(id, { jpg: [{ path: input }], tif: [{ path: tif }], ...(overrides.xisf && { xisf: [{ path: overrides.xisf }] }) }, {
			title: 'Nebula', date: '2026-09-04', distance: '2,400', platesolve: 'false', simbad: 'false',
			dzi: 'true', gitpush: 'false', ...body,
		}, {
			generatePreviewWebp: generate, generatePreview1200Webp: generate,
			generateThumbWebp: generate, getImageDimensions: async () => ({ width: 2400, height: 1600 }),
			run: async () => ({ stdout: '', error: null }),
			generateDzi: async (src, dest) => fs.copyFileSync(src, `${dest}.dzi`),
			uploadDziToR2: async dir => {
				const keys = fs.readdirSync(dir);
				assert.equal(keys.length, 1, 'the fake DZI generator writes one descriptor');
				for (const key of keys) remote.set(`https://tiles.dustin.space/${key}`, fs.readFileSync(path.join(dir, key), 'utf8'));
				return { uploadedKeys: keys, failed: [] };
			}, ...overrides,
		});
		const events = jobs.get(id).events.map(line => JSON.parse(line.slice(6).trim()));
		jobs.delete(id);
		const done = events.find(e => e.type === 'done');
		assert.ok(done, 'every job must emit a terminal event');
		assert.equal(events.indexOf(done), events.length - 1, 'one done, and nothing after it: the page has stopped listening');
		return { ...done, events };
	}
	return { root, galleryDir, imagesPath, gallery, remote, run };
}

// Runs bounded, local git operations for the isolation test. Receives the
// scratch repository and arguments; returns stdout and throws on any failure.
// Both identity fields are test labels and contain no person's address.
function git(root, args) {
	return execFileSync('git', ['-C', root, '-c', 'user.name=Ingest Test', '-c', 'user.email=ingest-test',
		'-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 10000 });
}

test('ingest: two variants can use v2 without changing each other’s preview, thumbnail, or DZI', async t => {
	const f = fixture(t, [{ slug: 'nebula', title: 'Nebula', variants: [
		{ id: 'hoo', revisions: [] }, { id: 'sho', revisions: [] },
	] }]);
	for (const variantId of ['hoo', 'sho']) {
		const result = await f.run({ mode: 'add-revision', parentSlug: 'nebula', parentVariantId: variantId, revisionId: 'v2' }, variantId);
		assert.equal(result.error, undefined, result.error);
	}
	const variants = f.gallery.loadGallery()[0].variants;
	for (const variant of variants) {
		const revision = variant.revisions[0];
		for (const field of ['thumbnail', 'preview_url', 'preview_1200_url']) {
			assert.equal(fs.readFileSync(path.join(f.root, 'src', revision[field]), 'utf8'), variant.id,
				`${variant.id} keeps its own ${field} bytes`);
		}
		assert.equal(f.remote.get(revision.dzi_url), variant.id, 'the uploaded DZI stays distinct too');
	}
	assert.notEqual(variants[0].revisions[0].preview_url, variants[1].revisions[0].preview_url);
	assert.notEqual(variants[0].revisions[0].dzi_url, variants[1].revisions[0].dzi_url);
});

test('ingest: ambiguous names cannot overwrite any existing output or gallery asset reference', async t => {
	// Each case has a unique target ID but aliases an existing asset namespace.
	// Missing local files still need protection when images.json references them.
	const cases = ['file', 'thumbnail', 'preview_url', 'preview_1200_url', 'dzi_url', 'annotated_dzi_url'];
	for (const field of cases) {
		await t.test(field, async sub => {
			const url = field.endsWith('dzi_url') ? 'https://tiles.dustin.space/nebula-hoo-v2.dzi'
				: `/assets/img/gallery/nebula-hoo-v2-${field === 'thumbnail' ? 'thumb' : field === 'preview_1200_url' ? 'preview-1200' : 'preview'}.webp`;
			const existing = { id: 'hoo', revisions: [{ id: 'legacy', [field === 'file' ? 'note' : field]: url }] };
			const f = fixture(sub, [{ slug: 'nebula', title: 'Nebula', variants: [existing] }]);
			const before = fs.readFileSync(f.imagesPath, 'utf8');
			const existingPath = path.join(f.galleryDir, 'nebula-hoo-v2-preview.webp');
			if (field === 'file') fs.writeFileSync(existingPath, 'original');
			const result = await f.run({ mode: 'new-target', slug: 'nebula-hoo-v2' });
			assert.match(result.error, /asset.*already|already.*asset/i);
			assert.equal(fs.readFileSync(f.imagesPath, 'utf8'), before);
			assert.equal(f.remote.size, 0, 'collision is rejected before the R2 upload');
			if (field === 'file') assert.equal(fs.readFileSync(existingPath, 'utf8'), 'original');
		});
	}
});

test('ingest: a DZI-only collision does not reject a job that writes only WebPs', async t => {
	const f = fixture(t, [{ slug: 'older', title: 'Older', variants: [{ id: 'default',
		dzi_url: 'https://tiles.dustin.space/nebula.dzi', revisions: [],
	}] }]);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false' });
	assert.equal(result.error, undefined, result.error);
	assert.equal(f.remote.size, 0);
});

test('ingest: rechecks asset destinations inside the gallery mutex before renaming', async t => {
	const f = fixture(t);
	const destination = path.join(f.galleryDir, 'nebula-preview.webp');
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false' }, 'replacement', {
		addTarget: async (entry, onCommit, onRollback) => {
			// A completed writer appears after preflight but before this commit.
			fs.writeFileSync(destination, 'concurrent winner');
			return f.gallery.addTarget(entry, onCommit, onRollback);
		},
	});
	assert.match(result.error, /asset.*already|already.*asset/i);
	assert.equal(fs.readFileSync(destination, 'utf8'), 'concurrent winner');
	assert.deepEqual(f.gallery.loadGallery(), []);
});

test('ingest: one commit contains JSON and assets while unrelated staged work stays staged', async t => {
	const existingAsset = 'src/assets/img/gallery/published-preview.webp';
	const f = fixture(t, [{ slug: 'published', title: 'Published', variants: [{
		id: 'default', preview_url: existingAsset.slice(3), revisions: [],
	}] }]);
	git(f.root, ['init', '--quiet']);
	fs.writeFileSync(path.join(f.root, existingAsset), 'already published');
	fs.writeFileSync(path.join(f.root, 'unrelated.txt'), 'before');
	git(f.root, ['add', 'src/_data/images.json', existingAsset, 'unrelated.txt']);
	git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
	fs.writeFileSync(path.join(f.root, 'unrelated.txt'), 'staged change');
	git(f.root, ['add', 'unrelated.txt']);
	let pushes = 0;
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'new image', {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: async (command, args, opts) => {
			assert.equal(command, 'git');
			assert.deepEqual(args.slice(0, 2), ['-C', f.root]);
			assert.equal(opts.timeout, args[2] === 'push' ? 120000 : 60000, 'each subprocess receives its time limit');
			if (args[2] === 'push') { pushes++; return ''; } // Never contact a remote.
			return git(f.root, args.slice(2));
		},
	});
	assert.equal(result.error, undefined, result.error);
	assert.equal(pushes, 1);
	assert.deepEqual(git(f.root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).trim().split('\n'), [
		'src/_data/images.json', 'src/assets/img/gallery/nebula-preview-1200.webp',
		'src/assets/img/gallery/nebula-preview.webp', 'src/assets/img/gallery/nebula-thumb.webp',
	]);
	assert.equal(git(f.root, ['show', 'HEAD:unrelated.txt']), 'before');
	assert.equal(git(f.root, ['show', ':unrelated.txt']), 'staged change');
	assert.equal(git(f.root, ['diff', '--cached', '--name-only']).trim(), 'unrelated.txt');
});

test('ingest: refuses to publish another capture’s JSON without its uncommitted assets', async t => {
	for (const timing of ['before publishing', 'during the production build']) {
		await t.test(timing, async sub => {
			const f = fixture(sub);
			git(f.root, ['init', '--quiet']);
			fs.writeFileSync(path.join(f.root, 'unrelated.txt'), 'before');
			git(f.root, ['add', 'src/_data/images.json', 'unrelated.txt']);
			git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
			const originalHead = git(f.root, ['rev-parse', 'HEAD']);
			fs.writeFileSync(path.join(f.root, 'unrelated.txt'), 'staged change');
			git(f.root, ['add', 'unrelated.txt']);
			const calls = [];
			// Capture B is deliberately local-only. Its image files exist on disk,
			// so a successful build alone cannot prove the commit will contain them.
			const saveB = async () => {
				const result = await f.run({ mode: 'new-target', slug: 'image-b', dzi: 'false' });
				assert.equal(result.error, undefined, result.error);
			};
			if (timing === 'before publishing') await saveB();
			const result = await f.run({ mode: 'new-target', slug: 'image-a', gitpush: 'true', dzi: 'false' }, 'a', {
				validateBuild: async () => {
					if (timing === 'during the production build') await saveB();
					return { ok: true };
				},
				runOrThrow: async (command, args) => {
					assert.equal(command, 'git');
					assert.deepEqual(args.slice(0, 2), ['-C', f.root]);
					calls.push(args[2]);
					if (args[2] === 'push') return ''; // Never contact a remote.
					return git(f.root, args.slice(2));
				},
			});
			assert.match(result.error, /unpublished.*assets/i);
			for (const suffix of ['thumb.webp', 'preview.webp', 'preview-1200.webp']) {
				assert.ok(result.error.includes(`src/assets/img/gallery/image-b-${suffix}`));
				assert.ok(fs.existsSync(path.join(f.galleryDir, `image-b-${suffix}`)), 'B stays available locally');
			}
			assert.equal(git(f.root, ['rev-parse', 'HEAD']), originalHead, 'refusal makes no commit');
			assert.deepEqual(calls, ['rev-parse', 'ls-tree'], 'refusal precedes git add, commit, and push');
			assert.equal(git(f.root, ['diff', '--cached', '--name-only']).trim(), 'unrelated.txt');
			assert.equal(git(f.root, ['show', ':unrelated.txt']), 'staged change');
			assert.deepEqual(f.gallery.loadGallery().map(target => target.slug).sort(), ['image-a', 'image-b']);
		});
	}
});

test('ingest: a draft without its files does not stop another picture from being published', async t => {
	const f = fixture(t, [{ slug: 'later', title: 'Later', published: false, variants: [{ id: 'default', thumbnail: '/assets/img/gallery/later-thumb.jpg', preview_url: null, revisions: [] }] }]);
	git(f.root, ['init', '--quiet']);
	git(f.root, ['add', 'src/_data/images.json']);
	git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
	const publish = {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: async (command, args) => args[2] === 'push' ? '' : git(f.root, args.slice(2)),
	};
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true', dzi: 'false' }, 'a', publish);
	assert.equal(result.error, undefined);
	assert.match(git(f.root, ['log', '-1', '--format=%s']), /Add image: Nebula/);
	const drafts = r => r.events.filter(event => event.type === 'warn' && /"later" is a draft/.test(event.message)).length;
	assert.deepEqual([drafts(result), result.pushed, result.draft], [0, true, false]);
	const wide = await f.run({ mode: 'add-variant', parentSlug: 'later', variantId: 'wide', gitpush: 'true', dzi: 'false' }, 'b', publish);
	assert.deepEqual([wide.error, drafts(wide), wide.pushed, wide.draft], [undefined, 1, true, true], 'pushed, but nobody sees it yet');
});

test('ingest: a writer waits through commit but finishes during a stalled push', { timeout: 5000 }, async t => {
	const f = fixture(t);
	git(f.root, ['init', '--quiet']);
	git(f.root, ['add', 'src/_data/images.json']);
	git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
	let writer;
	let pushes = 0;
	let finishPush, startedPush;
	const pendingPush = new Promise(resolve => { finishPush = resolve; });
	const atPush = new Promise(resolve => { startedPush = resolve; });
	const publishing = f.run({ mode: 'new-target', slug: 'image-a', gitpush: 'true', dzi: 'false' }, 'a', {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: async (command, args, opts) => {
			assert.equal(command, 'git');
			assert.deepEqual(args.slice(0, 2), ['-C', f.root]);
			if (args[2] === 'ls-tree') {
				let queued;
				const atWrite = new Promise(resolve => { queued = resolve; });
				writer = f.run({ mode: 'new-target', slug: 'image-b', dzi: 'false' }, 'b', {
					addTarget: (entry, onCommit, onRollback) => {
						const pending = f.gallery.addTarget(entry, onCommit, onRollback);
						queued();
						return pending;
					},
				});
				await atWrite;
			}
			if (args[2] === 'commit') {
				assert.deepEqual(JSON.parse(fs.readFileSync(f.imagesPath, 'utf8')).map(target => target.slug), ['image-a'],
					'the queued writer cannot change the JSON being committed');
			}
			if (args[2] === 'push') {
				pushes++;
				assert.equal(opts.timeout, 120000);
				startedPush();
				await pendingPush;
				throw Object.assign(new Error('git push ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true });
			}
			return git(f.root, args.slice(2));
		},
	});
	try {
		await atPush;
		assert.ok(writer, 'the second writer reached the mutex');
		assert.equal((await writer).error, undefined, 'the writer finishes before push is released');
		assert.deepEqual(f.gallery.loadGallery().map(target => target.slug), ['image-b', 'image-a']);
	} finally {
		finishPush();
	}
	const result = await publishing;
	assert.equal(result.error, undefined, 'a failed push keeps the successful local commit');
	assert.ok(result.events.some(event => event.type === 'warn' && /Git push failed:.*ETIMEDOUT.*Check on GitHub.*next one you publish takes it along/s.test(event.message)));
	assert.equal(pushes, 1);
	assert.deepEqual(JSON.parse(git(f.root, ['show', 'HEAD:src/_data/images.json'])).map(target => target.slug), ['image-a']);
});

test('ingest: a timed-out local git command releases the mutex for the next writer', { timeout: 5000 }, async t => {
	const f = fixture(t);
	git(f.root, ['init', '--quiet']);
	git(f.root, ['add', 'src/_data/images.json']);
	git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
	const originalHead = git(f.root, ['rev-parse', 'HEAD']);
	const calls = [];
	const failed = await f.run({ mode: 'new-target', slug: 'image-a', gitpush: 'true', dzi: 'false' }, 'a', {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: async (command, args, opts) => {
			assert.equal(command, 'git');
			assert.deepEqual(args.slice(0, 2), ['-C', f.root]);
			assert.equal(opts.timeout, 60000);
			calls.push(args[2]);
			if (args[2] === 'commit') throw Object.assign(new Error('git commit ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true });
			return git(f.root, args.slice(2));
		},
	});
	assert.match(failed.error, /git commit ETIMEDOUT/);
	assert.deepEqual(calls, ['rev-parse', 'ls-tree', 'rev-parse', 'rev-parse', 'rev-parse', 'add', 'commit', 'rev-parse', 'reset'], 'a timed-out commit must never push, and leaves nothing staged');
	assert.equal(git(f.root, ['rev-parse', 'HEAD']), originalHead);
	const next = await f.run({ mode: 'new-target', slug: 'image-b', dzi: 'false' });
	assert.equal(next.error, undefined, 'a rejected mutex operation must not stall later writes');
	assert.deepEqual(f.gallery.loadGallery().map(target => target.slug), ['image-b', 'image-a']);
});

// ── dates and distance (issue #215) ─────────────────────────────────────────

test('ingest: a new picture gets its finish date, last night and distance', async t => {
	const f = fixture(t);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false', acquired: '2026-08-30', distance: '2.537 million' });
	assert.equal(result.error, undefined, result.error);
	const [target] = f.gallery.loadGallery();
	assert.equal(target.distance_ly, 2537000);
	assert.equal(target.distance_display, '2.5 million ly');
	assert.equal(target.variants[0].date, '2026-09-04');
	assert.equal(target.variants[0].acquired, '2026-08-30');
});

test('ingest: no last night given means no `acquired` at all', async t => {
	const f = fixture(t);
	await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false', acquired: '' });
	assert.equal('acquired' in f.gallery.loadGallery()[0].variants[0], false);
});

test('ingest: the Sun needs no distance', async t => {
	const f = fixture(t);
	const result = await f.run({ mode: 'new-target', slug: 'sun', dzi: 'false', tags: 'solar', distance: '' });
	assert.equal(result.error, undefined, result.error);
	const [target] = f.gallery.loadGallery();
	assert.equal(target.distance_display, '93 million mi');
	assert.ok(target.distance_ly > 0 && target.distance_ly < 1);
});

test('ingest: a bad distance or date stops the job before anything is written or uploaded', async t => {
	for (const [name, fields, message] of [
		['no distance', { distance: '' }, /Distance is missing/],
		['not a number', { distance: 'far away' }, /Distance is missing/],
		['no such day', { acquired: '2026-02-31' }, /last night of exposures "2026-02-31" is not a date/],
		['day and month swapped', { date: '2026-31-08' }, /finish date "2026-31-08" is not a date/],
		['two-digit year', { acquired: '0026-12-20' }, /last night of exposures "0026-12-20" is not a date/],
		['finished in the future', { date: '2062-09-04' }, /in the future/],
		['solar left ticked for a galaxy', { tags: 'galaxy,solar', distance: '' }, /Distance is missing/],
		['distance for the Sun', { tags: 'solar', distance: '93 million' }, /empty for the Sun/],
		['taken after it was finished', { acquired: '2026-09-05' }, /after the finish date/],
	]) {
		await t.test(name, async sub => {
			const f = fixture(sub);
			const result = await f.run({ mode: 'new-target', slug: 'nebula', ...fields });
			assert.match(result.error || '', message);
			assert.equal(result.events.some(e => e.type === 'step'), false, 'nothing was started');
			assert.deepEqual(f.gallery.loadGallery(), []);
			assert.equal(f.remote.size, 0);
			assert.deepEqual(fs.readdirSync(f.galleryDir), []);
		});
	}
});

test('ingest: a variant has its own last night; a revision has none, and needs no distance', async t => {
	const f = fixture(t, [{ slug: 'nebula', title: 'Nebula', variants: [{ id: 'hoo', revisions: [] }] }]);
	const variant = await f.run({ mode: 'add-variant', parentSlug: 'nebula', variantId: 'wide', dzi: 'false', distance: '', acquired: '2026-08-30' });
	assert.equal(variant.error, undefined, variant.error);
	const revision = await f.run({ mode: 'add-revision', parentSlug: 'nebula', parentVariantId: 'hoo', revisionId: 'v2', dzi: 'false', distance: '', acquired: '2026-08-30' });
	assert.equal(revision.error, undefined, revision.error);
	const [hoo, wide] = f.gallery.loadGallery()[0].variants;
	assert.equal(wide.acquired, '2026-08-30');
	assert.equal(wide.date, '2026-09-04');
	assert.equal(hoo.revisions[0].date, '2026-09-04');
	assert.equal('acquired' in hoo.revisions[0], false);
});

test('ingest: cancelling during the tile upload publishes nothing and names the leftover tiles', async t => {
	const f = fixture(t);
	// The fixture loads its own copy of the job store. This flag is what the
	// Cancel button's route sets and what the pipeline checks between steps.
	const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
	const result = await f.run({ mode: 'new-target', slug: 'nebula' }, 'image', {
		uploadDziToR2: async () => {
			for (const job of jobs.values()) job.cancelled = true;
			return { uploadedKeys: ['nebula.dzi', 'nebula_files/0/0_0.webp'], failed: [] };
		},
	});
	assert.equal(result.cancelled, true);
	assert.equal(result.slug, null);
	assert.deepEqual(JSON.parse(fs.readFileSync(f.imagesPath, 'utf8')), [], 'a cancelled image must not reach images.json');
	assert.deepEqual(fs.readdirSync(f.galleryDir), [], 'no finished or temporary WebP may be left behind');
	// The pipeline does not delete tiles it already uploaded, so this warning is
	// how the owner learns what to remove.
	const warning = result.events.find(event => event.type === 'warn' && /orphaned/.test(event.message));
	assert.match(warning.message, /2 tile object.*nebula\.dzi.*nebula_files\//s);
});

test('ingest: a failed images.json write removes its WebPs, so the same slug can be retried', async t => {
	const f = fixture(t);
	// A folder where the writer puts its temporary file makes the real write fail
	// after the WebPs were moved into place, as a full disk would.
	const blocker = `${f.imagesPath}.tmp`;
	fs.mkdirSync(blocker);
	const failed = await f.run({ mode: 'new-target', slug: 'nebula' });
	assert.match(failed.error, /EISDIR/);
	assert.deepEqual(fs.readdirSync(f.galleryDir), []);
	assert.deepEqual(JSON.parse(fs.readFileSync(f.imagesPath, 'utf8')), []);

	fs.rmdirSync(blocker);
	const retried = await f.run({ mode: 'new-target', slug: 'nebula' });
	assert.equal(retried.error, undefined, retried.error);
	assert.equal(f.gallery.loadGallery()[0].slug, 'nebula');
});

test('ingest: only a revision marked final replaces the image visitors see', async t => {
	const f = fixture(t);
	const revise = (revisionId, isFinal) => f.run({ mode: 'add-revision', parentSlug: 'nebula',
		parentVariantId: 'default', revisionId, isFinal }, revisionId);
	const shown = () => {
		const { thumbnail, preview_url, preview_1200_url, dzi_url } = f.gallery.loadGallery()[0].variants[0];
		return { thumbnail, preview_url, preview_1200_url, dzi_url };
	};
	const urls = prefix => ({
		thumbnail: `/assets/img/gallery/${prefix}-thumb.webp`,
		preview_url: `/assets/img/gallery/${prefix}-preview.webp`,
		preview_1200_url: `/assets/img/gallery/${prefix}-preview-1200.webp`,
		dzi_url: `https://tiles.dustin.space/${prefix}.dzi`,
	});
	assert.equal((await f.run({ mode: 'new-target', slug: 'nebula' })).error, undefined);

	assert.equal((await revise('draft', 'false')).error, undefined);
	assert.deepEqual(shown(), urls('nebula'), 'a draft must not change the published image');

	for (const id of ['v2', 'v3']) {
		assert.equal((await revise(id, 'true')).error, undefined);
		assert.deepEqual(shown(), urls(`nebula-default-${id}`));
	}
	const finals = f.gallery.loadGallery()[0].variants[0].revisions.map(r => [r.id, r.is_final]);
	assert.deepEqual(finals, [['v3', true], ['v2', false], ['draft', false]]);
});

test('ingest: typed coordinates and filter rows reach the entry unchanged', async t => {
	const f = fixture(t);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false',
		// 0 is a real position (the equinox, the equator), not a missing one.
		ra_deg: '0', dec_deg: '0',
		// The middle row was added but left without a name. Dropping it must not
		// shift the last row's numbers onto another filter.
		filterName: ['Ha', '', 'OIII'], filterFrames: ['40', '99', '25'], filterMinutes: ['200', '999', '125'],
	});
	assert.equal(result.error, undefined, result.error);
	const [variant] = f.gallery.loadGallery()[0].variants;
	assert.deepEqual([variant.sky.ra_deg, variant.sky.dec_deg], [0, 0]);
	// The form has no field-of-view inputs, only a hint for the plate solver, so
	// without a plate solution the entry carries no field of view.
	assert.deepEqual([variant.sky.fov_w, variant.sky.fov_h], [null, null]);
	assert.deepEqual(variant.acquisition.filters, [
		{ name: 'Ha', frames: 40, minutes: 200 },
		{ name: 'OIII', frames: 25, minutes: 125 },
	]);
});

// Starts a git repository holding the fixture's images.json, plus a runOrThrow
// that records each git step, never contacts a remote, and calls onStep(name)
// first so a test can press Cancel at that moment. branch is the one checked out.
// Returns { calls, runOrThrow }.
function gitFixture(f, onStep = () => {}, branch = 'main') {
	git(f.root, ['init', '--quiet', '-b', branch]);
	git(f.root, ['add', 'src/_data/images.json']);
	git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
	const calls = [];
	return { calls, runOrThrow: async (command, args) => {
		assert.equal(command, 'git');
		assert.deepEqual(args.slice(0, 2), ['-C', f.root]);
		calls.push(args[2]);
		onStep(args[2]);
		return args[2] === 'push' ? '' : git(f.root, args.slice(2));
	} };
}

test('ingest: a cancel before the commit publishes nothing and says what is left', async t => {
	const cases = [['build', true, []], ['build', false, []], ['ls-tree', true, ['rev-parse', 'ls-tree', 'rev-parse', 'rev-parse', 'rev-parse']]];
	for (const [timing, buildOk, expectedCalls] of cases) {
		await t.test(`cancel during ${timing}${buildOk ? '' : ', which then fails'}`, async sub => {
			const f = fixture(sub);
			const serverLog = sub.mock.method(console, 'warn', () => {});
			const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
			let pressed = false; // Cancel is pressed once, so the retry below can finish.
			const cancelAt = step => {
				if (step !== timing || pressed) return;
				pressed = true;
				for (const job of jobs.values()) job.cancelled = true;
			};
			const repo = gitFixture(f, cancelAt);
			const head = git(f.root, ['rev-parse', 'HEAD']);
			const form = { mode: 'new-target', slug: 'nebula', gitpush: 'true' };
			const result = await f.run(form, 'image', {
				validateBuild: async () => { cancelAt('build'); return { ok: buildOk, error: 'made-up build error' }; },
				runOrThrow: repo.runOrThrow,
			});
			assert.equal(result.cancelled, true);
			assert.equal(result.slug, null);
			assert.deepEqual(repo.calls, expectedCalls, 'no git add, commit or push');
			assert.equal(git(f.root, ['rev-parse', 'HEAD']), head);

			// The entry was written before the build, so the user must be told.
			const left = ['nebula-preview.webp', 'nebula-preview-1200.webp', 'nebula-thumb.webp'].map(name => path.join(f.galleryDir, name));
			const warning = result.events.find(event => event.type === 'warn' && event.message.includes(f.imagesPath));
			assert.ok(warning, 'the leftover entry must be reported');
			assert.ok(warning.message.includes('"nebula"'));
			for (const file of left) assert.ok(warning.message.includes(file));
			// The page may be closed by then, so the server log must have it as well.
			assert.ok(serverLog.mock.calls.some(call => call.arguments[0].includes(warning.message)));
			assert.equal(result.events.some(event => /made-up build error/.test(event.message)), !buildOk);

			// Another image is refused, and the advice must not be only to commit this one.
			const other = await f.run({ ...form, slug: 'other' }, 'other', { validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow });
			assert.match(other.error, /other unpublished captures.*if you cancelled that image, remove its entry/s);
			for (const name of fs.readdirSync(f.galleryDir).filter(name => name.startsWith('other'))) fs.unlinkSync(path.join(f.galleryDir, name));

			// Following that message must be enough to publish the same slug again.
			fs.writeFileSync(f.imagesPath, '[]');
			for (const file of left) fs.unlinkSync(file);
			f.remote.clear();
			const retried = await f.run(form, 'image', { validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow });
			assert.equal(retried.error, undefined, retried.error);
			assert.equal(retried.slug, 'nebula');
		});
	}
});

test('ingest: a cancel after the commit has started is reported as too late', async t => {
	for (const timing of ['commit', 'push']) {
		await t.test(`cancel during ${timing}`, async sub => {
			const f = fixture(sub);
			const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
			const repo = gitFixture(f, step => { if (step === timing) for (const job of jobs.values()) job.cancelled = true; });
			const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true', dzi: 'false' }, 'image', {
				validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow,
			});
			assert.deepEqual(repo.calls, ['rev-parse', 'ls-tree', 'rev-parse', 'rev-parse', 'rev-parse', 'add', 'commit', 'push']);
			assert.equal(result.pushed, true, 'without this the page would say "Saved, not pushed"');
			assert.equal(result.otherBranch, undefined, 'main is the live site');
			assert.equal(result.slug, 'nebula');
			assert.ok(result.events.some(event => event.type === 'warn' && /cancel came too late.*pushed and will go live/.test(event.message)));
		});
	}
});

test('ingest: a late cancel with a failed push says the image will still go online', async t => {
	const f = fixture(t);
	const serverLog = t.mock.method(console, 'warn', () => {});
	const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
	const repo = gitFixture(f, step => {
		if (step !== 'push') return;
		for (const job of jobs.values()) job.cancelled = true;
		throw new Error('made-up network failure');
	});
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true', dzi: 'false' }, 'image', {
		validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow,
	});
	assert.equal(result.slug, 'nebula');
	assert.equal(result.pushed, false, 'the page must not say "Published"');
	assert.ok(serverLog.mock.calls.some(call => /Git push failed: made-up network failure/.test(call.arguments[0])));
	assert.ok(result.events.some(event => event.type === 'warn'
		&& /cancel came too late.*push failed, so the next publish or "git push" will put it online/.test(event.message)));
});

test('ingest: a late cancel with "Commit and push" off says that nothing was pushed', async t => {
	const f = fixture(t);
	const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'false' }, 'image', {
		addTarget: async (...args) => {
			await f.gallery.addTarget(...args);
			for (const job of jobs.values()) job.cancelled = true;
		},
	});
	assert.equal(result.slug, 'nebula');
	assert.equal(result.pushed, false);
	assert.ok(result.events.some(event => event.type === 'warn' && /cancel came too late.*saved on this computer and nothing was pushed/.test(event.message)));
});

test('ingest: cancelling a final revision names every field it changed on the variant', async t => {
	for (const isFinal of ['true', 'false']) {
		await t.test(`isFinal ${isFinal}`, async sub => {
			const f = fixture(sub);
			sub.mock.method(console, 'warn', () => {});
			assert.equal((await f.run({ mode: 'new-target', slug: 'nebula' })).error, undefined);
			const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
			const result = await f.run({ mode: 'add-revision', parentSlug: 'nebula', parentVariantId: 'default',
				revisionId: 'v2', isFinal, gitpush: 'true' }, 'v2', {
				validateBuild: async () => { for (const job of jobs.values()) job.cancelled = true; return { ok: true }; },
			});
			assert.equal(result.cancelled, true);
			const warning = result.events.find(event => event.type === 'warn' && event.message.includes(f.imagesPath));
			assert.match(warning.message, /revision "v2" of variant "default" of "nebula"/);
			assert.equal(/earlier fields.*thumbnail, preview_url, preview_1200_url, preview_width, preview_height.*dzi_url.*set is_final back to true/.test(warning.message), isFinal === 'true');
		});
	}
});

test('ingest: the cancel route promises only what the pipeline can still do', async t => {
	const express = require('../ingest/node_modules/express');
	const { jobs } = require('../ingest/lib/jobs');
	const upload = { fields: () => (req, res, next) => next() };
	const app = express().use('/api', require('../ingest/routes/process')({ upload, runPipeline: async () => {} }));
	const server = app.listen(0, '127.0.0.1');
	t.after(() => { server.close(); jobs.delete('job-1'); });
	await new Promise(resolve => server.once('listening', resolve));
	jobs.set('job-1', { events: [], listeners: [], status: 'running', cancelled: false });
	const response = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/job-1`, { method: 'DELETE' });
	assert.equal(response.status, 200);
	assert.equal(jobs.get('job-1').cancelled, true);
	assert.match(jobs.get('job-1').events.join(''), /"type":"cancelled".*Cancel requested/);
});

test('ingest: a failure while moving the WebPs into place removes the ones already moved', async t => {
	const f = fixture(t);
	// No 1200px temporary file, so the second of the three renames fails.
	const failed = await f.run({ mode: 'new-target', slug: 'nebula' }, 'image', { generatePreview1200Webp: async () => {} });
	assert.match(failed.error, /ENOENT/);
	assert.deepEqual(fs.readdirSync(f.galleryDir), []);
	const retried = await f.run({ mode: 'new-target', slug: 'nebula' });
	assert.equal(retried.error, undefined, retried.error);
});

test('ingest: files a failed job could not clean up are named on the page', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	// The second of the three renames fails, and then so does deleting the first file.
	const stuck = path.join(f.galleryDir, 'nebula-preview.webp');
	const { rmSync } = fs;
	t.mock.method(fs, 'rmSync', (target, options) => {
		if (target === stuck) throw new Error('made-up delete failure');
		return rmSync(target, options);
	});
	const failed = await f.run({ mode: 'new-target', slug: 'nebula' }, 'image', { generatePreview1200Webp: async () => {} });
	assert.match(failed.error, /ENOENT/, 'the first error stays the reported one');
	const warnings = failed.events.filter(event => event.type === 'warn').map(event => event.message);
	assert.ok(warnings.some(text => text.includes(stuck) && text.includes('made-up delete failure')));
	assert.ok(warnings.some(text => /Failed after uploading 1 tile object.*nebula\.dzi/.test(text)));
});

test('ingest: tiles are called orphaned only when no saved image uses them', async t => {
	const f = fixture(t);
	const failedBuild = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
		validateBuild: async () => ({ ok: false, error: 'made-up build error' }),
	});
	assert.match(failedBuild.error, /made-up build error/);
	assert.equal(failedBuild.events.some(event => event.type === 'warn' && /orphaned/.test(event.message)), false);

	// An incomplete upload names the tiles in its own error, so no second message.
	const incomplete = await f.run({ mode: 'new-target', slug: 'other' }, 'other', {
		uploadDziToR2: async () => ({ uploadedKeys: ['other.dzi'], failed: ['other_files/0/0_0.webp'] }),
	});
	assert.match(incomplete.error, /now orphaned in R2/);
	// The local images.json cannot show a job that has not saved yet, or an image
	// that is only on main, so the advice to delete depends on both.
	const condition = /only if no other job with this name is running, and no image on the live site or in \S+images\.json uses this name/;
	assert.match(incomplete.error, condition);
	const failed = await f.run({ mode: 'new-target', slug: 'third' }, 'third', { addTarget: async () => { throw new Error('made-up write error'); } });
	assert.match(failed.events.find(event => event.type === 'warn' && /orphaned/.test(event.message)).message, condition);
	assert.equal(incomplete.events.some(event => event.type === 'warn' && /orphaned/.test(event.message)), false);
});

test('ingest: tiles that another job published are never offered for deletion', async t => {
	for (const ending of ['failed', 'cancelled', 'incomplete']) {
		await t.test(`the second job is ${ending}`, async sub => {
			const f = fixture(sub);
			for (const method of ['warn', 'error']) sub.mock.method(console, method, () => {});
			const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
			// While this job uploads, one with the same name uploads and publishes.
			const second = await f.run({ mode: 'new-target', slug: 'nebula' }, 'second', {
				uploadDziToR2: async () => {
					const mine = [...jobs.values()];
					assert.equal((await f.run({ mode: 'new-target', slug: 'nebula' }, 'first')).error, undefined);
					if (ending === 'cancelled') for (const job of mine) job.cancelled = true;
					return { uploadedKeys: ['nebula.dzi'], failed: ending === 'incomplete' ? ['nebula_files/0/0_0.webp'] : [] };
				},
			});
			assert.equal(second.slug, null);
			const said = second.events.map(event => event.message || '').join('\n');
			assert.match(said, /Do not delete them: the image "nebula" in images\.json uses them/);
			assert.doesNotMatch(said, /orphaned|r2 object delete|delete via/);
		});
	}
});

test('ingest: a push from another branch than main is not reported as live', async t => {
	const f = fixture(t);
	const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
	const repo = gitFixture(f, step => { if (step === 'push') for (const job of jobs.values()) job.cancelled = true; }, 'preview/viewer');
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true', dzi: 'false' }, 'image', {
		validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow,
	});
	assert.equal(result.pushed, true);
	assert.equal(result.otherBranch, 'preview/viewer');
	const late = result.events.find(event => event.type === 'warn' && /cancel came too late/.test(event.message));
	assert.match(late.message, /pushed to the branch "preview\/viewer", not to the live site/);
});

test('ingest: a warning from the pre-push hook reaches the page when the push succeeds', async t => {
	const f = fixture(t);
	const repo = gitFixture(f);
	const { runOrThrow } = require(path.join(f.root, 'ingest/lib/exec'));
	// A stand-in for git push: it prints what the hook and git would, then succeeds.
	const script = 'console.error("pre-push: made-up warning\\nTo example.invalid:repo")';
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true', dzi: 'false' }, 'image', {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: (command, args, opts) => args[2] === 'push'
			? runOrThrow(process.execPath, ['-e', script], opts) : repo.runOrThrow(command, args),
	});
	assert.equal(result.pushed, true);
	const warnings = result.events.filter(event => event.type === 'warn').map(event => event.message);
	assert.ok(warnings.includes('pre-push: made-up warning'));
	assert.equal(warnings.some(text => text.includes('example.invalid')), false, 'git\'s own progress is not a warning');
});

test('ingest: a failed commit says the image is saved, and the steps it gives undo that', async t => {
	const f = fixture(t);
	const logged = [];
	for (const method of ['warn', 'error']) t.mock.method(console, method, line => logged.push(line));
	const repo = gitFixture(f, step => { if (step === 'commit') throw new Error('made-up index.lock error'); });
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true', dzi: 'false' }, 'image', {
		validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow,
	});
	assert.match(result.error, /made-up index\.lock error/);
	const warning = result.events.find(event => event.type === 'warn' && event.message.includes(f.imagesPath));
	assert.match(warning.message, /nothing was published.*still saved on this computer/);
	for (const text of [warning.message, 'made-up index.lock error']) {
		assert.ok(logged.some(line => line.includes(text)), 'the page may be closed, so the server log has it too');
	}
	// git add had already staged the file, so the command must undo that as well.
	const staged = () => git(f.root, ['diff', '--cached', '--name-only']).trim();
	assert.equal(staged(), '', 'nothing may wait for the next commit');
	const [, args] = warning.message.match(/"git -C \S+ (restore [^"]+)"/);
	git(f.root, args.split(' '));
	assert.equal(fs.readFileSync(f.imagesPath, 'utf8'), '[]');
	const files = warning.message.match(/Delete these files: (.*?\.webp)\./)[1].split(', ');
	assert.equal(files.length, 3);
	for (const file of files) fs.rmSync(file);
	assert.equal(git(f.root, ['status', '--porcelain', '--', 'src']).trim(), '', 'both steps leave no trace');
});

test('ingest: a typo in images.json is reported with the name of the file', async t => {
	const f = fixture(t);
	t.mock.method(console, 'error', () => {});
	fs.writeFileSync(f.imagesPath, '[{},]');
	const result = await f.run({ mode: 'new-target', slug: 'nebula' });
	assert.ok(result.error.includes(`${f.imagesPath} is not valid JSON`), result.error);
});

test('ingest: files left behind by the cleanup are reported before the job ends', async t => {
	const f = fixture(t);
	t.mock.method(console, 'error', () => {});
	const { rmSync } = fs;
	t.mock.method(fs, 'rmSync', (target, options) => {
		if (target.endsWith('.tif')) throw new Error('made-up delete failure');
		return rmSync(target, options);
	});
	const result = await f.run({ mode: 'new-target', slug: 'nebula' });
	assert.equal(result.slug, 'nebula');
	const order = result.events.map(event => /cleanup left 1 item/.test(event.message) ? 'warning' : event.type);
	assert.deepEqual(order.slice(-2), ['warning', 'done'], 'the page stops listening at done');
});

test('ingest: a saved image keeps its tiles until its entry is removed', async t => {
	for (const ending of ['cancelled', 'failed']) {
		await t.test(`the job is ${ending} during the build`, async sub => {
			const f = fixture(sub);
			for (const method of ['warn', 'error']) sub.mock.method(console, method, () => {});
			const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
			const run = dzi => f.run({ mode: 'new-target', slug: `nebula-${dzi}`, gitpush: 'true', dzi }, 'image', {
				validateBuild: async () => {
					if (ending === 'cancelled') for (const job of jobs.values()) job.cancelled = true;
					return { ok: ending === 'cancelled', error: 'made-up build error' };
				},
			});
			const withTiles = (await run('true')).events.filter(event => event.type === 'warn').map(event => event.message);
			assert.equal(withTiles.some(text => /orphaned/.test(text)), false, 'the saved image still uses them');
			const saved = withTiles.find(text => text.includes('still saved on this computer'));
			assert.match(saved, /\(3\) Only after steps 1 and 2.*r2 object delete \S+\/nebula-true\.dzi.*nebula-true_files\//);
			const withoutTiles = (await run('false')).events.map(event => event.message || '').join('\n');
			assert.doesNotMatch(withoutTiles, /r2 object delete/, 'no tiles were uploaded');
		});
	}
});

test('ingest: a version is not published while its picture never was', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const repo = gitFixture(f);
	const publish = { validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow };
	assert.equal((await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'false' })).error, undefined);
	const head = git(f.root, ['rev-parse', 'HEAD']);
	// A final revision takes over all of the variant's pictures, so the check for
	// missing files alone finds nothing wrong.
	const result = await f.run({ mode: 'add-revision', parentSlug: 'nebula', parentVariantId: 'default', revisionId: 'v2', isFinal: 'true', gitpush: 'true' }, 'v2', publish);
	assert.match(result.error || '', /"nebula" itself was never published/);
	assert.equal(git(f.root, ['rev-parse', 'HEAD']), head);
});

test('ingest: an image removed by hand while its job runs is not called published', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const repo = gitFixture(f);
	const head = git(f.root, ['rev-parse', 'HEAD']);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
		validateBuild: async () => { fs.writeFileSync(f.imagesPath, '[]'); return { ok: true }; }, runOrThrow: repo.runOrThrow,
	});
	assert.match(result.error || '', /no longer in/);
	const said = result.events.map(event => event.message || '').join('\n');
	assert.match(said, /files are still on this computer/);
	assert.doesNotMatch(said, /To remove it|publishing any other image is refused/);
	assert.equal(git(f.root, ['rev-parse', 'HEAD']), head);
});

test('ingest: a cancel while waiting for another job saves nothing', async t => {
	const f = fixture(t);
	t.mock.method(console, 'warn', () => {});
	const { jobs, withImagesMutex } = require(path.join(f.root, 'ingest/lib/jobs'));
	let release;
	const busy = withImagesMutex(() => new Promise(resolve => { release = resolve; }));
	const running = f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false' }, 'image', {
		addTarget: (...args) => {
			const saved = f.gallery.addTarget(...args);          // now waiting for the other job
			for (const job of jobs.values()) job.cancelled = true;
			release();
			return saved;
		},
	});
	const result = await running;
	await busy;
	assert.equal(result.cancelled, true);
	assert.deepEqual(f.gallery.loadGallery(), []);
	assert.deepEqual(fs.readdirSync(f.galleryDir), []);
});

test('ingest: a cancel while tiles are made uploads none', async t => {
	const f = fixture(t);
	const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
	const result = await f.run({ mode: 'new-target', slug: 'nebula' }, 'image', {
		generateDzi: async (src, dest) => { fs.copyFileSync(src, `${dest}.dzi`); for (const job of jobs.values()) job.cancelled = true; },
	});
	assert.equal(result.cancelled, true);
	assert.equal(f.remote.size, 0);
});

test('ingest: a commit that is made although git reports an error is not called uncommitted', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const repo = gitFixture(f);
	const head = git(f.root, ['rev-parse', 'HEAD']);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: async (command, args) => {
			const out = await repo.runOrThrow(command, args);
			if (args[2] === 'commit') throw new Error('made-up: unable to write new index file');
			return out;
		},
	});
	assert.match(result.error, /unable to write new index file/);
	assert.notEqual(git(f.root, ['rev-parse', 'HEAD']), head, 'control: the commit is there');
	const said = result.events.map(event => event.message || '').join('\n');
	assert.match(said, /committed on this computer but was not pushed/);
	assert.doesNotMatch(said, /nothing was published|To remove it/);
	assert.equal(repo.calls.includes('push'), false);
});

test('ingest: nothing is published or staged in the middle of a merge', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const repo = gitFixture(f);
	// A real merge that waits for its commit.
	git(f.root, ['switch', '--quiet', '-c', 'side']);
	git(f.root, ['commit', '--quiet', '--allow-empty', '-m', 'Side']);
	git(f.root, ['switch', '--quiet', 'main']);
	git(f.root, ['merge', '--quiet', '--no-ff', '--no-commit', 'side']);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
		validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow,
	});
	assert.match(result.error || '', /merge, cherry-pick or rebase is in progress/);
	assert.equal(repo.calls.some(call => ['add', 'commit', 'reset', 'push'].includes(call)), false);
});

test('ingest: a failed push from another branch names that branch', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const repo = gitFixture(f, step => { if (step === 'push') throw new Error('made-up: no upstream'); }, 'preview/viewer');
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
		validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow,
	});
	assert.deepEqual([result.pushed, result.pushFailed, result.otherBranch], [false, true, 'preview/viewer']);
});

test('ingest: a new variant of a published picture is published', async t => {
	const f = fixture(t);
	const repo = gitFixture(f);
	const publish = { validateBuild: async () => ({ ok: true }), runOrThrow: repo.runOrThrow };
	assert.equal((await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'a', publish)).pushed, true);
	const result = await f.run({ mode: 'add-variant', parentSlug: 'nebula', variantId: 'wide', gitpush: 'true' }, 'b', publish);
	assert.equal(result.error, undefined, result.error);
	assert.equal(result.pushed, true);
});

test('ingest: a merge started while the job waits, or a stopped cherry-pick, is left alone', async t => {
	for (const kind of ['merge', 'cherry-pick']) {
		await t.test(kind, async sub => {
			const f = fixture(sub);
			for (const method of ['warn', 'error']) sub.mock.method(console, method, () => {});
			fs.writeFileSync(path.join(f.root, 'note.txt'), 'start\n');
			git(f.root, ['init', '--quiet', '-b', 'main']);
			git(f.root, ['add', 'note.txt', 'src/_data/images.json']);
			git(f.root, ['commit', '--quiet', '-m', 'Fixture']);
			git(f.root, ['switch', '--quiet', '-c', 'side']);
			fs.writeFileSync(path.join(f.root, 'note.txt'), 'side\n');
			git(f.root, ['commit', '--quiet', '-am', 'Side']);
			git(f.root, ['switch', '--quiet', 'main']);
			fs.writeFileSync(path.join(f.root, 'note.txt'), 'main\n');
			git(f.root, ['commit', '--quiet', '-am', 'Main']);
			const calls = [];
			const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
				validateBuild: async () => ({ ok: true }),
				runOrThrow: async (command, args) => {
					calls.push(args[2]);
					const out = git(f.root, args.slice(2));
					// Both stop at the conflict in note.txt, after the job looked at the branch.
					if (args[2] === 'ls-tree') assert.throws(() => git(f.root, kind === 'merge' ? ['merge', 'side'] : ['cherry-pick', 'side']));
					return out;
				},
			});
			assert.match(result.error || '', /is in progress/);
			assert.equal(calls.some(call => ['add', 'commit', 'reset', 'push'].includes(call)), false);
		});
	}
});

test('ingest: a commit made by someone else is not taken for this image', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const repo = gitFixture(f);
	const result = await f.run({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, 'image', {
		validateBuild: async () => ({ ok: true }),
		runOrThrow: async (command, args) => {
			if (args[2] === 'commit') {
				git(f.root, ['commit', '--quiet', '--allow-empty', '--only', '-m', 'Someone else']);
				throw new Error('made-up: cannot lock ref HEAD');
			}
			return repo.runOrThrow(command, args);
		},
	});
	assert.match(result.error || '', /cannot lock ref/);
	const said = result.events.map(event => event.message || '').join('\n');
	assert.doesNotMatch(said, /is committed on this computer/);
	assert.match(said, /To remove it/);
	assert.equal(git(f.root, ['diff', '--cached', '--name-only']).trim(), '');
});

test('ingest: a failed preview waits for the other pictures before cleaning up', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	let late;
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false' }, 'image', {
		generatePreviewWebp: async () => { throw new Error('made-up: preview failed'); },
		generateThumbWebp: async (input, output) => {
			await new Promise(resolve => setTimeout(resolve, 60));
			fs.copyFileSync(input, late = output);
		},
	});
	assert.match(result.error, /made-up: preview failed/);
	assert.ok(late, 'the slower picture was finished before the job ended');
	assert.equal(fs.existsSync(late), false, 'and cleaned up');
	assert.deepEqual(fs.readdirSync(f.galleryDir), []);
});

test('ingest: a job looked up after half an hour still has its warnings', t => {
	const f = fixture(t);
	const { jobs, jobEmit, recordTombstone, getTombstone } = require(path.join(f.root, 'ingest/lib/jobs'));
	jobs.set('old', { events: [], listeners: [], status: 'running', cancelled: false });
	jobEmit('old', { type: 'warn', message: 'Git push failed' });
	for (let i = 0; i < 600; i++) jobEmit('old', { type: 'progress', message: `tile ${i}` });
	for (let i = 0; i < 60; i++) jobEmit('old', { type: 'warn', message: `warning ${i}` });
	for (let i = 0; i < 600; i++) jobEmit('old', { type: 'progress', message: `more ${i}` });
	jobEmit('old', { type: 'error', message: 'It broke' });
	jobEmit('old', { type: 'done', slug: 'nebula' });
	recordTombstone('old', jobs.get('old'));
	assert.ok(jobs.get('old').events.length <= 551, 'the live buffer stays bounded');
	const read = id => getTombstone(id).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
	const lines = read('old');
	assert.equal(lines.length, 51, 'the newest 50, and the ending');
	assert.deepEqual(lines.slice(-2), [{ type: 'error', message: 'It broke' }, { type: 'done', slug: 'nebula' }]);

	jobs.set('same', { events: [], listeners: [], status: 'running', cancelled: false });
	for (let i = 0; i < 1200; i++) jobEmit('same', { type: 'warn', message: 'the same' });
	assert.ok(jobs.get('same').events.length <= 551, 'also when all warnings read the same');

	jobs.set('few', { events: [], listeners: [], status: 'running', cancelled: false });
	jobEmit('few', { type: 'warn', message: 'Git push failed' });
	for (let i = 0; i < 600; i++) jobEmit('few', { type: 'progress', message: `tile ${i}` });
	jobEmit('few', { type: 'done', slug: 'nebula' });
	assert.equal(jobs.get('few').events.filter(line => line.includes('Git push failed')).length, 1, 'nor out of a reload before that');
	recordTombstone('few', jobs.get('few'));
	assert.deepEqual(read('few').map(event => event.type), ['warn', 'done'], 'progress does not push a warning out');
});

test('ingest: a failed preview waits for the plate solving before the job ends', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false', platesolve: 'true' }, 'image', {
		generatePreviewWebp: async () => { throw new Error('made-up: preview failed'); },
		getImageDimensions: async () => { await new Promise(resolve => setTimeout(resolve, 60)); return { width: 0, height: 0 }; },
	});
	assert.match(result.error, /made-up: preview failed/);
	assert.ok(result.events.some(event => /Could not read image dimensions/.test(event.message)), 'its messages come before the ending');
});

test('ingest: a failed picture tells the plate solving to stop, and says nothing untrue about it', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	fs.writeFileSync(path.join(f.root, 'ingest/config.json'), JSON.stringify({ astrometry_api_key: 'made-up' }));
	require(path.join(f.root, 'ingest/lib/config')).loadConfig();
	let told = null;
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false', platesolve: 'true' }, 'image', {
		generatePreviewWebp: async () => { await new Promise(resolve => setTimeout(resolve, 20)); throw new Error('made-up: preview failed'); },
		// Still at work: the solving must not have to wait for it.
		generateThumbWebp: async (input, output) => { await new Promise(resolve => setTimeout(resolve, 200)); fs.copyFileSync(input, output); },
		solveWithAstrometry: async (jpg, key, w, h, fov, log, stopped) => {
			assert.equal(stopped(), false);
			await new Promise(resolve => setTimeout(resolve, 80));
			told = stopped();
			return null;
		},
	});
	assert.match(result.error, /made-up: preview failed/);
	assert.equal(told, true);
	assert.ok(!result.events.some(event => /could not solve the field/.test(event.message)));
});

test('ingest: a stopped plate solving sends nothing', async t => {
	const { solveWithAstrometry } = require('../ingest/lib/platesolve');
	const asked = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ status: 'success', session: 's' })));
	assert.equal(await solveWithAstrometry('none.jpg', 'made-up', 1, 1, 1, () => {}, () => true), null);
	assert.equal(asked.mock.callCount(), 0);
	let checks = 0;
	assert.equal(await solveWithAstrometry('none.jpg', 'made-up', 1, 1, 1, () => {}, () => ++checks > 1), null);
	assert.equal(asked.mock.callCount(), 1, 'the login, and no upload');
});

test('ingest: a preview whose size cannot be read stops the plate solving too', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	fs.writeFileSync(path.join(f.root, 'ingest/config.json'), JSON.stringify({ astrometry_api_key: 'made-up' }));
	require(path.join(f.root, 'ingest/lib/config')).loadConfig();
	let told = null;
	const result = await f.run({ mode: 'new-target', slug: 'nebula', dzi: 'false', platesolve: 'true', simbad: 'true' }, 'image', {
		getImageDimensions: async file => /\.webp/.test(file) ? { width: 0, height: 0 } : { width: 2400, height: 1600 },
		solveWithAstrometry: async (jpg, key, w, h, fov, log, stopped) => {
			await new Promise(resolve => setTimeout(resolve, 80));
			told = stopped();
			return { ra_deg: 1, dec_deg: 1, crpix1: 1, crpix2: 1, cd11: 1e-4, cd12: 0, cd21: 0, cd22: 1e-4, pixScaleDeg: 1e-4, pixScaleArcsec: 0.36 };
		},
	});
	assert.match(result.error, /Could not read preview dimensions/);
	assert.equal(told, true);
	assert.ok(!result.events.some(event => /Querying Simbad/.test(event.message)), 'and nothing more is looked up');
});

// ── plate solutions (issue #225) ─────────────────────────────────────────────

test('ingest: a solved picture is stored with its solution', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	fs.writeFileSync(path.join(f.root, 'ingest/config.json'), JSON.stringify({ astrometry_api_key: 'made-up' }));
	require(path.join(f.root, 'ingest/lib/config')).loadConfig();
	const solved = { ra_deg: 10, dec_deg: 20, crpix1: 1200.5, crpix2: 800.5, cd11: -1e-4, cd12: 0, cd21: 0, cd22: -1e-4, pixScaleDeg: 1e-4, pixScaleArcsec: 0.36 };
	const solve = (wcs, height = 1600) => ({ solveWithAstrometry: async () => wcs, getImageDimensions: async () => ({ width: 2400, height }) });
	const stored = (slug = 'nebula', id = 'default') => f.gallery.loadGallery().find(target => target.slug === slug).variants.find(variant => variant.id === id);
	const revise = (revisionId, isFinal, how) => f.run({ mode: 'add-revision', parentSlug: 'nebula', parentVariantId: 'default', revisionId, isFinal, platesolve: 'true' }, revisionId, how);

	assert.equal((await f.run({ mode: 'new-target', slug: 'nebula', platesolve: 'true' }, 'a', solve(solved))).error, undefined);
	const first = { ra_deg: 10, dec_deg: 20, crpix1: 1200.5, crpix2: 800.5, cd11: -1e-4, cd12: 0, cd21: 0, cd22: -1e-4, img_w: 2400, img_h: 1600, pix_scale_arcsec: 0.36 };
	assert.deepEqual(stored().wcs, first);
	const wide = await f.run({ mode: 'add-variant', parentSlug: 'nebula', variantId: 'wide', platesolve: 'true' }, 'b', solve({ ...solved, ra_deg: 11 }));
	assert.equal(wide.error, undefined);
	assert.equal(stored('nebula', 'wide').wcs.ra_deg, 11);
	await f.run({ mode: 'new-target', slug: 'unsolved', platesolve: 'true' }, 'c', solve(null));
	assert.equal('wcs' in stored('unsolved'), false);

	// The page compares the shape of what it shows, so a revision leaves this alone.
	const cropped = result => result.events.filter(event => event.type === 'warn' && /cropped differently/.test(event.message)).map(event => event.message.match(/\((\d+ x \d+)\) from .* \((\d+ x \d+)\)/).slice(1));
	const final = await revise('v2', 'true', solve(null, 1000));
	assert.equal(final.error, undefined);
	assert.equal(stored().revisions[0].id, 'v2');
	assert.deepEqual(stored().wcs, first);
	assert.deepEqual(cropped(final), [['2400 x 1000', '2400 x 1600']]);
	const texts = final.events.map(event => event.message || '');
	assert.ok(texts.findIndex(text => /cropped differently/.test(text)) < texts.findIndex(text => /Generating DZI/.test(text)), 'said before anything is uploaded');
	assert.equal(cropped(await revise('other', 'false', solve(null, 1000))).length, 1, 'the viewer offers this one too');
	assert.equal(cropped(await revise('v3', 'true', solve(null))).length, 0, 'the same shape');
	const tifOnly = { getImageDimensions: async file => /\.tif$/.test(file) ? { width: 4800, height: 3000 } : { width: 2400, height: 1600 } };
	assert.deepEqual(cropped(await revise('v4', 'true', tifOnly)), [['4800 x 3000', '2400 x 1600']], 'the deep zoom comes from the TIF');
});

test('ingest: an XISF of another shape than the JPG is not used', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	fs.writeFileSync(path.join(f.root, 'ingest/config.json'), '{}');
	require(path.join(f.root, 'ingest/lib/config')).loadConfig();
	const file = path.join(f.root, 'a.xisf');
	const header = Buffer.from('<Image geometry="4000:4000:3"><FITSKeyword name="CTYPE1" value="\'RA---TAN\'"/><FITSKeyword name="CRVAL1" value="10"/><FITSKeyword name="CRVAL2" value="20"/><FITSKeyword name="CRPIX1" value="2000"/><FITSKeyword name="CRPIX2" value="2000"/><FITSKeyword name="CDELT1" value="-0.001"/></Image>');
	const start = Buffer.alloc(16); start.write('XISF0100', 'latin1'); start.writeUInt32LE(header.length, 8);
	const upload = () => { fs.writeFileSync(file, Buffer.concat([start, header])); return file; }; // each job removes its own
	const form = { mode: 'new-target', dzi: 'false', platesolve: 'true' };
	const cropped = await f.run({ ...form, slug: 'cropped' }, 'a', { xisf: upload() });
	assert.ok(cropped.events.some(event => event.type === 'warn' && /its shape is unknown or differs from the JPG/.test(event.message)));
	const smaller = await f.run({ ...form, slug: 'smaller' }, 'b', { xisf: upload(), getImageDimensions: async () => ({ width: 2000, height: 2000 }) });
	assert.equal(smaller.error, undefined);
	const [second, firstOne] = ['smaller', 'cropped'].map(slug => f.gallery.loadGallery().find(target => target.slug === slug));
	assert.equal('wcs' in firstOne.variants[0], false);
	assert.deepEqual([second.variants[0].wcs.cd11, second.variants[0].wcs.crpix1, second.variants[0].sky.fov_w], [-0.002, 1000.25, 4]);
});

test('ingest: a TIF cropped differently from the JPG is pointed out', async t => {
	const f = fixture(t);
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	fs.writeFileSync(path.join(f.root, 'ingest/config.json'), JSON.stringify({ astrometry_api_key: 'made-up' }));
	require(path.join(f.root, 'ingest/lib/config')).loadConfig();
	const solveWithAstrometry = async () => ({ ra_deg: 10, dec_deg: 20, crpix1: 1, crpix2: 1, cd11: -1e-4, cd12: 0, cd21: 0, cd22: -1e-4, pixScaleDeg: 1e-4, pixScaleArcsec: 0.36 });
	for (const [slug, height, told] of [['same', 3200, false], ['cropped', 3000, true]]) {
		const result = await f.run({ mode: 'new-target', slug, platesolve: 'true' }, slug, {
			solveWithAstrometry, getImageDimensions: async file => /\.tif$/.test(file) ? { width: 4800, height } : { width: 2400, height: 1600 },
		});
		assert.equal(result.error, undefined);
		assert.equal(result.events.some(event => event.type === 'warn' && /cropped differently, so the page shows no sky grid/.test(event.message)), told, slug);
	}
});

/**
 * skyFixture — a project with one line in skyTiles.json, a plate solver, and stand-ins for
 * uv and R2. Returns the fixture, what uv was asked, the uploaded folders and a job runner.
 */
function skyFixture(t) {
	const f = fixture(t), skyPath = path.join(path.dirname(f.imagesPath), 'skyTiles.json');
	fs.writeFileSync(skyPath, '{\n\t"older": { "order": 8, "gamma": 1.4, "brightness": 0.1 }\n}\n');
	for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
	fs.writeFileSync(path.join(f.root, 'ingest/config.json'), JSON.stringify({ astrometry_api_key: 'made-up' }));
	require(path.join(f.root, 'ingest/lib/config')).loadConfig();
	const asked = [], uploads = [];
	const how = (overrides = {}) => ({
		solveWithAstrometry: async () => ({ ra_deg: 10, dec_deg: 20, crpix1: 1, crpix2: 1, cd11: -1e-4, cd12: 0, cd21: 0, cd22: -1e-4, pixScaleDeg: 1e-4, pixScaleArcsec: 0.36 }),
		run: async (command, args) => {
			if (command !== 'uv') return { stdout: '', stderr: '', error: null };
			const variant = JSON.parse(fs.readFileSync(args[args.indexOf('--variant') + 1], 'utf8')), out = args[args.indexOf('--out') + 1];
			asked.push(variant);
			assert.ok(fs.existsSync(new URL(variant.dzi_url)), 'the deep zoom is still on this computer');
			const name = path.basename(variant.dzi_url, '.dzi');
			fs.mkdirSync(path.join(out, name), { recursive: true });
			fs.writeFileSync(path.join(out, name, 'properties'), 'x');
			return { stdout: `${name}: 1 files, 0.0 MB\nnote: a remark\nfor src/_data/skyTiles.json:  "${name}": {"order": 9, "gamma": 1.4, "brightness": 0.2}\n`, stderr: '', error: null };
		},
		uploadDziToR2: async dir => {
			const files = fs.readdirSync(dir, { recursive: true }).filter(file => fs.statSync(path.join(dir, file)).isFile());
			uploads.push(...files);
			return { uploadedKeys: files, failed: [] };
		},
		...overrides,
	});
	const sky = () => JSON.parse(fs.readFileSync(skyPath, 'utf8'));
	const warnings = result => result.events.filter(event => event.type === 'warn' && !/exiftool/.test(event.message)).map(event => event.message);
	return { f, skyPath, asked, uploads, sky, warnings, job: (body, overrides) => f.run({ platesolve: 'true', ...body }, body.slug || body.revisionId || body.variantId, how(overrides)) };
}

test('ingest: a new picture can be zoomed into on the sky map, and that goes out in the same commit', async t => {
	const { f, skyPath, asked, uploads, sky, warnings, job } = skyFixture(t);
	const { runOrThrow } = gitFixture(f);
	git(f.root, ['add', skyPath]);
	git(f.root, ['commit', '--quiet', '-m', 'Sky tiles']);
	const result = await job({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, { runOrThrow, validateBuild: async () => {
		assert.ok(sky().nebula, 'the build already sees it');
		return { ok: true };
	} });
	assert.equal(result.error, undefined);
	assert.equal(asked.length, 1);
	assert.deepEqual(asked[0].wcs, f.gallery.loadGallery()[0].variants[0].wcs);
	assert.deepEqual(uploads, ['nebula.dzi', 'sky/nebula/properties']);
	assert.deepEqual(sky(), { older: { order: 8, gamma: 1.4, brightness: 0.1 }, nebula: { order: 9, gamma: 1.4, brightness: 0.2 } });
	assert.deepEqual(warnings(result).map(text => text.replace(/(\/tmp\/sky-tiles-)ingest-publish-\S+?"/, '$1JOB"')), [`a remark. To match it later, run "cd ${f.root} && uv run tools/sky_tiles.py nebula --out /tmp/sky-tiles-JOB", put the line it prints into src/_data/skyTiles.json, and commit and push that file.`]);
	assert.ok(git(f.root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).split('\n').includes('src/_data/skyTiles.json'));
	assert.equal(fs.readFileSync(skyPath, 'utf8').split('\n').length, 5, 'one line for each, like the file in the repo');
	const init = result.events.find(event => event.type === 'init'), steps = result.events.filter(event => event.type === 'step').length;
	assert.ok(steps <= init.totalSteps, `${steps} steps of ${init.totalSteps}`);
});

test('ingest: trouble with the sky tiles is told, and the picture is published all the same', async t => {
	const { f, asked, sky, warnings, job } = skyFixture(t);
	const before = sky();
	const cases = {
		'no-uv':   [{ run: async command => ({ stdout: '', stderr: '', error: command === 'uv' ? Object.assign(new Error('spawn uv ENOENT'), { code: 'ENOENT' }) : null }) }, /"uv" is not installed/],
		'crash':   [{ run: async command => ({ stdout: '', stderr: 'Traceback\nValueError: no such tile\n', error: command === 'uv' ? new Error('exit 1') : null }) }, /ValueError: no such tile/],
		'silent':  [{ run: async () => ({ stdout: '', stderr: '', error: null }) }, /gave no numbers for "silent"/],
		'upload':  [{ uploadDziToR2: async dir => ({ uploadedKeys: ['a'], failed: fs.existsSync(path.join(dir, 'sky')) ? ['b', 'c'] : [] }) }, /2 of its files could not be uploaded/],
		'slow':    [{ run: async command => ({ stdout: '', stderr: '', error: command === 'uv' ? Object.assign(new Error('Command failed'), { killed: true }) : null }) }, /took longer than 15 minutes/],
	};
	for (const [slug, [overrides, reason]] of Object.entries(cases)) {
		const result = await job({ mode: 'new-target', slug }, overrides);
		assert.equal(result.error, undefined, slug);
		assert.ok(f.gallery.loadGallery().some(target => target.slug === slug), slug);
		const told = warnings(result).filter(text => /The sky map will show where this picture is, but not zoom into it/.test(text));
		assert.equal(told.length, 1, slug);
		assert.match(told[0], reason);
		assert.match(told[0], new RegExp(`tools/sky_tiles\\.py ${slug} `));
	}
	assert.deepEqual(sky(), before);
	assert.equal(asked.length, 1, 'only "upload" got as far as having tiles');

	// Doing these by hand would do harm: a wrong place, or tiles over the map's Milky Way.
	const crop = { getImageDimensions: async file => /\.tif$/.test(file) ? { width: 4800, height: 3000 } : { width: 2400, height: 1600 } };
	for (const [slug, overrides, reason] of [['cropped', crop, /its shape differs from the plate-solved picture/], ['milky-way-soft', {}, /own background has the name "milky-way-soft"/]]) {
		const result = await job({ mode: 'new-target', slug }, overrides);
		assert.equal(result.error, undefined, slug);
		assert.equal(asked.length, 1, slug);
		assert.equal(warnings(result).filter(text => reason.test(text)).length, 1, slug);
		assert.ok(!warnings(result).some(text => /sky_tiles\.py/.test(text)), slug);
	}
	assert.deepEqual(sky(), before);
});

test('ingest: a broken skyTiles.json is named, and left for a person to put right', async t => {
	const { f, skyPath, warnings, job } = skyFixture(t);
	const { runOrThrow } = gitFixture(f);
	const broken = '{ "older": { "order": 8, }';
	fs.writeFileSync(skyPath, broken);
	const validateBuild = async () => {          // the real build reads the file, too
		try { JSON.parse(fs.readFileSync(skyPath, 'utf8')); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; }
	};
	const result = await job({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, { runOrThrow, validateBuild });
	assert.match(result.error, /Production build failed/);
	const told = warnings(result).filter(text => /skyTiles\.json could not be read or written/.test(text));
	assert.equal(told.length, 1);
	assert.match(told[0], /"nebula": \{"order":9,"gamma":1\.4,"brightness":0\.2\}/);
	assert.equal(fs.readFileSync(skyPath, 'utf8'), broken);
});

test('ingest: a line edited by hand is kept as it is', async t => {
	const { skyPath, sky, job } = skyFixture(t);
	fs.writeFileSync(skyPath, '{ "older": { "order": 8, "note": "by hand" } }');
	await job({ mode: 'new-target', slug: 'nebula' });
	assert.deepEqual(sky(), { older: { order: 8, note: 'by hand' }, nebula: { order: 9, gamma: 1.4, brightness: 0.2 } });
});

test('ingest: a line left by an earlier try goes when the new one has no sky tiles', async t => {
	const { skyPath, sky, job } = skyFixture(t);
	fs.writeFileSync(skyPath, JSON.stringify({ older: { order: 8, gamma: 1.4, brightness: 0.1 }, nebula: { order: 3, gamma: 1.4, brightness: 0 } }));
	const result = await job({ mode: 'new-target', slug: 'nebula' }, { run: async () => ({ stdout: '', stderr: '', error: null }) });
	assert.equal(result.error, undefined);
	assert.deepEqual(Object.keys(sky()), ['older']);
});

test('ingest: a job that stops later says that the line for the sky map has to go too', async t => {
	const { warnings, job } = skyFixture(t);
	const result = await job({ mode: 'new-target', slug: 'nebula', gitpush: 'true' }, { validateBuild: async () => ({ ok: false, error: 'made up' }) });
	assert.match(result.error, /Production build failed/);
	assert.ok(warnings(result).some(text => /To remove it: .*Take the line "nebula" out of .*skyTiles\.json as well/.test(text)));
});

test('ingest: the tool still prints the line that is read here', () => {
	const source = fs.readFileSync(path.join(__dirname, '../tools/sky_tiles.py'), 'utf8');
	assert.ok(source.includes(`print(f'for src/_data/skyTiles.json:  "{name}": {line}')`));
	assert.ok(source.includes(`print(f'note: `));
});

test('ingest: only what the sky map shows gets sky tiles', async t => {
	const { f, asked, sky, job } = skyFixture(t);
	const good = async (...form) => assert.equal((await job(...form)).error, undefined, JSON.stringify(form[0]));
	const made = () => asked.splice(0).map(variant => path.basename(variant.dzi_url, '.dzi'));
	await good({ mode: 'new-target', slug: 'nebula' });
	assert.deepEqual(made(), ['nebula']);
	const revision = { mode: 'add-revision', parentSlug: 'nebula', parentVariantId: 'default' };
	await good({ ...revision, revisionId: 'try', isFinal: 'false' });
	await good({ mode: 'add-variant', parentSlug: 'nebula', variantId: 'wide' });
	await good({ ...revision, parentVariantId: 'wide', revisionId: 'v2', isFinal: 'true' });
	await good({ mode: 'new-target', slug: 'unsolved', platesolve: 'false' });
	await good({ mode: 'new-target', slug: 'no-zoom', dzi: 'false' });
	assert.deepEqual(made(), []);
	// The final version replaces the picture there, and brings its own tiles.
	const { wcs } = f.gallery.loadGallery().find(target => target.slug === 'nebula').variants.find(variant => variant.id === 'default');
	await good({ ...revision, revisionId: 'v2', isFinal: 'true' });
	assert.deepEqual(asked.map(variant => variant.wcs), [wcs]);
	assert.deepEqual(made(), ['nebula-default-v2']);
	assert.deepEqual(Object.keys(sky()), ['older', 'nebula', 'nebula-default-v2']);
});

test('ingest: a cancel while the sky tiles are made saves nothing', async t => {
	const { f, sky, uploads, job } = skyFixture(t);
	const { jobs } = require(path.join(f.root, 'ingest/lib/jobs'));
	const result = await job({ mode: 'new-target', slug: 'nebula' }, { run: async (command, args) => {
		if (command === 'uv') {
			for (const running of jobs.values()) running.cancelled = true;
			fs.mkdirSync(args.at(-1), { recursive: true });
			fs.writeFileSync(path.join(args.at(-1), 'properties'), 'x');       // something to upload
		}
		return { stdout: 'for src/_data/skyTiles.json:  "nebula": {"order": 9, "gamma": 1.4, "brightness": 0.2}\n', stderr: '', error: null };
	} });
	assert.equal(result.cancelled, true);
	assert.deepEqual(uploads, ['nebula.dzi'], 'no sky tiles after the cancel');
	assert.deepEqual(f.gallery.loadGallery(), []);
	assert.deepEqual(Object.keys(sky()), ['older']);
});
