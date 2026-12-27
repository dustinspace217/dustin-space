// The assembler: turns instructions written as text ("add r1,r2,r3") into 16-bit words, and back.
(function (WP) {
	"use strict";
	const ALU = ["add", "sub", "and", "or", "xor", "shl", "shr", "slt"];
	// Name -> [opcode, shape]. The shape says which fields follow the name in the text.
	const OPS = {
		addi: [1, "dai"], li: [2, "d9"], lui: [3, "d9"], lw: [4, "mem"], sw: [5, "mem"],
		bz: [6, "branch"], bnz: [7, "branch"], jmp: [8, "jump"], call: [9, "jump"], jr: [10, "a"],
		andi: [11, "dai"], shli: [12, "dai"], shri: [13, "dai"], isz: [14, "db"], halt: [15, ""],
	};
	const NAMES = [];
	for (const name in OPS) NAMES[OPS[name][0]] = name;
	const signed = (value, bits) => (value << (32 - bits)) >> (32 - bits);

	// Checks that a number fits its field, so a wrong constant stops the build instead of being cut off.
	function fit(value, low, high, what) {
		if (!Number.isInteger(value) || value < low || value > high) throw new Error(`${what} ${value} is outside ${low}..${high}`);
		return value;
	}

	// Builds one word from a name and its numbers. For branches and jumps `x` is the target address.
	WP.encode = function (name, x, y, z, pc) {
		const fn = ALU.indexOf(name);
		if (fn >= 0) return (x << 9) | (y << 6) | (z << 3) | fn;
		if (!Object.hasOwn(OPS, name)) throw new Error(`unknown instruction "${name}"`);
		const [op, shape] = OPS[name], top = op << 12;
		switch (shape) {
			case "dai": return top | (x << 9) | (y << 6) | (fit(z, op === 1 ? -32 : 0, op === 1 ? 31 : 63, name) & 63);
			case "d9": return top | (x << 9) | (fit(y, op === 2 ? -256 : 0, op === 2 ? 255 : 511, name) & 511);
			case "mem": return top | (x << 9) | (y << 6) | fit(z, 0, 63, "offset");
			case "branch": return top | (x << 9) | (fit(y - pc - 1, -256, 255, "branch distance") & 511);
			case "jump": return top | fit(x, 0, 4095, "address");
			case "a": return top | (x << 6);
			case "db": return top | (x << 9) | (y << 3);
			default: return top;
		}
	};

	// Turns a word back into text. `pc` is its address, needed to show where a branch goes.
	WP.disasm = function (word, pc = 0) {
		const op = word >> 12, d = "r" + ((word >> 9) & 7), a = "r" + ((word >> 6) & 7), b = "r" + ((word >> 3) & 7);
		const imm6 = word & 63, imm9 = word & 511;
		if (op === 0) return `${ALU[word & 7]} ${d},${a},${b}`;
		const name = NAMES[op];
		switch (OPS[name][1]) {
			case "dai": return `${name} ${d},${a},${op === 1 ? signed(imm6, 6) : imm6}`;
			case "d9": return `${name} ${d},${op === 2 ? signed(imm9, 9) : imm9}`;
			case "mem": return `${name} ${d},[${a}+${imm6}]`;
			case "branch": return `${name} ${d},${(pc + 1 + signed(imm9, 9)) & 4095}`;
			case "jump": return `${name} ${word & 4095}`;
			case "a": return `${name} ${a}`;
			case "db": return `${name} ${d},${b}`;
			default: return name;
		}
	};

	// Assembles a whole text. Labels end in ":", comments start with ";". Two passes: the first
	// finds the address of every label, the second can then encode branches forward and backward.
	WP.assemble = function (text) {
		const labels = Object.create(null), lines = [];
		text.split("\n").forEach((raw, i) => {
			let rest = raw.replace(/;.*/, "").trim(), m;
			while ((m = /^([A-Za-z_.][\w.]*):\s*/.exec(rest))) {
				if (m[1] in labels) throw new Error(`line ${i + 1}: label "${m[1]}" is defined twice`);
				labels[m[1]] = lines.length;
				rest = rest.slice(m[0].length);
			}
			if (rest) lines.push({ text: rest, line: i + 1 });
		});
		if (lines.length > 4096) throw new Error("the program does not fit in 4096 words");
		const rom = new Uint16Array(4096);
		lines.forEach((item, pc) => {
			try {
				const [, name, tail] = /^(\w+)\s*(.*)$/.exec(item.text);
				const args = tail.replace(/[[\]]/g, "").split(/[,+]/).map(s => s.trim()).filter(Boolean).map(s => {
					if (/^r[0-7]$/.test(s)) return +s[1];
					if (s in labels) return labels[s];
					const n = s[0] === "-" ? -Number(s.slice(1)) : Number(s);
					if (!Number.isInteger(n)) throw new Error(`cannot read "${s}"`);
					return n;
				});
				if (/^[ls]w$/.test(name) && args.length === 2) args.push(0); // [r1] means [r1+0]
				const wanted = ALU.includes(name) ? 3 : { dai: 3, d9: 2, mem: 3, branch: 2, jump: 1, a: 1, db: 2, "": 0 }[(OPS[name] || [])[1]];
				if (wanted !== undefined && args.length !== wanted) throw new Error(`${name} needs ${wanted} operands`);
				rom[pc] = WP.encode(name, args[0], args[1], args[2], pc);
			} catch (e) {
				throw new Error(`line ${item.line}: ${e.message}`);
			}
		});
		return { rom, size: lines.length, labels };
	};
})(globalThis.WP ??= {});
