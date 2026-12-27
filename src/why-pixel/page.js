/* page.js: everything the visitor sees.
   The machine itself lives in js/. This file plays the game, freezes time when a
   pixel is asked about, and draws the answer that js/why.js works out.
   Nothing here invents an explanation: every value shown is read from the
   timeline, from the compiled program or from Why. */
(function (WP) {
	"use strict";

	const HZ = 60000; // instructions per second of game time (contract, section 1)
	const SCREEN = 0x400; // address of the first screen word
	const SIZE = 64; // the screen is 64 by 64 dots
	const KEY_NAMES = { 1: "UP", 2: "RIGHT", 3: "DOWN", 4: "LEFT", 5: "SPACE" };
	const KEY_CODES = {
		ArrowUp: 1, ArrowRight: 2, ArrowDown: 3, ArrowLeft: 4,
		w: 1, d: 2, s: 3, a: 4, W: 1, D: 2, S: 3, A: 4, " ": 5
	};
	const $ = (id) => document.getElementById(id);

	/* ---------- the state of the page ---------- */

	let net, program, sim, timeline, why;
	let gateCount = 0;
	let sourceLines = [];
	let frozen = false; // true while time stands still
	let cursor = { x: 32, y: 32 }; // the pixel chosen (or about to be chosen)
	let answer = null; // { x, y, now, result }: the current question and its answer
	let current = 0; // which step of answer.result.steps the levels show
	let cone = null; // Why.cone() of that step
	let walk = []; // the nets opened one by one in the gate view
	let undoRun = 0; // counts replays, so that an old one notices it was replaced

	/* ---------- small helpers ---------- */

	/* Makes an element. text is set as text, never as HTML, so source code
	   that contains < or & is shown as it is. */
	function el(tag, cls, text) {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text !== undefined) e.textContent = text;
		return e;
	}

	/* The same for SVG elements, which need their own namespace. */
	function svg(tag, attrs, text) {
		const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
		for (const k in attrs) e.setAttribute(k, attrs[k]);
		if (text !== undefined) e.textContent = text;
		return e;
	}

	/* Puts words in a paragraph. */
	const para = (text, cls) => el("p", cls, text);

	const hex = (n, digits = 4) => "0x" + n.toString(16).toUpperCase().padStart(digits, "0");
	const count = (n, one, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
	const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

	/* A span of cycles in words: "3.2 seconds". */
	function duration(cycles) {
		const s = cycles / HZ;
		if (s >= 90) { const whole = Math.round(s); return `${Math.floor(whole / 60)} min ${whole % 60} s`; }
		if (s >= 0.1) return `${s.toFixed(1)} seconds`;
		return s >= 0.001 ? `${s.toFixed(3)} seconds` : `${cycles} instructions`;
	}
	const ago = (cycle) => duration(answer.now - cycle) + " ago";

	/* Reads the dot (x, y) from the machine's memory. */
	function pixel(mem, x, y) {
		return (mem[SCREEN + y * 4 + (x >> 4)] >> (15 - (x & 15))) & 1;
	}

	/* Splits a source line into the code and the words of its trailing comment. */
	function splitLine(n) {
		const text = sourceLines[n - 1] || "";
		const at = text.indexOf("//");
		if (at < 0) return { code: text, comment: "" };
		return { code: text.slice(0, at), comment: text.slice(at + 2).trim() };
	}

	/* ---------- drawing the screen ---------- */

	/* Sizes a canvas so that every machine dot is a whole number of device
	   pixels; otherwise some dots would look fatter than others.
	   cells: dots per side; room: CSS pixels available. */
	function fitCanvas(canvas, cells, room) {
		const dpr = window.devicePixelRatio || 1;
		const cell = Math.max(1, Math.floor((room * dpr) / cells));
		canvas.width = canvas.height = cell * cells;
		canvas.style.width = canvas.style.height = (cell * cells) / dpr + "px";
		return cell;
	}

	/* Draws a square part of the screen: x0, y0 is its top left dot.
	   Lit dots are drawn a little smaller than their cell, so that each one
	   can be seen as a thing of its own. mark: the dot to ring, or null. */
	function drawScreen(canvas, mem, cells, x0, y0, mark) {
		const g = canvas.getContext("2d");
		const cell = canvas.width / cells;
		const gap = cell >= 5 ? Math.max(1, Math.round(cell / 9)) : 0;
		g.fillStyle = css("--paper");
		g.fillRect(0, 0, canvas.width, canvas.height);
		g.fillStyle = css("--ink");
		for (let y = 0; y < cells; y++) {
			for (let x = 0; x < cells; x++) {
				const px = x + x0, py = y + y0;
				if (px < 0 || py < 0 || px >= SIZE || py >= SIZE) continue;
				if (pixel(mem, px, py)) g.fillRect(x * cell, y * cell, cell - gap, cell - gap);
			}
		}
		if (!mark) return;
		const w = Math.max(2, Math.round(cell / 4));
		g.strokeStyle = css("--signal");
		g.lineWidth = w;
		g.strokeRect((mark.x - x0) * cell - w / 2 - gap / 2, (mark.y - y0) * cell - w / 2 - gap / 2, cell + w, cell + w);
	}

	const drawGame = () => drawScreen($("screen"), timeline.now.mem, SIZE, 0, 0, frozen ? cursor : null);

	const LOUPE = 11; // the magnifier shows 11 by 11 dots
	const loupeOrigin = () => ({ x: answer.x - (LOUPE >> 1), y: answer.y - (LOUPE >> 1) });

	/* Draws the two small views that keep the chosen dot in sight. */
	function drawSmallViews() {
		if (!answer) return;
		const mem = timeline.now.mem;
		fitCanvas($("mini"), SIZE, 64);
		drawScreen($("mini"), mem, SIZE, 0, 0, null);
		// at this size a ring around one dot would vanish, so a fixed ring is drawn
		const g = $("mini").getContext("2d"), c = $("mini").width / SIZE;
		g.strokeStyle = css("--signal");
		g.lineWidth = 2 * (devicePixelRatio || 1);
		g.beginPath();
		g.arc((answer.x + 0.5) * c, (answer.y + 0.5) * c, 5 * (devicePixelRatio || 1), 0, 7);
		g.stroke();
		fitCanvas($("loupe"), LOUPE, 200);
		const o = loupeOrigin();
		drawScreen($("loupe"), mem, LOUPE, o.x, o.y, answer);
	}

	/* The thread: from the chosen dot, down out of the screen, over to the left
	   margin and down to the last level. Drawn as one path over the whole sheet. */
	function drawThread() {
		const line = $("thread-line");
		if (!answer || $("descent").hidden) { line.removeAttribute("d"); return; }
		const sheet = $("sheet").getBoundingClientRect();
		const s = $("screen").getBoundingClientRect();
		const cell = (s.width - 2) / SIZE;
		const x = s.left - sheet.left + 1 + (answer.x + 0.5) * cell;
		const y = s.top - sheet.top + 1 + (answer.y + 1.3) * cell;
		const left = parseFloat(css("--thread-x"));
		const strip = $("l-pixel").getBoundingClientRect().top - sheet.top;
		const root = $("l-root").getBoundingClientRect().top - sheet.top;
		const turn = s.bottom - sheet.top + 7;
		line.setAttribute("d", `M${x} ${y}V${turn}H${left}V${strip}V${root + 50}`);
	}

	/* ---------- playing ---------- */

	let lastTime = 0, owed = 0, shown = "", broken = false;

	/* Runs once per picture the browser draws. Turns the real time that passed
	   into cycles; what is left over is carried to the next frame. At most 0.1 s
	   is caught up, so a slow computer gets a slow game and not a frozen page. */
	function frame(time) {
		if (broken) return; // the clock stops for good after an error, see fail()
		requestAnimationFrame(frame); // intentionally endless: this is the page's clock
		const dt = Math.min(100, time - lastTime);
		lastTime = time;
		if (frozen || document.hidden) return;
		owed += (dt * HZ) / 1000;
		const n = Math.floor(owed);
		if (n <= 0) return;
		owed -= n;
		try {
			timeline.advance(n);
			showLive();
		} catch (e) {
			broken = true;
			fail(e);
		}
	}

	/* Redraws the screen if it changed, and the two running numbers. */
	function showLive() {
		const now = timeline.now.mem.subarray(SCREEN, SCREEN + 256).join();
		if (now !== shown) { shown = now; drawGame(); }
		$("n-cycles").textContent = timeline.cycle.toLocaleString("en-US");
		$("n-gates").textContent = (timeline.cycle * gateCount).toLocaleString("en-US");
	}

	function press(code) {
		if (!frozen) timeline.press(code);
	}

	/* Stops time. The cursor ring appears, so arrow keys can pick a dot. */
	function freeze() {
		if (frozen) return;
		frozen = true;
		$("screen").classList.add("frozen");
		$("pause").hidden = true;
		$("resume").hidden = false;
		$("pad").hidden = true; // nothing to steer while time stands still
		$("invite").textContent = "Time stands still. Click or tap the snake\u2019s head, or any other pixel, to ask why it is on or off.";
		$("how").textContent = "Or move the ring with the arrow keys and press Enter.";
		drawGame();
	}

	/* Back to the present: the game goes on exactly where it stopped. */
	function resume() {
		frozen = false;
		answer = null;
		undoRun++;
		$("screen").classList.remove("frozen");
		$("descent").hidden = true;
		$("pause").hidden = false;
		$("resume").hidden = true;
		$("pad").hidden = false;
		$("game").classList.remove("asked");
		$("status").textContent = "";
		$("invite").textContent = "Click or tap any pixel and ask why it is on.";
		$("how").textContent = "Steer the snake with the arrow keys, WASD, or by swiping. When it is over, any of those starts again.";
		drawThread();
		drawGame();
		scrollTo({ top: 0 });
		$("screen").focus({ preventScroll: true });
	}

	/* ---------- asking ---------- */

	/* Freezes time and asks why the dot (x, y) is as it is. */
	function ask(x, y) {
		freeze();
		cursor = { x, y };
		undoRun++;
		drawGame();
		const now = timeline.cycle;
		let result;
		try {
			result = why.explain({ addr: SCREEN + y * 4 + (x >> 4), bit: 15 - (x & 15), cycle: now });
		} catch (e) {
			// Say so instead of showing half an answer.
			console.error(e);
			answer = null;
			$("descent").hidden = true;
			$("status").textContent = "The page could not work out this dot: " + e.message;
			drawThread();
			return null;
		}
		answer = { x, y, now, result };
		$("descent").hidden = false;
		$("game").classList.add("asked"); // on a phone this brings the answer closer
		$("worlds").hidden = true;
		const step = result.steps[0];
		const state = result.value ? "on" : "off";
		$("status").textContent = step
			? `This dot is ${state}. The program last wrote its group of 16 dots ${ago(step.cycle)}.`
			: `This dot is ${state}. The program never wrote it.`;
		showPixel();
		showRoot();
		drawSmallViews();
		showTime();
		select(0, false);
		return result;
	}

	/* Shows step i in the levels "line", "instruction" and "gates". */
	function select(i, scroll) {
		current = i;
		const step = answer.result.steps[i];
		for (const id of ["l-line", "l-instr", "l-gates", "l-time"]) $(id).hidden = !step;
		if (step) {
			showStrip();
			showLine(step);
			showInstruction(step);
			showGates(step);
			for (const b of document.querySelectorAll(".step")) {
				b.setAttribute("aria-current", String(Number(b.dataset.step) === i));
			}
		} else {
			$("strip-text").textContent = `Dot ${answer.x}, ${answer.y} is ${answer.result.value ? "on" : "off"}.`;
		}
		drawThread();
		if (scroll) {
			$("l-line").scrollIntoView();
			$("h-line").focus({ preventScroll: true });
		}
	}

	function showStrip() {
		const state = answer.result.value ? "on" : "off";
		$("strip-text").textContent = `This dot is ${state}. Step ${current + 1} of ${answer.result.steps.length}, ${ago(answer.result.steps[current].cycle)}.`;
	}

	/* ---------- level 1: the dot ---------- */

	function showPixel() {
		const { result, x, y } = answer;
		const box = $("pixel-words");
		const step = result.steps[0];
		const state = result.value ? "on" : "off";
		box.replaceChildren();
		if (!step) {
			box.append(para(`This dot is ${state}. The program has never touched it since the first instruction.`));
			return;
		}
		box.append(para(`This dot is ${state}. The program last wrote its group of 16 dots ${ago(step.cycle)}.`));
		box.append(shortStory(result));
		// Many stories end at a number in the program: an empty square, or the head before the
		// first turn. Tell people how to get one that ends at their own key press.
		if (result.root.kind !== "key") box.append(para("This story does not lead back to one of your key presses. For one that does, keep playing, turn the snake, then click its head.", "small"));
		box.append(para(`It is dot ${x + 1} from the left and ${y + 1} from the top. Follow the line down to see each of these for real.`, "soft small"));
	}

	/* The whole chain in a few lines, oldest first, for someone who will not read
	   further. Nothing is invented for it: every line is the comment that stands in
	   the game's source next to a line of the chain. Neighbours with the same
	   source line are told once, and a long chain is cut in the middle, saying so. */
	function shortStory(result) {
		const { root, steps } = result, told = [];
		for (const s of [...steps].reverse()) {
			const { comment } = splitLine(s.line);
			if (comment && told[told.length - 1] !== comment) told.push(comment);
		}
		const list = el("ol", "story");
		const add = (text, cls) => { const li = el("li", cls); li.append(text); list.append(li); return li; };
		if (root.kind === "key") {
			const li = add(el("strong", "", `You pressed ${KEY_NAMES[root.code]}, ${ago(root.cycle)}.`));
			const b = el("button", "", "What if I had not?");
			b.type = "button";
			b.onclick = () => { undo().catch(undoFailed); $("l-root").scrollIntoView(); $("h-root").focus({ preventScroll: true }); };
			li.append(b);
		}
		const cut = told.length > 9 ? told.length - 8 : 0;
		told.forEach((text, i) => {
			if (cut && i === 3) add(`${count(cut, "more line")} in between`, "soft");
			if (!cut || i < 3 || i >= 3 + cut) add(text[0].toUpperCase() + text.slice(1) + (/[.?!]$/.test(text) ? "" : "."));
		});
		const box = el("div");
		const gates = result.gates;
		box.append(para(root.kind === "key" ? "Here is why, from your key press to this dot:" : "Here is why, oldest cause first:"), list);
		box.append(para(`That is ${count(steps.length, "instruction")}, each a cause of the next, with ${count(gates, "gate")} walked in all. It is one chain of causes; a dot has many.`, "small"));
		return box;
	}

	/* ---------- level 2: the line of code ---------- */

	function showLine(step) {
		const code = $("code");
		code.replaceChildren();
		const from = Math.max(1, step.line - 5), to = Math.min(sourceLines.length, step.line + 4);
		for (let n = from; n <= to; n++) code.append(codeLine(n, step));
		const box = $("line-words");
		box.replaceChildren();
		const { comment } = splitLine(step.line);
		if (comment) box.append(para(comment[0].toUpperCase() + comment.slice(1) + (/[.?!]$/.test(comment) ? "" : "."), "big"));
		box.append(para(`This is the game\u2019s own text. Line ${step.line} was running` + (step.fn ? `, inside the part called \u201C${step.fn}\u201D.` : ".")));
		box.append(para(stepSentence(step)));
	}

	/* One line of source. The words that became this very instruction are underlined. */
	function codeLine(n, step) {
		const row = el("div", n === step.line ? "cl here" : "cl");
		row.append(el("span", "no", String(n)));
		const tx = el("span", "tx");
		const text = sourceLines[n - 1];
		// The source lines up its comments in a column far to the right. Here the
		// gap is closed, so that a line and its comment stay together.
		const cut = splitLine(n).code.trimEnd().length;
		const span = program.span && program.span[step.pc];
		if (n === step.line && span && span[0] === n && span[2] > span[1]) {
			const end = Math.min(span[2], cut);
			tx.append(text.slice(0, span[1]), el("mark", "", text.slice(span[1], end)), text.slice(end, cut));
		} else {
			tx.append(text.slice(0, cut));
		}
		if (cut < text.length) tx.append(el("span", "cm", (cut ? "  " : "") + text.slice(cut).trim()));
		row.append(tx);
		return row;
	}

	/* The name of the place a step wrote to or read from, in words. */
	function place(p) {
		if (p.kind === "reg") return `register r${p.reg}`;
		if (p.kind === "key") return "the key you pressed";
		if (p.kind === "branch") return "the way the test went";
		if (p.addr >= SCREEN && p.addr < SCREEN + 256) return "the screen";
		return p.name ? `\u201C${p.name}\u201D` : `memory cell ${hex(p.addr, 3)}`;
	}

	const isTest = (step) => step.out.kind === "branch";
	/* A call: a line that started a whole part of the program. No test, no digit. */
	const isCall = (step) => Boolean(step.out.call);

	function stepSentence(step) {
		if (isCall(step)) return `This line started the part called \u201C${program.functions.find((f) => f.start === (program.rom[step.pc] & 4095))?.name ?? "?"}\u201D. That is why the lines in it ran.`;
		if (step.out.asked === "address") return `It wrote or read at place ${step.operands.addr} in memory. That place is a number too, and the program worked it out. We follow one binary digit of the place, digit ${step.out.bit}, counted from the right starting at 0. It is ${step.out.value}.`;
		if (isTest(step)) return "This is a test. The way it went decided which lines ran next.";
		return `It wrote the number ${step.out.word} to ${place(step.out)}. We follow one binary digit of that number, digit ${step.out.bit}, counted from the right starting at 0. It is ${step.out.value}.`;
	}

	/* ---------- level 3: the instruction ---------- */

	const ALU = ["add", "subtract", "and", "or", "exclusive or", "shift left", "shift right", "less than"];
	const signed = (v, bits) => (v >> (bits - 1) ? v - (1 << bits) : v);

	/* Takes one instruction word apart, following the table in the contract.
	   Returns the fields from left to right as [width, meaning, used], the
	   registers it reads, and what it does in plain words. */
	function decode(word, r, pc) {
		const op = word >> 12, d = (word >> 9) & 7, a = (word >> 6) & 7, b = (word >> 3) & 7;
		const fn = word & 7, i6 = word & 63, i9 = word & 511, i12 = word & 4095;
		const R = (n) => "r" + n;
		const D = [3, `into ${R(d)}`, true], A = [3, `take ${R(a)}`, true];
		const skip = (n) => [n, "not used", false];
		const mem = hex((r[a] + i6) & 4095, 3);
		const target = hex((pc + 1 + signed(i9, 9)) & 4095, 3);
		const table = [
			() => ({ name: "compute", f: [D, A, [3, `take ${R(b)}`, true], [3, ALU[fn], true]], reads: [a, b], says: `Take ${R(a)} and ${R(b)}, do \u201C${ALU[fn]}\u201D, and put the answer in ${R(d)}.` }),
			() => ({ name: "add a number", f: [D, A, [6, `the number ${signed(i6, 6)}`, true]], reads: [a], says: `Add ${signed(i6, 6)} to ${R(a)} and put the answer in ${R(d)}.` }),
			() => ({ name: "load a number", f: [D, [9, `the number ${signed(i9, 9)}`, true]], reads: [], says: `Put the number ${signed(i9, 9)} in ${R(d)}.` }),
			() => ({ name: "load a big number", f: [D, [9, `${i9}, times 128`, true]], reads: [], says: `Put the number ${(i9 << 7) & 0xffff} in ${R(d)}.` }),
			() => ({ name: "read memory", f: [D, [3, `start at ${R(a)}`, true], [6, `plus ${i6}`, true]], reads: [a], says: `Read memory cell ${mem} and put what is there in ${R(d)}.` }),
			() => ({ name: "write memory", f: [[3, `store ${R(d)}`, true], [3, `start at ${R(a)}`, true], [6, `plus ${i6}`, true]], reads: [d, a], says: `Copy ${R(d)} into memory cell ${mem}.` }),
			() => ({ name: "jump if zero", f: [[3, `look at ${R(d)}`, true], [9, `jump by ${signed(i9, 9)}`, true]], reads: [d], says: `If ${R(d)} is 0, go on at instruction ${target}. ${r[d] === 0 ? "It was 0, so it jumped." : "It was not 0, so it went straight on."}` }),
			() => ({ name: "jump if not zero", f: [[3, `look at ${R(d)}`, true], [9, `jump by ${signed(i9, 9)}`, true]], reads: [d], says: `If ${R(d)} is not 0, go on at instruction ${target}. ${r[d] !== 0 ? "It was not 0, so it jumped." : "It was 0, so it went straight on."}` }),
			() => ({ name: "jump", f: [[12, `to ${hex(i12, 3)}`, true]], reads: [], says: `Go on at instruction ${hex(i12, 3)}.` }),
			() => ({ name: "call", f: [[12, `to ${hex(i12, 3)}`, true]], reads: [], says: `Remember the way back in r7, then go on at instruction ${hex(i12, 3)}.` }),
			() => ({ name: "return", f: [skip(3), [3, `to ${R(a)}`, true], skip(6)], reads: [a], says: `Go on at the instruction whose number is in ${R(a)}.` }),
			() => ({ name: "and", f: [D, A, [6, `the number ${i6}`, true]], reads: [a], says: `Keep only the digits of ${R(a)} that are also 1 in ${i6}, and put them in ${R(d)}.` }),
			() => ({ name: "shift left", f: [D, A, skip(2), [4, `by ${i6 & 15}`, true]], reads: [a], says: `Move the digits of ${R(a)} left by ${i6 & 15} places and put them in ${R(d)}.` }),
			() => ({ name: "shift right", f: [D, A, skip(2), [4, `by ${i6 & 15}`, true]], reads: [a], says: `Move the digits of ${R(a)} right by ${i6 & 15} places and put them in ${R(d)}.` }),
			() => ({ name: "is it zero", f: [D, skip(3), [3, `take ${R(b)}`, true], skip(3)], reads: [b], says: `Put 1 in ${R(d)} if ${R(b)} is 0, otherwise put 0.` }),
			() => ({ name: "stop", f: [skip(12)], reads: [], says: "Stop here." })
		];
		const t = table[op]();
		return { fields: [[4, t.name, true], ...t.f], reads: [...new Set(t.reads)], says: t.says };
	}

	function showInstruction(step) {
		const word = program.rom[step.pc];
		const r = timeline.stateAt(step.cycle).r; // the registers just before it ran
		const info = decode(word, r, step.pc);
		const box = $("instr");
		box.replaceChildren(para("The processor cannot read words. The line above was turned into instructions, each one a row of sixteen 1s and 0s. This is the one that ran:"));
		box.append(el("div", "", step.asm));
		box.lastChild.id = "asm-text";
		const row = el("div", "word");
		let at = 16; // counts down: the leftmost digit is number 15
		for (const [width, means, used] of info.fields) {
			const field = el("div", used ? "field" : "field unused");
			const bits = el("div", "bits");
			for (let i = 0; i < width; i++) {
				at--;
				const v = (word >> at) & 1;
				bits.append(el("span", v ? "b1" : "b0", String(v)));
			}
			field.append(bits, el("div", "means", means));
			row.append(field);
		}
		box.append(row, para(info.says, "big"));
		box.append(registerTable(info.reads, r, step));
	}

	/* The registers the instruction read, and where its result went. */
	function registerTable(reads, r, step) {
		const table = el("table");
		const add = (name, value, note) => {
			const tr = el("tr");
			tr.append(el("td", "mono", name), el("td", "mono", value), el("td", "", note));
			table.append(tr);
		};
		for (const n of reads) add("r" + n, `${r[n]}`, `${hex(r[n])}, read${n === 0 ? " (r0 is always 0)" : ""}`);
		if (!isTest(step)) {
			const o = step.out;
			add(o.kind === "reg" ? "r" + o.reg : hex(o.addr, 3), `${o.word}`, `${hex(o.word)}, written to ${place(o)}`);
		}
		return table;
	}

	/* ---------- level 4: the gates ---------- */

	const node = (n) => cone.byNet.get(n);

	function showGates(step) {
		const raw = why.cone(step);
		cone = { root: raw.root, nodes: raw.nodes, byNet: new Map(raw.nodes.map((n) => [n.net, n])), path: step.path, wires: wiresAt(step) };
		const gates = raw.nodes.filter((n) => n.kind === "nand").length;
		// A call always goes to the same place, so there is no digit to explain here.
		$("walk").parentElement.parentElement.hidden = !raw.nodes.length;
		if (!raw.nodes.length) {
			$("gates-words").textContent = "This instruction always goes to the same place, so no gate had anything to decide here. The question goes on one moment earlier.";
			walk = [];
			drawThread();
			return;
		}
		const what = isTest(step) ? "Which way the test went" : `Digit ${step.out.bit} of that ${step.out.asked === "address" ? "place" : "number"}`;
		$("gates-words").textContent = `${what} came out of the wires of the processor. In that one tick, ${count(gates, "gate")} out of ${gateCount.toLocaleString("en-US")} settled it. Start at the answer and keep asking.`;
		walk = step.path.slice(0, 2);
		if (!walk.length) walk = [raw.root];
		drawWalk();
		drawMap();
	}

	/* What a wire is, when it is not the output of a gate. */
	function sourceWords(n) {
		if (n.kind === "instr") return "This digit is part of the instruction itself. Here the gates end: the program put it there.";
		if (n.kind === "mem") return "This digit was read from memory. Here the gates end, and an earlier moment takes over.";
		if (n.kind === "reg") return "This digit was waiting in a register. Here the gates end, and an earlier moment takes over.";
		if (n.kind === "pc") return "This digit is part of the place in the program, the number of the instruction that was running.";
		return "This wire always has the same value. It is built in.";
	}

	/* Why a gate says what it says, using only its two inputs. */
	function gateWords(n) {
		if (n.a === n.b) return `It says ${n.value} because both its inputs are the same wire, and that wire is ${1 - n.value}. Used like this, the gate turns a digit into its opposite.`;
		if (n.value === 0) return "It says 0 because both inputs are 1.";
		const va = valueOf(n.a), vb = valueOf(n.b);
		if (va === 0 && vb === 0) return "It says 1 because an input is 0. Here both are; either would do.";
		return `It says 1 because its ${va === 0 ? "left" : "right"} input is 0. One 0 is enough.`;
	}

	/* The value of any wire in the tick we look at. The cone holds only the
	   wires that mattered; a gate is drawn with both inputs, so the other one
	   is read from the full list of wires. */
	const valueOf = (n) => cone.wires[n];

	/* Every wire's value during one step, worked out gate by gate again. */
	function wiresAt(step) {
		const CHUNK = 32768; // the timeline keeps its log in pieces of this size
		const s = timeline.stateAt(step.cycle);
		const mrd = timeline.chunk(Math.floor(step.cycle / CHUNK)).mrd[step.cycle % CHUNK];
		return sim.evalNets({ pc: s.pc, r: s.r, instr: program.rom[s.pc], mrd });
	}

	function drawWalk() {
		const box = $("walk");
		box.replaceChildren();
		walk.forEach((n, i) => box.append(gateRow(node(n), i)));
		const more = $("walk-more");
		more.replaceChildren();
		const last = node(walk[walk.length - 1]);
		if (last && last.kind === "nand") {
			const all = el("button", "", "Open all the way down");
			all.type = "button";
			all.onclick = () => { openAll(); };
			more.append(all);
		}
		if (walk.length > 2) {
			const back = el("button", "", "Back to the first gate");
			back.type = "button";
			back.onclick = () => { walk = walk.slice(0, 1); drawWalk(); $("h-gates").focus({ preventScroll: true }); $("l-gates").scrollIntoView(); };
			more.append(back);
		}
		drawThread();
	}

	/* Follows the needed inputs from where the visitor stands to a source.
	   On the true path that is step.path; off it, the first needed input. */
	function openAll() {
		let n = node(walk[walk.length - 1]);
		for (let i = 0; i < 500 && n && n.kind === "nand"; i++) { // 500: far deeper than any path here
			const on = cone.path.indexOf(n.net);
			const next = on >= 0 && on + 1 < cone.path.length ? cone.path[on + 1] : n.need[0];
			walk.push(next);
			n = node(next);
		}
		drawWalk();
	}

	/* Goes from gate number i of the walk to one of its inputs. */
	function goTo(i, input) {
		walk = walk.slice(0, i + 1).concat(input);
		drawWalk();
		const rows = $("walk").children;
		const target = rows[rows.length - 1].querySelector("button");
		if (target) target.focus({ preventScroll: true });
	}

	/* One gate of the walk: the drawing on the left, the words on the right. */
	function gateRow(n, i) {
		const row = el("div", "gate");
		const next = walk[i + 1];
		const left = el("div", "col");
		left.append(n.kind === "nand" ? gateDrawing(n, i, next) : sourceDrawing(n));
		if (next !== undefined) left.append(el("div", "fill"));
		const say = el("div", "say");
		say.append(para(n.label || net.label(n.net), "name"));
		if (n.kind !== "nand") {
			say.append(para(`It is ${n.value}. ${sourceWords(n)}`));
		} else {
			say.append(para(gateWords(n)));
			const btns = el("div", "row");
			const inputs = n.a === n.b ? [[n.a, "input"]] : [[n.a, "left"], [n.b, "right"]];
			for (const [input, side] of inputs) {
				if (!node(input)) continue;
				const b = el("button", "", `Why is ${side === "input" ? "the input" : "the " + side + " one"} ${node(input).value}?`);
				b.type = "button";
				b.setAttribute("aria-pressed", String(input === next));
				b.onclick = () => goTo(i, input);
				btns.append(b);
			}
			say.append(btns);
		}
		row.append(left, say);
		return row;
	}

	/* A wire's value as a small disc: hollow with 0, filled with 1. */
	function disc(g, x, y, value) {
		g.append(svg("circle", { cx: x, cy: y, r: 12, class: "v" + value }), svg("text", { x, y: y + 5, class: "t" + value }, String(value)));
	}

	/* A NAND gate standing on its inputs, its output at the top. */
	function gateDrawing(n, i, next) {
		const s = svg("svg", { viewBox: "0 0 150 172", "aria-hidden": "true" });
		s.append(svg("path", { class: "g-path", d: "M75 0V52" }));
		const wires = [[n.a, "M58 98V106L40 116V150", "L75 164V172", 40], [n.b, "M92 98V106L110 116V150", "L75 164V172", 110]];
		wires.forEach(([input, stub, on, x], k) => {
			const taken = input === next && !(k === 1 && n.a === n.b);
			const w = svg("path", { class: taken ? "g-path" : "g-line", d: taken ? stub + on : stub });
			s.append(w);
			const hit = svg("g", { class: "wire" });
			disc(hit, x, 130, valueOf(input));
			if (node(input)) hit.addEventListener("click", () => goTo(i, input));
			s.append(hit);
		});
		s.append(svg("path", { class: "g-body", d: "M45 98V74A30 26 0 0 1 105 74V98Z" }));
		s.append(svg("circle", { class: "g-body", cx: 75, cy: 43, r: 5 }));
		s.append(svg("text", { class: "g-text", x: 75, y: 86 }, "NAND"));
		disc(s, 75, 18, n.value);
		return s;
	}

	/* The end of a walk: a square, because it is not a gate. */
	function sourceDrawing(n) {
		const s = svg("svg", { viewBox: "0 0 150 172", "aria-hidden": "true" });
		s.append(svg("path", { class: "g-path", d: "M75 0V50" }), svg("rect", { class: "g-body", x: 40, y: 50, width: 70, height: 44 }));
		const names = { instr: "program", mem: "memory", reg: "register", pc: "place", const: "fixed" };
		s.append(svg("text", { class: "g-text", x: 75, y: 76 }, names[n.kind] || ""));
		disc(s, 75, 24, n.value);
		return s;
	}

	/* The whole explanation at once: one mark per wire, a row per depth. */
	function drawMap() {
		const rows = [];
		for (const n of cone.nodes) (rows[n.depth] ??= []).push(n);
		const widest = Math.max(...rows.map((r) => (r ? r.length : 0)));
		const W = 420, H = Math.max(120, Math.min(620, rows.length * 15));
		const dy = (H - 20) / Math.max(1, rows.length - 1);
		const size = Math.max(2.5, Math.min(9, (W - 20) / widest * 0.62, dy * 0.62));
		const at = new Map();
		rows.forEach((r, d) => r && r.forEach((n, i) => at.set(n.net, [W / 2 + (i - (r.length - 1) / 2) * Math.min(26, (W - 20) / r.length), 10 + d * dy])));
		const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Map of all ${cone.nodes.length} wires that settled this digit` });
		const edges = { e: "", ep: "" };
		const step = new Map(cone.path.map((n, i) => [n, cone.path[i + 1]]));
		for (const n of cone.nodes) {
			for (const m of n.need || []) {
				if (!at.has(m)) continue;
				const [x1, y1] = at.get(n.net), [x2, y2] = at.get(m);
				edges[step.get(n.net) === m ? "ep" : "e"] += `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`;
			}
		}
		s.append(svg("path", { class: "e", d: edges.e }), svg("path", { class: "ep", d: edges.ep, "stroke-width": 2.5 }));
		for (const n of cone.nodes) {
			const [x, y] = at.get(n.net);
			const mark = svg("rect", { x: x - size / 2, y: y - size / 2, width: size, height: size, class: `n${n.value}${n.onPath ? " np" : ""}`, "stroke-width": n.onPath ? 1.8 : 0.8 });
			mark.append(svg("title", {}, `${n.label || net.label(n.net)}: ${n.value}`));
			s.append(mark);
		}
		$("map").replaceChildren(s);
		$("map-words").textContent = `Everything that settled this digit, at once: ${count(cone.nodes.length, "wire")}. The answer is at the top. Filled is 1, hollow is 0. The coloured line is the way you are following.`;
	}

	/* ---------- level 5: back in time ---------- */

	/* A step that only moves a value between memory and a register. */
	const isCopy = (s) => /^(lw|sw)\b/.test(s.asm) && s.via === "value" && !isTest(s);

	/* Folds the steps into groups. A group is one stretch of steps on the same
	   source line, plus copies that follow and add nothing new. */
	function groupSteps(steps) {
		const groups = [];
		steps.forEach((s, i) => {
			const g = groups[groups.length - 1];
			if (g && !isTest(s) && (s.line === g.line || isCopy(s))) g.items.push(i);
			else groups.push({ line: s.line, items: [i] });
		});
		return groups;
	}

	/* Finds stretches where the same few lines come again and again (a value
	   handed on once per turn of the game) and folds them too.
	   Returns groups and { repeat, period, groups }. */
	function foldRepeats(groups) {
		const out = [];
		for (let i = 0; i < groups.length;) {
			let best = null;
			for (let p = 1; p <= 8; p++) { // patterns of up to 8 rows
				let n = p;
				while (i + n < groups.length && groups[i + n].line === groups[i + n - p].line) n++;
				const times = Math.floor(n / p);
				if (times >= 3 && (!best || times * p > best.times * best.p)) best = { p, times };
			}
			if (best) {
				const len = best.p * best.times;
				out.push({ period: best.p, times: best.times, groups: groups.slice(i, i + len) });
				i += len;
			} else out.push(groups[i++]);
		}
		return out;
	}

	function showTime() {
		const { steps } = answer.result;
		const list = $("chain");
		list.replaceChildren();
		$("time-words").textContent = `The gates only passed on what an earlier instruction had left. So we ask again, one moment earlier, and again. A dot has many causes. This is one chain of them, ${count(steps.length, "step")}, newest first. Click one to see its line, its instruction and its gates above.`;
		for (const g of foldRepeats(groupSteps(steps))) {
			if (!g.period) { list.append(groupItem(g, steps)); continue; }
			const li = el("li"), d = el("details");
			const first = steps[g.groups[0].items[0]], end = g.groups[g.groups.length - 1].items;
			const last = steps[end[end.length - 1]];
			d.append(el("summary", "", `The same ${g.period === 1 ? "line" : g.period + " lines"}, ${g.times} times over, from ${ago(first.cycle)} back to ${ago(last.cycle)}`));
			fillWhenOpened(d, () => g.groups.map((x) => groupItem(x, steps)));
			li.append(stepButton(g.groups[0].items[0], steps), d);
			list.append(li);
		}
	}

	/* Long chains have thousands of rows. They are only built when opened. */
	function fillWhenOpened(details, make) {
		details.addEventListener("toggle", () => {
			if (details.open && !details.querySelector("ol")) {
				const ol = el("ol");
				ol.append(...make());
				details.append(ol);
			}
			drawThread();
		});
	}

	function groupItem(g, steps) {
		const li = el("li");
		li.append(stepButton(g.items[0], steps));
		if (g.items.length > 1) {
			const d = el("details");
			d.append(el("summary", "", `${count(g.items.length - 1, "more instruction")} carried it along`));
			fillWhenOpened(d, () => g.items.slice(1).map((i) => {
				const inner = el("li");
				inner.append(stepButton(i, steps, g.line));
				return inner;
			}));
			li.append(d);
		}
		return li;
	}

	/* One row of the timeline. headLine: the source line of the row above it, if
	   this row is folded under one; the same line is then not printed again. */
	function stepButton(i, steps, headLine) {
		const s = steps[i];
		const { code, comment } = splitLine(s.line);
		const b = el("button", "step");
		b.type = "button";
		b.dataset.step = i;
		b.setAttribute("aria-current", String(i === current));
		const what = el("span", "what");
		if (isCall(s)) what.append(el("span", "", "Why did the next line run at all? Because this line started that part of the program. "));
		else if (isTest(s)) what.append(el("span", "", "Why did the next line run at all? Because the test here went this way. "));
		else if (i > 0 && steps[i - 1].via === "address") what.append(el("span", "", "This decided which place was meant. "));
		if (s.line === headLine) what.append(el("span", "soft", "the same line"));
		else what.append(el("span", "", comment || ""), el("code", "", code.trim()));
		b.append(el("span", "ago", ago(s.cycle)), what, el("span", "by mono", s.asm));
		b.lastChild.append(el("br"), `carried by ${count(s.path.filter((n) => n >= net.firstGate).length, "gate")}`);
		b.onclick = () => select(i, true);
		return b;
	}

	/* ---------- level 6: the first cause, and level 7: undo ---------- */

	function showRoot() {
		const { root, steps } = answer.result;
		const box = $("root-words"), undo_ = $("undo");
		box.replaceChildren();
		if (root.kind === "key") {
			box.append(para(`You pressed ${KEY_NAMES[root.code]} ${ago(root.cycle)}.`, "lead"));
			box.append(para("That is the end of this chain. No line of the program made that happen. You did."));
			undo_.textContent = "Undo that key press";
			undo_.dataset.key = root.index;
			undo_.hidden = false;
			return;
		}
		if (root.kind === "start") {
			box.append(para(steps.length ? "We found no key press behind this one." : "No key press is behind this dot."));
			box.append(para(`${root.name ? `\u201C${root.name}\u201D` : "That place in memory"} was like this from the first instruction, before anything had run.`));
		} else {
			box.append(para("We found no key press behind this one. It ends at a number written in the program."));
			box.append(para("Whoever wrote the program chose it. There is nothing further down to ask."));
		}
		if (answer.result.cut) box.append(para("The game has run for a while, and the search stopped before it had tried every way back. So there may be a key press further away.", "soft small"));
		// Following causes found no key, yet a key may still have mattered. The
		// replay can test that, so the last key press before now is offered.
		const k = timeline.keys.length - 1;
		undo_.hidden = k < 0;
		if (k >= 0) {
			undo_.textContent = `Undo your last key press anyway (${KEY_NAMES[timeline.keys[k].code]})`;
			undo_.dataset.key = k;
		}
	}

	/* Runs the past again without key press k, up to the very same instruction,
	   a slice of about 8 ms per picture so that the page stays alive.
	   Resolves to { differ, same } or null if the visitor moved on. */
	async function undo(k = Number($("undo").dataset.key)) {
		if (!answer || !timeline.keys[k]) return null;
		const run = ++undoRun, asked = answer, key = timeline.keys[k];
		const other = timeline.fork(k);
		const from = other.cycle, room = worldRoom();
		$("worlds").hidden = false;
		$("undo-words").replaceChildren();
		$("cap-b").textContent = `Without ${KEY_NAMES[key.code]}, ${ago(key.cycle)}`;
		fitCanvas($("world-a"), SIZE, room);
		fitCanvas($("world-b"), SIZE, room);
		drawScreen($("world-a"), timeline.now.mem, SIZE, 0, 0, asked);
		$("undo-status").textContent = `Running ${duration(asked.now - from)} again without that key press.`;
		drawThread();
		while (other.cycle < asked.now) { // bounded: every slice moves other.cycle forward
			const t = performance.now();
			while (other.cycle < asked.now && performance.now() - t < 8) other.advance(Math.min(2000, asked.now - other.cycle));
			drawScreen($("world-b"), other.now.mem, SIZE, 0, 0, asked);
			await new Promise((ok) => (document.hidden ? setTimeout(ok, 16) : requestAnimationFrame(ok)));
			if (run !== undoRun) return null;
		}
		drawScreen($("world-b"), other.now.mem, SIZE, 0, 0, asked);
		return compareWorlds(asked, other, key);
	}

	/* How wide each of the two screens may be. They stay side by side even on a
	   phone: small but comparable at a glance beats large and never both in view. */
	const worldRoom = () => Math.min(448, ($("l-root").clientWidth - 28) / 2);

	function compareWorlds(asked, other, key) {
		const a = timeline.now.mem, b = other.now.mem;
		let differ = 0;
		for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) differ += pixel(a, x, y) ^ pixel(b, x, y);
		const same = pixel(a, asked.x, asked.y) === pixel(b, asked.x, asked.y);
		const state = pixel(b, asked.x, asked.y) ? "on" : "off";
		$("undo-status").textContent = differ === 0 ? "Both screens are the same, dot for dot." : `${count(differ, "dot")} of 4,096 ${differ === 1 ? "is" : "are"} different.`;
		const box = $("undo-words");
		box.replaceChildren(para(same ? `Your dot is ${state} in both worlds.` : `Without ${KEY_NAMES[key.code]}, your dot would be ${state}.`, "big"));
		box.append(para("In the other world all your later key presses stay at their original moments. Following causes shows what the dot depended on. Only running it again shows what would have happened otherwise. The two can disagree" + (same && answer.result.root.kind === "key" ? ", and here they do: the key press is in the chain, yet without it this dot ends up the same." : ".")));
		drawThread();
		return { differ, same };
	}

	/* ---------- hands: mouse, touch, keys ---------- */

	/* Which dot lies under a pointer event on a canvas that shows cells x cells dots. */
	function dotAt(canvas, e, cells) {
		const r = canvas.getBoundingClientRect();
		const at = (p, start) => Math.max(0, Math.min(cells - 1, Math.floor(((p - start - 1) / (r.width - 2)) * cells)));
		return { x: at(e.clientX, r.left), y: at(e.clientY, r.top) };
	}

	/* A fingertip covers several dots. If the one in the middle is off, take
	   the nearest lit one within two dots; the magnifier corrects the rest. */
	function nearestLit(p) {
		let best = p, bestD = 9;
		for (let y = Math.max(0, p.y - 2); y <= Math.min(SIZE - 1, p.y + 2); y++) {
			for (let x = Math.max(0, p.x - 2); x <= Math.min(SIZE - 1, p.x + 2); x++) {
				const d = (x - p.x) ** 2 + (y - p.y) ** 2;
				if (d < bestD && pixel(timeline.now.mem, x, y)) { best = { x, y }; bestD = d; }
			}
		}
		return best;
	}

	/* A short touch asks; a longer stroke steers. */
	function wirePointer() {
		const screen = $("screen");
		let down = null;
		screen.addEventListener("pointerdown", (e) => { down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null; }); // not the right button
		screen.addEventListener("pointercancel", () => { down = null; });
		screen.addEventListener("pointerup", (e) => {
			if (!down) return;
			const dx = e.clientX - down.x, dy = e.clientY - down.y;
			down = null;
			if (e.pointerType !== "mouse" && Math.hypot(dx, dy) > 18) {
				press(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 2 : 4) : (dy > 0 ? 3 : 1));
				return;
			}
			let p = dotAt(screen, e, SIZE);
			if (e.pointerType !== "mouse") p = nearestLit(p);
			askAndGo(p.x, p.y);
		});
		$("loupe").addEventListener("click", (e) => {
			const p = dotAt($("loupe"), e, LOUPE), o = loupeOrigin();
			const x = p.x + o.x, y = p.y + o.y;
			if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) ask(x, y);
		});
	}

	/* Asks, then brings the answer into view, but never so far that the chosen
	   dot itself leaves the window: the thread has to be seen starting there. */
	function askAndGo(x, y) {
		if (!ask(x, y)) return;
		const s = $("screen").getBoundingClientRect();
		const dot = s.top + scrollY + ((y + 0.5) / SIZE) * s.height;
		const answerTop = $("strip").getBoundingClientRect().top + scrollY;
		scrollTo({ top: Math.max(0, Math.min(answerTop - innerHeight * 0.45, dot - 48)) });
	}

	/* The keys belong to the game only while the screen, or nothing at all, has
	   the focus and the screen is in view. Elsewhere they scroll and press
	   buttons as on any page. */
	function onKey(e) {
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		const screen = $("screen"), focus = document.activeElement;
		const onScreen = focus === screen;
		if (!onScreen && focus !== document.body) return;
		const box = screen.getBoundingClientRect();
		if (!onScreen && (box.bottom < 80 || box.top > innerHeight - 80)) return;
		if (e.key === "Enter" && onScreen) {
			e.preventDefault();
			if (frozen) askAndGo(cursor.x, cursor.y); else freeze();
			return;
		}
		const code = KEY_CODES[e.key];
		if (!code) return;
		if (!frozen) {
			e.preventDefault();
			if (!e.repeat) press(code);
		} else if (onScreen && code < 5) {
			e.preventDefault();
			cursor.x = Math.max(0, Math.min(SIZE - 1, cursor.x + (code === 2) - (code === 4)));
			cursor.y = Math.max(0, Math.min(SIZE - 1, cursor.y + (code === 3) - (code === 1)));
			cursor = { ...cursor };
			$("status").textContent = `Dot ${cursor.x + 1} from the left, ${cursor.y + 1} from the top: ${pixel(timeline.now.mem, cursor.x, cursor.y) ? "on" : "off"}.`;
			drawGame();
		}
	}

	/* Fits all drawings to the window. */
	function layout() {
		const side = document.querySelector(".screen-side");
		const wide = innerWidth > 1040;
		const room = wide ? 514 : Math.min(514, side.clientWidth);
		fitCanvas($("screen"), SIZE, room - 2);
		drawGame();
		drawSmallViews();
		drawThread();
	}

	function wire() {
		wirePointer();
		addEventListener("keydown", onKey);
		for (const b of document.querySelectorAll("#pad button")) {
			b.addEventListener("click", () => press(Number(b.dataset.key)));
		}
		$("pause").onclick = () => { freeze(); $("screen").focus({ preventScroll: true }); };
		$("resume").onclick = $("resume2").onclick = resume;
		$("undo").onclick = () => { undo().catch(undoFailed); };
		addEventListener("resize", layout);
		matchMedia("(prefers-color-scheme: dark)").addEventListener("change", layout);
		// Opening a fold or a font arriving moves everything below, so the thread follows.
		new ResizeObserver(drawThread).observe($("sheet"));
	}

	/* The machine could not start or broke down: say it where it can be seen. */
	function fail(e) {
		console.error(e);
		$("status").textContent = "The machine in this page stopped: " + e.message;
	}

	/* The replay broke down. The visitor is at the bottom of the page then, so the
	   message goes there, in place of "Running ... again". */
	function undoFailed(e) {
		console.error(e);
		$("worlds").hidden = false;
		$("undo-status").textContent = "The page could not run the past again: " + e.message;
	}

	async function boot() {
		net = WP.buildNetlist();
		program = WP.compile(WP.GAME_SOURCE);
		sourceLines = program.source.split("\n");
		gateCount = net.nets - net.firstGate;
		$("gate-count").textContent = gateCount.toLocaleString("en-US");
		sim = await WP.makeSim(net, { rom: program.rom, data: program.data });
		timeline = new WP.Timeline(sim, []);
		why = new WP.Why(timeline, net, program);
		globalThis.WP_PAGE = { timeline, why, ask, undo, resume, freeze };
		wire();
		layout();
		requestAnimationFrame((t) => { lastTime = t; frame(t); });
	}

	boot().catch(fail);
})(globalThis.WP ??= {});
