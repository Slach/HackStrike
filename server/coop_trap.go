package main

import (
	"log"
	"time"
)

// Ловушки коопа «СПУСК» (ГДД §18.8): каркас. Сама ловушка — физика на
// world.cp (список traps), её сетевой контроллер — обычное устройство
// (как клапан): владелец выключает и включает ctrl'ом, реле из списка
// disables гасит навсегда. У всего, что убивает или бьёт, есть телеграф.
// Типы: дробитель (этот файл), остальные — coop_trap_*.go. Числа — v0.

// trap — состояние ловушки; трогает только горутина комнаты.
type trap struct {
	id    string
	kind  string
	floor int
	pos   vec3
	size  [3]float64
	st    string // idle | warn | strike | hold | recover
	stAt  time.Time
	hp    int
	dead  bool
	// sensor — триггер по телу (true) или цикл по таймеру (false)
	sensor bool
	// phase — сдвиг цикла автоматических ловушек, с
	phase float64
	// strikeHit — в этом ударе уже били (урон один раз за разряд)
	strikeHit bool
	// axis — компактор: вдоль чего сходятся стенки ('x'|'z'); gap — текущий
	// просвет между стенками (для среза и клиента)
	axis byte
	gap  float64
	// yaw — турель: центр сектора; style — zap ("steam") / laser ("zap")
	yaw   float64
	style string
	// lockIDs / armIDs — лазер: двери и ловушки из списков пропса
	lockIDs []string
	armIDs  []string
	// target / shotAt / burst — турель: цель и очередь
	target uint64
	shotAt time.Time
	burst  int
	// cdUntil — время готовности (лазер после срабатывания, ЭМИ)
	cdUntil time.Time
	// sigAt — момент последнего сигнала watcher'у (trapfire, §13.1 №5):
	// троттл очереди турели и циклических разрядов
	sigAt time.Time
	// level — затопление: уровень воды, м (0 — сухо)
	level float64
	// box — корпус ловушки для луча игрока (расстрелять, §18.8)
	box aabb
}

func (t *trap) elapsed(now time.Time) time.Duration { return now.Sub(t.stAt) }

func (t *trap) set(st string, now time.Time) {
	t.st, t.stAt, t.strikeHit = st, now, false
}

// armed — ловушка включена: не отключена хакером (контроллер open=false)
// и не обезврежена реле (disabled).
func (t *trap) armed(dev *device) bool {
	return !t.dead && dev != nil && !dev.disabled && dev.open
}

// boxAt — объём ловушки: центр pos, габариты size.
func (t *trap) boxAt() aabb {
	return aabb{
		min: vec3{t.pos[0] - t.size[0]/2, t.pos[1] - t.size[1]/2, t.pos[2] - t.size[2]/2},
		max: vec3{t.pos[0] + t.size[0]/2, t.pos[1] + t.size[1]/2, t.pos[2] + t.size[2]/2},
	}
}

// bodiesIn — живые тела в объёме: игроки и (bots=true) дроиды.
func (w *world) trapBodiesIn(box aabb, bots bool) []*player {
	var out []*player
	for _, pl := range w.players {
		if !pl.alive || (pl.bot != nil && (!bots || pl.bot.ally)) {
			continue
		}
		if boxesOverlap(playerBoxAt(pl.pos), box) {
			out = append(out, pl)
		}
	}
	return out
}

// newTraps — ловушки из пропсов карты.
func newTraps(m *gameMap) []trap {
	var out []trap
	for _, p := range m.props {
		if !trapKinds[p.Kind] {
			continue
		}
		t := trap{
			id: p.ID, kind: p.Kind, floor: coopFloorIndex(m, p.Pos[1]),
			pos: vec3(p.Pos), size: p.Size, st: "idle", hp: trapHP(p.Kind),
			// корпус для луча игрока (расстрелять, §18.8): у турели/мины — их
			// габарит, у лазера/ЭМИ — излучатель
		}
		switch p.Kind {
		case "turret":
			t.box = aabb{min: vec3{p.Pos[0] - 0.3, p.Pos[1], p.Pos[2] - 0.3}, max: vec3{p.Pos[0] + 0.3, p.Pos[1] + 0.5, p.Pos[2] + 0.3}}
		case "mine":
			t.box = aabb{min: vec3{p.Pos[0] - 0.25, p.Pos[1] - 0.1, p.Pos[2] - 0.25}, max: vec3{p.Pos[0] + 0.25, p.Pos[1] + 0.1, p.Pos[2] + 0.25}}
		case "laser", "emptrap":
			t.box = aabb{min: vec3{p.Pos[0] - 0.3, p.Pos[1] - 0.2, p.Pos[2] - 0.3}, max: vec3{p.Pos[0] + 0.3, p.Pos[1] + 1.4, p.Pos[2] + 0.3}}
		}
		if p.Mode == "sensor" {
			t.sensor = true
		}
		if p.Axis == "x" || p.Axis == "z" {
			t.axis = p.Axis[0]
		}
		t.yaw, t.style = p.Yaw, p.Style
		t.lockIDs, t.armIDs = p.Lock, p.Arm
		t.phase = p.Phase
		out = append(out, t)
	}
	return out
}

// Числа ловушек (ГДД §18.8, v0); HP разрушаемых корпусов.
const (
	trapTurretHP  = 150
	trapLaserHP   = 40  // излучатель лазера
	trapEmpHP     = 60  // излучатель ЭМИ-ловушки
	trapMineArmR  = 1.3 // радиус датчика мины, м
	trapMineWarn  = 800 * time.Millisecond
	trapMineR     = 2.5 // радиус взрыва, м
	trapMineDmg   = 60
	trapMineReset = 20 * time.Second
)

var trapKinds = map[string]bool{
	"crusher": true, "trapdoor": true, "compactor": true, "mine": true,
	"turret": true, "zap": true, "laser": true, "emptrap": true, "flood": true,
}

func trapHP(kind string) int {
	switch kind {
	case "turret":
		return trapTurretHP
	case "laser":
		return trapLaserHP
	case "emptrap":
		return trapEmpHP
	}
	return 1
}

// trapBy — ловушка по id контроллера (ctrl, реле).
func (w *world) trapBy(id string) *trap {
	for i := range w.cp.traps {
		if w.cp.traps[i].id == id {
			return &w.cp.traps[i]
		}
	}
	return nil
}

// trapTick — шаг всех ловушек; динамические коллайдеры дописывает в
// m.dynamic (вызов — после liftTick, который пишет dynamic целиком).
func (w *world) trapTick() {
	now := w.now()
	dyn := w.m.dynamic
	for i := range w.cp.traps {
		t := &w.cp.traps[i]
		dev := w.cyber.devices[t.id]
		if !t.armed(dev) {
			continue
		}
		switch t.kind {
		case "crusher":
			dyn = w.tickCrusher(t, dev, dyn, now)
		case "trapdoor":
			dyn = w.tickTrapdoor(t, dev, dyn, now)
		case "compactor":
			dyn = w.tickCompactor(t, dev, dyn, now)
		case "mine":
			dyn = w.tickMine(t, dev, dyn, now)
		case "turret":
			w.tickTurret(t, dev, now)
		case "zap":
			w.tickZap(t, now)
		case "laser":
			w.tickLaser(t, now)
		case "emptrap":
			w.tickEmpTrap(t, dev, now)
		case "flood":
			w.tickFlood(t, dev, now)
		}
	}
	w.m.dynamic = dyn
}

// trapFireSigWindow — троттл сигнала watcher'у (trapfire, §13.1 №5): очередь
// турели (3 выстрела) и циклический разряд = одно событие, не три.
const trapFireSigWindow = 1500 * time.Millisecond

// trapKill — смерть от ловушки обычным путём окружения (счёт, киллфид,
// респаун на чекпойнте).
func (w *world) trapKill(t *trap, pl *player) {
	log.Printf("coop: trap %s (%s) killed %d", t.id, t.kind, pl.id)
	w.envDamage(pl, 9999, 0)
	w.trapFireSignal(t, pl, w.now())
}

// trapHurt — урон ловушки: игроку — envDamage, дроиду — напрямую.
func (w *world) trapHurt(t *trap, pl *player, dmg int) {
	if pl.bot == nil {
		w.envDamage(pl, dmg, 0)
		w.trapFireSignal(t, pl, w.now())
		return
	}
	pl.hp -= dmg
	if pl.hp <= 0 {
		pl.hp, pl.alive = 0, false
		pl.bot.deadAt = w.now()
		w.coopBotDied(pl, nil)
		w.broadcast(message{"t": "envkill", "victim": pl.id, "owner": 0})
	}
	w.trapFireSignal(t, pl, w.now())
}

// trapFireSignal — watcher-триггер №5 (§13.1, ред. 2026-12-22): ловушка
// сработала и задела тело (урон/оглушение/смерть). Alert всем хозяевам
// watcher'ов контроллера — ВКЛЮЧАЯ самого пострадавшего (это событие сети, а
// не «своё действие», owner'а не исключали), ретрансляция союзникам (§13.1
// №4), запись журнала ev=trapfire (who = жертва, prog = kind ловушки).
// Троттл trapFireSigWindow на ловушку.
func (w *world) trapFireSignal(t *trap, victim *player, now time.Time) {
	dev := w.cyber.devices[t.id]
	if dev == nil || len(dev.watcherBy) == 0 {
		return
	}
	if !t.sigAt.IsZero() && now.Sub(t.sigAt) < trapFireSigWindow {
		return
	}
	t.sigAt = now
	w.logWatcherEvent(dev, "trapfire", victim, t.kind)
	for ownerID := range dev.watcherBy {
		owner, ok := w.players[ownerID]
		if !ok || !owner.alive {
			continue
		}
		w.sendWatcherAlert(owner, dev, victim, "trapfire", t.kind, false)
		w.relayWatcherAllies(owner, dev, victim, "trapfire", t.kind)
		if w.coop && owner.bot != nil && owner.bot.aiDefender {
			w.aiNotice(dev.id, victim.id, "trapfire") // ИИ видит то же, что и его watcher
		}
	}
}

// trapReset — новый матч: все включены, состояния idle.
func (w *world) trapReset() {
	now := w.now()
	for i := range w.cp.traps {
		t := &w.cp.traps[i]
		t.st, t.stAt, t.dead, t.hp, t.strikeHit = "idle", now, false, trapHP(t.kind), false
		t.target, t.burst, t.cdUntil = 0, 0, time.Time{}
		t.sigAt = time.Time{}
		t.level = 0
		// автоциклы соседних плит чередуются: сдвиг phase отсчитывается от
		// старта матча, поэтому точка отсчёта общая — now
		if d := w.cyber.devices[t.id]; d != nil {
			d.open = true
		}
	}
}
