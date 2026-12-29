# dustin-space — Image Ingest Tool

Local pipeline for adding new astrophotography images to the site. Runs on your machine, never exposed to the internet.

---

## What it does

When you submit an image, the server runs these steps in order:

1. **Read metadata** — extracts FITS/EXIF fields from the TIF (telescope, camera, RA/Dec, filter, exposure time). Auto-fills the form where possible. Requires `exiftool`.
2. **Plate-solve** — extracts a WCS solution (RA/Dec center, pixel scale, rotation) using a two-tier approach: first reads the XISF chosen in the form (PixInsight embeds its plate solution in the file's header), which must show the same frame as the JPG and the TIF, at any size but not cropped or turned; without one, falls back to the [astrometry.net](https://nova.astrometry.net) blind-solve API. Required for Simbad lookup, the sky grid and the Aladin FOV rectangle.
3. **Simbad lookup** — queries the Simbad astronomical database for non-stellar objects within the image field of view. Results become the annotation overlay on the detail page.
4. **Preview WebP** — converts the JPG to a 2400px-wide WebP at Q=82, saved to `src/assets/img/gallery/`. This is the hero image on the detail page and the OG image for sharing.
5. **Thumbnail WebP** — converts the JPG to a 600px-wide WebP at Q=80, saved to the same folder. Used in the gallery grid.
6. **DZI tile generation** — if a TIF is provided, `vips` slices it into a deep-zoom tile tree. These tiles power the OpenSeadragon zoomable viewer.
7. **R2 upload** — uploads the DZI tiles to the Cloudflare R2 bucket (`dustinspace`) using the S3-compatible API. Skipped if no TIF was provided.
8. **Sky map** — cuts the picture into tiles for the map on "Where This Light Comes From", matches the sky around it to its brightness, and uploads the tiles to R2. Needs a plate solution and a TIF; takes from ten seconds to two minutes. Runs for a new picture, and for a final new version of its main variant, the one the map shows. If it fails, the picture is published all the same: the map shows where it is, but doesn't zoom into it, and the log says how to add that later.
9. **images.json** — prepends a new entry to `src/_data/images.json`, and adds a line to `src/_data/skyTiles.json` for the sky map. The site rebuilds from this file.
10. **Git commit + push** — stages the new images and updated JSON, commits, and pushes to GitHub. Cloudflare Pages deploys the live site from `main` only; a push from another branch is reported as such.

Progress for every step streams live to the browser while the job runs.

---

## One-time setup

### 1. Install Node dependencies

```bash
cd ingest
npm install
```

### 2. Install required system tools

| Tool | Required | Install |
|---|---|---|
| `vips` | Yes — image conversion and DZI tiling | `sudo dnf install vips-tools` |
| `git` | Yes — commit and push after ingest | already installed |
| `uv` | For zooming into the picture on the sky map (runs `tools/sky_tiles.py`, and gets its Python packages itself) | `sudo dnf install uv` |
| `exiftool` | Optional — reads FITS metadata from TIF to auto-fill the form | `sudo dnf install perl-Image-ExifTool` |

Without `exiftool`, the form won't auto-fill from TIF metadata, but you can fill it manually.

### 3. Set R2 credentials

Open `ingest/config.json` (created automatically on first run) and fill in the three R2 fields:

```json
{
	"r2_account_id":        "FILL_IN_ACCOUNT_ID",
	"r2_access_key_id":     "FILL_IN_ACCESS_KEY_ID",
	"r2_secret_access_key": "FILL_IN_SECRET_ACCESS_KEY",
	"astrometry_api_key":   ""
}
```

`config.json` is gitignored — it never gets committed. All other settings (server port, astrometry API key) live there too.

**How to get the values:**

**Account ID**
Cloudflare dashboard → **R2** in the left nav → Account ID is shown in the right-hand sidebar.

**Access Key ID and Secret Access Key**
R2 dashboard → **Manage R2 API Tokens** (top-right of the R2 overview) → **Create API token** → set Permissions to **Object Read & Write**, scope to bucket **dustinspace** → **Create Token** → copy both values. The secret is only shown once.

**Astrometry API Key** (optional — only needed if you plate-solve without a companion XISF)
Go to [nova.astrometry.net](https://nova.astrometry.net) → log in → **My Profile** → copy your API key. Paste it into the `astrometry_api_key` field. Without it, the astrometry.net fallback is skipped and plate-solving relies entirely on companion XISF files.

The server prints a warning at startup if the R2 placeholders haven't been replaced yet. DZI uploads will fail until they are.

---

## Running the server

From the `ingest/` directory:

```bash
node server.js
```

Then open [http://localhost:3333](http://localhost:3333) in a browser.

The server checks for required tools at startup and prints a summary. If `vips` or `git` is missing it will warn you — those must be present before starting a job.

The server does not need to be restarted between jobs. Two jobs can run side by side; only their writing to `images.json` waits for each other. Don't start two for the same picture: their tiles would overwrite each other on R2.

---

## Submitting an image

### Required

| Field | Notes |
|---|---|
| **JPG file** | Your fully processed, exported JPEG. Used for the preview WebP, thumbnail WebP, and plate-solving. |
| **Slug** | URL-safe identifier, e.g. `horsehead-nebula`. Must be unique — the pipeline fails immediately if the slug already exists in `images.json`. Lowercase letters, numbers, and hyphens only. |
| **Title** | Display name, e.g. `Horsehead Nebula`. |
| **Distance** | In light-years: `2,400`, `161000`, `2.5 million`. Shown on the gallery card, and orders [When This Light Left](https://dustin.space/when-this-light-left/). Leave it empty for the Sun (tag `solar`, and no other tag). Nothing else nearer than a light-year can be added with the form. |
| **Date Finished** | The day you finished the picture; starts at today. Orders the gallery, home page and feed. |
| **Tags** | At least one subject tag (Galaxy, Emission Nebula, etc.). The first tag drives the badge color on the gallery card. |

### Optional but recommended

| Field | Notes |
|---|---|
| **Last Night of Exposures** | The evening the last night in the picture began. The page then shows "Acquired" with this date. Not filled from the TIF: a stacked file's time stamp is one frame's, in UTC, and sometimes wrong. |
| **TIF file** | Full-resolution master TIFF. Triggers DZI tile generation and R2 upload, enabling the deep-zoom viewer. Without it, the detail page shows only the static preview image. |
| **Catalog** | Human-readable catalog designation, e.g. `M 42` or `NGC 1499`. Displayed below the title on the gallery card. |
| **AstroBin ID** | The numeric ID from your AstroBin URL (e.g. `1234567`). Enables the "View on AstroBin" link and pulls the AstroBin thumbnail for the OG image. |
| **Description** | Markdown-supported text shown on the detail page. |
| **Acquisition data** | Telescope, camera, mount, guider, filters, frames, and minutes per filter. Shown in the detail page sidebar and used to compute total exposure time. |
| **Plate-solve** | Check to plate-solve. Tries companion XISF first (instant); falls back to astrometry.net blind-solve (requires `astrometry_api_key` in `config.json`). Produces RA/Dec, pixel scale, the sky grid over the deep zoom, and the Aladin FOV rectangle. Skipped for revisions, which keep the variant's; the page leaves the grid out where a revision is cropped differently. |
| **Simbad lookup** | Check to query Simbad for in-frame objects. Requires plate-solve to succeed first. Results populate the annotation overlay. |
| **Generate DZI + upload** | Check to generate and upload deep-zoom tiles. Requires a TIF file and R2 credentials filled in. |
| **Git push** | Check to commit and push to GitHub after the job completes. The live site is built from `main` only, so the project folder should be on `main`. |

### After publishing: words for "When This Light Left"

A new picture appears on that page by itself, with its distance and dates. For the two paragraphs under it, add an entry to `src/_data/lightLeft.json` by hand.

### The galaxies behind a picture

"What's behind it" is there for the pictures listed in `tools/behind.py`. To add one, give it an entry there, run `uv run tools/behind.py <slug> --dry-run --sheet <folder>`, look at the cutouts, and set its limits by what you can really see.

### Verifying success

The log panel in the browser shows the result of every step in real time. A successful run ends with a green **Done** message and a link to the new image's detail page on the live site (after Cloudflare Pages finishes deploying, usually under a minute).

If any required step fails, the pipeline stops and the error is shown in red. Images and JSON are not written until all preceding steps succeed, so a failed run leaves no partial state.

---

## Troubleshooting

**"Slug already exists"** — the slug you entered is already in `images.json`. Pick a different slug or check if the image was already ingested.

**"XISF uploaded but no usable plate solution"** — the message says why. The usual reasons: the file was saved from a copy that lost its solution (crops and exports can), so solve it again in PixInsight (Script > Astrometry > ImageSolver) and save; or the XISF and the JPG are cropped differently, so export both from the same picture. The pipeline then falls back to astrometry.net, if an API key is set.

**"Astrometry.net solve failed"** — the blind-solve API returned an error or timed out. Common causes: `astrometry_api_key` is missing or invalid in `config.json`, the image is too blurry/noisy for blind solving, or the astrometry.net service is temporarily down. The pipeline continues without WCS — Simbad lookup and the Aladin FOV rectangle will be skipped.

**"R2 upload failed" / S3 error** — check that the three R2 credential fields in `config.json` are correct and that the API token has Read & Write access to the `dustinspace` bucket.

**Server won't start / "vips not found"** — install `vips-tools` with `sudo dnf install vips-tools` and restart.

**Git push fails** — the server uses your local git credentials. Make sure you're authenticated (`gh auth status`) and that the branch the project folder is on (normally `main`) has an upstream set.
