/* rng.js — a small seeded random number generator.
 *
 * mulberry32: a 32-bit generator with one word of state. Used by the Werner model,
 * the only random one here, so a Werner run is repeatable from its seed (the tests pin
 * that). Math.random() cannot be seeded, so it is never used in the model.
 * Not cryptographic, and does not need to be: it only has to be fast and repeatable.
 */

/**
 * makeRng(seed) -> function returning a float in [0, 1).
 * seed: any integer (taken as unsigned 32-bit). Same seed, same sequence, on any
 * JavaScript engine, because it uses only 32-bit integer arithmetic (Math.imul, >>>).
 */
export function makeRng(seed) {
	let a = seed >>> 0;
	return function next() {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
