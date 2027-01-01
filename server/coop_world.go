package main

import (
	"log"
	"math"
	"time"
)

// Кооператив: мосты, бездна, интеракция с архивом и записками, стартовое
// состояние матча (ГДД §18.6, §18.8–18.9).

const (
	coopExtractWork   = 60 * time.Second
	coopExtractRadius = 4.0
	coopExtractBoost  = 0.5 // каждый дополнительный игрок в радиусе: +50%
	coopPitDamage     = 30
	coopBridgeLift    = 0.9 // убранный мост приподнят: не перелезть (autostep 0.55)
)

// coopBridgeTick — мосты: платформа едет к цели; стоящие едут вместе.
// Динамические коллайдеры дописываются после лифтов (liftTick пишет
// m.dynamic целиком — поэтому мосты идут позже в тике).
func (w *world) coopBridgeTick() {
	cp := w.cp
	if len(cp.bridges) == 0 {
		return
	}
	for i := range cp.bridges {
		b := &cp.bridges[i]
		if !b.moving {
			continue
		}
		if b.top < b.target {
			b.top = math.Min(b.target, b.top+liftSpeed*tickDT)
		} else {
			b.top = math.Max(b.target, b.top-liftSpeed*tickDT)
		}
		if b.top == b.target {
			b.moving = false
		}
	}
	for i := range cp.bridges {
		b := &cp.bridges[i]
		for _, pl := range w.players {
			if !pl.alive || pl.jacked {
				continue
			}
			if math.Abs(pl.pos[0]-b.x) > b.hx+playerHalf || math.Abs(pl.pos[2]-b.z) > b.hz+playerHalf {
				continue
			}
			if pl.pos[1] >= b.top-0.15 && pl.pos[1] <= b.top+0.4 {
				pl.pos[1] = b.top
				pl.vy = 0
				pl.grounded = true
			}
		}
	}
	dyn := w.m.dynamic
	for i := range cp.bridges {
		b := &cp.bridges[i]
		dyn = append(dyn, collider{
			Min:  [3]float64{b.x - b.hx, b.top - b.thick, b.z - b.hz},
			Max:  [3]float64{b.x + b.hx, b.top, b.z + b.hz},
			Kind: "floor",
		})
	}
	w.m.dynamic = dyn
}

// coopBridgeToggle — хакер (владелец switch моста) убирает/выдвигает мост.
func (w *world) coopBridgeToggle(sw string) bool {
	for i := range w.cp.bridges {
		b := &w.cp.bridges[i]
		if b.sw != sw {
			continue
		}
		b.out = !b.out
		b.target = b.yIn
		if b.out {
			b.target = b.yOut
		}
		b.moving = true
		log.Printf("coop: bridge %s out=%v", b.id, b.out)
		return true
	}
	return false
}

// coopPitTick — бездна: игрок — урон и телепорт на чекпойнт, дроид —
// уничтожен.
func (w *world) coopPitTick() {
	for _, pz := range w.cp.pits {
		for _, pl := range w.players {
			if !pl.alive || !boxesOverlap(playerBoxAt(pl.pos), pz.box) {
				continue
			}
			if pl.bot != nil {
				pl.hp = 0
				pl.alive = false
				pl.bot.deadAt = w.now()
				w.coopBotDied(pl, nil)
				w.broadcast(message{"t": "envkill", "victim": pl.id, "owner": uint64(0)})
				continue
			}
			id := pl.id
			if pl.carry {
				// §18.11: кассета падает в бездну вместе с носителем —
				// обратно на ядро (событие tape_lost)
				w.coopTapeLost(pl)
			}
			if w.envDamage(pl, coopPitDamage, 0) {
				continue // погиб — респаун на чекпойнте как обычно
			}
			w.jackout(pl)
			pos := w.coopSpawnPos()
			pl.pos = pos
			pl.posHist = pl.posHist[:0]
			pl.vy = 0
			pl.grounded = true
			w.coopEv("pit", map[string]any{"id": id, "floor": w.m.Floors[pz.floor].N})
		}
	}
}

// coopInteract — space у терминала-архива (§18.3) и у записки (§18.6).
// Из нескольких объектов в радиусе берётся ближайший по горизонтали (две
// записки в 2,5 м друг от друга иначе читались как одна). Возвращает true,
// если взаимодействие обработано (дальше по цепочке jack-in не идёт).
func (w *world) coopInteract(pl *player) bool {
	// §18.11: кассета — раньше записок (лежит в зале ядра, не у терминала)
	if w.coopTakeTape(pl) {
		return true
	}
	near := func(p vec3) (float64, bool) {
		dp := p.sub(pl.pos)
		dp[1] = 0
		d := dp.length()
		return d, d <= coopInteractRadius && math.Abs(p[1]-pl.pos[1]) <= 2
	}
	bestNote, bestD := (*noteState)(nil), math.Inf(1)
	for _, a := range w.cp.archives {
		if d, ok := near(a); ok && d < bestD {
			// архив всегда важнее записки: диалог, а не код
			if pl.dlg == "" {
				w.dlgOpen(pl)
			}
			return true
		}
	}
	for _, n := range w.cp.notes {
		if d, ok := near(n.pos); ok && d < bestD {
			bestNote, bestD = n, d
		}
	}
	if bestNote == nil {
		if w.coopUseDrain(pl) {
			return true
		}
		return w.coopUseBreaker(pl)
	}
	w.coopReadNote(pl, bestNote)
	return true
}

// coopUseDrain — space у слива затопляемой камеры (§18.8): любой класс
// открывает слив (вода уходит за 4 с). Закрыть обратно может только хакер
// (ctrl) — мясу достаточно запустить осушение, как с рубильником: включить
// может любой, выключить — хакер.
func (w *world) coopUseDrain(pl *player) bool {
	best, bestD := (*device)(nil), math.Inf(1)
	for _, d := range w.cyber.devices {
		if d.kind != "drain" || d.disabled {
			continue
		}
		dp := d.pos.sub(pl.pos)
		dp[1] = 0
		if dist := dp.length(); dist <= coopInteractRadius && math.Abs(d.pos[1]-pl.pos[1]) <= 2 && dist < bestD {
			best, bestD = d, dist
		}
	}
	if best == nil {
		return false
	}
	if !best.open {
		best.open = true
		w.coopEv("drain", map[string]any{"id": best.id, "on": true, "by": pl.id})
		log.Printf("coop: player %d opened drain %s", pl.id, best.id)
	}
	return true
}

// coopUseBreaker — space у рубильника (§18.4): любой класс включает
// питание. Выключить может только хакер (ctrl) — случайно погасить шахту
// нельзя.
//
// Плейтест 2026-12-31 (−5): «рубильник шлюза включи, 5 метров … почему он
// не работает?» — молчание при промахе мимо радиуса и при повторном
// нажатии читалось как сломанный рубильник. Теперь оба случая отвечают
// игроку (denied → предупреждение на HUD).
func (w *world) coopUseBreaker(pl *player) bool {
	best, nearBest, bestD, nearD := (*device)(nil), (*device)(nil), math.Inf(1), math.Inf(1)
	for _, id := range w.cp.breakers {
		d := w.cyber.devices[id]
		if d == nil || d.disabled {
			continue
		}
		dp := d.pos.sub(pl.pos)
		dp[1] = 0
		dist := dp.length()
		if dist <= coopBreakerCallRadius && dist < nearD && math.Abs(d.pos[1]-pl.pos[1]) <= 2 {
			nearD, nearBest = dist, d
		}
		if dist <= coopInteractRadius && math.Abs(d.pos[1]-pl.pos[1]) <= 2 && dist < bestD {
			best, bestD = d, dist
		}
	}
	if best == nil {
		if nearBest != nil {
			// рубильник рядом, но не достали (указатель цели писал «5 м»)
			w.dataDenied(pl, "too_far", "breaker", "")
			analyticsEvent("coop_breaker", roomName(w), w.matchID(), pl.host, map[string]any{"player": pl.name, "result": "too_far"})
		}
		return false
	}
	if !best.open {
		best.open = true
		w.coopUnlockGroup(w.cp.breakGives[best.id], "ПИТАНИЕ ПОДАНО — ШЛЮЗ ОТКРЫТ") // §18.6
		w.coopEv("power", map[string]any{"id": best.id, "on": true, "by": pl.id})
		log.Printf("coop: player %d switched breaker %s on", pl.id, best.id)
		analyticsEvent("coop_breaker", roomName(w), w.matchID(), pl.host, map[string]any{"player": pl.name, "breaker": best.id, "result": "on", "floor": w.coopFloorLabel(pl)})
		return true
	}
	// уже включён: повторное нажатие — не тишина (дверь перед рубильником
	// может стоять закрытой: рубильник открывает решётку ВНИЗУ лестницы)
	w.dataDenied(pl, "on", "breaker", best.id)
	analyticsEvent("coop_breaker", roomName(w), w.matchID(), pl.host, map[string]any{"player": pl.name, "breaker": best.id, "result": "already", "floor": w.coopFloorLabel(pl)})
	return true
}

// coopArmTraps — стартовое состояние ловушек и замков матча (§18.8, §18.6):
// коды замков генерируются на матч, газ открыт и взведён, вода закрыта,
// дверь Архива держит копия №7. Вызывается после resetCyberMatchState.
func (w *world) coopArmTraps() {
	now := w.now()
	for _, d := range w.cyber.devices {
		d.disabled = false
		switch d.kind {
		case "gas":
			d.open = true
			d.gasArmAt = now
			d.gasArmCount++
		case "emp":
			d.empReadyAt = time.Time{}
		case "breaker":
			d.open = false // §18.4: шахта лифта начинает матч без питания
		}
	}
	w.coopGenCodes()
	w.trapReset()
	w.coopSpawnPatrols()
	w.aiNew()
	w.coopHeistArm()
}

// coopResetMatch — новый матч: дроиды, этажи, реле, мосты, диалог.
func (w *world) coopResetMatch() {
	cp := w.cp
	for id, pl := range w.players {
		if pl.bot != nil {
			delete(w.players, id)
		}
	}
	for i := range cp.floors {
		cp.floors[i] = coopFloorState{}
	}
	cp.cur, cp.kills, cp.losses, cp.over = w.coopStartFloor(), 0, 0, false
	for _, r := range cp.relays {
		r.hp, r.dead = relayHP, false
	}
	for i := range cp.bridges {
		b := &cp.bridges[i]
		b.out, b.moving, b.target, b.top = false, false, b.yIn, b.yIn
	}
	cp.puzzle = newPuzzleState(cp.rnd)
	cp.dlg = newDialogueState()
	for id := range cp.regen {
		delete(cp.regen, id)
	}
	for _, pl := range w.players {
		pl.dlg = ""
		pl.hurtAt = time.Time{}
		if pl.alive {
			w.spawnPlayer(pl, pl.cls)
		}
	}
	w.coopArmTraps()
}
