# Moon to scale, "How I take these", and three small repairs

## Status (updated 2026-12-26)
Phase: 3 of 3 (pull request)
Done: build; review by three Claude seats, Astra and Kimi; two fix rounds; every fix has a test seen to fail without it
Next: Dustin looks at the preview; the merge publishes
Blocked: nothing; the merge to main (which publishes) waits for Dustin

## Goal (Dustin, 2026-12-26, quoted)
- "Implement 4 today." (4 = a guide for people who do not own a telescope, following one image from a raw frame to the finished picture)
- "3 can go in as an OSD overlay, controlled with a button." (3 = the full Moon drawn to scale beside each object)
- "We should hide it if nothing has been imaged in 24 hours." (the Currently Imaging card)
- "can you get details on the other two?" (exposure data for M101 and Tarantula)
- "1 ... do the mockup." A private mockup outside this repo; gallery sort options wait for how he feels about it.

## Design
1. **Moon.** A Moon button in the OpenSeadragon toolbar, beside Objects. It adds one overlay: a picture of the full Moon, 0.518 degrees across (31.1 arcminutes, the mean), sized in viewport units from the variant's field width. Field width comes from the plate solution, else from `sky.fov_w`. It sits beside the picture (below it on an upright phone) and the view zooms out to show both, so it never covers the object and one rule serves every image (Whirlpool: the Moon is 2.5 picture widths). Dragging was planned and dropped at the scope check. The size sum is a pure function in wcs.js with tests.
2. **Guide.** `src/guides/how-i-take-these.md` in the existing guide layout, with five pictures made from the Veil files. Plain words, no process menus: that is the other guide's job.
3. **Card.** One pure function in now-imaging-logic.js says whether the newest frame is at most 24 h old; render() hides the section when it is not. Polling goes on, so the card returns by itself.
4. **Data.** M101: L 149x300 s, R 43x300 s, G 38x300 s, B 70x600 s, from the PixInsight stack records; the date becomes 2024-05-30, the end of capture (the old date, 2024-04-15, is before the first frame). Tarantula: L 3, R 2, G 3, B 3, Ha 3, OIII 4, SII 3 frames, 63 min in all, from the stack headers.

## Smallest candidates considered
- Moon: a line of text ("8 Moons wide"). Rejected: he asked for an overlay with a button.
- Guide: a text-only page. Rejected: the point is seeing one frame become the picture.

## Changed from the plan
- Dustin, after the first preview: "can we make it an overlay? Right now it shoves the image up. I'd kind of like a translucent, soft moon layered over the image." So the Moon lies over the middle of the view and the picture stays put; the view moves only when the Moon does not fit on the screen (Tarantula, Whirlpool, or a visitor zoomed in close).
- Dustin, on the guide: "Can we soften the prose, and make it sound more natural?" Rewritten in the register of the plainer gear page.
- The Veil's exposure table follows the final picture (PixInsight project "Veil 5", saved the day the final was exported): Ha 38, OIII 38, SII 43, L 7, R G B 3 each, all 300 s. The 120 s frames are not in it. A new optional field, `acquired`, holds the last night of capture, and pages show it as "Acquired"; `date` stays the finish date, so the gallery order does not change. Used for the Veil and M101 (29 May local time; finished 2 July 2024, from the final file).
- No dragging (scope check).
- Found on the way and fixed here, both older than this branch: a revision that failed to load left a blank viewer without a message, and reopening an image on a phone showed it at 155%.
- The zoom readout shows the target zoom, and the toolbar does not fade under keyboard focus: the Moon button made both visible.
- Links inside guide text are underlined; the guides index points beginners to the new guide.
- The home page's longest exposure is M101's now (almost 31 hours).
- The card also stays while someone has keyboard focus in it.
