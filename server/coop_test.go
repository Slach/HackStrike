package main

import (
	"math"
	"math/rand"
	"testing"
	"time"
)

// coopTestWorld — комната коопа с инъекционными часами; первый join
// стартует матч (60 минут), игрок — хакер на B1.
func coopTestWorld(t *testing.T) (*world, *time.Time, *player) {
	t.Helper()
	m, grids := mustBuildCoopMap()
	w := newCoopWorld(m, grids)
	clock := time.Unix(1_700_000_000, 0)
	w.now = func() time.Time { return clock }
	pl := w.addPlayer(1, "tester", "hacker", -1)
	w.takeOut()
	return w, &clock, pl
}

// coopBots — живые дроиды (все или только team 1).
func coopBots(w *world, team int) (n int) {
	for _, pl := range w.players {
		if pl.bot != nil && pl.alive && (team < 0 || pl.team == team) {
			n++
		}
	}
	return n
}

func hasCoopEv(out []outMsg, ev string) bool {
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == ev {
			return true
		}
	}
	return false
}

// TestCoopWelcome — welcome с mode=coop, одна команда, старт на B1, срез
// режима в каждом снапшоте (§18.10).
func TestCoopWelcome(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	if !w.coop || w.cp == nil || pl.team != 0 {
		t.Fatalf("coop=%v cp=%v team=%d", w.coop, w.cp != nil, pl.team)
	}
	if pl.pos[1] != coopFloorTop(0) {
		t.Fatalf("spawn y = %.1f, want B1 %.1f", pl.pos[1], coopFloorTop(0))
	}
	advance(w, clock, 1)
	for _, om := range w.takeOut() {
		if om.msg["t"] == "snap" {
			cs, ok := om.msg["coop"].(message)
			if !ok || cs["floor"] != 1 {
				t.Fatalf("snap.coop = %v", om.msg["coop"])
			}
		}
	}
	if w.matchLen != coopMatchLen {
		t.Fatalf("matchLen = %v", w.matchLen)
	}
}

// TestCoopWaves — этаж просыпается с первым игроком: волна нужного
// размера, и волны НЕ КОНЧАЮТСЯ, пока команда на этаже (потолок живых —
// две волны) (§18.3; ревью владельца: «где волны?»).
func TestCoopWaves(t *testing.T) {
	w, clock, _ := coopTestWorld(t)
	out := advance(w, clock, 30*5) // 5 с: первая волна через 4 с
	if !hasCoopEv(out, "wave") {
		t.Fatalf("no wave event after 5 s")
	}
	if n := coopBots(w, 1); n != coopFloorSpec[0].wave {
		t.Fatalf("wave size = %d, want %d (solo = base × 1.0)", n, coopFloorSpec[0].wave)
	}
	for _, pl := range w.players {
		if pl.bot != nil && (coopFloorOf(pl.pos[1]) != 0 || pl.cls != "assault") {
			t.Fatalf("droid spawned off-floor: y=%.1f", pl.pos[1])
		}
	}
	advance(w, clock, 30*150) // 2,5 минуты команда стоит на подъезде
	fl := &w.cp.floors[0]
	if fl.waves < 3 {
		t.Fatalf("waves stopped while the team is on the floor: %d in 155 s", fl.waves)
	}
	if n := coopBots(w, 1); n > coopWaveCap(coopFloorSpec[0].wave, 1) {
		t.Fatalf("alive droids %d exceed the cap %d", n, coopWaveCap(coopFloorSpec[0].wave, 1))
	}
}

// TestCoopDroidHunts — дроид идёт к игроку по этажу (в обход колонн) и
// стреляет: игрок получает урон (§18.3).
func TestCoopDroidHunts(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	pl.pos = vec3{25.5, coopFloorTop(0), 16.5}                         // подъезд, перед фасадом
	bot := w.spawnDroid("guard", 0, vec3{10.5, coopFloorTop(0), 16.5}) // за колонной: прямой видимости нет
	advance(w, clock, 30*7)
	if d := bot.pos.sub(pl.pos).length(); d > coopSightRange {
		t.Fatalf("droid did not come within sight: %.1f", d)
	}
	if pl.hp >= classes["hacker"].hp {
		t.Fatalf("player took no damage from a droid in 7 s (hp=%d)", pl.hp)
	}
	if pl.hurtAt.IsZero() {
		t.Fatalf("hurtAt not stamped — regen would run mid-fight")
	}
}

// TestCoopScoreAndRespawn — счёт [дроиды, потери], респаун на чекпойнте
// последнего этажа через 8 с (§18.1, §18.3).
func TestCoopScoreAndRespawn(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	bot := w.spawnDroid("scout", 2, vec3{25.5, coopFloorTop(2), 40})
	if !w.damage(pl, bot, 999) {
		t.Fatalf("scout must die")
	}
	if w.cp.kills != 1 || pl.frags != 1 {
		t.Fatalf("kills=%d frags=%d", w.cp.kills, pl.frags)
	}
	w.cp.cur = 2 // команда достигла B3
	w.envDamage(pl, 999, 0)
	if w.cp.losses != 1 || pl.respawnAt.Sub(w.now()) != coopRespawnDelay {
		t.Fatalf("losses=%d respawn in %v", w.cp.losses, pl.respawnAt.Sub(w.now()))
	}
	advance(w, clock, 30*9)
	w.handleMessage(pl, message{"t": "respawn", "cls": "hacker"})
	if !pl.alive || pl.pos[1] != coopFloorTop(2) {
		t.Fatalf("respawn: alive=%v y=%.1f", pl.alive, pl.pos[1])
	}
	if w.scores != [2]int{1, 1} {
		t.Fatalf("scores = %v", w.scores)
	}
}

// coopJackB3 — хакер джекнут на B3 у терминала, сеть этажа открыта,
// излучатель в его владении (белый ящик: без ожидания portscan/trojan).
func coopJackB3(t *testing.T, w *world, pl *player) *device {
	t.Helper()
	t2 := w.cyber.devices["t2"]
	pl.pos = t2.pos.add(vec3{0.6, 0, 0})
	pl.jacked, pl.jackHost = true, t2
	pl.scanned = map[string]bool{"t2": true, "sw2": true, "emp2": true}
	emp := w.cyber.devices["emp2"]
	emp.owner = pl.id
	return emp
}

// TestCoopEMP — импульс оглушает дроидов в радиусе, перезарядка
// отвечает denied cooldown (§18.6).
func TestCoopEMP(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	emp := coopJackB3(t, w, pl)
	near := w.spawnDroid("tank", 2, emp.pos.add(vec3{3, 0, 0}))
	far := w.spawnDroid("tank", 2, emp.pos.add(vec3{0, 0, -30}))
	if far.pos.sub(emp.pos).length() <= empRadius {
		t.Fatalf("test layout: far droid is inside emp radius")
	}
	w.handleMessage(pl, message{"t": "ctrl", "dev": "emp2", "action": "toggle"})
	if near.bot.stunUntil.Sub(w.now()) != empStun || !far.bot.stunUntil.IsZero() {
		t.Fatalf("emp stun: near=%v far=%v", near.bot.stunUntil.Sub(w.now()), far.bot.stunUntil)
	}
	w.handleMessage(pl, message{"t": "ctrl", "dev": "emp2", "action": "toggle"})
	assertDenied(t, w, pl, "cooldown")
	// оглушённый не двигается
	before := near.pos
	advance(w, clock, 30)
	if near.pos != before {
		t.Fatalf("stunned droid moved")
	}
	if !far.bot.stunUntil.IsZero() {
		t.Fatalf("second emp must not fire during cooldown")
	}
}

// TestCoopSubvert — только оглушённый дроид в радиусе; после работы —
// team 0, союзник, команда узнаёт код шлюза этажа (§18.7).
func TestCoopSubvert(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	coopJackB3(t, w, pl)
	droid := w.spawnDroid("guard", 2, pl.jackHost.pos.add(vec3{4, 0, 0}))
	w.handleMessage(pl, message{"t": "run", "prog": "subvert"})
	assertDenied(t, w, pl, "no_target") // не оглушён
	droid.bot.stunUntil = w.now().Add(empStun)
	w.handleMessage(pl, message{"t": "run", "prog": "subvert"})
	if len(pl.progs) != 1 || pl.progs[0].prog != "subvert" {
		t.Fatalf("subvert not queued: %v", pl.progs)
	}
	if droid.team != 1 {
		t.Fatalf("subverted before the program finished")
	}
	out := advance(w, clock, 30*7)
	if droid.team != 0 || !droid.bot.ally || droid.bot.owner != pl.id {
		t.Fatalf("droid not subverted: team=%d ally=%v", droid.team, droid.bot.ally)
	}
	if !hasCoopEv(out, "secret") {
		t.Fatalf("no secret event with the floor code")
	}
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == "secret" && om.msg["code"] != coopFloorSpec[2].code {
			t.Fatalf("secret code = %v, want %q", om.msg["code"], coopFloorSpec[2].code)
		}
	}
}

// TestCoopRelayDisablesGas — реле расстреляно: газ выключен навсегда,
// сеть его больше не слушается (§18.5).
func TestCoopRelayDisablesGas(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	f := 2
	top := coopFloorTop(f)
	gas := w.cyber.devices["g2"]
	w.cp.cur = f
	w.coopArmTraps()
	if !gas.open || gas.disabled {
		t.Fatalf("gas must start armed")
	}
	r := w.cp.relays["r2a"]
	pl.pos = vec3{25.5, top, 31.5}
	rel := r.box.min.add(r.box.max).scaled(0.5)
	eyes := pl.pos.add(vec3{0, eyeHeight, 0})
	d := rel.sub(eyes)
	yaw := math.Atan2(d[0], d[2])
	pitch := math.Atan2(d[1], math.Hypot(d[0], d[2]))
	shots := 0
	for !r.dead && shots < 20 {
		w.handleMessage(pl, message{"t": "fire", "yaw": yaw, "pitch": pitch})
		if has := func() bool {
			for _, om := range w.takeOut() {
				if om.msg["t"] == "shot" && om.msg["relay"] == r.id {
					return true
				}
			}
			return false
		}(); has {
			shots++
		}
		advance(w, clock, 12) // темп пистолета 3/с
	}
	if !r.dead || shots != (relayHP+17)/18 {
		t.Fatalf("relay dead=%v after %d hits", r.dead, shots)
	}
	if !gas.disabled || gas.open {
		t.Fatalf("gas still live after relay destroyed: open=%v disabled=%v", gas.open, gas.disabled)
	}
	pl.jacked, pl.jackHost = true, w.cyber.devices["t2"]
	pl.scanned = map[string]bool{"t2": true, "sw2": true, "g2": true}
	gas.owner = pl.id
	w.handleMessage(pl, message{"t": "ctrl", "dev": "g2", "action": "toggle"})
	assertDenied(t, w, pl, "disabled")
}

// TestCoopExitByCode — три пути шлюза: код на панели открывает створку,
// неверный код даёт подсказку, этаж считается вскрытым (§18.4).
func TestCoopExitByCode(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	pad := w.cyber.devices["pad1"] // шлюз −1
	pl.pos = pad.pos.add(vec3{0, -1.3, 0})
	w.handleMessage(pl, message{"t": "enter", "dev": "pad1", "code": "0000"})
	match := -1
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" {
			match, _ = om.msg["match"].(int) // сервер шлёт int, num() читает только float64
		}
	}
	if match != 1 { // «2077»: одна цифра «0» на месте
		t.Fatalf("hint match = %d, want 1", match)
	}
	*clock = clock.Add(2 * time.Second) // анти-флуд §16.7
	w.handleMessage(pl, message{"t": "enter", "dev": "pad1", "code": coopFloorSpec[1].code})
	out := advance(w, clock, 1)
	if d := w.cyber.devices["exit1"]; !d.open {
		t.Fatalf("exit door not open after the right code")
	}
	if !w.cp.floors[1].open || !hasCoopEv(out, "exit") {
		t.Fatalf("floor -1 not marked open / no event")
	}
}

// TestCoopDialogueAndPuzzle — подъезд: дверь здания держит копия №7
// (панель отвечает «held»), угроза возвращает к выбору, честный ответ ведёт
// к пятнашкам; дверь закрыта до решения и открыта после; ходы валидируются
// (§18.9).
func TestCoopDialogueAndPuzzle(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	pl.pos = w.cyber.devices["pad0"].pos.add(vec3{0, -1.3, 0})
	w.handleMessage(pl, message{"t": "enter", "dev": "pad0", "code": coopFloorSpec[1].code})
	held := false
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" {
			held = om.msg["held"] != nil && om.msg["ok"] == false
		}
	}
	if !held {
		t.Fatalf("the building door must be held by the archive copy before the talk")
	}
	pl.pos = w.cp.archive.add(vec3{0, 0, -1.4}) // терминал-архив у двери
	pl.keys.interact = true
	w.interactTick(pl)
	pl.keys.interact = false
	if pl.dlg != "n0" {
		t.Fatalf("dlg = %q", pl.dlg)
	}
	pick := func(id string) {
		*clock = clock.Add(dlgRate)
		w.handleMessage(pl, message{"t": "dlg", "pick": id})
	}
	pick("a2")
	if pl.dlg != "n2" {
		t.Fatalf("threat must lead to n2, got %q", pl.dlg)
	}
	pick("__go")
	pick("a1")
	pick("__go")
	if pl.dlg != "puzzle" {
		t.Fatalf("dlg = %q, want puzzle", pl.dlg)
	}
	p := w.cp.puzzle
	before := p.tiles
	*clock = clock.Add(puzzleRate)
	w.handleMessage(pl, message{"t": "puzzle", "move": float64(p.blank)})
	if p.moves != 0 || p.tiles != before {
		t.Fatalf("illegal move accepted")
	}
	for i := range p.tiles {
		p.tiles[i] = (i + 1) % len(p.tiles)
	}
	p.tiles[7], p.tiles[8], p.blank = 0, 8, 7
	*clock = clock.Add(puzzleRate)
	w.handleMessage(pl, message{"t": "puzzle", "move": float64(8)})
	if !p.solved || !w.cp.dlg.passed || pl.dlg != "done" {
		t.Fatalf("puzzle solved=%v passed=%v dlg=%q", p.solved, w.cp.dlg.passed, pl.dlg)
	}
	if d := w.cyber.devices["exit0"]; d.locked || !d.open {
		t.Fatalf("the building door must be unlocked and open: locked=%v open=%v", d.locked, d.open)
	}
}

// TestCoopPuzzleAlwaysSolvable — перемешивание легальными ходами (§18.9).
func TestCoopPuzzleAlwaysSolvable(t *testing.T) {
	for seed := 0; seed < 50; seed++ {
		p := newPuzzleState(rand.New(rand.NewSource(int64(seed))))
		if p.isSolved() || p.blank < 0 || p.blank >= len(p.tiles) {
			t.Fatalf("seed %d: solved=%v blank=%d", seed, p.isSolved(), p.blank)
		}
		seen := map[int]int{}
		for _, v := range p.tiles {
			seen[v]++
		}
		if len(seen) != len(p.tiles) {
			t.Fatalf("seed %d: tiles not a permutation", seed)
		}
	}
}

// TestCoopLiftRides — многоразовый лифт: единственная кнопка стоит на
// платформе и едет с ней; нажимает только стоящий на платформе; ходит
// туда-обратно сколько угодно (§18.2).
func TestCoopLiftRides(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	lift := -1
	for i := range w.lifts {
		if w.lifts[i].id == "lift2" {
			lift = i
		}
	}
	if lift < 0 || !w.lifts[lift].reusable {
		t.Fatalf("lift2 missing or not reusable")
	}
	l := &w.lifts[lift]
	var btn *mapProp
	buttons := 0
	for i := range w.m.props {
		p := &w.m.props[i]
		if p.Kind != "liftbtn" {
			continue
		}
		buttons++
		if p.To == "lift2" {
			btn = p
		}
	}
	if btn == nil || !btn.OnPlatform || buttons != len(w.lifts) {
		t.Fatalf("one platform button per lift expected: lifts=%d buttons=%d onPlatform=%v", len(w.lifts), buttons, btn != nil && btn.OnPlatform)
	}
	if bp := w.liftBtnPos(btn); bp[1] != l.top || math.Abs(bp[0]-l.x) > l.half || math.Abs(bp[2]-l.z) > l.half {
		t.Fatalf("button must sit on the platform: btn=%v lift=(%.1f,%.1f,top %.1f)", bp, l.x, l.z, l.top)
	}
	top, low := coopFloorTop(2), coopFloorTop(3)
	// рядом с шахтой, но не на платформе — отказ, лифт стоит
	pl.pos = vec3{l.x, top, l.z + l.half + 1.2}
	w.pressLiftButton(pl, btn.ID)
	if l.moving {
		t.Fatalf("lift left without a passenger")
	}
	if !hasDenied(w.takeOut(), pl.id, "too_far") {
		t.Fatalf("pressing from beside the shaft must be refused")
	}
	// на платформе — вниз (пассажир едет)
	pl.pos = vec3{l.x + 0.6, top, l.z}
	w.pressLiftButton(pl, btn.ID)
	if !l.moving {
		t.Fatalf("button on the platform did not start the lift")
	}
	advance(w, clock, 30*3)
	if l.top != low || pl.pos[1] != low {
		t.Fatalf("lift top=%.1f rider y=%.1f, want %.1f", l.top, pl.pos[1], low)
	}
	if w.liftBtnPos(btn)[1] != low {
		t.Fatalf("platform button did not ride down with the lift: y=%.1f", w.liftBtnPos(btn)[1])
	}
	// та же кнопка — обратно наверх, затем снова вниз: лифт многоразовый
	for _, want := range []float64{top, low, top} {
		w.pressLiftButton(pl, btn.ID)
		advance(w, clock, 30*3)
		if l.top != want || pl.pos[1] != want {
			t.Fatalf("lift top=%.1f rider=%.1f, want %.1f", l.top, pl.pos[1], want)
		}
	}
}

// TestCoopPitAndEnd — бездна возвращает на чекпойнт с уроном; извлечение
// весов — победа; время — поражение (§18.2, §18.8).
func TestCoopPitAndEnd(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	w.cp.cur = 6 // −7: мост
	pz := w.cp.pits[0]
	pl.pos = pz.box.min.add(pz.box.max).scaled(0.5)
	advance(w, clock, 1)
	if pl.hp != classes["hacker"].hp-coopPitDamage || pl.pos[1] != coopFloorTop(6) {
		t.Fatalf("pit: hp=%d y=%.1f", pl.hp, pl.pos[1])
	}
	// ядро: 60 с в радиусе. Волны B10 отодвинуты — здесь проверяется канал,
	// а не дуэль с дроидами (без этого одиночку у ядра убивают за ~20 с).
	w.cp.cur = 10
	w.cp.floors[10] = coopFloorState{awake: true, nextWaveAt: w.now().Add(time.Hour)}
	pl.pos = w.cp.core.add(vec3{1.5, 0, 0})
	pl.hp = classes["hacker"].hp
	advance(w, clock, 30*30)
	if !w.matchActive || w.cp.extract < 0.49 || w.cp.extract > 0.51 {
		t.Fatalf("extract progress after 30 s = %.2f (active=%v)", w.cp.extract, w.matchActive)
	}
	out := advance(w, clock, 30*31)
	end := ""
	for _, om := range out {
		if om.msg["t"] == "matchend" {
			end, _ = om.msg["reason"].(string)
			if om.msg["winner"] != 0 {
				t.Fatalf("winner = %v", om.msg["winner"])
			}
		}
	}
	if end != "weights" || !w.cp.over {
		t.Fatalf("reason = %q", end)
	}

	w2, clock2, _ := coopTestWorld(t)
	*clock2 = clock2.Add(coopMatchLen + time.Second)
	out = advance(w2, clock2, 1)
	end = ""
	for _, om := range out {
		if om.msg["t"] == "matchend" {
			end, _ = om.msg["reason"].(string)
		}
	}
	if end != "time" {
		t.Fatalf("timeout reason = %q", end)
	}
}

// TestCoopStairsDescentWalk — спуск по маршу «ногами»: игрок с середины
// лестницы идёт вниз и достигает пола нижнего этажа (e2e застревал на y
// 49.5 и не доходил до −1).
func TestCoopStairsDescentWalk(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	pl := &player{id: 42, team: 0, cls: "assault", hp: 100, alive: true, pos: vec3{22.5, 49.5, 37.5}}
	pl.yaw = 0 // вниз марша: к подножию (z растёт)
	for i := 0; i < 300 && pl.pos[1] > 46.6; i++ { // до 10 с
		pl.keys.w = true
		w.m.movePlayerBlocked(pl, 1.0/30.0, w.doorBlocker(pl))
	}
	if pl.pos[1] > 46.6 {
		t.Fatalf("stuck on stairs: pos=%v after descent", pl.pos)
	}
}
