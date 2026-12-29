# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "scipy", "pillow", "astropy", "astropy-healpix", "mocpy", "sep-pjw"]
# ///
"""
behind.py: finds the distant galaxies and quasars that a picture shows, and
writes src/_data/behind.json for the "What's behind it" button.

    uv run tools/behind.py                 all pictures in PICTURES
    uv run tools/behind.py orion-nebula    only this one; the others stay

1. Finds every point of light in the published deep zoom.
2. Corrects the plate solution with the positions of thousands of Gaia stars. In
   M101 the lens bends the picture by up to 30 pixels at its edges; afterwards
   half of the stars are within 0.1 pixel of where they should be.
3. Asks NED, NASA's database of galaxies, for everything in the frame that has a
   redshift, and whether that was measured or is an estimate.
4. Keeps what the picture shows: a point of light at that place, bright enough to
   be made out by eye. It prints how many random places have one that close.

The answers of NED and Gaia are kept in --cache, so that a second run is quick.
--sheet <folder> writes a picture of cutouts of all that was found.
Another picture needs its own look at that sheet first: the limits in PICTURES
were chosen that way (M101 on 2026-12-27, the others on 2026-12-28).
"""
import argparse
import csv
import hashlib
import io
import json
import math
import urllib.parse
from pathlib import Path

import numpy as np
import sep
from PIL import Image, ImageDraw
from scipy.ndimage import uniform_filter
from scipy.spatial import cKDTree

from sky_tiles import ROOT, fetch, full_picture, plate_solution

# For each picture:
#   name      as in "Behind M101 this picture shows ..."
#   years     from 2016.0, the date of Gaia's positions, to the date of the picture
#   stars     the faintest Gaia stars to compare with, in magnitudes; fewer in wide or crowded pictures
#   near      arcseconds between the catalogue position and the point of light
#   faintest  brightness above the background, of 255; fainter ones can't be made out by eye
#   not_seen  redshifts of those that turned out not to be there, looked at one by one
#   flags     only for M101, which has plenty: nothing but NED's surest measurements, and no estimates
#   looks     what the farthest measured one looks like. Look again if that one changes.
PICTURES = {
    # The farthest quasar here (SDSS, z = 4.2) is fainter than `faintest` but clearly there.
    'm101-pinwheel-galaxy': dict(name='M101', years=8.4, stars=18.5, near=1.6, faintest=22, not_seen={1.818},
                                 looks='faint orange-red speck', flags=('SLS', 'S1L')),
    # Two quasars that are not there for the eye: redshifts 1.230 and 1.774.
    'andromeda-galaxy': dict(name='Andromeda', years=8.1, stars=17, near=1.6, faintest=22, not_seen={1.23, 1.774}, looks='faint blue speck'),
    'hidden-galaxy': dict(name='the Hidden Galaxy', years=10.5, stars=17, near=1.6, faintest=27, not_seen=set(), looks='bright oval'),
    # Left out: 0.283, in the bright nebula and probably a part of it, and 0.293, hardly there.
    'orion-nebula': dict(name='the Orion Nebula', years=8.1, stars=17, near=1.6, faintest=22, not_seen={0.283, 0.293}, looks='small golden smudge'),
    'veil-nebula': dict(name='the Veil Nebula', years=9.2, stars=14.5, near=2.4, faintest=35, not_seen=set(), looks='faint smudge'),
}
# Looked at and left out (2026-12-28): in the Pleiades nearly all 43 candidates are noise to the eye. In the
# Flaming Star five of 157 known galaxies have a light in their place, among the knots of the nebula. In the
# Tarantula, Omega and Rosette Nebula and NGC 6914 no galaxy with a distance can be seen.
# The Whirlpool's small picture shows two, IC 4278 and one at redshift 0.184.
# "Galaxies" beyond redshift 1 would have to be quasars: doubtful, left out.
GALAXY_LIMIT = 1.0
MOST_STARS = 200_000


def ask(service, query, cache):
    """The rows a TAP service (a database that speaks SQL over the web) returns for a query."""
    path = cache / f'{hashlib.sha256(query.encode()).hexdigest()[:16]}.csv'
    if not path.exists():
        form = urllib.parse.urlencode({'REQUEST': 'doQuery', 'LANG': 'ADQL', 'FORMAT': 'csv', 'QUERY': query})
        text = fetch(f'{service}?{form}').decode()
        if text.lstrip().startswith('<'):          # errors come as XML, with status 200
            raise SystemExit(f'{service} refused: {text[:600]}')
        path.write_text(text)
    return list(csv.DictReader(io.StringIO(path.read_text())))


def gaia(ra, dec, radius, faintest, cache):
    """The Gaia stars in a circle (degrees), as arrays of ra, dec, pmra, pmdec and mag. From VizieR's mirror at Harvard."""
    path = cache / f'gaia-{ra:.4f}-{dec:.4f}-{radius:.2f}-{faintest}.tsv'
    if not path.exists():
        path.write_bytes(fetch('https://vizier.cfa.harvard.edu/viz-bin/asu-tsv?' + urllib.parse.urlencode({
            '-source': 'I/355/gaiadr3', '-c': f'{ra:.4f} {dec:+.4f}', '-c.rd': f'{radius:.3f}', '-out.max': MOST_STARS,
            '-out': 'RA_ICRS,DE_ICRS,pmRA,pmDE,Gmag', 'Gmag': f'<{faintest}'})))
    rows = []
    for line in path.read_text().splitlines():
        try:
            rows.append([float(v) for v in line.split('\t')])
        except ValueError:                 # the lines above the table, and stars without a measured motion
            pass
    if not 300 < len(rows) < MOST_STARS:
        raise SystemExit(f'{len(rows)} Gaia stars: too few to compare with, or cut off')
    return dict(zip(('ra', 'dec', 'pmra', 'pmdec', 'mag'), np.array(rows).T))


def measured(row, flags):
    """Whether NED's redshift was measured in a spectrum. If not, it is estimated from color and brightness."""
    flag = row['zflag']
    if flags:
        return flag in flags
    # The first letter: S from a spectrum, P from brightness in several colors, U not stated. A U with an error
    # below 0.001 can only be from a spectrum, because estimates are uncertain by 0.015 (Bilicki et al. 2014).
    # In Andromeda most of them are from Caldwell et al. 2009.
    return (flag[:1] == 'S' and not flag.endswith('?')) or (flag[:1] == 'U' and 0 < float(row['zunc'] or 0) < 0.001)


def travel_time(z, hubble=67.7, matter=0.31, steps=4000):
    """How long light with redshift z has been on its way, in billions of years. Flat universe, Planck values."""
    h = z / steps
    f = lambda x: 1 / ((1 + x) * math.sqrt(matter * (1 + x) ** 3 + 1 - matter))
    return 977.8 / hubble * h * (f(0) / 2 + f(z) / 2 + sum(f(k * h) for k in range(1, steps)))


def lens_correction(solution, lights, stars, width, height, years):
    """Returns a function that turns sky positions into exact pixels, from matching stars with points of light."""
    ra = stars['ra'] + stars['pmra'] * years / 3.6e6 / np.cos(np.radians(stars['dec']))
    dec = stars['dec'] + stars['pmdec'] * years / 3.6e6
    x, y = solution.all_world2pix(ra, dec, 0)
    tree = cKDTree(np.c_[lights['x'], lights['y']])

    def terms(x, y, order):
        u, v = (np.asarray(x) - width / 2) / 3000, (np.asarray(y) - height / 2) / 3000
        return np.stack([u ** p * v ** (q - p) for q in range(order + 1) for p in range(q + 1)], 1)

    # First roughly: in each part of the picture, the shift that most pairs of a
    # bright star and a bright light within 40 pixels have in common.
    usable = (stars['mag'] > 10) & (stars['mag'] < 16.5)
    framed = usable & (x > 0) & (x < width) & (y > 0) & (y < height)
    bright = lights[np.argsort(-lights['flux'])[:max(4500, int(1.3 * framed.sum()))]]
    bright_tree = cKDTree(np.c_[bright['x'], bright['y']])
    centers, shifts = [], []
    for cx in np.linspace(500, width - 500, 7):
        for cy in np.linspace(450, height - 450, 5):
            here = np.where(usable & (abs(x - cx) < 620) & (abs(y - cy) < 560))[0]
            pairs = np.array([(bright['x'][k] - x[s], bright['y'][k] - y[s])
                              for s in here for k in bright_tree.query_ball_point([x[s], y[s]], 40)])
            counts, ex, ey = np.histogram2d(pairs[:, 0], pairs[:, 1], bins=40, range=[[-40, 40]] * 2)
            peak = np.unravel_index(uniform_filter(counts, 2).argmax(), counts.shape)
            centers.append((cx, cy))
            shifts.append((ex[peak[0]], ey[peak[1]]))
    centers = np.array(centers)
    fit, order = np.linalg.lstsq(terms(*centers.T, 3), np.array(shifts), rcond=None)[0], 3
    # Then exactly, from all stars, each round with a closer match.
    for reach in (6, 3, 2, 1.5, 1.5):
        px, py = (np.c_[x, y] + terms(x, y, order) @ fit).T
        inside = (px > 10) & (px < width - 10) & (py > 10) & (py < height - 10) & (stars['mag'] > 11)
        distance, light = tree.query(np.c_[px[inside], py[inside]])
        near = distance < reach
        star, light = np.where(inside)[0][near], light[near]
        order = 5
        fit = np.linalg.lstsq(terms(x[star], y[star], order),
                              np.c_[lights['x'][light] - x[star], lights['y'][light] - y[star]], rcond=None)[0]
    print(f'{near.sum()} of {inside.sum()} stars matched, half of them within {np.median(distance[near]):.2f} pixels')

    def to_pixels(ra, dec):
        x, y = solution.all_world2pix(ra, dec, 0)
        return (np.c_[x, y] + terms(x, y, order) @ fit).T
    return to_pixels


def look(slug, cache, sheet):
    """Finds what one picture shows. Returns its entry for behind.json."""
    rule = PICTURES[slug]
    variants = next(p for p in json.loads((ROOT / 'src/_data/images.json').read_text()) if p['slug'] == slug)['variants']
    variant = next((v for v in variants if v.get('primary')), variants[0])
    picture = full_picture(variant['dzi_url'])
    height, width = picture.shape[:2]
    solution = plate_solution(variant['wcs'], width)
    pixel = 3600 * math.sqrt(abs(np.linalg.det(solution.wcs.cd)))      # arcseconds

    light = picture.mean(2).astype(np.float32).copy(order='C')
    sky = sep.Background(light, bw=64, bh=64)
    sep.set_extract_pixstack(5_000_000)
    lights = sep.extract(light - sky.back(), 4, err=sky.globalrms, minarea=5)

    ra, dec = map(float, solution.all_pix2world(width / 2, height / 2, 0))
    stars = gaia(ra, dec, math.hypot(width, height) / 2 * pixel / 3600 + .05, rule['stars'], cache)
    to_pixels = lens_correction(solution, lights, stars, width, height, rule['years'])

    # z > 0.004, about 55 million light-years: beyond every galaxy that a picture here is of.
    # In many circles: NED gives up on one question for the whole frame.
    known, step = {}, 3600 / pixel
    across, down = max(6, math.ceil(width / step / .45)), max(4, math.ceil(height / step / .45))
    radius = math.hypot(width / across, height / down) / 2 / step + 0.01
    for a in range(across):
        for b in range(down):
            r, d = map(float, solution.all_pix2world((a + .5) * width / across, (b + .5) * height / down, 0))
            for row in ask('https://ned.ipac.caltech.edu/tap/sync', 'SELECT prefname,prefphytype,ra,dec,z,zunc,zflag FROM NEDTAP.objdir WHERE '
                           f"CONTAINS(POINT('J2000',ra,dec),CIRCLE('J2000',{r:.5f},{d:.5f},{radius:.4f}))=1 AND z>0.004", cache):
                if row['prefphytype'] in ('G', 'QSO'):
                    known[row['prefname']] = row
    known = list(known.values())
    x, y = to_pixels([float(r['ra']) for r in known], [float(r['dec']) for r in known])
    tree = cKDTree(np.c_[lights['x'], lights['y']])
    distance, nearest = tree.query(np.c_[x, y])

    found, shown = {'galaxies': [], 'quasars': []}, []
    for row, px, py, away, k in zip(known, x, y, distance * pixel, nearest):
        z, quasar, sure = float(row['z']), row['prefphytype'] == 'QSO', measured(row, rule.get('flags'))
        if away > rule['near'] or not (0 < px < width and 0 < py < height) or round(z, 3) in rule['not_seen']:
            continue
        # Estimates only for galaxies, because for quasars they are often far off, and not for the
        # nearest, where the uncertainty is as large as the distance.
        if not sure and (quasar or rule.get('flags') or z < 0.02):
            continue
        if not quasar and (z > GALAXY_LIMIT or lights['peak'][k] < rule['faintest']):
            continue
        spot = [round(float(lights['x'][k] + .5) / width, 5), round(float(lights['y'][k] + .5) / height, 5), round(travel_time(z), 2)]
        found['quasars' if quasar else 'galaxies'].append(spot + ([] if sure else [1]))      # 1: an estimate
        shown.append((row, float(lights['x'][k]), float(lights['y'][k]), float(lights['peak'][k]), sure))
    # How many would be there by chance: the same places, moved by 25 arcseconds.
    inside = (x > 0) & (x < width) & (y > 0) & (y < height)
    chance = np.mean([(tree.query(np.c_[x[inside] + a, y[inside] + b])[0] * pixel < rule['near']).mean()
                      for a, b in np.array([(1, 0), (-1, 0), (0, 1), (0, -1)]) * 25 / pixel])
    print(f"{slug}: {len(found['galaxies'])} galaxies ({sum(len(o) == 4 for o in found['galaxies'])} estimated), {len(found['quasars'])} quasars "
          f'of {inside.sum()} known; a random place has a light that close in {chance:.1%}')
    if sheet:
        cutouts(picture, shown, pixel, sheet / f'{slug}.png')
    return {'name': rule['name'], 'farthestLooks': rule['looks'], 'picture': variant['dzi_url'].rsplit('/', 1)[1],
            **{k: sorted(v, key=lambda o: -o[2]) for k, v in found.items()}}


def cutouts(picture, shown, pixel, path):
    """Writes a picture of every object found, 56 arcseconds wide each, to look at them one by one."""
    half, across = max(12, round(28 / pixel)), 12
    padded = np.pad(picture, ((half, half), (half, half), (0, 0)))
    page = Image.new('RGB', (across * 125, math.ceil(len(shown) / across) * 143))
    draw = ImageDraw.Draw(page)
    for n, (row, x, y, peak, sure) in enumerate(sorted(shown, key=lambda s: -float(s[0]['z']))):
        part = padded[round(y):round(y) + 2 * half, round(x):round(x) + 2 * half].astype(float)
        part = np.clip((part - np.percentile(part, 5)) * 1.6 + 20, 0, 255).astype(np.uint8)
        left, top = n % across * 125, n // across * 143
        page.paste(Image.fromarray(part).resize((123, 123), Image.LANCZOS), (left, top))
        draw.text((left + 2, top + 126), f"{row['prefphytype'][0]} z{float(row['z']):.3f}{'' if sure else '?'} {peak:.0f}", fill='white')
    page.save(path)


def main():
    options = argparse.ArgumentParser(description='The galaxies and quasars behind the pictures.')
    options.add_argument('slug', nargs='*', choices=[[], *PICTURES], help='only these pictures')
    options.add_argument('--cache', type=Path, default=Path('/tmp/claude/behind'))
    options.add_argument('--sheet', type=Path, help='a folder for pictures of what was found')
    options.add_argument('--dry-run', action='store_true', help="don't write behind.json")
    given = options.parse_args()
    given.cache.mkdir(parents=True, exist_ok=True)
    if given.sheet:
        given.sheet.mkdir(parents=True, exist_ok=True)
    path = ROOT / 'src/_data/behind.json'
    entries = json.loads(path.read_text())
    for slug in given.slug or PICTURES:
        entries[slug] = look(slug, given.cache, given.sheet)
    if not given.dry_run:
        text = json.dumps(entries, separators=(',', ':'), ensure_ascii=False)
        path.write_text(text.replace('],[', '],\n[').replace('"galaxies"', '\n"galaxies"').replace('"quasars"', '\n"quasars"').replace(']},"', ']},\n"') + '\n')


if __name__ == '__main__':
    main()
