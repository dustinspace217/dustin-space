# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "scipy", "pillow", "astropy", "astropy-healpix", "mocpy", "sep-pjw"]
# ///
"""
behind.py: finds the galaxies and quasars behind M101 that the picture shows,
and writes src/_data/behind.json for the "What's behind it" button.

    uv run tools/behind.py

1. Finds every point of light in the published deep zoom.
2. Corrects the plate solution with the positions of about 3,800 Gaia stars. The
   lens bends the picture by up to 30 pixels at its edges; afterwards half of the
   stars are within 0.1 pixel (0.12 arcseconds) of where they should be.
3. Asks NED, NASA's database of galaxies, for everything in the frame whose
   redshift was measured with a spectrograph.
4. Keeps what the picture shows: a point of light within 1.6 arcseconds, bright
   enough to be made out by eye. Of random places, 1 in 500 has one that close.

The answers of NED and Gaia are kept in --cache, so that a second run is quick.
Another picture needs its own look first: the limits below were chosen by
looking at cutouts of this one (2026-12-27).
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
from scipy.ndimage import uniform_filter
from scipy.spatial import cKDTree

from sky_tiles import ROOT, fetch, full_picture, plate_solution

SLUG = 'm101-pinwheel-galaxy'
NEAR = 1.6               # arcseconds between the catalogue position and the point of light
FAINTEST = 22            # brightness above the background, of 255; fainter ones can't be made out by eye
# Quasars were looked at one by one. This is the one that can't be made out; the
# farthest (SDSS, z = 4.2) is fainter than FAINTEST but clearly there, and orange-red.
NOT_SEEN = {1.818}
# "Galaxies" beyond redshift 1 would have to be quasars: three, doubtful, left out.
GALAXY_LIMIT = 1.0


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


def travel_time(z, hubble=67.7, matter=0.31, steps=4000):
    """How long light with redshift z has been on its way, in billions of years. Flat universe, Planck values."""
    h = z / steps
    f = lambda x: 1 / ((1 + x) * math.sqrt(matter * (1 + x) ** 3 + 1 - matter))
    return 977.8 / hubble * h * (f(0) / 2 + f(z) / 2 + sum(f(k * h) for k in range(1, steps)))


def lens_correction(solution, lights, stars, width, height):
    """Returns a function that turns sky positions into exact pixels, from matching stars with points of light."""
    # Gaia's positions are for 2016.0; the picture was taken in the middle of 2024.
    ra = stars['ra'] + stars['pmra'] * 8.4 / 3.6e6 / np.cos(np.radians(stars['dec']))
    dec = stars['dec'] + stars['pmdec'] * 8.4 / 3.6e6
    x, y = solution.all_world2pix(ra, dec, 0)
    tree = cKDTree(np.c_[lights['x'], lights['y']])

    def terms(x, y, order):
        u, v = (np.asarray(x) - width / 2) / 3000, (np.asarray(y) - height / 2) / 3000
        return np.stack([u ** p * v ** (q - p) for q in range(order + 1) for p in range(q + 1)], 1)

    # First roughly: in each part of the picture, the shift that most pairs of a
    # bright star and a bright light within 40 pixels have in common.
    bright = lights[np.argsort(-lights['flux'])[:4500]]
    bright_tree = cKDTree(np.c_[bright['x'], bright['y']])
    usable = (stars['mag'] > 10) & (stars['mag'] < 16.5)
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


def main():
    options = argparse.ArgumentParser(description='Galaxies and quasars behind M101.')
    options.add_argument('--cache', type=Path, default=Path('/tmp/claude/behind'))
    cache = options.parse_args().cache
    cache.mkdir(parents=True, exist_ok=True)
    variant = next(p for p in json.loads((ROOT / 'src/_data/images.json').read_text()) if p['slug'] == SLUG)['variants'][0]
    picture = full_picture(variant['dzi_url'])
    height, width = picture.shape[:2]
    solution = plate_solution(variant['wcs'], width)
    pixel = 3600 * math.sqrt(abs(np.linalg.det(solution.wcs.cd)))      # arcseconds

    light = picture.mean(2).astype(np.float32).copy(order='C')
    sky = sep.Background(light, bw=64, bh=64)
    sep.set_extract_pixstack(3_000_000)
    lights = sep.extract(light - sky.back(), 4, err=sky.globalrms, minarea=5)

    ra, dec = map(float, solution.all_pix2world(width / 2, height / 2, 0))
    rows = ask('https://irsa.ipac.caltech.edu/TAP/sync', 'SELECT ra,dec,pmra,pmdec,phot_g_mean_mag AS mag FROM gaia_dr3_source WHERE '
               f"phot_g_mean_mag<18.5 AND pmra IS NOT NULL AND 1=CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',{ra:.4f},{dec:.4f},1.5))", cache)
    stars = {k: np.array([float(r[k]) for r in rows]) for k in ('ra', 'dec', 'pmra', 'pmdec', 'mag')}
    to_pixels = lens_correction(solution, lights, stars, width, height)

    # z > 0.004, about 55 million light-years: beyond M101 (21 million) and its companions.
    # In 24 circles: NED gives up on one question for the whole frame.
    known, (across, down), step = {}, (6, 4), 3600 / pixel
    radius = math.hypot(width / across, height / down) / 2 / step + 0.01
    for a in range(across):
        for b in range(down):
            r, d = map(float, solution.all_pix2world((a + .5) * width / across, (b + .5) * height / down, 0))
            for row in ask('https://ned.ipac.caltech.edu/tap/sync', 'SELECT prefname,prefphytype,ra,dec,z,zflag FROM NEDTAP.objdir WHERE '
                           f"CONTAINS(POINT('J2000',ra,dec),CIRCLE('J2000',{r:.5f},{d:.5f},{radius:.4f}))=1 AND z>0.004", cache):
                # SLS and S1L: from a spectrum, of several lines or of one.
                if row['prefphytype'] in ('G', 'QSO') and row['zflag'] in ('SLS', 'S1L'):
                    known[row['prefname']] = row
    known = list(known.values())
    x, y = to_pixels([float(r['ra']) for r in known], [float(r['dec']) for r in known])
    distance, nearest = cKDTree(np.c_[lights['x'], lights['y']]).query(np.c_[x, y])

    found = {'galaxies': [], 'quasars': []}
    for row, px, py, away, k in zip(known, x, y, distance * pixel, nearest):
        z, quasar = float(row['z']), row['prefphytype'] == 'QSO'
        if away > NEAR or not (0 < px < width and 0 < py < height):
            continue
        if (round(z, 3) in NOT_SEEN) if quasar else (z > GALAXY_LIMIT or lights['peak'][k] < FAINTEST):
            continue
        found['quasars' if quasar else 'galaxies'].append(
            [round(float(lights['x'][k] + .5) / width, 5), round(float(lights['y'][k] + .5) / height, 5), round(travel_time(z), 2)])
    # farthestLooks: for the eye, because it is faint. Look again if the farthest one changes.
    result = {'name': 'M101', 'farthestLooks': 'faint orange-red speck', 'picture': variant['dzi_url'].rsplit('/', 1)[1], **{k: sorted(v, key=lambda o: -o[2]) for k, v in found.items()}}
    text = json.dumps({SLUG: result}, separators=(',', ':')).replace('],[', '],\n[').replace('"galaxies"', '\n"galaxies"').replace('"quasars"', '\n"quasars"')
    (ROOT / 'src/_data/behind.json').write_text(text + '\n')
    print(f"{len(found['galaxies'])} galaxies, {len(found['quasars'])} quasars; the farthest {result['quasars'][0][2]} billion years")


if __name__ == '__main__':
    main()
