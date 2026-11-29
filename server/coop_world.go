package main

import (
	"log"
	"math"
	"time"
)

// Кооператив: мосты, бездна, извлечение весов, интеракция с архивом и
// сброс матча (ГДД §18.2, §18.5, §18.8–18.9).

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
			if w.envDamage(pl, coopPitDamage, 0) {
				continue // погиб — респаун на чекпойнте как обычно
			}
			w.jackout(pl)
			pos := w.coopSpawnPos()
			pl.pos = pos
			pl.posHist = pl.posHist[:0]
			pl.vy = 0
			pl.grounded = true
			w.coopEv("pit", map[string]any{"id": id, "floor": pz.floor + 1})
		}
	}
}

// coopExtractTick — извлечение весов (§18.8): прогресс, пока в радиусе
// ядра стоит живой не-джекнутый игрок.
func (w *world) coopExtractTick() {
	cp := w.cp
	if !cp.hasCore {
		return
	}
	k := 0
	for _, pl := range w.players {
		if pl.bot != nil || !pl.alive || pl.jacked {
			continue
		}
		dx, dz := pl.pos[0]-cp.core[0], pl.pos[2]-cp.core[2]
		if math.Hypot(dx, dz) <= coopExtractRadius && math.Abs(pl.pos[1]-cp.core[1]) < 2 {
			k++
		}
	}
	if k == 0 {
		return
	}
	cp.extract += tickDT / coopExtractWork.Seconds() * (1 + coopExtractBoost*float64(k-1))
	if cp.extract >= 1 {
		cp.extract = 1
		cp.over = true
		log.Printf("coop: weights extracted")
		w.endMatch(0, "weights")
	}
}

// coopInteract — space у терминала-архива (§18.9): диалог с копией ИИ.
// Возвращает true, если взаимодействие обработано (дальше по цепочке
// jack-in не идёт).
func (w *world) coopInteract(pl *player) bool {
	if !w.cp.hasArchive {
		return false
	}
	dp := w.cp.archive.sub(pl.pos)
	dp[1] = 0
	if dp.length() > coopInteractRadius || math.Abs(w.cp.archive[1]-pl.pos[1]) > 2 {
		return false
	}
	if pl.dlg == "" {
		w.dlgOpen(pl)
	}
	return true
}

// coopArmTraps — стартовое состояние ловушек и замков матча (§18.5,
// §18.9): газ открыт и взведён, вода закрыта, дверь здания держит копия ИИ.
// Вызывается после resetCyberMatchState (он закрывает всё).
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
		}
	}
	if d := w.cyber.devices["exit0"]; d != nil {
		d.locked = true // дверь здания держит копия №7 (§18.9)
	}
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
	cp.cur, cp.kills, cp.losses, cp.extract, cp.over = 0, 0, 0, 0, false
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
