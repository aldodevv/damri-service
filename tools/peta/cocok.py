#!/usr/bin/env python3
"""Mencocokkan jalur hasil hitungan dengan daftar jalan dan tempat yang ditulis DAMRI.
python3 cocok.py jalur.json ../../../../riset/data/rute.json rute.txt > cocok.json
Tempat dianggap dilewati bila titik namanya di OpenStreetMap paling jauh 3 km dari jalur (6 km untuk pusat kota dan kabupaten)."""
import json, math, re, sys
norm = lambda s: re.sub(r'[^a-z0-9]', '', s.lower())
DROP = re.compile(r"\b(berangkat|pulang|via|pool|poll|damri|kantor|pemasaran|pemasarasan|terminal|teminal|term|pelabuhan|kab|kota|pasar|ps|simpang|simp|sp|exit|ext|wisata|rest area|pantai|border|loket|bandara|internasional|jalan|jln|jl|raya|tol|toll|rm|st|stasiun)\b\.?")
# ejaan DAMRI -> potongan nama jalan di OpenStreetMap
ROAD = {'soediatmo':'sedyatmo','soediyatmo':'sedyatmo','sediatmo':'sedyatmo','sodiatmo':'sedyatmo','profdrsedyatmo':'sedyatmo','airportsedyatmo':'sedyatmo','cengkareng':'sedyatmo|cengkareng','airport':'sedyatmo|cengkareng|bandara','dalamkota':'dalamkota','slipijaya':'dalamkota','semanggi':'dalamkota|sudirman','jagorawi':'bogorciawi|jagorawi','ciawi':'bogorciawi','jorr':'lingkarluar','lingkarluarjktrorotan':'lingkarluar','kamal3':'lingkarluar','kembangan':'lingkarluar','kebonnanas':'cawangpluit|mtharyono','ancol':'pelabuhan','kemayoran':'pelabuhan|benyaminsueb','prj':'benyaminsueb','wiyotowiyono':'wiyotowiyono','tjpriok':'pelabuhan','tolpelabuhan':'pelabuhan','pelabuhantjpriok':'pelabuhan','merak':'jakartamerak','cikampek':'jakartacikampek','jktcikampek':'jakartacikampek','cikarangbarat':'jakartacikampek','karawangbarat':'jakartacikampek','bekasibarat':'jakartacikampek','jatibening':'jakartacikampek','serpongcinere':'serpongcinere','kunciranserpong':'kunciranserpong','batuceper':'batuceper','kunciranbatucepercengkareng':'batuceper','depokantasari':'depokantasari','remartadinata':'martadinata','jendsudirman':'sudirman','psminggu':'pasarminggu','citereup':'bogorciawi','citeureup':'bogorciawi|mayoroking','lingkarselatan':'lingkarselatan|bayangkara|sanusi','cisumdawu':'sumedangdawuan','tolcisumdawu':'sumedangdawuan','pamulihan':'sumedangdawuan','cipali':'cikopopalimanan','pasteur':'pasteur|djunjunan','tolpasteur':'pasteur|djunjunan','palembangindralaya':'palembangindralaya','timbangan32':'lintastimur|indralaya','pejaganpalimanan':'kancipejagan','lampung':'bakauheniterbanggi','taman':'taman','tmii':'tamanmini','sriwijaya':'sriwijaya','smraja':'sisingamangaraja|singamangaraja|smraja','bundergresik':'surabayagresik','mojokerto':'surabayamojokerto','juanda':'juanda','bypass':'bypass','sadang':'sadang|cibungur','cikopocikampek':'cikampek|cikopo','pemuda':'pemuda','perintiskemerdekaan':'perintiskemerdekaan','bekasi':'bekasi','yossudarso':'yossudarso','boulevard':'boulevard','angkasa':'angkasa|benyaminsueb'}
# salah ketik atau singkatan yang jelas maksudnya
SPELL = {'lbbulus':'lebakbulus','pdpinang':'pondokpinang','rwmangun':'rawamangun','kprambutan':'kampungrambutan','bakauheuni':'bakauheni','sumpyuh':'sumpiuh','bayunglincir':'bayunglencir','putusibau':'putussibau','jogya':'yogyakarta','utanree':'utan','garandtaruma':'grandtaruma','garudatmii':'tamanmini','tmiigaruda':'tamanmini','appettarani':'pettarani','purabaya':'purabaya|bungurasih|waru','danauraya':'danau','smraja':'singamangaraja','balaibekuak':'balaibekuak','soettatolcengkareng':'sedyatmo|cengkareng','dalamkotasenayan':'dalamkota','psrebo':'pasarrebo','matta':'mata','hollywoodjunction':'cikarang','cikaranghollywoodjunction':'cikarang','tegalgedecibarusah':'cibarusah'}
HUB = {'cgk','basoetta','soetta','soekarnohatta','bandarasoetta','t1juanda','bim'}

def ints(t):
    out, v, sh = [], 0, 0
    for ch in t:
        b = ord(ch) - 63; v |= (b & 31) << sh
        if b >= 32: sh += 5
        else: out.append(~(v >> 1) if v & 1 else v >> 1); v = sh = 0
    return out
def decode(t):
    v, p, a, b = ints(t), [], 0, 0
    for i in range(0, len(v), 2): a += v[i]; b += v[i + 1]; p.append((a / 1e5, b / 1e5))
    return p
def near(p, path):
    kx, best = math.cos(math.radians(p[0])) * 111.32, 1e9
    for q, r in zip(path, path[1:]):
        ax, ay, bx, by = (q[1] - p[1]) * kx, (q[0] - p[0]) * 110.57, (r[1] - p[1]) * kx, (r[0] - p[0]) * 110.57
        dx, dy = bx - ax, by - ay; l = dx * dx + dy * dy; t = max(0, min(1, -(ax * dx + ay * dy) / l)) if l else 0
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best

def main():
    d = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2])); places = {}
    for s in json.load(open(sys.argv[1] + '.tempat')): places.setdefault(norm(s['Name']), []).append(s)
    stop = {s['Key']: s for s in d['stops']}; code = {r['Code']: r for r in d['routes']}; out = {}
    for row in [l.rstrip('\n').split('|') for l in open(sys.argv[3]) if l.strip() and l[0] != '#']:
        a, b = code[row[0] + '-A'], code[row[0] + '-B']; paths = [decode(a['Path']), decode(b['Path'])]
        roads = {norm(x['Name']) for r in (a, b) for x in r['Roads'] if x['Name']}
        halts = [norm(stop[k]['Name']) for k in row[4].split('>')] + [norm(stop[k]['City']) for k in row[4].split('>')]
        lat = [p[0] for q in paths for p in q]; lng = [p[1] for q in paths for p in q]
        yes, no, src = [], [], 'NONE'
        for i in row[5].split(','):
            text = str(raw[int(i)].get('rute_yang_dilewati') or '')
            if 'http' in text: src = 'POINTS' if src == 'NONE' else src; continue
            for tok in re.split(r'\s*(?:[-–\n/>]|Berangkat\s*:|Pulang\s*:|Tol Cengkareng$)\s*', text):
                k = norm(DROP.sub(' ', tok.lower())) or norm(tok)
                k = SPELL.get(k, k)
                if len(k) < 3 or k in HUB or tok.strip() in yes + no: continue
                src = 'LIST'
                ok = any(x in h or (len(h) > 4 and h in x) for h in halts for x in k.split('|')) or any(re.search(ROAD.get(k, k), r) for r in roads)
                if not ok:
                    c = [s for x in k.split('|') for s in places.get(x, []) if min(lat) - .3 < s['Lat'] < max(lat) + .3 and min(lng) - .3 < s['Lng'] < max(lng) + .3]
                    ok = any(near((s['Lat'], s['Lng']), p) <= (6 if s['Kind'] in ('city', 'county', 'state') else 3) for s in c for p in paths)
                (yes if ok else no).append(tok.strip())
        out[row[0]] = {'source': src, 'found': len(yes), 'listed': len(yes) + len(no), 'missing': no}
    json.dump(out, sys.stdout, ensure_ascii=False)
if __name__ == '__main__': main()
