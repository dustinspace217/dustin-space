// The small language the game is written in: reader (source -> tree), compiler (tree -> machine
// words) and, separately, an interpreter that runs the tree directly so the two can be compared.
(function (WP) {
	"use strict";
	const fail = (line, message) => { throw new Error(`line ${line}: ${message}`); };
	const KEYWORDS = new Set(["const", "var", "data", "at", "fn", "if", "else", "while", "return", "break"]);
	// Binding strength of the operators, weakest first (the same order as in JavaScript).
	const LEVEL = { "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, ">": 7, "<=": 7, ">=": 7, "<<": 8, ">>": 8, "+": 9, "-": 9 };
	const s16 = v => (v << 16) >> 16;

	// Constant arithmetic for the reader and compiler (sizes, addresses, folded expressions).
	function foldBinary(op, a, b) {
		switch (op) {
			case "+": return (a + b) & 0xFFFF;
			case "-": return (a - b) & 0xFFFF;
			case "&": return a & b;
			case "|": return a | b;
			case "^": return a ^ b;
			case "<<": return (a << (b & 15)) & 0xFFFF;
			case ">>": return a >> (b & 15);
			case "==": return +(a === b);
			case "!=": return +(a !== b);
			case "<": return +(s16(a) < s16(b));
			case ">": return +(s16(a) > s16(b));
			case "<=": return +(s16(a) <= s16(b));
			case ">=": return +(s16(a) >= s16(b));
			case "&&": return +(a !== 0 && b !== 0);
			default: return +(a !== 0 || b !== 0); // "||"
		}
	}
	const foldUnary = (op, a) => op === "!" ? +(a === 0) : (op === "-" ? -a : ~a) & 0xFFFF;

	// Cuts the source into tokens {t: kind, v: value, line, col, end}.
	function tokenize(source) {
		const tokens = [];
		source.split("\n").forEach((text, i) => {
			const re = /\s+|\/\/.*|(0[xX][\da-fA-F]+|0[bB][01]+|\d+)(?!\w)|([A-Za-z_]\w*)|(<<|>>|<=|>=|==|!=|&&|\|\||[-+&|^~!<>=(){}[\],;])/y;
			while (re.lastIndex < text.length) {
				const col = re.lastIndex, m = re.exec(text);
				if (!m) fail(i + 1, `cannot read "${text.slice(col, col + 8)}"`);
				const at = { line: i + 1, col, end: re.lastIndex };
				if (m[1]) {
					if (Number(m[1]) > 0xFFFF) fail(i + 1, `${m[1]} does not fit in 16 bits`);
					tokens.push({ t: "num", v: Number(m[1]), ...at });
				} else if (m[2]) tokens.push({ t: KEYWORDS.has(m[2]) ? m[2] : "name", v: m[2], ...at });
				else if (m[3]) tokens.push({ t: m[3], v: m[3], ...at });
			}
		});
		const last = tokens[tokens.length - 1] || { line: 1, end: 0 };
		tokens.push({ t: "end", v: "end of file", line: last.line, col: last.end, end: last.end });
		return tokens;
	}

	// Reads the source and gives every variable its memory cell. Returns the tree and the memory plan.
	function parse(source) {
		const toks = tokenize(source);
		let p = 0, fn = null, loops = 0;
		const globals = Object.create(null), fns = Object.create(null), symbols = [], calls = [];
		const data = new Uint16Array(4096);
		let nextScalar = 0, nextArray = 0x40;

		const peek = t => toks[p].t === t;
		const take = t => peek(t) ? toks[p++] : null;
		const need = t => take(t) || fail(toks[p].line, `expected "${t}" but found "${toks[p].v}"`);
		// The stretch of source from token `from` to the last token read, cut at the end of its first line.
		const spanFrom = from => {
			let end = from.end;
			for (let i = p - 1; i >= 0 && toks[i].line >= from.line; i--) if (toks[i].line === from.line) { end = toks[i].end; break; }
			return [from.line, from.col, Math.max(end, from.end)];
		};

		// Single variables go to 0x000..0x03F, where one instruction reaches them; the rest go to 0x040 and up.
		function allocate(size, single, line) {
			if (single && nextScalar < 0x40) return nextScalar++;
			// Above 0x0FF an array starts where "lui" plus a 6-bit offset can name it.
			if (nextArray > 0xFF && (nextArray & 127) > 63) nextArray = (nextArray | 127) + 1;
			const addr = nextArray;
			nextArray += size;
			if (nextArray > 0x400) fail(line, "the variables do not fit below the screen memory (0x400)");
			return addr;
		}
		function define(token, size, single, at) {
			const name = token.v, scope = fn ? fn.locals : globals;
			if (name in scope || name in globals || name in fns) fail(token.line, `"${name}" is already defined`);
			const symbol = { kind: single ? "var" : "array", name, size, addr: at ?? allocate(size, single, token.line), fn: fn ? fn.name : null };
			symbols.push(symbol);
			return (scope[name] = symbol);
		}
		const lookup = token => (fn && fn.locals[token.v]) || globals[token.v] || fail(token.line, `"${token.v}" is not defined`);

		function primary() {
			const tok = toks[p++], line = tok.line;
			if (tok.t === "num") return { k: "num", v: tok.v, line };
			if (tok.t === "(") { const e = expr(1); need(")"); return e; }
			if (tok.t === "-" || tok.t === "!" || tok.t === "~") {
				const e = primary();
				return e.k === "num" ? { k: "num", v: foldUnary(tok.t, e.v), line } : { k: "un", op: tok.t, e, line };
			}
			if (tok.t !== "name") fail(line, `expected a value but found "${tok.v}"`);
			if (peek("(")) return call(tok);
			const s = lookup(tok);
			if (s.kind === "const") return { k: "num", v: s.value, line };
			if (take("[")) {
				if (s.kind !== "array") fail(line, `"${tok.v}" is not a list`);
				const index = expr(1); need("]");
				return { k: "elem", s, index, line };
			}
			if (s.kind === "array") fail(line, `"${tok.v}" is a list and needs an index`);
			return { k: "var", s, line };
		}
		function call(tok) {
			need("(");
			const args = [];
			if (!peek(")")) do args.push(expr(1)); while (take(","));
			need(")");
			const node = { k: "call", name: tok.v, args, line: tok.line, used: true, from: fn && fn.name };
			calls.push(node);
			return node;
		}
		function expr(level) {
			let left = primary();
			while (LEVEL[toks[p].t] >= level) {
				const op = toks[p++], right = expr(LEVEL[op.t] + 1);
				left = left.k === "num" && right.k === "num"
					? { k: "num", v: foldBinary(op.t, left.v, right.v), line: op.line }
					: { k: "bin", op: op.t, a: left, b: right, line: op.line };
			}
			return left;
		}
		function constant() {
			const line = toks[p].line, e = expr(1);
			if (e.k !== "num") fail(line, "this must be a constant");
			return e.v;
		}

		function condition() {
			need("(");
			const from = toks[p], e = expr(1), span = spanFrom(from);
			need(")");
			return { e, span };
		}
		function block() {
			need("{");
			const list = [];
			while (!peek("}")) { if (peek("end")) fail(toks[p].line, "a } is missing"); list.push(statement()); }
			p++;
			return list;
		}
		function statement() {
			const from = toks[p], line = from.line;
			const done = node => { need(";"); return Object.assign(node, { line, span: spanFrom(from) }); };
			if (take("var")) {
				const name = need("name");
				if (peek("[")) fail(line, "lists must be defined outside functions");
				// The value is read first, so "var x = x" cannot refer to itself.
				const e = take("=") ? expr(1) : { k: "num", v: 0, line };
				return done({ k: "set", target: { k: "var", s: define(name, 1, true), line }, e });
			}
			if (take("if")) {
				const { e, span } = condition(), then = block();
				const other = take("else") ? (peek("if") ? [statement()] : block()) : [];
				return { k: "if", e, then, other, line, span };
			}
			if (take("while")) {
				const { e, span } = condition();
				loops++; const body = block(); loops--;
				return { k: "while", e, body, line, span, whole: [from.line, from.col, from.end] };
			}
			if (take("break")) { if (!loops) fail(line, "break outside a loop"); return done({ k: "break" }); }
			if (take("return")) {
				const e = peek(";") ? null : expr(1);
				if (e) fn.hasValue = true;
				return done({ k: "return", e });
			}
			const name = need("name");
			if (peek("(")) { const c = call(name); c.used = false; return done({ k: "call", call: c }); }
			p--;
			const target = primary();
			if (target.k !== "var" && target.k !== "elem") fail(line, `"${name.v}" cannot be changed`);
			need("=");
			return done({ k: "set", target, e: expr(1) });
		}

		function topVar() {
			const name = need("name"), list = take("[");
			let size = 1, at;
			if (list) { size = constant(); need("]"); if (size < 1) fail(name.line, "a list needs at least one element"); }
			if (take("at")) at = constant();
			if (at !== undefined && at + size > 4096) fail(name.line, "this lies outside the memory");
			const s = define(name, size, !list, at);
			if (take("=")) { if (list) fail(name.line, "use data for a list with values"); data[s.addr] = constant(); }
			need(";");
		}
		function topData() {
			const name = need("name"), values = [];
			need("="); need("[");
			while (!peek("]")) { values.push(constant()); if (!take(",")) break; }
			need("]"); need(";");
			if (!values.length) fail(name.line, "an empty table");
			data.set(values, define(name, values.length, false).addr);
		}
		function topFn() {
			const from = toks[p - 1], name = need("name");
			if (name.v in globals || name.v in fns) fail(name.line, `"${name.v}" is already defined`);
			fn = fns[name.v] = { name: name.v, line: from.line, locals: Object.create(null), params: [], hasValue: false, calls: new Set() };
			need("(");
			if (!peek(")")) do fn.params.push(define(need("name"), 1, true)); while (take(","));
			need(")");
			fn.span = spanFrom(from);
			fn.body = block();
			const brace = toks[p - 1];
			fn.endSpan = [brace.line, brace.col, brace.end];
			fn = null;
		}
		while (!peek("end")) {
			if (take("const")) {
				const name = need("name"); need("=");
				if (name.v in globals || name.v in fns) fail(name.line, `"${name.v}" is already defined`);
				globals[name.v] = { kind: "const", value: constant() };
				need(";");
			} else if (take("var")) topVar();
			else if (take("data")) topData();
			else if (take("fn")) topFn();
			else fail(toks[p].line, `expected const, var, data or fn but found "${toks[p].v}"`);
		}
		checkCalls(fns, calls);
		return { fns, symbols, data, allocate };
	}

	// Every call must fit its function, and no function may reach itself: with one fixed cell per
	// variable, a function that called itself would overwrite its own variables.
	function checkCalls(fns, calls) {
		if (!fns.main) fail(1, "there is no fn main()");
		if (fns.main.params.length) fail(fns.main.line, "main takes no arguments");
		for (const c of calls) {
			const f = fns[c.name] || fail(c.line, `there is no function "${c.name}"`);
			if (f.params.length !== c.args.length) fail(c.line, `${c.name} takes ${f.params.length} arguments, not ${c.args.length}`);
			if (c.used && !f.hasValue) fail(c.line, `${c.name} does not return a value`);
			if (!c.from) fail(c.line, "a call is not a constant");
			fns[c.from].calls.add(c.name);
		}
		const state = Object.create(null); // 1 = being visited, 2 = finished
		const visit = name => { // depth is bounded by the number of functions
			if (state[name] === 1) fail(fns[name].line, `${name} calls itself (recursion is not possible here)`);
			if (state[name]) return;
			state[name] = 1;
			fns[name].calls.forEach(visit);
			state[name] = 2;
		};
		Object.keys(fns).forEach(visit);
	}

	const hasCall = e => !!e && (e.k === "call" || (e.k === "bin" ? hasCall(e.a) || hasCall(e.b) : e.k === "un" ? hasCall(e.e) : e.k === "elem" && hasCall(e.index)));
	const PLAIN = { "+": "add", "-": "sub", "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr" };

	// The code generator. value(e, d) leaves e in register d; registers below d hold values still
	// needed, d+1 and up are free. d never exceeds 5, so r6 is always free for an address or operand.
	function generate(tree) {
		const { fns, symbols, allocate } = tree;
		const items = []; // instructions {name, x, y, z, span} and labels {label}
		let labels = 0, span = null, fn = null, temps = [], tempsInUse = 0;
		const emit = (name, x, y, z) => { items.push({ name, x, y, z, span }); };
		const newLabel = () => "L" + labels++;
		const place = label => items.push({ label });
		const cell = (name, line) => {
			const s = { kind: "var", name, addr: allocate(1, true, line), size: 1, fn: fn.name };
			symbols.push(s);
			return s;
		};
		// Temporary cells work like a stack: the last one taken is the first one given back.
		const pushTemp = () => temps[tempsInUse++] ||= cell("temp" + tempsInUse, fn.line);
		const popTemp = () => temps[--tempsInUse];

		function number(v, d) {
			const n = s16(v);
			if (n >= -256 && n <= 255) return emit("li", d, n);
			let high = v >> 7, low = v & 127;
			if (low > 63) { high = (high + 1) & 511; low -= 128; }
			emit("lui", d, high);
			while (low) { const part = Math.max(-32, Math.min(31, low)); emit("addi", d, d, part); low -= part; } // at most 3 rounds
		}
		// Splits a fixed address into a register that holds its base and a 6-bit offset.
		function address(addr, scratch) {
			if (addr < 64) return [0, addr];
			if (addr <= 255) { emit("li", scratch, addr); return [scratch, 0]; }
			if ((addr & 127) < 64) { emit("lui", scratch, addr >> 7); return [scratch, addr & 127]; }
			number(addr, scratch);
			return [scratch, 0];
		}
		const load = (s, d) => emit("lw", d, ...address(s.addr, d));
		const store = (s, r, scratch) => emit("sw", r, ...address(s.addr, scratch));
		// Leaves the address of a list element in registers d.., returns [register, offset].
		function element(e, d) {
			if (e.index.k === "num") return address((e.s.addr + e.index.v) & 0xFFF, d);
			value(e.index, d);
			const [base, offset] = address(e.s.addr, d + 1);
			if (base) emit("add", d, d, base);
			return [d, offset];
		}
		// Computes both operands and returns their registers; a constant 0 is simply r0.
		function operands(a, b, d) {
			const zero = e => e.k === "num" && e.v === 0;
			if (zero(a)) { value(b, d); return [0, d]; }
			value(a, d);
			if (zero(b)) return [d, 0];
			if (d < 5) { value(b, d + 1); return [d, d + 1]; }
			if (b.k === "num") { number(b.v, 6); return [5, 6]; }
			if (b.k === "var") { load(b.s, 6); return [5, 6]; }
			const t = pushTemp(); // out of registers: park the left side in memory
			store(t, 5, 6);
			value(b, 5);
			emit("addi", 6, 5, 0);
			load(t, 5);
			popTemp();
			return [5, 6];
		}
		function value(e, d) {
			switch (e.k) {
				case "num": return number(e.v, d);
				case "var": return load(e.s, d);
				case "elem": return emit("lw", d, ...element(e, d));
				case "call": return callFn(e, d);
				case "un":
					value(e.e, d);
					if (e.op === "!") return emit("isz", d, d);
					if (e.op === "-") return emit("sub", d, 0, d);
					emit("sub", d, 0, d); // ~x = -x - 1
					return emit("addi", d, d, -1);
				default: return binary(e, d);
			}
		}
		function binary(e, d) {
			const { op, a, b } = e, n = b.k === "num" ? s16(b.v) : NaN;
			if (op === "&&" || op === "||") return shortCircuit(e, d);
			const quick = op === "+" && n >= -32 && n <= 31 ? ["addi", n] : op === "-" && n >= -31 && n <= 32 ? ["addi", -n]
				: op === "&" && n >= 0 && n <= 63 ? ["andi", n] : op === "<<" && b.k === "num" ? ["shli", n & 15] : op === ">>" && b.k === "num" ? ["shri", n & 15] : null;
			if (quick) { value(a, d); return emit(quick[0], d, d, quick[1]); }
			const [x, y] = operands(a, b, d);
			if (PLAIN[op]) return emit(PLAIN[op], d, x, y);
			if (op === "==" || op === "!=") {
				if (x && y) emit("xor", d, x, y);
				emit("isz", d, d);
				if (op === "!=") emit("isz", d, d);
				return;
			}
			if (op === "<" || op === ">=") emit("slt", d, x, y); else emit("slt", d, y, x);
			if (op === "<=" || op === ">=") emit("isz", d, d);
		}
		function shortCircuit(e, d) {
			const no = newLabel(), end = newLabel();
			branch(e, no, false, d);
			emit("li", d, 1); emit("jmp", end);
			place(no); emit("li", d, 0);
			place(end);
		}
		// Jumps to `label` when the truth of e equals `sense`, otherwise runs on into the next instruction.
		function branch(e, label, sense, d) {
			if (e.k === "num") { if ((e.v !== 0) === sense) emit("jmp", label); return; }
			if (e.k === "un" && e.op === "!") return branch(e.e, label, !sense, d);
			if (e.k === "bin") {
				const { op, a, b } = e;
				if (op === "&&" || op === "||") {
					if ((op === "||") === sense) { branch(a, label, sense, d); branch(b, label, sense, d); return; }
					const skip = newLabel();
					branch(a, skip, !sense, d); branch(b, label, sense, d);
					return place(skip);
				}
				if (LEVEL[op] === 6) {
					const [x, y] = operands(a, b, d);
					if (x && y) emit("xor", d, x, y);
					return emit((op === "==") === sense ? "bz" : "bnz", d, label);
				}
				if (LEVEL[op] === 7) {
					const [x, y] = operands(a, b, d);
					if (op === "<" || op === ">=") emit("slt", d, x, y); else emit("slt", d, y, x);
					return emit((op === "<" || op === ">") === sense ? "bnz" : "bz", d, label);
				}
			}
			value(e, d);
			emit(sense ? "bnz" : "bz", d, label);
		}
		function callFn(e, d) {
			const target = fns[e.name], saved = [];
			for (let r = 1; r < d; r++) { const t = pushTemp(); store(t, r, 6); saved.push(t); }
			// An argument goes straight into the function's own cell, unless a later argument contains
			// a call that could overwrite that cell: then it waits in a temporary cell.
			const waiting = [];
			e.args.forEach((arg, i) => {
				const later = e.args.slice(i + 1).some(hasCall);
				const to = later ? pushTemp() : target.params[i];
				if (later) waiting.push([to, target.params[i]]);
				if (arg.k === "num" && arg.v === 0) store(to, 0, 2); else { value(arg, 1); store(to, 1, 2); }
			});
			for (const [from, to] of waiting) { load(from, 1); store(to, 1, 2); }
			waiting.forEach(popTemp);
			emit("call", "fn " + e.name);
			if (d !== 1) emit("addi", d, 1, 0);
			for (let r = d - 1; r >= 1; r--) { popTemp(); load(saved[r - 1], r); }
		}
		function leave() {
			if (fn.back) load(fn.back, 7);
			emit("jr", 7);
		}
		function statements(list, exit) {
			for (const s of list) {
				span = s.span;
				if (s.k === "set") {
					const zero = s.e.k === "num" && s.e.v === 0;
					if (!zero) value(s.e, 1);
					if (s.target.k === "var") store(s.target.s, zero ? 0 : 1, 2);
					else if (hasCall(s.target.index)) { // the call would overwrite r1: value() at 2 saves and restores it
						if (zero) number(0, 1);
						emit("sw", 1, ...element(s.target, 2));
					} else emit("sw", zero ? 0 : 1, ...element(s.target, 2));
				} else if (s.k === "call") callFn(s.call, 1);
				else if (s.k === "return") {
					if (s.e) value(s.e, 1); else if (fn.hasValue) number(0, 1);
					leave();
				} else if (s.k === "break") emit("jmp", exit);
				else if (s.k === "if") {
					const no = newLabel(), end = newLabel();
					branch(s.e, no, false, 1);
					statements(s.then, exit);
					const last = s.then[s.then.length - 1];
					if (s.other.length && !(last && (last.k === "return" || last.k === "break"))) { span = s.span; emit("jmp", end); }
					place(no);
					statements(s.other, exit);
					place(end);
				} else { // while
					const again = newLabel(), end = newLabel();
					place(again);
					branch(s.e, end, false, 1);
					statements(s.body, end);
					span = s.whole; emit("jmp", again);
					place(end);
				}
			}
		}
		fn = fns.main; span = fn.span;
		emit("call", "fn main"); emit("halt");
		for (const name in fns) {
			fn = fns[name]; temps = []; span = fn.span;
			items.push({ label: "fn " + name, starts: fn });
			// "call" keeps the way back in r7 only; a function that calls others must put it away.
			if (fn.calls.size) { fn.back = cell("return address", fn.line); store(fn.back, 7, 6); }
			statements(fn.body, null);
			span = fn.endSpan;
			const last = fn.body[fn.body.length - 1];
			if (!last || last.k !== "return") { if (fn.hasValue) number(0, 1); leave(); }
			items.push({ ends: fn });
		}
		return items;
	}

	// Gives every instruction its address. A branch reaches 255 words; one that must go further
	// becomes the opposite branch over a jmp. Widening moves code, so repeat until nothing changes.
	function layout(items) {
		for (let changed = true; changed;) { // ends: every round widens at least one more branch
			changed = false;
			const at = Object.create(null);
			let pc = 0;
			for (const it of items) { it.pc = pc; if (it.label) at[it.label] = pc; else if (it.name) pc += it.wide ? 2 : 1; }
			for (const it of items) {
				if ((it.name !== "bz" && it.name !== "bnz") || it.wide) continue;
				const distance = at[it.y] - it.pc - 1;
				if (distance < -256 || distance > 255) it.wide = changed = true;
			}
			if (!changed) return { at, size: pc };
		}
	}

	WP.compile = function (source) {
		const tree = parse(source), items = generate(tree), { at, size } = layout(items);
		if (size > 4096) fail(1, "the program does not fit in 4096 words");
		const rom = new Uint16Array(4096), line = new Int32Array(size), span = [], asm = [], functions = [];
		const put = (pc, from, ...words) => { rom[pc] = WP.encode(...words, ...Array(4 - words.length), pc); line[pc] = from[0]; span[pc] = from; asm[pc] = WP.disasm(rom[pc], pc); };
		for (const it of items) {
			if (it.starts) functions.push({ name: it.starts.name, start: it.pc, end: 0, line: it.starts.line });
			else if (it.ends) functions[functions.length - 1].end = it.pc; // first address after the function
			else if (!it.name) continue;
			else if (it.name === "jmp" || it.name === "call") put(it.pc, it.span, it.name, at[it.x]);
			else if (it.name !== "bz" && it.name !== "bnz") put(it.pc, it.span, it.name, it.x, it.y, it.z);
			else if (!it.wide) put(it.pc, it.span, it.name, it.x, at[it.y]);
			else {
				put(it.pc, it.span, it.name === "bz" ? "bnz" : "bz", it.x, it.pc + 2);
				put(it.pc + 1, it.span, "jmp", at[it.y]);
			}
		}
		const symbols = tree.symbols.map(({ name, addr, size: n, fn }) => ({ name, addr, size: n, fn }));
		return { rom, data: tree.data, size, source, line, span, asm, functions, symbols };
	};

	// Runs the source tree directly. It shares only the reader and the memory plan with the compiler;
	// the arithmetic below is written again on purpose, so a mistake in one shows up against the other.
	// opts: maxSteps (statements), keyCell, onKeyRead(n, mem) before the n-th read of that cell,
	// onStore(addr, value, mem) after each store; returning true from it ends the run.
	WP.interpret = function (source, opts = {}) {
		const tree = parse(source), mem = tree.data.slice(), { maxSteps = 1e7, keyCell = 0x500, onKeyRead, onStore } = opts;
		let steps = 0, reads = 0;
		const STOP = {}, BREAK = {}; // markers handed up through the statements
		const read = addr => {
			if (addr === keyCell && onKeyRead) onKeyRead(reads, mem);
			if (addr === keyCell) reads++;
			return mem[addr];
		};
		const write = (addr, v) => { mem[addr] = v; if (onStore && onStore(addr, mem[addr], mem)) throw STOP; };
		const signedOf = v => v >= 32768 ? v - 65536 : v;
		const where = e => e.k === "var" ? e.s.addr : (e.s.addr + evaluate(e.index)) % 4096;
		function evaluate(e) {
			if (e.k === "num") return e.v;
			if (e.k === "var" || e.k === "elem") return read(where(e));
			if (e.k === "call") return invoke(e);
			if (e.k === "un") {
				const v = evaluate(e.e);
				return e.op === "!" ? (v ? 0 : 1) : e.op === "-" ? (65536 - v) % 65536 : 65535 - v;
			}
			const a = evaluate(e.a);
			if (e.op === "&&") return a && evaluate(e.b) ? 1 : 0;
			if (e.op === "||") return a || evaluate(e.b) ? 1 : 0;
			const b = evaluate(e.b), sa = signedOf(a), sb = signedOf(b);
			const operations = {
				"+": () => (a + b) % 65536, "-": () => (a - b + 65536) % 65536, "&": () => a & b, "|": () => a | b, "^": () => a ^ b,
				"<<": () => (a * 2 ** (b % 16)) % 65536, ">>": () => Math.floor(a / 2 ** (b % 16)),
				"==": () => a === b ? 1 : 0, "!=": () => a === b ? 0 : 1, "<": () => sa < sb ? 1 : 0, ">": () => sb < sa ? 1 : 0,
				"<=": () => sb < sa ? 0 : 1, ">=": () => sa < sb ? 0 : 1,
			};
			return operations[e.op]();
		}
		function invoke(c) {
			const f = tree.fns[c.name], values = c.args.map(evaluate);
			values.forEach((v, i) => { mem[f.params[i].addr] = v; });
			const result = run(f.body);
			return result ? result.value : 0;
		}
		// Returns undefined to carry on, BREAK, or {value} when the function returned.
		function run(list) {
			for (const s of list) {
				if (++steps > maxSteps) throw STOP;
				if (s.k === "set") { const v = evaluate(s.e); write(where(s.target), v); }
				else if (s.k === "call") invoke(s.call);
				else if (s.k === "return") return { value: s.e ? evaluate(s.e) : 0 };
				else if (s.k === "break") return BREAK;
				else if (s.k === "if") { const r = run(evaluate(s.e) ? s.then : s.other); if (r) return r; }
				else while (evaluate(s.e)) { // bounded by maxSteps
					if (++steps > maxSteps) throw STOP;
					const r = run(s.body);
					if (r === BREAK) break;
					if (r) return r;
				}
			}
			return undefined;
		}
		let finished = true;
		try { run(tree.fns.main.body); } catch (e) { if (e !== STOP) throw e; finished = false; }
		return { mem, steps, reads, finished, symbols: tree.symbols };
	};
})(globalThis.WP ??= {});
