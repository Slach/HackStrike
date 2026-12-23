package main

import (
	"math"
	"sort"
)

// Навигационная сетка дроидов (ГДД §18.2): считается при загрузке из тех же
// коллайдеров, что и физика игрока, — второго описания уровня нет.
//
// Узел — (клетка 0,5 м, высота опоры). Узел проходим, если под клеткой есть
// пол или ступень с верхом t и тело 0,6×1,8, поставленное на t, свободно.
// Опора берётся по перекрытию (а не «тело целиком внутри одного
// коллайдера»): иначе стыки соседних плит рвали пол на куски. Соседние узлы
// связаны при перепаде опор ≤ autostep — лестницы сами связывают этажи в
// один граф.

const navCell = 0.5 // сторона клетки, м

type navKey struct{ ix, iz int }

// navPt — узел сетки: клетка и высота опоры в сантиметрах.
type navPt struct {
	ix, iz int
	top    int
}

func (n navPt) x() float64 { return 0.25 + navCell*float64(n.ix) }
func (n navPt) z() float64 { return 0.25 + navCell*float64(n.iz) }
func (n navPt) y() float64 { return float64(n.top) / 100 }

// navAllow — фильтр узлов для поиска пути (свой этаж, вне безопасной зоны).
type navAllow func(navPt) bool

type walkGrid struct {
	w, h  int              // клеток по X и Z
	cells map[navKey][]int // высоты опор проходимых узлов клетки, см, по возрастанию
}

// navBuckets — статические коллайдеры и корпуса устройств, разложенные по
// ведрам 4×4 м: проверка «тело свободно» смотрит только соседние ведра.
type navBuckets struct {
	step    float64
	cols    map[[2]int][]aabb
	devices map[[2]int][]aabb
}

func (b *navBuckets) keys(lo, hi vec3) [][2]int {
	var out [][2]int
	for gx := int(lo[0] / b.step); gx <= int(hi[0]/b.step); gx++ {
		for gz := int(lo[2] / b.step); gz <= int(hi[2]/b.step); gz++ {
			out = append(out, [2]int{gx, gz})
		}
	}
	return out
}

func (b *navBuckets) add(m map[[2]int][]aabb, lo, hi vec3) {
	box := aabb{min: lo, max: hi}
	for _, k := range b.keys(lo, hi) {
		m[k] = append(m[k], box)
	}
}

func (b *navBuckets) blocked(box aabb) bool {
	for _, k := range b.keys(box.min, box.max) {
		for _, c := range b.cols[k] {
			if boxesOverlap(box, c) {
				return true
			}
		}
		for _, d := range b.devices[k] {
			if boxesOverlap(box, d) {
				return true
			}
		}
	}
	return false
}

// buildWalkGrid — сетка по статической геометрии карты и корпусам
// устройств. Вызывается один раз при старте; порядок Collider'ов в
// buckets неважен.
func buildWalkGrid(m *gameMap) *walkGrid {
	b := &navBuckets{step: 4, cols: map[[2]int][]aabb{}, devices: map[[2]int][]aabb{}}
	for i := range m.Colliders {
		c := &m.Colliders[i]
		b.add(b.cols, vec3(c.Min), vec3(c.Max))
	}
	for _, d := range m.deviceBoxes {
		b.add(b.devices, d.min, d.max)
	}
	g := &walkGrid{
		w:     int(m.Bounds[0]/navCell) + 1,
		h:     int(m.Bounds[2]/navCell) + 1,
		cells: map[navKey][]int{},
	}
	half := playerHalf
	// опоры: пол и ступени; ведро опор по клеткам, чтобы не сканировать все
	// коллайдеры на каждую клетку
	support := map[navKey]map[int]bool{}
	for i := range m.Colliders {
		c := &m.Colliders[i]
		if c.Kind == "wall" {
			continue
		}
		top := int(math.Round(c.Max[1] * 100))
		ix0 := int(math.Floor((c.Min[0] - 0.25 - half) / navCell))
		ix1 := int(math.Ceil((c.Max[0] - 0.25 + half) / navCell))
		iz0 := int(math.Floor((c.Min[2] - 0.25 - half) / navCell))
		iz1 := int(math.Ceil((c.Max[2] - 0.25 + half) / navCell))
		for ix := ix0; ix <= ix1; ix++ {
			if ix < 0 || ix >= g.w {
				continue
			}
			x := 0.25 + navCell*float64(ix)
			if x+half <= c.Min[0] || x-half >= c.Max[0] {
				continue
			}
			for iz := iz0; iz <= iz1; iz++ {
				if iz < 0 || iz >= g.h {
					continue
				}
				z := 0.25 + navCell*float64(iz)
				if z+half <= c.Min[2] || z-half >= c.Max[2] {
					continue
				}
				k := navKey{ix, iz}
				if support[k] == nil {
					support[k] = map[int]bool{}
				}
				support[k][top] = true
			}
		}
	}
	for k, tops := range support {
		x, z := 0.25+navCell*float64(k.ix), 0.25+navCell*float64(k.iz)
		var free []int
		for _, t := range sortedTops(tops) {
			body := aabb{
				min: vec3{x - half, float64(t)/100 + 0.01, z - half},
				max: vec3{x + half, float64(t)/100 + playerHeight + 0.01, z + half},
			}
			if !b.blocked(body) {
				free = append(free, t)
			}
		}
		if len(free) > 0 {
			g.cells[k] = free
		}
	}
	return g
}

func sortedTops(set map[int]bool) []int {
	out := make([]int, 0, len(set))
	for t := range set {
		out = append(out, t)
	}
	sort.Ints(out)
	return out
}

func (g *walkGrid) key(x, z float64) navKey {
	return navKey{int(math.Floor(x / navCell)), int(math.Floor(z / navCell))}
}

// nearNode — ближайший по горизонтали узел в окрестности r клеток с опорой
// в пределах метра от высоты точки. false — стоять тут нельзя.
func (g *walkGrid) nearNode(p vec3, r int) (navPt, bool) {
	k := g.key(p[0], p[2])
	best, ok := navPt{}, false
	for dx := -r; dx <= r; dx++ {
		for dz := -r; dz <= r; dz++ {
			kk := navKey{k.ix + dx, k.iz + dz}
			for _, t := range g.cells[kk] {
				if math.Abs(float64(t)/100-p[1]) > 1.0 {
					continue
				}
				n := navPt{kk.ix, kk.iz, t}
				if !ok || math.Hypot(n.x()-p[0], n.z()-p[2]) < math.Hypot(best.x()-p[0], best.z()-p[2]) {
					best, ok = n, true
				}
			}
		}
	}
	return best, ok
}

// nodeNear — узел в клетке точки или в соседней (радиус 1 клетка).
func (g *walkGrid) nodeNear(p vec3) (navPt, bool) { return g.nearNode(p, 1) }

// neighbors — соседние узлы на шаг клетки с перепадом опор ≤ autostep.
func (g *walkGrid) neighbors(n navPt) []navPt {
	var out []navPt
	for _, d := range [4][2]int{{1, 0}, {-1, 0}, {0, 1}, {0, -1}} {
		kk := navKey{n.ix + d[0], n.iz + d[1]}
		for _, t := range g.cells[kk] {
			if math.Abs(float64(t-n.top)) <= autostepHeight*100+0.5 {
				out = append(out, navPt{kk.ix, kk.iz, t})
			}
		}
	}
	return out
}

// routeVisits — узлов, просмотренных последним вызовом route (тесты: ранний
// выход действительно режет заливку).
var routeVisits int

// route — путь от from к достижимому (по allow) узлу, ближайшему к точке
// to: BFS заливает всё разрешённое, из достигнутых берётся ближайший по
// горизонтали + |Δвысоты|·2 (иначе цель на другом этаже «ближе всего»
// прямо над собой — через плиту; для цели на своём этаже слагаемое ноль),
// при равенстве — найденный раньше, он короче. Путь включает
// from и конечный узел; nil — разрешённых соседей нет (дроид стоит).
//
// Ранний выход: первый достигнутый узел в клетке цели на её высоте —
// конец пути (BFS идёт по числу шагов, так что путь до него кратчайший;
// droidMove ведёт дроида в саму точку, раз конец пути в её клетке).
// Полная заливка остаётся для недостижимой цели (безопасная зона, другой
// этаж) — там без обзора всего не узнать, что ближе. Без раннего выхода
// каждый маршрут стоил ~5 мс (весь этаж), дроиды пересчитывают их хором
// раз в 500 мс — 13 маршрутов в одном тике = 63 мс при бюджете 33 мс, и
// комната теряла тики (фризы коопа на стенде, §11 от 2026-12-23).
func (g *walkGrid) route(from navPt, to vec3, allow navAllow) []navPt {
	prev := map[navPt]navPt{from: from}
	queue := []navPt{from}
	best, bestD := from, math.Inf(1)
	goal := g.key(to[0], to[2])
	routeVisits = 0
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		routeVisits++
		if d := math.Hypot(c.x()-to[0], c.z()-to[2]) + math.Abs(c.y()-to[1])*2; d < bestD {
			best, bestD = c, d
		}
		if c.ix == goal.ix && c.iz == goal.iz && math.Abs(c.y()-to[1]) <= 0.3 {
			return tracePath(prev, c, from)
		}
		for _, n := range g.neighbors(c) {
			if _, seen := prev[n]; seen || !allow(n) {
				continue
			}
			prev[n] = c
			queue = append(queue, n)
		}
	}
	if best == from {
		return []navPt{from}
	}
	return tracePath(prev, best, from)
}

// tracePath — восстановление пути от from до last по карте предков.
func tracePath(prev map[navPt]navPt, last, from navPt) []navPt {
	var path []navPt
	for n := last; n != from; n = prev[n] {
		path = append([]navPt{n}, path...)
	}
	return append([]navPt{from}, path...)
}

// reachable — всё, что достижимо из from по allow (тесты связности).
func (g *walkGrid) reachable(from navPt, allow navAllow) map[navPt]bool {
	seen := map[navPt]bool{from: true}
	queue := []navPt{from}
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		for _, n := range g.neighbors(c) {
			if !seen[n] && allow(n) {
				seen[n] = true
				queue = append(queue, n)
			}
		}
	}
	return seen
}
