# Peta dan jalur rute

Peta jalan © OpenStreetMap contributors, lisensi ODbL. Kreditnya wajib tampil di layar.

| Berkas | Isi |
| --- | --- |
| `halte.txt` | Halte: kunci, nama, kota, jenis, titik perkiraan, dan pola nama di OpenStreetMap |
| `rute.txt` | Koridor dari riset web DAMRI: kode singkat, layanan, cabang, urutan halte, dan baris riset |
| `main.go`, `pbf.go` | Membaca data jalan, meletakkan halte, lalu mencari jalur pergi dan pulang. Tanpa paket luar |
| `alt.go` | Mencari jalur pengganti untuk fitur ubah rute |
| `seed.py` | Menulis `db/035_demo_network.sql` |
| `seed_alt.py` | Menulis `db/039_demo_route_variant.sql`; jalur yang memutar lebih dari 180 menit dibuang |

`data/peta/` di akar proyek tidak ikut repo. Untuk membuatnya lagi:

1. Gambar peta (2 GB), dengan program [pmtiles](https://github.com/protomaps/go-pmtiles) dan batas wilayah Indonesia:
```bash
pmtiles extract https://build.protomaps.com/TANGGAL.pmtiles data/peta/indonesia.pmtiles --region=indonesia.geojson --maxzoom=15
```
   Peta ringkas untuk server kecil (ikut repo di `peta/`, 147 MB) dipotong dari berkas di atas: seluruh Indonesia sampai zoom 11, dan sekitar 2 km di kiri-kanan rute sampai zoom 13.
```bash
pmtiles extract data/peta/indonesia.pmtiles apps/api/peta/indonesia.pmtiles --maxzoom=11
```
```bash
pmtiles extract data/peta/indonesia.pmtiles apps/api/peta/koridor.pmtiles --region=koridor.geojson --minzoom=12 --maxzoom=13
```
2. Data jalan (1,75 GB), hanya untuk menghitung ulang jalur. Simpan bila masih ingin mengubah rute:
```bash
curl -fL -C - -o data/peta/indonesia.osm.pbf https://download.geofabrik.de/asia/indonesia-latest.osm.pbf
```
3. Hitung jalur, dari `apps/api/tools/peta`:
```bash
go run . ../../../../data/peta/indonesia.osm.pbf halte.txt rute.txt jalur.json
```
```bash
python3 seed.py jalur.json ../../../../riset/data/rute.json > ../../db/035_demo_network.sql
```
4. Jalur pengganti (sekitar 3 menit), dengan argumen kelima:
```bash
go run . ../../../../data/peta/indonesia.osm.pbf halte.txt rute.txt jalur.json alt.json
```
```bash
python3 seed_alt.py alt.json > ../../db/039_demo_route_variant.sql
```

Baris `cek` dan `GAGAL` di keluaran langkah 3 berarti halte tidak ditemukan namanya atau jalurnya putus; perbaiki `halte.txt` lalu ulangi.

Batas data: rute lintas negara digambar sampai perbatasan saja, karena jalan Malaysia tidak ada di data Indonesia. Rute Enggano (baris riset 122) tidak digambar.

## Perbaikan jalur (045 dan 046)
`035` dan `039` sudah menjadi migrasi tetap; **jangan dibuat ulang**. Perbaikan jalur ditulis ke `045_demo_route_paths.sql` dan `046_demo_route_variants.sql`. Setelah demo resmi dipakai bersama, keduanya juga tetap dan perbaikan berikutnya memakai nomor baru.

| Berkas | Guna |
| --- | --- |
| `lewat.txt` | Jalan yang harus dipilih atau dihindari tiap rute, dari daftar DAMRI. Dibaca `lewat.go` |
| `cocok.py` | Mencocokkan jalur dengan nama jalan dan tempat di `riset/data/rute.json` |
| `koridor.py` | Menyatukan jalan yang dipakai bersama menjadi koridor untuk Peta rute |
| `seed_jalur.py` | Menulis `045` dan `046` |

```bash
go build -o /tmp/peta . && /tmp/peta ../../../../data/peta/indonesia.osm.pbf halte.txt rute.txt jalur.json alt.json
python3 cocok.py jalur.json ../../../../riset/data/rute.json rute.txt > cocok.json
python3 koridor.py jalur.json > koridor.json
python3 seed_jalur.py jalur.json cocok.json koridor.json alt.json ../../db
```

## Nama tempat untuk pencarian (029)
`tempat.go` mengambil kota, kecamatan, kampung, bandara, stasiun, mal, kampus, rumah sakit, dan wisata. `seed_tempat.py` membuang nama ganda serta tempat kecil yang jauh dari halte. `halte.tsv` berisi kode, nama, kota, lat, dan lng dari `network.stop`, dipisah tab.

`029_places.sql` sudah menjadi migrasi tetap; pembaruan berikutnya memakai nomor baru.

```bash
go run . tempat ../../../../data/peta/indonesia.osm.pbf tempat.tsv
python3 seed_tempat.py tempat.tsv halte.tsv > ../../db/029_places.sql
```
