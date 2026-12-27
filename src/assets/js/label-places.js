/**
 * label-places.js: finds a place for each label on a picture or map, so that no
 * label covers another one. Used for the names of the marks on the sky map
 * (sky-map-logic.js) and of the objects in a picture (detail.js). No page needed,
 * so Node can test it.
 */
(function (root, factory) {
	'use strict';
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.LabelPlaces = factory();
}(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	/**
	 * place: the first free place for each label, in the order given.
	 * A box is [left, right, top, bottom] in pixels.
	 *
	 * @param {{mark: number[]|null, places: Object<string, number[]>}[]} labels - the box
	 *        of its mark, if no other label may cover that, and the boxes it could have
	 * @param {number[][]} [texts] - what else to keep clear of
	 * @returns {(string|null)[]} the name of the place, or null where there is no room
	 */
	function place(labels, texts) {
		var taken = labels.map(function (l) { return l.mark; }).concat(texts || []);
		return labels.map(function (l, i) {
			return Object.keys(l.places).find(function (name) {
				var box = l.places[name];
				var free = taken.every(function (t, k) { return !t || k === i || box[1] < t[0] || box[0] > t[1] || box[3] < t[2] || box[2] > t[3]; });
				if (free) taken.push(box);
				return free;
			}) || null;
		});
	}

	return { place: place };
}));
