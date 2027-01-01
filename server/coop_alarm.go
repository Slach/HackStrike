package main

import (
	"log"
	"time"
)

// Тревога (ГДД §18.7, §18.8): лазер-сигнализация и ИИ-защитник (§18.10)
// поднимают тревогу на этаже — дроиды этажа идут к точке (вне прямой
// видимости цели дроид идёт туда, а не к ближайшему игроку); по спискам —
// двери закрываются и ловушки включаются на время тревоги. Таймер
// следующей волны схлопывает только лазер (rush).

const (
	alarmHold = 20 * time.Second
)

// coopAlarm — тревога на этаже f в точке pos: дроиды к точке, двери (lock)
// и ловушки (arm) — на alarmHold. rush — таймер следующей волны
// схлопывается (лазерная сигнализация); тревога ИИ на перебор кода идёт
// без rush: стоящий у панели игрок сам же призывал подкрепление (ревизия
// 2026-12-31, §18.10).
func (w *world) coopAlarm(f int, pos vec3, lock, arm []string, rush bool) {
	cp := w.cp
	if f < 0 || f >= len(cp.floors) {
		return
	}
	cp.hotspot[f] = alarmSpot{pos: pos, until: w.now().Add(alarmHold)}
	now := w.now()
	cp.floors[f].awake = true
	if rush && cp.floors[f].alive < w.waveCap(w.m.Floors[f].Wave.Base, w.coopHumans()) {
		cp.floors[f].nextWaveAt = now // следующая волна — сразу
		cp.floors[f].rush = true      // и сверх бюджета волн
	}
	for _, id := range lock {
		if d := w.cyber.devices[id]; d != nil && d.kind == "door" && !d.locked {
			w.doorShut(d) // дроидов из проёма выталкивает — не застревают в створке
			cp.lockedUntil[id] = now.Add(alarmHold)
		}
	}
	for _, id := range arm {
		if d := w.cyber.devices[id]; d != nil && trapKinds[d.kind] && !d.disabled {
			d.open = true
			cp.armedUntil[id] = now.Add(alarmHold)
		}
	}
	w.coopEv("alarm", map[string]any{"floor": w.m.Floors[f].N, "x": pos[0], "y": pos[1], "z": pos[2]})
	log.Printf("coop: alarm on floor %s", w.m.Floors[f].Label)
	analyticsEvent("coop_alarm", roomName(w), w.matchID(), w.hostOfRoom(), map[string]any{
		"floor": w.m.Floors[f].Label, "by": alarmSource(rush), "rush": rush,
	})
}

// alarmSource — кто поднял тревогу: с rush — только лазер, иначе ИИ-защитник.
func alarmSource(rush bool) string {
	if rush {
		return "laser"
	}
	return "ai"
}

// alarmSpot — точка тревоги: дроиды этажа идут сюда, пока не истекла.
type alarmSpot struct {
	pos   vec3
	until time.Time
}

// alarmTick — обратный ход тревоги: двери открываются, временно
// включённые ловушки гаснут, истёкшие точки исчезают.
func (w *world) alarmTick() {
	now := w.now()
	for id, until := range w.cp.lockedUntil {
		if !now.Before(until) {
			if d := w.cyber.devices[id]; d != nil {
				d.open = true
			}
			delete(w.cp.lockedUntil, id)
		}
	}
	for id, until := range w.cp.armedUntil {
		if !now.Before(until) {
			if d := w.cyber.devices[id]; d != nil && trapKinds[d.kind] {
				d.open = false
			}
			delete(w.cp.armedUntil, id)
		}
	}
}

// alarmTarget — точка тревоги этажа, если она активна (дроиды идут туда).
func (w *world) alarmTarget(f int, now time.Time) (vec3, bool) {
	s, ok := w.cp.hotspot[f]
	if !ok || !now.Before(s.until) {
		return vec3{}, false
	}
	return s.pos, true
}
