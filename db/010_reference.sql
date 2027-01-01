-- DML acuan: dibutuhkan di semua lingkungan, termasuk produksi.
BEGIN;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
 ('refund.pct', '75', 'Persen dana kembali', false),
 ('refund.admin_fee', '2500', 'Biaya admin refund sebelum PPN', false),
 ('refund.admin_fee_vat_pct', '11', 'PPN atas biaya admin', false),
 ('refund.min_price', '20000', 'Refund hanya untuk tiket di atas nilai ini', false),
 ('refund.cutoff_hours', '6', 'Batas refund sebelum berangkat (jam)', false),
 ('refund.operator_cancel_pct', '100', 'Persen kembali bila DAMRI membatalkan', true),
 ('refund.auto_approve_max', '500000', 'Refund sesuai ketentuan sampai nilai ini tanpa persetujuan manusia', true),
 ('reschedule.fee_pct', '10', 'Biaya reschedule dari harga tiket', false),
 ('reschedule.cutoff_hours', '6', 'Batas reschedule sebelum berangkat (jam)', false),
 ('baggage.free_kg', '20', 'Bagasi gratis per orang', false),
 ('baggage.extra_per_kg', '3500', 'Biaya kelebihan bagasi per kg', false),
 ('payment.expiry_minutes', '{"VA":45,"GOPAY":25,"LINKAJA":15,"SHOPEEPAY":15,"OVO":5,"QRIS":15,"CASH":10}', 'Batas bayar per metode. QRIS dan CASH belum dikonfirmasi', true),
 ('booking.max_passengers', '4', 'Penumpang per pesanan', false),
 ('passenger.child_ticket_age', '3', 'Di atas usia ini wajib tiket', false),
 ('passenger.elderly_age', '70', 'Usia lansia; tidak ditanggung asuransi', false),
 ('fleet.required_documents', '["STNK","BLUE","KPS"]', 'Dokumen yang wajib berlaku agar bus bisa ditugaskan', true),
 ('driver.max_hours_per_day', '8', 'Jam mengemudi per hari; dicek backend', true),
 ('driver.max_continuous_hours', '4', 'Setelah ini wajib istirahat 30 menit; dicek backend', true),
 ('risk.max_age_years', '10', 'Usia pakai maksimal untuk skor risiko', true),
 ('risk.max_odometer_km', '1000000', 'Odometer maksimal untuk skor risiko', true),
 ('care.sla_hours', '{"SERVICE":24,"DELAY":4,"PAYMENT":4,"LOST_ITEM":24,"DRIVER":24,"FACILITY":48,"OTHER":48}', 'Batas balas keluhan', true);

INSERT INTO core.state_transition VALUES
 ('trip','SCHEDULED','BOARDING'),('trip','SCHEDULED','CANCELLED'),('trip','BOARDING','SCHEDULED'),('trip','BOARDING','DEPARTED'),('trip','BOARDING','CANCELLED'),('trip','DEPARTED','ARRIVED'),
 ('booking','PENDING','PAID'),('booking','PENDING','EXPIRED'),('booking','PENDING','CANCELLED'),('booking','PAID','CANCELLED'),
 ('ticket','HELD','ISSUED'),('ticket','HELD','CANCELLED'),('ticket','ISSUED','BOARDED'),('ticket','ISSUED','NO_SHOW'),('ticket','ISSUED','RESCHEDULED'),('ticket','ISSUED','REFUNDED'),('ticket','ISSUED','CANCELLED'),('ticket','BOARDED','COMPLETED'),('ticket','BOARDED','ISSUED'),
 ('refund','REQUESTED','APPROVED'),('refund','REQUESTED','REJECTED'),('refund','APPROVED','PAID'),
 ('finding','OPEN','IN_PROGRESS'),('finding','OPEN','FIXED'),('finding','IN_PROGRESS','FIXED'),('finding','FIXED','VERIFIED'),('finding','FIXED','OPEN'),
 ('work_order','OPEN','IN_PROGRESS'),('work_order','OPEN','CANCELLED'),('work_order','IN_PROGRESS','WAITING_PART'),('work_order','WAITING_PART','IN_PROGRESS'),('work_order','IN_PROGRESS','DONE'),
 ('charter','NEW','QUOTED'),('charter','QUOTED','QUOTED'),('charter','QUOTED','ACCEPTED'),('charter','ACCEPTED','CONFIRMED'),('charter','CONFIRMED','COMPLETED'),
 ('charter','NEW','CANCELLED'),('charter','QUOTED','CANCELLED'),('charter','ACCEPTED','CANCELLED'),('charter','CONFIRMED','CANCELLED'),
 ('price','DRAFT','PENDING'),('price','PENDING','APPROVED'),('price','PENDING','REJECTED'),('price','REJECTED','DRAFT'),('price','APPROVED','RETIRED');

INSERT INTO iam.role (code, name, mfa_required) VALUES
 ('EXECUTIVE','Direksi',true),('CONTROL','Pusat kendali',true),('COMMERCIAL','Staf komersial',true),('COMMERCIAL_HEAD','Kepala komersial',true),
 ('BRANCH_HEAD','Kepala cabang',true),('CASHIER','Petugas loket',false),('DISPATCHER','Petugas keberangkatan',false),('DRIVER','Pramudi',false),
 ('ATTENDANT','Kru bus',false),('MECHANIC','Mekanik',false),('WORKSHOP_HEAD','Kepala bengkel',true),('AUDITOR','Auditor keselamatan',true),
 ('CLEANER','Petugas kebersihan',false),('CARGO','Petugas logistik',false),('CS','Layanan pelanggan',true),('FINANCE','Keuangan',true),('IT_ADMIN','Admin sistem',true);
INSERT INTO iam.permission VALUES
 ('report.read','Lihat laporan'),('fleet.read','Lihat armada'),('fleet.write','Ubah armada dan dokumen'),('map.read','Lihat posisi semua bus'),
 ('trip.read','Lihat perjalanan'),('trip.assign','Tentukan bus dan kru'),('trip.operate','Ubah status perjalanan'),('trip.cancel','Batalkan perjalanan'),
 ('price.draft','Buat aturan harga'),('price.approve','Setujui harga'),('promo.write','Kelola promo'),('ticket.sell','Jual tiket di loket'),
 ('ticket.scan','Periksa tiket'),('ticket.read','Cari tiket pelanggan'),('cash.approve','Setujui tutup kas'),('refund.request','Ajukan refund'),('refund.approve','Setujui refund'),
 ('inspection.submit','Isi checklist'),('inspection.read','Lihat hasil checklist'),('finding.verify','Sahkan perbaikan'),('hold.release','Buka kunci bus'),
 ('workorder.write','Kerjakan perintah kerja'),('workorder.manage','Atur perintah kerja'),('charter.manage','Kelola sewa'),('cargo.write','Kelola kiriman'),
 ('complaint.manage','Tangani keluhan'),('incident.report','Lapor insiden'),('incident.manage','Tangani insiden'),('content.write','Kelola berita dan loket'),
 ('user.manage','Kelola akun dan peran'),('setting.write','Ubah pengaturan'),('audit.read','Lihat jejak audit');
INSERT INTO iam.role_permission
SELECT r, p FROM (VALUES
 ('EXECUTIVE','report.read,fleet.read,map.read,trip.read,inspection.read,audit.read'),
 ('CONTROL','fleet.read,map.read,trip.read,trip.assign,trip.operate,trip.cancel,inspection.read,incident.report,incident.manage'),
 ('COMMERCIAL','report.read,trip.read,price.draft,promo.write,charter.manage,content.write'),
 ('COMMERCIAL_HEAD','report.read,trip.read,price.approve,promo.write,charter.manage,content.write'),
 ('BRANCH_HEAD','report.read,fleet.read,fleet.write,map.read,trip.read,trip.assign,trip.operate,cash.approve,inspection.read,incident.manage,ticket.read'),
 ('CASHIER','trip.read,ticket.sell,ticket.read,refund.request'),('DISPATCHER','trip.read,trip.operate,ticket.scan,incident.report'),
 ('DRIVER','inspection.submit,incident.report,trip.operate'),('ATTENDANT','ticket.scan,incident.report'),
 ('MECHANIC','fleet.read,inspection.submit,inspection.read,workorder.write'),
 ('WORKSHOP_HEAD','fleet.read,fleet.write,inspection.submit,inspection.read,workorder.write,workorder.manage,finding.verify,hold.release,report.read'),
 ('AUDITOR','fleet.read,inspection.submit,inspection.read,finding.verify,audit.read,report.read'),
 ('CLEANER','inspection.submit'),('CARGO','trip.read,cargo.write'),('CS','ticket.read,trip.read,refund.request,complaint.manage'),
 ('FINANCE','report.read,refund.approve,cash.approve,ticket.read,audit.read'),('IT_ADMIN','user.manage,setting.write,audit.read')
) v(r, ps), unnest(string_to_array(ps, ',')) p;

INSERT INTO fleet.service_class VALUES ('ECONOMY','Ekonomi',1),('BUSINESS','Bisnis',2),('EXECUTIVE','Eksekutif',3),('ROYAL','Royal',4),('SLEEPER','Sleeper',5),('SHUTTLE','Shuttle',2);

-- Isi checklist adalah usulan awal; harus disahkan bagian teknik/keselamatan DAMRI sebelum dipakai.
INSERT INTO maint.checklist (code, name, kind) VALUES
 ('PRE_TRIP','Pemeriksaan sebelum berangkat','PRE_TRIP'),('WEEKLY','Pemeriksaan mingguan','WEEKLY'),('MONTHLY','Audit bulanan','MONTHLY'),('CLEANING','Kebersihan bus','CLEANING'),('AUDIT','Audit mendadak','AUDIT');
INSERT INTO maint.checklist_item (checklist_id, seq, section, label, critical)
SELECT c.id, v.seq, v.section, v.label, v.critical FROM maint.checklist c JOIN (VALUES
 ('PRE_TRIP',1,'Rem dan roda','Rem kaki dan rem tangan bekerja',true),('PRE_TRIP',2,'Rem dan roda','Ban tidak gundul, tidak sobek, baut lengkap',true),
 ('PRE_TRIP',3,'Kemudi','Setir normal, tidak berat atau longgar',true),('PRE_TRIP',4,'Lampu','Lampu utama, rem, dan sein menyala',true),
 ('PRE_TRIP',5,'Kaca','Wiper dan kaca depan baik',true),('PRE_TRIP',6,'Darurat','Pintu darurat bisa dibuka, palu pemecah kaca ada',true),
 ('PRE_TRIP',7,'Darurat','APAR ada dan belum kedaluwarsa',true),('PRE_TRIP',8,'Darurat','Kotak P3K lengkap',false),
 ('PRE_TRIP',9,'Kabin','Sabuk pengaman pramudi dan penumpang baik',true),('PRE_TRIP',10,'Kabin','AC, lampu kabin, dan kursi baik',false),
 ('PRE_TRIP',11,'Mesin','Tidak ada kebocoran oli, air, atau solar',true),('PRE_TRIP',12,'Dokumen','STNK, uji berkala, dan kartu pengawasan dibawa',true),
 ('WEEKLY',1,'Cairan','Oli mesin, air radiator, minyak rem cukup',true),('WEEKLY',2,'Kelistrikan','Aki, alternator, dan kabel baik',false),
 ('WEEKLY',3,'Rem dan roda','Ketebalan kampas rem dan tekanan ban sesuai',true),('WEEKLY',4,'Suspensi','Per, balon udara, dan shockbreaker baik',true),
 ('WEEKLY',5,'Kabin','AC, toilet, dan hiburan berfungsi',false),('WEEKLY',6,'Bodi','Tidak ada karat atau kerusakan bodi',false),
 ('MONTHLY',1,'Dokumen','Seluruh dokumen berlaku minimal 30 hari lagi',true),('MONTHLY',2,'Riwayat','Temuan bulan lalu sudah selesai',true),
 ('MONTHLY',3,'Rangka','Rangka dan kolong bebas retak',true),('MONTHLY',4,'Rem','Uji pengereman lulus',true),('MONTHLY',5,'Emisi','Emisi gas buang dalam batas',false),
 ('MONTHLY',6,'Darurat','Seluruh alat darurat diuji',true),('MONTHLY',7,'GPS','Pelacak posisi mengirim data',false),
 ('CLEANING',1,'Kabin','Lantai, kursi, dan bagasi atas bersih',false),('CLEANING',2,'Toilet','Toilet bersih, air dan sabun terisi',false),
 ('CLEANING',3,'Kabin','Sampah dibuang, barang tertinggal dicatat',false),('CLEANING',4,'Luar','Kaca dan bodi luar bersih',false),
 ('AUDIT',1,'Kesesuaian','Kondisi bus cocok dengan checklist terakhir',true),('AUDIT',2,'Pramudi','SIM berlaku dan jam istirahat terpenuhi',true),
 ('AUDIT',3,'Darurat','Alat darurat ada dan berfungsi',true),('AUDIT',4,'Trayek','Bus berjalan sesuai trayek',true),('AUDIT',5,'Layanan','Kebersihan dan fasilitas sesuai kelas',false)
) v(code, seq, section, label, critical) ON v.code = c.code;
COMMIT;
