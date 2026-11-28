"""Compare the demo's own time estimates with ArduCopter SITL flights that were NOT used to fit the model.

Each folder under holdout/ holds the missions the demo exported for a scenario, the estimates the demo
showed for them (estimates.json), and the tracks flown by fly_swarm.py.

Usage: python validate.py
"""
import csv
import json
from pathlib import Path

HERE = Path(__file__).parent
rows_out, worst_p, worst_d = [], 0.0, 0.0

print('scenario / drone              pattern firmware / demo        takeoff-to-landing firmware / demo')
for folder in sorted((HERE / 'holdout').iterdir()):
    if not (folder / 'estimates.json').exists():
        continue
    est = json.loads((folder / 'estimates.json').read_text())
    for e in est['drones']:
        stem = e['name'].lower()
        items = [l.split('\t') for l in (folder / f'{stem}.waypoints').read_text().splitlines()[1:] if l.strip()]
        rtl = max(int(r[0]) for r in items)
        with open(folder / f'{stem}-track.csv') as f:
            track = [(float(r['sim_time_s']), int(r['mission_seq'])) for r in csv.DictReader(f)]
        first = lambda seq: next(t for t, s in track if s >= seq)
        pattern, door = first(rtl) - first(3), track[-1][0] - track[0][0]
        ep, ed = (e['pattern_s'] - pattern) / pattern * 100, (e['door_s'] - door) / door * 100
        worst_p, worst_d = max(worst_p, abs(ep)), max(worst_d, abs(ed))
        print(f'{folder.name:<14} {e["name"]}        {pattern:6.0f} s / {e["pattern_s"]:6.0f} s ({ep:+.1f}%)        {door:6.0f} s / {e["door_s"]:6.0f} s ({ed:+.1f}%)')
        rows_out.append({'scenario': folder.name, 'what': est['what'], 'drone': e['name'], 'pattern_firmware_s': round(pattern, 1),
                         'pattern_demo_s': round(e['pattern_s'], 1), 'door_firmware_s': round(door, 1), 'door_demo_s': round(e['door_s'], 1)})

print(f'\nworst error on flights the model never saw: pattern {worst_p:.1f}%, takeoff-to-landing {worst_d:.1f}%')
(HERE / 'holdout' / 'results.json').write_text(json.dumps(
    {'worst_pattern_error_pct': round(worst_p, 1), 'worst_door_to_door_error_pct': round(worst_d, 1), 'flights': rows_out}, indent=2) + '\n')
