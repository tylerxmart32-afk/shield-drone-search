"""Fly the demo's exported missions on ArduCopter SITL, one instance per drone, in parallel.

Usage:
    ARDUPILOT_DIR=/path/to/ardupilot python fly_swarm.py [missions_dir]

Requires a built SITL binary (./waf configure --board sitl && ./waf copter) and pymavlink.
Reads uas-*.waypoints from missions_dir (default: next to this file) and writes uas-*-track.csv beside them.
"""
import csv
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from pymavlink import mavutil, mavwp

HERE = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).parent
ARDUPILOT = Path(os.environ['ARDUPILOT_DIR'])
BIN = ARDUPILOT / 'build/sitl/bin/arducopter'
DEFAULTS = ARDUPILOT / 'Tools/autotest/default_params/copter.parm'
MISSIONS = sorted(HERE.glob('uas-*.waypoints'))
SPEEDUP = 8
TIMEOUT = 15 * 60

results = {}


def fly(idx: int, mission: Path):
    name = mission.stem
    home_line = mission.read_text().splitlines()[1].split('\t')
    home = f"{home_line[8]},{home_line[9]},0,0"
    wdir = Path(tempfile.mkdtemp(prefix=f'sitl-{name}-'))
    port = 5760 + 10 * idx
    proc = subprocess.Popen(
        [str(BIN), '--model', 'quad', '--home', home, f'-I{idx}',
         '--defaults', str(DEFAULTS), '--speedup', str(SPEEDUP)],
        cwd=wdir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(3)
        m = mavutil.mavlink_connection(f'tcp:127.0.0.1:{port}')
        m.wait_heartbeat(timeout=60)
        print(f'[{name}] heartbeat')

        loader = mavwp.MAVWPLoader(target_system=m.target_system, target_component=m.target_component)
        loader.load(str(mission))
        m.waypoint_clear_all_send()
        time.sleep(1)
        m.waypoint_count_send(loader.count())
        uploaded = 0
        deadline = time.time() + 60
        while uploaded < loader.count() and time.time() < deadline:
            msg = m.recv_match(type=['MISSION_REQUEST', 'MISSION_REQUEST_INT'], blocking=True, timeout=10)
            if msg is None:
                continue
            m.mav.send(loader.wp(msg.seq))
            uploaded = max(uploaded, msg.seq + 1)
        ack = m.recv_match(type='MISSION_ACK', blocking=True, timeout=10)
        print(f'[{name}] mission uploaded: {uploaded}/{loader.count()} ack={getattr(ack, "type", "none")}')

        m.mav.request_data_stream_send(m.target_system, m.target_component,
                                       mavutil.mavlink.MAV_DATA_STREAM_POSITION, 4, 1)
        m.mav.request_data_stream_send(m.target_system, m.target_component,
                                       mavutil.mavlink.MAV_DATA_STREAM_EXTENDED_STATUS, 2, 1)

        # AUTO_OPTIONS=3: allow arming in AUTO and auto-takeoff without a throttle stick
        m.mav.param_set_send(m.target_system, m.target_component, b'AUTO_OPTIONS', 3,
                             mavutil.mavlink.MAV_PARAM_TYPE_INT32)
        time.sleep(1)
        m.set_mode_apm(m.mode_mapping()['AUTO'])
        armed = False
        last_reason = ''
        deadline = time.time() + 300
        while not armed and time.time() < deadline:
            m.mav.command_long_send(m.target_system, m.target_component,
                                    mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 0, 1, 0, 0, 0, 0, 0, 0)
            t_end = time.time() + 5
            while time.time() < t_end:
                msg = m.recv_match(type=['COMMAND_ACK', 'STATUSTEXT'], blocking=True, timeout=1)
                if msg is None:
                    continue
                if msg.get_type() == 'STATUSTEXT':
                    last_reason = msg.text
                elif msg.command == mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM:
                    armed = msg.result == 0
                    break
            if not armed:
                time.sleep(3)
        if not armed:
            results[name] = f'FAILED to arm, autopilot said: {last_reason!r}'
            return
        print(f'[{name}] armed')
        m.mav.command_long_send(m.target_system, m.target_component,
                                mavutil.mavlink.MAV_CMD_MISSION_START, 0, 0, 0, 0, 0, 0, 0, 0)

        track = []
        max_wp = 0
        t0 = time.time()
        was_airborne = False
        while time.time() - t0 < TIMEOUT:
            msg = m.recv_match(type=['GLOBAL_POSITION_INT', 'MISSION_CURRENT', 'HEARTBEAT'],
                               blocking=True, timeout=10)
            if msg is None:
                continue
            t = msg.get_type()
            if t == 'GLOBAL_POSITION_INT':
                track.append((msg.time_boot_ms / 1000.0, msg.lat / 1e7, msg.lon / 1e7,
                              msg.relative_alt / 1000.0, max_wp))
                if msg.relative_alt > 5000:
                    was_airborne = True
            elif t == 'MISSION_CURRENT':
                max_wp = max(max_wp, msg.seq)
            elif t == 'HEARTBEAT' and was_airborne and not (msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED):
                print(f'[{name}] landed and disarmed')
                break
        with open(HERE / f'{name}-track.csv', 'w', newline='') as f:
            w = csv.writer(f)
            w.writerow(['sim_time_s', 'lat', 'lon', 'rel_alt_m', 'mission_seq'])
            w.writerows(track)
        sim_min = (track[-1][0] - track[0][0]) / 60 if track else 0
        results[name] = f'OK: {len(track)} fixes, reached item {max_wp}/{loader.count() - 1}, {sim_min:.1f} sim min takeoff to landing'
    except Exception as e:
        results[name] = f'ERROR {e!r}'
    finally:
        proc.terminate()


threads = [threading.Thread(target=fly, args=(i, p)) for i, p in enumerate(MISSIONS)]
for t in threads:
    t.start()
    time.sleep(2)
for t in threads:
    t.join()

print('\n=== SWARM RESULT ===')
ok = True
for k in sorted(results):
    print(f'{k}: {results[k]}')
    ok = ok and results[k].startswith('OK')
sys.exit(0 if ok else 1)
