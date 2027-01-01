package main

import (
	"math"
	"time"
)

// Дробитель (ГДД §18.8): плита size [w, h, d], pos — центр плиты В ВЕРХНЕМ
// (поднятом) положении. Зона поражения — столб под плитой до пола этажа.
// Фазы: покой → телеграф 1,5 с → удар 0,25 с → удержание 1 с (тело под
// плитой — смерть) → подъём 2 с. mode:"sensor" — цикл стартует, когда в
// зоне появляется тело. Иначе — автоцикл: фаза вычисляется из времени по
// модулю периода, phase задаёт сдвиг (чередование соседних плит).

const (
	crushSlam   = 250 * time.Millisecond
	crushHold   = 1000 * time.Millisecond
	crushRise   = 2000 * time.Millisecond
	crushCool   = 2000 * time.Millisecond
	crushWarn   = 1500 * time.Millisecond
	crushPeriod = crushWarn + crushSlam + crushHold + crushRise + crushCool
)

// crusherTop — верх плиты в текущей фазе (поднята: pos.y + h/2; в удержании
// лежит на полу: floorY + h).
func crusherTop(t *trap, floorY float64, in time.Duration) float64 {
	up := t.pos[1] + t.size[1]/2
	lerp := func(a, b float64, d time.Duration, full time.Duration) float64 {
		k := float64(d) / float64(full)
		if k > 1 {
			k = 1
		}
		return a + k*(b-a)
	}
	switch {
	case in >= crushWarn && in < crushWarn+crushSlam:
		return lerp(up, floorY+t.size[1], in-crushWarn, crushSlam)
	case in >= crushWarn+crushSlam && in < crushWarn+crushSlam+crushHold:
		return floorY + t.size[1]
	case in >= crushWarn+crushSlam+crushHold && in < crushWarn+crushSlam+crushHold+crushRise:
		return lerp(floorY+t.size[1], up, in-crushWarn-crushSlam-crushHold, crushRise)
	}
	return up
}

// crusherPhase — фаза по времени в цикле.
func crusherPhase(in time.Duration) string {
	switch {
	case in < crushWarn:
		return "warn"
	case in < crushWarn+crushSlam:
		return "strike"
	case in < crushWarn+crushSlam+crushHold:
		return "hold"
	case in < crushWarn+crushSlam+crushHold+crushRise:
		return "recover"
	}
	return "idle"
}

// humanNearFloor — есть ли живой игрок (не дроид) на этаже f в пределах r по
// горизонтали от p: автоцикл дробителя ждёт игрока, чтобы не выбивать
// патрульных дроидов на пустом этаже.
func (w *world) humanNearFloor(p vec3, f int, r float64) bool {
	for _, pl := range w.players {
		if pl.bot != nil || !pl.alive || w.coopFloorOf(pl.pos[1]) != f {
			continue
		}
		if math.Hypot(pl.pos[0]-p[0], pl.pos[2]-p[2]) <= r {
			return true
		}
	}
	return false
}

func (w *world) tickCrusher(t *trap, dev *device, dyn []collider, now time.Time) []collider {
	floorY := w.m.Floors[t.floor].Y
	zone := aabb{
		min: vec3{t.pos[0] - t.size[0]/2, floorY, t.pos[2] - t.size[2]/2},
		max: vec3{t.pos[0] + t.size[0]/2, t.pos[1] - t.size[1]/2, t.pos[2] + t.size[2]/2},
	}
	// in — время внутри цикла: у датчика — от срабатывания, у автоцикла —
	// по модулю периода со сдвигом phase
	var in time.Duration
	var phase string
	if t.sensor {
		if t.st == "idle" {
			// плита стоит, пока в зоне никого; время цикла для неё не идёт
			if len(w.trapBodiesIn(zone, true)) > 0 {
				t.set("warn", now)
				w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
			}
			in = 0
			phase = "idle"
			if t.st == "warn" {
				phase = "warn"
			}
		} else {
			in = t.elapsed(now)
			phase = crusherPhase(in)
			if phase == "idle" {
				// цикл по датчику закончен: плита поднята, ждём следующего тела
				t.st, t.stAt = "idle", now
				in = 0
			}
		}
	} else if w.humanNearFloor(t.pos, t.floor, coopSightRange) {
		shift := time.Duration(t.phase * float64(time.Second))
		in = (t.elapsed(now) + shift) % crushPeriod
		phase = crusherPhase(in)
	} else {
		// автоцикл ждёт игрока: без этого плиты дробили патрульных дроидов
		// и накручивали «УНИЧТОЖЕНО» ещё до прихода команды (рев. 2027-01-01)
		t.st, t.stAt, t.strikeHit = "idle", now, false
		phase = "idle"
		in = 0
	}
	if phase != t.st {
		if phase == "warn" {
			w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
		}
		t.st, t.strikeHit = phase, false
	}
	if phase == "hold" && !t.strikeHit {
		t.strikeHit = true
		for _, pl := range w.trapBodiesIn(zone, true) {
			w.trapKill(t, pl)
		}
	}
	top := crusherTop(t, floorY, in)
	return append(dyn, collider{
		Min:  [3]float64{t.pos[0] - t.size[0]/2, top - t.size[1], t.pos[2] - t.size[2]/2},
		Max:  [3]float64{t.pos[0] + t.size[0]/2, top, t.pos[2] + t.size[2]/2},
		Kind: "wall",
	})
}
