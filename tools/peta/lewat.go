package main

import (
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
)

type road struct {
	Name string
	M    float64
}

// lewat.txt: kode|arah|ruas|jalan. Arah A, B, atau *; ruas "CPT>CGK" atau *.
// Isi kolom jalan dipisah " ; ": pola nama jalan yang diutamakan, "!pola" untuk dihindari, "@lintang,bujur" untuk titik yang wajib dilewati.
type prefTable [][]string

func readPrefs(file string) prefTable {
	if _, err := os.Stat(file); err != nil {
		return nil
	}
	return lines(file)
}
func (t prefTable) of(code, dir, a, b string) string {
	for _, f := range t {
		if (f[0] == code) && (f[1] == "*" || f[1] == dir) && (f[2] == "*" || f[2] == a+">"+b) {
			return strings.Join(f[3:], "|")
		}
	}
	return ""
}

const (
	likeFactor  = .4
	avoidFactor = 6
)

// follow mencari jalur tercepat yang mengutamakan jalan pilihan dan melewati titik wajib. Tanpa pilihan, hasilnya sama dengan run.
func (s *search) follow(a, b int32, pref string, names []string, nm []int32, stopOK []bool, comp, size []int32) []int32 {
	if pref == "" {
		return s.run(a, b)
	}
	s.weight = make([]float32, len(names))
	for i := range s.weight {
		s.weight[i] = 1
	}
	s.nm = nm
	var via []int32
	for _, p := range strings.Split(pref, " ; ") {
		p = strings.TrimSpace(p)
		if p[0] == '@' {
			ll := strings.Split(p[1:], ",")
			la, err := strconv.ParseFloat(ll[0], 64)
			check(err)
			lo, err := strconv.ParseFloat(ll[1], 64)
			check(err)
			best, d0 := int32(-1), 1e18
			for i := range stopOK {
				if stopOK[i] && size[comp[i]] > 3000 && math.Abs(float64(s.lat[i])-la) < .05 && math.Abs(float64(s.lng[i])-lo) < .05 {
					if d := dist(la, lo, float64(s.lat[i]), float64(s.lng[i])); d < d0 {
						d0, best = d, int32(i)
					}
				}
			}
			via = append(via, best)
			continue
		}
		f := float32(likeFactor)
		if p[0] == '!' {
			f, p = avoidFactor, p[1:]
		}
		re := regexp.MustCompile("(?i)" + p)
		for i, n := range names {
			if n != "" && re.MatchString(n) {
				s.weight[i] = f
			}
		}
	}
	var out []int32
	for _, v := range append(via, b) {
		p := s.run(a, v)
		if len(p) == 0 {
			out = nil
			break
		}
		if len(out) > 0 {
			p = p[1:]
		}
		out, a = append(out, p...), v
	}
	s.weight = nil
	return out
}
