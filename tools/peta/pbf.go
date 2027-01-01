package main

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"io"
	"os"
	"runtime"
	"sync"
)

// Pembaca berkas OSM PBF secukupnya, tanpa pustaka luar.

type buf struct{ b []byte }

func (p *buf) uv() uint64 { v, n := binary.Uvarint(p.b); p.b = p.b[n:]; return v }
func (p *buf) field() (int, int) {
	k := p.uv()
	return int(k >> 3), int(k & 7)
}
func (p *buf) bytes() []byte { n := p.uv(); v := p.b[:n]; p.b = p.b[n:]; return v }
func (p *buf) skip(w int) {
	switch w {
	case 0:
		p.uv()
	case 1:
		p.b = p.b[8:]
	case 2:
		p.bytes()
	case 5:
		p.b = p.b[4:]
	}
}
func zz(v uint64) int64 { return int64(v>>1) ^ -int64(v&1) }
func packed(b []byte, f func(uint64)) {
	p := buf{b}
	for len(p.b) > 0 {
		f(p.uv())
	}
}

type Tags map[string]string
type handler struct {
	node  func(w int, id int64, lat, lon float64, t Tags)
	way   func(w int, id int64, refs []int64, t Tags)
	nodes bool
	ways  bool
}

var workers = runtime.NumCPU()

func readPBF(path string, h handler) {
	f, err := os.Open(path)
	check(err)
	defer f.Close()
	jobs := make(chan []byte, workers*2)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for b := range jobs {
				block(w, inflate(b), h)
			}
		}(w)
	}
	var n4 [4]byte
	for {
		if _, err := io.ReadFull(f, n4[:]); err == io.EOF {
			break
		} else {
			check(err)
		}
		hd := make([]byte, binary.BigEndian.Uint32(n4[:]))
		_, err := io.ReadFull(f, hd)
		check(err)
		p, kind, size := buf{hd}, "", 0
		for len(p.b) > 0 {
			switch k, w := p.field(); k {
			case 1:
				kind = string(p.bytes())
			case 3:
				size = int(p.uv())
			default:
				p.skip(w)
			}
		}
		b := make([]byte, size)
		_, err = io.ReadFull(f, b)
		check(err)
		if kind == "OSMData" {
			jobs <- b
		}
	}
	close(jobs)
	wg.Wait()
}

func inflate(b []byte) []byte {
	p := buf{b}
	for len(p.b) > 0 {
		switch k, w := p.field(); k {
		case 1:
			return p.bytes()
		case 3:
			r, err := zlib.NewReader(bytes.NewReader(p.bytes()))
			check(err)
			out, err := io.ReadAll(r)
			check(err)
			return out
		default:
			p.skip(w)
		}
	}
	panic("blok PBF tidak dikenal")
}

func block(w int, b []byte, h handler) {
	p := buf{b}
	var st [][]byte
	var groups [][]byte
	gran, latOff, lonOff := int64(100), int64(0), int64(0)
	for len(p.b) > 0 {
		switch k, wt := p.field(); k {
		case 1:
			s := buf{p.bytes()}
			for len(s.b) > 0 {
				s.field()
				st = append(st, s.bytes())
			}
		case 2:
			groups = append(groups, p.bytes())
		case 17:
			gran = int64(p.uv())
		case 19:
			latOff = int64(p.uv())
		case 20:
			lonOff = int64(p.uv())
		default:
			p.skip(wt)
		}
	}
	for _, g := range groups {
		q := buf{g}
		for len(q.b) > 0 {
			k, wt := q.field()
			switch {
			case k == 2 && h.nodes:
				dense(w, q.bytes(), st, gran, latOff, lonOff, h)
			case k == 3 && h.ways:
				way(w, q.bytes(), st, h)
			default:
				q.skip(wt)
			}
		}
	}
}

func dense(w int, b []byte, st [][]byte, gran, latOff, lonOff int64, h handler) {
	p := buf{b}
	var ids, lats, lons []int64
	var kv []uint64
	for len(p.b) > 0 {
		switch k, wt := p.field(); k {
		case 1, 8, 9:
			var v int64
			var out []int64
			packed(p.bytes(), func(u uint64) { v += zz(u); out = append(out, v) })
			if k == 1 {
				ids = out
			} else if k == 8 {
				lats = out
			} else {
				lons = out
			}
		case 10:
			packed(p.bytes(), func(u uint64) { kv = append(kv, u) })
		default:
			p.skip(wt)
		}
	}
	j := 0
	for i, id := range ids {
		var t Tags
		for j < len(kv) && kv[j] != 0 {
			if t == nil {
				t = Tags{}
			}
			t[string(st[kv[j]])] = string(st[kv[j+1]])
			j += 2
		}
		j++
		h.node(w, id, 1e-9*float64(latOff+gran*lats[i]), 1e-9*float64(lonOff+gran*lons[i]), t)
	}
}

func way(w int, b []byte, st [][]byte, h handler) {
	p := buf{b}
	var id, ref int64
	var ks, vs []uint64
	var refs []int64
	for len(p.b) > 0 {
		switch k, wt := p.field(); k {
		case 1:
			id = int64(p.uv())
		case 2:
			packed(p.bytes(), func(u uint64) { ks = append(ks, u) })
		case 3:
			packed(p.bytes(), func(u uint64) { vs = append(vs, u) })
		case 8:
			packed(p.bytes(), func(u uint64) { ref += zz(u); refs = append(refs, ref) })
		default:
			p.skip(wt)
		}
	}
	t := Tags{}
	for i := range ks {
		t[string(st[ks[i]])] = string(st[vs[i]])
	}
	h.way(w, id, refs, t)
}
