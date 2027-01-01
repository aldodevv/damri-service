#!/usr/bin/env python3
"""Ubah riset/data/*.json menjadi db/020_research.sql. Tanpa paket tambahan.

Jalankan: python3 db/tools/build_research_seed.py
Rute masuk staging.route_raw (belum layak jual); loket masuk network.counter (verified_at NULL).
"""
import json
import os
import re
from pathlib import Path

DB = Path(__file__).resolve().parents[1]
DATA = Path(os.environ.get("RISET_DATA", DB.parents[2] / "riset" / "data"))
CLASSES = {"ekonomi": "ECONOMY", "bisnis": "BUSINESS", "executive": "EXECUTIVE", "royal": "ROYAL",
           "royal_imperial": "ROYAL_IMPERIAL", "sleeper": "SLEEPER", "tarif_baru": "DEFAULT"}


def load(name):
    return json.loads((DATA / f"{name}.json").read_text(encoding="utf8"))


def q(v):
    return "NULL" if v in (None, "") else "'" + str(v).replace("'", "''") + "'"


def j(v):
    return q(json.dumps(v, ensure_ascii=False)) + "::jsonb"


def times(raw):
    """05.00 | 07:00 | 07,00 | 07:00:00 | 1630 -> HH:MM. Yang tidak yakin dibiarkan kosong."""
    s = str(raw or "").strip()
    if re.fullmatch(r"\d{3,4}", s):
        s = s.zfill(4)
        s = f"{s[:2]}:{s[2:]}"
    s = re.sub(r"^(\d{1,2}:\d{2}):\d{2}$", r"\1", s)
    out = []
    # titik/titik dua boleh diikuti spasi; koma hanya pemisah jam bila tanpa spasi (07,00)
    for h, m in re.findall(r"(?<!\d)(\d{1,2})(?:[.:]\s?|,)(\d{2})(?!\d)", s):
        if int(h) < 24 and int(m) < 60:
            out.append(f"{int(h):02d}:{m}")
    return sorted(set(out))


def amounts(raw):
    s = re.sub(r",00(?!\d)", "", str(raw or ""))
    found = re.findall(r"\d{1,3}(?:[.,]\d{3})+|\d{4,}", s)
    return [int(re.sub(r"\D", "", x)) for x in found]


def layout(code, name, grid):
    rows = [f"INSERT INTO fleet.seat_layout (code, name, verified) VALUES ({q(code)}, {q(name)}, true);"]
    cols = len(grid[0])
    vals = [f"(0,{cols},'DRIVER',NULL,NULL)"]
    for r, row in enumerate(grid, 1):
        for c, x in enumerate(row, 1):
            if x is None:
                continue
            if x == "TOILET":
                vals.append(f"({r},{c},'TOILET',NULL,NULL)")
                continue
            left = c == 1 or row[c - 2] is None
            right = c == cols or row[c] is None
            pos = "SINGLE" if left and right else "WINDOW" if c in (1, cols) else "AISLE"
            vals.append(f"({r},{c},'SEAT','{x}','{pos}')")
    rows.append("INSERT INTO fleet.seat_layout_cell (layout_id, row_no, col_no, kind, seat_no, position)\n"
                f"SELECT l.id, v.* FROM fleet.seat_layout l, (VALUES {','.join(vals)}) v(r,c,k,s,p) WHERE l.code = {q(code)};")
    return rows



for _raw, _want in {"05.00, 10.00, 15.00": "05:00 10:00 15:00", "05.00, 08. 00, 10.00": "05:00 08:00 10:00", "8:00, 14:00": "08:00 14:00",
                    "Jam 07,00 dan Jam 18,30": "07:00 18:30", "07:00:00": "07:00", "1630": "16:30", "07.00 ,13.15, 14.15 WITA": "07:00 13:15 14:15"}.items():
    assert times(_raw) == _want.split(), (_raw, times(_raw))

out = ["-- DIBUAT OTOMATIS oleh tools/build_research_seed.py. Jangan diedit.",
       "-- Sumber: halaman publik damri.co.id, 27 Desember 2026. Minta izin DAMRI sebelum dipakai di produksi.", "BEGIN;"]
out.append("INSERT INTO network.counter (city, name, address) VALUES")
out.append(",\n".join(f" ({q(c['kota'])}, {q(c['loket'])}, {q(c['alamat'])})" for c in load("loket")) + ";")

rows, review = [], 0
for r in load("rute"):
    raw_time = r.get("jam") or " / ".join(x for x in (r.get("menuju_bandara"), r.get("dari_bandara")) if x)
    ts = times(r.get("jam")) if "jam" in r else []
    fares, why = {}, []
    for k, cls in CLASSES.items():
        a = amounts(r.get(k))
        if a:
            fares[cls] = a[0] if len(a) == 1 else a
            if len(a) > 1:
                why.append(f"tarif {cls} lebih dari satu")
            if min(a) < 10000:
                why.append(f"tarif {cls} terlalu kecil")
    if not fares:
        why.append("tarif kosong")
    if "jam" in r and not ts:
        why.append("jam tidak terbaca")
    if re.search(r"-|s/d|sampai|setiap", str(r.get("jam") or ""), re.I):
        why.append("jam mungkin rentang")
    via = str(r.get("rute_yang_dilewati") or "").strip()
    if not via:
        why.append("lintasan kosong")
    elif "maps.app" in via or "http" in via:
        why.append("lintasan berupa tautan")
    review += bool(why)
    arr = "ARRAY[" + ",".join(q(x) for x in why) + "]::text[]"
    rows.append(f" ({q(r['wilayah'])}, {q(' '.join(str(r['rute']).split()))}, {q(via)}, {q(r.get('titik_keberangkatan'))}, {q(raw_time)}, "
                f"'{{{','.join(ts)}}}', {j(fares)}, {j(r)}, {arr})")
out.append("INSERT INTO staging.route_raw (region, name, via, departure_point, times_raw, times, fares, raw, needs_review) VALUES")
out.append(",\n".join(rows) + ";")

seats = load("denah_kursi")
out += layout("BUSINESS_40", "Bisnis 2+2, 40 kursi", seats["bisnis_40"])
out += layout("ROYAL_23", "Royal 1+2, 23 kursi", seats["royal_23"])
eks = [[4 * i + 1, 4 * i + 2, None, 4 * i + 3, 4 * i + 4] for i in range(8)]
out += layout("EXECUTIVE_32", "Eksekutif 2+2, 32 kursi (susunan perkiraan)", eks)
out.append("UPDATE fleet.seat_layout SET verified = false WHERE code = 'EXECUTIVE_32';")
fac = {a["slug"]: a["fasilitas"] for a in load("armada")}
types = [("BUS_BUSINESS", "Bus Bisnis", "BIG_BUS", "BUSINESS", "BUSINESS_40", 40, "bisnis"),
         ("BUS_EXECUTIVE", "Bus Eksekutif", "BIG_BUS", "EXECUTIVE", "EXECUTIVE_32", 32, "eksekutif"),
         ("BUS_ROYAL", "Bus Royal", "BIG_BUS", "ROYAL", "ROYAL_23", 23, "royal"),
         ("MEDIUM_LONG", "Medium Long Bus", "MEDIUM_BUS", "SHUTTLE", None, 39, "medium-long-bus"),
         ("HIACE", "Toyota Hiace", "SHUTTLE", "SHUTTLE", None, 14, "toyota-hiace"),
         ("SPRINTER", "Mercedes Benz Sprinter", "SHUTTLE", "SHUTTLE", None, 10, "mercedes-benz-sprinter")]
for code, name, body, cls, lay, cap, slug in types:
    lid = f"(SELECT id FROM fleet.seat_layout WHERE code = {q(lay)})" if lay else "NULL"
    out.append(f"INSERT INTO fleet.vehicle_type (code, name, body, class_code, layout_id, capacity, amenities) VALUES "
               f"({q(code)}, {q(name)}, {q(body)}, {q(cls)}, {lid}, {cap}, ARRAY[{','.join(q(x) for x in fac[slug])}]);")
out.append("COMMIT;")
(DB / "020_research.sql").write_text("\n".join(out) + "\n", encoding="utf8")
print(f"loket {len(load('loket'))}, rute {len(rows)}, perlu dicek {review}")
