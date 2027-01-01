// Menghitung jalur jalan tiap rute DAMRI dari data OpenStreetMap, sepenuhnya di komputer sendiri.
// go run . <indonesia.osm.pbf> <halte.txt> <rute.txt> <keluaran.json>
package main

import (
	"container/heap"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

// Kecepatan bus perkiraan per kelas jalan, km/jam.
var speed = map[string]float64{"motorway": 80, "trunk": 48, "primary": 42, "secondary": 36, "tertiary": 30, "unclassified": 22, "motorway_link": 40, "trunk_link": 35, "primary_link": 32, "secondary_link": 30, "tertiary_link": 25, "residential": 14}

const ferryKmh = 16

type Stop struct {
	Key, Name, City, Kind string
	Lat, Lng              float64
	Found                 string
	re                    *regexp.Regexp
	best                  float64
	node                  int32
	snap                  float64
}
type wayRef struct {
	refs   []int64
	kmh    float32
	oneway int8
	access bool // boleh jadi titik berhenti
	ferry  bool
	name   int32 // indeks nama jalan, 0 = tanpa nama
}

func lines(p string) (out [][]string) {
	b, err := os.ReadFile(p)
	check(err)
	for _, l := range strings.Split(string(b), "\n") {
		if l != "" && l[0] != '#' {
			out = append(out, strings.Split(l, "|"))
		}
	}
	return
}
func dist(a, b, c, d float64) float64 {
	x, y := (d-b)*math.Cos((a+c)*math.Pi/360)*111320, (c-a)*110574
	return math.Hypot(x, y)
}

func main() {
	if len(os.Args) == 4 && os.Args[1] == "tempat" {
		tempat(os.Args[2], os.Args[3])
		return
	}
	t0 := time.Now()
	say := func(f string, a ...any) {
		fmt.Fprintf(os.Stderr, "%5.0fs "+f+"\n", append([]any{time.Since(t0).Seconds()}, a...)...)
	}
	pbf := os.Args[1]
	var stops []*Stop
	byKey := map[string]*Stop{}
	for _, f := range lines(os.Args[2]) {
		ll := strings.Split(f[4], ",")
		la, _ := strconv.ParseFloat(ll[0], 64)
		lo, _ := strconv.ParseFloat(ll[1], 64)
		s := &Stop{Key: f[0], Name: f[1], City: f[2], Kind: f[3], Lat: la, Lng: lo, best: 1e18}
		if p := strings.Join(f[5:], "|"); p != "" {
			s.re = regexp.MustCompile("(?i)" + p)
		}
		stops = append(stops, s)
		byKey[s.Key] = s
	}
	place := func(t Tags) bool {
		return t["place"] != "" || t["amenity"] != "" || t["shop"] != "" || t["railway"] == "station" || t["public_transport"] != "" || t["highway"] == "bus_stop" || t["tourism"] != "" || t["natural"] == "beach" || t["barrier"] == "border_control" || t["building"] != "" || t["office"] != "" || t["landuse"] != "" || t["leisure"] != ""
	}
	// 1. jalan
	perW := make([][]wayRef, workers)
	names, nameOf := []string{""}, map[string]int32{"": 0}
	var nameMu sync.Mutex
	label := func(t Tags, hw string) int32 {
		v := t["name"]
		if v == "" && !strings.HasSuffix(hw, "_link") {
			v = t["ref"]
		}
		if t["route"] == "ferry" {
			v = "Kapal feri " + v
		}
		nameMu.Lock()
		defer nameMu.Unlock()
		i, ok := nameOf[v]
		if !ok {
			i = int32(len(names))
			nameOf[v] = i
			names = append(names, v)
		}
		return i
	}
	type cand struct {
		stop int
		node int64
		name string
	}
	cands := make([][]cand, workers)
	readPBF(pbf, handler{ways: true, way: func(w int, id int64, refs []int64, t Tags) {
		if n := t["name"]; n != "" && len(refs) > 0 && t["highway"] == "" && place(t) {
			for i, s := range stops {
				if s.re != nil && s.re.MatchString(n) {
					cands[w] = append(cands[w], cand{i, refs[0], n})
				}
			}
		}
		if len(refs) < 2 {
			return
		}
		hw, kmh := t["highway"], 0.0
		if t["route"] == "ferry" {
			kmh = ferryKmh
		} else {
			kmh = speed[hw]
		}
		if kmh == 0 || t["access"] == "no" || t["access"] == "private" || t["motor_vehicle"] == "no" || t["area"] == "yes" {
			return
		}
		ow := int8(0)
		if t["oneway"] == "yes" || t["oneway"] == "1" || t["oneway"] == "true" || t["junction"] == "roundabout" || (hw == "motorway" && t["oneway"] != "no") {
			ow = 1
		} else if t["oneway"] == "-1" {
			ow = -1
		}
		perW[w] = append(perW[w], wayRef{refs, float32(kmh), ow, hw != "" && !strings.HasPrefix(hw, "motorway") && !strings.HasSuffix(hw, "_link"), t["route"] == "ferry", label(t, hw)})
	}})
	var ways []wayRef
	var ids []int64
	for _, x := range perW {
		ways = append(ways, x...)
	}
	for _, w := range ways {
		ids = append(ids, w.refs...)
	}
	for _, x := range cands {
		for _, c := range x {
			ids = append(ids, c.node)
		}
	}
	sort.Slice(ids, func(a, b int) bool { return ids[a] < ids[b] })
	k := 0
	for i, v := range ids {
		if i == 0 || v != ids[k-1] {
			ids[k] = v
			k++
		}
	}
	ids = ids[:k]
	say("%d ruas jalan, %d titik", len(ways), len(ids))
	find := func(id int64) int32 {
		i := sort.Search(len(ids), func(i int) bool { return ids[i] >= id })
		if i < len(ids) && ids[i] == id {
			return int32(i)
		}
		return -1
	}
	// 2. koordinat dan nama tempat
	lat, lng := make([]float32, len(ids)), make([]float32, len(ids))
	var mu sync.Mutex
	type spot struct {
		Name, Kind string
		Lat, Lng   float64
	}
	var spots []spot
	offer := func(i int, la, lo float64, n string) {
		s := stops[i]
		mu.Lock()
		if d := dist(s.hintLat(), s.hintLng(), la, lo); d < 15000 && d < s.best {
			s.best, s.Found = d, n
			found[i] = [2]float64{la, lo}
		}
		mu.Unlock()
	}
	hints = make([][2]float64, len(stops))
	found = make([][2]float64, len(stops))
	for i, s := range stops {
		hints[i] = s.hint()
		found[i] = hints[i]
	}
	readPBF(pbf, handler{nodes: true, node: func(w int, id int64, la, lo float64, t Tags) {
		if i := find(id); i >= 0 {
			lat[i], lng[i] = float32(la), float32(lo)
		}
		if n := t["name"]; n != "" && (t["place"] != "" || t["highway"] == "motorway_junction" || t["amenity"] == "bus_station") {
			mu.Lock()
			spots = append(spots, spot{n, t["place"] + t["highway"] + t["amenity"], math.Round(la*1e5) / 1e5, math.Round(lo*1e5) / 1e5})
			mu.Unlock()
		}
		if n := t["name"]; n != "" && place(t) {
			for i, s := range stops {
				if math.Abs(la-hints[i][0]) < .14 && math.Abs(lo-hints[i][1]) < .14 && s.re != nil && s.re.MatchString(n) {
					offer(i, la, lo, n)
				}
			}
		}
	}})
	for _, x := range cands {
		for _, c := range x {
			if i := find(c.node); i >= 0 && lat[i] != 0 {
				offer(c.stop, float64(lat[i]), float64(lng[i]), c.name)
			}
		}
	}
	for i, s := range stops {
		s.Lat, s.Lng = found[i][0], found[i][1]
	}
	say("koordinat selesai")
	// 3. graf
	n := len(ids)
	stopOK := make([]bool, n)
	type link struct {
		a, b int32
		sec  float32
	}
	var links []link
	each := func(f func(a, b int32, sec float32, name int32)) {
		for _, w := range ways {
			for i := 1; i < len(w.refs); i++ {
				a, b := find(w.refs[i-1]), find(w.refs[i])
				if lat[a] == 0 || lat[b] == 0 {
					continue
				}
				sec := float32(dist(float64(lat[a]), float64(lng[a]), float64(lat[b]), float64(lng[b])) / float64(w.kmh) * 3.6)
				if w.oneway >= 0 {
					f(a, b, sec, w.name)
				}
				if w.oneway <= 0 {
					f(b, a, sec, w.name)
				}
				if w.access {
					stopOK[a], stopOK[b] = true, true
				}
			}
		}
		for _, l := range links {
			f(l.a, l.b, l.sec, 0)
			f(l.b, l.a, l.sec, 0)
		}
	}
	graph := func() (head, to []int32, sec []float32, nm []int32) {
		head = make([]int32, n+1)
		each(func(a, b int32, _ float32, _ int32) { head[a+1]++ })
		for i := 0; i < n; i++ {
			head[i+1] += head[i]
		}
		to, sec, nm = make([]int32, head[n]), make([]float32, head[n]), make([]int32, head[n])
		at := append([]int32{}, head[:n]...)
		each(func(a, b int32, s float32, k int32) { to[at[a]], sec[at[a]], nm[at[a]] = b, s, k; at[a]++ })
		return
	}
	head, to, sec, nm := graph()
	comp, size := scc(n, head, to)
	// Garis kapal sering berhenti di dermaga yang tidak menempel ke jalan umum. Ujungnya disambung ke jalan terdekat, paling jauh 3 km.
	for _, w := range ways {
		if !w.ferry {
			continue
		}
		for _, id := range []int64{w.refs[0], w.refs[len(w.refs)-1]} {
			e := find(id)
			if lat[e] == 0 || size[comp[e]] > 3000 {
				continue
			}
			best, d0 := int32(-1), 3000.0
			for i := 0; i < n; i++ {
				if stopOK[i] && size[comp[i]] > 3000 && math.Abs(float64(lat[i]-lat[e])) < .03 && math.Abs(float64(lng[i]-lng[e])) < .03 {
					if d := dist(float64(lat[e]), float64(lng[e]), float64(lat[i]), float64(lng[i])); d < d0 {
						d0, best = d, int32(i)
					}
				}
			}
			if best >= 0 {
				links = append(links, link{e, best, float32(d0 / 15 * 3.6)})
			}
		}
	}
	head, to, sec, nm = graph()
	comp, size = scc(n, head, to)
	say("%d dermaga disambung", len(links))
	ways, perW = nil, nil
	runtime.GC()
	say("graf %d sisi", len(to))
	// 4. halte ke jalan terdekat yang tersambung
	var wg sync.WaitGroup
	for _, s := range stops {
		wg.Add(1)
		go func(s *Stop) {
			defer wg.Done()
			s.node, s.snap = -1, 1e18
			for i := 0; i < n; i++ {
				if stopOK[i] && size[comp[i]] > 3000 && math.Abs(float64(lat[i])-s.Lat) < .1 && math.Abs(float64(lng[i])-s.Lng) < .1 {
					if d := dist(s.Lat, s.Lng, float64(lat[i]), float64(lng[i])); d < s.snap {
						s.snap, s.node = d, int32(i)
					}
				}
			}
		}(s)
	}
	wg.Wait()
	for _, s := range stops {
		d := dist(s.hintLat(), s.hintLng(), s.Lat, s.Lng)
		if s.node < 0 || s.snap > 700 || (s.re != nil && s.Found == "") || d > 5000 {
			fmt.Fprintf(os.Stderr, "  cek %s %s: ditemukan %q, geser %.1f km, ke jalan %.0f m\n", s.Key, s.Name, s.Found, d/1000, s.snap)
		}
	}
	// 5. jalur tiap ruas
	type leg struct{ a, b, pref string }
	legs := map[leg][]int32{}
	var want []leg
	routes := lines(os.Args[3])
	prefs := readPrefs("lewat.txt")
	for _, r := range routes {
		ks := strings.Split(r[4], ">")
		for i := 1; i < len(ks); i++ {
			for _, l := range []leg{{ks[i-1], ks[i], prefs.of(r[0], "A", ks[i-1], ks[i])}, {ks[i], ks[i-1], prefs.of(r[0], "B", ks[i], ks[i-1])}} {
				if _, ok := legs[l]; !ok {
					legs[l] = nil
					want = append(want, l)
				}
			}
		}
	}
	jobs := make(chan leg)
	for w := 0; w < workers-2; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s := newSearch(n, head, to, sec, lat, lng)
			for l := range jobs {
				p := s.follow(byKey[l.a].node, byKey[l.b].node, l.pref, names, nm, stopOK, comp, size)
				mu.Lock()
				legs[l] = p
				mu.Unlock()
			}
		}()
	}
	for _, l := range want {
		jobs <- l
	}
	close(jobs)
	wg.Wait()
	say("%d ruas dihitung", len(want))
	// 5b. jalur pengganti: ruas yang dipakai jalur utama dibuat tiga kali lebih mahal, lalu dicari lagi. Hanya bila argumen kelima diisi.
	alts := map[leg][]int32{}
	if len(os.Args) > 5 {
		jobs = make(chan leg)
		for w := 0; w < workers-2; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				s := newSearch(n, head, to, sec, lat, lng)
				s.used = make([]int32, n)
				for l := range jobs {
					s.mark++
					for _, v := range legs[l] {
						s.used[v] = s.mark
					}
					p := s.run(byKey[l.a].node, byKey[l.b].node)
					mu.Lock()
					alts[l] = p
					mu.Unlock()
				}
			}()
		}
		for _, l := range want {
			jobs <- l
		}
		close(jobs)
		wg.Wait()
		say("%d jalur pengganti dihitung", len(want))
	}
	// 6. keluaran
	cost := func(a, b int32) float64 {
		m := float32(math.MaxFloat32)
		for e := head[a]; e < head[a+1]; e++ {
			if to[e] == b && sec[e] < m {
				m = sec[e]
			}
		}
		return float64(m)
	}
	type outRoute struct {
		Code, Short, Service, Branch, Name, Rows, Old string
		Stops                                         []string
		At                                            []int
		Path, Secs                                    string
		Km                                            float64
		Points                                        int
		Roads                                         []road
	}
	nameAt := func(a, b int32) string {
		m, k := float32(math.MaxFloat32), int32(0)
		for e := head[a]; e < head[a+1]; e++ {
			if to[e] == b && sec[e] < m {
				m, k = sec[e], nm[e]
			}
		}
		return names[k]
	}
	var out []outRoute
	bad, total := 0, 0
	for _, r := range routes {
		ks := strings.Split(r[4], ">")
		old := []string{"", ""}
		if len(r) > 6 {
			copy(old, strings.Split(r[6], ","))
		}
		for dir := 0; dir < 2; dir++ {
			var ns []int32
			at := []int{0}
			ok := true
			for i := 1; i < len(ks); i++ {
				p := legs[leg{ks[i-1], ks[i], prefs.of(r[0], []string{"A", "B"}[dir], ks[i-1], ks[i])}]
				if len(p) < 2 {
					fmt.Fprintf(os.Stderr, "  GAGAL %s %s>%s\n", r[0], ks[i-1], ks[i])
					ok = false
					break
				}
				if len(ns) > 0 {
					p = p[1:]
				}
				ns = append(ns, p...)
				at = append(at, len(ns)-1)
			}
			if !ok {
				bad++
			} else {
				keep := simplify(ns, at, lat, lng, 12)
				pts, secs, idx := [][2]float64{}, []int{}, map[int]int{}
				t, m := 0.0, 0.0
				var roads []road
				for i := range ns {
					if i > 0 {
						t += cost(ns[i-1], ns[i])
						d := dist(float64(lat[ns[i-1]]), float64(lng[ns[i-1]]), float64(lat[ns[i]]), float64(lng[ns[i]]))
						m += d
						if v := nameAt(ns[i-1], ns[i]); len(roads) == 0 || roads[len(roads)-1].Name != v {
							roads = append(roads, road{v, d})
						} else {
							roads[len(roads)-1].M += d
						}
					}
					if keep[i] {
						idx[i] = len(pts)
						pts = append(pts, [2]float64{float64(lat[ns[i]]), float64(lng[ns[i]])})
						secs = append(secs, int(math.Round(t)))
					}
				}
				o := outRoute{Code: r[0] + []string{"-A", "-B"}[dir], Short: r[0], Service: r[1], Branch: r[2], Name: r[3], Rows: r[5], Old: old[dir], Stops: append([]string{}, ks...), Km: math.Round(m/100) / 10, Points: len(pts), Path: poly(pts), Secs: deltas(secs), Roads: roads}
				for _, a := range at {
					o.At = append(o.At, idx[a])
				}
				total += len(pts)
				out = append(out, o)
			}
			for i, j := 0, len(ks)-1; i < j; i, j = i+1, j-1 {
				ks[i], ks[j] = ks[j], ks[i]
			}
		}
	}
	if len(os.Args) > 5 {
		writeAlts(os.Args[5], routes, func(code, dir, a, b string) ([]int32, []int32) {
			l := leg{a, b, prefs.of(code, dir, a, b)}
			return legs[l], alts[l]
		}, cost, lat, lng, say)
	}
	if b, err := json.Marshal(spots); err == nil {
		check(os.WriteFile(os.Args[4]+".tempat", b, 0o644))
	}
	b, err := json.Marshal(map[string]any{"stops": stops, "routes": out})
	check(err)
	check(os.WriteFile(os.Args[4], b, 0o644))
	say("%d rute, %d gagal, %d titik, %d KB", len(out), bad, total, len(b)/1024)
}

var hints, found [][2]float64
var hintOf sync.Map

func (s *Stop) hintLat() float64 { return s.hint()[0] }
func (s *Stop) hintLng() float64 { return s.hint()[1] }
func (s *Stop) hint() [2]float64 {
	if v, ok := hintOf.Load(s); ok {
		return v.([2]float64)
	}
	v := [2]float64{s.Lat, s.Lng}
	hintOf.Store(s, v)
	return v
}

// ----- komponen terhubung kuat (Tarjan tanpa rekursi) -----
func scc(n int, head, to []int32) ([]int32, []int32) {
	comp, low, num := make([]int32, n), make([]int32, n), make([]int32, n)
	for i := range comp {
		comp[i] = -1
	}
	var size, st, call []int32
	next := append([]int32{}, head[:n]...)
	c := int32(0)
	for r := 0; r < n; r++ {
		if num[r] != 0 {
			continue
		}
		call = append(call, int32(r))
		for len(call) > 0 {
			v := call[len(call)-1]
			if num[v] == 0 {
				c++
				num[v], low[v] = c, c
				st = append(st, v)
			}
			if next[v] < head[v+1] {
				w := to[next[v]]
				next[v]++
				if num[w] == 0 {
					call = append(call, w)
				} else if comp[w] < 0 && num[w] < low[v] {
					low[v] = num[w]
				}
				continue
			}
			call = call[:len(call)-1]
			if len(call) > 0 {
				if u := call[len(call)-1]; low[v] < low[u] {
					low[u] = low[v]
				}
			}
			if low[v] == num[v] {
				k := int32(0)
				for {
					w := st[len(st)-1]
					st = st[:len(st)-1]
					comp[w] = int32(len(size))
					k++
					if w == v {
						break
					}
				}
				size = append(size, k)
			}
		}
	}
	return comp, size
}

// ----- A* -----
type item struct {
	n int32
	f float32
}
type pq []item

func (q pq) Len() int           { return len(q) }
func (q pq) Less(a, b int) bool { return q[a].f < q[b].f }
func (q pq) Swap(a, b int)      { q[a], q[b] = q[b], q[a] }
func (q *pq) Push(x any)        { *q = append(*q, x.(item)) }
func (q *pq) Pop() any          { o := *q; x := o[len(o)-1]; *q = o[:len(o)-1]; return x }

type search struct {
	head, to  []int32
	sec       []float32
	lat, lng  []float32
	g         []float32
	prev      []int32
	seen, end []int32
	run_      int32
	used      []int32 // simpul jalur utama; nil = tanpa penalti
	mark      int32
	weight    []float32 // pengali per nama jalan; nil = semua sama
	nm        []int32
}

func newSearch(n int, head, to []int32, sec, lat, lng []float32) *search {
	return &search{head: head, to: to, sec: sec, lat: lat, lng: lng, g: make([]float32, n), prev: make([]int32, n), seen: make([]int32, n), end: make([]int32, n)}
}
func (s *search) run(a, b int32) []int32 {
	if a < 0 || b < 0 {
		return nil
	}
	s.run_++
	r := s.run_
	low := float32(1)
	if s.weight != nil {
		low = likeFactor
	}
	h := func(x int32) float32 {
		return low * float32(dist(float64(s.lat[x]), float64(s.lng[x]), float64(s.lat[b]), float64(s.lng[b]))/80*3.6*.99)
	}
	q := &pq{{a, h(a)}}
	s.g[a], s.prev[a], s.seen[a] = 0, -1, r
	for q.Len() > 0 {
		v := heap.Pop(q).(item).n
		if s.end[v] == r {
			continue
		}
		s.end[v] = r
		if v == b {
			var p []int32
			for x := b; x >= 0; x = s.prev[x] {
				p = append(p, x)
			}
			for i, j := 0, len(p)-1; i < j; i, j = i+1, j-1 {
				p[i], p[j] = p[j], p[i]
			}
			return p
		}
		for e := s.head[v]; e < s.head[v+1]; e++ {
			w, c := s.to[e], s.sec[e]
			if s.used != nil && s.used[v] == s.mark && s.used[w] == s.mark {
				c *= 3
			}
			if s.weight != nil {
				c *= s.weight[s.nm[e]]
			}
			g := s.g[v] + c
			if s.seen[w] != r || g < s.g[w] {
				s.seen[w], s.g[w], s.prev[w] = r, g, v
				heap.Push(q, item{w, g + h(w)})
			}
		}
	}
	return nil
}

// ----- penyederhanaan dan pengodean -----
func simplify(ns []int32, fixed []int, lat, lng []float32, tol float64) []bool {
	keep := make([]bool, len(ns))
	xy := make([][2]float64, len(ns))
	for i, v := range ns {
		xy[i] = [2]float64{float64(lng[v]) * math.Cos(float64(lat[v])*math.Pi/180) * 111320, float64(lat[v]) * 110574}
	}
	var dp func(a, b int)
	dp = func(a, b int) {
		if b-a < 2 {
			return
		}
		m, k := -1.0, 0
		dx, dy := xy[b][0]-xy[a][0], xy[b][1]-xy[a][1]
		l := dx*dx + dy*dy
		for i := a + 1; i < b; i++ {
			px, py, t := xy[i][0]-xy[a][0], xy[i][1]-xy[a][1], 0.0
			if l > 0 {
				t = math.Max(0, math.Min(1, (px*dx+py*dy)/l))
			}
			if d := math.Hypot(px-t*dx, py-t*dy); d > m {
				m, k = d, i
			}
		}
		if m > tol || l == 0 {
			keep[k] = true
			dp(a, k)
			dp(k, b)
		}
	}
	keep[fixed[0]] = true
	for i := 1; i < len(fixed); i++ {
		keep[fixed[i]] = true
		dp(fixed[i-1], fixed[i])
	}
	return keep
}
func enc(b *strings.Builder, v int) {
	v <<= 1
	if v < 0 {
		v = ^v
	}
	for v >= 0x20 {
		b.WriteByte(byte(0x20|v&0x1f) + 63)
		v >>= 5
	}
	b.WriteByte(byte(v) + 63)
}
func poly(p [][2]float64) string {
	var b strings.Builder
	x, y := 0, 0
	for _, q := range p {
		la, lo := int(math.Round(q[0]*1e5)), int(math.Round(q[1]*1e5))
		enc(&b, la-x)
		enc(&b, lo-y)
		x, y = la, lo
	}
	return b.String()
}
func deltas(v []int) string {
	var b strings.Builder
	p := 0
	for _, x := range v {
		enc(&b, x-p)
		p = x
	}
	return b.String()
}
