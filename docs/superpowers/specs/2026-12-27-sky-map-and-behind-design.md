# Two additions: the sky map, and what is behind M101

## Status (updated 2026-12-28)
Phase: follow-up on Dustin's first look
Done: both live since #248, two extras since #249; deeper zoom, brightness matching, light-years, names that don't overlap, marks at their true size since #250; the ingest tool makes the sky tiles of a new picture itself since #251
Next: "What's behind it" for four more pictures, and the Moon on the middle of the picture (branch moon-and-galaxies)
Blocked: a first publish through the ingest tool needs R2 keys in ingest/config.json (Dustin)

Follow-up (his words: "allow fullres zooming on the map", "blend the background into the map better ... without ruining the picture", "say lightyears instead of years", "two annotation labels overlap"):
- The pictures did go down to full detail, but Aladin zooms to the middle of the view: the wheel over a mark ended on empty sky, where the map stopped at one degree. Now zooming keeps the place under the pointer or the fingers, and without a picture the limit is the finest detail of the survey.
- Blending changes only the survey: near a picture it gets the brightness of that picture's sky (gamma and brightness in skyTiles.json, measured by tools/sky_tiles.py). No pixel of a picture changes. Tried and dropped: a glow around the picture (looks smeared). Fading the outer tenth of the picture was built as a second preview; he looked at both: "B looks worse. Go with A."
- "Light-years" is the distance the light has traveled. Space grew meanwhile: the farthest quasar is 24 billion light-years away today. The text says "has traveled".
- Names of objects take the first free of eight places around their mark, the largest object first; one without room waits for a closer view. In M101 two of eleven wait on a desktop, seven on a phone.
- Marks on the whole sky (his question: "Are these images sized on the galactic map to how much area the FOV actually covers? If not, can we do so?"): a ring of 30 pixels with the picture in it at its true size, angle and side, from two points on its edges. The Veil is 16 pixels wide on a desktop, the Whirlpool less than one: it is drawn with two.
- Keeping the place under the pointer: first a move towards it on the sky, then by the pixels that are missing, undone if it gets worse. The pixels alone leapt up to 135 degrees near the edge of the oval and near the poles (seen in the browser).

Changed after the scope audit and while building:
- No sky_tiles_url in images.json and no change to the ingest tool: src/_data/skyTiles.json lists the deep zooms that have tiles, with their depth.
- Cut: the "Show the farthest" button, outlines for pictures without tiles, the link in each picture's Sky Position panel. The button and the link were offered when #248 was ready, and built on Dustin's "add the left out items" (2026-12-27, #249).
- Own flight after all: Aladin's zoomToFoV runs at 20 frames a second and does most of the zoom in the last tenth of the time (read in its source).
- Prior art for the tiles: Python reproject and CDS Hipsgen make HiPS too; reproject writes no WebP (searched its source), and PNG with transparency would be several times larger. The trial script already did the job, so it was finished.
- Marked are 590 galaxies and 47 quasars: only what can be made out by eye (brightness limit; the quasars were looked at one by one).

Goal (quoted, 2026-12-27 05:45): "3 is the one that excites me most, but with the ability to zoom in to my picture. 1 is also really cool. Do them both"
- 3 was offered as: "All your pictures on one sky map: each sits where it belongs in the sky, and you click to open it."
- 1 was offered as: "a button on M101 that marks distant galaxies and how long their light has traveled ... I'd check each one before labeling it."

## A. Sky map: "Where This Light Comes From" (/where-this-light-comes-from/)
Sister page of "When This Light Left". One interactive sky (Aladin Lite, already on the site and self-hosted). Wide view: the Milky Way with a marker for each of the 12 published pictures. Choosing one flies there, and the picture itself lies in the sky at its place and scale. Zooming on goes down to its full resolution without a break.

Parts
1. Sky tiles: tools/sky_tiles.py turns the published deep zoom of a picture into HiPS tiles (WebP, transparent outside the picture), one set per picture, on R2 beside the deep zooms: tiles.dustin.space/sky/<name>/. Source is the deep zoom, so the map shows exactly the published picture. Depth: the first HiPS order at least as fine as the picture.
2. src/_data/skyTiles.json: the deep zooms that have tiles. Each version of a picture has its own deep zoom, so an old picture can't show up. A picture without tiles gets its mark only.
3. Page: works as a list of links without JavaScript or WebGL. With it, the links fly the map. /where-this-light-comes-from/#<slug> opens at that picture. Link from the gallery page. On arrival a card links to the picture's own page.
4. src/assets/js/sky-map.js (page) and sky-map-logic.js (pure: flight path, which layers to load, which labels fit; tested in Node).

Decisions
- One tile set per picture, not one for all: in a combined set the viewer asks for the deepest order everywhere and falls back three orders where it is missing (measured), which looks blurred.
- Layers are added only near a picture and removed again (each one takes graphics memory on a phone).
- Backgrounds: far out the Milky Way from NASA's Deep Star Maps 2020, tiles of our own (tools/sky_background.py); close in the DSS survey from CDS, asked for only when someone goes closer. First it was Mellinger's panorama from CDS: CDS was slow on the day, the map opened black, and its licence was not clear for this use.
- Reduced motion: no flight, a jump.

Rejected: the 2400 pixel preview laid on the sky (blurs at once when zoomed, which is the part he asked for); a click that opens the deep zoom instead (a break).

## B. "What's behind it" button on M101
A fourth toggle in the picture's viewer. Rings mark galaxies and quasars behind M101 whose distance is measured; the label says how far the light has traveled. A caption explains the signs and gives the counts.

Data: src/_data/behind.json, made by tools/behind.py and checked in.

More pictures (2026-12-28, his words: "the galaxy button doesn't exist on other images. Can you add it there as well?"): Andromeda (99 galaxies, 2 quasars), the Hidden Galaxy (18), the Veil (10) and Orion (7).
- M101 lies where surveys took spectra of nearly everything. Elsewhere many distances are estimates from color and brightness (2MASS Photometric Redshift catalog: uncertain by 0.015 in redshift, about 0.2 billion light-years). Those say "about" and get one digit; below redshift 0.02 they are left out. "Show the farthest" goes to the farthest measured one, and says so where an estimate is farther.
- Andromeda's 78 measured galaxies are mostly by-catch of a star cluster survey (Caldwell et al. 2009). NED lists their method as not stated, but their errors are those of spectra.
- Without a button, after looking at cutouts: Pleiades (43 candidates, nearly all noise to the eye), Whirlpool (two), Flaming Star (five among the knots of the nebula), and Tarantula, Omega, Rosette and NGC 6914 (none).
- Positions and redshifts from NED; for M101 spectroscopic only. Star positions from Gaia DR3 to correct the lens distortion (0.1 arcsec afterwards; the published plate solution is up to 28 pixels off at the edges).
- Only objects that the picture shows: a source detected within 1.6 arcsec (Veil: 2.4). A random place has one that close in 0.2% (M101) to 1.1% (Hidden Galaxy).
- Left out: "galaxies" with z > 1 (three in M101, doubtful), and whatever is too faint to be made out by eye.
- Light travel time from the redshift with H0 = 67.7, Om = 0.31, flat.

Tied to one picture: the entry names the deep zoom it was made for, and the button appears only for that one.

Not doing: clicking single objects, names of the galaxies, sound, tours.

## Checks
- Node tests for the logic modules and the data; a browser test per feature; real pictures compared with the sky survey.
- Reviews: scope audit before the build; full review of each pull request.
