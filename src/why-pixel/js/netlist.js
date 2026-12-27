// netlist.js: draws the whole processor as a list of 2-input NAND gates.
//
// A "net" is one wire and is just a number. Net 0 is always 0, net 1 is always 1, then come the
// source wires (instruction, registers, ...), then one net per NAND gate: the net is the gate's
// output. The functions below each build one block of the processor out of the helpers in
// makeBuilder(); buildNetlist() at the end plugs the blocks together.
(function (WP) {
	"use strict";

	// The builder hands out nets. It returns small functions (nand, not, and, or, xor, mux); every
	// one of them ends in nand(), so nothing but NANDs can get into the machine.
	function makeBuilder() {
		const A = [-1, -1], B = [-1, -1];		// input nets of every net, -1 for "not a gate"
		const text = ["constant 0", "constant 1"], blockOf = [0, 0];
		const blocks = ["constants"];
		const known = new Map();				// "a,b" -> net, so the same gate is never built twice
		const inverseOf = new Map();			// net -> the net that is its opposite
		const cut = new Set();					// nets that must stay visible as a boundary (see keep)
		let block = 0;

		function setBlock(name) {
			block = blocks.indexOf(name);
			if (block < 0) block = blocks.push(name) - 1;
		}
		function add(a, b, label) {
			A.push(a); B.push(b); text.push(label); blockOf.push(block);
			return A.length - 1;
		}
		const source = (label) => add(-1, -1, label);

		// The one real part. Before making a gate it folds away the pointless ones: a constant input,
		// a double inversion, a signal combined with its own opposite, a gate that already exists.
		function nand(a, b, label) {
			if (a === 0 || b === 0) return 1;
			if (a === 1 && b === 1) return 0;
			if (a === 1) a = b;
			if (b === 1) b = a;
			if (inverseOf.get(a) === b || inverseOf.get(b) === a) return 1;
			if (a === b && inverseOf.has(a) && !cut.has(a)) return inverseOf.get(a);
			const key = a < b ? a + "," + b : b + "," + a;
			if (known.has(key)) return known.get(key);
			const net = add(a, b, label);
			known.set(key, net);
			if (a === b) {
				inverseOf.set(net, a);
				if (!inverseOf.has(a)) inverseOf.set(a, net);
			}
			return net;
		}
		const not = (a, label) => nand(a, a, label + ", inverted");
		const and = (a, b, label) => {
			const n = nand(a, b, label + ", inverted");
			return nand(n, n, label);
		};
		const or = (a, b, label) => nand(not(a, label + ", first input"), not(b, label + ", second input"), label);
		// The classic 4-NAND exclusive or. The first gate is also "not both", which the adders reuse.
		const xor = (a, b, label) => {
			const n = nand(a, b, label + ", not both");
			return nand(nand(a, n, label + ", only the first"), nand(b, n, label + ", only the second"), label);
		};
		// s ? yes : no. The inverter for s is shared by all bits because equal gates are built once.
		const mux = (s, yes, no, label) => nand(
			nand(s, yes, label + ", way 1"),
			nand(not(s, "switch"), no, label + ", way 2"), label);
		// keep(): inversions are not folded through these nets, so that the ALU depends on nothing but
		// its operand and function wires. That lets it be cut out and tested on its own.
		const keep = (nets) => nets.forEach((n) => cut.add(n));
		return { A, B, text, blockOf, blocks, setBlock, source, nand, not, and, or, xor, mux, keep };
	}

	const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));

	// Which instruction is this? The 4 opcode bits are split in two pairs, each pair decoded into 4
	// wires, and an instruction is one wire of each. All control signals come from here.
	function decoder(b, I) {
		b.setBlock("instruction decoder");
		const pair = (hi, lo, name) => range(4, (v) => b.and(
			v & 2 ? hi : b.not(hi, name + " upper bit"), v & 1 ? lo : b.not(lo, name + " lower bit"), `${name} are ${v >> 1}${v & 1}`));
		const hi = pair(I[15], I[14], "opcode bits 3-2"), lo = pair(I[13], I[12], "opcode bits 1-0");
		const is = (op, name) => b.and(hi[op >> 2], lo[op & 3], "is it " + name + "?");
		const c = {
			alu: is(0, "a register calculation"), addi: is(1, "addi"), lw: is(4, "lw (load)"), sw: is(5, "sw (store)"),
			call: is(9, "call"), jr: is(10, "jr"), andi: is(11, "andi"), shli: is(12, "shli"), shri: is(13, "shri"),
			isz: is(14, "isz"), halt: is(15, "halt"),
		};
		c.imm = b.and(hi[0], I[13], "is it li or lui?");
		c.jump = b.and(hi[2], b.not(I[13], "opcode bit 1"), "is it jmp or call?");
		c.branch = b.and(hi[1], I[13], "is it bz or bnz?");
		// sw, bz and bnz look at register d; everything else that uses port B looks at register b.
		c.readD = b.or(c.sw, c.branch, "port B reads register d");
		// A register is written by everything except sw, bz, bnz, jmp, jr and halt.
		const jmpOrJr = b.and(hi[2], b.not(I[12], "opcode bit 0"), "is it jmp or jr?");
		c.writeReg = b.not(b.or(b.or(c.readD, jmpOrJr, "no result (stores and jumps)"), c.halt, "this instruction has no result"),
			"this instruction has no result");
		// Which of the 8 ALU functions? A register calculation names it itself, others imply it.
		const own = range(3, (i) => b.nand(c.alu, I[i], `function bit ${i} from the instruction, inverted`));
		const orInto = (n, extra, i) => b.nand(n, b.not(extra, `function bit ${i} forced on`), `ALU function bit ${i}`);
		c.fn = [orInto(own[0], c.shli, 0), orInto(own[1], b.or(c.andi, c.shri, "andi or shri"), 1),
			orInto(own[2], b.or(c.shli, c.shri, "shli or shri"), 2)];
		return c;
	}

	// One read port: a tree of switches that picks one of 8 registers. r0 is the constant 0, so its
	// switch melts away in the builder.
	function readPort(b, R, sel, name) {
		b.setBlock("register file: read port " + name);
		return range(16, (i) => {
			const reg = (k) => (k === 0 ? 0 : R[k][i]);
			const two = range(4, (k) => b.mux(sel[0], reg(2 * k + 1), reg(2 * k), `bit ${i}, r${2 * k} or r${2 * k + 1}`));
			const four = range(2, (k) => b.mux(sel[1], two[2 * k + 1], two[2 * k], `bit ${i}, one of r${4 * k}-r${4 * k + 3}`));
			return b.mux(sel[2], four[1], four[0], `bit ${i} of the register read`);
		});
	}

	// Full adder from 9 NANDs: sum and carry of three bits.
	function fullAdder(b, x, y, carry, label) {
		const half = b.xor(x, y, label + ", inputs differ");
		const sum = b.xor(half, carry, label + ", sum");
		const carryOut = b.nand(b.nand(x, y, label + ", inputs differ, not both"),
			b.nand(half, carry, label + ", sum, not both"), label + ", carry out");
		return { sum, carryOut };
	}

	// The one shared adder: add, sub, slt, addi and all memory addresses. Subtracting is adding the
	// inverted number plus 1; the "plus 1" enters as the first carry.
	function adder(b, x, y, sub) {
		b.setBlock("adder");
		let carry = sub;
		return range(16, (i) => {
			const r = fullAdder(b, x[i], b.xor(y[i], sub, `bit ${i}, second number (inverted to subtract)`), carry, `bit ${i}`);
			carry = r.carryOut;
			return r.sum;
		});
	}

	// Shifts right by 0-15 in four stages (1, 2, 4, 8). A left shift is the same thing seen in a
	// mirror: reverse the bits, shift right, reverse back. That costs 2 switches per bit instead of a
	// second shifter with 4.
	function shifter(b, x, amount, left) {
		b.setBlock("shifter");
		let v = range(16, (i) => b.mux(left, x[15 - i], x[i], `bit ${i}, mirrored for left shifts`));
		for (let s = 0; s < 4; s++) {
			const by = 1 << s, old = v;
			v = range(16, (i) => b.mux(amount[s], i + by < 16 ? old[i + by] : 0, old[i], `bit ${i} after the shift by ${by}`));
		}
		return range(16, (i) => b.mux(left, v[15 - i], v[i], `bit ${i} of the shifted number`));
	}

	// The calculator. All parts work on every instruction; the function bits pick whose answer counts.
	function alu(b, x, y, fn) {
		const sum = adder(b, x, y, fn[0]);				// fn bit 0 is 0 for add and 1 for sub and slt
		const shifted = shifter(b, x, y, fn[0]);		// ... and 1 for shl, 0 for shr
		b.setBlock("and / or / xor");
		const both = range(16, (i) => b.and(x[i], y[i], `bit ${i}, and`));
		const either = range(16, (i) => b.or(x[i], y[i], `bit ${i}, or`));
		const differ = range(16, (i) => b.xor(x[i], y[i], `bit ${i}, xor`));
		b.setBlock("is it less?");
		// With different signs the negative number is smaller; with equal signs the difference cannot
		// overflow and its sign tells. This stays right where the sign of x - y alone would not.
		const less = b.mux(b.xor(x[15], y[15], "the signs differ"), x[15], sum[15], "first number is less than the second");
		b.setBlock("ALU result");
		const isShift = b.xor(fn[0], fn[1], "the function is a shift (if function bit 2 is on)");
		const out = range(16, (i) => {
			const logic = b.mux(fn[0], either[i], both[i], `bit ${i}, or / and`);
			const low = b.mux(fn[1], logic, sum[i], `bit ${i}, or / and / sum`);
			const xorOrLess = b.mux(fn[1], i === 0 ? less : 0, differ[i], `bit ${i}, xor / less-than`);
			const high = b.mux(isShift, shifted[i], xorOrLess, `bit ${i}, shifted / xor / less-than`);
			return b.mux(fn[2], high, low, `bit ${i}`);
		});
		return { sum, out };
	}

	// 1 when all 16 bits are 0. Used by bz, bnz and isz.
	function zeroDetector(b, x) {
		b.setBlock("is it zero?");
		let v = x;
		for (let w = 2; w <= 16; w *= 2) {
			const old = v;
			v = range(16 / w, (i) => b.or(old[2 * i], old[2 * i + 1], `any 1 in bits ${i * w}-${i * w + w - 1}`));
		}
		return b.not(v[0], "any 1 at all");
	}

	// pc + 1: a chain of half adders, cheaper than a real adder with a constant input.
	function increment(b, pc) {
		b.setBlock("next instruction address: plus 1");
		let carry = 1;
		return range(12, (i) => {
			const sum = b.xor(pc[i], carry, `bit ${i}`);
			carry = b.and(pc[i], carry, `carry into bit ${i + 1}`);
			return sum;
		});
	}

	// Chooses the next pc: next line, branch target, jump target, register (jr) or stay (halt).
	function nextPC(b, c, I, pc, inc, portA, zero) {
		b.setBlock("branch target adder");
		let carry = 0;
		const target = range(12, (i) => {
			const r = fullAdder(b, inc[i], I[Math.min(i, 8)], carry, `bit ${i}`);
			carry = r.carryOut;
			return r.sum;
		});
		b.setBlock("next instruction address");
		// bz (opcode bit 0 = 0) wants zero = 1, bnz (opcode bit 0 = 1) wants zero = 0.
		const taken = b.and(c.branch, b.xor(zero, I[12], "the branch condition holds"), "the branch is taken");
		return range(12, (i) => {
			const line = b.mux(taken, target[i], inc[i], `bit ${i}, next line or branch target`);
			const jump = b.mux(c.jump, I[i], line, `bit ${i}, or jump target`);
			const reg = b.mux(c.jr, portA[i], jump, `bit ${i}, or from a register`);
			return b.mux(c.halt, pc[i], reg, `bit ${i}`);
		});
	}

	// The write-back bus: the one value this instruction may put into a register.
	function writeBack(b, c, I, MRD, aluOut, inc, zero) {
		b.setBlock("write-back bus");
		const special = b.or(c.call, c.isz, "result is a return address or a zero test");
		return range(16, (i) => {
			const li = I[Math.min(i, 8)], lui = i >= 7 ? I[i - 7] : 0;
			const constant = b.mux(I[12], lui, li, `bit ${i}, constant from the instruction`);
			const extra = b.mux(I[13], i === 0 ? zero : 0, i < 12 ? inc[i] : 0, `bit ${i}, zero test or return address`);
			const calc = b.mux(special, extra, aluOut[i], `bit ${i}, calculated value`);
			const own = b.mux(c.imm, constant, calc, `bit ${i}, everything but memory`);
			return b.mux(c.lw, MRD[i], own, `bit ${i}`);
		});
	}

	// Every register either takes the write-back bus or keeps its old value.
	// The register number is field d of the instruction, except that a call always writes r7 (its d
	// bits are part of the jump address).
	function writePort(b, c, field, R, WB) {
		b.setBlock("register file: write");
		const D = field.map((x, i) => b.or(x, c.call, `register number bit ${i} (all on for call)`));
		const low = range(4, (v) => b.and(v & 2 ? D[1] : b.not(D[1], "register number bit 1"),
			v & 1 ? D[0] : b.not(D[0], "register number bit 0"), `register number ends in ${v >> 1}${v & 1}`));
		const half = [b.and(c.writeReg, b.not(D[2], "register number bit 2"), "write one of r0-r3"),
			b.and(c.writeReg, D[2], "write one of r4-r7")];
		return range(8, (k) => {
			if (k === 0) return null;					// r0 is not a register, it is the constant 0
			const enable = b.and(half[k >> 2], low[k & 3], `write r${k}`);
			return range(16, (i) => b.mux(enable, WB[i], R[k][i], `r${k} bit ${i}, new or old value`));
		});
	}

	// Drops gates that reach no output, then renumbers: sources, gates that work without the memory
	// word (MRD), gates that need it. The simulator computes the first part, reads memory at the
	// address found there, and computes the rest.
	function finish(b, src, out, probe) {
		const n = b.A.length;
		const used = new Uint8Array(n), late = new Uint8Array(n);
		const mark = (x) => { if (Array.isArray(x)) x.forEach(mark); else if (typeof x === "number") used[x] = 1; };
		Object.values(out).forEach(mark);
		for (let i = n - 1; i >= 2; i--) if (used[i] && b.A[i] >= 0) used[b.A[i]] = used[b.B[i]] = 1;
		src.MRD.forEach((x) => { late[x] = 1; });
		for (let i = 2; i < n; i++) if (b.A[i] >= 0) late[i] = late[b.A[i]] | late[b.B[i]];

		const order = [];
		for (let i = 0; i < n; i++) if (b.A[i] < 0) order.push(i);
		const firstGate = order.length;
		for (let i = 0; i < n; i++) if (b.A[i] >= 0 && used[i] && !late[i]) order.push(i);
		const split = order.length;
		for (let i = 0; i < n; i++) if (b.A[i] >= 0 && used[i] && late[i]) order.push(i);

		const to = new Int32Array(n).fill(-1);
		order.forEach((old, now) => { to[old] = now; });
		const move = (x) => (Array.isArray(x) ? x.map(move) : typeof x === "number" ? to[x] : x);
		const moveAll = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, move(v)]));
		const input = (list) => Int32Array.from(order, (old) => (list[old] < 0 ? -1 : to[list[old]]));
		const block = Uint8Array.from(order, (old) => b.blockOf[old]);
		const text = order.map((old) => b.text[old]);
		return {
			nets: order.length, firstGate, split, A: input(b.A), B: input(b.B),
			src: moveAll(src), out: moveAll(out), probe: moveAll(probe), block, blocks: b.blocks,
			label: (net) => (net < firstGate ? text[net] : b.blocks[block[net]] + ", " + text[net]),
		};
	}

	WP.buildNetlist = function () {
		const b = makeBuilder();
		b.setBlock("instruction word");
		const I = range(16, (i) => b.source(`instruction word, bit ${i}`));
		b.setBlock("program counter");
		const PC = range(12, (i) => b.source(`program counter, bit ${i}`));
		b.setBlock("registers");
		const R = range(8, (k) => (k === 0 ? null : range(16, (i) => b.source(`register r${k}, bit ${i}`))));
		b.setBlock("memory");
		const MRD = range(16, (i) => b.source(`word read from memory, bit ${i}`));

		const c = decoder(b, I);
		b.setBlock("register file: read port B");
		const selB = range(3, (i) => b.mux(c.readD, I[9 + i], I[3 + i], `register number bit ${i}`));
		const portA = readPort(b, R, I.slice(6, 9), "A");
		const portB = readPort(b, R, selB, "B");

		// Second operand: register b, or the 6-bit number in the instruction. Only addi extends its sign.
		b.setBlock("second operand");
		const sign = b.and(c.addi, I[5], "sign of the number in the instruction");
		const aluB = range(16, (i) => b.mux(c.alu, portB[i], i < 6 ? I[i] : sign, `bit ${i}, register or number in the instruction`));
		b.keep([...portA, ...aluB, ...c.fn]);
		const calc = alu(b, portA, aluB, c.fn);

		const zero = zeroDetector(b, portB);
		const inc = increment(b, PC);
		const next = nextPC(b, c, I, PC, inc, portA, zero);
		const WB = writeBack(b, c, I, MRD, calc.out, inc, zero);
		const nextR = writePort(b, c, I.slice(9, 12), R, WB);

		return finish(b, { INSTR: I, MRD, PC, R },
			{ PC: next, R: nextR, ADDR: calc.sum.slice(0, 12), WDATA: portB, WE: c.sw, RWE: c.writeReg, WB },
			{ ALUA: portA, ALUB: aluB, ALUFN: c.fn, ALUOUT: calc.out });
	};
})(globalThis.WP ??= {});
