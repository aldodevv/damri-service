#!/usr/bin/env python3
"""Menulis perbaikan jalur menjadi dua migrasi demo, tanpa mengubah migrasi lama.
python3 seed_jalur.py jalur.json cocok.json koridor.json alt.json ../../db
045_demo_route_paths.sql: jalur yang berubah, titik halte, jalan yang dilalui, hasil pencocokan, dan koridor.
046_demo_route_variants.sql: jalur pengganti untuk rute yang jalurnya berubah."""
import json, math, re, sys
from cocok import ints
from koridor import KX, KY
q = lambda s: "'" + str(s).replace("'", "''") + "'"
arr = lambda v: "ARRAY[" + ','.join(q(x) for x in v) + "]::text[]"
num = lambda v: "'{" + ','.join(map(str, v)) + "}'"
MAX = 180   # menit; sama dengan seed_alt.py

def enc(v):
    v = ~(v << 1) if v < 0 else v << 1; o = ''
    while v >= 32: o += chr((32 | v & 31) + 63); v >>= 5
    return o + chr(v + 63)
def poly(pts):
    o, a, b = '', 0, 0
    for la, lo in pts:
        x, y = round(la * 1e5), round(lo * 1e5); o += enc(x - a) + enc(y - b); a, b = x, y
    return o
def thin(p, tol=15):
    xy = [(lo * KX, la * KY) for la, lo in p]; keep = {0, len(p) - 1}; work = [(0, len(p) - 1)]
    while work:
        a, b = work.pop(); ax, ay = xy[a]; dx, dy = xy[b][0] - ax, xy[b][1] - ay; l = dx * dx + dy * dy; m, k = tol, -1
        for i in range(a + 1, b):
            px, py = xy[i][0] - ax, xy[i][1] - ay; t = max(0, min(1, (px * dx + py * dy) / l)) if l else 0; d = math.hypot(px - t * dx, py - t * dy)
            if d > m: m, k = d, i
        if k > 0: keep.add(k); work += [(a, k), (k, b)]
    return [p[i] for i in sorted(keep)]
def label(n):
    n = re.sub(r'\s+', ' ', n.split(',')[0]).strip()
    if n.startswith('Kapal feri'): return 'Kapal feri'
    if re.fullmatch(r'[\d\s-]+', n): return 'Jalan Nasional ' + n.split()[0].split('-')[0] if ' ' not in n and '-' not in n else None
    return re.sub(r'^Jalan (Tol|Layang)', r'\1', re.sub(r'^Jl\.? ', 'Jalan ', n))
def roads(r):
    o = []
    for x in r['Roads']:
        n = label(x['Name']) if x['Name'] else None
        if not n or re.match(r'(Simpang Susun|Gerbang|Junction)', n): continue
        if o and o[-1][0] == n: o[-1][1] += x['M']
        else: o.append([n, x['M']])
    least = min(1000, r['Km'] * 1000 * .05); o = [x for x in o if x[1] >= least or x[0].startswith('Tol')]
    while len(o) > 14: o.remove(min(o, key=lambda x: x[1]))
    out = []
    for n, _ in o:
        if not out or out[-1] != n: out.append(n)
    return out
def offsets(r):
    t = [0]
    for x in ints(r['Secs']): t.append(t[-1] + x)
    t = t[1:]; out = []
    for i, a in enumerate(r['At']): out.append(0 if i == 0 else max(out[-1] + 2, math.ceil(t[a] / 60) + 5 * (i - 1)))
    return out

def main():
    d, ok, kor, alt = (json.load(open(f)) for f in sys.argv[1:5]); db = sys.argv[5]
    old = open(f'{db}/035_demo_network.sql').read()
    was = {m[2]: m[1].replace("''", "'") for m in re.finditer(r"'#\w+', '((?:[^']|'')*)', '(?:[^']|'')*', \d+, '\{[\d,]*\}', 'OpenStreetMap' FROM network.route WHERE code = '([^']+)'", old)}
    at = {m[1]: (m[2], m[3]) for m in re.finditer(r"^ \('(\w+)','.*?',(-?[\d.]+),(-?[\d.]+),'Asia/", old, re.M)}
    name = lambda r: r['Old'] or r['Code']; changed = [r for r in d['routes'] if was[name(r)] != r['Path']]
    head = ['-- DIBUAT OTOMATIS oleh tools/peta/seed_jalur.py. Jangan diedit. Jalur jalan © OpenStreetMap contributors, lisensi ODbL.']
    o = head + ['-- Jalur disesuaikan dengan nama jalan di daftar rute DAMRI (riset/data/rute.json) dan titik di tautan Google Maps yang DAMRI cantumkan.', 'BEGIN;']
    for s in d['stops']:
        v = (f"{s['Lat']:.6f}", f"{s['Lng']:.6f}")
        if s['Key'] in at and at[s['Key']] != v: o.append(f"UPDATE network.stop SET lat = {v[0]}, lng = {v[1]} WHERE code = {q(s['Key'])};")
    o.append('INSERT INTO network.corridor (id, path, points, source) VALUES\n' + ',\n'.join(f"({i},{q(poly(p))},{len(p)},'OpenStreetMap')" for i, c in enumerate(kor['corridors'], 1) for p in [thin(c['pts'])]) + ';')
    for r in changed:
        w = f"WHERE route_id = (SELECT id FROM network.route WHERE code = {q(name(r))})"
        o.append(f"UPDATE network.route_path SET path = {q(r['Path'])}, secs = {q(r['Secs'])}, points = {r['Points']}, stop_idx = {num(r['At'])} {w};")
        o.append(f"UPDATE network.route SET distance_km = {max(1, round(r['Km']))} WHERE code = {q(name(r))};")
        if not r['Old']: o.append(f"UPDATE network.route_stop s SET offset_min = v.o FROM (VALUES {','.join(f'({i + 1},{m})' for i, m in enumerate(offsets(r)))}) v(s, o) {w.replace('route_id', 's.route_id')} AND s.seq = v.s;")
    for r in d['routes']:
        c = ok[r['Short']]
        o.append(f"UPDATE network.route_path SET roads = {arr(roads(r))}, corridors = {num(kor['runs'][r['Code']])}, check_source = {q(c['source'])}, check_listed = {c['listed']}, check_found = {c['found']}, check_missing = {arr(c['missing'])} WHERE route_id = (SELECT id FROM network.route WHERE code = {q(name(r))});")
    open(f'{db}/045_demo_route_paths.sql', 'w').write('\n'.join(o + ['COMMIT;', '']))
    v, by = head + ['-- Jalur pengganti dihitung ulang untuk rute yang jalurnya berubah. Belum diperiksa untuk bus besar; waktu tambahannya PERKIRAAN.', 'BEGIN;'], {a['Code']: a for a in alt}
    for r in changed:
        v.append(f"DELETE FROM network.route_variant WHERE route_id = (SELECT id FROM network.route WHERE code = {q(name(r))});"); a = by.get(name(r))
        if a and a['Extra'][-1] <= MAX: v.append(f"INSERT INTO network.route_variant (route_id, name, distance_km, path, secs, points, stop_idx, extra_min, source) SELECT id, 'Jalan alternatif', {max(1, round(a['Km']))}, {q(a['Path'])}, {q(a['Secs'])}, {a['Points']}, {num(a['At'])}, {num(a['Extra'])}, 'OpenStreetMap' FROM network.route WHERE code = {q(name(r))};")
    open(f'{db}/046_demo_route_variants.sql', 'w').write('\n'.join(v + ['COMMIT;', '']))
    print(len(changed), 'arah berubah,', len(kor['corridors']), 'koridor')
if __name__ == '__main__': main()
