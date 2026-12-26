---
title: "How I Take These"
date: 2026-12-26
summary: "How one of my pictures goes from a single raw frame to the finished image, explained for people who don't own a telescope."
---

People sometimes ask how these pictures are made, so here's the process, using the Veil Nebula as the example.

<figure class="guide-figure">
<img src="/assets/img/gallery/veil-nebula-preview-1200.webp" alt="The finished Veil Nebula image: red and steel-blue filaments across a field of stars" width="1200" height="794">
<figcaption>The finished picture of the Veil Nebula.</figcaption>
</figure>

The Veil is the remains of a star that exploded about 10,000 years ago. It takes up a lot of sky, and this picture is about seven full Moons wide, but it's much too faint to see with your eyes alone. I photographed it with a small one, with a 70 mm (2.8 inch) lens. For something this faint, the total exposure time matters more than the size of the telescope.

## 1. Taking the frames

The sky appears to turn because the Earth is turning, so the telescope sits on a motorized mount that turns with it. A second, smaller camera watches the stars and corrects the mount when it drifts. That keeps everything lined up well enough to leave the shutter open for five minutes at a time.

This is one of those five-minute frames, the way the camera saved it:

<figure class="guide-figure">
<img src="/assets/img/guides/veil-one-frame-as-recorded.webp" alt="An almost completely black frame with a few faint dots" width="1600" height="1069" loading="lazy">
<figcaption>A single five-minute exposure from August 1, 2024, with no adjustments.</figcaption>
</figure>

## 2. Brightening

The frame looks black because the nebula only takes up the darkest part of the range the camera can record. If I brighten that part, the nebula shows up. This is usually called stretching.

<figure class="guide-figure">
<img src="/assets/img/guides/veil-one-frame-brightened.webp" alt="The same frame brightened: the nebula's arcs are visible in gray, upside down" width="1600" height="1069" loading="lazy">
<figcaption>The same frame after stretching. It's upside down because of the way the telescope was pointing at that hour. The software turns it around later.</figcaption>
</figure>

## 3. Stacking

A single frame has a lot of grain, which is random and different in every frame. To reduce it, I take many frames of the same thing, line them up on the stars, and average them. The grain gets weaker with each frame I add, and the faint parts of the nebula become easier to see.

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

Both of these are brightened the same way. There's a faint patch of cloud on the right side that is hard to make out in the first one and easy to see in the second.

## 4. Filters

The camera is monochrome, so it only records brightness. To get color, I shoot through filters. For a nebula like this I mostly use three, and each one lets through the light of a single gas and blocks nearly everything else. That also blocks most light pollution.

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

The three look similar at first, but the oxygen is mostly thin threads and the hydrogen has more soft cloud around it. I also take a small number of frames through ordinary color filters, so the stars come out in their natural colors.

## 5. Combining and processing

Each gas gets its own color, and then I combine them. Here the hydrogen is red, the sulfur is a slightly different red, and the oxygen is a steel blue. Hydrogen and sulfur really do glow red. The blue is a bit cooler than most versions of the Veil you'll see, because I liked it that way.

Most of the remaining work is balance. The hard part with this one was bringing out the faint red dust in the background without washing out the blue or overexposing the brighter areas.

<figure class="guide-figure">
<img src="/assets/img/gallery/veil-nebula-preview-1200.webp" alt="The finished Veil Nebula image again, now in color" width="1200" height="794" loading="lazy">
<figcaption>The finished picture uses a little over 11 hours of exposures, taken over seven nights in July and August 2024. You can <a href="/gallery/veil-nebula/">see it full size in the gallery</a>.</figcaption>
</figure>

## Is this what it really looks like?

The shapes and the light are real, but you wouldn't see it like this in person, even up close. The gas is too thin and dim for our eyes. The brightness and the exact colors are choices I make while processing.

If you'd like the technical side, my [basic PixInsight workflow](/guides/basic-workflow/) goes through the processing step by step.
