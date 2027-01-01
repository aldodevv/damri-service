package main

import (
	"bufio"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Daftar nama tempat untuk pencarian pintar: go run . tempat <indonesia.osm.pbf> <keluar.tsv>

type Tempat struct {
	name, kind string
	weight     int
	lat, lon   float64
	node       int64
}

// fungsi untuk memilih tempat yang biasa dicari orang; bobot besar tampil lebih dulu
func jenisTempat(t Tags) (string, int) {
	switch t["place"] {
	case "city":
		return "CITY", 9
	case "town":
		return "TOWN", 7
	case "suburb":
		return "AREA", 5
	case "village":
		return "AREA", 2
	case "island":
		return "TOURISM", 3
	}
	switch {
	case t["aeroway"] == "aerodrome" && t["iata"] != "":
		return "AIRPORT", 8
	case t["railway"] == "station" && t["station"] != "subway":
		return "STATION", 6
	case t["amenity"] == "ferry_terminal":
		return "PORT", 5
	case t["amenity"] == "bus_station":
		return "TERMINAL", 5
	case t["shop"] == "mall":
		return "MALL", 5
	case t["amenity"] == "university":
		return "CAMPUS", 4
	case t["amenity"] == "hospital":
		return "HOSPITAL", 3
	case t["tourism"] == "attraction", t["tourism"] == "theme_park", t["tourism"] == "zoo", t["tourism"] == "museum":
		return "TOURISM", 3
	case t["natural"] == "beach":
		return "TOURISM", 3
	}
	return "", 0
}

var rapi = regexp.MustCompile(`\s+`)

func namaTempat(t Tags) string {
	n := t["name:id"]
	if n == "" {
		n = t["name"]
	}
	n = strings.TrimSpace(rapi.ReplaceAllString(n, " "))
	if l := len([]rune(n)); l < 3 || l > 60 || strings.ContainsAny(n, "<>\\|\"") {
		return ""
	}
	return n
}

func tempat(pbf, out string) {
	var mu sync.Mutex
	var all, ways []Tempat
	readPBF(pbf, handler{nodes: true, ways: true,
		node: func(_ int, _ int64, lat, lon float64, t Tags) {
			if t == nil {
				return
			}
			if k, w := jenisTempat(t); k != "" {
				if n := namaTempat(t); n != "" {
					mu.Lock()
					all = append(all, Tempat{n, k, w, lat, lon, 0})
					mu.Unlock()
				}
			}
		},
		way: func(_ int, _ int64, refs []int64, t Tags) {
			if k, w := jenisTempat(t); k != "" && len(refs) > 0 {
				if n := namaTempat(t); n != "" {
					mu.Lock()
					ways = append(ways, Tempat{n, k, w, 0, 0, refs[0]})
					mu.Unlock()
				}
			}
		}})
	need := map[int64][]int{}
	for i, w := range ways {
		need[w.node] = append(need[w.node], i)
	}
	readPBF(pbf, handler{nodes: true, node: func(_ int, id int64, lat, lon float64, _ Tags) {
		for _, i := range need[id] {
			ways[i].lat, ways[i].lon = lat, lon
		}
	}})
	for _, w := range ways {
		if w.lat != 0 {
			all = append(all, w)
		}
	}
	sort.Slice(all, func(i, j int) bool {
		a, b := all[i], all[j]
		if a.weight != b.weight {
			return a.weight > b.weight
		}
		if a.name != b.name {
			return a.name < b.name
		}
		return a.lat < b.lat
	})
	f, err := os.Create(out)
	check(err)
	w := bufio.NewWriter(f)
	for _, p := range all {
		fmt.Fprintf(w, "%s\t%s\t%d\t%.4f\t%.4f\n", p.name, p.kind, p.weight, p.lat, p.lon)
	}
	check(w.Flush())
	check(f.Close())
}
