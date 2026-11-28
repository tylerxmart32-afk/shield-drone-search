"""Fit the demo's timing model to the ArduCopter SITL flight logs.

Reads every uas-*.waypoints / uas-*-track.csv pair under this folder (the 80 m proof flights and the
40 m and 120 m calibration flights) and fits:
  - leg time:  length / cruise speed + a fixed overhead per leg (slowing for the corner and settling).
               The logs fix that overhead but cannot split it into acceleration and pause, so it stays one number.
  - takeoff:   linear in altitude
  - landing:   linear in altitude (time from arriving back over the launch point to disarm)
Writes timing.json next to this file.

Usage: python calibrate.py
"""
import csv
import json
import math
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
SETS = {80: HERE, 40: HERE / 'calibration/alt40', 120: HERE / 'calibration/alt120'}


def dist_m(a, b):
    lat0 = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111320, (a[1] - b[1]) * 111320 * math.cos(lat0))


def leg_time(L, v, overhead):
    return np.asarray(L, dtype=float) / v + overhead


legs, takeoffs, returns, flights = [], [], [], []
for alt, folder in sorted(SETS.items()):
    for wp_file in sorted(folder.glob('uas-*.waypoints')):
        rows = [l.split('\t') for l in wp_file.read_text().splitlines()[1:] if l.strip()]
        items = {int(r[0]): (int(r[3]), float(r[8]), float(r[9])) for r in rows}
        nav = [s for s, (cmd, _, _) in items.items() if cmd == 16 and s >= 2]
        rtl = max(items)
        with open(folder / (wp_file.stem + '-track.csv')) as f:
            track = [(float(r['sim_time_s']), int(r['mission_seq'])) for r in csv.DictReader(f)]
        t0, t_end = track[0][0], track[-1][0]

        def first(seq):
            return next(t for t, s in track if s >= seq)

        # item 2 sits over the launch point, so the pattern starts when the autopilot moves on to item 3
        takeoffs.append((alt, first(3) - t0))
        for k in nav[1:]:
            legs.append((dist_m(items[k - 1][1:], items[k][1:]), first(k + 1) - first(k), alt))
        back = dist_m(items[nav[-1]][1:], items[nav[0]][1:])
        returns.append((alt, back, t_end - first(rtl)))
        flights.append({'alt': alt, 'name': wp_file.stem, 'pattern_s': first(rtl) - first(3), 'door_s': t_end - t0,
                        'legs': [dist_m(items[k - 1][1:], items[k][1:]) for k in nav[1:]], 'back_m': back})

L = np.array([l[0] for l in legs])
T = np.array([l[1] for l in legs])

# least squares line through (leg length, leg time): slope = 1 / cruise speed, intercept = overhead
slope, overhead = np.polyfit(L, T, 1)
v, overhead = round(float(1 / slope), 2), round(float(overhead), 2)
rmse = float(np.sqrt(np.mean((T - leg_time(L, v, overhead)) ** 2)))

alts = np.array([t[0] for t in takeoffs], dtype=float)
to = np.array([t[1] for t in takeoffs])
to_slope, to_base = np.polyfit(alts, to, 1)

r_alt = np.array([r[0] for r in returns], dtype=float)
land = np.array([r[2] for r in returns]) - leg_time([r[1] for r in returns], v, overhead)
land_slope, land_base = np.polyfit(r_alt, land, 1)

model = {
    'cruise_mps': v, 'leg_overhead_s': overhead,
    'takeoff_base_s': round(float(to_base), 1), 'takeoff_s_per_m': round(float(to_slope), 3),
    'landing_base_s': round(float(land_base), 1), 'landing_s_per_m': round(float(land_slope), 3),
}


def predict(fl):
    m = model
    pattern = float(np.sum(leg_time(fl['legs'], v, overhead)))
    takeoff = m['takeoff_base_s'] + m['takeoff_s_per_m'] * fl['alt']
    ret = float(leg_time([fl['back_m']], v, overhead)[0]) + m['landing_base_s'] + m['landing_s_per_m'] * fl['alt']
    return pattern, takeoff + pattern + ret


print(f'{len(legs)} legs from {len(flights)} flights (lengths {L.min():.0f} to {L.max():.0f} m)')
print(f'leg model: cruise {v} m/s plus {overhead} s per leg; leg-time RMSE {rmse:.2f} s')
print(f'takeoff: {model["takeoff_base_s"]} s + {model["takeoff_s_per_m"]} s per m of altitude')
print(f'landing: {model["landing_base_s"]} s + {model["landing_s_per_m"]} s per m of altitude')
print()
print('flight            pattern measured / model     takeoff-to-landing measured / model')
worst_p = worst_d = 0.0
for fl in flights:
    p, d = predict(fl)
    ep, ed = (p - fl['pattern_s']) / fl['pattern_s'] * 100, (d - fl['door_s']) / fl['door_s'] * 100
    worst_p, worst_d = max(worst_p, abs(ep)), max(worst_d, abs(ed))
    print(f'{fl["alt"]:>4} m {fl["name"]}   {fl["pattern_s"]:6.0f} s / {p:6.0f} s ({ep:+.1f}%)      {fl["door_s"]:6.0f} s / {d:6.0f} s ({ed:+.1f}%)')
print(f'\nworst error: pattern {worst_p:.1f}%, takeoff-to-landing {worst_d:.1f}%')

model['fit'] = {'legs': len(legs), 'flights': len(flights), 'leg_rmse_s': round(rmse, 2),
                'worst_pattern_error_pct': round(worst_p, 1), 'worst_door_to_door_error_pct': round(worst_d, 1)}
model['flights'] = [{'alt': f['alt'], 'name': f['name'], 'pattern_s': round(f['pattern_s'], 1), 'door_s': round(f['door_s'], 1)} for f in flights]
(HERE / 'timing.json').write_text(json.dumps(model, indent=2) + '\n')
