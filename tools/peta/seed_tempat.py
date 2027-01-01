# Menulis db/029_places.sql dari keluaran `go run . tempat`: python3 seed_tempat.py tempat.tsv halte.tsv > ../../db/029_places.sql
import re
import sys
from collections import defaultdict
from math import cos, hypot, radians

VILLAGE_KM = 25
SAME_KM = 4


def km(a, b):
    return hypot(a[0] - b[0], (a[1] - b[1]) * cos(radians(a[0]))) * 111.2


rows = [line.rstrip("\n").split("\t") for line in open(sys.argv[1], encoding="utf-8")]
places = [(n, k, int(w), (float(la), float(lo))) for n, k, w, la, lo in rows]
stops = [(float(r[3]), float(r[4])) for r in (line.rstrip("\n").split("\t") for line in open(sys.argv[2], encoding="utf-8"))]
cities = [(n, at) for n, k, _, at in places if k == "CITY"]

# halte TransJakarta juga bertanda bus_station; yang dipakai hanya yang bernama terminal
places = [p for p in places if p[1] != "TERMINAL" or p[0].lower().startswith("terminal")]
# nama satu huruf berulang, nomor, dan huruf non-Latin tidak pernah diketik orang
places = [p for p in places if re.fullmatch(r"[A-Za-zÀ-ÿ0-9 .,'()&/\-]+", p[0]) and re.search(r"[A-Za-z]{3}", p[0])]

seen, out = defaultdict(list), []
for name, kind, weight, at in places:
    near = min(km(at, s) for s in stops)
    if weight <= 3 and near > VILLAGE_KM:
        continue
    key = name.lower()
    if any(km(at, x) < SAME_KM for x in seen[key]):
        continue
    seen[key].append(at)
    city = min(cities, key=lambda c: km(at, c[1]))[0]
    out.append("|".join([name, kind, str(weight), "" if city == name else city, f"{at[0]:.4f}", f"{at[1]:.4f}"]))

print("-- Nama tempat untuk pencarian pintar. Dibuat otomatis oleh tools/peta/seed_tempat.py; jangan diubah tangan.")
print("-- Sumber: (c) OpenStreetMap contributors, lisensi ODbL. Kreditnya ada di halaman Lisensi.")
print("INSERT INTO network.place (name, kind, weight, near_city, lat, lng)")
print("SELECT split_part(x, '|', 1), split_part(x, '|', 2), split_part(x, '|', 3)::int, NULLIF(split_part(x, '|', 4), ''), split_part(x, '|', 5)::float8, split_part(x, '|', 6)::float8")
print("FROM regexp_split_to_table($tempat$" + "\n".join(out) + "$tempat$, E'\\n') AS x;")
