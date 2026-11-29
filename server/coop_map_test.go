package main

import (
	"math"
	"testing"
)

// TestCoopMapValid — генератор выдаёт карту, которую принимает общий
// валидатор (проёмы, ступени ≤0.5, спавны, связи пропсов).
func TestCoopMapValid(t *testing.T) {
	data, _ := buildCoopMap()
	m, err := parseGameMap(data)
	if err != nil {
		t.Fatalf("coop map invalid: %v", err)
	}
	if m.Mode != "coop" || len(m.Floors) != coopFloors {
		t.Fatalf("mode=%q floors=%d", m.Mode, len(m.Floors))
	}
	kinds := map[string]int{}
	for _, p := range m.props {
		kinds[p.Kind]++
	}
	t.Logf("colliders=%d props=%d kinds=%v", len(m.Colliders), len(m.props), kinds)
	for _, k := range []string{"terminal", "switch", "door", "keypad", "droidport", "emp", "relay", "lift", "liftbtn", "bridge", "pit", "archive", "core", "cable", "gas", "fire", "valve"} {
		if kinds[k] == 0 {
			t.Errorf("no props of kind %q", k)
		}
	}
}

// TestCoopGridMatchesColliders — каждая проходимая клетка сетки свободна
// от геометрии (игрок в центре не зажат), каждая клетка-стена — занята:
// сетка навигации и физика описывают один этаж.
func TestCoopGridMatchesColliders(t *testing.T) {
	_, grids := buildCoopMap()
	m := mustBuildCoopMap1()
	for f, g := range grids {
		top := coopFloorTop(f)
		free, walls := 0, 0
		for cx := 0; cx < coopN; cx++ {
			for cz := 0; cz < coopN; cz++ {
				x, z := coopCellCenter(cx, cz)
				pos := vec3{x, top, z}
				blocked := m.overlapsAny(playerBoxAt(pos))
				if g.w[cx][cz] {
					walls++
					if !blocked {
						t.Errorf("floor %d wall cell (%d,%d) is not blocked by geometry", f+1, cx, cz)
					}
					continue
				}
				if g.pit[cx][cz] {
					continue
				}
				free++
				if blocked {
					t.Errorf("floor %d walkable cell (%d,%d) is blocked by geometry", f+1, cx, cz)
				}
			}
		}
		t.Logf("floor %d: free=%d walls=%d", f+1, free, walls)
	}
}

func mustBuildCoopMap1() *gameMap {
	m, _ := mustBuildCoopMap()
	return m
}

// TestCoopReachable — с площадки прибытия достижимы порты дроидов,
// клетка двери шлюза и сам тамбур (спуск), на ядре — центр.
func TestCoopReachable(t *testing.T) {
	_, grids := buildCoopMap()
	for f, g := range grids {
		last := f == coopFloors-1
		arrival := coopCellIdx{8, 11}
		if f%2 == 0 {
			arrival = coopCellIdx{8, 5}
		}
		want := []coopCellIdx{{1, 1}, {15, 1}, {1, 15}, {15, 15}, {8, 8}}
		if !last {
			want = append(want, coopCellIdx{8, 10}, coopCellIdx{8, 6}) // обе линии дверей/карманов
		}
		reach := g.reach(arrival)
		for _, k := range want {
			if !g.walk(k.cx, k.cz) {
				t.Errorf("floor %d: key cell (%d,%d) is not walkable", f+1, k.cx, k.cz)
			} else if !reach[k] {
				t.Errorf("floor %d: key cell (%d,%d) unreachable from arrival", f+1, k.cx, k.cz)
			}
		}
	}
}

// TestCoopStairsClimbable — по ступеням каждого марша можно подняться с
// пола нижнего этажа до пола верхнего шагом ≤ autostep (0.55), и над
// каждой ступенью свободно на рост игрока (e2e: у кромки проёма игрок
// застревал — голова не влезала под плиту, а шагнуть вниз мешала она же).
func TestCoopStairsClimbable(t *testing.T) {
	m := mustBuildCoopMap1()
	for f := range coopFloorSpec {
		if coopFloorSpec[f].link != "stairs" {
			continue
		}
		top := coopFloorTop(f)
		x := 22.5 // марш — у западной стены тамбура
		prev := coopFloorTop(f + 1)
		z := 43.5
		if f%2 != 0 {
			z = 7.5
		}
		for k := 0; k < 10; k++ {
			// верх ступени этого марша под точкой (x, z)
			best := -1.0
			for _, c := range m.Colliders {
				if c.Kind != "stair" || c.Max[1] < coopFloorTop(f+1)-0.01 || c.Max[1] > top+0.01 {
					continue // ступени только этого марша (XZ у всех этажей одинаковы)
				}
				if x >= c.Min[0] && x <= c.Max[0] && z >= c.Min[2] && z <= c.Max[2] && c.Max[1] > best {
					best = c.Max[1]
				}
			}
			if best < 0 {
				t.Fatalf("floor %d: no stair at step %d", f+1, k)
			}
			if best-prev > autostepHeight+1e-9 {
				t.Errorf("floor %d step %d: rise %.2f > autostep %.2f", f+1, k, best-prev, autostepHeight)
			}
			prev = best
			// столб над ступенью свободен от геометрии на рост игрока
			body := aabb{min: vec3{x - playerHalf, best + 0.01, z - playerHalf}, max: vec3{x + playerHalf, best + playerHeight, z + playerHalf}}
			for _, c := range m.Colliders {
				if c.Kind == "stair" {
					continue
				}
				if boxesOverlap(body, aabb{min: vec3(c.Min), max: vec3(c.Max)}) {
					t.Errorf("floor %d step %d: no headroom — collider %v..%v in the player column", f+1, k, c.Min, c.Max)
				}
			}
			if f%2 == 0 {
				z--
			} else {
				z++
			}
		}
		if top-prev > autostepHeight+1e-9 {
			t.Errorf("floor %d: last step to floor rise %.2f", f+1, top-prev)
		}
	}
}

// TestCoopBotsStayOutOfArrival — карман прибытия для дроидов закрыт, а до
// входа в него путь есть (плейтест: волна поджидала игрока на респауне).
func TestCoopBotsStayOutOfArrival(t *testing.T) {
	_, grids := buildCoopMap()
	for f, g := range grids {
		arrival := coopArrivalCell(f)
		south := f%2 == 0
		lo, hi := 11, 15
		if south {
			lo, hi = 1, 5
		}
		if f == coopFloors-1 {
			lo, hi = 1, 15
		}
		for cx := 7; cx <= 9; cx++ {
			for cz := lo; cz <= hi; cz++ {
				if f == coopFloors-1 && cz >= 6 && cz <= 10 {
					continue // на ядре между карманами — зал
				}
				if g.walk(cx, cz) && !g.safe[cx][cz] {
					t.Errorf("floor %d: arrival cell (%d,%d) is not a safe zone", f+1, cx, cz)
				}
			}
		}
		if g.botWalk(arrival.cx, arrival.cz) {
			t.Errorf("floor %d: droid may stand in the arrival cell", f+1)
		}
		// всё, куда игрок попадает с площадки прибытия вне безопасной зоны,
		// доступно и дроиду из порта; безопасная зона для дроида закрыта
		port := coopCellIdx{1, 1}
		reach, reachBot := g.reach(arrival), g.botReach(port)
		for c := range reach {
			_, bot := reachBot[c]
			if bot == g.safe[c.cx][c.cz] {
				t.Errorf("floor %d: cell (%d,%d) safe=%v droidReach=%v", f+1, c.cx, c.cz, g.safe[c.cx][c.cz], bot)
			}
		}
		if len(g.pathBot(port, arrival)) != 0 {
			t.Errorf("floor %d: droid path leads into the arrival pocket", f+1)
		}
	}
}

// TestCoopMapDeterministic — генератор вызывается на каждый /api/map?mode=coop
// и строит сетку для навигации: байты карты обязаны совпадать (никаких
// зависимостей от порядка итерации map или часов).
func TestCoopMapDeterministic(t *testing.T) {
	a, ga := buildCoopMap()
	b, gb := buildCoopMap()
	if string(a) != string(b) {
		t.Fatalf("coop map JSON differs between two generator runs")
	}
	for f := range ga {
		if ga[f].w != gb[f].w || ga[f].pit != gb[f].pit || ga[f].safe != gb[f].safe {
			t.Fatalf("floor %d grid differs between runs", f+1)
		}
	}
}

// TestCoopCablesOrthogonal — трассы кабелей коопа сгибаются только под
// прямыми углами: у каждой пары соседних точек совпадает X или Z
// (ревью владельца: «кабели … должны сгибаться под прямым углом»).
func TestCoopCablesOrthogonal(t *testing.T) {
	data, _ := buildCoopMap()
	m, err := parseGameMap(data)
	if err != nil {
		t.Fatalf("coop map invalid: %v", err)
	}
	n := 0
	for _, p := range m.props {
		if p.Kind != "cable" || len(p.Points) < 2 {
			continue
		}
		n++
		for i := 1; i < len(p.Points); i++ {
			a, b := p.Points[i-1], p.Points[i]
			if a[0] != b[0] && a[2] != b[2] {
				t.Errorf("cable %s: diagonal segment %v -> %v", p.ID, a, b)
			}
		}
	}
	if n < 40 {
		t.Fatalf("too few cables with points: %d", n)
	}
}

// TestOrthoPolyline — вырожденные точки опускаются, диагонали ломаются.
func TestOrthoPolyline(t *testing.T) {
	out := orthoPolyline([][3]float64{
		{0, 1, 0}, {3, 1, 3}, {3, 1, 3}, {6, 1, 3},
	})
	if len(out) != 4 {
		t.Fatalf("points = %v, want 4 (elbow, dup dropped)", out)
	}
	if out[1] != ([3]float64{3, 1, 0}) {
		t.Fatalf("elbow = %v, want [3 1 0]", out[1])
	}
	for i := 1; i < len(out); i++ {
		if out[i][0] != out[i-1][0] && out[i][2] != out[i-1][2] {
			t.Fatalf("diagonal remains: %v -> %v", out[i-1], out[i])
		}
	}
}

// TestCoopNoInvisibleBlockers — на каждом уровне не должно быть точек,
// где движение заблокировано сервером, а видимой геометрии (/api/map,
// то, что рендерит клиент) на бокс игрока нет. Сweep 0.75 м по всем
// этажам; ревью владельца: «куча мест где я не могу двигаться, хотя
// нахожусь на открытом пространстве, плюс скрытая стена».
func TestCoopNoInvisibleBlockers(t *testing.T) {
	m, grids := mustBuildCoopMap()
	total := 0
	for f := 0; f < coopFloors; f++ {
		top := coopFloorTop(f)
		for x := 1.5; x < coopSize; x += 0.75 {
			for z := 1.5; z < coopSize; z += 0.75 {
				bx := playerBoxAt(vec3{x, top, z})
				visible := false
				for _, c := range m.Colliders {
					if c.Kind == "floor" || c.Kind == "stair" {
						continue
					}
					if boxesOverlap(bx, aabb{min: vec3(c.Min), max: vec3(c.Max)}) {
						visible = true
						break
					}
				}
				if visible || !grids[f].walk(int(x/coopCell), int(z/coopCell)) {
					continue
				}
				// блокер = заблокировано И не взойти autostep'ом (нижняя
				// ступень на полу — не ловушка: на неё шагают)
				if m.staticBlocked(bx) && !climbableAt(m, bx, top) {
					total++
					t.Errorf("floor %d (%s): invisible blocker at %.2f,%.2f", f, coopFloorSpec[f].name, x, z)
				}
			}
		}
	}
	if total > 0 {
		t.Logf("total invisible blockers: %d", total)
	}
}

// climbableAt — есть ли у пересекаемых боксом статических коллайдеров
// верх в пределах autostep (шаг на ступень 0.5 м).
func climbableAt(m *gameMap, bx aabb, y float64) bool {
	for i := range m.Colliders {
		c := m.Colliders[i]
		if !boxesOverlap(bx, aabb{min: vec3(c.Min), max: vec3(c.Max)}) {
			continue
		}
		if c.Max[1] > y && c.Max[1]-y <= autostepHeight {
			return true
		}
	}
	return false
}

// TestCoopMapGoalPoints — каждый этаж несёт точки цели для HUD-указателя
// (§18.10): goal — у шлюза, down — у лестницы/лифта (кроме ядра).
func TestCoopMapGoalPoints(t *testing.T) {
	data, _ := buildCoopMap()
	m, err := parseGameMap(data)
	if err != nil {
		t.Fatalf("coop map invalid: %v", err)
	}
	for _, fl := range m.Floors {
		if fl.Goal == ([3]float64{}) || fl.Down == ([3]float64{}) {
			t.Errorf("floor %d: empty goal/down: %v %v", fl.N, fl.Goal, fl.Down)
			continue
		}
		if fl.Link == "core" {
			continue // ядро — обе точки у ядра
		}
		// точка спуска — либо шахта лифта (x 25.5), либо верх марша у
		// западной стены (x 22.5), всегда на полу своего этажа
		if fl.Down[0] != 25.5 && fl.Down[0] != 22.5 {
			t.Errorf("floor %d: down x=%v", fl.N, fl.Down[0])
		}
		if math.Abs(fl.Down[1]-fl.Y) > 1.3 {
			t.Errorf("floor %d: down y=%v floor top=%v", fl.N, fl.Down[1], fl.Y)
		}
	}
}
