/* src/vacuous.js — the logic behind Interactive B, "a test that cannot catch
 * the bug".
 *
 * Pure functions, no DOM. The panel on the page shows two versions of a test
 * for centroid(pts) and a button that puts one mistake into the centroid
 * FORMULA: dividing by one point too few (n − 1). This module RUNS those
 * tests (no eval — Power of Ten rule 8: the "source" strings below are for
 * display, the execution is plain functions with the same semantics; the
 * test suite executes the displayed text in a node:vm sandbox and checks
 * that it agrees with runPanel() in every cell) and reports pass/fail, so
 * what the panel says is the result of a computation the tests can see.
 *
 * The two tabs model two single-file test scripts written by the same
 * person, who holds one idea of what a centroid is:
 *   CIRCULAR — the file restates that idea as `mean` and asserts
 *              centroid(pts) equals mean(pts).
 *   KNOWN    — the file asserts centroid([[0,0],[2,0]]) equals [1, 0], an
 *              answer worked out by hand, independent of the formula.
 * When the idea is wrong, it is wrong in both places the circular file
 * writes it down, so the circular test stays green; the known-answer test
 * turns red. That is the claim the page makes, and the only one: a restated
 * test inherits the code's mistakes. (An earlier version hollowed the body to
 * `return mean(pts)`, which delegated to the test's own oracle; two reviewers
 * pointed out that a real deletion fails a restated test too, QA 2026-12-10
 * XA-1/XK-1, so that demonstration claimed more than it showed.)
 */

export const CIRCULAR = "circular";
export const KNOWN = "known";

/* The circular test's input: three points with a non-trivial centroid
 * ([1, 1]) so a hard-coded [0, 0] could not sneak past it. Frozen — shared
 * fixtures are read-only (Power of Ten rule 6). */
const PTS = Object.freeze([[0, 0], [2, 0], [1, 3]]);
const KNOWN_INPUT = Object.freeze([[0, 0], [2, 0]]);
const KNOWN_ANSWER = Object.freeze([1, 0]);

/* The divisor the author believes in: n (right) or n − 1 (the bug). Receives
 * the point count and the bug flag; returns the divisor, and throws when the
 * bug would divide by zero (one point) rather than print Infinity. */
function divisorFor(n, buggy) {
	const d = buggy ? n - 1 : n;
	if (!(d >= 1)) throw new RangeError(`no centroid for ${n} point(s) with divisor ${d}`);
	return d;
}

/* The centroid: mean of the x's and of the y's, divided by the author's
 * divisor. Receives an array of [x, y] pairs and the bug flag (default
 * false: the correct formula); returns [mx, my]. */
export function centroid(pts, buggy = false) {
	if (!Array.isArray(pts) || pts.length < 1) throw new RangeError("centroid of no points");
	const d = divisorFor(pts.length, buggy);
	let sx = 0, sy = 0;
	for (const [x, y] of pts) { sx += x; sy += y; }
	return [sx / d, sy / d];
}

/* The circular test's inline oracle: the SAME idea as centroid(), written a
 * second time by the same author. Kept as a separate function (not an
 * alias) on purpose: the panel's point is that two copies of one idea agree
 * even when the idea is wrong, and an alias would make that trivially true
 * instead of demonstrably true. Receives the points and the bug flag;
 * returns [mx, my]. */
export function meanOfPoints(pts, buggy = false) {
	if (!Array.isArray(pts) || pts.length < 1) throw new RangeError("mean of no points");
	const d = divisorFor(pts.length, buggy);
	let sx = 0, sy = 0;
	for (const [x, y] of pts) { sx += x; sy += y; }
	return [sx / d, sy / d];
}

/* Exact comparison of two [x, y] pairs. Receives two arrays; returns true iff
 * both have length 2 and the coordinates are identical (===, no tolerance —
 * these fixtures are small integers and exact halves). */
export function samePoint(a, b) {
	return Array.isArray(a) && Array.isArray(b) && a.length === 2 && b.length === 2
		&& a[0] === b[0] && a[1] === b[1];
}

/* Formats a point for the status line. Receives [x, y]; returns "[1, 0]". */
export function fmt(p) {
	return `[${p[0]}, ${p[1]}]`;
}

/* Runs one tab's test with the correct or the buggy formula and reports the
 * outcome the panel prints.
 *
 * Receives { tab: CIRCULAR | KNOWN, buggy: boolean }.
 * Returns { pass, actual, expected, message }: message begins with "PASS —"
 * or "FAIL —" so the state is carried by text, not colour alone, and a PASS
 * on a wrong formula names the true centroid so the reader sees what the
 * green line is hiding. */
export function runPanel({ tab, buggy }) {
	if (tab !== CIRCULAR && tab !== KNOWN) throw new RangeError(`unknown tab: ${tab}`);
	if (typeof buggy !== "boolean") throw new TypeError(`buggy must be a boolean, got ${buggy}`);
	const input = tab === CIRCULAR ? PTS : KNOWN_INPUT;
	const actual = centroid(input, buggy);
	const expected = tab === CIRCULAR ? meanOfPoints(input, buggy) : KNOWN_ANSWER;
	const pass = samePoint(actual, expected);
	let message = `${pass ? "PASS" : "FAIL"} — centroid returned ${fmt(actual)}, test expected ${fmt(expected)}`;
	if (pass && buggy) message += `; the true centroid is ${fmt(centroid(input))}`;
	return { pass, actual, expected, message };
}

/* Writes a list of points as a JavaScript literal, "[[0, 0], [2, 0]]".
 * Receives an array of [x, y]; returns the text. */
function pointsLiteral(pts) {
	return `[${pts.map(fmt).join(", ")}]`;
}

/* The source text the panel displays for each tab and formula state: one
 * file per tab, function first, test below, exactly what runPanel() models.
 * The fixture literals are written from PTS / KNOWN_INPUT / KNOWN_ANSWER, so
 * the displayed numbers cannot drift from the ones runPanel() uses (QA FR-1);
 * test/vacuous.test.js also runs this text in a sandbox to hold it to that.
 * Receives { tab, buggy }; returns a string of JavaScript (tab-indented). */
export function sourceFor({ tab, buggy }) {
	if (tab !== CIRCULAR && tab !== KNOWN) throw new RangeError(`unknown tab: ${tab}`);
	if (typeof buggy !== "boolean") throw new TypeError(`buggy must be a boolean, got ${buggy}`);
	const div = buggy ? "(pts.length - 1)" : "pts.length";
	const note = buggy ? " // the bug: one point too few" : "";
	const formula = "\tlet sx = 0, sy = 0;\n\tfor (const [x, y] of pts) { sx += x; sy += y; }\n"
		+ `\treturn [sx / ${div}, sy / ${div}];${note}\n`;
	const fn = `function centroid(pts) {\n${formula}}`;
	if (tab === CIRCULAR) {
		return `${fn}\n\n// the test, with the formula restated inline\n`
			+ `const mean = (pts) => {\n${formula}};\n`
			+ "test(\"centroid matches the mean\", () => {\n"
			+ `\tconst pts = ${pointsLiteral(PTS)};\n`
			+ "\tassert.deepEqual(centroid(pts), mean(pts));\n});";
	}
	return `${fn}\n\n// the test, against an answer worked out by hand\n`
		+ "test(\"two points: the centroid is the midpoint\", () => {\n"
		+ `\tassert.deepEqual(centroid(${pointsLiteral(KNOWN_INPUT)}), ${fmt(KNOWN_ANSWER)});\n});`;
}
