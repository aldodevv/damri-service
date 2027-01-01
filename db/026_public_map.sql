-- Peta langsung untuk penumpang. Bisa dimatikan Super Admin tanpa menerbitkan aplikasi baru.
-- Tidak mengubah migrasi sebelumnya.
INSERT INTO core.setting (key, value, description, is_assumption) VALUES
  ('map.public_live', 'true', 'Posisi bus reguler tampil di peta aplikasi penumpang', true);
