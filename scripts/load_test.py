#!/usr/bin/env python3
"""簡易負荷試験。使い方:

  python3 scripts/load_test.py [人間数] [観戦数] [秒数] [URL]

ローカルで `npm run build && npm run start -- -p 3110` したサーバーに
HTTP で参加・移動し、SSE を開いて CPU / レイテンシ / patch 数を測る。
REDIS_URL を設定しない（単一プロセス）前提。
"""

import json, threading, time, urllib.request, urllib.error, sys, subprocess

BASE = sys.argv[4] if len(sys.argv) > 4 else "http://127.0.0.1:3110"
N_HUMANS = int(sys.argv[1]) if len(sys.argv) > 1 else 10
N_VIEWERS = int(sys.argv[2]) if len(sys.argv) > 2 else 30
DURATION = int(sys.argv[3]) if len(sys.argv) > 3 else 45

def call(path, body=None, timeout=5):
    r = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None,
                               headers={"Content-Type": "application/json"}, method="POST" if body is not None else "GET")
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as res:
            data = res.read()
            return res.status, json.loads(data), time.perf_counter() - t0
    except urllib.error.HTTPError as e:
        return e.code, None, time.perf_counter() - t0
    except Exception as e:
        return type(e).__name__, None, time.perf_counter() - t0

players = []
for i in range(N_HUMANS):
    s, d, _ = call("/api/arena/join", {"name": f"load{i}"})
    if s != 200:
        print("join failed", s, d); sys.exit(1)
    players.append(d)
print("joined", len(players))

for p in players:
    call("/api/arena/hand", {"player": p["playerId"], "hand": "G"})

deadline = time.time() + 25
phase = None
while time.time() < deadline:
    s, d, _ = call("/api/arena/state")
    if isinstance(d, dict) and d["phase"] == "playing":
        phase = d; break
    time.sleep(1)
print("phase:", phase and phase["phase"], "players:", len(phase["players"]) if phase else None,
      "pieces:", len(phase["pieces"]) if phase else None)
if not phase:
    sys.exit(2)

stop = False
patch_counts = [0] * N_VIEWERS
errors = [0] * N_VIEWERS
def viewer(idx):
    r = urllib.request.Request(f"{BASE}/api/arena/stream")
    try:
        with urllib.request.urlopen(r, timeout=DURATION + 10) as res:
            while not stop:
                line = res.readline()
                if not line: break
                if line.startswith(b"data: "):
                    patch_counts[idx] += 1
    except Exception:
        errors[idx] += 1

threads = [threading.Thread(target=viewer, args=(i,), daemon=True) for i in range(N_VIEWERS)]
for t in threads: t.start()

lat = []
moves_ok = 0
moves_fail = 0
def mover(p):
    global moves_ok, moves_fail
    while not stop:
        s, st, dt = call(f"/api/arena/state?player={p['playerId']}")
        if s != 200 or not isinstance(st, dict):
            time.sleep(0.5); continue
        lat.append(dt)
        if st["phase"] != "playing":
            time.sleep(0.5); continue
        mine = next((x for x in st["pieces"] if x["owner"] == p["you"]), None)
        if not mine or mine["dead"] or mine["readyAt"] > st["serverNow"]:
            time.sleep(0.3); continue
        occ = {(x["x"], x["y"]) for x in st["pieces"] if not x["dead"]}
        king = {(st["kings"]["A"]["x"], st["kings"]["A"]["y"]), (st["kings"]["B"]["x"], st["kings"]["B"]["y"])}
        target = None
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                if (dx, dy) == (0, 0): continue
                x, y = mine["x"] + dx, mine["y"] + dy
                if 0 <= x < st["board"]["w"] and 0 <= y < st["board"]["h"] and (x, y) not in occ and (x, y) not in king:
                    target = (x, y); break
            if target: break
        if not target:
            time.sleep(0.3); continue
        s2, _, dt2 = call("/api/arena/move", {"player": p["playerId"], "x": target[0], "y": target[1]})
        lat.append(dt2)
        if s2 == 200: moves_ok += 1
        else: moves_fail += 1
        time.sleep(0.2)

mv = [threading.Thread(target=mover, args=(p,), daemon=True) for p in players]
for t in mv: t.start()

# サーバー PID
out = subprocess.run(["ss", "-ltnp"], capture_output=True, text=True).stdout
pid = None
for line in out.splitlines():
    if ":3110" in line and "pid=" in line:
        pid = int(line.split("pid=")[1].split(",")[0])

def cpu_ticks():
    with open(f"/proc/{pid}/stat") as f:
        parts = f.read().split()
    return int(parts[13]) + int(parts[14])

c0 = cpu_ticks() if pid else 0
time.sleep(DURATION)
stop = True
c1 = cpu_ticks() if pid else 0
rss = None
if pid:
    with open(f"/proc/{pid}/status") as f:
        for line in f:
            if line.startswith("VmRSS:"):
                rss = line.split()[1] + " kB"
hz = 100
cpu_pct = ((c1 - c0) / hz) / DURATION * 100 if pid else None

lat.sort()
def pct(p):
    return round(lat[min(len(lat) - 1, int(len(lat) * p))] * 1000, 1) if lat else None

s, st, _ = call("/api/arena/state")
print("--- results ---")
print("humans", N_HUMANS, "viewers", N_VIEWERS, "sec", DURATION)
print("patches per viewer: total", sum(patch_counts), "avg", round(sum(patch_counts)/N_VIEWERS, 1), "min", min(patch_counts), "max", max(patch_counts))
print("viewer errors", sum(errors))
print("requests", len(lat), "p50", pct(0.5), "ms p95", pct(0.95), "ms max", round(max(lat)*1000,1) if lat else None)
print("moves ok", moves_ok, "fail", moves_fail)
print("server cpu", round(cpu_pct, 1) if cpu_pct is not None else None, "%  rss", rss)
print("final players", len(st["players"]), "pieces", len(st["pieces"]), "phase", st["phase"])
