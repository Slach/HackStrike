package main

import (
	"testing"
	"time"
)

// Баг-репорт «хром» (ГДД §11, 2026-12-05): autostep искал ступень с верхом
// «выше нуля» (старт поиска 0), поэтому подземные лестницы вверх не
// работали — только вниз. Клетка 0→−1 в юго-западном углу (§18.13): с
// промежуточной площадки (−3.5) западный марш ведёт вверх, к северу (−z).
func TestCoopStairsClimbUnderground(t *testing.T) {
	w, clock, pl := heistWorld(t)
	pl.pos = vec3{20.1, -3.5, 63.3}
	pl.grounded, pl.vy = true, 0
	pl.yaw = 3.14159 // вперёд = −z, вверх по маршу
	for i := 0; i < 30*8; i++ {
		pl.keys = keysState{w: true}
		*clock = clock.Add(time.Second / tickRate)
		w.simulateTick()
		if pl.pos[1] >= 0 {
			return
		}
	}
	t.Fatalf("must climb the underground stair to floor 0, stuck at pos %.2f %.2f %.2f", pl.pos[0], pl.pos[1], pl.pos[2])
}
