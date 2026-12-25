// Joining the two published files, so that "the next coda" means next IN TIME.
//
// DominicaCodas.csv has the coda type but neither a clock time nor a usable order:
// its rows for 2005 to 2010 are largely sorted by number of clicks.
// sperm-whale-dialogues.csv has the time of each coda and which whale in the
// recording made it, but no coda type. The same coda appears in both with the same
// inter-click intervals, so the intervals are the join key.

import { parseCodas } from './parse.js';

// Intervals are rounded to this many decimals (0.1 ms) before they are compared.
const KEY_DECIMALS = 4;
// DominicaCodas.csv holds at most nine intervals, so codas above ten clicks have no
// partner there. Two-click codas have one interval: too little to identify a coda.
const MIN_CLICKS = 3;
const MAX_CLICKS = 10;

/**
 * One spelling per recording day.
 * Receives: a date from DominicaCodas.csv, "DD/MM/YYYY" or "DD-MM-YYYY" (both occur).
 * Returns: the same day as "DD/MM/YYYY".
 */
export function normalizeDate(date) {
	return date.replaceAll('-', '/');
}

// Join key: click count plus the rounded intervals. Receives a click count and an
// array of seconds; returns a string.
function intervalKey(nClicks, ici) {
	return `${nClicks}|${ici.map((v) => v.toFixed(KEY_DECIMALS)).join('|')}`;
}

/**
 * Parse sperm-whale-dialogues.csv.
 * Receives: the file's text (header REC,nClicks,Duration,ICI1..ICI28,Whale,TsTo).
 * Returns: an array of { recording, nClicks, ici, speaker, time }: `speaker` is the
 * whale's number inside that recording only, `time` is seconds.
 */
export function parseDialogues(csvText) {
	const lines = csvText.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.length > 0);
	if (lines.length === 0) return [];
	const headers = lines[0].split(',').map((h) => h.trim());
	const at = (name) => {
		const i = headers.indexOf(name);
		if (i === -1) throw new Error(`parseDialogues: missing required column "${name}"`);
		return i;
	};
	const [rec, clicks, ici1, whale, time] = ['REC', 'nClicks', 'ICI1', 'Whale', 'TsTo'].map(at);
	return lines.slice(1).map((line) => {
		const f = line.split(',');
		const nClicks = Number(f[clicks]);
		return {
			recording: f[rec],
			nClicks,
			ici: f.slice(ici1, ici1 + nClicks - 1).map(Number),
			speaker: f[whale],
			time: Number(f[time]),
		};
	});
}

/**
 * Give every timed coda its type, date and catalogue identity.
 * Receives: `catalogueCsv` (DominicaCodas.csv) and `dialoguesCsv`, both as text.
 * Returns: { codas, unmatched }. `codas` are parseCodas records plus `recording`,
 * `speaker` and `time`, ordered by recording and then by time. `unmatched` counts
 * timed codas left out because no single type could be assigned.
 *
 * Several catalogue rows can share one key. Such a coda is kept only when all
 * candidates from the recording's own day agree on type and identity.
 */
export function joinTimedCodas(catalogueCsv, dialoguesCsv) {
	const byKey = new Map();
	for (const c of parseCodas(catalogueCsv)) {
		const key = intervalKey(c.nClicks, c.ici);
		if (!byKey.has(key)) byKey.set(key, []);
		byKey.get(key).push({ ...c, date: normalizeDate(c.date) });
	}
	const timed = parseDialogues(dialoguesCsv);
	const candidates = timed.map((d) => (d.nClicks >= MIN_CLICKS && d.nClicks <= MAX_CLICKS
		? byKey.get(intervalKey(d.nClicks, d.ici)) ?? [] : []));

	// A recording's day: the day most of its unambiguous matches carry.
	const votes = new Map();
	timed.forEach((d, i) => {
		if (candidates[i].length !== 1) return;
		if (!votes.has(d.recording)) votes.set(d.recording, new Map());
		const days = votes.get(d.recording);
		const day = candidates[i][0].date;
		days.set(day, (days.get(day) ?? 0) + 1);
	});
	const dayOf = new Map([...votes].map(([recording, days]) => (
		[recording, [...days].sort((a, b) => b[1] - a[1])[0][0]])));

	const codas = [];
	timed.forEach((d, i) => {
		const sameDay = candidates[i].filter((c) => c.date === dayOf.get(d.recording));
		const answers = new Set(sameDay.map((c) => `${c.codaType}|${c.whaleId}`));
		if (answers.size !== 1) return;
		codas.push({ ...sameDay[0], recording: d.recording, speaker: d.speaker, time: d.time });
	});
	// Array.prototype.sort is stable, so codas that start together keep file order.
	codas.sort((a, b) => a.recording.localeCompare(b.recording) || a.time - b.time);
	return { codas, unmatched: timed.length - codas.length };
}
