# Periksa kontrak: ruby contract/check.rb
require 'yaml'
dir = __dir__
d = YAML.safe_load(File.read("#{dir}/openapi.yaml"))
# Izin bisa ditambah oleh migrasi mana pun
perms = Dir["#{dir}/../db/*.sql"].sort.flat_map { |f| File.read(f, encoding: "UTF-8").scan(/INSERT INTO iam\.permission VALUES(.*?);/m).flatten }.flat_map { |v| v.scan(/\('([\w.]+)'/).flatten }.uniq
err = []; used = []; ids = []
walk = lambda do |n|
  case n
  when Hash
    if n['$ref'].is_a?(String)
      err << "ref putus #{n['$ref']}" unless n['$ref'].delete_prefix('#/').split('/').reduce(d) { |a, k| a.is_a?(Hash) ? a[k] : nil }
    end
    n.each_value(&walk)
  when Array then n.each(&walk)
  end
end
walk.call(d)
d['paths'].each do |path, item|
  item.each do |verb, op|
    next if verb == 'parameters'
    ids << op['operationId']
    err << "#{verb} #{path}: tanpa responses" unless op['responses']
    want = path.scan(/\{(\w+)\}/).flatten
    have = ((item['parameters'] || []) + (op['parameters'] || [])).map { |p| p['$ref'] ? d['components']['parameters'][p['$ref'].split('/').last] : p }.select { |p| p['in'] == 'path' }.map { |p| p['name'] }
    err << "#{path}: parameter #{want - have}" unless (want - have).empty?
    op['x-permission'].to_s.split('|').each { |p| used << p; err << "#{path}: izin #{p} tidak dikenal" unless (perms + %w[public self signature]).include?(p) }
    err << "#{verb} #{path}: tanpa x-permission" unless op['x-permission']
  end
end
# Permukaan harus cocok dengan jenis akses
d['paths'].each do |path, item|
  item.each do |verb, op|
    next if verb == 'parameters'
    perm = op['x-permission'].to_s
    ok = case path
         when %r{^/public/v1/} then perm == 'public'
         when %r{^/customer/v1/} then perm == 'self'
         when %r{^/webhook/v1/} then perm == 'signature'
         when %r{^/staff/v1/} then perm != 'signature' && (perm != 'public' || %w[staffLogin staffRefresh].include?(op['operationId']))
         end
    err << "#{verb} #{path}: akses #{perm} salah permukaan" unless ok
  end
end
# Kode yang sudah dibuat harus sama dengan kontrak
impl = "#{dir}/openapi.json"
if File.exist?(impl)
  require 'json'
  n = 0
  JSON.parse(File.read(impl))['paths'].each do |path, item|
    item.each do |verb, op|
      n += 1
      c = d.dig('paths', path, verb)
      if c.nil? then err << "kode punya #{verb} #{path}, kontrak tidak"
      elsif c['x-permission'] != op['x-permission'] || c['operationId'] != op['operationId'] then err << "#{verb} #{path}: kode dan kontrak berbeda"
      end
    end
  end
  puts "#{n} operasi sudah dibuat di apps/api"
end
err << "operationId ganda #{ids.tally.select { |_, c| c > 1 }.keys}" if ids.uniq.size != ids.size
puts "#{ids.size} operasi; izin belum dipakai: #{(perms - used).join(', ')}"
abort(err.join("\n")) unless err.empty?
puts 'KONTRAK OK'
