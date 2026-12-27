// why.js: answers "why is this bit what it is?", gate by gate and backwards in time.
//
// The rule at the bottom is exact. A NAND gate gives 0 only when both inputs are 1,
// and 1 as soon as any input is 0. So:
//   - an output of 1 is fully explained by ONE input that is 0;
//   - an output of 0 needs BOTH inputs at 1, so both are part of the explanation.
// Walking that rule backwards from a wire ends at the edges of one clock cycle:
// a register bit, a bit read from memory, a bit of the instruction word, or the
// program counter. A register or memory bit was written by an earlier instruction,
// so the question moves to that earlier cycle and the walk goes on there.
//
// A walk like that branches. To show ONE chain, we search for the cheapest way back to a
// key press (see `search`), and every hop of it is a real walk through gates.
// When the value itself comes from a constant in the program (for example `dx = 1`),
// the values have no more history, and the only question left is "why did that line
// run at all?". That is answered by the last test (branch) which decided it.
(function (WP) {
	"use strict";

	const CHUNK = 32768; // cycles per log chunk, fixed by the contract with sim.js
	const KEY = 0x500; // the memory cell where key presses arrive
	const COST = { value: 2, address: 3, control: 9 }; // see `search`
	const MAX_CHUNKS = 400; // how far back a scan may look: about 3.6 minutes of play
	const MAX_LOADS = 60; // how many log chunks one question may replay (about 2 seconds of waiting)
	const LIMIT = Symbol("stopped at the limit"); // answer of a scan that was cut short
	const MAX_NODES = 60000; // upper bound for the search, so a query always ends

	// Splits an instruction word into its fields (see CONTRACT.md, section 1).
	function fields(w) {
		return { op: w >> 12, d: (w >> 9) & 7, a: (w >> 6) & 7, b: (w >> 3) & 7 };
	}

	class Why {
		// timeline: the recorded run (sim.js). netlist: the gates. program: the compiled game.
		constructor(timeline, netlist, program) {
			this.t = timeline;
			this.n = netlist;
			this.p = program;
			this.maxLoads = MAX_LOADS; // a test sets this lower to meet the limit quickly
			this.source = this.describeSources();
			this.programOnly = this.findProgramOnlyWires();
			this.guards = this.findGuards();
		}

		// For every source wire, note what it is: kind, register and bit number.
		describeSources() {
			const map = new Map([[0, { kind: "const", bit: 0 }], [1, { kind: "const", bit: 0 }]]);
			const s = this.n.src;
			s.INSTR.forEach((net, bit) => map.set(net, { kind: "instr", bit }));
			s.MRD.forEach((net, bit) => map.set(net, { kind: "mem", bit }));
			s.PC.forEach((net, bit) => map.set(net, { kind: "pc", bit }));
			for (let r = 1; r < 8; r++) s.R[r].forEach((net, bit) => map.set(net, { kind: "reg", reg: r, bit }));
			return map;
		}

		// Marks wires that depend on nothing but the instruction word. When a NAND is 1 and
		// BOTH inputs are 0, either one explains it. We then prefer the wire decided by the
		// instruction alone: "this register was not selected" is a better reason than
		// "this unselected register happened to hold a 0".
		findProgramOnlyWires() {
			const { A, B, nets, firstGate } = this.n;
			const only = new Uint8Array(nets);
			for (const [net, s] of this.source) if (s.kind === "instr" || s.kind === "const") only[net] = 1;
			for (let g = firstGate; g < nets; g++) only[g] = only[A[g]] & only[B[g]];
			return only;
		}

		// Which inputs of gate g explain its output, given all wire values v of that cycle?
		need(g, v) {
			const a = this.n.A[g], b = this.n.B[g];
			if (v[g] === 0) return a === b ? [a] : [a, b]; // both had to be 1
			if (v[a] === 0 && v[b] === 0) return [this.programOnly[b] && !this.programOnly[a] ? b : a];
			return [v[a] === 0 ? a : b];
		}

		// The log of 32768 cycles. The newest one is still growing, so the timeline does not
		// keep it; while time stands still for a question we remember it here. When time has
		// moved on, everything remembered about single cycles is dropped too (a cheap way to
		// be sure that nothing old is used).
		chunk(k) {
			if (this.keptAt !== this.t.cycle) {
				this.keptAt = this.t.cycle;
				this.kept = new Map();
				this.infoCache = this.wireCache = this.guardCache = undefined;
			}
			let log = this.kept.get(k);
			if (!log) {
				// About 0.7 MB each, so keep 150 at most and let the oldest one go.
				if (this.kept.size >= 150) this.kept.delete(this.kept.keys().next().value);
				this.kept.set(k, log = this.t.chunk(k));
				this.loads = (this.loads ?? 0) + 1;
			}
			return log;
		}

		// ---- one cycle -------------------------------------------------------------

		// Everything known about cycle c: the instruction, its operands, the writers of
		// those operands, and the value of every wire. Read from the replayed log.
		cycleInfo(c) {
			const log = this.chunk(Math.floor(c / CHUNK)), i = c % CHUNK;
			const cache = this.infoCache ??= new Map();
			if (cache.has(c)) return cache.get(c);
			const pc = log.pc[i], instr = this.p.rom[pc], f = fields(instr);
			const portB = f.op >= 5 && f.op <= 7 ? f.d : f.b; // sw, bz, bnz read register d
			const info = {
				cycle: c, pc, instr, ...f, portB,
				addr: log.addr[i], val: log.val[i], mrd: f.op === 4 ? log.mrd[i] : 0,
				prevA: log.prevA[i], prevB: log.prevB[i], prevMem: log.prevMem[i],
			};
			// Only the two registers on the read ports can matter for a real explanation.
			const r = new Uint16Array(8);
			if (f.a) r[f.a] = this.writtenValue(info.prevA);
			if (portB) r[portB] = this.writtenValue(info.prevB);
			info.r = r;
			if (cache.size > 20000) cache.clear(); // bounded, see MAX_NODES
			cache.set(c, info);
			return info;
		}

		// The value an earlier writer left in a register (writer = its cycle + 1; 0 = never).
		writtenValue(writer) {
			if (writer <= 0) return 0;
			const c = writer - 1;
			return this.chunk(Math.floor(c / CHUNK)).val[c % CHUNK];
		}

		// Values of all wires in that cycle. Kept for the last few cycles only.
		wires(info) {
			const cache = this.wireCache ??= new Map();
			let v = cache.get(info.cycle);
			if (!v) {
				v = this.t.sim.evalNets({ pc: info.pc, r: info.r, instr: info.instr, mrd: info.mrd });
				if (cache.size > 200) cache.clear();
				cache.set(info.cycle, v);
			}
			return v;
		}

		// The output wire that carries bit `bit` of what the instruction wrote.
		outputNet(info, bit) {
			if (info.op === 5) return this.n.out.WDATA[bit];
			return this.n.out.WB[bit];
		}

		// Walks the gates back from `net` and returns every source wire that is part of the
		// explanation, with the gate path that leads to it (shortest path, output first).
		// `from[w]` remembers the wire we came from; `mark[w]` says in which walk, so that the
		// two arrays need not be cleared for each of the many thousand walks of one question.
		walk(net, v) {
			const mark = this.walkMark ??= new Int32Array(this.n.nets), from = this.walkFrom ??= new Int32Array(this.n.nets);
			const id = this.walkId = (this.walkId ?? 0) + 1;
			const queue = [net], leaves = [];
			mark[net] = id; from[net] = -1;
			for (let i = 0; i < queue.length; i++) { // bounded: each wire enters once
				const w = queue[i];
				if (w < this.n.firstGate) { leaves.push(w); continue; }
				for (const x of this.need(w, v)) if (mark[x] !== id) { mark[x] = id; from[x] = w; queue.push(x); }
			}
			return leaves;
		}

		// The gates on the way from the output wire to one of the leaves of its walk.
		pathTo(net, leaf, v) {
			this.walk(net, v); // fills walkFrom for exactly this question
			const out = [];
			for (let w = leaf; w !== -1; w = this.walkFrom[w]) out.push(w);
			return out.reverse();
		}

		// ---- why did this line run at all? -------------------------------------------

		// For each instruction, find the branches that decide whether it runs (classic
		// control dependence): instruction X depends on branch B if, taking one side of B,
		// X is certain to run, and taking the other side it is not. "Certain" is computed as
		// post-dominance: X lies on every way from here to the end of the function.
		findGuards() {
			const guards = new Array(this.p.size).fill(null).map(() => []);
			for (const f of this.p.functions) this.findGuardsIn(f.start, f.end, guards);
			return guards;
		}

		// Where can the program go after the instruction at pc, staying in the function?
		successors(pc) {
			const w = this.p.rom[pc], op = w >> 12;
			if (op === 6 || op === 7) return [pc + 1, (pc + 1 + (((w & 511) ^ 256) - 256)) & 4095];
			if (op === 8) return [w & 4095];
			if (op === 10 || op === 15) return []; // return, halt
			return [pc + 1]; // a call comes back to the next instruction
		}

		findGuardsIn(start, end, guards) { // end = first address after the function
			const count = end - start, words = Math.ceil((count + 1) / 32);
			const EXIT = count; // an extra node: the function has ended
			const succ = [];
			for (let i = 0; i < count; i++) {
				const s = this.successors(start + i).map((x) => (x >= start && x < end ? x - start : EXIT));
				succ.push(s.length ? s : [EXIT]);
			}
			// The main part never ends (it plays again and again), and "every way to the end" says
			// nothing where there is no end. So for this question only, a jump backwards that can
			// never reach the end counts as a possible end: one round of the loop is then judged.
			const ends = new Uint8Array(count + 1);
			ends[EXIT] = 1;
			for (let round = 0, more = true; more && round <= count; round++) {
				more = false;
				for (let i = count - 1; i >= 0; i--) if (!ends[i] && succ[i].some((s) => ends[s])) { ends[i] = 1; more = true; }
			}
			for (let i = 0; i < count; i++) if (!ends[i] && succ[i].length === 1 && succ[i][0] <= i) succ[i] = [succ[i][0], EXIT];
			// pdom[i] = set (as bits) of instructions that lie on every way from i to the end.
			const pdom = [];
			for (let i = 0; i < count; i++) pdom.push(new Uint32Array(words).fill(0xffffffff));
			pdom.push(new Uint32Array(words));
			const set = (bits, i) => { bits[i >> 5] |= 1 << (i & 31); };
			const has = (bits, i) => (bits[i >> 5] >>> (i & 31)) & 1;
			set(pdom[EXIT], EXIT);
			for (let round = 0, changed = true; changed; round++) {
				if (round > 10 * count + 10) throw new Error("guards: no fixed point"); // cannot happen, but must not hang
				changed = false;
				for (let i = count - 1; i >= 0; i--) {
					const now = new Uint32Array(words).fill(0xffffffff);
					for (const s of succ[i]) for (let k = 0; k < words; k++) now[k] &= pdom[s][k];
					set(now, i);
					for (let k = 0; k < words; k++) if (now[k] !== pdom[i][k]) { pdom[i] = now; changed = true; break; }
				}
			}
			for (let b = 0; b < count; b++) {
				if (this.successors(start + b).length < 2) continue;
				for (let x = 0; x < count; x++) {
					const onFall = has(pdom[succ[b][0]], x), onJump = has(pdom[succ[b][1]], x);
					if (onFall !== onJump) guards[start + x].push({ branch: start + b, jumped: Boolean(onJump) });
				}
			}
		}

		// The last deciding branch before cycle c for the instruction at pc, as a cycle number.
		// If no branch in the function decides it, the reason is the call of the function.
		// Returns null at the very start of the program.
		lastGuard(c, pc) {
			const known = this.guardCache ??= new Map(); // the scan below can be long, so remember it
			if (known.size > 50000) known.clear();
			if (known.has(c)) return known.get(c);
			const found = this.scanForGuard(c, pc);
			// "Not found before the limit" is not "there is none". Only the second is a fact that
			// may be remembered; the first must be tried again by the next question.
			if (found === LIMIT) { this.stopped = true; return null; }
			known.set(c, found);
			return found;
		}

		// The scan goes back through the log one cycle at a time, so it uses a small table:
		// table[pc] = 1 "reason if the program went on to the next line here", 2 "reason if it
		// jumped here", 3 both, 4 "this is a call of our function".
		scanForGuard(c, pc) {
			const table = this.guardTable(pc);
			// The very first instructions run straight through, once: number n runs in cycle n.
			// A line whose only reason is such a call needs no search through the whole past.
			const calls = [...table.keys()].filter((i) => table[i]);
			if (calls.length === 1 && table[calls[0]] === 4 && this.runsOnce(calls[0])) return calls[0] < c ? { cycle: calls[0], kind: "call" } : null;
			let next = pc;
			for (let k = Math.floor((c - 1) / CHUNK), stop = Math.max(0, k - MAX_CHUNKS); k >= 0 && c > 0; k--) {
				if (k < stop || this.loads > this.maxLoads) return LIMIT;
				const at = this.chunk(k).pc;
				for (let i = Math.min(CHUNK, c - k * CHUNK) - 1; i >= 0; i--) {
					const here = at[i], t = table[here];
					if (t === 4) return { cycle: k * CHUNK + i, kind: "call" };
					if (t && t & (next === here + 1 ? 1 : 2)) return { cycle: k * CHUNK + i, kind: "branch" };
					next = here;
				}
			}
			return null;
		}

		// Is this instruction in the straight run at the very start, before any jump?
		runsOnce(pc) {
			for (let i = 0; i < pc; i++) if (this.p.rom[i] >> 12 >= 6 && this.p.rom[i] >> 12 <= 10) return false;
			return !this.p.functions.some((f) => pc >= f.start && pc < f.end);
		}

		guardTable(pc) {
			const tables = this.guardTables ??= new Map(); // one per instruction, at most `size`
			if (tables.has(pc)) return tables.get(pc);
			const table = new Uint8Array(4096), f = this.p.functions.find((x) => pc >= x.start && pc < x.end);
			for (let i = 0; f && i < this.p.size; i++) if (this.p.rom[i] >> 12 === 9 && (this.p.rom[i] & 4095) === f.start) table[i] = 4;
			for (const g of this.guards[pc]) table[g.branch] |= g.jumped ? 2 : 1;
			tables.set(pc, table);
			return table;
		}

		// ---- the chain -------------------------------------------------------------

		// The name of the variable that lives at a memory address, for people.
		nameOf(addr) {
			for (const s of this.p.symbols) {
				if (addr >= s.addr && addr < s.addr + (s.size || 1)) return s.size > 1 ? `${s.name}[${addr - s.addr}]` : s.name;
			}
			return addr >= 0x400 && addr < 0x500 ? `screen[${addr - 0x400}]` : `cell ${addr}`;
		}

		// All possible next hops from the question "why is bit `bit` of what cycle c wrote so?"
		// Each hop: {via, bit, writer, from, leaf}. Values first, then addresses.
		valueHops(info, bit, net) {
			const v = this.wires(info), hops = [];
			for (const leaf of this.walk(net, v)) {
				const s = this.source.get(leaf);
				if (s.kind === "mem") {
					hops.push({ via: "value", bit: s.bit, writer: info.prevMem, leaf, from: {
						kind: info.prevMem < 0 ? "key" : "mem", addr: info.addr, bit: s.bit, value: v[leaf],
						word: info.mrd, name: this.nameOf(info.addr), writer: info.prevMem } });
				} else if (s.kind === "reg" && (s.reg === info.a || s.reg === info.portB)) {
					const writer = s.reg === info.a ? info.prevA : info.prevB;
					hops.push({ via: "value", bit: s.bit, writer, leaf, from: {
						kind: "reg", reg: s.reg, bit: s.bit, value: v[leaf], word: info.r[s.reg], name: `r${s.reg}`, writer } });
				}
			}
			return hops;
		}

		// A lw also depends on WHERE it read, a sw on WHERE it wrote: the address bits.
		addressHops(info) {
			if (info.op !== 4 && info.op !== 5) return [];
			if (info.a === 0) return []; // a fixed cell: the address stands in the program
			const hops = [];
			this.n.out.ADDR.forEach((net, outBit) => { for (const h of this.valueHops(info, 0, net)) {
				if (h.from.kind === "reg" && h.from.reg === info.a) hops.push({ ...h, via: "address", outNet: net, outBit });
			} });
			return hops;
		}

		// Finds the chain from one memory bit, as it was just before `cycle`, back to its root.
		explain({ addr, bit, cycle }) {
			this.loads = 0;
			this.stopped = false; // set when a scan for "why did this line run" is cut short
			const st = this.t.stateAt(cycle);
			const word = st.mem[addr], value = (word >> bit) & 1, writer = st.lastWrite[addr];
			const base = { addr, bit, cycle, value, word, writer };
			if (writer < 0) return { ...base, steps: [], root: this.keyRoot(writer), gates: 0 };
			if (writer === 0) return { ...base, steps: [], root: { kind: "start", addr, bit }, gates: 0 };
			const found = this.search(writer - 1, bit);
			const steps = found.steps;
			return { ...base, steps, root: found.root, looked: found.looked, cut: Boolean(found.cut), gates: steps.reduce((n, s) => n + s.path.length - 1, 0) };
		}

		keyRoot(writer) {
			const index = -writer - 1, k = this.t.keys[index];
			return { kind: "key", index, code: k.code, cycle: k.cycle };
		}

		// Search from the write in cycle c, bit `bit`, for the key press that is easiest to reach.
		// Hops have a cost: following a value is cheapest, an address a little dearer, and "why
		// did this line run at all" dearest. So the chain tells of values as long as it can.
		// First try: look at each instruction only once, through the first bit that leads to
		// it (fast). Only if that finds no key press, look at every bit of it separately.
		search(c, bit) {
			const quick = this.cheapest(c, bit, true, COST);
			if (quick.root.kind === "key") return quick;
			const full = this.cheapest(c, bit, false, COST);
			if (full.root.kind === "key") return full;
			const cut = quick.cut || full.cut || this.stopped; // noted before the last search, which finds no keys
			// No key press was found behind this bit. Then tell the plainest story: values only.
			// `cut` says that the search was stopped by a limit, so a key press may still be behind it.
			return { ...this.cheapest(c, bit, false, { value: 1, address: 60, control: 90 }, true), looked: full.looked, cut };
		}

		// Dijkstra's shortest path, with one list per cost ("bucket") instead of a sorted queue.
		cheapest(c, bit, oncePerCycle, price, stopAtEnd = false) {
			const buckets = [[{ c, bit, kind: "write", up: null, hop: null }]], done = new Set();
			let end = null; // where the values came to an end, if no key press is found
			let count = 0;
			const over = () => count >= MAX_NODES || (!stopAtEnd && this.loads > this.maxLoads);
			for (let cost = 0; cost < buckets.length && !over() && !(end && stopAtEnd); cost++) {
				for (const node of buckets[cost] ?? []) {
					const id = oncePerCycle ? `${node.c}/${node.kind}` : `${node.c}/${node.kind}/${node.bit}`;
					if (done.has(id)) continue;
					done.add(id);
					count++;
					if (over()) break;
					const info = this.cycleInfo(node.c), hops = this.hopsOf(node, info);
					for (const h of hops) {
						if (h.writer < 0) return { steps: this.toSteps(node, h), root: this.keyRoot(h.writer), looked: count };
						if (h.writer === 0) {
							end ??= { node, h, root: h.from.kind === "mem" ? { kind: "start", addr: h.from.addr, bit: h.bit } : { kind: "rom", pc: info.pc } };
							continue;
						}
						(buckets[cost + price[h.via]] ??= []).push({ c: h.writer - 1, bit: h.bit, kind: h.kind ?? "write", up: node, hop: h });
					}
					// No values left: the number stands in the instruction itself.
					if (!hops.some((h) => h.via !== "control")) end ??= { node, h: null, root: { kind: "rom", pc: info.pc, line: this.p.line[info.pc] } };
				}
			}
			const e = end ?? { node: { c, bit, kind: "write", up: null }, h: null, root: { kind: "rom", pc: this.cycleInfo(c).pc } };
			return { steps: this.toSteps(e.node, e.h), root: e.root, looked: count, cut: !stopAtEnd && over() };
		}

		// The hops that leave one node of the search.
		hopsOf(node, info) {
			const hops = [];
			if (node.kind === "branch") {
				hops.push(...this.valueHops(info, 0, this.branchNet(info)));
			} else if (node.kind === "write") {
				hops.push(...this.valueHops(info, node.bit, this.outputNet(info, node.bit)));
				hops.push(...this.addressHops(info));
			}
			const g = this.lastGuard(node.c, info.pc);
			if (g) hops.push({ via: "control", kind: g.kind, bit: 0, writer: g.cycle + 1, leaf: -1, from: null });
			return hops;
		}

		// The wire that decided a branch: the lowest address bit where the two ways differ.
		branchNet(info) {
			const [fall, jump] = this.successors(info.pc);
			const differ = (fall ^ jump) & 4095;
			return this.n.out.PC[differ ? 31 - Math.clz32(differ & -differ) : 0];
		}

		// Turns the search result into the list of steps for the page.
		toSteps(node, last) {
			const nodes = [];
			for (let n = node; n; n = n.up) nodes.unshift(n);
			return nodes.map((n, i) => {
				const h = i + 1 < nodes.length ? nodes[i + 1].hop : last;
				return this.makeStep(n, h);
			});
		}

		makeStep(node, h) {
			const info = this.cycleInfo(node.c), pc = info.pc;
			const f = this.p.functions.find((x) => pc >= x.start && pc < x.end);
			const isBranch = node.kind === "branch";
			const outNet = h?.outNet ?? (node.kind === "call" ? -1 : isBranch ? this.branchNet(info) : this.outputNet(info, node.bit));
			const v = this.wires(info);
			const out = { bit: node.bit, value: outNet < 0 ? 1 : v[outNet], word: info.val, net: outNet };
			// For an address hop the question was not the value but the place: which address bit?
			if (h?.via === "address") Object.assign(out, { bit: h.outBit, asked: "address", dataBit: node.bit, dataValue: v[this.outputNet(info, node.bit)] });
			if (isBranch) {
				const next = this.chunk(Math.floor((node.c + 1) / CHUNK)).pc[(node.c + 1) % CHUNK];
				Object.assign(out, { kind: "branch", jumped: next !== pc + 1, next, name: "the test" });
			} else if (node.kind === "call") Object.assign(out, { kind: "branch", call: true, name: f ? f.name : "" });
			else if (info.op === 5) Object.assign(out, { kind: "mem", addr: info.addr, name: this.nameOf(info.addr) });
			else Object.assign(out, { kind: "reg", reg: info.op === 9 ? 7 : info.d, name: `r${info.op === 9 ? 7 : info.d}` });
			let path = [];
			if (h && h.leaf >= 0) path = this.pathTo(outNet, h.leaf, v);
			else if (outNet >= 0) { // ends in the program itself: show the way to an instruction bit
				const leaves = this.walk(outNet, v);
				path = this.pathTo(outNet, leaves.find((x) => this.source.get(x).kind === "instr") ?? leaves[0], v);
			}
			return {
				cycle: node.c, pc, instr: info.instr, line: this.p.line[pc], span: this.p.span?.[pc], asm: this.p.asm[pc], fn: f ? f.name : "",
				kind: node.kind, out, via: h ? h.via : "constant", from: h ? h.from : null, path,
				operands: { a: info.a, aValue: info.r[info.a], b: info.portB, bValue: info.r[info.portB], addr: info.addr, mrd: info.mrd, val: info.val },
			};
		}

		// ---- the full picture of one bit in one cycle -----------------------------------

		// Every gate that is part of the explanation of this step's bit (not only the path).
		cone(step) {
			if (step.out.net < 0) return { root: -1, nodes: [] };
			const v = this.wires(this.cycleInfo(step.cycle));
			const onPath = new Set(step.path), depth = new Map([[step.out.net, 0]]);
			const queue = [step.out.net], nodes = [];
			for (let i = 0; i < queue.length; i++) { // bounded: each wire enters once
				const net = queue[i], gate = net >= this.n.firstGate;
				const need = gate ? this.need(net, v) : [];
				nodes.push({
					net, value: v[net], kind: gate ? "nand" : this.source.get(net).kind, a: gate ? this.n.A[net] : -1, b: gate ? this.n.B[net] : -1,
					aValue: gate ? v[this.n.A[net]] : -1, bValue: gate ? v[this.n.B[net]] : -1,
					need, depth: depth.get(net), label: this.n.label(net), block: this.n.blocks[this.n.block[net]] ?? "", onPath: onPath.has(net),
				});
				for (const x of need) if (!depth.has(x)) { depth.set(x, depth.get(net) + 1); queue.push(x); }
			}
			return { root: step.out.net, nodes };
		}

		// ---- checking ----------------------------------------------------------------

		// Recomputes every step from a fresh replay (not from the search's own data) and checks
		// that the gates, the values and the hand-over to the previous step are all true.
		verify(result) {
			const failures = [], states = this.statesOf(result);
			let checked = 0;
			const check = (ok, text) => { checked++; if (!ok) failures.push(text); };
			result.steps.forEach((s, i) => {
				const st = this.t.sim.clone(states.get(s.cycle)); // a copy, because a key may be put in below
				const at = `step ${i} cycle ${s.cycle}`;
				check(st.pc === s.pc, `${at}: pc`);
				// Key events of this very cycle land before the instruction does.
				for (const k of this.t.keys) if (k.cycle === s.cycle) st.mem[KEY] = k.code;
				const instr = this.p.rom[st.pc], f = fields(instr);
				const zx = instr & 63, addr = (st.r[f.a] + zx) & 4095;
				const v = this.t.sim.evalNets({ pc: st.pc, r: st.r, instr, mrd: f.op === 4 ? st.mem[addr] : 0 });
				if (s.out.net >= 0) check(v[s.out.net] === s.out.value, `${at}: output value`);
				if (s.out.asked) check(v[this.outputNet({ op: f.op }, s.out.dataBit)] === s.out.dataValue, `${at}: data value`);
				for (let k = 0; k + 1 < s.path.length; k++) { // each gate: real wire, real value, real reason
					const g = s.path[k], x = s.path[k + 1], a = this.n.A[g], b = this.n.B[g];
					check(x === a || x === b, `${at}: gate ${g} has no input ${x}`);
					check(v[g] === 1 - (v[a] & v[b]), `${at}: gate ${g} is not a NAND of its inputs`);
					check(v[g] === 1 ? v[x] === 0 : v[a] === 1 && v[b] === 1, `${at}: gate ${g} is not explained by ${x}`);
				}
				if (s.from) {
					const word = s.from.kind === "reg" ? st.r[s.from.reg] : st.mem[s.from.addr];
					check(((word >> s.from.bit) & 1) === s.from.value, `${at}: source bit`);
					const w = s.from.kind === "reg" ? st.lastReg[s.from.reg] : s.from.kind === "key" ? this.keyInCell(s.cycle, st) : st.lastWrite[s.from.addr];
					check(w === s.from.writer, `${at}: writer`);
					const next = result.steps[i + 1];
					if (next) check(next.cycle === s.from.writer - 1 && (next.out.dataValue ?? next.out.value) === s.from.value, `${at}: hand-over`);
					if (s.from.kind === "key") check(result.root.kind === "key" && result.root.index === -w - 1 && result.root.cycle === this.t.keys[-w - 1]?.cycle, `${at}: which key press`);
				}
				if (s.via === "control") check(result.steps[i + 1]?.cycle === this.lastReasonBefore(s), `${at}: last deciding test`);
			});
			if (result.steps.length) {
				check(result.steps[0].cycle === result.writer - 1, "first step is the last writer of the pixel");
				check(result.steps[0].kind !== "write" || result.steps[0].via !== "value" || result.steps[0].out.value === result.value, "first step wrote the pixel's value");
			}
			return { ok: failures.length === 0, checked, failures };
		}

		// Who last wrote the key cell, seen from cycle c? A press in this very cycle comes first;
		// otherwise what the fresh replay (state st) says. Same signs as lastWrite.
		keyInCell(c, st) {
			for (let k = this.t.keys.length - 1; k >= 0; k--) if (this.t.keys[k].cycle === c) return -(k + 1);
			return st.lastWrite[KEY];
		}

		// The last test or call that decided that step s ran, found by a plain walk back through
		// the log. It uses the same list of deciding tests (`guards`) as the search, but not the
		// search's table, its memory or its limits.
		lastReasonBefore(s) {
			const f = this.p.functions.find((x) => s.pc >= x.start && s.pc < x.end);
			let next = s.pc;
			for (let c = s.cycle - 1; c >= 0; c--) { // bounded by the length of the game
				const pc = this.chunk(Math.floor(c / CHUNK)).pc[c % CHUNK], word = this.p.rom[pc];
				if (f && word >> 12 === 9 && (word & 4095) === f.start) return c;
				if (this.guards[s.pc].some((g) => g.branch === pc && g.jumped === (next !== pc + 1))) return c;
				next = pc;
			}
			return -1;
		}

		// The machine as it was before each step, by cycle. The steps lie close together, so we
		// run on from one to the next, and only go back to a snapshot when that is shorter or
		// when a key was pressed in between.
		statesOf(result) {
			const map = new Map(), cycles = [...new Set(result.steps.map((s) => s.cycle))].sort((a, b) => a - b);
			let last = null;
			for (const c of cycles) {
				const near = last && c - last.cycle < CHUNK && !this.t.keys.some((k) => k.cycle >= last.cycle && k.cycle < c);
				const st = near ? this.t.sim.clone(last) : this.t.stateAt(c);
				if (near) this.t.sim.run(st, c - last.cycle);
				map.set(c, st);
				last = st;
			}
			return map;
		}

		// "Would this pixel be different without that key press?" Answered by replaying.
		// Returns the forked timeline, not yet advanced, so the page can show the replay.
		without(keyIndex) {
			return this.t.fork(keyIndex);
		}
	}

	WP.Why = Why;
	WP.pixelCell = (x, y) => ({ addr: 0x400 + y * 4 + (x >> 4), bit: 15 - (x & 15) });
})(globalThis.WP ??= {});
