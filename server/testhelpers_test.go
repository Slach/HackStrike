package main

import "testing"

// Хелперы только для тестов (gokage: unwired-code): проверки, которые
// делает продакшн-код иначе, здесь нужны в явном виде для ассертов.

// staticBlocked — геометрия карты + корпуса устройств (терминалы, камеры,
// свитчи, SRV — тоже препятствия).
func (m *gameMap) staticBlocked(b aabb) bool {
	if m.overlapsAny(b) {
		return true
	}
	for _, d := range m.deviceBoxes {
		if boxesOverlap(b, d) {
			return true
		}
	}
	return false
}

// movePlayer — перемещение по статической геометрии (тестовые мини-арены).
// Игровой мир ходит через world.movePlayer: он учитывает двери и джек-ин.
func (m *gameMap) movePlayer(pl *player, dt float64) {
	m.movePlayerBlocked(pl, dt, m.staticBlocked)
}

// coopShaftPowered — питание шахты включено (все рубильники, которых
// требует needs: шахта; рубильник шлюза сюда не входит).
func (w *world) coopShaftPowered() bool {
	ids := w.cp.powerIDs
	if len(ids) == 0 {
		ids = w.cp.breakers
	}
	for _, id := range ids {
		if !w.deviceOn(id) {
			return false
		}
	}
	return true
}

// reachable — BFS от устройства по графу кабелей (тесты связности portscan).
// Радио-точка изолирована: BFS от неё находит только её саму.
func (cs *cyberState) reachable(from string) map[string]bool {
	seen := map[string]bool{from: true}
	queue := []string{from}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, n := range cs.neighbors(cur) {
			if !seen[n] {
				seen[n] = true
				queue = append(queue, n)
			}
		}
	}
	return seen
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

// fullSnapProps — snap.props целиком из следующего снапшота. Обычный кадр —
// дельта изменившихся записей (§9.2, 2027-01-01), поэтому тесту состояния
// конкретного пропса нужен принудительно полный список.
func fullSnapProps(t *testing.T, w *world) []any {
	t.Helper()
	w.forcePropsFull()
	w.broadcastSnap()
	for _, om := range w.takeOut() {
		if om.msg["t"] == "snap" {
			props, _ := om.msg["props"].([]any)
			return props
		}
	}
	t.Fatal("no snap broadcast")
	return nil
}
