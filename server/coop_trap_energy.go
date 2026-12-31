package main

import (
	"math"
	"time"
)

// Энергетические ловушки и сигнализация (ГДД §18.8): турель, электро-пол
// (и пар — тот же класс), лазер/датчик. Общий каркас — coop_trap.go.
// ЭМИ-ловушка и затопление — coop_trap_env.go.

const (
	turretRange    = 18.0
	turretHalfArc  = math.Pi / 3 // сектор ±60° вокруг yaw пропса
	turretAim      = 600 * time.Millisecond
	turretBurst    = 3
	turretShotDmg  = 8
	turretShotGap  = 250 * time.Millisecond
	turretCooldown = 1000 * time.Millisecond
	turretAccNear  = 0.60 // точность как у стража (§18.7)
	turretAccFar   = 0.30

	zapWarn   = 1500 * time.Millisecond
	zapStrike = 400 * time.Millisecond
	zapIdle   = 4000 * time.Millisecond
	zapDmg    = 35

	laserReset = 3000 * time.Millisecond
	laserZap   = 20 // style "zap": луч жжёт пересёкшего
)

// turretSide — команда владельца турели: чьих она бьёт. Хозяина нет —
// бьёт игроков (здание ИИ); после trojan — чужую команду хозяина.
func turretVictims(w *world, dev *device) func(*player) bool {
	// обесточенная (sleep): нейтральная и захваченная ИИ не стреляет — только
	// перепрошитая игроком (у ИИ она «выключена»: вернул себе — выключил)
	if dev.sleep && (dev.owner == 0 || dev.owner == aiID) {
		return func(*player) bool { return false }
	}
	if dev.owner != 0 {
		if o := w.players[dev.owner]; o != nil {
			foes := o.team
			return func(p *player) bool { return p.team != foes }
		}
	}
	return func(p *player) bool { return p.bot == nil } // нейтральная — по игрокам
}

// tickTurret — турель: сектор ±60° вокруг yaw, дальность 18 м; цель в
// прямой видимости — прицел 0,6 с (телеграф), очередь 3 × 8 урона, пауза 1 с.
// Точность — бросок по дистанции, как у стража.
func (w *world) tickTurret(t *trap, dev *device, now time.Time) {
	if t.dead {
		return
	}
	foe := turretVictims(w, dev)
	eye := t.pos
	var target *player
	best := turretRange + 1
	for _, pl := range w.players {
		if !pl.alive || !foe(pl) {
			continue
		}
		c := pl.pos.add(vec3{0, playerHeight / 2, 0})
		d := c.sub(eye).length()
		if d > turretRange || d >= best {
			continue
		}
		ang := math.Atan2(c[0]-eye[0], c[2]-eye[2])
		if math.Abs(angleDiff(ang, t.yaw)) > turretHalfArc {
			continue
		}
		if w.segmentBlockedAll(eye, c) {
			continue
		}
		best, target = d, pl
	}
	if target == nil {
		t.target = 0
		return
	}
	if t.target != target.id {
		// новая цель: телеграф — прицел 0,6 с (клиент рисует луч прицеливания)
		t.target, t.st, t.stAt, t.burst = target.id, "warn", now, 0
		w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind, "by": target.id})
		return
	}
	if now.Sub(t.stAt) < turretAim || now.Before(t.shotAt) {
		return
	}
	t.shotAt = now.Add(turretShotGap)
	t.burst++
	if t.burst > turretBurst {
		t.burst = 0
		t.shotAt = now.Add(turretCooldown)
		return
	}
	w.trapShot(t, eye, target, turretShotDmg, turretAccNear, turretAccFar)
}

// trapShot — выстрел ловушки по правилам дроида (§18.7): бросок точности
// по дистанции, всем — трассер shot (видно, откуда бьют).
func (w *world) trapShot(t *trap, from vec3, victim *player, dmg int, accNear, accFar float64) {
	tc := victim.pos.add(vec3{0, playerHeight / 2, 0})
	d := tc.sub(from).length()
	k := math.Min(1, math.Max(0, (d-5)/(turretRange-5)))
	hit := w.cp.rnd.Float64() < accNear+(accFar-accNear)*k
	to := tc
	if !hit {
		r := w.cp.rnd
		to = tc.add(vec3{(r.Float64() - 0.5) * 2.4, (r.Float64() - 0.5) * 1.8, (r.Float64() - 0.5) * 2.4})
	}
	shot := message{"t": "shot", "by": t.id, "hit": nil, "from": from.round2(), "to": to.round2(), "trap": true}
	if hit {
		shot["hit"] = victim.id
		w.trapHurt(t, victim, dmg)
	}
	w.broadcast(shot)
}

func angleDiff(a, b float64) float64 {
	d := a - b
	for d > math.Pi {
		d -= 2 * math.Pi
	}
	for d < -math.Pi {
		d += 2 * math.Pi
	}
	return d
}

// tickZap — электро-пол (style "steam" — пар): объём size [w, h, d] с
// центром pos; цикл: пауза 4 с → свечение 1,5 с (телеграф) → разряд 0,4 с:
// 35 урона всем в объёме (игроки и дроиды). phase задаёт чередование полос.
func (w *world) tickZap(t *trap, now time.Time) {
	period := zapIdle + zapWarn + zapStrike
	in := (t.elapsed(now) + time.Duration(t.phase*float64(time.Second))) % period
	phase := "idle"
	switch {
	case in < zapIdle:
		phase = "idle"
	case in < zapIdle+zapWarn:
		phase = "warn"
	case in < zapIdle+zapWarn+zapStrike:
		phase = "strike"
	}
	if phase != t.st {
		if phase == "warn" {
			w.coopEv("trap", map[string]any{"id": t.id, "st": "warn", "kind": t.kind})
		}
		t.st, t.strikeHit = phase, false
	}
	if phase == "strike" && !t.strikeHit {
		t.strikeHit = true
		for _, pl := range w.trapBodiesIn(t.boxAt(), true) {
			w.trapHurt(t, pl, zapDmg)
		}
		w.coopEv("trap", map[string]any{"id": t.id, "st": "strike", "kind": t.kind})
	}
}

// tickLaser — луч между излучателями (объём size — тонкая коробка, pos —
// середина луча). Игрок пересекает → тревога: alarm (волна и дроиды к
// точке), lock (двери из списка закрываются на 20 с), arm (ловушки из
// списка включаются на 20 с) — обработка тревоги в coopAlarm (шаг 5);
// style "zap" — 20 урона пересёкшему. Дроиды луч не рвут. После
// срабатывания луч отдыхает 3 с. Излучатели можно расстрелять (HP 40).
func (w *world) tickLaser(t *trap, now time.Time) {
	if t.dead {
		return
	}
	if !t.cdUntil.IsZero() && now.Before(t.cdUntil) {
		t.st = "idle"
		return
	}
	box := t.boxAt()
	for _, pl := range w.players {
		if pl.bot != nil || !pl.alive {
			continue
		}
		if !boxesOverlap(playerBoxAt(pl.pos), box) {
			continue
		}
		t.st = "strike"
		t.cdUntil = now.Add(laserReset)
		w.coopEv("trap", map[string]any{"id": t.id, "st": "strike", "kind": t.kind, "by": pl.id})
		if t.style == "zap" {
			w.trapHurt(t, pl, laserZap)
		}
		w.coopAlarm(t.floor, t.pos, t.lockIDs, t.armIDs, true)
		return
	}
	t.st = "idle"
}
