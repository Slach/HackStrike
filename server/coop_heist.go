package main

import (
	"log"
	"math"
	"time"
)

// Кибер-хайст весов (ГДД §18.11). Ядро ai_core — сервер с item «weights»
// (180 МБ, зашифрован), владелец — ИИ, щит ×3, его antivirus. Две дороги
// на улице: кибер (trojan ядра → cp в деку → decrypt на деке; смерть
// хакера стирает MEM) и мясная (кассета: space, ×0,5, без джек-ина, смерть
// роняет). Зона эвакуации — проп extract на улице; канал 3 с, рвётся
// уроном. С момента, когда веса взяты, — погоня: стражи идут по
// навигационной сетке через этажи.

const (
	heistItem   = "weights"
	heistCoreID = "ai_core" // сервер ядра: в уровне есть и другие srv (uplink)
	heistMB     = 180
	heistWork   = 3 * time.Second
	pursuerGap  = 8 * time.Second
	pursuerMax  = 2

	// coopSpawnProtect — защита после респауна (casual, §18.11): урон не
	// проходит, дроиды не целиются; снимается первым выстрелом
	coopSpawnProtect = 3 * time.Second
)

type heistState struct {
	core    string // id сервера ядра ("" — хайста на карте нет)
	tapeOn  bool   // кассета есть
	zone    aabb
	hasZone bool

	tapeHome vec3
	tapeAt   vec3
	held     uint64 // 0 — кассета лежит; иначе id носителя

	// прошлое состояние: по переходам шлём события heist
	hadWeights bool
	decrypted  bool
	chasing    bool
	coreOwner  uint64 // прошлый владелец ядра — для перезарядки щита

	ch      float64
	chBy    uint64
	chHurt  time.Time
	nextPur time.Time
}

// coopHeistArm — старт матча: веса на ядре (владелец — ИИ), кассета дома,
// канал и погоня сброшены. Вызывается после aiNew (coopArmTraps).
func (w *world) coopHeistArm() {
	h := &w.cp.heist
	h.core = ""
	if d := w.cyber.devices[heistCoreID]; d != nil && d.kind == "srv" {
		h.core = d.id
	}
	h.tapeAt, h.held = h.tapeHome, 0
	h.hadWeights, h.decrypted, h.chasing = false, false, false
	h.ch, h.chBy = 0, 0
	if h.core == "" {
		return
	}
	d := w.cyber.devices[h.core]
	d.items = []dataItem{{Name: heistItem, MB: heistMB, Enc: true}}
	d.shield = shieldMax
	d.shieldAt = time.Time{}
	if a := w.cp.ai; a != nil {
		d.owner = aiID
		d.antivirused = aiID
	}
	h.coreOwner = d.owner
}

// deckWeights — item весов в деке игрока (Name пуст — нет).
func deckWeights(pl *player) dataItem {
	for _, it := range pl.items {
		if it.Name == heistItem {
			return it
		}
	}
	return dataItem{}
}

// coopHeistReady — игрок может открывать канал: несёт кассету или в его
// деке расшифрованные веса.
func (w *world) coopHeistReady(pl *player) bool {
	if pl.carry {
		return true
	}
	it := deckWeights(pl)
	return it.Name != "" && !it.Enc
}

// coopHeistTarget — за кем погоня: носитель кассеты, иначе хакер с весами.
func (w *world) coopHeistTarget() *player {
	h := &w.cp.heist
	if h.held != 0 {
		if p, ok := w.players[h.held]; ok && p.alive {
			return p
		}
	}
	for _, pl := range w.players {
		if pl.bot == nil && pl.alive && deckWeights(pl).Name != "" {
			return pl
		}
	}
	return nil
}

// coopTakeTape — space у кассеты (любой класс).
func (w *world) coopTakeTape(pl *player) bool {
	h := &w.cp.heist
	if !h.tapeOn || h.held != 0 || pl.carry {
		return false
	}
	dp := h.tapeAt.sub(pl.pos)
	dp[1] = 0
	if dp.length() > coopInteractRadius || math.Abs(h.tapeAt[1]-pl.pos[1]) > 2 {
		return false
	}
	if !w.matchActive {
		return true
	}
	h.held = pl.id
	pl.carry = true
	w.coopEv("heist", map[string]any{"st": "tape_taken", "by": pl.id})
	// §18.11: код выхода с 0-го этажа (клавиатуры выхода, §18.6) — сразу:
	// вынос не должен быть перебором под пулей погони
	for _, d := range w.cyber.devices {
		if d.kind == "keypad" && d.codeLen > 0 && !w.cp.known[d.codeGroup] {
			w.coopReveal(d.codeGroup, "КОД ВЫХОДА")
		}
	}
	log.Printf("coop: player %d took the tape", pl.id)
	return true
}

// coopDropTape — смерть/F5/бездна носителя: кассета падает на месте.
func (w *world) coopDropTape(pl *player) {
	h := &w.cp.heist
	if h.held != pl.id {
		return
	}
	h.tapeAt = pl.pos
	h.held = 0
	pl.carry = false
	w.heistBreak()
	w.coopEv("heist", map[string]any{"st": "tape_dropped", "by": pl.id})
}

// coopTapeLost — кассета упала в бездну: возвращается на место у ядра.
func (w *world) coopTapeLost(pl *player) {
	h := &w.cp.heist
	if h.held != pl.id {
		return
	}
	h.tapeAt, h.held = h.tapeHome, 0
	pl.carry = false
	w.heistBreak()
	w.coopEv("heist", map[string]any{"st": "tape_lost", "by": pl.id})
	log.Printf("coop: tape lost in the pit — back at the core")
}

// heistBreak — канал эвакуации прерван (урон, смерть, уход из зоны).
func (w *world) heistBreak() {
	if h := &w.cp.heist; h.chBy != 0 {
		h.ch, h.chBy = 0, 0
		w.coopEv("heist", map[string]any{"st": "broken"})
	}
}

func (w *world) coopInExtract(pl *player) bool {
	h := &w.cp.heist
	return h.hasZone && boxesOverlap(playerBoxAt(pl.pos), h.zone)
}

// coopHeistSnap — блок heist персонального снапшота (mine — канал открыт
// этим игроком).
func (w *world) coopHeistSnap(pl *player) message {
	h := &w.cp.heist
	// ready — команда может эвакуироваться (расшифрованные весы в чьей-то
	// деке или кассета не дома): подсветка зоны. Не w: w=true с самого старта
	// (баг-репорт владельца 2026-12-18 — зона «горела» до всяких весов).
	ready := h.decrypted || h.held != 0 || h.tapeAt != h.tapeHome
	return message{
		"w":     h.core != "",
		"ready": ready,
		"ch":    round3(math.Min(1, h.ch/heistWork.Seconds())),
		"mine":  pl != nil && h.chBy == pl.id,
		"chase": h.chasing,
	}
}

// coopHeistTick — переходы по весам, погоня, канал эвакуации → победа.
func (w *world) coopHeistTick(now time.Time) {
	h := &w.cp.heist
	if h.core == "" {
		return
	}
	// смена владельца ядра — щит перезаряжается (§16.5: щит — защита
	// текущего хозяина). Иначе хакер, вскрывший щит, отдавал ядро ИИ через
	// 9–17 с — раньше конца копирования (18 с); с перезарядкой ИИ тратит
	// три заряда по правилам игрока — отбив занимает ~1–2 минуты (e2e
	// 2026-12-04: cp отменён сменой владельца)
	if d := w.cyber.devices[h.core]; d != nil && d.owner != h.coreOwner {
		h.coreOwner = d.owner
		if d.owner != 0 && d.shield < shieldMax {
			d.shield, d.shieldAt = shieldMax, now
			log.Printf("coop: core shield re-armed for owner %d", d.owner)
		}
	}
	// веса в деках: copied / decrypted / lost
	has, dec := false, false
	for _, pl := range w.players {
		if it := deckWeights(pl); it.Name != "" {
			has = true
			dec = dec || !it.Enc
		}
	}
	if has && !h.hadWeights {
		w.coopEv("heist", map[string]any{"st": "copied"})
	}
	if dec && !h.decrypted {
		w.coopEv("heist", map[string]any{"st": "decrypted"})
	}
	if !has && h.hadWeights {
		w.coopEv("heist", map[string]any{"st": "lost"})
	}
	h.hadWeights, h.decrypted = has, has && dec
	// погоня, пока приз «на стороне»: веса в чьей-то деке или кассета не дома
	chase := has || h.held != 0 || h.tapeAt != h.tapeHome
	if chase != h.chasing {
		h.chasing = chase
		if chase {
			h.nextPur = now
			w.coopEv("heist", map[string]any{"st": "chase"})
			log.Printf("coop: pursuit started")
		} else {
			w.heistStopPursuers()
		}
	}
	// кассета едет с носителем
	if h.held != 0 {
		if c, ok := w.players[h.held]; ok && c.alive {
			h.tapeAt = c.pos
		} else {
			// носитель погиб/ушёл мимо damage (сессия) — кассета падает там
			h.tapeAt = c.pos
			h.held = 0
			w.heistBreak()
		}
	}
	if h.chasing {
		w.heistPursuers(now)
	}
	// канал эвакуации
	var opener *player
	if h.chBy == 0 {
		for _, pl := range w.players {
			if pl.bot == nil && pl.alive && w.coopHeistReady(pl) && w.coopInExtract(pl) {
				opener = pl
				break
			}
		}
		if opener != nil {
			h.chBy, h.ch, h.chHurt = opener.id, 0, opener.hurtAt
			w.coopEv("heist", map[string]any{"st": "channel", "by": opener.id})
		}
	}
	if h.chBy != 0 {
		pl, ok := w.players[h.chBy]
		if !ok || !pl.alive || !w.coopHeistReady(pl) || !w.coopInExtract(pl) || pl.hurtAt != h.chHurt {
			w.heistBreak()
		} else {
			h.ch += tickDT
			if h.ch >= heistWork.Seconds() {
				h.ch, h.chBy = 0, 0
				w.cp.over = true
				w.coopEv("heist", map[string]any{"st": "win", "by": pl.id})
				w.endMatch(0, "weights")
				log.Printf("room: team extracted the weights — WIN (by %s)", pl.name)
			}
		}
	}
}

// heistPursuers — стражи погони: не больше двух живых, новый не чаще раза в
// pursuerGap; выходят ТОЛЬКО с другого этажа (ближайший порт по горизонтали
// среди соседних предпочтителен: этаж = 24 м штрафа) — у носителя есть
// время уйти, а клетка чекпойнта не превращается в ловушку.
func (w *world) heistPursuers(now time.Time) {
	h := &w.cp.heist
	alive, target := 0, w.coopHeistTarget()
	for _, pl := range w.players {
		if pl.bot != nil && pl.bot.chaser && pl.alive {
			alive++
		}
	}
	if target == nil || alive >= pursuerMax || now.Before(h.nextPur) {
		return
	}
	var port vec3
	best := math.Inf(1)
	for _, p := range w.m.props {
		if p.Kind != "droidport" || math.Abs(p.Pos[1]-target.pos[1]) <= 3 {
			continue // этаж цели закрыт
		}
		if d := math.Hypot(p.Pos[0]-target.pos[0], p.Pos[2]-target.pos[2]) + math.Abs(p.Pos[1]-target.pos[1]); d < best {
			best, port = d, vec3(p.Pos)
		}
	}
	if port == (vec3{}) {
		return
	}
	h.nextPur = now.Add(pursuerGap)
	b := w.spawnDroid("guard", w.coopFloorOf(port[1]), port)
	b.name = "ПРЕСЛЕДОВАТЕЛЬ"
	b.bot.chaser = true
	log.Printf("coop: pursuer spawned at y=%v", port[1])
}

// heistStopPursuers — погоня отменена (весов больше ни у кого, кассета
// дома): преследователи исчезают.
func (w *world) heistStopPursuers() {
	for id, pl := range w.players {
		if pl.bot != nil && pl.bot.chaser {
			delete(w.players, id)
		}
	}
}
