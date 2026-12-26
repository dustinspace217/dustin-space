/**
 * light-left.js: runs the large year counter on "When This Light Left".
 *
 * The page is complete without this file: every picture has its date in the
 * text. The counter starts hidden and is shown here.
 *
 * Each .ll-stop carries data-left, the year its light left (negative before
 * year 0). While a picture passes, the counter holds that year. In the space
 * below it, the counter runs to the next picture's year by multiplying, not
 * adding, because the steps grow from centuries to millions of years.
 */
(function () {
	'use strict';
	var clock = document.getElementById('ll-clock');
	var stops = Array.prototype.slice.call(document.querySelectorAll('.ll-stop'));
	if (!clock || !stops.length || !window.LightLeft) return;

	var big = clock.querySelector('b'), small = clock.querySelector('span');
	var now = new Date().getFullYear();
	var ages = stops.map(function (s) { return now - Number(s.dataset.left); });
	clock.hidden = false;

	/** ageAt: how many years back the page is scrolled right now. */
	function ageAt() {
		// From the top of the page the counter runs from today to the first
		// picture's year, and is there once that picture is near the top.
		var first = stops[0].getBoundingClientRect().top;
		var start = first + window.scrollY;
		// At least 200 pixels of scrolling, also in a very tall window.
		var done = Math.min(window.innerHeight * 0.3, start - 200);
		if (first > done) return ages[0] * Math.max(0, (start - first) / (start - done));

		// The reading line: a picture counts once its top has passed it.
		// In a very tall window the line sits higher, or it would already be past
		// the first picture's text when the counter arrives there.
		var tall = stops[0].getBoundingClientRect().height - parseFloat(getComputedStyle(stops[0]).paddingBottom);
		var line = Math.min(window.innerHeight * 0.62, done + tall);
		var k = 0;
		while (k + 1 < stops.length && stops[k + 1].getBoundingClientRect().top + 60 <= line) k++;
		if (k === stops.length - 1) return ages[k];
		var gap  = parseFloat(getComputedStyle(stops[k]).paddingBottom);
		var from = stops[k].getBoundingClientRect().bottom - gap;
		var to   = stops[k + 1].getBoundingClientRect().top + 60;
		if (line <= from) return ages[k];
		return ages[k] * Math.pow(ages[k + 1] / ages[k], (line - from) / (to - from));
	}

	var queued = false;
	function draw() {
		queued = false;
		var text = window.LightLeft.clock(ageAt(), now);
		big.textContent = text[0];
		small.textContent = text[1];
	}
	// At most one redraw per screen refresh, however fast scroll events come.
	function queue() {
		if (queued) return;
		queued = true;
		requestAnimationFrame(draw);
	}
	window.addEventListener('scroll', queue, { passive: true });
	window.addEventListener('resize', queue);
	window.addEventListener('load', queue);   // lazy pictures and fonts can move things
	draw();
}());
