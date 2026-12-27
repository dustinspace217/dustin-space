# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "scipy", "pillow", "astropy", "astropy-healpix", "mocpy"]
# ///
"""
sky_tiles.py: cuts a published picture into tiles for the sky map
(/where-this-light-comes-from/), and uploads them.

    uv run tools/sky_tiles.py <slug> [<slug> ...] --out <folder>            make
    uv run tools/sky_tiles.py <slug> [<slug> ...] --out <folder> --upload   make, upload, check
    uv run tools/sky_tiles.py --variant <file> --out <folder>               a picture not yet in images.json

The ingest tool calls the last form for each new picture (ingest/lib/skyMap.js) and
uploads the tiles itself. The others are for doing it again by hand.

The map shows the whole sky as a HiPS: the sphere is divided into 12 diamonds,
each of them into four again and again ("orders"), and every diamond is one
512 x 512 tile. IVOA standard: https://www.ivoa.net/documents/HiPS/

Source: the deep-zoom tiles that the site already serves, so the map shows
exactly the published picture. They are put together again, and for each pixel of
a sky tile the plate solution in images.json says where it is in the picture.
It leaves out how the lens bends the picture: near the edges a star can be up to
half an arcminute off its place, a third of a percent of M101's width.

The tiles are named after the deep zoom they were made from. A picture that is
replaced gets a new deep zoom, so it can never show up here with its old pixels.
After an upload, add the printed line to src/_data/skyTiles.json. Its gamma and
brightness are for the survey behind the picture (survey_tone).

--upload needs `wrangler login` (https://developers.cloudflare.com/workers/wrangler/).
"""
import argparse
import concurrent.futures as cf
import http.client
import io
import json
import math
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path

import astropy.units as u
import numpy as np
from astropy.coordinates import ICRS
from astropy.wcs import WCS
from astropy_healpix import HEALPix
from mocpy import MOC
from PIL import Image
from scipy.ndimage import map_coordinates

Image.MAX_IMAGE_PIXELS = None          # our own pictures: 88 megapixels is fine
ROOT = Path(__file__).resolve().parent.parent
TILE = 512                             # pixels on each side of a sky tile
TILES_URL = 'https://tiles.dustin.space'
BUCKET = 'dustinspace'
WORKERS = 10
GAMMA = 1.4                            # of the survey where there is no picture; the same as in sky-map.js


def fetch(url, tries=4):
    """The bytes behind an address. Tries again, because one missing tile would leave a hole."""
    for n in range(tries):
        try:
            request = urllib.request.Request(url, headers={'User-Agent': 'sky-tiles'})
            return urllib.request.urlopen(request, timeout=30).read()
        except (OSError, http.client.HTTPException):       # the second: a reply that was cut off
            if n == tries - 1:
                raise


def full_picture(dzi_url, coarser=0):
    """
    Puts the picture together from the finest level of its deep zoom, or from one that is
    `coarser` times halved. Returns a height x width x 3 array.
    """
    xml = fetch(dzi_url).decode()
    size = {k: re.search(k + r'="([^"]+)"', xml)[1] for k in ('Width', 'Height', 'TileSize', 'Overlap', 'Format')}
    width, height, step, overlap = (int(size[k]) for k in ('Width', 'Height', 'TileSize', 'Overlap'))
    level = math.ceil(math.log2(max(width, height))) - coarser
    width, height = math.ceil(width / 2 ** coarser), math.ceil(height / 2 ** coarser)
    picture = np.zeros((height, width, 3), np.uint8)

    def place(cell):
        column, row = cell
        url = f"{dzi_url.removesuffix('.dzi')}_files/{level}/{column}_{row}.{size['Format']}"
        tile = np.asarray(Image.open(io.BytesIO(fetch(url))).convert('RGB'))
        # Every tile but the first in its row or column starts with pixels of its neighbour.
        x, y = column * step - (overlap if column else 0), row * step - (overlap if row else 0)
        picture[y:y + tile.shape[0], x:x + tile.shape[1]] = tile

    cells = [(c, r) for c in range(math.ceil(width / step)) for r in range(math.ceil(height / step))]
    with cf.ThreadPoolExecutor(16) as pool:
        list(pool.map(place, cells))
    return picture


def plate_solution(wcs, width):
    """The plate solution from images.json, for the picture at `width` pixels (it was solved on a smaller copy)."""
    k = width / wcs['img_w']
    solution = WCS(naxis=2)
    solution.wcs.ctype = ['RA---TAN', 'DEC--TAN']
    solution.wcs.crval = [wcs['ra_deg'], wcs['dec_deg']]
    # The centre of the first pixel is 1, its edge 0.5: only distances from the edge scale.
    solution.wcs.crpix = [(wcs['crpix1'] - .5) * k + .5, (wcs['crpix2'] - .5) * k + .5]
    solution.wcs.cd = np.array([[wcs['cd11'], wcs['cd12']], [wcs['cd21'], wcs['cd22']]]) / k
    return solution


def sky_level(pixels, part=50):
    """How bright the sky between the stars is, 0 to 1: a percentile of the medians of small blocks. Pixels: rows x columns x 3."""
    rows, columns = pixels.shape[0] // 5, pixels.shape[1] // 5
    blocks = pixels[:rows * 5, :columns * 5].reshape(rows, 5, columns, 5, 3).transpose(0, 2, 1, 3, 4).reshape(rows, columns, 25, 3)
    return np.percentile(np.median(blocks, 2).mean(-1), part) / 255


def survey_tone(variant):
    """
    What makes the sky of the survey as bright as that of the picture, so that the
    picture doesn't lie on it like a cut-out: the gamma and the brightness for the
    survey in Aladin, which adds the brightness first. Receives a variant from
    images.json.
    """
    picture = full_picture(variant['dzi_url'], coarser=2)
    height, width = picture.shape[:2]
    around = min(width, height) // 3
    solution = plate_solution(variant['wcs'], width)
    solution.wcs.crpix = solution.wcs.crpix + around
    header = dict(solution.to_header())
    header.update(NAXIS=2, NAXIS1=width + 2 * around, NAXIS2=height + 2 * around)
    query = urllib.parse.urlencode({'hips': 'CDS/P/DSS2/color', 'wcs': json.dumps(header), 'format': 'png'})
    # It counts rows from below, but the frame around the picture is the same either way.
    survey = np.asarray(Image.open(io.BytesIO(fetch(f'https://alasky.cds.unistra.fr/hips-image-services/hips2fits?{query}'))).convert('RGB'))
    frame = [survey[:around], survey[-around:], survey[:, :around], survey[:, -around:]]
    there = np.mean([sky_level(side) for side in frame])
    # In the picture its outer eighth, and there the darker places: a nebula at the edge is not the sky.
    rim = min(width, height) // 8
    here = np.mean([sky_level(side, 20) for side in (picture[:rim], picture[-rim:], picture[:, :rim], picture[:, -rim:])])
    if here > there ** GAMMA:
        return GAMMA, round(here ** (1 / GAMMA) - there, 3)
    return round(min(2.6, max(GAMMA, math.log(max(here, .02)) / math.log(there))), 2), 0


def spread(n):
    """0b1011 becomes 0b1000101: HEALPix numbers its cells by weaving the bits of row and column."""
    out = np.zeros_like(n, np.int64)
    for bit in range(9):               # 512 = 2 ** 9
        out |= ((n.astype(np.int64) >> bit) & 1) << (2 * bit)
    return out


# The number of each pixel within its tile. Which bit belongs to rows and which to
# columns was measured against tiles of the DSS survey (correlation 0.89, any
# other of the eight ways below 0.1).
_column, _row = np.meshgrid(np.arange(TILE), np.arange(TILE))
WITHIN = spread(_row) + 2 * spread(_column)


def tile_path(folder, order, number):
    return folder / f'Norder{order}' / f'Dir{number // 10000 * 10000}' / f'Npix{number}.webp'


def save(folder, order, number, rgba, quality=88):
    path = tile_path(folder, order, number)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, 'RGBA').save(path, quality=quality, method=4)


def finest_order(solution):
    """The first order whose pixels are no larger than those of the picture."""
    pixel = math.sqrt(abs(np.linalg.det(solution.wcs.cd)))
    return next(o for o in range(3, 14) if math.degrees(math.sqrt(math.pi / 3)) / 2 ** o / TILE <= pixel)


def finest_tiles(picture, solution, order, folder):
    """Makes the tiles of the finest order. Returns their numbers."""
    height, width = picture.shape[:2]
    cells = HEALPix(nside=2 ** order, order='nested', frame=ICRS())
    pixels = HEALPix(nside=2 ** order * TILE, order='nested', frame=ICRS())
    # Every tile that a grid of points on the picture touches, and their neighbours.
    x, y = np.meshgrid(np.linspace(0, width - 1, 120), np.linspace(0, height - 1, 120))
    ra, dec = solution.all_pix2world(x.ravel(), y.ravel(), 0)
    numbers = np.unique(cells.lonlat_to_healpix(ra * u.deg, dec * u.deg))
    numbers = np.unique(np.concatenate([numbers, cells.neighbours(numbers).ravel()]))

    def make(number):
        lon, lat = pixels.healpix_to_lonlat(int(number) * TILE * TILE + WITHIN)
        x, y = solution.all_world2pix(lon.deg, lat.deg, 0)
        inside = (x >= -.5) & (x <= width - .5) & (y >= -.5) & (y <= height - .5)
        if not inside.any():
            return None
        left, top = int(max(0, x[inside].min() - 3)), int(max(0, y[inside].min() - 3))
        part = picture[top:int(y[inside].max()) + 4, left:int(x[inside].max()) + 4].astype(np.float32)
        rgba = np.zeros((TILE, TILE, 4), np.uint8)
        for c in range(3):
            rgba[..., c][inside] = map_coordinates(part[..., c], [y[inside] - top, x[inside] - left], order=1, mode='nearest').round()
        rgba[..., 3][inside] = 255
        save(folder, order, int(number), rgba)
        return int(number)

    with cf.ThreadPoolExecutor(WORKERS) as pool:
        return [n for n in pool.map(make, numbers[numbers >= 0]) if n is not None]


def coarser_tiles(numbers, order, folder, quality=88):
    """Makes the tiles of the order above from four each, down to order 0. Transparent pixels don't darken the edge."""
    for o in range(order - 1, -1, -1):
        def make(parent, below=o + 1):
            total = np.zeros((TILE, TILE, 4), np.float32)
            for child in range(4 * parent, 4 * parent + 4):
                path = tile_path(folder, below, child)
                if not path.exists():
                    continue
                tile = np.asarray(Image.open(path).convert('RGBA')).astype(np.float32)
                alpha = tile[..., 3:] / 255
                small = np.concatenate([tile[..., :3] * alpha, alpha], 2).reshape(256, 2, 256, 2, 4).mean((1, 3))
                row, column = (child & 1) * 256, (child >> 1 & 1) * 256
                total[row:row + 256, column:column + 256] = small
            alpha = total[..., 3:]
            colour = np.where(alpha > 0, total[..., :3] / np.maximum(alpha, 1e-6), 0)
            save(folder, o, parent, np.concatenate([colour, alpha * 255], 2).round().clip(0, 255).astype(np.uint8), quality)
        numbers = sorted({n // 4 for n in numbers})
        with cf.ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(make, numbers))


def describe(folder, name, order, numbers, center, owner=('Dustin K.', 'https://dustin.space/')):
    """Writes the two files that tell a viewer what there is: `properties`, and `Moc.fits`, the covered part of the sky."""
    lines = {
        'creator_did': f'ivo://dustin.space/P/{name}', 'obs_title': name, 'obs_copyright': owner[0],
        'obs_copyright_url': owner[1], 'dataproduct_type': 'image', 'dataproduct_subtype': 'color',
        'hips_version': '1.4', 'hips_status': 'public master unclonable', 'hips_frame': 'equatorial',
        'hips_order': order, 'hips_order_min': 0, 'hips_tile_width': TILE, 'hips_tile_format': 'webp',
        'hips_initial_ra': center[0], 'hips_initial_dec': center[1],
    }
    # A viewer starts by asking for all twelve tiles of order 0 and the overview of
    # order 3, covered or not. Empty ones spare it a dozen errors.
    for number in range(12):
        if not tile_path(folder, 0, number).exists():
            save(folder, 0, number, np.zeros((TILE, TILE, 4), np.uint8))
    overview = Image.new('RGBA', (27 * 64, 29 * 64))
    for number in range(768):
        if tile_path(folder, 3, number).exists():
            overview.paste(Image.open(tile_path(folder, 3, number)).resize((64, 64)), (number % 27 * 64, number // 27 * 64))
    overview.save(folder / 'Norder3' / 'Allsky.webp', quality=88)
    covered = MOC.from_healpix_cells(np.array(numbers, np.uint64), np.full(len(numbers), order, np.uint8), max_depth=order)
    covered.save(folder / 'Moc.fits', format='fits', overwrite=True)
    (folder / 'properties').write_text(''.join(f'{k:<20} = {v}\n' for k, v in lines.items()))


def upload(folder, name):
    """Puts all files on R2 (`properties` last, so nobody finds half a set), then asks for each one. Exits on a gap."""
    types = {'.webp': 'image/webp', '.fits': 'application/fits', '': 'text/plain'}
    files = sorted((p for p in folder.rglob('*') if p.is_file()), key=lambda p: (p.name == 'properties', str(p)))

    def put(path):
        key = f'sky/{name}/{path.relative_to(folder)}'
        command = ['wrangler', 'r2', 'object', 'put', f'{BUCKET}/{key}', '--remote', '--file', str(path),
                   '--content-type', types[path.suffix]]
        for _ in range(3):
            done = subprocess.run(command, capture_output=True, text=True, timeout=90)
            if done.returncode == 0:
                break
        try:
            return None if len(fetch(f'{TILES_URL}/{key}')) == path.stat().st_size else key
        except OSError:
            return key

    with cf.ThreadPoolExecutor(WORKERS) as pool:
        missing = [k for k in pool.map(put, files[:-1]) if k]
    if missing or put(files[-1]):
        sys.exit(f'{name}: {len(missing)} files missing on R2, for example {missing[:3]}. Run it again.')
    print(f'{name}: {len(files)} files uploaded and checked')


def main():
    options = argparse.ArgumentParser(description='Sky-map tiles from published pictures.')
    options.add_argument('slugs', nargs='*')
    options.add_argument('--variant', type=Path, help='a JSON file with the dzi_url (file:// too) and the wcs of one picture')
    options.add_argument('--out', type=Path, required=True)
    options.add_argument('--upload', action='store_true')
    args = options.parse_args()
    pictures = {p['slug']: p for p in json.loads((ROOT / 'src/_data/images.json').read_text())}
    variants = [next((v for v in pictures[slug]['variants'] if v.get('primary')), pictures[slug]['variants'][0]) for slug in args.slugs]
    if args.variant:
        variants.append(json.loads(args.variant.read_text()))
    if not variants:
        options.error('name a picture, or a file with --variant')
    for variant in variants:
        name = urllib.parse.unquote(variant['dzi_url'].rsplit('/', 1)[1]).removesuffix('.dzi')
        if re.fullmatch(r'milky-way(-soft|-glow|-2020)?', name):
            sys.exit(f'The name "{name}" belongs to the background of the map (sky_background.py), so these tiles would overwrite it.')
        folder = args.out / name
        if not (folder / 'properties').exists():      # written last, so it stands for a finished set
            picture = full_picture(variant['dzi_url'])
            solution = plate_solution(variant['wcs'], picture.shape[1])
            order = finest_order(solution)
            numbers = finest_tiles(picture, solution, order, folder)
            coarser_tiles(numbers, order, folder)
            describe(folder, name, order, numbers, (variant['wcs']['ra_deg'], variant['wcs']['dec_deg']))
        files = [p for p in folder.rglob('*') if p.is_file()]
        print(f'{name}: {len(files)} files, {sum(p.stat().st_size for p in files) / 1e6:.1f} MB', flush=True)
        if args.upload:
            upload(folder, name)
        order = int(re.search(r'hips_order += (\d+)', (folder / 'properties').read_text())[1])
        try:
            gamma, brightness = survey_tone(variant)
        except (OSError, http.client.HTTPException) as problem:
            gamma, brightness = GAMMA, 0
            print(f'note: the sky survey in Strasbourg does not answer ({problem}), so the sky around the picture keeps its usual brightness')
        line = json.dumps({'order': order, 'gamma': gamma, 'brightness': brightness})
        print(f'for src/_data/skyTiles.json:  "{name}": {line}')


if __name__ == '__main__':
    main()
