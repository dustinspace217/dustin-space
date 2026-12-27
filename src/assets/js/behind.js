/**
 * behind.js: the "What's behind it" layer in a picture's viewer. It rings the
 * distant galaxies and quasars that the picture shows and says how long the
 * light of each has been traveling. Data: src/_data/behind.json, made by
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

	/** travel: how long light has been on its way, in words. Receives billions of years. */
	function travel(age) {
		return age < 1 ? Math.max(1, Math.round(age * 100)) * 10 + ' million years' : age.toFixed(1) + ' billion years';
	}

	/**
	 * pickLabels: which objects on screen get their label, so that none covers
	 * another one. The oldest light goes first; the closer the view, the more.
	 *
	 * @param {{x: number, y: number, text: string}[]} objects - on screen, oldest first, in pixels
	 * @param {number} radius  - of the rings, in pixels
	 * @param {number} zoom    - 1 when the whole picture shows
	 * @param {number} width   - of the canvas
	 * @returns {object[]} the chosen ones
	 */
	function pickLabels(objects, radius, zoom, width) {
		var most = Math.min(40, Math.round(5 * zoom)), boxes = [];
		return objects.filter(function (o) {
			if (boxes.length >= most) return false;
			var left = o.x + radius + 5, right = left + o.text.length * 6.6;     // about the width of the text at 12px
			if (right > width - 4) return false;
			var free = boxes.every(function (b) { return right < b[0] || left > b[1] || Math.abs(o.y - b[2]) > 17; });
			if (free) boxes.push([left, right, o.y]);
			return free;
		});
	}

	/**
	 * create: the layer for one picture, hidden at first.
	 * @param {OpenSeadragon.Viewer} viewer
	 * @param {Element} box  - the element around the viewer
	 * @param {{name: string, galaxies: number[][], quasars: number[][]}} data -
	 *        each object is [x, y, age]: parts of the picture's width and height, billions of years
	 * @returns {{toggle: function(): boolean, destroy: function()}} toggle returns whether it shows now
	 */
	function create(viewer, box, data) {
		var showing = false;
		var objects = data.quasars.map(function (o) { return { at: o, quasar: true, text: travel(o[2]) }; })
			.concat(data.galaxies.map(function (o) { return { at: o, quasar: false, text: travel(o[2]) }; }))
			.sort(function (a, b) { return b.at[2] - a.at[2]; });

		var canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
		canvas.className = 'osd-behind osd-overlay--hidden';
		canvas.setAttribute('aria-hidden', 'true');
		var legend = document.createElement('p');
		legend.className = 'osd-behind-legend osd-overlay--hidden';
		legend.setAttribute('role', 'status');
		box.append(canvas, legend);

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
			// Two corners give the place of everything: the picture is never turned.
			var size = item.getContentSize();
			var a = item.imageToViewerElementCoordinates(new OpenSeadragon.Point(0, 0));
			var b = item.imageToViewerElementCoordinates(size);
			var radius = Math.min(20, Math.max(2.5, (b.x - a.x) * 0.0032));
			var seen = objects.filter(function (o) {
				o.x = a.x + o.at[0] * (b.x - a.x);
				o.y = a.y + o.at[1] * (b.y - a.y);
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
			var zoom = viewer.viewport.getZoom() / viewer.viewport.getHomeZoom();
			pickLabels(seen, radius, zoom, w).forEach(function (o) {
				var x = o.x + radius * (o.quasar ? 1.35 : 1) + 5;
				ctx.strokeText(o.text, x, o.y);
				ctx.fillStyle = o.quasar ? '#b8f1fb' : '#ffe0ab';
				ctx.fillText(o.text, x, o.y);
			});
			// Nothing over the buttons and the small overview.
			var at = box.getBoundingClientRect();
			[viewer.buttonGroup, viewer.navigator].forEach(function (part) {
				var r = part && part.element && part.element.getBoundingClientRect();
				if (r) ctx.clearRect(r.left - at.left, r.top - at.top, r.width, r.height);
			});
			// The explanation has been read once people are among the galaxies.
			legend.classList.toggle('osd-overlay--hidden', zoom > 3);
		}

		['animation', 'animation-finish', 'resize'].forEach(function (name) { viewer.addHandler(name, draw); });

		return {
			toggle: function () {
				showing = !showing;
				canvas.classList.toggle('osd-overlay--hidden', !showing);
				legend.classList.toggle('osd-overlay--hidden', !showing);
				draw();
				// Set when it shows, so that a screen reader says it then.
				legend.textContent = '';
				if (showing) {
					legend.append('Behind ' + data.name + ': ', key(false), ' ' + data.galaxies.length + ' galaxies and ', key(true), ' '
						+ data.quasars.length + ' quasars (galaxy cores lit up by matter falling into a black hole) whose distance has been measured. '
						+ 'Each number is how long that light has been traveling. Zoom in to see them.');
				}
				return showing;
			},
			destroy: function () {
				['animation', 'animation-finish', 'resize'].forEach(function (name) { viewer.removeHandler(name, draw); });
				canvas.remove();
				legend.remove();
			},
		};
	}

	/** key: the sign of a galaxy or a quasar, for the legend. */
	function key(quasar) {
		var sign = document.createElement('i');
		sign.className = quasar ? 'is-quasar' : '';
		return sign;
	}

	return { travel: travel, pickLabels: pickLabels, create: create };
}));
