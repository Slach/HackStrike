package main

import (
	"math"
	"strconv"
	"strings"
	"testing"
)

// Тесты файла уровня firebird_ai.json (ГДД §18.2, §18.13): карта проходит
// общий валидатор, данные этажей на месте, геометрия сходится с
// навигационной сеткой и физикой игрока.

func mustParseCoopMap(t *testing.T) *gameMap {
	t.Helper()
	m, err := parseGameMap(firebirdAIJSON)
	if err != nil {
		t.Fatalf("firebird_ai.json is broken: %v", err)
	}
	return m
}

var firebirdFloors = []int{1, 0, -1, -2, -3, -4, -5, -6, -7, -8}

// floorNumberIndex — индекс этажа по номеру в списке этажей уровня.
func floorNumberIndex(m *gameMap, n int) int {
	for i := range m.Floors {
		if m.Floors[i].N == n {
			return i
		}
	}
	return -1
}

// TestFirebirdMapValid — этажи 1, 0, −1…−8 с y = 6n и полными данными;
// нужные типы пропсов на месте; кабели только под прямым углом (ревью
// владельца 2026-11-29); кодов в карте нет (§18.6).
func TestFirebirdMapValid(t *testing.T) {
	m := mustParseCoopMap(t)
	if m.Name != "firebird_ai" || m.Mode != "coop" || len(m.Floors) != len(firebirdFloors) {
		t.Fatalf("name=%q mode=%q floors=%d", m.Name, m.Mode, len(m.Floors))
	}
	for i, n := range firebirdFloors {
		f := &m.Floors[i]
		if f.N != n || f.Y != 6*float64(n) {
			t.Errorf("floor %d: n=%d y=%v", i, f.N, f.Y)
		}
		if f.Label == "" || f.Name == "" || f.Obj == "" || f.Story == "" {
			t.Errorf("floor %d: missing text data: %+v", n, f)
		}
		if len(f.Spawn) == 0 || len(f.Safe) == 0 || f.Goal == ([3]float64{}) {
			t.Errorf("floor %d: need spawn, safe and goal", n)
		}
		if i < len(firebirdFloors)-1 && f.Key == ([3]float64{}) {
			t.Errorf("floor %d: no key point (where the next gate code lies)", n)
		}
		if f.Wave.Base <= 0 || f.Wave.Mix[0]+f.Wave.Mix[1]+f.Wave.Mix[2] != 100 {
			t.Errorf("floor %d: bad wave %+v", n, f.Wave)
		}
	}
	kinds := map[string]int{}
	for _, p := range m.props {
		kinds[p.Kind]++
	}
	for _, k := range []string{"terminal", "switch", "door", "keypad", "cable", "droidport", "camera", "archive", "relay", "radio", "breaker"} {
		if kinds[k] == 0 {
			t.Errorf("no props of kind %q", k)
		}
	}
	// §18.6 (ревизия 2026-12-19): записок в уровне нет — спуск через механизм этажа
	if kinds["note"] != 0 {
		t.Errorf("level must carry no notes, got %d", kinds["note"])
	}
	gates := map[string]int{}
	for _, n := range firebirdFloors {
		if n == 0 || n < -7 {
			continue // 0-й — без спуска, −8-й — последний
		}
		if gate := m.Floors[floorNumberIndex(m, n)].Gate; gate != "pass" && gate != "relay" && gate != "breaker" {
			t.Errorf("floor %d: gate = %q, want pass|relay|breaker", n, gate)
		} else {
			gates[m.Floors[floorNumberIndex(m, n)].Gate]++
		}
	}
	if gates["pass"] != 4 || gates["relay"] != 3 || gates["breaker"] != 1 {
		t.Errorf("gate mix = %v, want 4 pass / 3 relay / 1 breaker", gates)
	}
	cables := 0
	for _, p := range m.props {
		if p.Code != "" {
			t.Errorf("prop %s carries a code: the map must not (codes are generated per match)", p.ID)
		}
		if p.Kind != "cable" || len(p.Points) < 2 {
			continue
		}
		cables++
		for i := 1; i < len(p.Points); i++ {
			if a, b := p.Points[i-1], p.Points[i]; a[0] != b[0] && a[2] != b[2] {
				t.Errorf("cable %s: diagonal segment %v -> %v", p.ID, a, b)
			}
		}
	}
	if cables < 40 {
		t.Errorf("too few cables with points: %d", cables)
	}
	if strings.Contains(string(firebirdAIJSON), `"code"`) {
		t.Errorf("firebird_ai.json contains a \"code\" field")
	}
	if len(m.Dialogue) == 0 {
		t.Fatalf("dialogue nodes missing from the level file")
	}
	for id, n := range m.Dialogue {
		nexts := []string{n.Next}
		for _, o := range n.Options {
			nexts = append(nexts, o.Next)
		}
		for _, nx := range nexts {
			if nx == "" || nx == "puzzle" {
				continue // puzzle — сигнал показать пятнашки, не узел
			}
			if _, ok := m.Dialogue[nx]; !ok {
				t.Errorf("dialogue %s -> missing node %q", id, nx)
			}
		}
	}
}

// TestFirebirdReachable — с улицы (спавн) по навигационной сетке достижимы
// чекпойнт, цель и записка каждого этажа, все терминалы, коммутаторы,
// клавиатуры, порты дроидов, архив и радио-точка: лестницы связывают этажи.
func TestFirebirdReachable(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	g := w.cp.nav
	src, ok := g.nodeNear(vec3(w.m.Spawns["0"][0]))
	if !ok {
		t.Fatalf("no nav node at the street spawn")
	}
	reach := g.reachable(src, func(navPt) bool { return true })
	has := func(p [3]float64, what string) {
		t.Helper()
		n, ok := g.nearNode(vec3(p), 3) // радиус 1,5 м: устройство может стоять вплотную к стене
		if !ok || !reach[n] {
			t.Errorf("%s %v unreachable from the street (node %v, found %v)", what, p, n, ok)
		}
	}
	for i := range w.m.Floors {
		f := &w.m.Floors[i]
		for _, s := range f.Spawn {
			has(s, "checkpoint "+f.Label)
		}
		has(f.Goal, "goal "+f.Label)
		if f.Key != ([3]float64{}) {
			has(f.Key, "key "+f.Label)
		}
	}
	for _, p := range w.m.props {
		switch p.Kind {
		case "terminal", "switch", "keypad", "droidport", "note", "archive", "radio", "relay":
			has(p.Pos, p.Kind+" "+p.ID)
		}
	}
}

// cornerCells — клетки спуска по углам (ГДД §18.4, §18.13): пролет u → u−1,
// клетка x0…x0+4, z0…z0+12,4; mir — дверь на −z (южные углы).
var cornerCells = []struct {
	u                     int
	x0, z0, cx, here, mid float64
}{
	{1, 61, 18.5, 63, 18.5 + 10.9, 18.5 + 1.5},
	{0, 19, 52.6, 21, 52.6 + 1.5, 52.6 + 10.9},
	{-1, 19, 19, 21, 19 + 10.9, 19 + 1.5},
	{-2, 61, 52.6, 63, 52.6 + 1.5, 52.6 + 10.9},
	{-3, 19, 19, 21, 19 + 10.9, 19 + 1.5},
	{-4, 19, 52.6, 21, 52.6 + 1.5, 52.6 + 10.9},
	{-5, 61, 18.5, 63, 18.5 + 10.9, 18.5 + 1.5},
	{-6, 61, 52.6, 63, 52.6 + 1.5, 52.6 + 10.9},
	{-7, 61, 18.5, 63, 18.5 + 10.9, 18.5 + 1.5},
}

// TestFirebirdStairs — лестницы по углам: в каждой клетке с верхней
// площадки можно спуститься на промежуточную и на нижнюю площадку этажом
// ниже; на каждой ступени есть опора со свободным столбом над ней.
func TestFirebirdStairs(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	g := w.cp.nav
	for _, c := range cornerCells {
		y := float64(6 * c.u)
		landing, ok := g.nodeNear(vec3{c.cx, y, c.here})
		if !ok {
			t.Fatalf("cell %d→%d: no node on the top landing", c.u, c.u-1)
		}
		reach := g.reachable(landing, func(p navPt) bool {
			return p.x() > c.x0+0.3 && p.x() < c.x0+3.7 && p.z() > c.z0+0.3 && p.z() < c.z0+12.1
		})
		must := func(p vec3, what string) {
			t.Helper()
			nd, ok := g.nodeNear(p)
			if !ok || !reach[nd] {
				t.Errorf("cell %d→%d: %s %v not reachable from the landing (node %v found %v)", c.u, c.u-1, what, p, nd, ok)
			}
		}
		must(vec3{c.cx, y - 3.5, c.mid}, "mid landing")
		must(vec3{c.cx, y - 6, c.here}, "bottom landing")
		// и обратно: с нижней площадки — наверх
		below, ok := g.nodeNear(vec3{c.cx, y - 6, c.here})
		if !ok {
			t.Fatalf("cell %d→%d: no node on the bottom landing", c.u, c.u-1)
		}
		up := g.reachable(below, func(p navPt) bool {
			return p.x() > c.x0+0.3 && p.x() < c.x0+3.7 && p.z() > c.z0+0.3 && p.z() < c.z0+12.1
		})
		if nd, _ := g.nodeNear(vec3{c.cx, y, c.here}); !up[nd] {
			t.Errorf("cell %d→%d: top landing not reachable from below", c.u, c.u-1)
		}
	}
	// каждая ступень стоябельна: есть узел с опорой на её верху
	for _, c := range w.m.Colliders {
		if c.Kind != "stair" {
			continue
		}
		found := false
		for ix := int(c.Min[0] / navCell); ix <= int(c.Max[0]/navCell) && !found; ix++ {
			for iz := int(c.Min[2] / navCell); iz <= int(c.Max[2]/navCell) && !found; iz++ {
				for _, top := range g.cells[navKey{ix, iz}] {
					if math.Abs(float64(top)/100-c.Max[1]) < 0.01 {
						found = true
						break
					}
				}
			}
		}
		if !found {
			t.Errorf("stair %v..%v has no standable node on top", c.Min, c.Max)
		}
	}
}

// TestFirebirdRespawnClear — чекпойнт каждого этажа и точки спавна стоят на
// полу и со свободным столбом: респаун внутри геометрии невозможен.
func TestFirebirdRespawnClear(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	check := func(p [3]float64, what string) {
		t.Helper()
		body := aabb{
			min: vec3{p[0] - 0.35, p[1] + 0.05, p[2] - 0.35},
			max: vec3{p[0] + 0.35, p[1] + playerHeight, p[2] + 0.35},
		}
		if w.m.staticBlocked(body) {
			t.Errorf("%s %v is inside geometry", what, p)
		}
		below := aabb{min: vec3{p[0] - 0.3, p[1] - 0.1, p[2] - 0.3}, max: vec3{p[0] + 0.3, p[1] + 0.001, p[2] + 0.3}}
		if !w.m.overlapsAny(below) {
			t.Errorf("%s %v has no floor directly below", what, p)
		}
	}
	for _, s := range w.m.teamSpawns(0) {
		check(s, "street spawn")
	}
	for i := range w.m.Floors {
		for _, s := range w.m.Floors[i].Spawn {
			check(s, "checkpoint "+w.m.Floors[i].Label)
		}
	}
}

// TestFirebirdDroidStaysOnFloor — дроид с порта обходит весь свой этаж
// (кольцо и все четыре квадранта), не заходит в безопасные зоны и не
// попадает на чужой этаж.
func TestFirebirdDroidStaysOnFloor(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	g := w.cp.nav
	for f := range w.m.Floors {
		y := w.m.Floors[f].Y
		src, ok := g.nodeNear(droidPortPos(w, firebirdFloors[f], "a"))
		if !ok {
			t.Fatalf("floor %d: no node at droidport a", f)
		}
		reach := g.reachable(src, w.droidAllow(f))
		for n := range reach {
			if fi := w.coopFloorOf(n.y()); fi != f || w.coopInSafe(fi, n.x(), n.z()) {
				t.Fatalf("floor %d: droid may stand at %v (floor %d)", f, n, fi)
			}
		}
		for _, p := range [][2]float64{{30.7, 46.9}, {53.3, 31.5}, {24, 24}, {60, 24}, {24, 58}, {60, 58}, {42.5, 43}, {46.5, 36}} {
			n, ok := g.nodeNear(vec3{p[0], y, p[1]})
			if !ok || !reach[n] {
				t.Errorf("floor %s: droid cannot reach %v (node %v found %v)", w.m.Floors[f].Label, p, n, ok)
			}
		}
		// площадки клеток этого этажа — безопасные зоны, дроид туда не заходит
		for _, c := range cornerCells {
			if c.u != firebirdFloors[f] && c.u-1 != firebirdFloors[f] {
				continue
			}
			n, _ := g.nodeNear(vec3{c.cx, y, c.here})
			if reach[n] {
				t.Errorf("floor %s: droid path leads into the stair landing %v", w.m.Floors[f].Label, c.cx)
			}
		}
	}
}

// droidPortPos — позиция порта этажа (суффикс id: a…d) из данных карты.
func droidPortPos(w *world, n int, sfx string) vec3 {
	id := "dp" + strconv.Itoa(n) + sfx
	for _, p := range w.m.props {
		if p.ID == id {
			return p.Pos
		}
	}
	return vec3{}
}

// Уличные декорации — не сетевые устройства (§18.2, баг owner 2026-12-20):
// разметка/фонари/машины у входа не должны попадать в граф и перехватывать
// джек-ин (space у ENTRY-S вёл в STRIPE0).
func TestCoopStreetDecorNotDevices(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	for id, d := range w.cyber.devices {
		switch d.kind {
		case "sign", "arch", "lamp", "car", "crate", "stripe":
			t.Fatalf("street decor %s (%s) must not be a cyber device", id, d.kind)
		}
	}
}

// Uplink (0-й этаж) — сервер под защитой ИИ с матча (§18.11 rev 2026-12-20):
// спорный узел и станция быстрой расшифровки ×3 после trojan'а команды.
func TestCoopUplinkAIOwned(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	d := w.cyber.devices["uplink"]
	if d == nil {
		t.Fatalf("uplink must exist on the coop map")
	}
	if d.owner != aiID {
		t.Fatalf("uplink must start owned by the AI defender: owner=%d", d.owner)
	}
	if w.cyber.devices["ai_core"].owner == aiID && !w.cyber.devices["ai_core"].local {
		t.Fatalf("ai_core is local-only: ownership rule must not leak to it")
	}
}
