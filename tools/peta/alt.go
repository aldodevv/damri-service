package main

import (
	"encoding/json"
	"math"
	"os"
	"strings"
)

type altRoute struct {
	Code       string
	At         []int
	Extra      []int // menit tambahan kumulatif di tiap halte dibanding jalur utama
	Km         float64
	Path, Secs string
	Points     int
}

// Jalur pengganti satu rute. Ruas tanpa pengganti yang wajar (lebih dari 1,7 kali waktu semula, atau 70% jalannya sama) tetap memakai jalur utama.
func writeAlts(file string, routes [][]string, get func(code, dir, a, b string) ([]int32, []int32), cost func(a, b int32) float64, lat, lng []float32, say func(string, ...any)) {
	length := func(p []int32, on map[int32]bool) (m, shared, sec float64) {
		for i := 1; i < len(p); i++ {
			d := dist(float64(lat[p[i-1]]), float64(lng[p[i-1]]), float64(lat[p[i]]), float64(lng[p[i]]))
			m += d
			sec += cost(p[i-1], p[i])
			if on[p[i-1]] && on[p[i]] {
				shared += d
			}
		}
		return
	}
	var out []altRoute
	for _, r := range routes {
		ks := strings.Split(r[4], ">")
		for dir := 0; dir < 2; dir++ {
			var ns []int32
			at, extra, changed, ok := []int{0}, []int{0}, false, true
			for i := 1; i < len(ks); i++ {
				p, q := get(r[0], []string{"A", "B"}[dir], ks[i-1], ks[i])
				if len(p) < 2 {
					ok = false
					break
				}
				on := map[int32]bool{}
				for _, v := range p {
					on[v] = true
				}
				_, _, base := length(p, nil)
				add := 0
				if len(q) > 1 {
					if m, sh, t := length(q, on); t <= base*1.7+600 && sh < m*.7 {
						p, changed, add = q, true, int(math.Max(1, math.Ceil((t-base)/60)))
					}
				}
				extra = append(extra, extra[len(extra)-1]+add)
				if len(ns) > 0 {
					p = p[1:]
				}
				ns = append(ns, p...)
				at = append(at, len(ns)-1)
			}
			if ok && changed {
				keep := simplify(ns, at, lat, lng, 25)
				pts, secs, idx, t, m := [][2]float64{}, []int{}, map[int]int{}, 0.0, 0.0
				for i := range ns {
					if i > 0 {
						t += cost(ns[i-1], ns[i])
						m += dist(float64(lat[ns[i-1]]), float64(lng[ns[i-1]]), float64(lat[ns[i]]), float64(lng[ns[i]]))
					}
					if keep[i] {
						idx[i] = len(pts)
						pts = append(pts, [2]float64{float64(lat[ns[i]]), float64(lng[ns[i]])})
						secs = append(secs, int(math.Round(t)))
					}
				}
				o := altRoute{Code: r[0] + []string{"-A", "-B"}[dir], Extra: extra, Km: math.Round(m/100) / 10, Points: len(pts), Path: poly(pts), Secs: deltas(secs)}
				if len(r) > 6 {
					if old := strings.Split(r[6], ","); dir < len(old) && old[dir] != "" {
						o.Code = old[dir]
					}
				}
				for _, a := range at {
					o.At = append(o.At, idx[a])
				}
				out = append(out, o)
			}
			for i, j := 0, len(ks)-1; i < j; i, j = i+1, j-1 {
				ks[i], ks[j] = ks[j], ks[i]
			}
		}
	}
	b, err := json.Marshal(out)
	check(err)
	check(os.WriteFile(file, b, 0o644))
	say("%d jalur pengganti, %d KB", len(out), len(b)/1024)
}
