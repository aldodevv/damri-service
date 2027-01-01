-- Pengaturan tambahan untuk backend.
BEGIN;
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
 ('booking.hold_minutes', '15', 'Lama kursi ditahan sebelum metode bayar dipilih', true),
 ('booking.max_hold_minutes', '60', 'Batas terlama kursi ditahan sejak pesanan dibuat', true),
 ('booking.max_pending', '2', 'Pesanan belum dibayar per penumpang', true),
 ('booking.almost_full_seats', '5', 'Sisa kursi yang diberi tanda Hampir penuh', true);
COMMIT;
