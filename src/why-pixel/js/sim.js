// sim.js: runs the NAND netlist fast, and remembers enough to go back in time.
//
// makeSim() writes a small WebAssembly program, byte by byte: about one "and" or "or" per NAND
// gate, in order, inside a loop over clock cycles. Timeline keeps the key events and a snapshot
// every 32768 cycles, so that any past moment can be recomputed.
(function (WP) {
	"use strict";

	const KEY = 0x500, CHUNK = 32768, MAX_SNAPSHOTS = 1500, MAX_CHUNKS = 48;

	// Where things live in the WebAssembly memory (byte addresses).
	const ROM = 0, MEM = 8192, WRITES = 16384, REGWRITES = 32768, REGS = 32800, PCWORD = 32816;
	const LOG = 65536, LOG_STEP = 65536;		// four logs of 32768 16-bit words: pc, addr, val, mrd

	// ---- Emitting WebAssembly -------------------------------------------------------------------

	// Whole numbers in WebAssembly files are written 7 bits at a time (LEB128).
	function unsigned(n) {
		const out = [];
		do { out.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n);
		return out;
	}
	function signed(n) {
		const out = [];
		for (let i = 0; i < 5; i++) {
			const low = n & 127;
			n >>= 7;
			const last = (n === 0 && !(low & 64)) || (n === -1 && (low & 64));
			out.push(last ? low : low | 128);
			if (last) break;
		}
		return out;
	}

	// The instructions used here, each a function that appends its bytes to `code`.
	function makeAssembler() {
		const code = [];
		const op = (...bytes) => { for (const x of bytes) code.push(x); };
		return {
			code,
			get: (l) => op(0x20, ...unsigned(l)), set: (l) => op(0x21, ...unsigned(l)),
			num: (n) => op(0x41, ...signed(n)),
			load16: (at) => op(0x2f, 1, ...unsigned(at)), store16: (at) => op(0x3b, 1, ...unsigned(at)),
			store32: (at) => op(0x36, 2, ...unsigned(at)),
			add: () => op(0x6a), and: () => op(0x71), or: () => op(0x72), xor: () => op(0x73),
			shl: () => op(0x74), shr: () => op(0x76), equal: () => op(0x46), less: () => op(0x49),
			loop: () => op(0x03, 0x40), iff: () => op(0x04, 0x40), otherwise: () => op(0x05), end: () => op(0x0b),
			again: (depth) => op(0x0d, ...unsigned(depth)),
		};
	}

	// Wraps one function body into a complete module: imports a memory "m.m", exports "run".
	function moduleBytes(params, locals, code) {
		const section = (id, body) => [id, ...unsigned(body.length), ...body];
		const i32 = 0x7f;
		const body = [1, ...unsigned(locals), i32].concat(code, [0x0b]);
		return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
			section(1, [1, 0x60, params, ...Array(params).fill(i32), 0]),		// type: (i32...) -> nothing
			section(2, [1, 1, 0x6d, 1, 0x6d, 2, 0, 5]),							// import memory, 5 pages of 64 KiB
			section(3, [1, 0]),
			section(7, [1, 3, 0x72, 0x75, 0x6e, 0, 0]),							// export "run"
			section(10, [1, ...unsigned(body.length)].concat(body))));
	}

	// Gives every net a local variable. A gate's variable is free again after its last reader, which
	// brings about 2700 nets down to a few hundred variables.
	function assignLocals(net, firstFree) {
		const lastUse = new Int32Array(net.nets).fill(-1);
		for (let g = net.firstGate; g < net.nets; g++) lastUse[net.A[g]] = lastUse[net.B[g]] = g;
		const forever = (x) => { lastUse[x] = net.nets; };
		[...net.out.PC, ...net.out.R.slice(1).flat(), ...net.out.ADDR, ...net.out.WDATA, ...net.out.WB,
			net.out.WE, net.out.RWE].forEach(forever);
		const local = new Int32Array(net.nets).fill(-1), free = [];
		let next = firstFree;
		for (let s = 2; s < net.firstGate; s++) local[s] = next++;		// sources keep theirs
		for (let g = net.firstGate; g < net.nets; g++) {
			for (const x of new Set([net.A[g], net.B[g]])) {
				if (x >= net.firstGate && lastUse[x] === g) free.push(local[x]);
			}
			local[g] = free.length ? free.pop() : next++;
		}
		return { local, end: next };
	}

	// The WebAssembly function run(n, cycle, log): n clock cycles, starting at cycle number `cycle`.
	function compileRun(net) {
		const w = makeAssembler();
		const N = 0, CYCLE = 1, WANTLOG = 2, IWORD = 3, PCNOW = 4, ADDR = 5, MRDWORD = 6, I = 7, D = 8;
		const { local, end } = assignLocals(net, 9);
		// Inverting costs as much as the "and" itself, so it is put off: flipped[x] = 1 means that the
		// variable holds the opposite of the wire. Often the next gate can use it as it is.
		const flipped = new Uint8Array(net.nets);
		const wire = (x) => {
			if (x < 2) { w.num(x); return; }
			w.get(local[x]);
			if (flipped[x]) { w.num(1); w.xor(); }
		};
		const gates = (from, to) => {
			for (let g = from; g < to; g++) {
				const a = net.A[g], b = net.B[g];
				if (a === b) {									// an inverter: same bit, other meaning
					w.get(local[a]);
					flipped[g] = flipped[a] ^ 1;
				} else if (flipped[a] && flipped[b]) {			// not (not p and not q) = p or q
					w.get(local[a]); w.get(local[b]); w.or();
				} else {
					wire(a); wire(b); w.and();
					flipped[g] = 1;
				}
				w.set(local[g]);
			}
		};
		// Bits -> number, left on the stack; and number (in a local) -> bits.
		const pack = (bits) => bits.forEach((x, i) => { wire(x); if (i) { w.num(i); w.shl(); w.or(); } });
		const unpack = (word, bits) => bits.forEach((x, i) => {
			w.get(word); if (i) { w.num(i); w.shr(); } w.num(1); w.and(); w.set(local[x]);
		});
		const byteAt = (index, size) => { w.get(index); w.num(size); w.shl(); };
		const log = (which, value) => { byteAt(I, 1); value(); w.store16(LOG + which * LOG_STEP); };
		const { src, out } = net;

		for (let k = 1; k < 8; k++) { w.num(0); w.load16(REGS + 2 * k); w.set(IWORD); unpack(IWORD, src.R[k]); }
		w.num(0); w.load16(PCWORD); w.set(PCNOW); unpack(PCNOW, src.PC);
		w.loop();
		// Fetch, first half of the gates, memory read, second half.
		pack(src.PC); w.set(PCNOW);
		byteAt(PCNOW, 1); w.load16(ROM); w.set(IWORD); unpack(IWORD, src.INSTR);
		gates(net.firstGate, net.split);
		pack(out.ADDR); w.set(ADDR);
		byteAt(ADDR, 1); w.load16(MEM); w.set(MRDWORD); unpack(MRDWORD, src.MRD);
		gates(net.split, net.nets);

		w.get(WANTLOG); w.iff();
		log(0, () => w.get(PCNOW));
		log(1, () => w.get(ADDR));
		wire(out.RWE); w.iff(); log(2, () => pack(out.WB));
		w.otherwise(); wire(out.WE); w.iff(); log(2, () => pack(out.WDATA));
		w.otherwise(); log(2, () => w.num(0)); w.end(); w.end();
		w.get(IWORD); w.num(12); w.shr(); w.num(4); w.equal(); w.iff();
		log(3, () => w.get(MRDWORD)); w.otherwise(); log(3, () => w.num(0)); w.end();
		w.end();

		// The tick: memory, the "who wrote this last" notes, then all flip-flops at once.
		w.get(CYCLE); w.num(1); w.add(); w.set(CYCLE);
		wire(out.WE); w.iff();
		byteAt(ADDR, 1); pack(out.WDATA); w.store16(MEM);
		byteAt(ADDR, 2); w.get(CYCLE); w.store32(WRITES);
		w.end();
		wire(out.RWE); w.iff();
		w.get(IWORD); w.num(9); w.shr(); w.num(7); w.and(); w.set(D);
		w.get(IWORD); w.num(12); w.shr(); w.num(9); w.equal(); w.iff(); w.num(7); w.set(D); w.end();	// call writes r7
		w.get(D); w.iff(); byteAt(D, 2); w.get(CYCLE); w.store32(REGWRITES); w.end();	// r0 is never written
		w.end();
		const from = [...out.PC, ...out.R.slice(1).flat()], to = [...src.PC, ...src.R.slice(1).flat()];
		from.forEach(wire);
		for (let i = to.length - 1; i >= 0; i--) w.set(local[to[i]]);
		w.get(I); w.num(1); w.add(); w.set(I);
		w.get(I); w.get(N); w.less(); w.again(0);
		w.end();

		for (let k = 1; k < 8; k++) { w.num(0); pack(src.R[k]); w.store16(REGS + 2 * k); }
		w.num(0); pack(src.PC); w.store16(PCWORD);
		return moduleBytes(3, end - 3, w.code);
	}

	// ---- The simulator --------------------------------------------------------------------------

	WP.makeSim = async function (net, program) {
		const memory = new WebAssembly.Memory({ initial: 5 });
		const { instance } = await WebAssembly.instantiate(compileRun(net), { m: { m: memory } });
		const words = new Uint16Array(memory.buffer), longs = new Int32Array(memory.buffer);
		const rom = Uint16Array.from({ length: 4096 }, (_, i) => program.rom[i] || 0);
		const data = Uint16Array.from({ length: 4096 }, (_, i) => program.data[i] || 0);
		words.set(rom, ROM / 2);

		// One WebAssembly instance serves many states: each call copies the state in and out (about
		// 25 KB).
		function call(state, n, wantLog) {
			if (n <= 0) return;
			words.set(state.mem, MEM / 2);
			longs.set(state.lastWrite, WRITES / 4);
			longs.set(state.lastReg, REGWRITES / 4);
			words.set(state.r, REGS / 2);
			words[PCWORD / 2] = state.pc;
			instance.exports.run(n, state.cycle, wantLog ? 1 : 0);
			state.mem.set(words.subarray(MEM / 2, MEM / 2 + 4096));
			state.lastWrite.set(longs.subarray(WRITES / 4, WRITES / 4 + 4096));
			state.lastReg.set(longs.subarray(REGWRITES / 4, REGWRITES / 4 + 8));
			state.r.set(words.subarray(REGS / 2, REGS / 2 + 8));
			state.pc = words[PCWORD / 2];
			state.cycle += n;
		}

		function runLog(state, n) {
			const log = { start: state.cycle, n };
			const names = ["pc", "addr", "val", "mrd"];
			for (const name of names) log[name] = new Uint16Array(n);
			for (let done = 0; done < n; done += CHUNK) {			// the log area holds one chunk
				const part = Math.min(CHUNK, n - done);
				call(state, part, true);
				names.forEach((name, i) => {
					const at = (LOG + i * LOG_STEP) / 2;
					log[name].set(words.subarray(at, at + part), done);
				});
			}
			return log;
		}

		// Every wire's value in one cycle, in plain JavaScript: slow, but shows all of them.
		function evalNets({ pc, r, instr, mrd }) {
			const v = new Uint8Array(net.nets);
			v[1] = 1;
			const put = (bits, word) => bits.forEach((x, i) => { v[x] = (word >> i) & 1; });
			put(net.src.PC, pc); put(net.src.INSTR, instr); put(net.src.MRD, mrd);
			for (let k = 1; k < 8; k++) put(net.src.R[k], r[k]);
			for (let g = net.firstGate; g < net.nets; g++) v[g] = (v[net.A[g]] & v[net.B[g]]) ^ 1;
			return v;
		}

		return {
			rom, data, net,
			state: () => ({ cycle: 0, pc: 0, r: new Uint16Array(8), mem: data.slice(), lastWrite: new Int32Array(4096), lastReg: new Int32Array(8) }),
			clone: (s) => ({ cycle: s.cycle, pc: s.pc, r: s.r.slice(), mem: s.mem.slice(), lastWrite: s.lastWrite.slice(), lastReg: s.lastReg.slice() }),
			run: (state, n) => call(state, n, false),
			runLog, evalNets,
		};
	};

	// ---- Time -----------------------------------------------------------------------------------

	class Timeline {
		constructor(sim, keys = []) {
			this.sim = sim;
			this.keys = keys.map((k) => ({ cycle: k.cycle, code: k.code })).sort((a, b) => a.cycle - b.cycle);
			this.now = sim.state();
			this.snapshots = [sim.clone(this.now)];		// sorted by cycle, never changed once stored
			this.maxSnapshots = MAX_SNAPSHOTS;			// about 25 KB each
			this.chunks = new Map();					// finished logs, least recently used first
		}
		get cycle() { return this.now.cycle; }

		// A key event at the current cycle. It goes behind others of the same cycle and before any
		// later ones (a fork can still have some ahead of it).
		press(code) {
			const at = this._firstKey(this.cycle + 1);
			this.keys.splice(at, 0, { cycle: this.cycle, code });
		}

		// Index of the first key event at or after a cycle.
		_firstKey(cycle) {
			let i = this.keys.length;
			while (i > 0 && this.keys[i - 1].cycle >= cycle) i--;
			return i;
		}

		// Runs a state up to `end`, stopping at key events to put their code into memory. `step` runs
		// a stretch without events; key events at `end` itself are left for the next call.
		_play(state, end, step) {
			let k = this._firstKey(state.cycle);
			while (state.cycle < end) {
				for (; k < this.keys.length && this.keys[k].cycle === state.cycle; k++) {
					state.mem[KEY] = this.keys[k].code;
					state.lastWrite[KEY] = -(k + 1);
				}
				const stop = k < this.keys.length ? Math.min(end, this.keys[k].cycle) : end;
				step(state, stop - state.cycle);
			}
		}

		advance(n) {
			const end = this.cycle + n;
			while (this.cycle < end) {
				const boundary = (Math.floor(this.cycle / CHUNK) + 1) * CHUNK;
				this._play(this.now, Math.min(end, boundary), this.sim.run);
				if (this.cycle === boundary) this._snapshot();
			}
		}

		// Above the cap, every second snapshot of the older three quarters goes. Repeated, that leaves
		// the far past with wide gaps and the recent past with narrow ones; stateAt just runs longer.
		_snapshot() {
			this.snapshots.push(this.sim.clone(this.now));
			if (this.snapshots.length <= this.maxSnapshots) return;
			const old = Math.floor(this.snapshots.length * 0.75);
			this.snapshots = this.snapshots.filter((_, i) => i >= old || i % 2 === 0);
		}

		stateAt(cycle) {
			if (!(cycle >= 0 && cycle <= this.cycle)) throw new RangeError(`cycle ${cycle} is outside 0..${this.cycle}`);
			if (cycle === this.cycle) return this.sim.clone(this.now);
			let lo = 0, hi = this.snapshots.length - 1;
			while (lo < hi) {									// last snapshot that is not after `cycle`
				const mid = (lo + hi + 1) >> 1;
				if (this.snapshots[mid].cycle <= cycle) lo = mid; else hi = mid - 1;
			}
			const state = this.sim.clone(this.snapshots[lo]);
			this._play(state, cycle, this.sim.run);
			return state;
		}

		chunk(k) {
			const kept = this.chunks.get(k);
			if (kept) {
				this.chunks.delete(k);							// back in as the most recently used
				this.chunks.set(k, kept);
				return kept;
			}
			const start = k * CHUNK, end = Math.min(start + CHUNK, this.cycle);
			const state = this.stateAt(start);
			const writers = { reg: state.lastReg.slice(), mem: state.lastWrite.slice() };
			const n = end - start, log = { start, n };
			for (const name of ["pc", "addr", "val", "mrd"]) log[name] = new Uint16Array(n);
			this._play(state, end, (s, count) => {
				const at = s.cycle - start, part = this.sim.runLog(s, count);
				for (const name of ["pc", "addr", "val", "mrd"]) log[name].set(part[name], at);
			});
			this._addWriters(log, writers);
			if (n === CHUNK) {
				this.chunks.set(k, log);
				if (this.chunks.size > MAX_CHUNKS) this.chunks.delete(this.chunks.keys().next().value);
			}
			return log;
		}

		// Adds, for each cycle, who wrote the three things the instruction reads. `last` holds the
		// writers at the start of the chunk and is carried along.
		_addWriters(log, last) {
			const { rom } = this.sim, { n, start } = log;
			const prevA = new Int32Array(n), prevB = new Int32Array(n), prevMem = new Int32Array(n);
			let k = this._firstKey(start);
			for (let i = 0; i < n; i++) {
				for (; k < this.keys.length && this.keys[k].cycle === start + i; k++) last.mem[KEY] = -(k + 1);
				const word = rom[log.pc[i]], op = word >> 12, d = (word >> 9) & 7;
				const readsD = op >= 5 && op <= 7;				// sw, bz, bnz
				prevA[i] = last.reg[(word >> 6) & 7];
				prevB[i] = last.reg[readsD ? d : (word >> 3) & 7];
				if (op === 4) prevMem[i] = last.mem[log.addr[i]];
				if (op === 5) last.mem[log.addr[i]] = start + i + 1;
				const writes = !(readsD || op === 8 || op === 10 || op === 15);
				const target = op === 9 ? 7 : d;				// call always writes r7
				if (writes && target !== 0) last.reg[target] = start + i + 1;
			}
			Object.assign(log, { prevA, prevB, prevMem });
		}

		// The same game without key event k, standing at that event's cycle. The past is shared, since
		// stored snapshots are never changed.
		fork(k) {
			const { cycle } = this.keys[k];
			const other = new Timeline(this.sim, this.keys.filter((_, i) => i !== k));
			other.maxSnapshots = this.maxSnapshots;
			other.now = this.stateAt(cycle);
			other.snapshots = this.snapshots.filter((s) => s.cycle <= cycle);
			return other;
		}
	}
	WP.Timeline = Timeline;
})(globalThis.WP ??= {});
