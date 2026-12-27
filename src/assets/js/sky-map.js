/**
 * sky-map.js: the map on "Where This Light Comes From".
 *
 * Aladin Lite (self-hosted, WebGL) draws the sky. This file puts a mark on it
 * for each picture in the list, flies to the one that is chosen, and lays the
 * picture itself on the sky once it is large enough to see. The arithmetic is in
 * sky-map-logic.js. If anything here fails, the list below the map still links
 * to every picture.
 */
(function () {
	'use strict';
	var L = window.SkyMapLogic;
	var stage = document.getElementById('smap-stage');
	if (!stage || !L) return;

	var $ = function (id) { return document.getElementById('smap-' + id); };
	var note = $('note'), card = $('card'), intro = $('intro'), marksBox = $('marks');
	var calm = window.matchMedia('(prefers-reduced-motion: reduce)');
	// Where the Milky Way lies level and most of the pictures are near the middle.
	var HOME = { ra: 8.63, dec: 62.81 };         // galactic longitude 121, latitude 0
	// Above this width of view only the Milky Way shows, below the other only the sky survey.
	var SURVEY_FROM = 50, SURVEY_FULL = 14;

	var pictures = Array.prototype.map.call(document.querySelectorAll('#smap-list a'), function (link) {
		var d = link.dataset;
		return {
			slug: d.slug, title: link.textContent.trim(), away: d.away, link: link, thumbnail: link.querySelector('img').src,
			ra: +d.ra, dec: +d.dec, w: +d.w, h: +d.h, pixel: +d.pixel, tiles: d.tiles || '',
		};
	});
	var aladin, A, milkyWay, survey, canvas, chosen = null, flying = 0, limit = 0, queued = false, layers = {};

	function view() {
		var c = aladin.getRaDec();
		return { ra: c[0], dec: c[1], fov: aladin.getFov()[0], width: stage.clientWidth, height: stage.clientHeight };
	}

	/** look: point the map. */
	function look(place, fov) {
		aladin.gotoRaDec(place.ra, place.dec);
		aladin.setFoV(fov);
	}

	/** stop: end a flight where it is. */
	function stop() {
		if (!flying) return;
		cancelAnimationFrame(flying);
		flying = 0;
		refresh();
	}

	/** fly: move the view smoothly to a place, or at once for people who prefer less motion. */
	function fly(place, fov) {
		stop();
		limit = 0;
		aladin.setFoVRange(0.01, 360);           // refresh() sets the real limit on arrival
		var from = view(), path = L.flight(from.fov, fov, L.separation(from, place));
		var time = calm.matches ? 0 : Math.min(5000, 700 + path.length * 620), start = performance.now();
		(function step(now) {
			var t = time ? Math.min(1, Math.max(0, now - start) / time) : 1;
			var eased = t * t * (3 - 2 * t), at = path.at(eased);
			if (t < 1) {
				look(L.along(from, place, at.part), at.fov);
				flying = requestAnimationFrame(step);
			} else {
				flying = 0;
				look(place, fov);
				refresh();
			}
		}(start));
	}

	/** choose: fly to a picture and say what it is. */
	function choose(picture, moveFocus) {
		chosen = picture;
		pictures.forEach(function (p) { p.link.classList.toggle('is-chosen', p === picture); });
		intro.classList.add('is-away');
		$('card-title').textContent = picture.title;
		$('card-text').textContent = picture.away + '. Scroll or pinch to go closer.';
		$('card-link').href = picture.link.href;
		card.hidden = false;
		if (moveFocus) $('card-title').focus({ preventScroll: true });
		history.replaceState(null, '', '#' + picture.slug);
		fly(picture, L.closeUp(picture, stage.clientWidth, stage.clientHeight));
	}

	/** wholeSky: back to the opening view. */
	function wholeSky() {
		if (chosen) chosen.link.classList.remove('is-chosen');
		chosen = null;
		card.hidden = true;
		intro.classList.remove('is-away');
		history.replaceState(null, '', location.pathname);
		fly(HOME, L.wholeSky(stage.clientWidth, stage.clientHeight));
	}

	/** refresh: bring marks, picture tiles and background in line with the view. Once per frame at most. */
	function refresh() {
		if (queued) return;
		queued = true;
		requestAnimationFrame(function () {
			queued = false;
			var v = view();
			var close = Math.min(1, Math.max(0, Math.log(SURVEY_FROM / v.fov) / Math.log(SURVEY_FROM / SURVEY_FULL)));
			survey.setOpacity(close);
			// On the way only the picture it flies to, not those it passes over.
			var shown = L.inView(v, flying ? [chosen].filter(Boolean) : pictures);
			pictures.forEach(function (p) {
				var wanted = shown.indexOf(p) >= 0;
				if (wanted && !layers[p.slug]) {
					layers[p.slug] = A.HiPS(p.tiles, { name: p.slug });
					aladin.setOverlayImageLayer(layers[p.slug], p.slug);
				} else if (!wanted && layers[p.slug]) {
					aladin.removeImageLayer(p.slug);
					delete layers[p.slug];
				}
			});
			// Down to the finest detail of the picture, but no further. One degree where there is none.
			var closest = shown.length ? L.closest(shown[0], v.width) : 1;
			if (!flying && closest !== limit) {
				limit = closest;
				aladin.setFoVRange(limit, 360);
			}
			// Around the sky Aladin paints a gray of its own. Cut it off: the page is darker.
			var half = L.oval(v.fov, v.width);
			canvas.style.clipPath = half < Math.hypot(v.width / 2, v.height) ? 'ellipse(' + (half - 1) + 'px ' + (half / 2 - 1) + 'px)' : '';
			placeMarks(v);
		});
	}

	function placeMarks(v) {
		var on = pictures.filter(function (p) {
			var xy = aladin.world2pix(p.ra, p.dec);
			var onScreen = xy && xy[0] > -20 && xy[0] < v.width + 20 && xy[1] > -20 && xy[1] < v.height + 20;
			// The mark makes way for the picture.
			p.at = onScreen && p.w / v.fov * v.width < 60 ? { x: xy[0], y: xy[1], width: p.nameWidth } : null;
			p.mark.hidden = !p.at;
			return p.at;
		});
		L.placeLabels(on.map(function (p) { return p.at; }), v.width).forEach(function (side, i) {
			var p = on[i];
			p.mark.style.transform = 'translate(' + p.at.x + 'px,' + p.at.y + 'px)';
			p.mark.dataset.side = side || '';
		});
	}

	/** makeMarks: a small round crop of each picture, with its name. The list has the same links for the keyboard. */
	function makeMarks() {
		pictures.forEach(function (p) {
			var mark = document.createElement('a'), img = new Image(), name = document.createElement('span');
			mark.href = p.link.href;
			mark.tabIndex = -1;
			img.src = p.thumbnail;
			img.alt = '';
			name.textContent = p.title;
			mark.append(img, name);
			mark.addEventListener('click', function (e) { take(e, p); });
			marksBox.appendChild(mark);
			p.mark = mark;
			p.nameWidth = name.offsetWidth;
		});
	}

	/** take: a click on a picture's link flies there. With Ctrl and the like it stays a link. */
	function take(e, picture) {
		if (!aladin || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		choose(picture, e.detail === 0);          // 0: from the keyboard
		stage.scrollIntoView({ block: 'nearest', behavior: calm.matches ? 'auto' : 'smooth' });
	}

	(async function () {
		try {
			A = (await import('/assets/js/aladin-3.8.2.js')).default;
			await A.init;
			milkyWay = A.HiPS('https://alasky.cds.unistra.fr/MellingerRGB', { name: 'milky way' });
			var map = A.aladin('#smap-map', {
				survey: milkyWay, cooFrame: 'galactic', projection: 'AIT',
				fov: L.wholeSky(stage.clientWidth, stage.clientHeight),
				showReticle: false, showZoomControl: true, showFullscreenControl: false,
				showLayersControl: false, showGotoControl: false, showProjectionControl: false, showFrame: false,
				showCooGridControl: false, showSettingsControl: false, showFov: false, showCooLocation: false,
			});
			survey = A.HiPS('https://alasky.cds.unistra.fr/DSS/DSSColor', { name: 'survey' });
			map.setOverlayImageLayer(survey, 'survey');
			survey.setOpacity(0);
			// Darker and paler, so that the picture stands out. Not setBrightness: it
			// leaves black rings around the stars.
			survey.setGamma(1.4);
			survey.setSaturation(-0.5);
			canvas = $('map').querySelector('.aladin-imageCanvas');
			aladin = map;
			makeMarks();
			aladin.gotoRaDec(HOME.ra, HOME.dec);
			aladin.on('positionChanged', refresh);
			aladin.on('zoomChanged', refresh);
			window.addEventListener('resize', refresh);
			// A drag or a turn of the wheel takes over from a flight.
			['pointerdown', 'wheel'].forEach(function (type) {
				$('map').addEventListener(type, stop, { capture: true, passive: true });
			});
			document.getElementById('smap-list').addEventListener('click', function (e) {
				var link = e.target.closest('a');
				if (link) take(e, pictures.find(function (p) { return p.link === link; }));
			});
			$('back').addEventListener('click', wholeSky);
			note.hidden = true;
			stage.classList.add('is-ready');
			refresh();
			var asked = pictures.find(function (p) { return '#' + p.slug === location.hash; });
			if (asked) choose(asked, false);
		} catch (error) {
			console.error('The sky map failed:', error);
			note.textContent = 'The map can’t be shown in this browser. The pictures below open as usual.';
		}
	}());
}());
