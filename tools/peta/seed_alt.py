#!/usr/bin/env python3
"""Mengubah jalur pengganti menjadi SQL: python3 seed_alt.py alt.json > ../../db/039_demo_route_variant.sql"""
import json, sys
q = lambda s: "'" + str(s).replace("'", "''") + "'"
MAX = 180   # menit; memutar lebih dari tiga jam bukan pengganti yang masuk akal
print('-- DIBUAT OTOMATIS oleh tools/peta/seed_alt.py. Jangan diedit. Jalur jalan © OpenStreetMap contributors, lisensi ODbL.')
print('-- Jalan sungguhan, tetapi belum diperiksa untuk bus besar (tinggi, berat, tikungan). Waktu tambahannya PERKIRAAN.')
print('BEGIN;')
for r in json.load(open(sys.argv[1])):
    if r['Extra'][-1] > MAX: continue
    a = lambda k: "'{" + ','.join(map(str, r[k])) + "}'"
    print(f"INSERT INTO network.route_variant (route_id, name, distance_km, path, secs, points, stop_idx, extra_min, source) SELECT id, 'Jalan alternatif', {max(1, round(r['Km']))}, {q(r['Path'])}, {q(r['Secs'])}, {r['Points']}, {a('At')}, {a('Extra')}, 'OpenStreetMap' FROM network.route WHERE code = {q(r['Code'])};")
print('COMMIT;')
