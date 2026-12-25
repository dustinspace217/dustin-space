#!/usr/bin/env python3
"""Write src/aperture-synthesis/data/eht-m87-scans.json from the EHT's public M87* release.

Usage:  python3 tools/eht-scan-average.py <folder with the release's *_StokesI.csv files>

Input: github.com/eventhorizontelescope/2019-D01-01, folder csv/ (public domain, ODC-PDDL). Each
row is one 10-second visibility: time, station pair, (u,v) in wavelengths, amplitude, phase, sigma.

What it does, and what it leaves alone:
  - averages each telescope pair over one scan (a scan ends where a gap of more than 90 s begins),
    weighting by 1/sigma^2;
  - keeps the four nights and the two frequency bands apart. The two bands carry different
    telescope phases, so adding their complex numbers together would cancel part of the signal;
  - keeps the exact (u,v), instead of rounding it to a grid cell.
Nothing is modelled, flagged or corrected here.
"""
import csv, glob, json, math, os, re, sys

SCAN_GAP_HOURS = 90 / 3600


def read_rows(path):
    """One csv file -> list of (hour, station1, station2, u, v, re, im, weight)."""
    rows = []
    with open(path) as handle:
        for r in csv.reader(line for line in handle if not line.startswith("#")):
            hour, s1, s2 = float(r[0]), r[1], r[2]
            u, v, amp, phase, sigma = (float(x) for x in r[3:8])
            rad = math.radians(phase)
            rows.append((hour, s1, s2, u, v, amp * math.cos(rad), amp * math.sin(rad), 1 / sigma ** 2))
    return sorted(rows)


def split_scans(rows):
    """Cut time-sorted rows into scans wherever the clock jumps by more than SCAN_GAP_HOURS."""
    scans, last = [], None
    for r in rows:
        if last is None or r[0] - last > SCAN_GAP_HOURS:
            scans.append([])
        scans[-1].append(r)
        last = r[0]
    return scans


def average(scan):
    """One scan -> {(s1, s2): (u, v, re, im, sigma)}, inverse-variance weighted."""
    sums = {}
    for _, s1, s2, u, v, re_, im_, w in scan:
        b = sums.setdefault((s1, s2), [0.0] * 5)
        for i, x in enumerate((u, v, re_, im_)):
            b[i] += w * x
        b[4] += w
    return {k: tuple(x / b[4] for x in b[:4]) + (1 / math.sqrt(b[4]),) for k, b in sums.items()}


def main():
    files = sorted(glob.glob(os.path.join(sys.argv[1], "*_StokesI.csv")))
    if len(files) != 8:
        raise SystemExit(f"expected 8 csv files (4 nights x 2 bands), found {len(files)}")
    stations, nights, vis, scan_id, total = [], [], [], 0, 0
    for path in files:
        night, band = re.search(r"_2017_(\d{3})_(hi|lo)_", path).groups()
        if night not in nights:
            nights.append(night)
        rows = read_rows(path)
        total += len(rows)
        for scan in split_scans(rows):
            for (s1, s2), (u, v, re_, im_, sg) in average(scan).items():
                for s in (s1, s2):
                    if s not in stations:
                        stations.append(s)
                vis.append([scan_id, nights.index(night), 0 if band == "lo" else 1, stations.index(s1), stations.index(s2),
                    round(u / 1e9, 4), round(v / 1e9, 4), round(re_, 5), round(im_, 5), round(sg, 5)])
            scan_id += 1
    out = {"source": "EHT 2017 M87*, public release 2019-D01-01 (ODC-PDDL), Stokes I, scan-averaged",
        "stations": stations, "nights": nights, "nScans": scan_id, "nVisibilities": total,
        "fields": ["scan", "night", "band", "s1", "s2", "u_Glambda", "v_Glambda", "re_Jy", "im_Jy", "sigma_Jy"], "vis": vis}
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(here, "src", "aperture-synthesis", "data", "eht-m87-scans.json")
    with open(path, "w") as handle:
        json.dump(out, handle, separators=(",", ":"))
    print(f"{total} visibilities -> {len(vis)} scan averages in {scan_id} scans, stations {stations}, {os.path.getsize(path)} bytes")


if __name__ == "__main__":
    main()
