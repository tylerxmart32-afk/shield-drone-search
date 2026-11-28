"""Plot planned waypoints vs the GPS track flown on ArduCopter SITL, and report tracking error.

Usage: python plot_proof.py   (reads uas-*.waypoints and uas-*-track.csv next to this file)
"""
import csv
import math
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

HERE = Path(__file__).parent
COLORS = ['#f0a93b', '#4fd2e0', '#e86bd0', '#9ded5a', '#ff8a52']
LAT0, LON0 = 40.3025, -74.1341


def to_m(lat, lon):
    return ((lon - LON0) * 111320 * math.cos(math.radians(LAT0)), (lat - LAT0) * 111320)


def seg_dist(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    l2 = dx * dx + dy * dy
    t = 0 if l2 == 0 else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2))
    return math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))


fig, ax = plt.subplots(figsize=(10, 9.6), facecolor='#0d1210')
ax.set_facecolor('#151c18')
lines = []

for i, wp_file in enumerate(sorted(HERE.glob('uas-*.waypoints'))):
    name = wp_file.stem.upper()
    rows = [l.split('\t') for l in wp_file.read_text().splitlines()[1:] if l.strip()]
    nav = [r for r in rows if r[3] == '16'][1:]          # skip the home row
    planned = [to_m(float(r[8]), float(r[9])) for r in nav]
    last_seq = int(nav[-1][0])
    c = COLORS[i % len(COLORS)]

    px, py = zip(*planned)
    ax.plot(px, py, '--', color=c, lw=1.1, alpha=.5)
    ax.scatter(px, py, s=44, facecolors='none', edgecolors=c, lw=1.4, zorder=3, label=f'{name} planned')

    track_file = HERE / f'{wp_file.stem}-track.csv'
    if not track_file.exists():
        continue
    pattern, rtl = [], []
    t_first = t_last = None
    with open(track_file) as f:
        for r in csv.DictReader(f):
            seq, t = int(r['mission_seq']), float(r['sim_time_s'])
            # the pattern runs from when the autopilot moves on to item 3 until it starts the return
            if seq >= 3 and t_first is None:
                t_first = t
            if seq > last_seq and t_last is None:
                t_last = t
            if float(r['rel_alt_m']) < 20:
                continue
            p = to_m(float(r['lat']), float(r['lon']))
            (pattern if seq <= last_seq else rtl).append(p)
    if pattern:
        tx, ty = zip(*pattern)
        ax.plot(tx, ty, '-', color=c, lw=2.6, label=f'{name} flown')
    if rtl:
        rx, ry = zip(*rtl)
        ax.plot(rx, ry, ':', color=c, lw=1.4, alpha=.7)
    errs = sorted(min(seg_dist(p, planned[k], planned[k + 1]) for k in range(len(planned) - 1)) for p in pattern)
    plan_len = sum(math.dist(planned[k], planned[k + 1]) for k in range(len(planned) - 1))
    lines.append(f'{name}: pattern {plan_len / 1000:.2f} km flown in {(t_last - t_first) / 60:.1f} sim min, '
                 f'cross-track error median {errs[len(errs) // 2]:.2f} m, max {errs[-1]:.2f} m')

ax.set_aspect('equal')
ax.tick_params(colors='#93a398')
for s in ax.spines.values():
    s.set_color('#2a362f')
ax.grid(color='#2a362f', lw=.6)
ax.set_xlabel('east (m)', color='#93a398')
ax.set_ylabel('north (m)', color='#93a398')
ax.set_title('Shield Drone Search: demo-planned missions flown on ArduCopter SITL',
             color='#e8ede9', fontsize=14, pad=14)
ax.legend(facecolor='#151c18', edgecolor='#2a362f', labelcolor='#e8ede9', fontsize=9,
          loc='upper center', bbox_to_anchor=(0.5, -0.08), ncol=3)
fig.text(0.5, 0.005, 'circles = waypoints exported by the browser demo   solid = GPS track flown by ArduPilot firmware in simulation   dotted = return-to-launch',
         ha='center', color='#93a398', fontsize=8.5)
fig.savefig(HERE / 'sitl-proof.png', dpi=150, bbox_inches='tight', facecolor=fig.get_facecolor())

for l in lines:
    print(l)
print('PLOT_DONE')
