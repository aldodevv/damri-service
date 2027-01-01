#!/usr/bin/env python3
"""Menyatukan rute yang memakai jalan sama menjadi koridor, bahan Peta rute.
python3 koridor.py jalur.json > koridor.json
Jalur pergi dan pulang di jalan yang sama (jarak sumbu < 130 m) menjadi satu koridor. Bentuknya tetap bentuk jalan asli."""
import json, math, sys
from collections import defaultdict
from cocok import decode
R, STEP = 130.0, 45.0
KX, KY = 111320 * math.cos(math.radians(-5)), 110574
def main():
    routes = json.load(open(sys.argv[1]))['routes']
    grid, pos = defaultdict(list), []
    def node(x, y):
        gx, gy, best, bd = int(x // R), int(y // R), -1, R * R
        for i in (gx - 1, gx, gx + 1):
            for j in (gy - 1, gy, gy + 1):
                for n in grid.get((i, j), ()):
                    px, py = pos[n]; d = (px - x) ** 2 + (py - y) ** 2
                    if d < bd: bd, best = d, n
        if best < 0: best = len(pos); pos.append((x, y)); grid[(gx, gy)].append(best)
        return best
    seqs, mean = {}, defaultdict(lambda: [0.0, 0.0, 0])
    for r in sorted(routes, key=lambda r: -r['Km']):
        pts, out = [(lng * KX, lat * KY) for lat, lng in decode(r['Path'])], []
        for (ax, ay), (bx, by) in zip(pts, pts[1:]):
            n = max(1, int(math.hypot(bx - ax, by - ay) // STEP))
            for k in range(n):
                x, y = ax + (bx - ax) * k / n, ay + (by - ay) * k / n; v = node(x, y); m = mean[v]; m[0] += x; m[1] += y; m[2] += 1
                if not out or out[-1] != v: out.append(v)
        v = node(*pts[-1])
        if out[-1] != v: out.append(v)
        # Tonjolan kecil akibat pembulatan dibuang; ruas keluar-masuk terminal yang sungguhan tetap disimpan.
        clean, i = [], 0
        while i < len(out):
            k = 0
            while k <= len(clean) - 1 and i + k + 1 < len(out) and clean[-1 - k] == out[i + k + 1]: k += 1
            if 0 < k <= 2: clean = clean[:len(clean) - k + 1]; i += k + 1; continue
            clean.append(out[i]); i += 1
        seqs[r['Code']] = clean
    # Letak simpul = rata-rata semua jalur yang lewat, supaya garisnya halus.
    for v, (x, y, n) in mean.items(): pos[v] = (x / n, y / n)
    # jalan pintas a-c dirapikan menjadi a-b-c bila b ada di garisnya
    for _ in range(3):
        adj = defaultdict(set)
        for s in seqs.values():
            for a, b in zip(s, s[1:]): adj[a].add(b); adj[b].add(a)
        fix = {}
        def between(a, c):
            k = (a, c) if a < c else (c, a)
            if k not in fix:
                (ax, ay), (cx, cy) = pos[a], pos[c]; l2 = (cx - ax) ** 2 + (cy - ay) ** 2; best, bd = -1, 85.0
                for b in adj[a] & adj[c]:
                    bx, by = pos[b]; t = ((bx - ax) * (cx - ax) + (by - ay) * (cy - ay)) / l2
                    if .1 < t < .9:
                        d = abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / math.sqrt(l2)
                        if d < bd: bd, best = d, b
                fix[k] = best
            return fix[k]
        for c, s in seqs.items():
            o = [s[0]]
            for v in s[1:]:
                b = between(o[-1], v)
                if b >= 0 and b != o[-1]: o.append(b)
                o.append(v)
            seqs[c] = o
    edge = defaultdict(set)
    for r in routes:
        s = seqs[r['Code']]
        for a, b in zip(s, s[1:]): edge[(min(a, b), max(a, b))].add(r['Short'])
    deg = defaultdict(list)
    for e in edge: deg[e[0]].append(e); deg[e[1]].append(e)
    ends = {n for n, es in deg.items() if len(es) != 2 or edge[es[0]] != edge[es[1]]}
    for s in seqs.values(): ends.update((s[0], s[-1]))
    where, corridors = {}, []
    def walk(n, e):
        chain = [n]
        while True:
            where[e] = (len(corridors), len(chain) - 1, chain[-1]); n = e[1] if e[0] == n else e[0]; chain.append(n)
            if n in ends: return chain
            e = next(x for x in deg[n] if x != e)
            if e in where: return chain
    for n in sorted(ends):
        for e in deg[n]:
            if e not in where: corridors.append((sorted(edge[e]), walk(n, e)))
    runs = {}
    for code, s in seqs.items():
        ids = runs[code] = []
        for a, b in zip(s, s[1:]):
            i, k, first = where[(min(a, b), max(a, b))]; sid = (i + 1) * (1 if first == a else -1)
            if not ids or ids[-1] != sid: ids.append(sid)
    def smooth(c):
        p = [pos[n] for n in c]
        for _ in range(3): p = [p[0]] + [((a[0] + 2 * b[0] + c[0]) / 4, (a[1] + 2 * b[1] + c[1]) / 4) for a, b, c in zip(p, p[1:], p[2:])] + [p[-1]]
        return p
    out = [{'lines': l, 'pts': [(round(y / KY, 5), round(x / KX, 5)) for x, y in smooth(c)]} for l, c in corridors]
    json.dump({'corridors': out, 'runs': runs}, sys.stdout)
    km = sum(math.hypot(pos[a][0] - pos[b][0], pos[a][1] - pos[b][1]) for a, b in edge) / 1000
    print(f'{len(out)} koridor, {len(pos)} simpul, {km:.0f} km jalan, terbanyak {max(len(c["lines"]) for c in out)} rute', file=sys.stderr)
if __name__ == '__main__': main()
