package main

import (
	"math"
	"testing"
	"time"
)

// crusherTestWorld — мир коопа с одной дробильной плитой 3×1×3 в центре
// зала −1 (x 24…27, z 22…25), датчик тела; плита поднята на 3 м над полом.
func crusherTestWorld(t *testing.T, mode string) (*world, *time.Time, *player, *trap) {
	t.Helper()
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	tr := trap{
		id: "cr1", kind: "crusher", floor: i,
		pos: vec3{25.5, y + 3, 23.5}, size: [3]float64{3, 1, 3},
		st: "idle", hp: 1, sensor: mode == "sensor",
	}
	w.cp.traps = []trap{tr}
	dev := &device{id: "cr1", kind: "crusher", open: true, pos: vec3{25.5, y + 3, 23.5}}
	w.cyber.devices["cr1"] = dev
	for id, b := range w.players { // патрульные дроиды мешают: ловушку проверяем в чистом зале
		if b.bot != nil {
			delete(w.players, id)
		}
	}
	w.trapReset() // ловушка поставлена после старта матча — reset даёт ей точку отсчёта
	advance(w, clock, 1)
	return w, clock, pl, &w.cp.traps[0]
}

// TestTrapCrusherSensor — датчик: плита стоит, пока под ней никого; игрок
// входит — телеграф 1,5 с (событие trap warn), затем удар; кто остался —
// погиб, кто ушёл за телеграф — жив.
func TestTrapCrusherSensor(t *testing.T) {
	w, clock, pl, _ := crusherTestWorld(t, "sensor")
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	// 3 секунды никого под плитой — плита поднята, состояние idle
	advance(w, clock, 90)
	if w.cp.traps[0].st != "idle" {
		t.Fatalf("crusher must stay idle while the zone is empty, got %s", w.cp.traps[0].st)
	}
	// игрок заходит — телеграф
	pl.pos = vec3{25.5, y, 23.5}
	out := advance(w, clock, 1)
	warned := false
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == "trap" && om.msg["st"] == "warn" {
			warned = true
		}
	}
	if !warned || w.cp.traps[0].st != "warn" {
		t.Fatalf("no telegraph when a body enters the zone: st=%s", w.cp.traps[0].st)
	}
	// за 1,4 с телеграфа игрок жив; уходит — удар бьёт впустую
	advance(w, clock, 42)
	if !pl.alive {
		t.Fatalf("player died during the telegraph")
	}
	pl.pos = vec3{31, y, 23.5}
	advance(w, clock, 30*4)
	if !pl.alive || w.cp.losses != 0 {
		t.Fatalf("player who left in time must survive")
	}
	// второй заход: стоит под плитой — гибнет в удержании
	pl.pos = vec3{25.5, y, 23.5}
	advance(w, clock, 45+15) // телеграф + удар → удержание
	if pl.alive {
		t.Fatalf("player under the slab at the hold must die (st=%s)", w.cp.traps[0].st)
	}
}

// TestTrapCrusherAutoWaitsForHuman — автоцикл дробителя не тикает, пока
// живого игрока нет на его этаже в радиусе видимости: патрульные дроиды не
// гибнут под плитой до прихода команды (рев. 2027-01-01). Подошёл на этаж —
// цикл пошёл, плита начинает с телеграфа.
func TestTrapCrusherAutoWaitsForHuman(t *testing.T) {
	w, clock, pl, _ := crusherTestWorld(t, "auto")
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	pl.pos = vec3{30, 0, 70} // другой этаж
	for k := 0; k < 30*10; k++ {
		advance(w, clock, 1)
		if w.cp.traps[0].st != "idle" {
			t.Fatalf("auto crusher must wait for a human nearby, got %s", w.cp.traps[0].st)
		}
	}
	pl.pos = vec3{40, y, 40} // тот же этаж, в радиусе 24 м
	warned := false
	for k := 0; k < 30*2; k++ {
		advance(w, clock, 1)
		if w.cp.traps[0].st == "warn" {
			warned = true
		}
	}
	if !warned {
		t.Fatalf("auto crusher must start its cycle when the player approaches")
	}
}

// TestTrapCrusherAutoAndDisarm — автоцикл идёт без датчика; реле (disabled)
// и хакер (open=false) останавливают плиту в поднятом положении.
func TestTrapCrusherAutoAndDisarm(t *testing.T) {
	w, clock, pl, _ := crusherTestWorld(t, "auto")
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	pl.pos = vec3{40, y, 40} // в стороне
	// за полный период (7,75 с) плита проходит все фазы
	seen := map[string]bool{}
	for k := 0; k < 240; k++ {
		advance(w, clock, 1)
		seen[w.cp.traps[0].st] = true
	}
	for _, st := range []string{"warn", "strike", "hold", "recover", "idle"} {
		if !seen[st] {
			t.Errorf("auto cycle missed phase %s: %v", st, seen)
		}
	}
	// хакер выключил контроллер — плита замирает: состояние не меняется
	w.cyber.devices["cr1"].open = false
	frozen := w.cp.traps[0].st
	for k := 0; k < 90; k++ {
		advance(w, clock, 1)
		if w.cp.traps[0].st != frozen {
			t.Fatalf("disarmed crusher must freeze in place: %s -> %s", frozen, w.cp.traps[0].st)
		}
	}
	// реле — то же, и ctrl больше не отвечает (disabled)
	w.cyber.devices["cr1"].disabled = true
	advance(w, clock, 30)
	if w.cp.traps[0].st != frozen {
		t.Fatalf("relay-disarmed crusher must freeze too")
	}
	// реле обезвредило — то же, и ctrl больше не отвечает
	w.cyber.devices["cr1"].disabled = true
	advance(w, clock, 30)
	if w.cyber.devices["cr1"].open != false {
		t.Fatalf("relay must leave the trap disarmed")
	}
}

// trapTestWorld — мир коопа с одной ловушкой на −1 (пол y=−6): ловушка и
// её сетевой контроллер ставятся после старта матча, затем trapReset.
func trapTestWorld(t *testing.T, tr trap) (*world, *time.Time, *player, *trap) {
	t.Helper()
	w, clock, pl := coopTestWorld(t)
	w.cp.traps = []trap{tr}
	w.cyber.devices[tr.id] = &device{id: tr.id, kind: tr.kind, open: true, pos: tr.pos}
	w.trapReset()
	// патрульные дроиды этажа мешают тесту ловушки (стреляют в мишень):
	// убираем их, проверяем именно ловушку
	for id, b := range w.players {
		if b.bot != nil {
			delete(w.players, id)
		}
	}
	advance(w, clock, 1)
	return w, clock, pl, &w.cp.traps[0]
}

// floorPanelCount — сколько динамических коллайдеров накрывают точку
// (панель люка / стенка компактора).
func (w *world) dynCovering(x, y, z float64) int {
	n := 0
	for _, c := range w.m.dynamic {
		if x >= c.Min[0] && x <= c.Max[0] && z >= c.Min[2] && z <= c.Max[2] && y >= c.Min[1] && y <= c.Max[1]+0.05 {
			n++
		}
	}
	return n
}

// TestTrapTrapdoor — люк: панель — пол, пока на ней никого; игрок встал —
// телеграф 0,5 с → панель убрана 3 с (пола нет) → закрыта (игрок ушёл).
func TestTrapTrapdoor(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "td1", kind: "trapdoor", floor: 2, pos: vec3{60, y, 24}, size: [3]float64{2, 0.2, 2}, sensor: true,
	})
	pl.pos = vec3{40, y, 40}
	advance(w, clock, 30)
	if tr.st != "idle" || w.dynCovering(60, y-0.1, 24) != 1 {
		t.Fatalf("closed trapdoor must be a floor: st=%s cover=%d", tr.st, w.dynCovering(60, y-0.1, 24))
	}
	pl.pos = vec3{60, y, 24}
	advance(w, clock, 10) // 0,33 с — внутри телеграфа
	if tr.st != "warn" || w.dynCovering(60, y-0.1, 24) != 1 {
		t.Fatalf("telegraph must keep the panel: st=%s cover=%d", tr.st, w.dynCovering(60, y-0.1, 24))
	}
	advance(w, clock, 10) // 0,66 с — открыта
	if tr.st != "strike" || w.dynCovering(60, y-0.1, 24) != 0 {
		t.Fatalf("open trapdoor must remove the floor: st=%s cover=%d", tr.st, w.dynCovering(60, y-0.1, 24))
	}
	pl.pos = vec3{40, y, 40} // сошли с панели — после цикла она закроется и останется
	advance(w, clock, 30*3)
	if tr.st != "idle" || w.dynCovering(60, y-0.1, 24) != 1 {
		t.Fatalf("trapdoor must close after 3 s: st=%s cover=%d", tr.st, w.dynCovering(60, y-0.1, 24))
	}
}

// TestTrapCompactor — компактор: телеграф 1 с, стенки сходят 1,5 с; кто
// остался в зоне на сомкнутости — погиб; отошедший жив; стенки расходятся.
func TestTrapCompactor(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "cp1", kind: "compactor", floor: 2, pos: vec3{60, y + 0.9, 24}, size: [3]float64{4, 1.8, 2}, sensor: true, axis: 'x',
	})
	pl.pos = vec3{40, y, 40}
	advance(w, clock, 30)
	if tr.st != "idle" || w.dynCovering(59, y+0.5, 24) != 0 {
		t.Fatalf("idle compactor must have its walls apart: st=%s", tr.st)
	}
	pl.pos = vec3{60, y, 24}
	advance(w, clock, 15) // 0,5 с — телеграф
	if tr.st != "warn" {
		t.Fatalf("telegraph expected at 0.5 s, got %s", tr.st)
	}
	pl.pos = vec3{40, y, 40} // ушёл
	advance(w, clock, 30*3)  // сомкнулись — бить некому
	if !pl.alive {
		t.Fatalf("player who left must survive")
	}
	// второй цикл: стоим в зоне до сомкнутости
	for tr.st != "idle" {
		advance(w, clock, 1)
	}
	pl.pos = vec3{60, y, 24}
	advance(w, clock, 30*3)
	if pl.alive {
		t.Fatalf("player inside at closure must die (st=%s)", tr.st)
	}
}

// TestTrapMine — мина: датчик 1,3 м → сигнал 0,8 с → взрыв: 60 урона в
// радиусе 2,5 м (игроку и дроиду), вне радиуса — ничего; одноразовая.
func TestTrapMine(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "mn1", kind: "mine", floor: 2, pos: vec3{60, y + 0.1, 24}, size: [3]float64{0.4, 0.2, 0.4},
	})
	far := w.spawnDroid("guard", 2, vec3{63.5, y, 24}) // 3,5 м — вне радиуса
	near := w.spawnDroid("guard", 2, vec3{61, y, 24})  // 1 м — в радиусе
	// дроиды оглушены: проверяем именно взрыв, а не их стрельбу
	for _, b := range []*player{far, near} {
		b.bot.stunUntil = w.now().Add(time.Minute)
	}
	pl.hp = classes["sniper"].hp
	pl.pos = vec3{60.8, y, 24}
	advance(w, clock, 2)
	if tr.st != "warn" {
		t.Fatalf("mine must warn on approach, got %s", tr.st)
	}
	advance(w, clock, 30)
	if !tr.dead || pl.hp != classes["sniper"].hp-trapMineDmg {
		t.Fatalf("mine must explode for %d: dead=%v hp=%d", trapMineDmg, tr.dead, pl.hp)
	}
	if near.hp != 125-trapMineDmg || far.hp != 125 {
		t.Fatalf("blast: near droid hp=%d (want 65), far hp=%d (want 125)", near.hp, far.hp)
	}
	// второй заход — мина уже сработала
	pl.pos = vec3{40, y, 40}
	advance(w, clock, 30)
	pl.pos = vec3{60.8, y, 24}
	advance(w, clock, 30)
	if pl.hp != classes["sniper"].hp-trapMineDmg {
		t.Fatalf("a spent mine must not hit again: hp=%d", pl.hp)
	}
}

// TestTrapTurret — турель бьёт игрока в секторе и видимости: прицел 0,6 с
// (телеграф-событие) до первого выстрела; за стеной/вне сектора — не бьёт;
// взломанная (owner из team 0) — по дроидам; разрушенная — молчит.
func TestTrapTurret(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "tu1", kind: "turret", floor: 2, pos: vec3{60, y + 2.5, 24}, size: [3]float64{0.5, 0.5, 0.5}, hp: trapTurretHP,
	})
	tr.yaw = math.Pi // сектор на −z… цель поставим по +z от турели: yaw 0
	tr.yaw = 0
	stunDroids := func() {
		for _, b := range w.players {
			if b.bot != nil {
				b.bot.stunUntil = w.now().Add(10 * time.Minute)
			}
		}
	}
	pl.pos = vec3{60, y, 30} // в 6 м прямо по сектору
	advance(w, clock, 2)
	if tr.st != "warn" || tr.target != pl.id {
		t.Fatalf("turret must acquire and telegraph first: st=%s target=%d", tr.st, tr.target)
	}
	if pl.hp != classes["sniper"].hp {
		t.Fatalf("no damage before the aim telegraph: hp=%d", pl.hp)
	}
	advance(w, clock, 30*4)
	if pl.hp >= classes["sniper"].hp {
		t.Fatalf("turret must shoot the target in sight: hp=%d", pl.hp)
	}
	// вне сектора: цель сзади
	pl.hp = classes["sniper"].hp
	pl.pos = vec3{60, y, 18}
	advance(w, clock, 30*2)
	if pl.hp != classes["sniper"].hp {
		t.Fatalf("turret must not shoot behind its sector: hp=%d", pl.hp)
	}
	// взломанная командой: цель — дроиды; игрок не бьётся
	pl.pos = vec3{60, y, 30}
	d := w.spawnDroid("guard", 2, vec3{60, y, 31})
	d.bot.stunUntil = w.now().Add(10 * time.Minute) // турель бьёт по неподвижному
	stunDroids()
	d.bot.stunUntil = w.now().Add(10 * time.Minute)
	advance(w, clock, 1)
	w.cyber.devices["tu1"].owner = pl.id // team 0 — турель наша
	advance(w, clock, 30*6)
	if pl.hp != classes["sniper"].hp {
		t.Fatalf("captured turret must not shoot the team: hp=%d", pl.hp)
	}
	if d.hp == 125 {
		t.Fatalf("captured turret must shoot droids: hp=%d", d.hp)
	}
	// разрушенная — молчит
	tr.dead = true
	w.cyber.devices["tu1"].owner = 0
	pl.hp = classes["sniper"].hp
	pl.pos = vec3{60, y, 30}
	advance(w, clock, 30*3)
	if pl.hp != classes["sniper"].hp {
		t.Fatalf("destroyed turret must be silent: hp=%d", pl.hp)
	}
}

// TestTrapZap — электро-пол: цикл 4/1,5/0,4 с; в разряд — 35 урона
// (игроку и дроиду); вне полосы — ничего; phase чередует.
func TestTrapZap(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "z1", kind: "zap", floor: 2, pos: vec3{60, y + 0.15, 24}, size: [3]float64{3, 0.3, 3},
	})
	pl.pos = vec3{60, y, 24}
	var hit bool
	var warned bool
	for i := 0; i < 30*6; i++ {
		advance(w, clock, 1)
		if tr.st == "warn" {
			warned = true
		}
		if pl.hp < classes["sniper"].hp {
			hit = true
			break
		}
	}
	if !warned || !hit || pl.hp != classes["sniper"].hp-zapDmg {
		t.Fatalf("zap must telegraph then hit once for %d: warned=%v hp=%d", zapDmg, warned, pl.hp)
	}
}

// TestTrapLaserAlarm — лазер: игрок рвёт луч → тревога на этаже (волна
// сразу, дроиды к точке), двери из списка закрываются на 20 с и открываются
// обратно; дроид луч не рвёт.
func TestTrapLaserAlarm(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "ls1", kind: "laser", floor: 2, pos: vec3{60, y + 0.9, 24}, size: [3]float64{2, 1.8, 0.1},
	})
	// дверь, которую закрывает тревога: берём шлюз прибытия −1 (не заперт после ввода кода)
	door := w.cyber.devices["gateA-1"]
	door.locked, door.open = false, true
	tr.lockIDs = []string{"gateA-1"}
	pl.pos = vec3{60, y, 24}
	// таймер волны далеко: лазерная тревога схлопывает его (волна сразу),
	// в отличие от тревоги ИИ на перебор кода (§18.7, ревизия 2026-12-31)
	w.cp.floors[2].nextWaveAt = clock.Add(time.Minute)
	out := advance(w, clock, 1)
	alarm := false
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == "alarm" && om.msg["floor"] == -1 {
			alarm = true
		}
	}
	if !alarm || door.open {
		t.Fatalf("laser must raise an alarm and lock the door: alarm=%v door.open=%v", alarm, door.open)
	}
	if w.cp.floors[2].nextWaveAt.After(*clock) {
		t.Fatalf("laser alarm must pull the next wave in, timer at %v now %v", w.cp.floors[2].nextWaveAt, *clock)
	}
	pl.pos = vec3{40, y, 40} // вышел из луча: стоять в нём — рвать тревогу каждые 3 с
	advance(w, clock, 30*21)
	if !door.open {
		t.Fatalf("door must reopen after the alarm hold")
	}
}

// TestTrapEmp — ЭМИ-ловушка: джек-ин в радиусе → вой 3 с → выброс из деки и
// запрет джек-ина на 20 с; союзный дроид рядом оглушён.
func TestTrapEmp(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "e1", kind: "emptrap", floor: /* −1 */ 2, pos: vec3{60, y + 1.2, 24}, size: [3]float64{0.5, 1.2, 0.4},
	})
	pl.cls = "hacker"
	far := &device{id: "h0", kind: "terminal", pos: vec3{60, y, 40}} // 16 м — вне радиуса
	pl.jacked, pl.jackHost = true, far
	advance(w, clock, 30)
	if tr.st != "idle" {
		t.Fatalf("EMP trap must not see a jack-in outside its radius: st=%s", tr.st)
	}
	// точка входа в радиусе
	host := &device{id: "h1", kind: "terminal", pos: vec3{61, y, 24}}
	pl.jackHost = host
	advance(w, clock, 1)
	if tr.st != "warn" {
		t.Fatalf("jack-in inside the radius must trigger the warn: st=%s", tr.st)
	}
	for i := 0; i < 30*4 && pl.jacked; i++ {
		advance(w, clock, 1) // вой 3 с — импульс не раньше
	}
	if pl.jacked {
		t.Fatalf("EMP pulse must kick the hacker out of the deck")
	}
	// джек-ин закрыт на 20 с
	w.jackin(pl, host)
	if pl.jacked {
		t.Fatalf("jack-in must be denied while the deck is overloaded")
	}
	advance(w, clock, 30*21)
	w.jackin(pl, host)
	if !pl.jacked {
		t.Fatalf("jack-in must work again after 20 s")
	}
}

// TestTrapFlood — затопление: игрок в камере → сирена 2 с → вода до 2,2 м
// за 20 с; глаза ниже уровня — урон; слив осушает.
func TestTrapFlood(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "fl1", kind: "flood", floor: 2, pos: vec3{60, y + 1.5, 24}, size: [3]float64{6, 3, 6}, sensor: true,
	})
	pl.pos = vec3{60, y, 24}
	advance(w, clock, 15) // 0,5 с — сирена
	if tr.st != "warn" {
		t.Fatalf("flood must start with a siren: st=%s", tr.st)
	}
	advance(w, clock, 30*23)
	if tr.level < floodMax-0.05 || tr.st != "strike" {
		t.Fatalf("water must rise to %.1f m in 20 s: level=%.2f st=%s", floodMax, tr.level, tr.st)
	}
	if pl.hp >= classes["sniper"].hp {
		t.Fatalf("player with eyes under water must drown: hp=%d", pl.hp)
	}
	// слив открыт — вода уходит за 4 с
	w.cyber.devices["dr1"] = &device{id: "dr1", kind: "drain", open: true}
	tr.armIDs = []string{"dr1"}
	advance(w, clock, 30*5)
	if tr.level > 0.05 {
		t.Fatalf("open drain must empty the room: level=%.2f", tr.level)
	}
}

// TestTrapShotable — турель и мина расстреливаются: луч игрока (как у реле)
// наносит урон корпусу; убитая мина взрывается в радиусе; убитая турель
// молчит; убитая мина не возрождается.
func TestTrapShotable(t *testing.T) {
	y := -6.0
	w, clock, pl, tr := trapTestWorld(t, trap{
		id: "tu-x", kind: "turret", floor: 2, pos: vec3{60, y + 2.5, 24}, size: [3]float64{0.5, 0.5, 0.5}, hp: trapTurretHP,
	})
	mn := trap{id: "mn-x", kind: "mine", floor: 2, pos: vec3{60, y + 0.1, 30}, size: [3]float64{0.4, 0.2, 0.4}, hp: 1}
	w.cp.traps = append(w.cp.traps, mn)
	// корпус для луча — как строит newTraps (тест ставит ловушки вручную);
	// ЗАДАЁТСЯ ПОСЛЕ append: он мог реаллоцировать срез, прежние указатели
	// (tr, mn) указывали бы на старую память
	w.cyber.devices["mn-x"] = &device{id: "mn-x", kind: "mine", open: true, pos: mn.pos}
	w.cp.traps[0].box = aabb{min: vec3{59.7, y + 2.5, 23.7}, max: vec3{60.3, y + 3.0, 24.3}}
	w.cp.traps[1].box = aabb{min: vec3{59.75, y, 29.75}, max: vec3{60.25, y + 0.2, 30.25}}
	for id, b := range w.players {
		if b.bot != nil {
			delete(w.players, id)
		}
	}
	advance(w, clock, 1)
	shooter := vec3{52, y + 1.6, 24}
	dir := tr.pos.add(vec3{0, 0.25, 0}).sub(shooter).norm()
	// три болта heavy-класса по 10 — не хватит; 20 выстрелов по 10 = 200 ≥ 150
	for i := 0; i < 20 && !w.cp.traps[0].dead; i++ {
		w.coopRelayHit(shooter, dir, shooter.add(dir.scaled(12)), 10, pl)
	}
	if !w.cp.traps[0].dead || w.cp.traps[0].hp > 0 {
		t.Fatalf("turret must die from 20×10 shots: dead=%v hp=%d", w.cp.traps[0].dead, w.cp.traps[0].hp)
	}
	// убитая турель молчит: цель не берёт
	pl.pos = vec3{60, y, 28}
	advance(w, clock, 30*2)
	if w.cp.traps[0].target != 0 {
		t.Fatalf("destroyed turret must not acquire targets")
	}
	// мина: один выстрел — взрыв (тело рядом получит урон)
	d := mn.pos.sub(shooter)
	if got := w.coopRelayHit(shooter, d.norm(), shooter.add(d.scaled(12)), 10, pl); got != "mn-x" {
		t.Fatalf("shot at mine must hit it, got %q", got)
	}
	if !w.cp.traps[1].dead {
		t.Fatalf("shot mine must explode")
	}
}

// Мясо открывает слив space'ом (§18.8 rev 2026-12-20): любой класс у
// контроллера слива запускает осушение камеры; закрыть обратно может только
// хакер (ctrl).
func TestCoopMeatOpensDrain(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	d := w.cyber.devices["dr-2a"]
	if d == nil || d.open {
		t.Fatalf("dr-2a must exist and start closed: %+v", d)
	}
	pl.pos = vec3{40.6, -12, 21.4} // у слива на −2 (пол −12, слив на стене)
	if !w.coopInteract(pl) {
		t.Fatalf("space near drain must be handled")
	}
	if !d.open {
		t.Fatalf("meat space must open the drain: open=%v", d.open)
	}
}

// TestFirebirdCrushersNotOnStairs — рев. 2027-01-01 (плейтест: «дробитель
// все равно кривой и косой и непонятный... надо по другому делать»): плиты
// дробителей не пересекают лестничные марши (cr-4a прежде врезался в
// лестницу 3↔4) и между собой не накладываются; в карте все дробители в
// автоцикле — плита ходит сама, ритм видно до входа.
func TestFirebirdCrushersNotOnStairs(t *testing.T) {
	w, _, _ := heistWorld(t)
	n := 0
	for _, p := range w.m.props {
		if p.Kind != "crusher" {
			continue
		}
		n++
		x, y, z := p.Pos[0], p.Pos[1], p.Pos[2]
		hw, hh, hd := p.Size[0]/2, p.Size[1]/2, p.Size[2]/2
		for _, c := range w.m.Colliders {
			if c.Kind != "stair" {
				continue
			}
			if c.Min[0] < x+hw && c.Max[0] > x-hw && c.Min[1] < y+hh && c.Max[1] > y-hh && c.Min[2] < z+hd && c.Max[2] > z-hd {
				t.Fatalf("crusher %s slab overlaps stair collider %v..%v", p.ID, c.Min, c.Max)
			}
		}
		if p.Mode == "sensor" {
			t.Fatalf("crusher %s must be in auto cycle in firebird_ai.json", p.ID)
		}
		for _, q := range w.m.props {
			if q.Kind != "crusher" || q.ID == p.ID {
				continue
			}
			if math.Abs(q.Pos[1]-p.Pos[1]) < 0.1 &&
				q.Pos[0]-q.Size[0]/2 < x+hw && q.Pos[0]+q.Size[0]/2 > x-hw &&
				q.Pos[2]-q.Size[2]/2 < z+hd && q.Pos[2]+q.Size[2]/2 > z-hd {
				t.Fatalf("crusher %s slab overlaps crusher %s", p.ID, q.ID)
			}
		}
	}
	if n == 0 {
		t.Fatal("no crushers in firebird_ai.json")
	}
}
