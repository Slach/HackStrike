package main

import (
	"math"
	"math/rand"
	"strconv"
	"testing"
	"time"
)

// coopTestWorld — комната коопа с инъекционными часами; первый join
// стартует матч (60 минут), игрок — хакер на улице у входа.
func coopTestWorld(t *testing.T) (*world, *time.Time, *player) {
	t.Helper()
	w := newCoopWorld(mustParseCoopMap(t))
	clock := time.Unix(1_700_000_000, 0)
	w.now = func() time.Time { return clock }
	pl := w.addPlayer(1, "tester", "hacker", -1)
	w.takeOut()
	return w, &clock, pl
}

// coopPatrolBots — живые патрульные дроиды (с маршрутом).
func coopPatrolBots(w *world) (n int) {
	for _, pl := range w.players {
		if pl.bot != nil && !pl.bot.aiDefender && pl.alive && len(pl.bot.patrol) > 0 {
			n++
		}
	}
	return n
}

// coopBots — живые дроиды (все или только team 1).
func coopBots(w *world, team int) (n int) {
	for _, pl := range w.players {
		if pl.bot != nil && !pl.bot.aiDefender && pl.alive && (team < 0 || pl.team == team) {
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

// floorIndex — индекс этажа по номеру (1, 0, −1…−8).
func floorIndex(w *world, n int) int {
	for i := range w.m.Floors {
		if w.m.Floors[i].N == n {
			return i
		}
	}
	return -1
}

// TestCoopWelcome — welcome с mode=coop, одна команда, старт на улице
// (этаж 0), срез режима с настоящим номером этажа (§18.1, §18.12).
func TestCoopWelcome(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	if !w.coop || w.cp == nil || pl.team != 0 || pl.pos[1] != 0 {
		t.Fatalf("coop=%v team=%d y=%.1f", w.coop, pl.team, pl.pos[1])
	}
	advance(w, clock, 1)
	for _, om := range w.takeOut() {
		if om.msg["t"] != "snap" {
			continue
		}
		cs, ok := om.msg["coop"].(message)
		if !ok || cs["floor"] != 0 || cs["label"] != "0" {
			t.Fatalf("snap.coop = %v", om.msg["coop"])
		}
	}
	if w.matchLen != coopMatchLen {
		t.Fatalf("matchLen = %v", w.matchLen)
	}
}

// TestCoopCheckpointDescend — команда спускается на −3: чекпойнт, событие
// floor с данными этажа из файла, респаун на новом чекпойнте (§18.1).
func TestCoopCheckpointDescend(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -3)
	pl.pos = vec3(w.m.Floors[i].Spawn[0])
	out := advance(w, clock, 2)
	if w.cp.cur != i {
		t.Fatalf("cur = %d, want %d", w.cp.cur, i)
	}
	found := false
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == "floor" && om.msg["n"] == -3 && om.msg["label"] == "−3" && om.msg["name"] == "Энергоблок" {
			found = true
		}
	}
	if !found {
		t.Fatalf("no floor event with level-file data")
	}
	w.envDamage(pl, 999, 0)
	advance(w, clock, 30*9)
	w.handleMessage(pl, message{"t": "respawn", "cls": "hacker"})
	if !pl.alive || pl.pos != vec3(w.m.Floors[i].Spawn[0]) {
		t.Fatalf("respawn away from the −3 checkpoint: %v", pl.pos)
	}
}

// TestCoopCodesPerMatch — коды генерируются на матч: шлюз этажа и решётка
// спуска — один код, длины 4 (шлюзы, вход) и 6 (лифт); новый матч — новые коды
// (§18.6).
func TestCoopCodesPerMatch(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	if len(w.cp.codes["floor1"]) != 4 || len(w.cp.codes["shaft"]) != 6 || len(w.cp.codes["entry-s"]) != 4 {
		t.Fatalf("codes = %v", w.cp.codes)
	}
	for k := 1; k <= 8; k++ {
		a := w.cyber.devices["gateA-"+strconv.Itoa(k)]
		if a == nil {
			t.Fatalf("floor -%d: gate door missing", k)
		}
		if a.code == "" || !a.locked {
			t.Fatalf("floor -%d gate: A=%q locked=%v", k, a.code, a.locked)
		}
	}
	w2, _, _ := coopTestWorld(t)
	same := 0
	for g, c := range w.cp.codes {
		if w2.cp.codes[g] == c {
			same++
		}
	}
	if same == len(w.cp.codes) {
		t.Fatalf("two matches share every code (%d groups): codes are not per-match", len(w.cp.codes))
	}
}

// TestCoopGateByCode — шлюз: неверный код даёт подсказку и замораживает
// панель (у всех), верный — открывает створку, событие exit, указатель
// цели переключается с записки на шлюз (§18.4, §18.6).
func TestCoopGateByCode(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	pad := w.cyber.devices["padA-1"]
	doorA := w.cyber.devices["gateA-1"]
	pl.pos = pad.pos
	if cs := w.coopSnap(); cs["keyKnown"] != false {
		t.Fatalf("keyKnown before any intel: %v", cs["keyKnown"])
	}
	w.handleMessage(pl, message{"t": "enter", "dev": "padA-1", "code": "0000"}) // подсказка, padA заморожен
	*clock = clock.Add(2100 * time.Millisecond)                                 // анти-флуд игрока (2 с) прошёл
	w.handleMessage(pl, message{"t": "enter", "dev": "padA-1", "code": "0000"}) // заморожен: без подсказки
	*clock = clock.Add(2100 * time.Millisecond)
	pl.pos = w.cyber.devices["pdA-1"].pos // перешли к панели решётки спуска — она не заморожена
	w.handleMessage(pl, message{"t": "enter", "dev": "pdA-1", "code": "0000"})
	hints, frozen, left := 0, 0, 0
	for _, om := range w.takeOut() {
		if om.msg["t"] != "code" {
			continue
		}
		if om.msg["frozen"] != nil {
			frozen++
			left, _ = om.msg["frozen"].(int)
			if om.msg["match"] != nil || om.msg["mask"] != nil {
				t.Fatalf("frozen reply must not hint: %v", om.msg)
			}
		} else if om.msg["ok"] == false {
			hints++
		}
	}
	if hints != 2 || frozen != 1 {
		t.Fatalf("hints=%d frozen=%d, want 2 and 1 (freeze is per keypad, no hint while frozen)", hints, frozen)
	}
	if left < 0 || left > 1 { // заморозка 3 с на всю панель — анти-флуд игрока (2 с) её не отменяет
		t.Fatalf("padA frozen for %d s, want 0..1", left)
	}
	pl.pos = pad.pos
	advance(w, clock, 30*8)
	w.handleMessage(pl, message{"t": "enter", "dev": "padA-1", "code": doorA.code})
	ok := false
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" && om.msg["ok"] == true {
			ok = true
		}
	}
	if !ok || !doorA.open || doorA.locked {
		t.Fatalf("right code must open the gate: ok=%v open=%v locked=%v", ok, doorA.open, doorA.locked)
	}
	out := advance(w, clock, 1)
	if !w.cp.floors[floorIndex(w, -1)].open || !hasCoopEv(out, "exit") {
		t.Fatalf("floor -1 not marked open / no exit event")
	}
	if !w.cp.known["floor1"] || w.coopSnap()["codes"].(map[string]string)["floor1"] != doorA.code {
		t.Fatalf("code entered right — the team knows it: known=%v snap=%v", w.cp.known["floor1"], w.coopSnap())
	}
	// решётка спуска с −1 — тот же код этажа, своя створка и своя панель
	if gd := w.cyber.devices["gdA-1"]; gd.code != doorA.code || !gd.locked {
		t.Fatalf("the descent gate shares the floor code and is its own door: %+v", gd)
	}
}

// killPass — убить носителя пропуска на этаже f и дать тик: команда
// узнаёт код (§18.6). Возвращает группу пропуска.
func killPass(t *testing.T, w *world, clock *time.Time, f int) ([]outMsg, string) {
	t.Helper()
	f1 := floorIndex(w, 1)
	if f == f1 {
		w.cp.floors[f1].awake = true
	}
	w.spawnWave(f, 1)
	var b *player
	for _, pl := range w.players {
		if pl.bot != nil && pl.bot.pass != "" {
			b = pl
		}
	}
	if b == nil {
		t.Fatalf("wave on floor %d must bring a pass carrier", f)
	}
	g := b.bot.pass
	b.hp, b.alive = 0, false
	return advance(w, clock, 1), g
}

// TestCoopPassRevealsCode — носитель пропуска приходит с волной, его смерть
// отдаёт команде код; указатель цели переключается с носителя на выход
// (§18.6, ревизия 2026-12-19: записок у шлюзов нет).
func TestCoopPassRevealsCode(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	f1 := floorIndex(w, 1)
	if w.m.Floors[f1].Gate != "pass" {
		t.Fatalf("floor 1 gate = %q, want pass", w.m.Floors[f1].Gate)
	}
	w.cp.cur = f1
	pl.pos = vec3{24, 6, 56}
	if w.coopSnapFor(pl)["keyKnown"] != false || w.coopSnapFor(pl)["gate"] != "pass" {
		t.Fatalf("before the pass: snap=%v", w.coopSnapFor(pl))
	}
	if len(w.cp.notes) != 0 {
		t.Fatalf("notes must be gone from the level: %d", len(w.cp.notes))
	}
	msgs, g := killPass(t, w, clock, f1)
	if g != "floor1" || !w.cp.known["floor1"] {
		t.Fatalf("carrier death must reveal floor1: g=%q known=%v", g, w.cp.known["floor1"])
	}
	found := false
	for _, om := range msgs {
		if om.msg["t"] == "coop" && om.msg["ev"] == "secret" && om.msg["code"] == w.cp.codes["floor1"] && om.msg["gives"] == "floor1" {
			found = true
		}
	}
	if !found {
		t.Fatalf("pass must fire secret with the code")
	}
	if w.coopSnapFor(pl)["keyKnown"] != true {
		t.Fatalf("keyKnown must be true after the pass")
	}
	// код известен — новых носителей на этаже нет
	w.spawnWave(f1, 1)
	for _, pl := range w.players {
		if pl.bot != nil && pl.bot.pass != "" {
			t.Fatalf("no carrier once the code is known")
		}
	}
}

// TestCoopPassInSnapshot — волна приносит ровно одного носителя, пока код
// не известен; это же поле (bot.pass) уходит в снапшот меткой pass.
func TestCoopPassCarrier(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	f1 := floorIndex(w, 1)
	w.cp.floors[f1].awake = true
	w.spawnWave(f1, 1)
	n := 0
	for _, pl := range w.players {
		if pl.bot != nil && pl.alive && pl.bot.pass != "" {
			if pl.bot.pass != "floor1" || pl.bot.kind != "guard" {
				t.Fatalf("carrier must be a guard with floor1: %s %s", pl.bot.kind, pl.bot.pass)
			}
			n++
		}
	}
	if n != 1 {
		t.Fatalf("carriers=%d, want 1", n)
	}
}

// TestCoopShaftMasked — обрывки кода лифта открывают свои разряды, остальные
// «?» (§18.6).
func TestCoopShaftMasked(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	if got := w.coopShaftMasked(); got != "??????" {
		t.Fatalf("masked = %q", got)
	}
	w.coopRevealShaft(0, "A")
	w.coopRevealShaft(2, "C")
	code := w.cp.codes["shaft"]
	want := code[:2] + "??" + code[4:]
	if got := w.coopShaftMasked(); got != want {
		t.Fatalf("masked = %q, want %q", got, want)
	}
}

// TestCoopRootkitSecrets — перепрошитый дроид отдаёт код следующего шлюза и
// обрывок кода лифта (§18.4, §18.6, §18.7).
func TestCoopRootkitSecrets(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	i := floorIndex(w, -2)
	b := w.spawnDroid("guard", i, vec3{60, w.m.Floors[i].Y, 52})
	w.coopRootkitDone(pl, &program{prog: "rootkit", dev: "droid:" + strconv.FormatUint(b.id, 10)})
	if b.team != 0 || !b.bot.ally {
		t.Fatalf("droid not reflashed: team=%d", b.team)
	}
	if !w.cp.known["floor3"] {
		t.Fatalf("reflashed droid did not reveal the next gate code")
	}
	if w.cp.shaftParts == 0 {
		t.Fatalf("reflashed droid on -2 did not reveal a shaft fragment")
	}
}

// TestCoopRootkitTarget — цель rootkit'а с таба устройства (§18.7, ред.
// 2026-12-22): ближайший ОГЛУШЁННЫЙ враг в радиусе центра; неоглушённый и
// союзный — мимо.
func TestCoopRootkitTarget(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	center := vec3{40, y, 40}
	near := w.spawnDroid("scout", i, vec3{46, y, 40})
	far := w.spawnDroid("guard", i, vec3{52, y, 40})
	wake := w.spawnDroid("scout", i, vec3{41, y, 40}) // оглушения нет — мимо
	now := w.now()
	near.bot.stunUntil = now.Add(10 * time.Second)
	far.bot.stunUntil = now.Add(10 * time.Second)
	if got := w.coopRootkitTarget(pl, center, 18); got == nil || got.id != near.id {
		t.Fatalf("nearest stunned enemy expected, got %v", got)
	}
	if got := w.coopRootkitTarget(pl, center, 5); got != nil {
		t.Fatalf("outside radius must be ignored, got %v", got.id)
	}
	near.bot.stunUntil = time.Time{} // оглушение кончилось — следующий по радиусу
	if got := w.coopRootkitTarget(pl, center, 18); got == nil || got.id != far.id {
		t.Fatalf("unstunned nearest must be skipped, got %v", got)
	}
	_ = wake
}

// TestCoopRelayOpensDoor — реле у входа в инженерную: разбито — дверь
// открыта навсегда (§18.3).
func TestCoopRelayOpensDoor(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	d := w.cyber.devices["entry-e"]
	r := w.cp.relays["relay-entry-e"]
	if d == nil || r == nil || !d.locked || d.open {
		t.Fatalf("entry-e must start locked and closed")
	}
	w.coopRelayDead(r, pl)
	if d.locked || !d.open || !d.disabled {
		t.Fatalf("relay destroyed: locked=%v open=%v disabled=%v", d.locked, d.open, d.disabled)
	}
}

// TestCoopDialogueAndPuzzle — дверь Архива держит копия №7 (панель
// отвечает «held»), угроза возвращает к выбору, честный ответ ведёт к
// пятнашкам; дверь закрыта до решения и открыта после; ходы валидируются;
// узлы диалога — из файла уровня (§18.3).
func TestCoopDialogueAndPuzzle(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	d := w.cyber.devices["entry-w"]
	pl.pos = d.pos.add(vec3{0, 0, 2})
	w.handleMessage(pl, message{"t": "enter", "dev": "entry-w", "code": "0000"})
	held := false
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" {
			held = om.msg["held"] != nil && om.msg["ok"] == false
		}
	}
	if !held || !d.locked {
		t.Fatalf("the Archive door must be held by the copy before the talk: held=%v locked=%v", held, d.locked)
	}
	pl.pos = w.cp.archives[0].add(vec3{1.2, 0, 0})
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
	// space у архива: передний фронт (interactTick ловит именно нажатие)
	reopen := func() {
		pl.keys.interact = false
		w.interactTick(pl)
		pl.keys.interact = true
		w.interactTick(pl)
		pl.keys.interact = false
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
	// контракт кадра (баг-репорт 2026-12-19: клиент ждал 4×4 и молча терял доску 3×3)
	if m := w.puzzleMsg(); m["size"] != puzzleSize || len(m["tiles"].([]int)) != puzzleSize*puzzleSize {
		t.Fatalf("puzzle frame must carry size and size² tiles: %v", m)
	}
	before := p.tiles
	*clock = clock.Add(puzzleRate)
	w.handleMessage(pl, message{"t": "puzzle", "move": float64(p.blank)})
	if p.moves != 0 || p.tiles != before {
		t.Fatalf("illegal move accepted")
	}
	// выход из беседы: close гасит диалог; пока ходов нет — с начала
	closed := false
	w.handleMessage(pl, message{"t": "dlg", "close": float64(1)})
	for _, om := range w.takeOut() {
		closed = closed || (om.to == pl.id && om.msg["t"] == "dlg" && om.msg["node"] == "close")
	}
	if pl.dlg != "" || !closed {
		t.Fatalf("close must end the talk and tell the client: dlg=%q closed=%v", pl.dlg, closed)
	}
	reopen()
	if pl.dlg != "n0" {
		t.Fatalf("no moves yet: reopen must start the talk from n0, got %q", pl.dlg)
	}
	pick("a1")
	pick("__go")
	// первый ход — и выход: вернётся сразу к доске
	*clock = clock.Add(puzzleRate)
	idx := firstLegal(p)
	if idx < 0 {
		t.Fatalf("test: no legal move on a shuffled board")
	}
	w.handleMessage(pl, message{"t": "puzzle", "move": float64(idx)}) // как клиент: счётчик ходов растёт
	if p.moves != 1 {
		t.Fatalf("moves = %d, want 1", p.moves)
	}
	w.handleMessage(pl, message{"t": "dlg", "close": float64(1)})
	w.takeOut()
	if pl.dlg != "" {
		t.Fatalf("close must end the talk: %q", pl.dlg)
	}
	reopen()
	if pl.dlg != "puzzle" {
		t.Fatalf("board started: reopen must return to the board, got %q", pl.dlg)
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
	if d.locked || !d.open {
		t.Fatalf("the Archive door must be unlocked and open: locked=%v open=%v", d.locked, d.open)
	}
}

// firstLegal — индекс тайла, соседнего с пустой клеткой (ход по правилам);
// доска возвращается как была.
func firstLegal(p *puzzleState) int {
	b := p.blank
	for _, i := range []int{b - 1, b + 1, b - puzzleSize, b + puzzleSize} {
		if i >= 0 && i < len(p.tiles) && p.move(i) {
			p.move(b)
			return i
		}
	}
	return -1
}

// TestCoopPuzzleAlwaysSolvable — перемешивание легальными ходами (§18.3).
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

// TestCoopWaves — этаж просыпается с первым игроком: волна нужного размера
// из данных файла, и волны НЕ КОНЧАЮТСЯ, пока команда на этаже (§18.7).
func TestCoopWaves(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	pl.pos = vec3{30.7, w.m.Floors[i].Y, 46.9} // кольцевой коридор −1
	out := advance(w, clock, 30*5)             // первая волна через 4 с
	if !hasCoopEv(out, "wave") {
		t.Fatalf("no wave event after 5 s")
	}
	// только волновые дроиды: патрульные (с маршрутом) на этаже с начала матча
	// соло: base × 0,4 (casual-решение 2026-12-04, §18.7), минимум 1
	if want := w.waveSize(w.m.Floors[i].Wave.Base, 1); want < 1 || want > 2 {
		t.Fatalf("solo wave size must be casual (1–2 droids), formula gives %d", want)
	}
	if n := coopBots(w, 1) - coopPatrolBots(w); n != w.waveSize(w.m.Floors[i].Wave.Base, 1) {
		t.Fatalf("wave size = %d, want %d (solo = base × 0,4; patrols not counted)", n, w.waveSize(w.m.Floors[i].Wave.Base, 1))
	}
	for _, p := range w.players {
		if p.bot != nil && !p.bot.aiDefender && len(p.bot.patrol) == 0 && w.coopFloorOf(p.pos[1]) != i {
			t.Fatalf("wave droid spawned off-floor: y=%.1f", p.pos[1])
		}
	}
	advance(w, clock, 30*150) // 2,5 минуты команда стоит на этаже
	fl := &w.cp.floors[i]
	// соло, casual: волна = 1 дроид, потолок = волна + 1 = 2 — пока оба
	// живы, третья не нужна; меньше двух волн за 155 с — волны остановились
	if cap := w.waveCap(w.m.Floors[i].Wave.Base, 1); fl.waves < 2 || fl.waves > cap {
		t.Fatalf("waves while the team is on the floor: %d in 155 s, cap %d", fl.waves, cap)
	}
	// волновые дроиды ЭТОГО этажа: патрульные (с маршрутом) других этажей —
	// отдельная популяция и в потолок не входят
	n := 0
	for _, b := range w.players {
		if b.bot != nil && !b.bot.aiDefender && b.alive && len(b.bot.patrol) == 0 && w.coopFloorOf(b.pos[1]) == i {
			n++
		}
	}
	// потолок — про насыщение (§18.7), не жёсткий предел: смерть одного
	// дроида в момент старта волны даёт cap + один размер волны
	if cap, one := w.waveCap(w.m.Floors[i].Wave.Base, 1), w.waveSize(w.m.Floors[i].Wave.Base, 1); n > cap+one || cap != one+1 {
		t.Fatalf("alive wave droids %d exceed the cap %d (+one wave = %d); cap must be one wave + 1", n, cap, one)
	}
}

// TestCoopWaveCapPair — потолок живых дроидов волн для двоих: волна + 1, а
// не две волны (ревизия 2026-12-31: «двух пулемётчиков разматывает охрана
// −1 за 5 с» — 4 дроида плюс 3 патрульных).
func TestCoopWaveCapPair(t *testing.T) {
	w, _, _ := coopTestWorld(t) // «обычная» сложность: множители 1
	for _, tc := range []struct{ base, humans, size, cap int }{
		{2, 1, 1, 2}, // −1, соло
		{2, 2, 2, 3}, // −1, вдвоём: было 4
		{3, 2, 2, 3}, // −3, вдвоём: было 4
		{5, 2, 4, 5}, // −7, вдвоём: было 8
		{5, 4, 8, 9}, // −7, вчетвером
	} {
		if got := w.waveSize(tc.base, tc.humans); got != tc.size {
			t.Fatalf("wave size base=%d humans=%d: %d, want %d", tc.base, tc.humans, got, tc.size)
		}
		if got := w.waveCap(tc.base, tc.humans); got != tc.cap {
			t.Fatalf("wave cap base=%d humans=%d: %d, want %d (wave + 1)", tc.base, tc.humans, got, tc.cap)
		}
	}
}

// TestDroidAimDelay — дроид, впервые увидевший цель, не бьёт мгновенно:
// первые 0,5 с (coopDroidAim) — прицеливание (§18.7, ревизия 2026-12-31).
func TestDroidAimDelay(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	pl.cls = "heavy"
	pl.pos = vec3{30.7, y, 46.9} // кольцевой коридор −1
	full := classes["heavy"].hp
	pl.hp = full
	bot := w.spawnDroid("guard", i, vec3{30.7, y, 44.9}) // в 2 м, прямой видимости
	if bot.bot.aimTarget != 0 {
		t.Fatalf("setup: a fresh droid must not be aimed")
	}
	advance(w, clock, 12) // 0,4 с — меньше задержки прицеливания
	if bot.bot.aimTarget != pl.id {
		t.Fatalf("droid must lock onto the visible player")
	}
	if pl.hp != full {
		t.Fatalf("player took damage before the aim delay: hp=%d", pl.hp)
	}
	advance(w, clock, 30*4)
	if pl.hp >= full {
		t.Fatalf("player took no damage after the aim delay (hp=%d)", pl.hp)
	}
}

// TestCoopDroidHunts — дроид идёт к игроку через комнаты (в обход стен) по
// навигационной сетке и стреляет: игрок получает урон (§18.7).
func TestCoopDroidHunts(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -1)
	y := w.m.Floors[i].Y
	pl.pos = vec3{30.7, y, 46.9}                         // кольцо, юго-запад
	bot := w.spawnDroid("guard", i, vec3{20.5, y, 63.5}) // порт в юго-западном квадранте: прямой видимости нет
	advance(w, clock, 30*10)
	if d := bot.pos.sub(pl.pos).length(); d > coopSightRange {
		t.Fatalf("droid did not come within sight: %.1f (at %v)", d, bot.pos)
	}
	if pl.hp >= classes["hacker"].hp {
		t.Fatalf("player took no damage from a droid in 10 s (hp=%d)", pl.hp)
	}
}

// TestCoopDroidAvoidsSafeZone — игрок на площадке лестничной клетки
// (безопасная зона): дроиды подходят, но ни один не заходит внутрь (§18.7).
func TestCoopDroidAvoidsSafeZone(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, 1)
	pl.pos = vec3{34, w.m.Floors[i].Y, 44}
	advance(w, clock, 30*12)
	n := 0
	for _, b := range w.players {
		if b.bot == nil || !b.alive {
			continue
		}
		n++
		if w.coopInSafe(w.coopFloorOf(b.pos[1]), b.pos[0], b.pos[2]) {
			t.Fatalf("droid entered the safe zone: %v", b.pos)
		}
	}
	if n == 0 {
		t.Fatalf("no droids spawned on floor 1 in 12 s")
	}
}

// TestCoopScoreAndRespawn — счёт [дроиды, потери], респаун на чекпойнте
// последнего этажа через 8 с (§18.1, §18.7).
func TestCoopScoreAndRespawn(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	i := floorIndex(w, -2)
	bot := w.spawnDroid("scout", i, vec3{60, w.m.Floors[i].Y, 52})
	if !w.damage(pl, bot, 999) {
		t.Fatalf("scout must die")
	}
	if pl.frags != 1 {
		t.Fatalf("frags=%d", pl.frags)
	}
	kills0, losses0 := w.cp.kills, w.cp.losses
	w.cp.cur = i // команда достигла −2
	w.envDamage(pl, 999, 0)
	if w.cp.losses != losses0+1 || pl.respawnAt.Sub(w.now()) != coopRespawnDelay {
		t.Fatalf("losses=%d respawn in %v", w.cp.losses, pl.respawnAt.Sub(w.now()))
	}
	advance(w, clock, 30*9)
	w.handleMessage(pl, message{"t": "respawn", "cls": "hacker"})
	if !pl.alive || pl.pos != vec3(w.m.Floors[i].Spawn[0]) {
		t.Fatalf("respawn: alive=%v pos=%v", pl.alive, pl.pos)
	}
	// ровно +1 уничтожено и +1 потеря: патрульные дроиды этажа могут тем
	// временем погибнуть в ловушках — сравниваем разницу, а не абсолют
	if w.scores != [2]int{kills0 + 1, losses0 + 1} || w.scores != [2]int{w.cp.kills, w.cp.losses} {
		t.Fatalf("scores = %v (was %v)", w.scores, [2]int{kills0, losses0})
	}
}

// TestCoopShaftNote — space у записки-обрывка открывает свою пару разрядов
// кода лифта: событие secret с двумя цифрами и срез shaft (§18.6).
// TestCoopGateMechanisms — реле и рубильник шлюза открывают двери своей
// группы навсегда и отдают код (§18.6); шахтный рубильник больше не держит
// шлюз 0-го этажа.
func TestCoopGateMechanisms(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	// карта: на каждом этаже со спуском — механизм; дающие реле/рубильники
	// стоят на этаже, чей следующий шлюз — их группа; записок нет
	for f, fl := range w.m.Floors {
		next := w.coopNextFloor(f)
		if next < 0 {
			continue
		}
		if fl.N == 0 {
			continue // на 0-м спуска нет: лестницы на 1-й свободны
		}
		if fl.Gate != "pass" && fl.Gate != "relay" && fl.Gate != "breaker" {
			t.Fatalf("floor %d gate = %q", fl.N, fl.Gate)
		}
	}
	if len(w.cp.notes) != 0 {
		t.Fatalf("notes must be gone: %d", len(w.cp.notes))
	}
	// реле −1: разбить — двери −2 (floor2) открыты
	r := w.cp.relays["r-1gd"]
	if r == nil || r.gives != "floor2" {
		t.Fatalf("r-1gd must give floor2: %+v", r)
	}
	w.coopRelayDead(r, pl)
	if !w.cp.known["floor2"] {
		t.Fatalf("relay must reveal floor2")
	}
	if d := w.cyber.devices["gateA-2"]; d == nil || d.locked || !d.open {
		t.Fatalf("gateA-2 must be open after the relay: %+v", d)
	}
	// рубильник −5: space у щитка — двери −6 (floor6) открыты; питание
	// шахты он не питает
	brk := w.cyber.devices["brk-gate"]
	if brk == nil || w.coopShaftPowered() {
		t.Fatalf("brk-gate must exist; shaft unpowered before the breaker")
	}
	pl.pos = brk.pos.add(vec3{0, 0, -1.5})
	coopPress(w, pl)
	if !brk.open || !w.cp.known["floor6"] || w.cyber.devices["gateA-6"].locked || !w.cyber.devices["gateA-6"].open {
		t.Fatalf("gate breaker must open floor6 doors: open=%v known=%v", brk.open, w.cp.known["floor6"])
	}
	if w.coopShaftPowered() {
		t.Fatalf("gate breaker must not power the shaft")
	}
	// шлюз 0-го этажа не зависит от рубильника шахты: питание не нужно
	for _, p := range w.m.props {
		if p.ID == "gdA-0" && p.Needs != "" {
			t.Fatalf("gdA-0 must not need power")
		}
	}
	advance(w, clock, 1)
	w.takeOut()
}

// TestCoopShaftPartsFromDroid — записки кода лифта нет: обрывок отдаёт
// память перепрошитого дроида (§18.6).
func TestCoopShaftPartsFromDroid(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	for _, n := range w.cp.notes {
		if n.part != nil && len(n.part) > 0 {
			t.Fatalf("shaft notes must be gone: %s", n.id)
		}
	}
	_ = pl
	w.coopRevealShaft(0, "ПАМЯТЬ ДРОИДА · ОБРЫВОК КОДА ЛИФТА")
	code := w.cp.codes["shaft"]
	advance(w, clock, 1)
	if w.coopShaftMasked() != code[:2]+"????" {
		t.Fatalf("masked = %q", w.coopShaftMasked())
	}
}

// coopPress — нажать и отпустить [ДЕЙСТВИЕ]: сервер видит нажатие по
// фронту, поэтому между нажатиями нужен тик с отпущенной клавишей.
func coopPress(w *world, pl *player) {
	pl.keys.interact = true
	w.interactTick(pl)
	pl.keys.interact = false
	w.interactTick(pl)
}

// TestCoopShaft — шахта лифта 0 → −8 (§18.4, §18.6): без питания клавиатура
// и кнопки не отвечают; рубильник включает любой класс (space); неверный
// код замораживает панель на 30 с; верный — открывает калитку, код лифта
// перестаёт быть тайной; кабина везёт стоящего 0 → −8 и обратно, кнопка
// вызова на −8 подгоняет кабину, только если код шахты уже вводили.
func TestCoopShaft(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	var lift *liftState
	for i := range w.lifts {
		if w.lifts[i].id == "shaft" {
			lift = &w.lifts[i]
		}
	}
	if lift == nil || lift.yLo != -48 || lift.speed != 6 || !lift.reusable {
		t.Fatalf("shaft lift not built from the level file: %+v", lift)
	}
	pad, door, brk := w.cyber.devices["pad-shaft"], w.cyber.devices["shaft-door"], w.cyber.devices["breaker"]
	if pad == nil || door == nil || brk == nil || len(door.code) != 6 || pad.freeze != 30*time.Second {
		t.Fatalf("shaft devices incomplete")
	}
	denied := func(reason string) bool {
		for _, om := range w.takeOut() {
			if om.msg["t"] == "denied" && om.msg["reason"] == reason {
				return true
			}
		}
		return false
	}
	// без питания: клавиатура и кнопка на платформе отказывают
	pl.pos = pad.pos
	w.handleMessage(pl, message{"t": "enter", "dev": "pad-shaft", "code": "000000"})
	if !denied("power") {
		t.Fatalf("shaft keypad must deny power before the breaker is on")
	}
	pl.pos = vec3{40, 0, 37.45}
	coopPress(w, pl)
	if !denied("power") || lift.moving {
		t.Fatalf("shaft button must deny power before the breaker is on")
	}
	// рубильник: space у щитка на 1-м этаже — любой класс
	pl.pos = brk.pos.add(vec3{0, 0, -1.5})
	coopPress(w, pl)
	if !brk.open || !w.coopShaftPowered() || !hasCoopEv(w.takeOut(), "power") {
		t.Fatalf("breaker must switch the shaft on by space")
	}
	// неверный код: заморозка 30 с — перебор ≈ 5 мин (10 проб с маской)
	pl.pos = pad.pos
	w.handleMessage(pl, message{"t": "enter", "dev": "pad-shaft", "code": "000000"})
	freeze := 0
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" && om.msg["freeze"] != nil {
			freeze = om.msg["freeze"].(int)
		}
	}
	if freeze != 30 {
		t.Fatalf("wrong shaft code must freeze the keypad for 30 s, got %d", freeze)
	}
	*clock = clock.Add(31 * time.Second)
	w.handleMessage(pl, message{"t": "enter", "dev": "pad-shaft", "code": door.code})
	ok := false
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" && om.msg["ok"] == true {
			ok = true
		}
	}
	if !ok || !door.open || w.coopShaftMasked() != door.code {
		t.Fatalf("right code must open the shaft gate and reveal the lift code: ok=%v masked=%q", ok, w.coopShaftMasked())
	}
	// поездка: стоящий на кабине едет на −8
	pl.pos = vec3{40, 0, 37.45}
	coopPress(w, pl)
	if !lift.moving {
		t.Fatalf("button on the platform must start the lift")
	}
	advance(w, clock, 30*10)
	if lift.top != -48 || math.Abs(pl.pos[1]+48) > 0.01 {
		t.Fatalf("lift top=%.2f player y=%.2f, want -48 (rider)", lift.top, pl.pos[1])
	}
	if f := w.coopFloorOf(pl.pos[1]); w.m.Floors[f].N != -8 {
		t.Fatalf("rider must be on floor -8, got %s", w.m.Floors[f].Label)
	}
	// обратно: та же кнопка на платформе
	coopPress(w, pl)
	advance(w, clock, 30*10)
	if lift.top != 0 || pl.pos[1] != 0 {
		t.Fatalf("lift must return to 0: top=%.2f player y=%.2f", lift.top, pl.pos[1])
	}
	// вызов с −8: кабина вниз, к кнопке (код шахты уже вводили)
	// Верный код выше поднял тревогу (§18.10, ред. 2026-12-26): волна на этаже
	// шахты за время поездок убивает неподвижного тестового игрока, а мёртвый
	// кнопку не жмёт. Здесь проверяется лифт, не бой — возвращаем игрока.
	pl.alive, pl.hp = true, 100
	call := vec3{42.4, -48, 38.8}
	pl.pos = call
	coopPress(w, pl)
	if !lift.moving {
		t.Fatalf("call button must summon the lift")
	}
	advance(w, clock, 30*10)
	if lift.top != -48 {
		t.Fatalf("lift must arrive at -8, top=%.2f", lift.top)
	}
}

// TestCoopShaftCallLocked — кнопка вызова на −8 молчит, пока код шахты не
// вводили (экспресс нельзя получить, просто дойдя до −8 пешком).
func TestCoopShaftCallLocked(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	lift := &w.lifts[0]
	for i := range w.lifts {
		if w.lifts[i].id == "shaft" {
			lift = &w.lifts[i]
		}
	}
	w.cyber.devices["breaker"].open = true // шахта под питанием — проверяем именно замок
	pl.pos = vec3{42.4, -48, 38.8}
	coopPress(w, pl)
	if lift.moving {
		t.Fatalf("call button worked without the shaft code")
	}
	locked := false
	for _, om := range w.takeOut() {
		if om.msg["t"] == "denied" && om.msg["reason"] == "locked" {
			locked = true
		}
	}
	if !locked {
		t.Fatalf("call button must deny locked")
	}
	advance(w, clock, 1)
}

// TestCoopShaftFragments — три обрывка = код лифта известен: калитка шахты
// отпирается, а по прибытии кабины на 0-й открывается (райдер не заперт)
// (§18.4, §18.6).
func TestCoopShaftFragments(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	door := w.cyber.devices["shaft-door"]
	if !door.locked || w.cp.known["shaft"] {
		t.Fatalf("shaft gate must start locked with the code unknown")
	}
	w.coopRevealShaft(0, "A")
	w.coopRevealShaft(1, "B")
	advance(w, clock, 1)
	if !door.locked || w.cp.known["shaft"] {
		t.Fatalf("two of three fragments must not unlock the gate")
	}
	w.coopRevealShaft(2, "C")
	advance(w, clock, 1)
	if door.locked || !door.open || !w.cp.known["shaft"] || w.coopShaftMasked() != door.code {
		t.Fatalf("three fragments must unlock and open the gate: locked=%v open=%v known=%v masked=%q", door.locked, door.open, w.cp.known["shaft"], w.coopShaftMasked())
	}
	_ = pl
	w.lifts[0].top = 0
	w.coopLiftArrived(&w.lifts[0])
	if !door.open {
		t.Fatalf("the gate must open when the cab arrives at 0 with the code known")
	}
}

// TestAIDefenderRetakes — ИИ-защитник (§18.10): команда завладела ловушкой
// (tur-1a) — ИИ замечает и возвращает её ТЕМИ ЖЕ программами (vulnscan →
// trojan), с реакцией 3 с; после trojan ловушка снова включена. Тост «ai» —
// всем.
func TestAIDefenderRetakes(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	if w.cp.ai == nil || w.cp.ai.pl == nil {
		t.Fatalf("AI defender must be alive at match start")
	}
	tr := w.cyber.devices["tu-7a"] // турель на −7
	if tr == nil {
		t.Fatalf("turret tu-7a missing from the level")
	}
	if tr.owner != aiID {
		t.Fatalf("AI must own its controllers at start: owner=%d", tr.owner)
	}
	// команда (хакер) отбила турель: владелец — игрок
	tr.owner = pl.id
	w.aiLost(tr.id, pl.id)
	aiSeen := false
	for i := 0; i < 30*40 && tr.owner != aiID; i++ {
		for _, om := range advance(w, clock, 1) {
			if om.msg["t"] == "coop" && om.msg["ev"] == "ai" {
				aiSeen = true
			}
		}
	}
	if tr.owner != aiID {
		t.Fatalf("AI did not retake its turret in 40 s: owner=%d", tr.owner)
	}
	if !tr.open {
		t.Fatalf("after retake the trap must be rearmed")
	}
	if !aiSeen {
		t.Fatalf("AI actions must be visible to the team (toast)")
	}
	// ИИ — не дроид и не в снапшоте
	for _, b := range w.players {
		if b.bot != nil && b.bot.aiDefender && b.bot.patrol == nil {
			break
		}
	}
	w.broadcastSnap()
	for _, om := range w.takeOut() {
		if om.msg["t"] != "snap" {
			continue
		}
		for _, sp := range om.msg["players"].([]snapPlayer) {
			if sp.ID == aiID {
				t.Fatalf("AI defender must not appear in the snapshot")
			}
		}
	}
}

// TestAIDefenderRespectsFirewall — «по тем же правилам»: firewall команды на
// коммутаторе отрезает ИИ от устройств этажа — trojan не запускается.
func TestAIDefenderRespectsFirewall(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	d := w.cyber.devices["tu-7a"]
	d.owner = pl.id
	// firewall игрока на коммутаторе ядра: ИИ заперт в своей клетке
	root := w.cyber.devices[aiRootSwitch]
	root.firewalled = pl.id
	w.aiLost(d.id, pl.id)
	advance(w, clock, 30*30)
	if d.owner == aiID {
		t.Fatalf("AI must not reach devices behind an enemy firewall")
	}
	if root.firewalled != pl.id {
		t.Fatalf("AI must not break the firewall without a trojan")
	}
}

// TestAIKeypad — §18.10 (ред. 2026-12-26): ИИ видит клавиатуры своих дверей
// без watcher'а. Перебор — тревога с троттлом; верный код — тревога и
// закрытие створки тем же handleCtrl; без питания и на чужой двери — мимо.
func TestAIKeypad(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	// подземная кодовая дверь ИИ без рубильника и её клавиатура
	var door, pad *device
	for _, p := range w.m.props {
		if p.Kind != "door" || p.CodeLen == 0 || p.Pos[1] >= 0 || p.Needs != "" {
			continue
		}
		d := w.cyber.devices[p.ID]
		if d == nil || d.owner != aiID || d.code == "" {
			continue
		}
		for _, q := range w.m.props {
			if q.Kind == "keypad" && q.To == p.ID {
				door, pad = d, w.cyber.devices[q.ID]
			}
		}
		if door != nil {
			break
		}
	}
	if door == nil || pad == nil {
		t.Fatalf("no underground AI-owned code door with a keypad in the level")
	}
	if len(door.watcherBy) != 0 {
		t.Fatalf("setup: the door must have no watchers")
	}
	pl.pos = pad.pos
	pl.alive, pl.jacked = true, false
	wrong := "0000"
	if wrong == door.code {
		wrong = "1111"
	}
	alarms := func(out []outMsg) int {
		n := 0
		for _, om := range out {
			if om.msg["t"] == "coop" && om.msg["ev"] == "alarm" {
				n++
			}
		}
		return n
	}

	// Перебор без watcher'а — тревога; сразу снова — тишина (троттл 20 с).
	// Тревога на перебор НЕ гонит волну (ревизия 2026-12-31, §18.10):
	// таймер следующей волны стоит далеко — и остаётся стоять
	fi := coopFloorIndex(w.m, door.pos[1])
	stand := *clock
	wait := stand.Add(time.Minute)
	w.cp.floors[fi].nextWaveAt = wait
	w.handleMessage(pl, message{"t": "enter", "dev": pad.id, "code": wrong})
	if n := alarms(w.takeOut()); n != 1 {
		t.Fatalf("brute force without a watcher must alarm once, got %d", n)
	}
	if !w.cp.floors[fi].nextWaveAt.Equal(wait) {
		t.Fatalf("brute-force alarm must not pull the next wave in: %v, want %v", w.cp.floors[fi].nextWaveAt, wait)
	}
	if !w.cp.floors[fi].awake {
		t.Fatalf("brute-force alarm must wake the floor")
	}
	pl.padFreeze, pl.enterAt = nil, time.Time{}
	w.handleMessage(pl, message{"t": "enter", "dev": pad.id, "code": wrong})
	if n := alarms(w.takeOut()); n != 0 {
		t.Fatalf("second brute-force attempt inside the throttle must be silent, got %d", n)
	}
	*clock = clock.Add(aiKeypadEvery + time.Second)
	pl.padFreeze, pl.enterAt = nil, time.Time{}
	w.handleMessage(pl, message{"t": "enter", "dev": pad.id, "code": wrong})
	if n := alarms(w.takeOut()); n != 1 {
		t.Fatalf("brute force after the throttle must alarm again, got %d", n)
	}

	// Верный код: дверь открылась, тревога, ИИ закрывает её через реакцию.
	pl.padFreeze, pl.enterAt = nil, time.Time{}
	w.handleMessage(pl, message{"t": "enter", "dev": pad.id, "code": door.code})
	out := w.takeOut()
	if !door.open || door.locked {
		t.Fatalf("valid code must open the door")
	}
	if n := alarms(out); n != 1 {
		t.Fatalf("cracked lock must alarm, got %d", n)
	}
	// верный код — давление по-прежнему полное: волна сразу (§18.10)
	w.cp.floors[fi].nextWaveAt = stand.Add(time.Minute)
	pl.padFreeze, pl.enterAt = nil, time.Time{}
	door.locked, door.open = true, false
	w.handleMessage(pl, message{"t": "enter", "dev": pad.id, "code": door.code})
	w.takeOut()
	if w.cp.floors[fi].nextWaveAt.After(*clock) {
		t.Fatalf("cracked-lock alarm must pull the next wave in, timer at %v now %v", w.cp.floors[fi].nextWaveAt, *clock)
	}
	// Дроид стоит в проёме: при закрытии его обязаны вытолкнуть (иначе он
	// застревает внутри створки — «страж торчит из стены», owner 2026-12-26).
	var guard *player
	for _, p := range w.players {
		if p.bot != nil && p.alive {
			guard = p
			break
		}
	}
	if guard == nil {
		t.Fatalf("no droid in the test world")
	}
	started := *clock
	guard.pos = vec3{(door.box.min[0] + door.box.max[0]) / 2, door.box.min[1], (door.box.min[2] + door.box.max[2]) / 2}
	closed, seen, early := false, false, false
	for i := 0; i < 30*int(aiCloseReact.Seconds()+10) && !closed; i++ {
		for _, om := range advance(w, clock, 1) {
			if om.msg["t"] == "coop" && om.msg["ev"] == "ai" {
				seen = true
			}
		}
		closed = !door.open
		if closed && clock.Sub(started) < aiCloseReact-time.Second {
			early = true
		}
	}
	if !closed {
		t.Fatalf("AI must close the cracked gate within %s + 10 s (owner=%d open=%v)", aiCloseReact, door.owner, door.open)
	}
	if early {
		t.Fatalf("AI closed the gate %.1f s after the code — faster than aiCloseReact %s", clock.Sub(started).Seconds(), aiCloseReact)
	}
	if boxesOverlap(playerBoxAt(guard.pos), door.box) {
		t.Fatalf("droid must be ejected from the closed gate, pos %v box %v..%v", guard.pos, door.box.min, door.box.max)
	}
	if !seen {
		t.Fatalf("AI closing the gate must be visible to the team (toast)")
	}

	// Без питания ИИ дверь не закрывает — иначе клавиатура не отвечала бы.
	brk := ""
	for id, d := range w.cyber.devices {
		if d.kind == "breaker" && !d.open {
			brk = id
			break
		}
	}
	if brk == "" {
		t.Fatalf("no powered-off breaker in the level")
	}
	door.needs, door.locked, door.open = brk, false, true
	w.aiKeypad(door, pl.id, true)
	advance(w, clock, 30*12)
	if !door.open {
		t.Fatalf("AI must not close a door whose breaker is off (dead end)")
	}
	door.needs = ""

	// Дверь, отобранная trojan'ом, — уже не его: ИИ её не видит.
	door.owner = pl.id
	door.open = true
	w.aiKeypad(door, pl.id, true)
	if n := alarms(w.takeOut()); n != 0 {
		t.Fatalf("AI must not react to a keypad of a door it no longer owns, got %d alarms", n)
	}
	advance(w, clock, 30*12)
	if !door.open {
		t.Fatalf("AI must not close a door owned by the team")
	}
}
