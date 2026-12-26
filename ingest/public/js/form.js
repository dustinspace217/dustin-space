// ── tag definitions ────────────────────────────────────────────────────────
const ALL_TAGS = [
	'emission-nebula','reflection-nebula','dark-nebula','planetary-nebula',
	'supernova-remnant','galaxy','open-cluster','globular-cluster','solar','other'
];

// ── build tag chips ────────────────────────────────────────────────────────
const tagGrid = document.getElementById('tag-grid');
ALL_TAGS.forEach(tag => {
	const lbl = document.createElement('label');
	lbl.className = 'tag-chip';
	lbl.innerHTML = `<input type="checkbox" name="tags" value="${tag}"> ${tag}`;
	lbl.querySelector('input').addEventListener('change', function() {
		lbl.classList.toggle('active', this.checked);
	});
	tagGrid.appendChild(lbl);
});

// Also wire up catalog chips.
document.querySelectorAll('#cat-messier input, #cat-caldwell input').forEach(inp => {
	inp.addEventListener('change', function() {
		this.closest('.tag-chip').classList.toggle('active', this.checked);
	});
});

// ── collapsible sections ────────────────────────────────────────────────────
// Toggles the collapsed state of a form section. Called via onclick on each
// .section-header element, which passes itself as the `header` argument.
// Walks up to the parent .section div and toggles the "collapsed" class;
// CSS uses that class to hide .section-body and rotate the chevron icon.
function toggleSection(header) {
	const section = header.closest('.section');
	section.classList.toggle('collapsed');
	header.setAttribute('aria-expanded', section.classList.contains('collapsed') ? 'false' : 'true');
}

// ── slug auto-generation ────────────────────────────────────────────────────
// Converts the title field's value to a URL-safe kebab-case slug as the user
// types. Stops auto-generating once the user manually edits the slug field
// (tracked by the slugEdited flag), so a deliberate override isn't overwritten.
let slugEdited = false;
// Input listener is attached below in the slug live validation section.

function autoSlug() {
	if (slugEdited) return;
	const title = document.getElementById('f-title').value;
	const slug  = title
		.toLowerCase()
		.normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // remove diacritics
		.replace(/[^a-z0-9\s-]/g, '')
		.trim()
		.replace(/\s+/g, '-')
		.replace(/-+/g, '-');
	document.getElementById('f-slug').value = slug;
}

// ── slug live validation ─────────────────────────────────────────────────────
// Checks the slug against images.json via GET /api/check-slug after the user
// stops typing for 400ms. Shows an inline error if the slug already exists so
// they know before submitting, not after the full pipeline runs.
//
// checkSlugTimer — holds the setTimeout ID so we can cancel on rapid keystrokes.
// The error element uses aria-live="polite" so screen readers announce the result.
let checkSlugTimer = null;
let tifReads = 0; // how many TIFs were sent for reading; see the metadata request
const READING = 'Reading metadata…';

function clearSlugError() {
	const err = document.getElementById('slug-error');
	err.hidden = true;
	err.textContent = '';
	document.getElementById('f-slug').style.borderColor = '';
}

// checkSlug — called on every input event on the slug field.
// Debounces 400ms then asks the server if the slug is already taken.
// Only runs in new-target mode — in add-variant/add-revision modes the slug
// SHOULD exist (it's the parent target), so showing "already exists" is wrong.
function checkSlug() {
	clearSlugError();
	clearTimeout(checkSlugTimer);

	// f-mode is a hidden field set by the browse UI when entering a targeting mode.
	const mode = (document.getElementById('f-mode') || {}).value || 'new-target';
	if (mode !== 'new-target') return;

	const slug = document.getElementById('f-slug').value.trim();
	if (!slug) return;

	checkSlugTimer = setTimeout(async () => {
		const err = document.getElementById('slug-error');
		try {
			const resp = await fetch(`/api/check-slug?slug=${encodeURIComponent(slug)}`);
			if (!resp.ok) throw new Error(`server returned ${resp.status}`);
			const data = await resp.json();
			if (data.exists) {
				err.textContent = `"${slug}" already exists in images.json — choose a different slug.`;
				err.hidden = false;
				// Red border on the input as an additional visual cue.
				document.getElementById('f-slug').style.borderColor = '#f87171';
			}
		} catch (fetchErr) {
			// Signal the failure rather than leaving the field looking "available":
			// a silent catch here would let the user assume a free slug and only
			// discover the collision after the full pipeline runs. Soft warning
			// (amber border, no block) — the pipeline's mutex-guarded duplicate
			// check remains the authoritative gate at publish time.
			console.warn('[form] Slug check failed:', fetchErr.message);
			err.textContent = 'Could not verify slug availability (network error). It will be re-checked when you publish.';
			err.hidden = false;
			document.getElementById('f-slug').style.borderColor = 'var(--amber)';
		}
	}, 400);
}

document.getElementById('f-slug').addEventListener('input', () => {
	slugEdited = true;
	checkSlug();
});

// ── default date to today ───────────────────────────────────────────────────
// en-CA writes YYYY-MM-DD, and in local time: toISOString() gives the UTC date,
// which is already tomorrow on a Seattle evening.
function today() { return new Date().toLocaleDateString('en-CA'); }
document.getElementById('f-date').value = today();

// What belongs to one picture alone must not go out with the next one: an old
// distance would pass every check. So these fields are emptied once a picture is
// published. A job takes a while, and the next picture may already be typed in
// by then: what was typed since, or reads otherwise than it was sent, stays.
// Fields that are switched off for a variant or revision are not sent.
const PICTURE_FIELDS = ['f-distance', 'f-date', 'f-acquired', 'f-ra', 'f-dec'];
let sentFields = {};
let sentFiles  = {}; // the chosen file per kind; only the page itself can remember these
for (const id of [...PICTURE_FIELDS, 'f-fov-manual']) {
	// Typed again after sending: it is the next picture's, even if it reads the same.
	document.getElementById(id).addEventListener('input', () => keepForNext(id));
}
// Leaves a field alone when the job that was sent ends, also after a reload: takes
// it out of the record on the page and of the one stored with the job.
function keepForNext(id) {
	delete sentFields[id];
	try {
		const stored = JSON.parse(sessionStorage.getItem('ingest-sent-fields')) || {};
		if (!(id in stored)) return;
		delete stored[id];
		sessionStorage.setItem('ingest-sent-fields', JSON.stringify(stored));
	} catch { /* blocked storage holds no record */ }
}
function rememberPictureFields() {
	sentFields = {};
	for (const id of PICTURE_FIELDS) {
		const box = document.getElementById(id);
		if (!box.disabled) sentFields[id] = box.value;
	}
	for (const type of ['jpg', 'tif', 'xisf']) sentFiles[type] = document.getElementById(`input-${type}`).files[0];
	// A field of view from a preset goes with the equipment and stays.
	const fov = document.getElementById('f-fov-manual');
	if (!fov.disabled && typedIn.has(fov.id)) sentFields[fov.id] = fov.value;
	dropTifRead(); // too late for this picture, and wrong for the next
}
// Lets the answer about a TIF that is still being read go unused.
function dropTifRead() {
	tifReads++;
	if (document.getElementById('tif-note')?.textContent === READING) showTifNote('Not read in time. Choose the TIF again to read it.', false);
}
// After a reload the page may already hold the next picture: only what was
// written down with the job says what belongs to it. Both are called where the
// job's id is stored and read back, so that the two always belong together.
function storePictureFields() {
	try {
		sessionStorage.setItem('ingest-sent-fields', JSON.stringify(sentFields));
	} catch {
		// Then a reload empties nothing, as long as no older job's record is left.
		try { sessionStorage.removeItem('ingest-sent-fields'); } catch { /* blocked: there is none */ }
	}
}
function recallPictureFields() {
	try { sentFields = JSON.parse(sessionStorage.getItem('ingest-sent-fields')) || {}; } catch { sentFields = {}; }
}
function clearPictureFields() {
	for (const [id, value] of Object.entries(sentFields)) {
		const box = document.getElementById(id);
		if (box.value !== value) continue;
		box.value = id === 'f-date' ? today() : '';
		if (id !== 'f-fov-manual') continue;
		document.getElementById('f-fov-hint').value = '';
		fillPresetFov(); // the chosen equipment's own
	}
	// A file left chosen would go out with the next picture: the last XISF would even
	// give it the last picture's place in the sky.
	for (const [type, file] of Object.entries(sentFiles)) {
		if (file && document.getElementById(`input-${type}`).files[0] === file) clearDropFile(type);
	}
	updateDistanceNote();
}

// ── distance ────────────────────────────────────────────────────────────────
// Says under the field how the distance will read on the site, or what to type.
// Distance comes from /js/distance.js, which the pipeline uses too.
function updateDistanceNote() {
	const text = document.getElementById('f-distance').value.trim();
	const ly   = Distance.parse(text);
	document.getElementById('distance-note').textContent = !text ? ''
		: ly ? 'Will show as ' + Distance.display(ly)
		: 'Type whole light-years, like 2,400, or 2.5 million.';
}

// ── file drop zones ─────────────────────────────────────────────────────────
// Four functions handle drag-and-drop and click-to-browse file selection.
// Called by inline event attributes in the HTML (ondragover, ondrop, etc.).
//
// onDragOver  — e.preventDefault() is required; without it the browser opens
//               the file directly instead of firing the drop event.
//               Adds .drag-over for the visual highlight style.
// onDragLeave — removes the highlight when the drag exits the zone.
// onDrop      — extracts the dropped file and calls setDropFile().
//               type is 'jpg' or 'tif' (controls which drop zone to update).
// onFileChange — same outcome as a drop, triggered by the file input's
//               change event when the user clicks to browse.
function onDragOver(e, zone) {
	e.preventDefault();
	zone.classList.add('drag-over');
}
function onDragLeave(zone) {
	zone.classList.remove('drag-over');
}
function onDrop(e, type) {
	e.preventDefault();
	const zone = document.getElementById(`${type}-drop`);
	zone.classList.remove('drag-over');
	const file = e.dataTransfer.files[0];
	if (file) setDropFile(type, file, zone);
}
function onFileChange(e, type) {
	const zone = document.getElementById(`${type}-drop`);
	const file = e.target.files[0];
	if (file) setDropFile(type, file, zone);
}

// Empties a drop zone again. type — 'jpg', 'tif' or 'xisf'.
function clearDropFile(type) {
	document.getElementById(`input-${type}`).value = '';
	document.getElementById(`${type}-drop`).classList.remove('has-file');
	document.getElementById(`${type}-name`).textContent = '';
	if (type === 'jpg') document.getElementById('jpg-preview').style.display = 'none';
	if (type === 'tif') showTifNote('', false);
}

// Updates the drop zone UI and wires the file into the hidden <input type="file">
// so FormData includes it when the form is submitted.
//
// type — 'jpg' or 'tif' — controls which name element to update
// file — the File object from dataTransfer.files[0] or input.files[0]
// zone — the .drop-zone element to mark as .has-file
//
// For JPG: also shows a thumbnail preview using a blob URL.
// For TIF: fires a /api/metadata POST to pre-populate equipment/WCS fields
//          from FITS/EXIF data embedded in the TIF.
function setDropFile(type, file, zone) {
	// A new JPG starts another picture. What was already sent with the last one, for a
	// job that failed or still runs, must not go out with it.
	if (type === 'jpg') for (const other of ['tif', 'xisf']) {
		if (sentFiles[other] && document.getElementById(`input-${other}`).files[0] === sentFiles[other]) clearDropFile(other);
	}

	zone.classList.add('has-file');
	document.getElementById(`${type}-name`).textContent = file.name;

	// Assign the file to the hidden <input type="file"> so FormData picks it up
	// on submit. file inputs can't be set via .value, but DataTransfer lets us
	// build a FileList programmatically and assign it to input.files.
	const input = zone.querySelector('input[type="file"]');
	if (input) {
		const dt = new DataTransfer();
		dt.items.add(file);
		input.files = dt.files;
	}

	if (type === 'jpg') {
		// Show thumbnail preview for the JPG.
		const preview = document.getElementById('jpg-preview');
		const url = URL.createObjectURL(file);
		preview.src = url;
		preview.style.display = 'block';
		preview.onload = () => URL.revokeObjectURL(url);
	}

	if (type === 'tif') {
		// Read metadata from the TIF via the server.
		const fd = new FormData();
		fd.append('tif', file);
		showTifNote(READING, false);
		// The last TIF's position is not this one's.
		for (const id of TIF_FIELDS) if (!typedIn.has(id)) autofill(id, '');
		// A big file's answer can arrive after a second file was chosen: only the
		// newest one may fill the form.
		const read = ++tifReads;
		fetch('/api/metadata', { method: 'POST', body: fd })
			.then(async r => {
				// Parse the body defensively — the server returns JSON on both success
				// and failure, but a proxy/error page could return non-JSON.
				let data;
				try { data = await r.json(); } catch { data = {}; }
				if (read !== tifReads) return;

				// Three outcomes must be distinguishable to the user:
				//  1. Extraction FAILED — the server returns { error } (or a non-2xx
				//     status). Show a red note so they know the read errored (not that
				//     the TIF is blank) and can decide whether to retry or fill manually.
				//  2. NO metadata — a valid empty object {}. The TIF simply carried no
				//     usable FITS/EXIF fields; a neutral note, not an error.
				//  3. Metadata found — apply it to empty fields and confirm.
				// This is non-blocking either way: the pipeline still runs on publish.
				if (!r.ok || (data && data.error)) {
					const reason = (data && data.error) || `server returned ${r.status}`;
					showTifNote('Could not read metadata (' + reason + '). Fill the fields manually.', true);
					return;
				}
				if (!data || !Object.keys(data).length) {
					showTifNote('No usable metadata found in this TIF — fill the fields manually.', false);
					return;
				}
				applyMetadata(data);
				showTifNote('Metadata applied to empty fields.', false);
			})
			.catch(err => {
				console.warn('[form] Metadata fetch failed:', err.message);
				if (read !== tifReads) return;
				showTifNote('Metadata request failed (' + err.message + '). Fill the fields manually.', true);
			});
	}
}

// showTifNote — writes a non-blocking status line under the TIF drop zone.
// message — the text to display.
// isError — true tints the note red (extraction failed); false leaves it neutral
//           (progress, "no metadata", or "applied"). The #tif-note element lives
//           in index.html inside the TIF drop zone. No-op if it's absent.
function showTifNote(message, isError) {
	const note = document.getElementById('tif-note');
	if (!note) return;
	note.textContent = message;
	note.classList.toggle('note-error', !!isError);
	note.classList.add('visible');
}

// The numbers that go with a TIF or a preset. A TIF or a preset may replace what
// is in them, but not what was typed for a picture still being prepared.
const TIF_FIELDS = ['f-ra', 'f-dec'];
const typedIn = new Set();
for (const id of [...TIF_FIELDS, 'f-fov-manual']) {
	document.getElementById(id).addEventListener('input', () => typedIn.add(id));
}
function mayReplace(id) {
	const box = document.getElementById(id);
	if (box.disabled) return false; // a revision does not use it
	// Taken by the running job and not written again since: the last picture's.
	const taken = activeJobId && id in sentFields;
	// Half a number, like "1e", reads as an empty box, but is there on the screen.
	return taken || !typedIn.has(id) || (box.value === '' && !box.validity.badInput);
}
// id — the input's id; value — the text to fill in. Returns whether it did.
function autofill(id, value) {
	if (!mayReplace(id)) return false;
	document.getElementById(id).value = value;
	typedIn.delete(id);
	keepForNext(id);
	return true;
}

// Auto-populate form fields from FITS/EXIF metadata extracted by the server.
// Called after a TIF is dropped; the server extracts known fields via exiftool
// and returns a flat object. Only fills fields that are currently empty —
// never overwrites anything the user has already typed.
//
// data — plain object returned by /api/metadata; keys include:
//        object (target name), telescop, instrume, software,
//        ra, dec, imageDesc. Any key may be absent if exiftool didn't find it.
function applyMetadata(data) {
	if (!data || !Object.keys(data).length) return;

	if (data.object && !document.getElementById('f-title').value) {
		document.getElementById('f-title').value = data.object;
		autoSlug();
	}
	if (data.telescop && !document.getElementById('f-telescope').value)
		document.getElementById('f-telescope').value = data.telescop;
	if (data.instrume && !document.getElementById('f-camera').value)
		document.getElementById('f-camera').value = data.instrume;
	if (data.software && !document.getElementById('f-software').value)
		document.getElementById('f-software').value = data.software;
	// No dates: in a stacked file the time stamp is one frame's, in UTC, or simply
	// wrong, and neither the finish date nor the last night of exposures (#215).
	if (data.ra  !== undefined) autofill('f-ra',  parseFloat(data.ra).toFixed(4));
	if (data.dec !== undefined) autofill('f-dec', parseFloat(data.dec).toFixed(4));
	checkLocalStorageRestore(); // the title may have come from the file
}

// ── equipment presets ────────────────────────────────────────────────────────
let equipmentData = { personal: [], itelescope: [] };

fetch('/api/equipment')
	.then(r => {
		if (!r.ok) throw new Error(`server returned ${r.status}`);
		return r.json();
	})
	.then(data => {
		equipmentData = data;
		const pgP = document.getElementById('optgroup-personal');
		const pgI = document.getElementById('optgroup-itel');

		(data.personal || []).forEach(e => {
			const opt = new Option(e.label, e.id);
			pgP.appendChild(opt);
		});
		(data.itelescope || []).forEach(e => {
			const opt = new Option(e.label, e.id);
			pgI.appendChild(opt);
		});
	})
	.catch(err => {
		// Make the failure visible instead of leaving an empty dropdown that looks
		// like "no presets configured". The user can still fill equipment manually,
		// so this is informational, not blocking.
		console.warn('[form] Equipment fetch failed:', err.message);
		const note = document.getElementById('equip-load-error');
		if (note) {
			note.textContent = 'Could not load equipment presets (' + err.message + '). Enter equipment manually.';
			note.hidden = false;
		}
	});

// Fills equipment form fields from the selected preset in the Equipment Preset
// dropdown. The preset list is loaded from /api/equipment at page load and
// stored in equipmentData (personal and itelescope arrays).
//
// Reads the selected value from #equip-preset (an equipment id string or "custom").
// Does nothing if "custom" is selected or if the id doesn't match any preset.
// Only sets fields that are currently empty — won't overwrite user edits.
// Also writes to the hidden f-fov-hint field used for plate-solving scale hints.
function applyPreset() {
	const preset = chosenPreset();
	if (!preset) return;

	// Fill each equipment field only if it's currently empty.
	// Checking !el.value prevents overwriting anything the user has already typed.
	const set = (fieldId, val) => {
		const el = document.getElementById(fieldId);
		if (el && val && !el.value) el.value = val;
	};

	set('f-telescope',  preset.telescope);
	set('f-camera',     preset.camera);
	set('f-mount',      preset.mount);
	set('f-guider',     preset.guider);
	set('f-filterlist', preset.filters_default);
	set('f-location',   preset.location);
	set('f-software',   preset.software);

	fillPresetFov();
}

// chosenPreset — the entry of equipmentData chosen in the list, or undefined.
function chosenPreset() {
	const id = document.getElementById('equip-preset').value;
	if (!id || id === 'custom') return undefined;
	return [...equipmentData.personal, ...equipmentData.itelescope].find(e => e.id === id);
}

// fillPresetFov — stores the FOV hint for plate-solving from the chosen preset.
function fillPresetFov() {
	const preset = chosenPreset();
	if (preset?.fov_w_deg) {
		const fov = Math.max(preset.fov_w_deg, preset.fov_h_deg || 0).toFixed(2);
		if (autofill('f-fov-manual', fov)) document.getElementById('f-fov-hint').value = fov;
	}
}

// ── filter rows ────────────────────────────────────────────────────────────
let filterCount = 0;

// Adds one filter row to the acquisition table. Enforces a max of 7 rows.
// name, frames, minutes — optional pre-fill values (default to empty string).
//   Passed by setFilterPreset() when restoring a named filter set.
//   User typically fills these manually after the row is added.
// Wires oninput on the frames/sec fields to keep updateTotalTime() current.
function addFilterRow(name = '', frames = '', minutes = '') {
	if (filterCount >= 7) return;
	filterCount++;

	const tbody = document.getElementById('filter-rows');
	const tr    = document.createElement('tr');
	tr.dataset.idx = filterCount;

	// Build cells with createElement + value assignment instead of innerHTML
	// to prevent user-supplied values (from localStorage restore or presets)
	// from being interpreted as HTML.
	function makeInput(attrs) {
		const inp = document.createElement('input');
		for (const [k, v] of Object.entries(attrs)) {
			// Hyphenated keys (aria-label) are HTML attributes, not DOM
			// properties — inp['aria-label'] would just stick a stray JS
			// property on the element and never reach the DOM, so ARIA needs
			// setAttribute. Non-hyphenated keys (type, name, value) are real
			// reflected properties and are set directly. Issue #71.
			if (k.includes('-')) inp.setAttribute(k, v);
			else inp[k] = v;
		}
		return inp;
	}

	// Each cell's input gets an aria-label naming its column — the table headers
	// (Filter / Frames / Minutes / Sec/Frame) aren't programmatically tied to
	// these inputs, so a screen reader would otherwise announce them unlabelled.
	// Issue #71 (WCAG 3.3.2 / 4.1.2).

	// Filter name cell
	const tdName = document.createElement('td');
	tdName.appendChild(makeInput({ type: 'text', name: 'filterName', value: name, placeholder: 'Hα', className: 'mono', 'aria-label': 'Filter name' }));
	tr.appendChild(tdName);

	// Frames cell
	const tdFrames = document.createElement('td');
	const framesInp = makeInput({ type: 'number', name: 'filterFrames', value: frames, placeholder: '54', min: '1', 'aria-label': 'Frames' });
	framesInp.addEventListener('input', function() { calcMinutes(this); });
	tdFrames.appendChild(framesInp);
	tr.appendChild(tdFrames);

	// Minutes cell
	const tdMin = document.createElement('td');
	tdMin.appendChild(makeInput({ type: 'number', name: 'filterMinutes', value: minutes, placeholder: '270', min: '1', 'aria-label': 'Minutes' }));
	tr.appendChild(tdMin);

	// Seconds-per-frame cell
	const tdSec = document.createElement('td');
	const secInp = makeInput({ type: 'number', className: 'sec-field', placeholder: '300', min: '1', step: '1', title: 'Seconds per frame — auto-calculates minutes', 'aria-label': 'Seconds per frame' });
	secInp.addEventListener('input', function() { calcMinutes(this); });
	tdSec.appendChild(secInp);
	tr.appendChild(tdSec);

	// Remove button cell
	const tdBtn = document.createElement('td');
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = 'btn-icon';
	btn.textContent = '✕';
	btn.addEventListener('click', function() { removeFilterRow(this); });
	tdBtn.appendChild(btn);
	tr.appendChild(tdBtn);

	tbody.appendChild(tr);
	updateTotalTime();
	tr.querySelectorAll('input').forEach(inp => inp.addEventListener('input', updateTotalTime));
}

// Auto-calculates the minutes field when frames count or seconds-per-frame changes.
// inp — the input element that triggered the change (filterFrames or .sec-field).
// Walks up to the parent <tr> to find both sibling inputs.
// Formula: minutes = round(frames × seconds_per_frame / 60).
// Only writes if both frames and seconds are non-zero.
function calcMinutes(inp) {
	const row     = inp.closest('tr');
	const frames  = parseInt(row.querySelector('[name="filterFrames"]').value, 10)  || 0;
	const secEl   = row.querySelector('.sec-field');
	const sec     = parseInt(secEl ? secEl.value : 0, 10) || 0;
	if (frames && sec) {
		const minEl = row.querySelector('[name="filterMinutes"]');
		minEl.value = Math.round(frames * sec / 60);
	}
	updateTotalTime();
}

// Removes the filter table row containing the clicked delete button.
// btn — the ✕ button element; .closest('tr') walks up to its parent row.
// Decrements filterCount so a new row can be added in its place.
function removeFilterRow(btn) {
	btn.closest('tr').remove();
	filterCount = Math.max(0, filterCount - 1);
	updateTotalTime();
}

// Recalculates and displays the total imaging time across all filter rows.
// Reads all [name="filterMinutes"] inputs, sums their values, and writes
// a human-readable "Xh Ym" string to #total-time. Clears if total is 0.
// Called whenever a filter row is added, removed, or edited.
function updateTotalTime() {
	let total = 0;
	document.querySelectorAll('[name="filterMinutes"]').forEach(inp => {
		total += parseInt(inp.value, 10) || 0;
	});
	const el = document.getElementById('total-time');
	if (total > 0) {
		const h = Math.floor(total / 60);
		const m = total % 60;
		el.textContent = `Total imaging time: ${h}h ${m}m`;
	} else {
		el.textContent = '';
	}
}

// Pre-fill filter rows from common presets.
// Each value is an array of [name, frames, minutes] tuples — frames and minutes
// start empty so the user fills in the exposure details after selecting.
const FILTER_PRESETS = {
	'LRGB':    [['L','',''],['R','',''],['G','',''],['B','','']],
	'HOO':     [['Hα','',''],['OIII','','']],
	'SHO':     [['SII','',''],['Hα','',''],['OIII','','']],
	'SHOLRGB': [['SII','',''],['Hα','',''],['OIII','',''],['L','',''],['R','',''],['G','',''],['B','','']],
	'Ha':      [['Hα','','']],
	'OSC':     [['OSC','','']],
};

// Clears the filter rows table and pre-populates it from the named filter set.
// key — one of 'LRGB', 'HOO', 'SHO', 'SHOLRGB', 'Ha', 'OSC'.
// Frames and minutes start empty so the user fills in the exposure details.
function setFilterPreset(key) {
	const rows = FILTER_PRESETS[key];
	if (!rows) return;
	// Clear existing rows.
	document.getElementById('filter-rows').innerHTML = '';
	filterCount = 0;
	rows.forEach(([name, frames, mins]) => addFilterRow(name.trim(), frames, mins));
}

// ── localStorage form persistence ─────────────────────────────────────────
// Saves the equipment under key "ingest-form-{title}" in localStorage when a
// picture is published. When the title field is left, offers what is saved for
// that title. Nothing is saved then: it would overwrite what is being offered.
//
// Fields saved: telescope, camera, mount, guider, filterList, location,
//   software, tags, catalogs, and all filter rows.
// Fields NOT saved: slug, dates, distance, astrobin_id, description (unique per
//   image), and the option switches, which are never empty, so that restoring
//   one could only replace a choice made for this picture.

// localStorageKey — derives the localStorage key from a title string.
// title — raw string from the title input; lowercased + trimmed for the key.
// Returns a string like "ingest-form-the-horsehead-nebula".
function localStorageKey(title) {
	return 'ingest-form-' + title.toLowerCase().trim();
}

// The text fields that are saved, by their name in the saved copy.
const SAVED_FIELDS = {
	telescope: 'f-telescope', camera: 'f-camera', mount: 'f-mount', guider: 'f-guider',
	filterList: 'f-filterlist', location: 'f-location', software: 'f-software',
};

// storageErrorMessage — turns a failed localStorage write into text the user can
// act on. err — whatever setItem (or reading window.localStorage) threw.
// Returns one string, used both beside the title and in the progress log.
// The two named cases have different remedies. Neither remedy says to reload
// now: a reload can clear the form, which is the only copy of these settings.
function storageErrorMessage(err) {
	let reason = `the browser reported "${err.message}".`;
	if (err.name === 'QuotaExceededError') {
		reason = `the browser's storage for this page is full. To make room for the next pictures, clear the site data for ${location.host} in the browser's settings once this one is finished (that also removes the settings saved for earlier images).`;
	} else if (err.name === 'SecurityError') {
		reason = `the browser is blocking storage for this page. Allow site data for ${location.host} in the browser's settings, but finish this image first: the change needs a reload, and that can clear the form.`;
	}
	return `Equipment and filter settings were not saved for next time: ${reason} They stay in the form, and publishing still works.`;
}

// readSettings — returns the settings now in the form as a plain object: one text
// per entry of SAVED_FIELDS, the ticked tags and catalogs, and the filter rows.
function readSettings() {
	const state = { tags: [], catalogs: [], filterRows: [] };
	for (const [name, id] of Object.entries(SAVED_FIELDS)) state[name] = document.getElementById(id).value;
	for (const group of ['tags', 'catalogs']) {
		state[group] = [...document.querySelectorAll(`[name="${group}"]:checked`)].map(i => i.value);
	}
	// A row counts as soon as anything is typed in it.
	document.querySelectorAll('#filter-rows tr').forEach(tr => {
		const [name, frames, minutes] = ['filterName', 'filterFrames', 'filterMinutes'].map(n => tr.querySelector(`[name="${n}"]`).value);
		if (name || frames || minutes) state.filterRows.push({ name, frames, minutes });
	});
	return state;
}

// saveFormToLocalStorage — writes the form's settings to localStorage.
// title — the key is derived from it. Called when Publish is pressed, so they are
// there for another try even if the job fails. A place that is blank keeps what
// was saved for it before, as Restore would have offered.
// Returns '' when the save worked, or the message describing why it failed. The
// message is also shown under the title; the publish handler repeats it in the
// progress log, where the user is looking by then.
function saveFormToLocalStorage(title) {
	const settings = readSettings();
	const saved = readSaved(title) || {};
	for (const name in settings) if (!settings[name].length && saved[name]) settings[name] = saved[name];

	let message = '';
	try {
		localStorage.setItem(localStorageKey(title), JSON.stringify(settings));
	} catch (err) {
		console.warn('[form] localStorage save failed:', err.message);
		message = storageErrorMessage(err);
	}
	// Written on success too, so an old failure notice goes away once a save works.
	document.getElementById('storage-error').textContent = message;
	return message;
}

// readSaved — returns the saved settings for a title, or null when there are none
// or they cannot be read.
function readSaved(title) {
	try {
		return JSON.parse(localStorage.getItem(localStorageKey(title)));
	} catch (err) {
		// Blocked storage throws on reads too. Nothing can be offered, so carry on as
		// if nothing was saved; the save on Publish tells the user.
		console.warn('[form] localStorage read failed:', err.message);
		return null;
	}
}

// emptyPlaces — returns one function per place in the form that is still empty and
// that the saved settings can fill; calling it fills that place. Each text field
// counts on its own, and the tags, the catalogs and the filter rows each as one.
function emptyPlaces(state) {
	const places = [];
	if (!state) return places;

	for (const [name, id] of Object.entries(SAVED_FIELDS)) {
		const box = document.getElementById(id);
		if (state[name] && !box.value.trim()) places.push(() => { box.value = state[name]; });
	}

	for (const group of ['tags', 'catalogs']) {
		const boxes = [...document.querySelectorAll(`[name="${group}"]`)];
		const saved = boxes.filter(box => state[group]?.includes(box.value));
		if (saved.length && !boxes.some(box => box.checked)) places.push(() => saved.forEach(box => {
			box.checked = true;
			box.closest('.tag-chip')?.classList.add('active');
		}));
	}

	// A row that was added but left blank does not count as filled in. Half a
	// number, like "1e", reads as blank too, but is there on the screen.
	const rowsBlank = [...document.querySelectorAll('#filter-rows input')].every(box => !box.value.trim() && !box.validity.badInput);
	if (state.filterRows?.length && rowsBlank) places.push(() => {
		document.getElementById('filter-rows').innerHTML = '';
		filterCount = 0;
		state.filterRows.forEach(r => addFilterRow(r.name, r.frames, r.minutes));
	});
	return places;
}

// The key of the offer that was dismissed: it is not made again for that title.
let dismissedKey = '';

// checkLocalStorageRestore — called when the title field is left, when a TIF filled
// in the title, and when Publish is pressed. Shows the restore banner when settings are saved for this
// title and would fill something in.
function checkLocalStorageRestore() {
	const title = document.getElementById('f-title').value.trim();
	const offer = title && localStorageKey(title) !== dismissedKey && emptyPlaces(readSaved(title)).length > 0;
	document.getElementById('restore-banner').classList.toggle('visible', !!offer);
	if (offer) document.getElementById('restore-banner-text').textContent =
		`Fill the empty fields with the settings saved for "${title}"? What is already filled in stays.`;
}

// applyLocalStorageRestore — called by the "Restore" button in the restore banner.
// Fills what is empty from the saved copy and replaces nothing.
// Fields that are unique per image (slug, date, astrobin_id, description) are
// intentionally left untouched.
function applyLocalStorageRestore() {
	const state = readSaved(document.getElementById('f-title').value.trim());
	document.getElementById('restore-banner').classList.remove('visible');
	// The copy can go between the offer and this click: clearing the site data, as
	// the full-storage notice advises, removes it.
	if (!state) document.getElementById('storage-error').textContent = 'No saved settings could be read for this title.';
	emptyPlaces(state).forEach(fill => fill());
}

// dismissRestore — hides the restore banner without applying changes.
// Called by the "Dismiss" button in the restore banner.
function dismissRestore() {
	dismissedKey = localStorageKey(document.getElementById('f-title').value);
	document.getElementById('restore-banner').classList.remove('visible');
}

// A notice under the title is about the title it was shown for.
document.getElementById('f-title').addEventListener('input', () => {
	document.getElementById('storage-error').textContent = '';
});
