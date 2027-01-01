package main

import (
	"testing"
	"time"
)

// Плейтест 2026-12-31 (кооп вдвоём, −5: «час, 22 смерти», «колоссы
// натяжные», «рубильник не работает», у напарника «слишком далеко от
// клавиатуры») — регрессии его правок (ГДД §11, запись 2027-01-01).

func deniedTo(out []outMsg, to uint64, prog, reason string) bool {
	for _, om := range out {
		if om.to == to && om.msg["t"] == "denied" && om.msg["prog"] == prog && om.msg["reason"] == reason {
			return true
		}
	}
	return false
}

// TestPadFreezePersonal — заморозка панели личная: неверный код одного
// игрока не замораживает клавиатуру напарнику (§18.6).
func TestPadFreezePersonal(t *testing.T) {
	w, _, a := coopTestWorld(t)
	pad := w.cyber.devices["pdA-5"] // клавиатура шлюза на −5, freeze 3 с
	if pad == nil || pad.freeze != 3*time.Second {
		t.Fatalf("setup: pdA-5 must be a keypad with a 3 s freeze: %+v", pad)
	}
	b := w.addPlayer(2, "mate", "heavy", -1)
	w.takeOut()
	a.pos, b.pos = pad.pos, pad.pos
	door := w.cyber.devices[pad.keypadFor]
	wrong := "0000"
	if wrong == door.code {
		wrong = "1111"
	}
	w.handleMessage(a, message{"t": "enter", "dev": pad.id, "code": wrong})
	if a.padFrozenUntil(pad.id).IsZero() {
		t.Fatalf("the player who missed must be frozen")
	}
	if !b.padFrozenUntil(pad.id).IsZero() {
		t.Fatalf("the teammate must not be frozen by the other's miss")
	}
	// напарник тут же вводит код — дверь открыта
	w.takeOut()
	w.handleMessage(b, message{"t": "enter", "dev": pad.id, "code": door.code})
	if !door.open || door.locked {
		t.Fatalf("teammate's correct code must open the door right away: open=%v locked=%v", door.open, door.locked)
	}
	// ошибившийся — панель заморожена, ввод не принимается
	w.takeOut()
	door.open, door.locked = false, true
	w.handleMessage(a, message{"t": "enter", "dev": pad.id, "code": door.code})
	if door.open {
		t.Fatalf("frozen panel must not accept the code")
	}
}

// TestCoopWaveBudget — волны на этаже конечны: coopWaveBudget волн, дальше
// тишина, пока дроиды не убиты; у ядра — без конца (§18.7).
func TestCoopWaveBudget(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	pl.pos = vec3{30.7, w.m.Floors[i].Y, 46.9}
	fl := &w.cp.floors[i]
	for wave := 0; wave < coopWaveBudget; wave++ {
		advance(w, clock, 30*50) // волна приходит, потолок не даёт лишней
		// зачистка: волновые дроиды этажа гибнут (как от стрельбы команды)
		for id, b := range w.players {
			if b.bot != nil && b.bot.floor == i && b.alive && len(b.bot.patrol) == 0 && !b.bot.aiDefender {
				b.alive = false
				b.bot.deadAt = w.now()
				delete(w.players, id)
			}
		}
	}
	if fl.waves != coopWaveBudget {
		t.Fatalf("waves = %d, want %d", fl.waves, coopWaveBudget)
	}
	advance(w, clock, 30*240) // 4 минуты на зачищенном этаже
	if fl.waves != coopWaveBudget {
		t.Fatalf("waves must stop after the budget: %d", fl.waves)
	}
	if w.coopWaveTotal(i) != coopWaveBudget {
		t.Fatalf("HUD budget = %d, want %d", w.coopWaveTotal(i), coopWaveBudget)
	}
	last := len(w.m.Floors) - 1
	if w.coopWaveTotal(last) != 0 {
		t.Fatalf("the core floor is endless: budget must be 0 for HUD")
	}
}

// TestCoopWaveBudgetAlarm — тревога лазера (rush) даёт волну сверх бюджета.
func TestCoopWaveBudgetAlarm(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	pl.pos = vec3{30.7, w.m.Floors[i].Y, 46.9}
	fl := &w.cp.floors[i]
	fl.awake, fl.waves = true, coopWaveBudget
	w.coopAlarm(i, pl.pos, nil, nil, true) // лазер
	advance(w, clock, 30*2)
	if fl.waves != coopWaveBudget+1 {
		t.Fatalf("laser alarm must bring a wave beyond the budget: %d", fl.waves)
	}
	// тревога ИИ (без rush) сверх бюджета волну не даёт
	for id, b := range w.players {
		if b.bot != nil && b.bot.floor == i && b.alive && len(b.bot.patrol) == 0 && !b.bot.aiDefender {
			delete(w.players, id)
		}
	}
	w.coopAlarm(i, pl.pos, nil, nil, false)
	advance(w, clock, 30*60)
	if fl.waves != coopWaveBudget+1 {
		t.Fatalf("AI alarm must not bring waves beyond the budget: %d", fl.waves)
	}
}

// TestCoopTankSolo — колосс на этаже один живой: второй колосс волны
// заменяется стражем (§18.7).
func TestCoopTankSolo(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	i := floorIndex(w, -6)
	w.m.Floors[i].Wave.Mix = [3]int{0, 0, 100}
	n := w.spawnWave(i, 2)
	if n != coopWaveSize(4, 2) {
		t.Fatalf("wave size = %d", n)
	}
	tanks := 0
	for _, b := range w.players {
		if b.bot != nil && b.alive && b.bot.floor == i && len(b.bot.patrol) == 0 && b.bot.kind == "tank" {
			tanks++
		}
	}
	if tanks != 1 {
		t.Fatalf("living colossi on the floor = %d, want 1", tanks)
	}
	if droidTypes["tank"].hp != 220 {
		t.Fatalf("colossus hp = %d, want 220 (ГДД §18.7)", droidTypes["tank"].hp)
	}
	if mix := w.m.Floors[floorIndex(w, -5)].Wave.Mix; mix[2] != 0 {
		t.Fatalf("−5 must have no colossi, mix = %v", mix)
	}
	if _, ok := w.cyber.devices["ls-5g"]; ok {
		t.Fatalf("laser ls-5g before the −5 gate must be gone")
	}
}

// TestBreakerFeedback — рубильник отвечает и на промах, и на повтор: до
// правки оба случая молчали («рубильник не работает?»).
func TestBreakerFeedback(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	brk := w.cyber.devices["brk-gate"]
	pl.pos = brk.pos.add(vec3{0, 0, -5}) // 5 м внутри этажа: указатель цели видит, руки — нет
	coopPress(w, pl)
	out := w.takeOut()
	if brk.open || !deniedTo(out, pl.id, "breaker", "too_far") {
		t.Fatalf("a miss within call radius must answer too_far and not switch (open=%v)", brk.open)
	}
	pl.pos = brk.pos.add(vec3{0, 0, 20}) // 20 м внутри этажа: рубильника рядом нет
	coopPress(w, pl)
	if out = w.takeOut(); deniedTo(out, pl.id, "breaker", "too_far") {
		t.Fatalf("no breaker nearby: nothing to answer")
	}
	pl.pos = brk.pos.add(vec3{0, 0, -1.5})
	coopPress(w, pl)
	if out = w.takeOut(); !brk.open {
		t.Fatalf("breaker must switch on within reach")
	}
	coopPress(w, pl)
	if out = w.takeOut(); !deniedTo(out, pl.id, "breaker", "on") {
		t.Fatalf("a second press on a live breaker must answer 'on'")
	}
}
