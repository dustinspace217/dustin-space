/**
 * sky-map-logic.js: the arithmetic behind the sky map
 * (/where-this-light-comes-from/), without the page, so that Node can test it.
 * sky-map.js uses it as window.SkyMapLogic. Needs label-places.js.
 *
 * Angles are in degrees. A picture is {ra, dec, w, h, order, tiles}: its
 * center, its size, the order of its finest sky tiles (tools/sky_tiles.py) and
 * their address, empty if it has none. A view is {ra, dec, fov, width, height}: the
 * center, the width of the sky on screen, and the size of the map in pixels.
 */
(function (root, factory) {
	'use strict';
	if (typeof module === 'object' && module.exports) module.exports = factory(require('./label-places.js'));
	else root.SkyMapLogic = factory(root.LabelPlaces);
}(typeof self !== 'undefined' ? self : this, function (LabelPlaces) {
	'use strict';
	var RAD = Math.PI / 180;

	/** A direction as a point on the unit sphere. */
	function vector(p) {
		return [Math.cos(p.dec * RAD) * Math.cos(p.ra * RAD), Math.cos(p.dec * RAD) * Math.sin(p.ra * RAD), Math.sin(p.dec * RAD)];
	}

	/** separation: the angle between two directions. */
	function separation(a, b) {
		var u = vector(a), v = vector(b);
		// The length of the difference stays exact for tiny angles, where the cosine doesn't.
		return 2 * Math.asin(Math.min(1, Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) / 2)) / RAD;
	}

	/** along: the point a part (0 to 1) of the way from a to b, on the shortest path. */
	function along(a, b, part) {
		var u = vector(a), v = vector(b), angle = separation(a, b) * RAD;
		if (angle < 1e-9) return { ra: b.ra, dec: b.dec };
		var p = Math.sin((1 - part) * angle), q = Math.sin(part * angle);
		var x = p * u[0] + q * v[0], y = p * u[1] + q * v[1], z = p * u[2] + q * v[2];
		return { ra: (Math.atan2(y, x) / RAD + 360) % 360, dec: Math.atan2(z, Math.hypot(x, y)) / RAD };
	}

	/** wholeSky: the width of the opening view. The oval fills a wide map; on a phone it fills the height. */
	function wholeSky(width, height) {
		return Math.min(360, 180 * width / height * 1.08);
	}

	/**
	 * oval: half the width of the whole sky on screen, in pixels; it is half as
	 * high. On the middle line of the Aitoff projection a place L degrees from
	 * the center lies at 4 sin(L / 4), and the edge of the view is at fov / 2.
	 */
	function oval(fov, width) {
		return width / 2 * Math.SQRT1_2 / Math.sin(fov / 8 * RAD);
	}

	/** closeUp: the width of the view in which a picture fits at any angle. */
	function closeUp(picture, width, height) {
		var across = Math.hypot(picture.w, picture.h) * 1.02;
		return across * Math.max(1, width / height);
	}

	/** closest: the narrowest view, three screen pixels for each pixel of the finest tiles. Closer, there is nothing more to see. */
	function closest(picture, width) {
		// The sphere has 12 tiles at order 0 and four times as many at each next one, of 512 x 512 pixels.
		var pixel = Math.sqrt(4 * Math.PI / 12) / RAD / Math.pow(2, picture.order) / 512;
		return pixel * width / 3;
	}

	/**
	 * limit: how narrow the view may get: down to the finest detail of what is shown,
	 * or to one degree if that is only the Milky Way. If the view is narrower already
	 * it stays: a wider limit would throw it out.
	 * @param {{order: number}|null} detail - the picture or survey that is shown
	 */
	function limit(view, detail) {
		return Math.min(view.fov, detail ? closest(detail, view.width) : 1);
	}

	/**
	 * flight: the camera path between two views, after van Wijk and Nuij,
	 * "Smooth and efficient zooming and panning" (2003): out, across and in
	 * again, at a speed that looks even.
	 * @param {number} from     - width of the first view
	 * @param {number} to       - width of the last view
	 * @param {number} distance - angle between their centers
	 * @returns {{length: number, at: function(number): {fov: number, part: number}}}
	 *          length grows with how far it feels; at(0..1) is the width of the
	 *          view and how much of the distance is covered
	 */
	function flight(from, to, distance) {
		var RHO = 1.3;                       // how far out it goes; the paper found 1.42 most liked
		if (distance < 1e-6) {
			var steps = Math.log(to / from);
			return { length: Math.abs(steps) / RHO, at: function (t) { return { fov: from * Math.exp(steps * t), part: t }; } };
		}
		var r2 = RHO * RHO, r4d2 = r2 * r2 * distance * distance;
		var b0 = (to * to - from * from + r4d2) / (2 * from * r2 * distance);
		var b1 = (to * to - from * from - r4d2) / (2 * to * r2 * distance);
		var r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0), r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
		var length = (r1 - r0) / RHO;
		return { length: length, at: function (t) {
			var s = RHO * length * t + r0;
			return {
				fov:  from * Math.cosh(r0) / Math.cosh(s),
				part: from / r2 * (Math.cosh(r0) * Math.tanh(s) - Math.sinh(r0)) / distance,
			};
		} };
	}

	/**
	 * inView: the pictures that are on screen and large enough to show their
	 * tiles, nearest first, two at most: each one takes graphics memory.
	 */
	function inView(view, pictures) {
		var reach = Math.min(180, Math.hypot(view.fov, view.fov * view.height / view.width) / 2);
		return pictures.map(function (p) { return { picture: p, away: separation(view, p) }; })
			.filter(function (e) {
				var p = e.picture;
				return p.tiles && p.w / view.fov * view.width >= 40 && e.away < reach + Math.hypot(p.w, p.h) / 2;
			})
			.sort(function (a, b) { return a.away - b.away; })
			.slice(0, 2).map(function (e) { return e.picture; });
	}

	/**
	 * presence: how much of the view belongs to a picture, 0 to 1. It grows with the
	 * picture on screen, from 40 pixels to 200, and falls again as the picture leaves.
	 */
	function presence(view, p) {
		var part = function (n) { return Math.min(1, Math.max(0, n)); };
		var reach = Math.hypot(view.fov, view.fov * view.height / view.width) / 2;
		return part((p.w / view.fov * view.width - 40) / 160) * part((reach + Math.hypot(p.w, p.h) / 2 - separation(view, p)) / reach);
	}

	/**
	 * tone: gamma and brightness for the survey, so that around a picture its sky is as
	 * bright as that of the picture. Between two pictures it is a mixture, without jumps.
	 * @param {number} gamma - where there is no picture; the brightness is 0 there
	 */
	function tone(view, pictures, gamma) {
		var parts = pictures.map(function (p) { return p.tiles ? presence(view, p) : 0; });
		var sum = Math.max(1, parts.reduce(function (a, b) { return a + b; }, 0));
		return pictures.reduce(function (t, p, i) {
			if (!parts[i]) return t;       // one without tiles has no numbers either
			return { gamma: t.gamma + parts[i] / sum * (p.gamma - gamma), brightness: t.brightness + parts[i] / sum * p.brightness };
		}, { gamma: gamma, brightness: 0 });
	}

	/**
	 * placeLabels: where each mark's name goes, 'right' or 'left' of it, or
	 * null where it would cover another mark or name, or leave the map.
	 * @param {{x: number, y: number, width: number}[]} marks - width of the name in pixels
	 * @param {number} width         - of the map
	 * @param {number[][]} [texts]   - other texts on the map to keep clear of, each [left, right, top, bottom]
	 */
	function placeLabels(marks, width, texts) {
		var R = 18, H = 20;
		return LabelPlaces.place(marks.map(function (m) {
			var places = {}, right = m.x + R + 4, left = m.x - R - 4 - m.width;
			if (right >= 4 && right + m.width <= width - 4) places.right = [right, right + m.width, m.y - H / 2, m.y + H / 2];
			if (left >= 4 && left + m.width <= width - 4) places.left = [left, left + m.width, m.y - H / 2, m.y + H / 2];
			return { mark: [m.x - R, m.x + R, m.y - R, m.y + R], places: places };
		}), texts);
	}

	return { separation: separation, along: along, wholeSky: wholeSky, oval: oval, closeUp: closeUp, closest: closest, limit: limit, flight: flight, inView: inView, presence: presence, tone: tone, placeLabels: placeLabels };
}));
