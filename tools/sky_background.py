# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "scipy", "pillow", "astropy", "astropy-healpix", "mocpy", "openexr"]
# ///
"""
sky_background.py: makes the Milky Way behind the sky map
(/where-this-light-comes-from/) and uploads it.

    uv run tools/sky_background.py <starmap_2020_16k.exr> <milkyway_2020_16k.exr> --out <folder> [--upload]

Source: NASA's "Deep Star Maps 2020", 1.7 billion stars plotted from the
Hipparcos-2, Tycho-2 and Gaia DR2 catalogues. The second file is the same sky
without the bright stars. Take both at the same size: the smaller files are
brighter. NASA's pictures are free to use
with a credit, which the page has. https://svs.gsfc.nasa.gov/4851

Our own copy, because this is the first thing visitors see. The surveys at CDS
in Strasbourg, which the map uses close up, were slow on the day it was built,
and the map opened black.
"""
import argparse
import concurrent.futures as cf
from pathlib import Path

import numpy as np
import OpenEXR
from astropy.coordinates import ICRS
from astropy_healpix import HEALPix
from scipy.ndimage import gaussian_filter, map_coordinates

from sky_tiles import TILE, WITHIN, WORKERS, coarser_tiles, describe, save, upload

# A new look needs a new name, here and in sky-map.js: Cloudflare and browsers keep
# the old tiles and would mix the two.
NAME = 'milky-way-soft'
ORDER = 3                # 52 arcseconds per pixel: fine enough until the close-up survey takes over
# How strongly faint light is raised, and how much of the color stays. By eye, from
# six versions: bright enough to show the dust lanes, dark enough for the pictures.
STRETCH = 1500
COLOR = 0.7
# The glow of the stars too faint to see one by one, laid under them at this
# strength. The map draws single points of a tile, and between the stars those are
# black: without the glow the Milky Way comes out half as bright as it is.
GLOW = 0.85
QUALITY = 62             # of 100: the grain of a million stars compresses badly, and this is only the background


def stretch(light):
    """Turns the map's linear light (0 to 1) into display values."""
    brightness = light.mean(-1, keepdims=True)
    raised = np.arcsinh(brightness * STRETCH) / np.arcsinh(STRETCH)
    color = light / np.maximum(brightness, 1e-7) * raised
    return np.clip(raised + (color - raised) * COLOR, 0, 1) * 255


def glow_of(light, block=8):
    """The glow, from the map without bright stars: those would be smeared into streaks. Averaged over 0.2 degrees, stretched."""
    height, width = light.shape[:2]
    small = np.stack([light[y:y + block].astype(np.float32).reshape(block, width // block, block, 3).mean((0, 2))
                      for y in range(0, height, block)])
    small = np.stack([gaussian_filter(small[..., c], 1.2, mode=('nearest', 'wrap')) for c in range(3)], -1)
    return stretch(small) * GLOW


def main():
    options = argparse.ArgumentParser(description='The Milky Way behind the sky map.')
    options.add_argument('stars', type=Path)
    options.add_argument('milkyway', type=Path)
    options.add_argument('--out', type=Path, required=True)
    options.add_argument('--upload', action='store_true')
    args = options.parse_args()
    folder = args.out / NAME
    if not (folder / 'properties').exists():          # written last, so it stands for a finished set
        light = OpenEXR.File(str(args.stars)).channels()['RGB'].pixels
        height, width = light.shape[:2]
        glow = glow_of(OpenEXR.File(str(args.milkyway)).channels()['RGB'].pixels)
        coarse = width / glow.shape[1]
        pixels = HEALPix(nside=2 ** ORDER * TILE, order='nested', frame=ICRS())

        def make(number):
            lon, lat = pixels.healpix_to_lonlat(number * TILE * TILE + WITHIN)
            # Right ascension 0 is in the middle of the map and grows to the left; north is up.
            x = (0.5 - lon.deg / 360) % 1 * width - 0.5
            y = (0.5 - lat.deg / 180) * height - 0.5
            rgba = np.full((TILE, TILE, 4), 255, np.uint8)
            rows = slice(max(0, int(y.min()) - 2), int(y.max()) + 4)
            part = light[rows].astype(np.float32)
            color = np.stack([map_coordinates(part[..., c], [y - rows.start, x], order=1, mode='grid-wrap') for c in range(3)], -1)
            under = np.stack([map_coordinates(glow[..., c], [(y + .5) / coarse - .5, (x + .5) / coarse - .5], order=1, mode='grid-wrap') for c in range(3)], -1)
            rgba[..., :3] = np.maximum(stretch(color), under).round()
            save(folder, ORDER, number, rgba, QUALITY)

        numbers = list(range(12 * 4 ** ORDER))
        with cf.ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(make, numbers))
        coarser_tiles(numbers, ORDER, folder, QUALITY)
        describe(folder, NAME, ORDER, numbers, (266.4, -28.9),
                 ('NASA/Goddard Space Flight Center Scientific Visualization Studio; Gaia DR2: ESA/Gaia/DPAC', 'https://svs.gsfc.nasa.gov/4851'))
    files = [p for p in folder.rglob('*') if p.is_file()]
    print(f'{NAME}: {len(files)} files, {sum(p.stat().st_size for p in files) / 1e6:.1f} MB', flush=True)
    if args.upload:
        upload(folder, NAME)


if __name__ == '__main__':
    main()
