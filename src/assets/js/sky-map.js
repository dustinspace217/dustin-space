/**
 * sky-map.js: the map on "Where This Light Comes From".
 *
 * Aladin Lite (self-hosted, WebGL) draws the sky. This file puts a mark on it
 * for each picture in the list, flies to the one that is chosen, and lays the
 * picture itself on the sky once it is large enough to see. The arithmetic is in
 * sky-map-logic.js. Without the map, or if the browser takes its WebGL away
 * later, the entries of the list are plain links to the pictures.
 */
(function () {
	'use strict';
	var L = window.SkyMapLogic;
	var stage = document.getElementById('smap-stage');
	if (!stage || !L) return;

	var $ = function (id) { return document.getElementById('smap-' + id); };
	var box = $('map'), note = $('note'), card = $('card'), intro = $('intro'), marksBox = $('marks'), list = $('list');
	var calm = window.matchMedia('(prefers-reduced-motion: reduce)');
	// Where the Milky Way lies level and most of the pictures are near the middle.
	var HOME = { ra: 8.63, dec: 62.81 };         // galactic longitude 121, latitude 0
	var MILKY_WAY = 'https://tiles.dustin.space/sky/milky-way-soft';      // tools/sky_background.py
	var SURVEY    = 'https://alasky.cds.unistra.fr/DSS/DSSColor';
	// Above the first width of view only the Milky Way shows, below the second only the survey.
	var SURVEY_FROM = 50, SURVEY_FULL = 14;
	var SURVEY_ORDER = 9;                        // its finest tiles
	var SURVEY_GAMMA = 1.4;                      // darker, so that the pictures stand out; the same as in tools/sky_tiles.py

	var pictures = Array.prototype.map.call(list.querySelectorAll('a'), function (link) {
		var d = link.dataset;
		return {
			slug: d.slug, title: link.textContent.trim(), away: d.away, link: link, thumbnail: link.querySelector('img').src,
			ra: +d.ra, dec: +d.dec, w: +d.w, h: +d.h, order: +d.order, tiles: d.tiles || '',
			gamma: +d.gamma, brightness: +d.brightness,      // for the survey behind it
			layer: null,           // its tiles on the map, while they are there
		};
	});
	var A, aladin = null, canvas;
	var survey = null, surveyAsked = false, surveyThere = false;     // the layer; whether CDS was asked, and answered
	var covered = [];              // pictures that lie under the survey until they are added again
	var chosen = null;             // the picture the card is about
	var framed = true;             // nobody has moved the map since it was last pointed: a new window size may point it again
	var flying = 0, queued = false, limit = 0, titles = [];
	var held = null;               // the place on the sky that stays put on screen while zooming

	function view() {
		var c = aladin.getRaDec();
		return { ra: c[0], dec: c[1], fov: aladin.getFov()[0], width: stage.clientWidth, height: stage.clientHeight };
	}

	/** target: where the map should point now, for the chosen picture or the whole sky. */
	function target() {
		var w = stage.clientWidth, h = stage.clientHeight;
		return chosen ? { place: chosen, fov: L.closeUp(chosen, w, h) } : { place: HOME, fov: L.wholeSky(w, h) };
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

	/** fly: move the view smoothly to the target, or at once for people who prefer less motion. */
	function fly() {
		stop();
		framed = true;
		held = null;
		limit = 0;
		aladin.setFoVRange(0.01, 360);           // update() sets the real limit on arrival
		var to = target(), from = view(), path = L.flight(from.fov, to.fov, L.separation(from, to.place));
		var time = calm.matches ? 0 : Math.min(5000, 700 + path.length * 620), start = performance.now();
		(function step(now) {
			var t = time ? Math.min(1, Math.max(0, now - start) / time) : 1;
			var at = path.at(t * t * (3 - 2 * t));
			flying = t < 1 ? requestAnimationFrame(step) : 0;
			if (flying) look(L.along(from, to.place, at.part), at.fov);
			else look(to.place, to.fov);
			update();
		}(start));
	}

	/** choose: fly to a picture and say what it is. */
	function choose(picture) {
		mark(picture);
		intro.classList.add('is-away');
		$('card-title').textContent = picture.title;
		$('card-text').textContent = picture.away + '. Scroll, pinch or press + to go closer.';
		$('card-link').href = picture.link.href;
		card.hidden = false;
		$('card-title').focus({ preventScroll: true });
		history.replaceState(null, '', '#' + picture.slug);
		fly();
	}

	/** wholeSky: back to the opening view. */
	function wholeSky() {
		// The button that was pressed disappears with the card.
		if (chosen && card.contains(document.activeElement)) chosen.link.focus({ preventScroll: true });
		mark(null);
		card.hidden = true;
		intro.classList.remove('is-away');
		history.replaceState(null, '', location.pathname);
		fly();
	}

	/** mark: remember the chosen picture and show it in the list. */
	function mark(picture) {
		chosen = picture;
		pictures.forEach(function (p) {
			if (p === picture) p.link.setAttribute('aria-current', 'true');
			else p.link.removeAttribute('aria-current');
		});
	}

	/** refresh: update() with the next frame, however many events ask for it. */
	function refresh() {
		if (queued) return;
		queued = true;
		requestAnimationFrame(function () { queued = false; update(); });
	}

	/** update: bring tiles, background, zoom limit and marks in line with the view. */
	function update() {
		if (!aladin) return;
		var v = view();
		if (!surveyAsked && v.fov < 150) askSurvey();
		// Not while a picture is still being added: it couldn't be taken off yet.
		if (surveyThere && !survey && pictures.every(function (p) { return !p.layer || p.layer.added; })) addSurvey();
		if (survey && survey.added && covered.length) {
			// They come again, on top. Not before the survey is there: it may still fail.
			covered.forEach(function (p) {
				if (!p.layer || !p.layer.added) return;      // gone, or already on its way again
				aladin.removeImageLayer(p.slug);
				p.layer = null;
			});
			covered = [];
		}
		if (survey) {
			survey.setOpacity(Math.min(1, Math.max(0, Math.log(SURVEY_FROM / v.fov) / Math.log(SURVEY_FROM / SURVEY_FULL))));
			// Around a picture its sky gets as bright as that of the picture, which would
			// lie on it like a cut-out otherwise. The picture itself never changes.
			var near = L.inView(v, pictures)[0], part = near ? L.presence(v, near) : 0;
			survey.setGamma(SURVEY_GAMMA + part * (near ? near.gamma - SURVEY_GAMMA : 0));
			survey.setBrightness(part * (near ? near.brightness : 0));
		}

		// In flight only the destination is loaded, not what it passes over; and what is
		// on screen stays until the end.
		var shown = L.inView(v, flying ? pictures.filter(function (p) { return p === chosen; }) : pictures);
		pictures.forEach(function (p) {
			var wanted = shown.indexOf(p) >= 0;
			if (wanted && !p.layer) {
				p.layer = A.HiPS(p.tiles, { name: p.title, errorCallback: function () {
					// From now on it is a picture without tiles: it keeps its mark.
					p.tiles = '';
					p.layer = null;
					refresh();
				} });
				aladin.setOverlayImageLayer(p.layer, p.slug);
			} else if (!wanted && !flying && p.layer && p.layer.added) {
				// Not before it has been added: Aladin ignores that, and adds it later. It
				// says so with "stackChanged", which comes back here.
				aladin.removeImageLayer(p.slug);
				p.layer = null;
			}
		});

		// Down to the finest detail of the picture, or of the survey where there is none,
		// but no further. The Milky Way alone has little: one degree. If the view is closer
		// already it stays: a new limit would throw it out.
		var detail = shown[0] || (survey && survey.added ? { order: SURVEY_ORDER } : null);
		var closest = Math.min(v.fov, detail ? L.closest(detail, v.width) : 1);
		if (!flying && closest !== limit) {
			limit = closest;
			aladin.setFoVRange(limit, 360);
		}

		// Around the sky Aladin paints a gray of its own. Cut it off: the page is darker.
		var half = L.oval(v.fov, v.width);
		canvas.style.clipPath = half < Math.hypot(v.width / 2, v.height) ? 'ellipse(' + (half - 1) + 'px ' + (half / 2 - 1) + 'px)' : '';
		placeMarks(v);
	}

	/** measureTitles: where the title and the sentence under it are, for the names to keep clear of. */
	function measureTitles() {
		var at = stage.getBoundingClientRect();
		titles = Array.prototype.map.call(intro.children, function (el) {
			var r = el.getBoundingClientRect();
			return [r.left - at.left, r.right - at.left, r.top - at.top, r.bottom - at.top];
		});
	}

	function placeMarks(v) {
		var on = pictures.filter(function (p) {
			var xy = aladin.world2pix(p.ra, p.dec);
			var onScreen = xy && xy[0] > -20 && xy[0] < v.width + 20 && xy[1] > -20 && xy[1] < v.height + 20;
			// The mark makes way for the picture, once there is one to see.
			p.at = onScreen && !(p.layer && p.layer.added && p.w / v.fov * v.width >= 60) ? { x: xy[0], y: xy[1], width: p.nameWidth } : null;
			p.mark.hidden = !p.at;
			return p.at;
		});
		var texts = chosen ? [] : titles;
		L.placeLabels(on.map(function (p) { return p.at; }), v.width, texts).forEach(function (side, i) {
			var p = on[i];
			p.mark.style.transform = 'translate(' + p.at.x + 'px,' + p.at.y + 'px)';
			p.mark.dataset.side = side || '';
		});
	}

	/** makeMarks: a small round crop of each picture, with its name. The list has the same links for the keyboard. */
	function makeMarks() {
		pictures.forEach(function (p) {
			var link = document.createElement('a'), img = new Image(), name = document.createElement('span');
			link.href = p.link.href;
			link.tabIndex = -1;
			img.src = p.thumbnail;
			img.alt = '';
			name.textContent = p.title;
			link.append(img, name);
			link.addEventListener('click', function (e) { take(e, p); });
			marksBox.appendChild(link);
			p.mark = link;
			p.nameWidth = name.offsetWidth;
		});
		// The wheel over a mark is meant for the map under it.
		marksBox.addEventListener('wheel', function (e) {
			e.preventDefault();
			box.querySelector('.aladin-catalogCanvas').dispatchEvent(new WheelEvent('wheel', e));
		}, { passive: false });
	}

	/** take: a click on a picture's link flies there. With Ctrl and the like, or without the map, it stays a link. */
	function take(e, picture) {
		if (!aladin || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		choose(picture);
		stage.scrollIntoView({ block: 'nearest', behavior: calm.matches ? 'auto' : 'smooth' });
	}

	/**
	 * hold: from now on the place at x, y stays there while zooming. Aladin zooms to the
	 * middle of the view, so whoever points at a picture and turns the wheel would end
	 * next to it.
	 */
	function hold(x, y) {
		var at = aladin && aladin.pix2world(x, y, 'icrs');
		held = at && isFinite(at[0] + at[1]) ? { x: x, y: y, ra: at[0], dec: at[1] } : null;
	}

	/** keepHeld: after each step of a zoom, move the view so that the held place is back where it was. */
	function keepHeld() {
		if (!held || !aladin || flying) return;
		var now = aladin.world2pix(held.ra, held.dec);
		var to = now && aladin.pix2world(stage.clientWidth / 2 + now[0] - held.x, stage.clientHeight / 2 + now[1] - held.y, 'icrs');
		if (to && isFinite(to[0] + to[1])) aladin.gotoRaDec(to[0], to[1]);
	}

	/** between: the point between two fingers, on the map. */
	function between(touches) {
		var at = stage.getBoundingClientRect();
		return [(touches[0].clientX + touches[1].clientX) / 2 - at.left, (touches[0].clientY + touches[1].clientY) / 2 - at.top];
	}

	/** onKey: the arrow keys move the map, a sixth of the view at a time; + and - zoom. */
	function onKey(e) {
		var way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
		var plus = e.key === '+' || e.key === '=', minus = e.key === '-';
		if (e.target !== box) way = null;        // elsewhere on the map only + and - work
		if (!aladin || e.ctrlKey || e.metaKey || e.altKey || !(way || plus || minus)) return;
		e.preventDefault();
		taken();
		if (plus) aladin.increaseZoom();
		else if (minus) aladin.decreaseZoom();
		else {
			var step = Math.min(stage.clientWidth, stage.clientHeight) / 6;
			// Without 'icrs' it answers in galactic coordinates, like the map lies.
			var to = aladin.pix2world(stage.clientWidth / 2 + way[0] * step, stage.clientHeight / 2 + way[1] * step, 'icrs');
			if (to) aladin.gotoRaDec(to[0], to[1]);
		}
	}

	/** taken: the visitor has moved the map. A flight ends, and a new window size leaves the view alone. */
	function taken() {
		framed = false;
		held = null;
		stop();
	}

	/** fromAddress: the picture named after the # in the address, if there is one. */
	function fromAddress() {
		return pictures.find(function (p) { return '#' + p.slug === location.hash; });
	}

	/** fail: no map. The list turns into plain links again (see take). */
	function fail(error) {
		console.error('The sky map failed:', error);
		cancelAnimationFrame(flying);
		flying = 0;
		framed = false;
		aladin = null;
		stage.classList.remove('is-ready');
		box.hidden = marksBox.hidden = true;
		card.hidden = true;
		note.textContent = 'The map can’t be shown right now. The pictures below open as usual.';
	}

	/**
	 * askSurvey: find out whether CDS in Strasbourg answers, within eight seconds.
	 * Asked first, because Aladin adds no further layer, not even our own pictures,
	 * while one before it waits for an answer. If not, the pictures lie on the Milky
	 * Way alone.
	 */
	function askSurvey() {
		surveyAsked = true;
		fetch(SURVEY + '/properties', { signal: AbortSignal.timeout(8000) })
			.then(function (answer) { surveyThere = answer.ok; refresh(); }, function () {});
	}

	/** addSurvey: put the close-up sky on the map, over the Milky Way and under the pictures. */
	function addSurvey() {
		survey = A.HiPS(SURVEY, { name: 'survey' });
		// Paler, so that the pictures stand out, and darker (see update). Not with a negative
		// brightness: it leaves black rings around the stars.
		survey.setSaturation(-0.5);
		aladin.setOverlayImageLayer(survey, 'survey');
		// Layers lie in the order they came in, so it will cover the pictures that are there.
		covered = pictures.filter(function (p) { return p.layer; });
	}

	note.textContent = 'Loading the sky';
	(async function () {
		try {
			A = (await import('/assets/js/aladin-3.8.2.js')).default;
			await A.init;
			var map = A.aladin('#smap-map', {
				// By default Aladin reports the address of the page to CDS.
				log: false,
				survey: A.HiPS(MILKY_WAY, { name: 'milky way' }), cooFrame: 'galactic', projection: 'AIT', fov: 360,
				showReticle: false, showZoomControl: true, showFullscreenControl: false,
				showLayersControl: false, showGotoControl: false, showProjectionControl: false, showFrame: false,
				showCooGridControl: false, showSettingsControl: false, showFov: false, showCooLocation: false,
			});
			canvas = box.querySelector('.aladin-imageCanvas');
			canvas.addEventListener('webglcontextlost', fail);
			aladin = map;
			makeMarks();
			measureTitles();
			look(target().place, target().fov);

			box.tabIndex = 0;
			box.setAttribute('role', 'application');
			box.setAttribute('aria-label', 'Map of the sky. The arrow keys move it, plus and minus zoom.');
			stage.addEventListener('keydown', onKey);
			[['button.aladin-zoom-in', 'Zoom in'], ['button.aladin-zoom-out', 'Zoom out']].forEach(function (b) {
				var button = box.querySelector(b[0]);
				button.setAttribute('aria-label', b[1]);
				button.addEventListener('click', taken);
			});
			// Aladin's own on('positionChanged') comes ten times a second at most, and the
			// marks would lag behind the sky.
			box.addEventListener('AL:position.changed', refresh);
			box.addEventListener('AL:zoom.changed', function () { keepHeld(); refresh(); });
			aladin.on('stackChanged', refresh);
			var size = stage.clientWidth + ' ' + stage.clientHeight;
			aladin.on('resizeChanged', function () {
				// It also reports the size it starts with, and that must not end a flight.
				var now = stage.clientWidth + ' ' + stage.clientHeight;
				if (now === size) return;
				size = now;
				measureTitles();
				if (!framed) return refresh();
				stop();
				look(target().place, target().fov);
				refresh();
			});
			var before = { capture: true, passive: true };       // ahead of Aladin
			box.addEventListener('pointerdown', taken, before);
			box.addEventListener('wheel', function (e) {
				taken();
				var at = stage.getBoundingClientRect();
				hold(e.clientX - at.left, e.clientY - at.top);
			}, before);
			// Two fingers: the place between them follows them.
			box.addEventListener('touchstart', function (e) { if (e.touches.length === 2) hold.apply(null, between(e.touches)); }, before);
			box.addEventListener('touchmove', function (e) {
				if (!held || e.touches.length !== 2) return;
				var at = between(e.touches);
				held.x = at[0];
				held.y = at[1];
			}, before);
			box.addEventListener('touchend', function () { held = null; }, before);
			list.addEventListener('click', function (e) {
				var link = e.target.closest('a');
				if (link) take(e, pictures.find(function (p) { return p.link === link; }));
			});
			$('back').addEventListener('click', wholeSky);
			window.addEventListener('hashchange', function () {
				if (!aladin) return;
				var asked = fromAddress();
				if (asked) choose(asked);
				else if (chosen) wholeSky();
			});
			note.textContent = '';
			stage.classList.add('is-ready');
			update();
			if (fromAddress()) choose(fromAddress());
		} catch (error) {
			fail(error);
		}
	}());
}());
