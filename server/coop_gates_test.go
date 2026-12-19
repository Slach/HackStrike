package main

import (
	"testing"
	"time"
)

// walkCoop — держим клавишу «вперёд» с yaw n тиков; возвращает позицию.
func walkCoop(w *world, clock *time.Time, pl *player, yaw float64, n int) vec3 {
	pl.yaw, pl.pitch = yaw, 0
	for i := 0; i < n; i++ {
		pl.keys = keysState{w: true}
		*clock = clock.Add(time.Second / tickRate)
		w.simulateTick()
	}
	pl.keys = keysState{}
	return pl.pos
}

// Преграды спуска (ГДД §18.13): клетка спуска 0 → −1 стоит в юго-западном
// углу, её дверь — решётка gdA-0. Закрытая решётка не пускает на лестницу,
// открытая — спуск свободен.
func TestCoopDescentGateBlocksStairs(t *testing.T) {
	w, clock, pl := heistWorld(t)
	d := w.cyber.devices["gdA-0"]
	if d == nil || !d.locked || d.open {
		t.Fatalf("gdA-0 must start locked and closed: %+v", d)
	}
	pl.pos, pl.grounded, pl.vy = vec3{20.1, 0, 51}, true, 0
	got := walkCoop(w, clock, pl, 0, 30*4) // вперёд = +z, к двери клетки
	if got[1] < -0.01 || got[2] > 52.3 {
		t.Fatalf("closed gate must hold the door: got %.2f %.2f %.2f", got[0], got[1], got[2])
	}
	d.locked, d.open = false, true
	got = walkCoop(w, clock, pl, 0, 30*12)
	if got[1] > -2 || got[2] < 54 {
		t.Fatalf("open gate must let the player down the stair: got %.2f %.2f %.2f", got[0], got[1], got[2])
	}
}

// Преграды спуска: решётки на реле (−2→−3, −6→−7) не взламываются и не
// набираются — только реле; разбитое реле открывает обе (A и B).
func TestCoopDescentRelayGates(t *testing.T) {
	w, _, pl := heistWorld(t)
	for _, id := range []string{"gdA-2", "gdA-6"} {
		d := w.cyber.devices[id]
		if d == nil || !d.locked || d.open || d.codeLen != 0 {
			t.Fatalf("%s must be a code-less locked gate: %+v", id, d)
		}
	}
	for k, ids := range map[int][]string{2: {"gdA-2"}, 6: {"gdA-6"}} {
		w.coopRelayDead(w.cp.relays["r-"+string(rune('0'+k))+"gd"], pl)
		for _, id := range ids {
			if d := w.cyber.devices[id]; d.locked || !d.open {
				t.Fatalf("relay %d destroyed: %s locked=%v open=%v", k, id, d.locked, d.open)
			}
		}
	}
}

// Спуск по углам (ГДД §18.13): клетка пролёта −1 → −2 стоит в северо-западном
// углу (x 19…23, z 19…31,4), дверь — на юг. С верхней площадки западный марш
// ведёт вниз к промежуточной площадке, восточный — на этаж −2 к нижней
// площадке; шлюз прибытия gateA-2 держит выход, пока он закрыт.
func TestCoopCornerStairs(t *testing.T) {
	w, clock, pl := heistWorld(t)
	gate := w.cyber.devices["gateA-2"]
	if gate == nil || gate.pos[0] != 21 || gate.pos[2] != 31.25 {
		t.Fatalf("gateA-2 must be at the NW corner cell (x 21, z 31.25): %+v", gate.pos)
	}
	pl.pos, pl.grounded, pl.vy = vec3{20.1, -6, 29.9}, true, 0
	got := walkCoop(w, clock, pl, 3.14159, 30*12) // вперёд = −z, вниз по западному маршу
	if got[1] > -9.4 || got[1] < -9.6 || got[2] > 22 {
		t.Fatalf("west flight must bring to the mid landing (far end), got %.2f %.2f %.2f", got[0], got[1], got[2])
	}
	pl.pos = vec3{21.9, got[1], 20.3}
	got = walkCoop(w, clock, pl, 0, 30*12) // вперёд = +z, вниз по восточному маршу
	if got[1] > -11.6 || got[1] < -12.4 || got[2] < 27 || got[2] > 30.9 {
		t.Fatalf("east flight must land on floor -2 at the door end, got %.2f %.2f %.2f", got[0], got[1], got[2])
	}
	gate.locked, gate.open = false, true
	pl.pos, pl.grounded, pl.vy = vec3{21, -12, 30}, true, 0
	got = walkCoop(w, clock, pl, 0, 30*3) // вперёд = +z, через шлюз
	if got[2] < 32.2 {
		t.Fatalf("open gate must lead out of the cell (z > 32), got %.2f %.2f %.2f", got[0], got[1], got[2])
	}
}
