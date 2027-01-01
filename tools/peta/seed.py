#!/usr/bin/env python3
"""Mengubah hasil penghitung jalur menjadi db/035_demo_network.sql: python3 seed.py jalur.json ../../../../riset/data/rute.json > ../../db/035_demo_network.sql"""
import json, math, re, sys
d = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2]))
q = lambda s: "'" + str(s).replace("'", "''") + "'"
BRANCH = [('BDG','Cabang Bandung (demo)','Asia/Jakarta'),('SBY','Cabang Surabaya (demo)','Asia/Jakarta'),('YGY','Cabang Yogyakarta (demo)','Asia/Jakarta'),('PWT','Cabang Purwokerto (demo)','Asia/Jakarta'),('PLB','Cabang Palembang (demo)','Asia/Jakarta'),
          ('PNK','Cabang Pontianak (demo)','Asia/Pontianak'),('BJM','Cabang Banjarmasin (demo)','Asia/Makassar'),('MKS','Cabang Makassar (demo)','Asia/Makassar'),('MTR','Cabang Mataram (demo)','Asia/Makassar'),('MDN','Cabang Medan (demo)','Asia/Jakarta'),('PDG','Cabang Padang (demo)','Asia/Jakarta')]
TZ = {c: t for c, _, t in BRANCH}
# Semua warna cukup gelap untuk huruf putih (kontras di atas 4,5).
COLOR = ['#00489a','#c2410c','#15803d','#7e22ce','#b91c1c','#0f766e','#be185d','#4338ca','#4d7c0f','#0369a1','#9a3412','#a21caf']
OLD_STOP = {'GBR','TJK','MET','CGK'}
def ints(t):
    out, v, sh = [], 0, 0
    for ch in t:
        b = ord(ch) - 63; v |= (b & 31) << sh
        if b >= 32: sh += 5
        else: out.append(~(v >> 1) if v & 1 else v >> 1); v = sh = 0
    return out
def tariff(rows):
    for i in rows.split(','):
        m = re.findall(r'\d[\d.,]*\d', str(raw[int(i)].get('tarif_baru') or ''))
        if m: return int(re.sub(r'\D', '', m[-1]))
def klass(r):
    if r['Service'] not in ('INTERCITY','CROSS_BORDER'): return 'SHUTTLE'
    if r['Service'] == 'CROSS_BORDER': return 'EXECUTIVE'
    n = int(r['Short'][1:]); return 'ROYAL' if r['Short'][0] == 'J' and n % 4 == 3 else 'EXECUTIVE' if n % 3 == 0 else 'BUSINESS'
def flip(n):
    m = re.match(r'(.*?)( \(.*\)| via .*)?$', n); return ' - '.join(reversed(m[1].split(' - '))) + (m[2] or '')
print('-- DIBUAT OTOMATIS oleh tools/peta/seed.py. Jangan diedit. Jalur jalan © OpenStreetMap contributors, lisensi ODbL.')
print('-- Koridor dan urutan halte dari riset web DAMRI. Cabang, kode singkat, waktu tempuh, dan tarif tanpa angka di web adalah PERKIRAAN untuk demo.')
print('BEGIN;')
print('INSERT INTO iam.branch (code, name, timezone) VALUES ' + ','.join(f'({q(a)},{q(b)},{q(c)})' for a, b, c in BRANCH) + ';')
used = {k for r in d['routes'] for k in r['Stops']}; tz = {}
for r in d['routes']:
    for k in r['Stops']: tz.setdefault(k, TZ.get(r['Branch'], 'Asia/Jakarta'))
S = [s for s in d['stops'] if s['Key'] in used]
print('INSERT INTO network.stop (code, name, kind, city, lat, lng, timezone) VALUES\n' + ',\n'.join(f" ({q(s['Key'])},{q(s['Name'])},{q(s['Kind'])},{q(s['City'])},{s['Lat']:.6f},{s['Lng']:.6f},{q(tz[s['Key']])})" for s in S if s['Key'] not in OLD_STOP) + ';')
for s in S:
    if s['Key'] in OLD_STOP: print(f"UPDATE network.stop SET lat = {s['Lat']:.6f}, lng = {s['Lng']:.6f} WHERE code = {q(s['Key'])};")
R = d['routes']; new = [r for r in R if not r['Old']]
order = {}
for r in R: order.setdefault(r['Short'], len([k for k in order if k[0] == r['Short'][0]]))
name = lambda r: flip(r['Name']) if r['Code'].endswith('B') else r['Name']
print('INSERT INTO network.route (code, name, service, branch_id, distance_km, passport_required, seat_selection) SELECT v.c, v.n, v.s, b.id, v.k, v.p, v.x FROM (VALUES\n' + ',\n'.join(f" ({q(r['Code'])},{q(name(r))},{q(r['Service'])},{q(r['Branch'])},{max(1, round(r['Km']))},{str(r['Service'] == 'CROSS_BORDER').lower()},{str(klass(r) != 'SHUTTLE').lower()})" for r in new) + '\n) v(c,n,s,b,k,p,x) JOIN iam.branch b ON b.code = v.b;')
def offsets(r):
    t = [0]
    for x in ints(r['Secs']): t.append(t[-1] + x)
    t = t[1:]; out = []
    for i, a in enumerate(r['At']): out.append(0 if i == 0 else max(out[-1] + 2, math.ceil(t[a] / 60) + 5 * (i - 1)))
    return out
print('INSERT INTO network.route_stop (route_id, seq, stop_id, offset_min) SELECT r.id, v.s, p.id, v.o FROM (VALUES\n' + ',\n'.join(f" ({q(r['Code'])},{i + 1},{q(k)},{o})" for r in new for i, (k, o) in enumerate(zip(r['Stops'], offsets(r)))) + '\n) v(r,s,p,o) JOIN network.route r ON r.code = v.r JOIN network.stop p ON p.code = v.p;')
for r in R:
    code = r['Old'] or r['Code']
    print(f"INSERT INTO network.route_path (route_id, line_code, color, path, secs, points, stop_idx, source) SELECT id, {q(r['Short'])}, {q(COLOR[order[r['Short']] % len(COLOR)])}, {q(r['Path'])}, {q(r['Secs'])}, {r['Points']}, '{{{','.join(map(str, r['At']))}}}', 'OpenStreetMap' FROM network.route WHERE code = {q(code)};")
fare = []
for r in new:
    a = tariff(r['Rows']) or max(15000, round(r['Km'] * 350 / 5000) * 5000); fare.append(f" ({q(r['Code'])},{q(klass(r))},{q(r['Stops'][0])},{q(r['Stops'][-1])},{a})")
print('INSERT INTO pricing.fare (route_id, class_code, from_stop, to_stop, amount, floor_amount, ceiling_amount, valid, status, created_by, approved_by) SELECT r.id, v.k, a.id, b.id, v.m, v.m * 7 / 10, v.m * 14 / 10, daterange(\'2026-01-01\',\'2028-01-01\'), \'APPROVED\', (SELECT id FROM iam.app_user WHERE email = \'commercial@demo.invalid\'), (SELECT id FROM iam.app_user WHERE email = \'commercial_head@demo.invalid\') FROM (VALUES\n' + ',\n'.join(fare) + '\n) v(r,k,a,b,m) JOIN network.route r ON r.code = v.r JOIN network.stop a ON a.code = v.a JOIN network.stop b ON b.code = v.b;')
print('COMMIT;')
