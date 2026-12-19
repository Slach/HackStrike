package main

import (
	"math"
	"time"
)

// Механические ловушки (ГДД §18.8): люк-ловушка, компактор, мина.
// Общий каркас — coop_trap.go, дробитель — coop_crusher.go.

const (
	trapdoorWarn = 500 * time.Millisecond
	trapdoorOpen = 3000 * time.Millisecond
	trapdoorThck = 0.2 // толщина панели, м

	compWarn  = 1000 * time.Millisecond
	compClose = 1500 * time.Millisecond
	compHold  = 500 * time.Millisecond
	compOpen  = 2000 * time.Millisecond
	compRest  = 3000 * time.Millisecond
	compThick = 0.5 // толщина стенки, м
)

// tickTrapdoor — люк: панель пола size [w, h, d] (h — толщина, можно
// любую; панель строится толщиной trapdoorThck на уровне pos.y). Пока
// закрыта — это пол (динамический коллайдер). Тело на панели (mode
// "sensor") либо автоцикл: телеграф 0,5 с (панель дрожит) → открыта 3 с
// (коллайдера нет — под панелью бездна или этаж ниже) → закрыта.
func (w *world) tickTrapdoor(t *trap, dev *device, dyn []collider, now time.Time) []collider {
	panel := aabb{
		min: vec3{t.pos[0] - t.size[0]/2, t.pos[1] - trapdoorThck, t.pos[2] - t.size[2]/2},
		max: vec3{t.pos[0] + t.size[0]/2, t.pos[1], t.pos[2] + t.size[2]/2},
	}
	var phase string
	var in time.Duration
	if t.sensor {
		if t.st == "idle" {
			on := aabb{min: vec3{panel.min[0], panel.max[1], panel.min[2]}, max: vec3{panel.max[0], panel.max[1] + playerHeight, panel.max[2]}}
			if len(w.trapBodiesIn(on, true)) > 0 {
				t.set("warn", now)
				w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
			}
			in, phase = 0, "idle"
			if t.st == "warn" {
				phase = "warn"
			}
		} else {
			in = t.elapsed(now)
			switch {
			case in < trapdoorWarn:
				phase = "warn"
			case in < trapdoorWarn+trapdoorOpen:
				phase = "strike"
			default:
				phase = "idle"
			}
			if phase == "idle" {
				t.st, t.stAt = "idle", now
				in = 0
			}
		}
	} else {
		period := trapdoorWarn + trapdoorOpen + 4*time.Second
		in = (t.elapsed(now) + time.Duration(t.phase*float64(time.Second))) % period
		switch {
		case in < trapdoorWarn:
			phase = "warn"
		case in < trapdoorWarn+trapdoorOpen:
			phase = "strike"
		default:
			phase = "idle"
		}
	}
	t.st = phase
	if phase == "strike" {
		// открыт: панель убрана — падение в проём
		return dyn
	}
	return append(dyn, collider{Min: [3]float64{panel.min[0], panel.min[1], panel.min[2]}, Max: [3]float64{panel.max[0], panel.max[1], panel.max[2]}, Kind: "floor"})
}

// tickCompactor — компактор: две стенки сходятся навстречу поперёк зоны
// size [w, h, d] (pos — центр зоны). Ось схода — axis "x" (стенки движутся
// вдоль x) или "z". Цикл: телеграф 1 с → сход 1,5 с → сомкнуты 0,5 с (тело
// между стенками — смерть) → расход 2 с → пауза 3 с. mode "sensor" — цикл
// стартует, когда в зоне появляется тело.
func (w *world) tickCompactor(t *trap, dev *device, dyn []collider, now time.Time) []collider {
	axis := 0
	if t.axis == 'z' {
		axis = 2
	}
	full := t.size[axis] // ширина зоны вдоль оси схода
	// зона: столб от пола до потолка этажа
	fl := &w.m.Floors[t.floor]
	zone := aabb{
		min: vec3{t.pos[0] - t.size[0]/2, fl.Y, t.pos[2] - t.size[2]/2},
		max: vec3{t.pos[0] + t.size[0]/2, fl.Y + playerHeight, t.pos[2] + t.size[2]/2},
	}
	period := compWarn + compClose + compHold + compOpen + compRest
	var in time.Duration
	var phase string
	sensorRun := false // цикл по датчику запущен и идёт
	if t.sensor {
		if t.st == "idle" {
			// стенки разведены, пока в зоне никого; время цикла не идёт
			if len(w.trapBodiesIn(zone, true)) > 0 {
				t.set("warn", now)
				w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
			}
			if t.st == "idle" {
				t.gap = full
				return dyn
			}
		}
		in = t.elapsed(now)
		if in >= period {
			t.st, t.stAt, t.gap = "idle", now, full
			return dyn
		}
		sensorRun = true
	}
	if !sensorRun {
		in = (t.elapsed(now) + time.Duration(t.phase*float64(time.Second))) % period
	}
	// gap — текущий просвет между стенками
	var gap float64
	switch {
	case in < compWarn:
		phase, gap = "warn", full
	case in < compWarn+compClose:
		k := float64(in-compWarn) / float64(compClose)
		phase, gap = "strike", full*(1-k)
	case in < compWarn+compClose+compHold:
		phase, gap = "hold", 0
	case in < compWarn+compClose+compHold+compOpen:
		k := float64(in-compWarn-compClose-compHold) / float64(compOpen)
		phase, gap = "recover", full*k
	}
	if phase != t.st {
		t.st, t.strikeHit = phase, false
	}
	if phase == "hold" && !t.strikeHit {
		t.strikeHit = true
		for _, pl := range w.trapBodiesIn(zone, true) {
			w.trapKill(t, pl)
		}
	}
	if phase == "idle" {
		return dyn
	}
	// стенки: от краёв зоны внутрь на (full-gap)/2
	half := (full - gap) / 2
	mk := func(lo, hi float64) collider {
		c := collider{Kind: "wall", Min: [3]float64{zone.min[0], fl.Y, zone.min[2]}, Max: [3]float64{zone.max[0], fl.Y + playerHeight, zone.max[2]}}
		c.Min[axis], c.Max[axis] = lo, hi
		return c
	}
	lo0, hi0 := zone.min[axis], zone.min[axis]+half
	lo1, hi1 := zone.max[axis]-half, zone.max[axis]
	dyn = append(dyn, mk(lo0, hi0))
	if gap > 0.01 {
		dyn = append(dyn, mk(lo1, hi1))
	} else {
		// сомкнуты: одна сплошная стенка через всю зону
		dyn = append(dyn, mk(lo0, hi1))
	}
	t.gap = gap
	return dyn
}

// tickMine — мина: датчик в радиусе trapMineArmR → сигнал 0,8 с → взрыв:
// всем в радиусе trapMineR — trapMineDmg (игроки и дроиды). Одноразовая до
// конца матча: взорванная мина не возвращается (сброс — новый матч). Расстрелять
// можно (HP 1) — тогда взрыв тем же радиусом бьёт тех, кто рядом.
func (w *world) tickMine(t *trap, dev *device, dyn []collider, now time.Time) []collider {
	if t.dead {
		return dyn
	}
	if t.st == "idle" {
		for _, pl := range w.allBodies() {
			if d := pl.pos.sub(t.pos); math.Hypot(d[0], d[2]) <= trapMineArmR && math.Abs(d[1]) <= playerHeight {
				t.set("warn", now)
				w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
				break
			}
		}
	} else if t.st == "warn" && t.elapsed(now) >= trapMineWarn {
		t.set("strike", now)
		t.dead = true
		w.mineBlast(t, now)
	}
	return dyn
}

// mineBlast — взрыв мины: урон всем в радиусе (и игрокам, и дроидам).
func (w *world) mineBlast(t *trap, now time.Time) {
	w.coopEv("trap", map[string]any{"id": t.id, "st": "strike", "kind": "mine"})
	for _, pl := range w.allBodies() {
		if d := pl.pos.sub(t.pos); math.Hypot(d[0], d[2]) <= trapMineR && math.Abs(d[1]) <= playerHeight {
			w.trapHurt(t, pl, trapMineDmg)
		}
	}
}

// allBodies — живые игроки и дроиды.
func (w *world) allBodies() []*player {
	out := make([]*player, 0, len(w.players))
	for _, pl := range w.players {
		if pl.alive {
			out = append(out, pl)
		}
	}
	return out
}
