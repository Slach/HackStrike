package main

import (
	"log"
	"math"
	"time"
)

// d2 — горизонтальная дистанция между точками.
func d2(a, b vec3) float64 { return math.Hypot(a[0]-b[0], a[2]-b[2]) }

// ЭМИ-ловушка и затопление (ГДД §18.8). Общий каркас — coop_trap.go.

const (
	empTrapRadius = 8.0 // м, от излучателя до точки джек-ина
	empTrapWarn   = 3 * time.Second
	empTrapBlock  = 20 * time.Second // запрет джек-ина после импульса
	empTrapCD     = 15 * time.Second
	empTrapStun   = 5 * time.Second // союзные дроиды в радиусе оглушены

	floodSiren = 2 * time.Second
	floodRise  = 20 * time.Second
	floodMax   = 2.2 // м
	floodDPS   = 12  // HP/с, когда глаза ниже уровня
	floodDrain = 4 * time.Second
	floodRearm = 60 * time.Second
)

// inEmpRadius — импульс накрывает точку в радиусе И на своём этаже (без
// проверки по высоте ловушка била хакеров за три этажа — радиус считался
// только по горизонтали).
func (w *world) inEmpRadius(p, c vec3) bool {
	return math.Abs(p[1]-c[1]) <= 3 && math.Hypot(p[0]-c[0], p[2]-c[2]) <= empTrapRadius
}

// tickEmpTrap — излучатель (корпус size, pos — центр): mode "onjack" —
// импульс, когда в радиусе кто-то джек-нулся (телеграф 3 с — вой сирены);
// mode "auto" — импульс по циклу. Импульс: все джекнутые с точкой входа в
// радиусе выброшены из деки и не могут войти 20 с (denied deck_emp); союзные
// дроиды в радиусе оглушены 5 с. Перезарядка 15 с.
func (w *world) tickEmpTrap(t *trap, dev *device, now time.Time) {
	if t.dead {
		return
	}
	if now.Before(t.cdUntil) {
		return
	}
	if t.st == "idle" {
		if t.style == "auto" {
			t.set("warn", now)
			w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
			return
		}
		for _, pl := range w.players {
			if pl.bot != nil || !pl.alive || !pl.jacked || pl.jackHost == nil {
				continue
			}
			if w.inEmpRadius(pl.jackHost.pos, t.pos) {
				t.set("warn", now)
				w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind, "by": pl.id})
				return
			}
		}
		return
	}
	if t.elapsed(now) < empTrapWarn {
		return
	}
	// импульс
	t.set("idle", now)
	t.cdUntil = now.Add(empTrapCD)
	n := 0
	var victim *player // первое задетое тело — для сигнала watcher'у (§13.1 №5)
	for _, pl := range w.players {
		if !pl.alive {
			continue
		}
		if pl.bot != nil {
			if pl.bot.ally {
				if w.inEmpRadius(pl.pos, t.pos) {
					pl.bot.stunUntil = now.Add(empTrapStun)
					if victim == nil {
						victim = pl
					}
				}
			}
			continue
		}
		// джекнутого выбивает, если его ТОЧКА ВХОДА в радиусе (тело может
		// стоять далеко — импульс по сети); стоящего рядом — тоже лишает декы
		host := pl.pos
		if pl.jacked && pl.jackHost != nil {
			host = pl.jackHost.pos
		}
		if w.inEmpRadius(host, t.pos) || w.inEmpRadius(pl.pos, t.pos) {
			pl.empBlockUntil = now.Add(empTrapBlock)
			n++
			if victim == nil {
				victim = pl
			}
			if pl.jacked {
				w.jackout(pl)
				w.sendTo(pl.id, message{"t": "denied", "reason": "deck_emp", "prog": "jackin", "dev": t.id})
			}
		}
	}
	if victim != nil {
		w.trapFireSignal(t, victim, now)
	}
	w.coopEv("emptrap", map[string]any{"id": t.id, "hit": n, "floor": w.m.Floors[t.floor].N})
	log.Printf("coop: emptrap %s fired, %d decks hit", t.id, n)
}

// tickFlood — затопляемая камера: объём size с центром pos (низ — пол).
// mode "sensor" — сирена 2 с, когда в объёме появляется игрок; вода
// поднимается до floodMax за 20 с. Глаза ниже уровня — floodDPS (игроки и
// дроиды). Слив (drain с to → switch, ctrl open) или реле осушают камеру
// за 4 с; после осушения камера снова сухая и ждёт.
func (w *world) tickFlood(t *trap, dev *device, now time.Time) {
	box := t.boxAt()
	inRoom := w.trapBodiesIn(box, false)
	// слив: контроллер открыт (drain.open) — вода уходит
	draining := false
	for _, id := range t.armIDs {
		if d := w.cyber.devices[id]; d != nil && d.open && d.kind == "drain" {
			draining = true
		}
	}
	if dev.disabled {
		draining = true // реле — камера осушена навсегда
	}
	switch t.st {
	case "idle":
		if t.sensor && len(inRoom) > 0 {
			t.set("warn", now)
			w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
		}
	case "warn":
		if t.elapsed(now) >= floodSiren {
			t.set("strike", now)
		}
	case "strike":
		t.level = math.Min(floodMax, t.level+floodMax/floodRise.Seconds()*tickDT)
		if draining {
			t.set("recover", now)
		}
	case "recover":
		t.level = math.Max(0, t.level-floodMax/floodDrain.Seconds()*tickDT)
		if t.level <= 0 {
			t.level = 0
			if dev.disabled {
				t.set("idle", now) // больше не наполнится: disabled
			} else {
				t.set("idle", now)
				t.stAt = now.Add(-floodRearm) // снова готова сразу
			}
		}
	}
	if t.level > 0 {
		eyes := t.pos[1] - t.size[1]/2 + t.level // уровень воды в мире
		w.trapFloodDrown(t, box, eyes, now)
	}
}

// trapFloodDrown — урон утопления: глаза (ноги + 1.6) ниже уровня воды.
func (w *world) trapFloodDrown(t *trap, box aabb, waterY float64, now time.Time) {
	for _, pl := range w.trapBodiesIn(box, true) {
		if pl.pos[1]+eyeHeight < waterY {
			w.cp.floodDebt[pl.id] += floodDPS * tickDT
			if whole := int(w.cp.floodDebt[pl.id]); whole > 0 {
				w.cp.floodDebt[pl.id] -= float64(whole)
				w.trapHurt(t, pl, whole)
			}
		}
	}
}
