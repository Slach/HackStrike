package main

import (
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"
)

// Взлом в коопе (ГДД §18.5–18.7): реле-ловушка, ЭМИ-излучатель, subvert
// дроидов. Точками входа служат общие хукеры кибер-слоя (handleCtrl,
// handleRun, completeProgram, fire).

const (
	relayHP       = 80
	empRadius     = 16.0
	empStun       = 18 * time.Second
	empCooldown   = 45 * time.Second
	subvertRadius = 18.0
	subvertWork   = 6.0 // с
)

// coopEMP — импульс излучателя (§18.6): все враждебные дроиды в радиусе
// оглушены. Возвращает число задетых или -1 (перезарядка).
func (w *world) coopEMP(dev *device) int {
	now := w.now()
	if now.Before(dev.empReadyAt) {
		return -1
	}
	dev.empReadyAt = now.Add(empCooldown)
	// поле: дроиды, вошедшие в радиус за empStun, оглушаются до его конца —
	// иначе новая волна доходила до джекнутого хакера на 15-й секунде
	// копирования (e2e 2026-12-05)
	w.cp.empFields = append(w.cp.empFields, empField{dev: dev, until: now.Add(empStun)})
	n := 0
	for _, pl := range w.players {
		if pl.bot == nil || !pl.alive || pl.team != 1 || pl.pos.sub(dev.pos).length() > empRadius {
			continue
		}
		pl.bot.stunUntil = now.Add(empStun)
		n++
	}
	w.coopEv("emp", map[string]any{"floor": w.m.Floors[w.coopFloorOf(dev.pos[1])].N, "hit": n})
	log.Printf("coop: emp %s stunned %d droids", dev.id, n)
	return n
}

// coopSubvertStart — программа subvert (§18.7): цель — ближайший
// оглушённый враждебный дроид в радиусе от точки входа хакера. Слот RAM
// и очередь общие с прочими программами деки.
func (w *world) coopSubvertStart(pl *player) {
	if len(pl.progs) >= deckRAM {
		w.denied(pl, "ram_full", "subvert", "")
		return
	}
	target := w.coopSubvertTarget(pl)
	if target == nil {
		w.denied(pl, "no_target", "subvert", "")
		return
	}
	pl.progs = append(pl.progs, &program{
		id: pl.nextProgID, prog: "subvert", dev: "droid:" + strconv.FormatUint(target.id, 10), work: subvertWork,
	})
	pl.nextProgID++
	log.Printf("coop: player %d subvert droid %d", pl.id, target.id)
}

// coopSubvertTarget — ближайший живой оглушённый враждебный дроид в
// радиусе subvertRadius от точки входа (джек-хоста).
func (w *world) coopSubvertTarget(pl *player) *player {
	now := w.now()
	var best *player
	bd := subvertRadius
	for _, b := range w.players {
		if b.bot == nil || !b.alive || b.team != 1 || b.bot.stunUntil.Before(now) {
			continue
		}
		if d := b.pos.sub(pl.jackHost.pos).length(); d <= bd {
			best, bd = b, d
		}
	}
	return best
}

// coopSubvertDone — программа завершена: дроид перепрошит (team 0,
// следует за хозяином и воюет на его стороне); из его памяти команда
// узнаёт код следующего шлюза (§18.4), а на подземных этажах — ещё один
// обрывок кода лифта (§18.6).
func (w *world) coopSubvertDone(pl *player, p *program) {
	id, err := strconv.ParseUint(strings.TrimPrefix(p.dev, "droid:"), 10, 64)
	b := w.players[id]
	if err != nil || b == nil || b.bot == nil || !b.alive || b.team != 1 {
		w.denied(pl, "no_target", "subvert", p.dev)
		return
	}
	b.team = 0
	b.bot.ally = true
	b.bot.owner = pl.id
	b.bot.path = nil
	cp := w.cp
	if !b.bot.told {
		b.bot.told = true
		if g := w.coopNextGroup(b.bot.floor); g != "" {
			next := b.bot.floor + 1
			w.coopReveal(g, fmt.Sprintf("ПАМЯТЬ ДРОИДА · КОД ШЛЮЗА %s", w.m.Floors[next].Label))
		}
		// от −1 и ниже дроид помнит одну пару разрядов кода лифта
		if b.bot.floor >= 2 {
			for part := 0; part < 3; part++ {
				if cp.shaftParts&(1<<part) == 0 && cp.codes[coopShaftGroup] != "" {
					w.coopRevealShaft(part, "ПАМЯТЬ ДРОИДА · ОБРЫВОК КОДА ЛИФТА")
					break
				}
			}
		}
	}
	w.coopEv("subvert", map[string]any{"id": b.id})
	log.Printf("coop: droid %d subverted by player %d", b.id, pl.id)
}

// coopTrapHit — луч игрока: реле ИЛИ разрушаемые ловушки (мина, турель,
// лазер, ЭМИ-излучатель, §18.8 «расстрелять»). Возвращает id задетого
// объекта (пусто — мимо); у мины — взрыв.
func (w *world) coopRelayHit(origin, dir, end vec3, dmg int, by *player) string {
	if w.coop {
		for i := range w.cp.traps {
			t := &w.cp.traps[i]
			if t.dead || t.hp <= 0 || t.box == (aabb{}) {
				continue
			}
			if tt := rayBoxT(origin, dir, t.box); tt >= 0 && tt <= end.sub(origin).length() {
				t.hp -= dmg
				if t.hp <= 0 {
					t.dead = true
					log.Printf("coop: trap %s (%s) destroyed by player %d", t.id, t.kind, by.id)
					w.coopEv("trap", map[string]any{"id": t.id, "st": "dead", "kind": t.kind})
					if t.kind == "mine" {
						w.mineBlast(t, w.now())
					}
				}
				return t.id
			}
		}
	}
	return w.coopRelayOnly(origin, dir, end, dmg, by)
}

// coopRelayOnly — прежняя проверка реле.
func (w *world) coopRelayOnly(origin, dir, end vec3, dmg int, by *player) string {
	best := end.sub(origin).length()
	var hit *relayState
	for _, r := range w.cp.relays {
		if r.dead {
			continue
		}
		if t := rayBoxT(origin, dir, r.box); t >= 0 && t <= best {
			best, hit = t, r
		}
	}
	if hit == nil {
		return ""
	}
	hit.hp -= dmg
	if hit.hp <= 0 {
		w.coopRelayDead(hit, by)
	}
	return hit.id
}

// coopRelayDead — реле уничтожено: связанные ловушки отключены навсегда.
func (w *world) coopRelayDead(r *relayState, by *player) {
	r.dead = true
	for _, id := range r.disables {
		d, ok := w.cyber.devices[id]
		if !ok {
			continue
		}
		d.disabled = true
		// ловушка, пойманная реле посреди цикла, больше не тикает (trapTick
		// её пропускает) — фазу гасим сразу, иначе «strike» зависал навсегда
		if t := w.trapBy(id); t != nil {
			t.st = "idle"
		}
		switch d.kind {
		case "gas":
			d.open = false
			d.gasArmAt = time.Time{}
		case "valve":
			d.open = true // вода идёт — огонь потушен
		case "door":
			// дверь под реле (§18.3, инженерная): реле разбито — открыта навсегда
			d.locked = false
			d.open = true
		}
		if trapKinds[d.kind] {
			d.open = false // §18.8: ловушка под реле замирает в безопасном положении
		}
	}
	if by != nil {
		by.frags++
	}
	w.coopUnlockGroup(r.gives, "РЕЛЕ ШЛЮЗА РАЗБИТО — ШЛЮЗ ОТКРЫТ") // §18.6
	w.coopEv("relay", map[string]any{"id": r.id, "floor": r.floor + 1})
	log.Printf("coop: relay %s destroyed", r.id)
}
