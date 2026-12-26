---
title: "How I Take These"
date: 2026-12-26
summary: "How one of my pictures goes from a single raw frame to the finished image, explained for people who don't own a telescope."
---

People sometimes ask how these pictures are made. This is the whole process, from the first exposure to the finished image, with the Veil Nebula as the example.

<figure class="guide-figure">
<img src="/assets/img/gallery/veil-nebula-preview-1200.webp" alt="The finished Veil Nebula image: red and steel-blue filaments across a field of stars" width="1200" height="794">
<figcaption>The finished picture of the Veil Nebula.</figcaption>
</figure>

The Veil is what remains of a star that exploded about 10,000 years ago. It has since spread across so much of the sky that this picture is about seven full Moons wide, yet it's far too faint to see with the naked eye. My telescope is a small one, with a lens 70 mm (2.8 inches) across, so I make up the difference with many hours of exposure.

## 1. Taking the frames

As the Earth rotates, the stars drift across the sky, and in a long exposure that motion would turn them into streaks. The telescope therefore rides on a motorized mount that follows the sky, while a second, smaller camera watches the stars and corrects any drift along the way. Between them, they hold steady enough for me to leave the shutter open for five minutes at a time.

Here is one of those five-minute frames, just as the camera recorded it:

<figure class="guide-figure">
<img src="/assets/img/guides/veil-one-frame-as-recorded.webp" alt="An almost completely black frame with a few faint dots" width="1600" height="1069" loading="lazy">
<figcaption>A single five-minute exposure from August 1, 2024, with no adjustments.</figcaption>
</figure>

## 2. Brightening

The nebula is in that frame, but its light occupies only the darkest sliver of the range the camera can record, so on a screen it's indistinguishable from black. Expanding that sliver to fill the visible range brings the nebula out. Astrophotographers call this stretching.

<figure class="guide-figure">
<img src="/assets/img/guides/veil-one-frame-brightened.webp" alt="The same frame brightened: the nebula's arcs are visible in gray, upside down" width="1600" height="1069" loading="lazy">
<figcaption>The same frame after stretching. It's upside down because of the way the telescope was oriented at that hour, which the software corrects later.</figcaption>
</figure>

## 3. Stacking

Stretching a single frame brings out its grain along with the nebula. That grain is random, so it falls differently in every frame, while the nebula stays where it is. When I line up many frames on their stars and average them, the grain largely evens out and the nebula remains, including parts too faint to pick out in any one exposure.

<div class="guide-pair">
<figure class="guide-figure">
<img src="/assets/img/guides/veil-closeup-one-frame.webp" alt="Close-up of one frame: filaments seen through heavy grain" width="1200" height="800" loading="lazy">
<figcaption>One frame, five minutes.</figcaption>
</figure>
<figure class="guide-figure">
<img src="/assets/img/guides/veil-closeup-38-frames.webp" alt="The same close-up from 38 averaged frames: smooth, with a faint patch of cloud now clear at the right" width="1200" height="800" loading="lazy">
<figcaption>38 frames averaged, three hours and ten minutes in total.</figcaption>
</figure>
</div>

Both close-ups are stretched by the same amount. The faint patch of cloud on the right is hard to make out in the first and easy to see in the second.

## 4. Filters

My camera is monochrome: it records how much light arrives, but not what color it is. The color comes from filters placed in front of it. For a nebula like this one I rely mainly on three, each of which passes the light of a single gas and blocks nearly everything else, including most light pollution.

<div class="guide-trio">
<figure class="guide-figure">
<img src="/assets/img/guides/veil-hydrogen.webp" alt="The nebula in hydrogen light: bright arcs with soft clouds between and around them" width="900" height="601" loading="lazy">
<figcaption>Hydrogen</figcaption>
</figure>
<figure class="guide-figure">
<img src="/assets/img/guides/veil-oxygen.webp" alt="The nebula in oxygen light: mostly thin, sharp threads" width="900" height="601" loading="lazy">
<figcaption>Oxygen</figcaption>
</figure>
<figure class="guide-figure">
<img src="/assets/img/guides/veil-sulfur.webp" alt="The nebula in sulfur light, softer and patchier" width="900" height="601" loading="lazy">
<figcaption>Sulfur</figcaption>
</figure>
</div>

At first glance the three look alike, but each traces a different part of the nebula. The oxygen is mostly fine, sharp threads, while the hydrogen also fills in the soft clouds around them. I take a smaller set of frames through ordinary color filters as well, so that the stars keep their natural colors.

## 5. Combining and processing

To combine the three, I assign each gas a color. Here hydrogen is red, sulfur is a slightly different red, and oxygen is a steel blue. The reds are true to life, since both gases really do glow red. The blue is cooler than in most versions of the Veil, simply because I prefer it that way.

Most of what follows is a matter of balance. The hardest part of this image was drawing out the faint red dust in the background without washing out the blue or overexposing the brighter filaments.

<figure class="guide-figure">
<img src="/assets/img/gallery/veil-nebula-preview-1200.webp" alt="The finished Veil Nebula image again, now in color" width="1200" height="794" loading="lazy">
<figcaption>The finished picture, made from a little over 11 hours of exposures taken on seven nights in July and August 2024. You can <a href="/gallery/veil-nebula/">see it full size in the gallery</a>.</figcaption>
</figure>

## Is this what it really looks like?

The structure and the light are real, but no one would see the Veil this way in person, even from close by. The gas is spread so thinly that it would be too dim for our eyes. The brightness, and the exact shade of each color, are choices I make while processing.

For the technical version, my [basic PixInsight workflow](/guides/basic-workflow/) goes through the processing step by step.
