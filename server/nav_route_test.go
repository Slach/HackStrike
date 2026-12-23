package main

// Регресс фризов коопа (ГДД §11, 2026-12-23): поиск пути дроидов не заливал
// весь этаж ради достижимой цели (~5 мс на маршрут), а дроиды пересчитывали
// маршруты хором раз в 500 мс — 13 маршрутов в одном тике срывали тик 30 Гц.

import (
	"math"
	"testing"
	"time"
)

// patrolSample — живой патрульный дроид и его узел в сетке (цель для пути —
// второй пункт его маршрута: заведомо проходимая пара на одном этаже).
func patrolSample(t *testing.T, w *world) (navPt, *player) {
	t.Helper()
	for _, pl := range w.players {
		// дроид стоит на первом пункте маршрута — целью берём второй
		if pl.bot == nil || pl.bot.aiDefender || !pl.alive || len(pl.bot.patrol) < 2 {
			continue
		}
		wp := pl.bot.patrol[1]
		n, ok := w.cp.nav.nodeNear(pl.pos)
		if !ok || math.Hypot(wp[0]-pl.pos[0], wp[1]-pl.pos[2]) < 3 {
			continue
		}
		return n, pl
	}
	t.Fatalf("no patrol droid away from its second waypoint")
	return navPt{}, nil
}

// TestRouteEarlyExit — достижимая цель: путь кончается в её клетке (droidMove
// ведёт дроида в саму точку), каждый шаг — сосед, а узлов просмотрено втрое
// меньше, чем при полной заливке (цель на чужом этаже — ~7000 узлов).
func TestRouteEarlyExit(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	g := w.cp.nav
	src, pat := patrolSample(t, w)
	f := pat.bot.floor
	allow := w.droidAllow(f)
	wp := pat.bot.patrol[1]
	target := vec3{wp[0], pat.pos[1], wp[1]}
	path := g.route(src, target, allow)
	if len(path) < 2 {
		t.Fatalf("no path from %v to patrol point %v", src, target)
	}
	last := path[len(path)-1]
	if k := g.key(target[0], target[2]); last.ix != k.ix || last.iz != k.iz {
		t.Fatalf("path ends at %v, target cell is %v", last, k)
	}
	for i := 1; i < len(path); i++ {
		if !nodeAmong(g.neighbors(path[i-1]), path[i]) {
			t.Fatalf("step %d: %v is not a neighbour of %v", i, path[i], path[i-1])
		}
		if !allow(path[i]) {
			t.Fatalf("step %d: %v is not allowed", i, path[i])
		}
	}
	early := routeVisits

	// цель на чужом этаж для фильтра «свой этаж» недостижима — полная заливка
	other := w.m.Floors[floorIndex(w, -2)].Y
	if floorIndex(w, -2) == f {
		other = w.m.Floors[floorIndex(w, 1)].Y
	}
	g.route(src, vec3{target[0], other, target[2]}, allow)
	if early*3 > routeVisits {
		t.Fatalf("early exit visited %d nodes, full flood %d", early, routeVisits)
	}
}

func nodeAmong(nodes []navPt, n navPt) bool {
	for _, x := range nodes {
		if x == n {
			return true
		}
	}
	return false
}

// TestCoopRouteBudget — дюжина дроидов с одним сроком пересчёта: за тик
// считается не больше coopRoutesPerTick маршрутов, и все получают путь.
func TestCoopRouteBudget(t *testing.T) {
	w, clock, _ := coopTestWorld(t)
	_, pat := patrolSample(t, w)
	const n = coopRoutesPerTick * 4
	bots := make([]*player, 0, n)
	for i := 0; i < n; i++ {
		b := w.spawnDroid("scout", pat.bot.floor, pat.pos)
		b.bot.patrol = pat.bot.patrol
		bots = append(bots, b)
	}
	withPath := func() int {
		k := 0
		for _, b := range bots {
			if len(b.bot.path) > 1 {
				k++
			}
		}
		return k
	}
	// патрульные дроиды карты тоже начинают с пустым путём и делят бюджет
	for tick := 0; tick < 60 && withPath() < n; tick++ {
		w.simulateTick()
		if used := coopRoutesPerTick - w.cp.routesLeft; used > coopRoutesPerTick {
			t.Fatalf("tick %d: %d routes, budget %d", tick, used, coopRoutesPerTick)
		}
		w.takeOut()
		*clock = clock.Add(time.Second / tickRate)
	}
	if withPath() != n {
		t.Fatalf("%d of %d droids got a path", withPath(), n)
	}
}
