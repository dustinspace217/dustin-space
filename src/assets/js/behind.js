/**
 * behind.js: the "What's behind it" layer in a picture's viewer. It rings the
 * distant galaxies and quasars that the picture shows and says how far the
 * light of each has traveled. Data: src/_data/behind.json, made by
 * tools/behind.py. detail.js adds the button and creates the layer.
 *
 * A canvas, not one element per object as for the other labels: there are
 * hundreds.
 */
(function (root, factory) {
	'use strict';
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.DSBehind = factory();
}(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	/**
	 * travel: how far light has traveled, in words. Receives billions of years, because a
	 * light-year is what light travels in one. (While it was on its way space grew, so
	 * today these objects are farther than that.)
	 */
	function travel(age) {
		return age < 1 ? Math.max(1, Math.round(age * 100)) * 10 + ' million light-years' : age.toFixed(1) + ' billion light-years';
	}

	/**
	 * label: the distance of one object. A fourth value says that it is an estimate. Those are
	 * uncertain by about 0.2 billion light-years, so they get one digit.
	 */
	function label(at) {
		if (!at[3]) return travel(at[2]);
		var round = Number(at[2].toPrecision(1));
		return 'about ' + (round < 1 ? Math.round(round * 1000) + ' million light-years' : round + ' billion light-years');
	}

	/**
	 * legendText: what the button explains, in three parts, for the signs of a galaxy and a quasar
	 * to go in between. Without quasars there are two.
	 */
	function legendText(data) {
		var estimates = data.galaxies.some(function (o) { return o[3]; }), quasars = data.quasars.length;
		var parts = ['Behind ' + data.name + ' this picture shows ', ' ' + data.galaxies.length + ' galaxies' + (quasars ? ' and ' : '')];
		if (quasars) parts.push(' ' + quasars + ' quasars (galaxy cores lit up by matter falling into a black hole)');
		parts[parts.length - 1] += (estimates ? '. ' : ' whose distance has been measured. ')
			+ 'Each number is how far that light has traveled to get here. '
			+ (estimates ? '“About” means an estimate from the galaxy’s color and brightness; the others were measured. ' : '')
			+ 'Zoom in to see them.';
		return parts;
	}

	/**
	 * farthest: what to say about the oldest light in the picture.
	 * @param {{quasar: boolean, at: number[], text: string}} object
	 * @param {string} looks - what it looks like, to help the eye ("faint orange-red speck")
	 */
	function farthest(object, looks) {
		return 'The ' + looks + ' in the middle is the farthest one measured here, a ' + (object.quasar ? 'quasar' : 'galaxy') + '. Its light has traveled ' + object.text + ' to get here'
			// The Sun is 4.6 billion years old.
			+ (object.at[2] > 5.6 ? ', and set out about ' + Math.round(object.at[2] - 4.6) + ' billion years before there was a Sun.' : '.');
	}

	/**
	 * pickLabels: which objects on screen get their label, so that none covers
	 * another one. The oldest light goes first; the closer the view, the more.
	 *
	 * @param {{x: number, y: number, text: string}[]} objects - on screen, oldest first, in pixels
	 * @param {number} radius  - of the rings, in pixels
	 * @param {number} zoom    - 1 when the whole picture shows
	 * @param {number} width   - of the canvas
	 * @param {number[][]} [covers] - what lies over the canvas, each [left, right, top, bottom]
	 * @returns {object[]} the chosen ones
	 */
	function pickLabels(objects, radius, zoom, width, covers) {
		var most = Math.min(40, Math.round(5 * zoom)), boxes = [];
		return objects.filter(function (o) {
			if (boxes.length >= most) return false;
			var left = o.x + radius + 5, right = left + o.text.length * 6.6;     // about the width of the text at 12px
			if (right > width - 4) return false;
			if ((covers || []).some(function (c) { return right > c[0] && left < c[1] && o.y + 8 > c[2] && o.y - 8 < c[3]; })) return false;
			var free = boxes.every(function (b) { return right < b[0] || left > b[1] || Math.abs(o.y - b[2]) > 17; });
			if (free) boxes.push([left, right, o.y]);
			return free;
		});
	}

	/**
	 * create: the layer for one picture, hidden at first.
	 * @param {OpenSeadragon.Viewer} viewer
	 * @param {Element} box  - the element around the viewer
	 * @param {{name: string, farthestLooks: string, galaxies: number[][], quasars: number[][]}} data -
	 *        each object is [x, y, age]: parts of the picture's width and height, billions of years;
	 *        a fourth value, 1, when the age is an estimate
	 * @returns {{toggle: function(): boolean, draw: function(), destroy: function()}} toggle
	 *        returns whether it shows now; draw is for when the names of objects come or go
	 */
	function create(viewer, box, data) {
		var showing = false, there = false;      // there: the farthest one is close up and in the middle
		var objects = data.quasars.map(function (o) { return { at: o, quasar: true, text: label(o) }; })
			.concat(data.galaxies.map(function (o) { return { at: o, quasar: false, text: label(o) }; }))
			.sort(function (a, b) { return b.at[2] - a.at[2]; });
		// Not an estimate: dust in front of a galaxy reddens it, which can throw that off.
		var far = objects.find(function (o) { return !o.at[3]; });

		var canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
		canvas.className = 'osd-behind osd-overlay--hidden';
		canvas.setAttribute('aria-hidden', 'true');
		var legend = document.createElement('p');
		legend.className = 'osd-behind-legend osd-overlay--hidden';
		legend.setAttribute('aria-hidden', 'true');
		var found = document.createElement('p');         // about the farthest one, while it is in the middle
		found.className = legend.className + ' osd-behind-found';
		found.setAttribute('aria-hidden', 'true');
		found.textContent = farthest(far, data.farthestLooks);
		var button = document.createElement('button');
		button.type = 'button';
		button.className = 'osd-behind-far';
		button.textContent = objects[0] === far ? 'Show the farthest' : 'Show the farthest measured';
		button.hidden = true;            // the attribute, because the lightbox keeps the Tab key among what isn't hidden
		button.addEventListener('click', showFarthest);
		// The same words for screen readers. A place of its own that is always there:
		// they often miss a text that appears together with its element.
		var spoken = document.createElement('p');
		spoken.className = 'visually-hidden';
		spoken.setAttribute('role', 'status');
		box.append(canvas, legend, found, button, spoken);

		legendText(data).forEach(function (part, n) {
			if (n) legend.append(key(n === 2));
			legend.append(part);
		});

		function draw() {
			var item = viewer.world.getItemAt(0);
			if (!showing || !item) return;
			var w = box.clientWidth, h = box.clientHeight, dpr = window.devicePixelRatio || 1;
			if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
				canvas.width = Math.round(w * dpr);
				canvas.height = Math.round(h * dpr);
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.clearRect(0, 0, w, h);
			// Each one through the viewer: its R key turns the picture.
			var size = item.getContentSize();
			var zoom = viewer.viewport.getZoom() / viewer.viewport.getHomeZoom();
			var radius = Math.min(20, Math.max(2.5, item.viewportToImageZoom(viewer.viewport.getZoom()) * size.x * 0.0032));
			var seen = objects.filter(function (o) {
				var p = item.imageToViewerElementCoordinates(new OpenSeadragon.Point(o.at[0] * size.x, o.at[1] * size.y));
				o.x = viewer.viewport.getFlip() ? w - p.x : p.x;      // the F key mirrors the picture, but not these numbers
				o.y = p.y;
				return o.x > -radius && o.x < w + radius && o.y > -radius && o.y < h + radius;
			});
			ctx.lineWidth = radius < 4 ? 1 : 1.25;
			seen.forEach(function (o) {
				ctx.beginPath();
				if (o.quasar) {               // a diamond, so that color is not the only difference
					var r = radius * 1.35;
					ctx.moveTo(o.x, o.y - r); ctx.lineTo(o.x + r, o.y); ctx.lineTo(o.x, o.y + r); ctx.lineTo(o.x - r, o.y);
					ctx.closePath();
				} else {
					ctx.arc(o.x, o.y, radius, 0, 2 * Math.PI);
				}
				ctx.strokeStyle = o.quasar ? '#7fe3f5' : 'rgba(255, 205, 120, 0.75)';
				ctx.stroke();
			});
			ctx.font = '500 12px Inter, sans-serif';
			ctx.textBaseline = 'middle';
			ctx.lineJoin = 'round';
			ctx.lineWidth = 3.5;
			ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
			// The explanation has been read once people are among the galaxies. The words
			// about the farthest one are true only while it is in the middle.
			var was = there;
			there = zoom > 3 && Math.hypot(far.x - w / 2, far.y - h / 2) < 40;
			if (there !== was) spoken.textContent = there ? found.textContent : '';
			// Back at the whole picture, the explanation is there again for screen readers too.
			if (zoom <= 3 && !spoken.textContent) spoken.textContent = legend.textContent;
			legend.classList.toggle('osd-overlay--hidden', zoom > 3);
			found.classList.toggle('osd-overlay--hidden', !there);
			// Nothing is drawn under the texts, the buttons and the small overview.
			var at = box.getBoundingClientRect();
			var covers = [viewer.buttonGroup && viewer.buttonGroup.element, viewer.navigator && viewer.navigator.element, button, zoom > 3 ? null : legend, there ? found : null]
				.filter(Boolean).map(function (el) {
					var r = el.getBoundingClientRect();
					// A text and the button right under it count as one.
					var next = button.getBoundingClientRect(), gap = next.top - r.bottom;
					return [r.left - at.left, r.right - at.left, r.top - at.top, (gap > 0 && gap < 20 ? next.bottom : r.bottom) - at.top];
				});
			// The names of the objects in the picture lie there too, if they are switched on.
			var names = Array.prototype.map.call(box.querySelectorAll('.osd-annotation:not(.osd-overlay--hidden) .osd-annotation-label:not([data-side="none"])'), function (el) {
				var r = el.getBoundingClientRect();
				return [r.left - at.left, r.right - at.left, r.top - at.top, r.bottom - at.top];
			});
			pickLabels(seen, radius, zoom, w, covers.concat(names)).forEach(function (o) {
				var x = o.x + radius * (o.quasar ? 1.35 : 1) + 5;
				ctx.strokeText(o.text, x, o.y);
				ctx.fillStyle = o.quasar ? '#b8f1fb' : '#ffe0ab';
				ctx.fillText(o.text, x, o.y);
			});
			covers.forEach(function (c) { ctx.clearRect(c[0], c[2], c[1] - c[0], c[3] - c[2]); });
		}

		/** showFarthest: go to the oldest light measured in the picture, until it is as large as the viewer allows. */
		function showFarthest() {
			var item = viewer.world.getItemAt(0);
			if (!item) return;
			var size = item.getContentSize(), at = far.at, half = 50;      // pixels of the picture around it
			viewer.viewport.fitBoundsWithConstraints(
				item.imageToViewportRectangle(at[0] * size.x - half, at[1] * size.y - half, 2 * half, 2 * half),
				window.matchMedia('(prefers-reduced-motion: reduce)').matches);
			draw();
		}

		['animation', 'animation-finish', 'resize'].forEach(function (name) { viewer.addHandler(name, draw); });

		return {
			draw: draw,
			toggle: function () {
				showing = !showing;
				canvas.classList.toggle('osd-overlay--hidden', !showing);
				legend.classList.toggle('osd-overlay--hidden', !showing);
				found.classList.add('osd-overlay--hidden');
				button.hidden = !showing;
				spoken.textContent = showing ? legend.textContent : '';
				there = false;
				draw();
				return showing;
			},
			destroy: function () {
				['animation', 'animation-finish', 'resize'].forEach(function (name) { viewer.removeHandler(name, draw); });
				canvas.remove();
				legend.remove();
				found.remove();
				button.remove();
				spoken.remove();
			},
		};
	}

	/** key: the sign of a galaxy or a quasar, for the legend. */
	function key(quasar) {
		var sign = document.createElement('i');
		sign.className = quasar ? 'is-quasar' : '';
		return sign;
	}

	return { travel: travel, label: label, legendText: legendText, farthest: farthest, pickLabels: pickLabels, create: create };
}));
