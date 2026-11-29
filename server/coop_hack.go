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
	n := 0
	for _, pl := range w.players {
		if pl.bot == nil || !pl.alive || pl.team != 1 || pl.pos.sub(dev.pos).length() > empRadius {
			continue
		}
		pl.bot.stunUntil = now.Add(empStun)
		n++
	}
	w.coopEv("emp", map[string]any{"floor": coopFloorOf(dev.pos[1]) + 1, "hit": n})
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
// следует за хозяином и воюет на его стороне), команда узнаёт код шлюза
// этого этажа из его памяти.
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
	if !b.bot.told {
		b.bot.told = true
		if code := w.coopFloorCode(b.bot.floor); code != "" {
			w.coopEv("secret", map[string]any{
				"text": fmt.Sprintf("КОД ШЛЮЗА B%d: %s", b.bot.floor+1, code),
				"code": code, "floor": b.bot.floor + 1,
			})
		}
	}
	w.coopEv("subvert", map[string]any{"id": b.id})
	log.Printf("coop: droid %d subverted by player %d", b.id, pl.id)
}

// coopFloorCode — код шлюза этажа (пропс двери exit<N>).
func (w *world) coopFloorCode(f int) string {
	if d := w.cyber.devices["exit"+strconv.Itoa(f)]; d != nil {
		return d.code
	}
	return ""
}

// coopRelayHit — луч игрока попал в реле раньше геометрии: урон реле.
// Возвращает id задетого реле (пусто — мимо).
func (w *world) coopRelayHit(origin, dir, end vec3, dmg int, by *player) string {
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
		switch d.kind {
		case "gas":
			d.open = false
			d.gasArmAt = time.Time{}
		case "valve":
			d.open = true // вода идёт — огонь потушен
		}
	}
	if by != nil {
		by.frags++
	}
	w.coopEv("relay", map[string]any{"id": r.id, "floor": r.floor + 1})
	log.Printf("coop: relay %s destroyed", r.id)
}
