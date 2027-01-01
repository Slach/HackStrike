package main

import (
	"math"
	"testing"
	"time"
)

// heistHelpers — комната коопа без ИИ-защитника (иначе он по правилам
// отбивает ядро посреди копирования — это проверяет TestHeistAIRetakes).
func heistWorld(t *testing.T) (*world, *time.Time, *player) {
	t.Helper()
	w, clock, pl := coopTestWorld(t)
	delete(w.players, aiID)
	w.cp.ai = nil
	return w, clock, pl
}

func heistChasers(w *world) (n int) {
	for _, pl := range w.players {
		if pl.bot != nil && pl.bot.chaser && pl.alive {
			n++
		}
	}
	return n
}

func heistEv(out []outMsg, sub string) bool {
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == "heist" && om.msg["st"] == sub {
			return true
		}
	}
	return false
}

// TestHeistArm — старт матча: веса на ядре (ИИ — владелец, щит ×3, его
// antivirus), кассета дома, погони нет.
func TestHeistArm(t *testing.T) {
	w, _, _ := coopTestWorld(t)
	core := w.cyber.devices["ai_core"]
	if core == nil || len(core.items) != 1 || core.items[0].Name != heistItem || !core.items[0].Enc {
		t.Fatalf("core must hold encrypted weights: %+v", core)
	}
	if core.owner != aiID || core.antivirused != aiID || core.shield != shieldMax {
		t.Fatalf("core must be AI-owned, antivirused and shielded: owner=%d av=%d shield=%d", core.owner, core.antivirused, core.shield)
	}
	h := &w.cp.heist
	if !h.tapeOn || h.held != 0 || h.chasing || h.tapeAt != h.tapeHome || !h.hasZone {
		t.Fatalf("bad heist start state: %+v", h)
	}
}

// TestHeistCyberPath — трояненое ядро → cp weights в деку → decrypt на деке
// → канал на улице 3 с → matchend winner:0 reason:"weights".
func TestHeistCyberPath(t *testing.T) {
	w, clock, pl := heistWorld(t)
	core := w.cyber.devices["ai_core"]
	core.owner = pl.id // как после trojan
	// ЭМИ-ловушка у ядра (et-8a, в радиусе джек-ина sw-8) — отключена
	// командой заранее: иначе через 3 с она выбросит хакера и рвёт копирование
	for i := range w.cp.traps {
		if w.cp.traps[i].id == "et-8a" {
			w.cp.traps[i].dead = true
		}
	}
	pl.jacked = true
	pl.jackHost = w.cyber.devices[aiRootSwitch]
	pl.scanned = map[string]bool{}
	for id := range w.cyber.devices {
		pl.scanned[id] = true
	}
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": "deck", "data": heistItem})
	if len(pl.progs) != 1 {
		t.Fatalf("cp weights must start")
	}
	copied := false
	for i := 0; i < 30*90 && !copied; i++ {
		copied = heistEv(advance(w, clock, 1), "copied")
	}
	if it := deckWeights(pl); it.Name == "" || !it.Enc || it.MB != heistMB {
		t.Fatalf("weights must arrive encrypted: %+v", it)
	}
	if !w.cp.heist.chasing || w.cp.heist.decrypted {
		t.Fatalf("copied: chase must start, not decrypted yet: %+v", w.cp.heist)
	}
	pl.pos = vec3{8, 0, 8} // зона эвакуации (§18.11): с севера-запада улицы
	// не расшифрованные веса канал не открывают (игрок стоит в зоне)
	advance(w, clock, 30*4)
	if w.cp.heist.chBy != 0 || w.cp.over {
		t.Fatalf("encrypted weights must not open the channel")
	}
	// за 4 с в зоне с зашифрованными весами канал не открывался — события нет
	if heistEv(advance(w, clock, 1), "channel") {
		t.Fatalf("channel must not open with encrypted weights")
	}
	w.handleRun(pl, message{"t": "run", "prog": "decrypt", "dev": "deck", "data": heistItem})
	dec, chOpen := false, false
	for i := 0; i < 30*100 && !dec; i++ {
		out := advance(w, clock, 1)
		dec = heistEv(out, "decrypted")
		chOpen = chOpen || heistEv(out, "channel") // игрок уже в зоне: канал открывается следом
	}
	if !dec || deckWeights(pl).Enc {
		t.Fatalf("deck decrypt must finish")
	}
	won, chSnap := false, false
	for i := 0; i < 30*10 && !won; i++ {
		out := advance(w, clock, 1)
		chOpen = chOpen || heistEv(out, "channel")
		for _, om := range out {
			if om.msg["t"] == "matchend" && om.msg["winner"] == 0 && om.msg["reason"] == "weights" {
				won = true
			}
		}
		chSnap = chSnap || w.coopHeistSnap(pl)["ch"].(float64) > 0 && w.coopHeistSnap(pl)["mine"] == true
	}
	// игрокам видно и открытие канала (тост), и его прогресс (бар HUD)
	if !chOpen || !chSnap {
		t.Fatalf("channel must be announced (event heist/channel: %v) and visible in the snapshot (progress+mine: %v)", chOpen, chSnap)
	}
	if !won || !w.cp.over {
		t.Fatalf("decrypted weights in the zone must win the match: ch=%.2f", w.cp.heist.ch)
	}
}

// TestHeistWeightsLostOnDeath — смерть хакера стирает MEM: веса потеряны,
// погоня (если кассета не тронута) снята.
func TestHeistWeightsLostOnDeath(t *testing.T) {
	w, clock, pl := heistWorld(t)
	pl.items = []dataItem{{Name: heistItem, MB: heistMB, Enc: true}}
	out := advance(w, clock, 1)
	if !heistEv(out, "copied") || !w.cp.heist.chasing {
		t.Fatalf("weights in a deck must start the chase")
	}
	out = advance(w, clock, 1)
	w.jackout(pl)
	if !w.envDamage(pl, 9999, 0) {
		t.Fatalf("player must die")
	}
	out = append(out, advance(w, clock, 1)...)
	if !heistEv(out, "lost") || w.cp.heist.chasing || deckWeights(pl).Name != "" {
		t.Fatalf("death must erase the weights and stop the chase")
	}
}

// TestHeistAIRetakes — ИИ по правилам игрока отбивает ядро (vulnscan →
// trojan), смена владельца источника рвёт копирование.
func TestHeistAIRetakes(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	core := w.cyber.devices["ai_core"]
	core.owner = pl.id
	w.aiLost(core.id, pl.id)
	// щит ×3 отбивает три попытки ИИ (по правилам игрока) — на отбив уходит
	// заметное время
	for i := 0; i < 30*200 && core.owner != aiID; i++ {
		advance(w, clock, 1)
	}
	if core.owner != aiID || deckWeights(pl).Name != "" {
		t.Fatalf("AI must retake the core: owner=%d", core.owner)
	}
}

// TestHeistTapePath — мясная дорога: space у кассеты (×0,5, без джек-ина),
// смерть роняет, напарник поднимает, канал на улице → победа; погоня
// идут через этажи.
func TestHeistTapePath(t *testing.T) {
	w, clock, pl := heistWorld(t)
	home := w.cp.heist.tapeHome
	pl.pos = home.add(vec3{0, 0, -0.8})
	out := advance(w, clock, 1)
	if w.cp.heist.held != 0 {
		t.Fatalf("tape must not be taken without space")
	}
	coopPress(w, pl)
	out = append(out, advance(w, clock, 1)...)
	if !pl.carry || w.cp.heist.held != pl.id || !heistEv(out, "tape_taken") || !w.cp.heist.chasing {
		t.Fatalf("space must take the tape and start the chase")
	}
	w.jackin(pl, w.cyber.devices[aiRootSwitch])
	if pl.jacked {
		t.Fatalf("tape carrier must not jack in")
	}
	for i := 0; i < 30*20 && heistChasers(w) == 0; i++ {
		advance(w, clock, 1)
	}
	if heistChasers(w) == 0 {
		t.Fatalf("pursuers must spawn once the tape is taken")
	}
	// смерть носителя — кассета на месте
	dead := pl.pos
	w.jackout(pl)
	w.envDamage(pl, 9999, 0)
	out = advance(w, clock, 1)
	if pl.carry || w.cp.heist.held != 0 || w.cp.heist.tapeAt != dead || !heistEv(out, "tape_dropped") {
		t.Fatalf("death must drop the tape in place")
	}
	// напарник (штурмовик) поднимает и выносит
	mate := w.addPlayer(2, "mate", "assault", -1)
	mate.pos = dead.add(vec3{0, 0, 0.8})
	coopPress(w, mate)
	if !mate.carry || w.cp.heist.held != mate.id {
		t.Fatalf("mate must pick the tape up")
	}
	// канал: носитель в зоне, урон рвёт
	mate.pos = vec3{8, 0, 8} // зона эвакуации: северо-западный угол улицы (§18.11)
	advance(w, clock, 30*1.5)
	mate.hurtAt = *clock
	out = advance(w, clock, 1)
	if w.cp.heist.chBy != 0 || w.cp.heist.ch > 0.1 || !heistEv(out, "broken") {
		t.Fatalf("damage must break the extraction channel and announce it: ch=%.2f", w.cp.heist.ch)
	}
	// шлюзы лестниц открыты командой на спуске — иначе преследователям
	// физически не выбраться с этажа (они ждут у запертой створки)
	for _, d := range w.cyber.doors {
		d.open = true
	}
	// вынос: канал 3 с → победа; преследователи тем временем идут за
	// носителем с −8 наверх — маршрут пересекает этажи
	crossed, won := false, false
	for i := 0; i < 30*20 && !(crossed && won); i++ {
		for _, om := range advance(w, clock, 1) {
			if om.msg["t"] == "matchend" && om.msg["reason"] == "weights" {
				won = true
			}
		}
		for _, b := range w.players {
			if b.bot == nil || !b.bot.chaser || len(b.bot.path) < 2 {
				continue
			}
			ys := map[int]bool{}
			for _, n := range b.bot.path {
				ys[w.coopFloorOf(n.y())] = true
			}
			crossed = crossed || len(ys) > 1
		}
	}
	if !won {
		t.Fatalf("tape carrier in the zone must win")
	}
	if !crossed {
		t.Fatalf("pursuer route must cross floors toward the street")
	}
}

// TestHeistTapePitAndStop — кассета в бездне возвращается на ядро
// (tape_lost); кассета дома и весов ни у кого — преследователи сняты.
func TestHeistTapePitAndStop(t *testing.T) {
	w, clock, pl := heistWorld(t)
	home := w.cp.heist.tapeHome
	pl.pos = home.add(vec3{0, 0, -0.8})
	coopPress(w, pl)
	for i := 0; i < 30*20 && heistChasers(w) == 0; i++ {
		advance(w, clock, 1)
	}
	if heistChasers(w) == 0 {
		t.Fatalf("pursuers expected")
	}
	w.coopTapeLost(pl)
	out := advance(w, clock, 1)
	if pl.carry || w.cp.heist.tapeAt != home || !heistEv(out, "tape_lost") {
		t.Fatalf("tape must return to the core after the pit")
	}
	// кассета вернулась домой, весов ни у кого — погоня снята
	advance(w, clock, 1)
	if w.cp.heist.chasing || heistChasers(w) != 0 {
		t.Fatalf("chase must end once the tape is back home and no deck holds weights")
	}
}

// TestHeistReadyFlag — heist.ready в снапшоте (§18.12): подсветка зоны
// эвакуации. На старте хайст есть (w), но эвакуация невозможна; ready —
// с расшифрованными весами в чьей-то деке или пока кассета не дома.
func TestHeistReadyFlag(t *testing.T) {
	w, clock, pl := heistWorld(t)
	snap, ready := w.coopHeistSnap(pl), func() bool { return w.coopHeistSnap(pl)["ready"] == true }
	if snap["w"] != true || ready() {
		t.Fatalf("start: heist armed, extraction not ready: %+v", snap)
	}
	pl.items = []dataItem{{Name: heistItem, MB: heistMB, Enc: true}}
	advance(w, clock, 1)
	if ready() {
		t.Fatalf("encrypted weights must not light the zone")
	}
	pl.items = []dataItem{{Name: heistItem, MB: heistMB, Enc: false}}
	advance(w, clock, 1)
	if !ready() {
		t.Fatalf("decrypted weights in a deck must light the zone")
	}
	if !w.envDamage(pl, 9999, 0) {
		t.Fatalf("player must die")
	}
	advance(w, clock, 1)
	if ready() {
		t.Fatalf("weights lost on death, tape at home: zone must not stay hot")
	}
	// кассета: взята — ready; брошена — ready (поднять ещё можно); в бездне
	// вернулась на ядро — не ready
	home := w.cp.heist.tapeHome
	pl.alive, pl.items = true, nil
	pl.pos = home.add(vec3{0, 0, -0.8})
	coopPress(w, pl)
	if w.cp.heist.held != pl.id || !ready() {
		t.Fatalf("taken tape must light the zone: held=%d", w.cp.heist.held)
	}
	w.coopDropTape(pl)
	if w.cp.heist.held != 0 || !ready() {
		t.Fatalf("dropped tape is still extractable: zone must stay hot")
	}
	coopPress(w, pl)
	if w.cp.heist.held != pl.id {
		t.Fatalf("player must pick the tape back up")
	}
	w.coopTapeLost(pl)
	if ready() {
		t.Fatalf("tape back at the core: zone must not stay hot")
	}
}

// TestDroidsDoNotShootIntoSafeZone — убежища (safe-зоны без лестниц) остаются
// неприкосновенными: дроид не видит игрока целью внутри них. Лестничные
// клетки с ревизии 2027-01-01 не убежище от стрельбы —
// TestDroidsTargetPlayersOnStairwells.
func TestDroidsDoNotShootIntoSafeZone(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	for i := range w.players {
		if i != pl.id {
			delete(w.players, i) // без ИИ и патрулей: один дроид у шлюза
		}
	}
	for _, c := range []struct {
		name string
		pos  vec3
	}{
		{"street NW shelter", vec3{8, 0, 8}},
		{"street SE shelter", vec3{76, 0, 76}},
		{"core floor -8", vec3{40, -48, 40.5}},
	} {
		f := w.coopFloorOf(c.pos[1])
		pl.pos = c.pos
		pl.alive = true
		b := w.spawnDroid("guard", f, vec3{c.pos[0], c.pos[1], 46.2})
		if len(w.droidEnemyOf(b)) != 0 {
			t.Fatalf("%s: droid must not target a player in a shelter safe zone", c.name)
		}
		// вышел из убежища — снова цель
		pl.pos = vec3{42, c.pos[1], 44}
		if len(w.droidEnemyOf(b)) == 0 {
			t.Fatalf("%s: player outside the shelter safe zone must be a target", c.name)
		}
		delete(w.players, b.id)
	}
}

// TestDroidsTargetPlayersOnStairwells — рев. 2027-01-01 (плейтест: «боты все
// еще не стреляют когда я на лестничной площадке спускаюсь или поднимаюсь»):
// лестничная клетка (safe-прямоугольник с коллайдерами stair) — не убежище:
// дроиды и преследователи видят игрока на площадке и ступенях целью.
// Респаун защищает coopSpawnProtect (3 с), а не safe-зона.
func TestDroidsTargetPlayersOnStairwells(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	for i := range w.players {
		if i != pl.id {
			delete(w.players, i)
		}
	}
	for k := 1; k >= -8; k-- {
		f := floorIndex(w, k)
		spawn := vec3(w.m.Floors[f].Spawn[0])
		if k == 0 {
			// на 0-м этаже точка спавна — карман-убежище; лестничная
			// площадка здесь отдельно (ЮЗ и СВ клетки)
			spawn = vec3{21, 0, 56}
		}
		pl.pos = spawn
		pl.alive = true
		b := w.spawnDroid("guard", f, vec3{spawn[0], spawn[1], 46.2})
		if len(w.droidEnemyOf(b)) == 0 {
			t.Fatalf("floor %d: droid must target a player on the stairwell landing", k)
		}
		delete(w.players, b.id)
	}
}

// TestDroidsDoNotCampCheckpoint — дроид не идёт к игроку в безопасной зоне
// (чекпойнт): волны не стекаются к выходу с чекпойнта. Стоящего рядом, но
// вне зоны, — преследует.
func TestDroidsDoNotCampCheckpoint(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	for i := range w.players {
		delete(w.players, i)
	}
	w.players[pl.id] = pl
	f := floorIndex(w, -3)
	spawn := vec3(w.m.Floors[f].Spawn[0])
	b := w.spawnDroid("guard", f, vec3{spawn[0], spawn[1], 46.6}) // у шлюза снаружи
	pl.pos = spawn
	pl.alive = true
	if w.droidNearestHuman(b) != nil {
		t.Fatalf("droid must not hunt a player inside the checkpoint safe zone")
	}
	pl.pos = vec3{42, spawn[1], 44}
	if w.droidNearestHuman(b) != pl {
		t.Fatalf("player outside the safe zone must be hunted")
	}
	_ = clock
}

// TestCoopSnapCodes — известные команде коды (записка, верный ввод) лежат в
// срезе coop.codes: HUD показывает их, пока матч идёт, а не одним тостом.
func TestCoopSnapCodes(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	killPass(t, w, clock, floorIndex(w, 1))
	if c := w.coopSnapFor(pl)["codes"].(map[string]string); c["floor1"] != w.cp.codes["floor1"] {
		t.Fatalf("floor code from the pass must be in the snapshot codes: %v", c)
	}
	// верный ввод на клавиатуре шлюза −1 — код группы тоже известен
	code := w.cp.codes["floor1"]
	for _, p := range w.m.props {
		if p.ID == "padA-1o" {
			pl.pos = vec3(p.Pos)
		}
	}
	w.handleEnter(pl, message{"t": "enter", "dev": "padA-1o", "code": code})
	found := false
	for _, om := range w.takeOut() {
		if om.msg["t"] == "code" && om.msg["dev"] == "padA-1o" && om.msg["ok"] == true {
			found = true
		}
	}
	c := w.coopSnapFor(pl)["codes"].(map[string]string)
	if !found || c["floor1"] != code {
		t.Fatalf("valid keypad entry must be accepted and keep the code known: found=%v codes=%v", found, c)
	}
}

// TestSpawnProtection — после респауна 3 с урон не проходит и дроиды не
// целиются; первый выстрел снимает защиту (casual, §18.11).
func TestSpawnProtection(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	if pl.protected(w.now()) {
		t.Fatalf("first join must not be protected")
	}
	for i := range w.players {
		delete(w.players, i)
	}
	w.players[pl.id] = pl
	w.jackout(pl)
	w.envDamage(pl, 9999, 0)
	*clock = clock.Add(w.respawnDelayFor() + time.Second)
	w.handleRespawn(pl, "sniper")
	if !pl.alive || !pl.protected(w.now()) {
		t.Fatalf("respawn must protect for %v", coopSpawnProtect)
	}
	f := w.coopFloorOf(pl.pos[1])
	b := w.spawnDroid("guard", f, pl.pos.add(vec3{3, 0, 0}))
	if len(w.droidEnemyOf(b)) != 0 || w.droidNearestHuman(b) != nil {
		t.Fatalf("droids must not target a protected player")
	}
	if w.envDamage(pl, 50, 0) || w.damage(b, pl, 50) || pl.hp != classes[pl.cls].hp {
		t.Fatalf("damage must not pass during spawn protection")
	}
	// выстрел снимает защиту
	w.handleFire(pl, message{"t": "fire", "yaw": 0, "pitch": 0})
	if pl.protected(w.now()) {
		t.Fatalf("firing must drop the protection")
	}
	// protections expire by themselves
	pl.protectUntil = w.now().Add(coopSpawnProtect)
	*clock = clock.Add(coopSpawnProtect + time.Second)
	hp := pl.hp
	if pl.protected(w.now()) {
		t.Fatalf("protection must expire")
	}
	w.envDamage(pl, 50, 0)
	if pl.hp != hp-50 {
		t.Fatalf("damage must pass after the protection expired: hp %d -> %d", hp, pl.hp)
	}
}

// heistRun — запуск программы деки и ожидание её завершения; true — встала
// в слот (false — отказ, например щит).
func heistRun(w *world, clock *time.Time, pl *player, prog, dev string) bool {
	w.handleRun(pl, message{"t": "run", "prog": prog, "dev": dev})
	if len(pl.progs) == 0 {
		return false
	}
	for len(pl.progs) > 0 {
		advance(w, clock, 1)
	}
	return true
}

// TestHeistCopyAgainstAI — честная цепочка под живым ИИ: portscan → щит ×3 →
// vulnscan → trojan (antivirus ИИ отбивает первый) → cp weights. Ядро
// завоёвано игроком — щит перезаряжен, ИИ тратит заряды по правилам игрока,
// и копирование (18 с) успевает; позже ИИ ядро отбивает.
func TestHeistCopyAgainstAI(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	// без дроидов: тест — про дуэль с ИИ (прикрытие от волн — e2e); сам
	// ИИ-защитник — запись с bot != nil, его не трогаем
	for id, p := range w.players {
		if p.bot != nil && id != aiID {
			delete(w.players, id)
		}
	}
	// и новых волн не будет: без дроид-портов волны не выходят
	keep := w.m.props[:0]
	for _, p := range w.m.props {
		if p.Kind != "droidport" {
			keep = append(keep, p)
		}
	}
	w.m.props = keep
	core := w.cyber.devices[heistCoreID]
	for i := range w.cp.traps {
		if w.cp.traps[i].id == "et-8a" {
			w.cp.traps[i].dead = true
		}
	}
	pl.pos = vec3{47.5, -48, 35.5}
	w.jackin(pl, w.cyber.devices["t-8"])
	for i := 0; i < 10 && !pl.scanned[core.id]; i++ {
		heistRun(w, clock, pl, "portscan", "")
	}
	if !pl.scanned[core.id] {
		t.Fatalf("portscan from t-8 must reveal the core")
	}
	reps := 0
	for i := 0; i < 10; i++ {
		if heistRun(w, clock, pl, "vulnscan", core.id) {
			break
		}
		reps++
	}
	if reps != shieldMax || !core.vulnedBy[pl.id] {
		t.Fatalf("shield must repel %d vulnscans then pass: reps=%d", shieldMax, reps)
	}
	// дуэль по правилам: ИИ отвечает на vulnscan своим antivirus (стирает
	// метку уязвимости), у игрока ~7 с, чтобы trojan прошёл — первый trojan
	// отбит его antivirus, второй пробитую подпись проходит
	for i := 0; i < 10 && core.owner != pl.id; i++ {
		if !core.vulnedBy[pl.id] {
			heistRun(w, clock, pl, "vulnscan", core.id)
		}
		heistRun(w, clock, pl, "trojan", core.id)
	}
	if core.owner != pl.id || core.shield != shieldMax {
		t.Fatalf("trojan must take the core and re-arm its shield: owner=%d shield=%d alive=%v vulned=%v av=%d progs=%d", core.owner, core.shield, pl.alive, core.vulnedBy[pl.id], core.antivirused, len(pl.progs))
	}
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": "deck", "data": heistItem})
	copied := false
	for i := 0; i < 30*40 && !copied; i++ {
		for _, om := range advance(w, clock, 1) {
			copied = copied || heistEv([]outMsg{om}, "copied")
		}
	}
	if !copied || deckWeights(pl).Name == "" {
		t.Fatalf("copy must finish against the live AI: owner=%d shield=%d alive=%v hp=%d jacked=%v progs=%d", core.owner, core.shield, pl.alive, pl.hp, pl.jacked, len(pl.progs))
	}
	if core.shield >= shieldMax {
		t.Fatalf("AI must have spent shield charges trying to retake: %d", core.shield)
	}
	// три заряда по 6 с + vulnscan + trojan: ИИ отбивает ядро примерно через
	// полминуты после того, как заметил; копирование (18 с) уже прошло
	took := 0
	for i := 0; i < 30*200 && core.owner != aiID; i++ {
		advance(w, clock, 1)
		took++
	}
	if core.owner != aiID || took > 30*90 {
		a := w.cp.ai
		t.Fatalf("AI must retake the core in about half a minute: owner=%d took=%.0f s vulnedAI=%v vulnedPl=%v pending=%d av=%d", core.owner, float64(took)/30, core.vulnedBy[aiID], core.vulnedBy[pl.id], len(a.pending), core.antivirused)
	}
}

// jackSession — тестовая сессия у терминала: вход + вся сеть открыта.
func (w *world) jackSession(pl *player, host string) {
	w.jackin(pl, w.cyber.devices[host])
	for id := range w.cyber.devices {
		pl.scanned[id] = true
	}
}

// TestHeistUplinkSurvivesDeath — второй этап наверху (решение владельца
// 2026-12-05): веса скопированы с ядра на сервер uplink на 0-м этаже —
// смерть хакера их не стирает; decrypt идёт на сервере (переживает
// jack-out), затем cp в деку и вынос.
func TestHeistUplinkSurvivesDeath(t *testing.T) {
	w, clock, pl := heistWorld(t)
	core := w.cyber.devices[heistCoreID]
	up := w.cyber.devices["uplink"]
	if up == nil || up.npu <= 0 {
		t.Fatalf("uplink server with NPU expected on the street level")
	}
	core.owner, up.owner, up.shield = pl.id, pl.id, 0
	w.jackSession(pl, "t-8")
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": up.id, "data": heistItem})
	for i := 0; i < 30*60 && len(up.items) == 0; i++ {
		advance(w, clock, 1)
	}
	if len(up.items) != 1 || !up.items[0].Enc {
		t.Fatalf("weights must arrive on uplink encrypted: %+v", up.items)
	}
	// смерть хакера — веса остаются на сервере
	w.jackout(pl)
	w.envDamage(pl, 9999, 0)
	advance(w, clock, 1)
	if pl.alive || len(up.items) != 1 {
		t.Fatalf("hacker death must not erase the weights on the server: alive=%v items=%+v", pl.alive, up.items)
	}
	// новая сессия — у терминала 0-го этажа: decrypt на сервере, jack-out
	*clock = clock.Add(w.respawnDelayFor() + time.Second)
	w.handleRespawn(pl, "hacker")
	w.jackSession(pl, "t0")
	w.handleRun(pl, message{"t": "run", "prog": "decrypt", "dev": up.id, "data": heistItem})
	w.jackout(pl)
	for i := 0; i < 30*60 && up.items[0].Enc; i++ {
		advance(w, clock, 1)
	}
	if up.items[0].Enc {
		t.Fatalf("server-side decrypt must survive jack-out")
	}
	// cp в деку, зона эвакуации → победа
	w.jackSession(pl, "t0")
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": up.id, "dst": "deck", "data": heistItem})
	for i := 0; i < 30*30 && deckWeights(pl).Name == ""; i++ {
		advance(w, clock, 1)
	}
	w.jackout(pl)
	if it := deckWeights(pl); it.Name == "" || it.Enc {
		t.Fatalf("decrypted weights must be copied to the deck: %+v", it)
	}
	pl.pos = vec3{8, 0, 8}
	won := false
	for i := 0; i < 30*10 && !won; i++ {
		for _, om := range advance(w, clock, 1) {
			if om.msg["t"] == "matchend" && om.msg["reason"] == "weights" && om.msg["winner"] == 0 {
				won = true
			}
		}
	}
	if !won {
		t.Fatalf("decrypted weights in the zone must win")
	}
}

// TestSleepTurret — обесточенная турель (tu-8c у t-8, идея владельца): у ИИ
// и без хозяина не стреляет; после trojan игрока бьёт дроидов, но не команду.
func TestSleepTurret(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	dev := w.cyber.devices["tu-8c"]
	if dev == nil || !dev.sleep {
		t.Fatalf("sleeping turret tu-8c expected")
	}
	droid := w.spawnDroid("guard", len(w.m.Floors)-1, pl.pos.add(vec3{1, 0, 0}))
	for _, owner := range []uint64{aiID, 0} {
		dev.owner = owner
		if foe := turretVictims(w, dev); foe(pl) || foe(droid) {
			t.Fatalf("sleeping turret (owner %d) must not shoot anyone", owner)
		}
	}
	dev.owner = pl.id
	foe := turretVictims(w, dev)
	if foe(pl) || !foe(droid) {
		t.Fatalf("hacker's turret must shoot droids only")
	}
}

// TestSleepTurretIsNotJackTarget — space у t-8: вход в терминал, а не
// «дорогой вход» в обесточенную турель рядом (e2e 2026-12-05: турель в 1 м
// была ближайшим устройством, джек-ин не срабатывал).
func TestSleepTurretIsNotJackTarget(t *testing.T) {
	w, _, pl := coopTestWorld(t)
	pl.pos = vec3{47.3, -48, 35.4}
	dev, _ := w.jackTargetScored(pl)
	if dev == nil || dev.id != "t-8" {
		t.Fatalf("jack target at t-8 must be the terminal, got %v", dev)
	}
	pl.keys.interact = true
	w.interactTick(pl)
	if !pl.jacked || pl.jackHost.id != "t-8" {
		t.Fatalf("space at t-8 must jack in instantly: jacked=%v", pl.jacked)
	}
}

// TestHeistEMP2CoversCore — ЭМИ-излучатель зала ядра: импульс хозяина
// оглушает дроидов у t-8 на 18 с (время копирования), сам хакер не задет.
func TestHeistEMPCoversCore(t *testing.T) {
	w, clock, pl := coopTestWorld(t)
	dev := w.cyber.devices["emp-8a"]
	if dev == nil || dev.kind != "emp" {
		t.Fatalf("EMP emitter emp-8a expected in the core hall")
	}
	for id, p := range w.players {
		if p.bot != nil && id != aiID {
			delete(w.players, id)
		}
	}
	pl.pos = vec3{47.5, -48, 35.4}
	guard := w.spawnDroid("guard", len(w.m.Floors)-1, vec3{45, -48, 39})
	dev.owner = pl.id
	w.jackSession(pl, "t-8")
	w.handleCtrl(pl, message{"t": "ctrl", "dev": "emp-8a", "action": "toggle"})
	if stun := guard.bot.stunUntil.Sub(*clock); stun < empStun-time.Second {
		t.Fatalf("guard in the hall must be stunned for the copy duration: %v", stun)
	}
	if !pl.jacked {
		t.Fatalf("the owner's own pulse must not kick the hacker out")
	}
	// поле: новая волна, вошедшая в радиус на 5-й секунде, оглушена до конца
	// поля (e2e: без поля дроид доходил до хакера на 15-й секунде копирования)
	late := w.spawnDroid("scout", len(w.m.Floors)-1, vec3{20.5, -48, 20.5})
	for i := 0; i < 30*5; i++ {
		advance(w, clock, 1)
	}
	late.pos = vec3{45, -48, 39}
	advance(w, clock, 1)
	if stun := late.bot.stunUntil.Sub(*clock); stun < 30*10 || stun > empStun {
		t.Fatalf("droid entering the field must be stunned until it ends: %v", stun)
	}
	// поле погасло: вошедший позже дроид не оглушён
	*clock = clock.Add(empStun + time.Second)
	guard.pos = vec3{46, -48, 38}
	w.droidTick(guard, *clock)
	if guard.bot.stunUntil.After(*clock) {
		t.Fatalf("the field must end with the stun")
	}
}

// TestHeistCopySurvivesJackout — кооп §18.11: cp weights с ядра переживает
// jack-out (джоба остаётся на хосте-источнике) — хакеру хватает запустить
// копирование и выйти из сети; смерть хакера джобу в деку отменяет.
func TestHeistCopySurvivesJackout(t *testing.T) {
	w, clock, pl := heistWorld(t)
	core := w.cyber.devices[heistCoreID]
	core.owner = pl.id
	w.jackSession(pl, "t-8")
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": "deck", "data": heistItem})
	w.jackout(pl)
	if len(core.jobs) != 1 || pl.jacked {
		t.Fatalf("copy must become a host job on jack-out: jobs=%d", len(core.jobs))
	}
	for i := 0; i < 30*30 && deckWeights(pl).Name == ""; i++ {
		advance(w, clock, 1)
	}
	if it := deckWeights(pl); it.Name == "" || !it.Enc || core.items[0].Enc != true {
		t.Fatalf("weights must reach the deck ENCRYPTED while the hacker is jacked out (no accidental decrypt): %+v src=%+v", it, core.items)
	}
	// смерть — джоба в деку отменена
	pl.items = nil
	w.jackSession(pl, "t-8")
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": "deck", "data": heistItem})
	w.jackout(pl)
	if len(core.jobs) != 1 {
		t.Fatalf("second copy expected")
	}
	w.envDamage(pl, 9999, 0)
	advance(w, clock, 30*25)
	if len(core.jobs) != 0 {
		t.Fatalf("hacker death must cancel the deck copy job")
	}
	// смена владельца источника — тоже (§16.2)
	pl.alive, pl.hp = true, 100
	w.jackSession(pl, "t-8")
	w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": "deck", "data": heistItem})
	w.jackout(pl)
	core.owner = 0
	advance(w, clock, 2)
	if len(core.jobs) != 0 {
		t.Fatalf("source owner change must cancel the job")
	}
}

// TestCoreIsLocalSegment — решение владельца 2026-12-05 «закрой»: ядро
// доступно только с −8. С радио на улице (и с 0-го этажа) ствол не
// раскрывает ядро и программы в него не проходят; с t-8 — как раньше.
func TestCoreIsLocalSegment(t *testing.T) {
	w, clock, pl := heistWorld(t)
	core := w.cyber.devices[heistCoreID]
	core.owner = pl.id // как после trojan: программы должны всё равно не пройти
	for _, host := range []string{"r-street", "t0"} {
		w.jackSession(pl, host)
		pl.scanned = map[string]bool{host: true}
		// 14 хопов хватает, чтобы пройти ствол до −8 (радио → sw0 → … → sw-8);
		// каждый следующий скан улицы всё дороже (туман войны ×0,25 за узел)
		for i := 0; i < 14; i++ {
			heistRun(w, clock, pl, "portscan", "")
		}
		if pl.scanned[core.id] || !pl.scanned["sw-8"] {
			t.Fatalf("from %s the scan must reach sw-8 but never the core: sw-8=%v core=%v", host, pl.scanned["sw-8"], pl.scanned[core.id])
		}
		pl.scanned[core.id] = true // даже зная адрес
		if heistRun(w, clock, pl, "vulnscan", core.id) {
			t.Fatalf("vulnscan from %s must be denied", host)
		}
		w.handleRun(pl, message{"t": "run", "prog": "cp", "dev": core.id, "dst": "deck", "data": heistItem})
		if len(pl.progs) != 0 {
			t.Fatalf("cp from the core must be denied from %s", host)
		}
	}
	w.jackSession(pl, "t-8")
	pl.scanned = map[string]bool{"t-8": true}
	for i := 0; i < 5 && !pl.scanned[core.id]; i++ {
		heistRun(w, clock, pl, "portscan", "")
	}
	if !pl.scanned[core.id] {
		t.Fatalf("portscan from t-8 must reveal the core")
	}
	// ИИ (вход sw-8) — сосед ядра: его доступ не тронут
	if w.localOnlyBlocked(core, &player{jacked: true, jackHost: w.cyber.devices["sw-8"]}) {
		t.Fatalf("AI must keep access to its own core")
	}
}

// TestExitCode — код выхода ≠ коду входа (§18.6, плейтест соло-хеви: вошёл
// через юг, ИИ закрыл створку, изнутри открыть нечем). Внутренние клавиатуры
// юга и севера принимают свой код группы exit0; код входа там не работает;
// взявший кассету узнаёт код выхода.
func TestExitCode(t *testing.T) {
	w, _, pl := heistWorld(t)
	for _, id := range []string{"pad-entry-si", "pad-entry-ni"} {
		if d := w.cyber.devices[id]; d == nil || d.codeLen != 4 || d.keypadFor == "" {
			t.Fatalf("%s must be an exit keypad with its own 4-digit code", id)
		}
	}
	exit := w.cp.codes["exit0"]
	if len(exit) != 4 || exit == w.cp.codes["entry-s"] || exit == w.cp.codes["entry-n"] {
		t.Fatalf("exit code must differ from both entry codes: exit=%q s=%q n=%q", exit, w.cp.codes["entry-s"], w.cp.codes["entry-n"])
	}
	codeOK := func(dev, code string) *message {
		at := w.cyber.devices[dev]
		pl.pos = vec3(at.pos)
		pl.pos[2] += 0.3
		w.handleEnter(pl, message{"t": "enter", "dev": dev, "code": code})
		var got *message
		for _, om := range w.takeOut() {
			if om.msg["t"] == "code" && om.msg["dev"] == dev {
				m := om.msg
				got = &m
			}
		}
		return got
	}
	if r := codeOK("pad-entry-si", w.cp.codes["entry-s"]); r == nil || (*r)["ok"] == true {
		t.Fatalf("entry code must not open the door from the inside keypad: %v", r)
	}
	if r := codeOK("pad-entry-si", exit); r == nil || (*r)["ok"] != true || (*r)["open"] != true || !w.cyber.devices["entry-s"].open {
		t.Fatalf("exit code must open the south door: %v", r)
	}
	if r := codeOK("pad-entry-ni", exit); r == nil || (*r)["ok"] != true || !w.cyber.devices["entry-n"].open {
		t.Fatalf("the same exit code must open the north door: %v", r)
	}
	if c := w.coopSnapFor(pl)["codes"].(map[string]string); c["exit0"] != exit {
		t.Fatalf("exit code must be known to the team after a valid entry: %v", c)
	}

	// код входа снаружи северной двери — как у юга
	w2, _, pl2 := heistWorld(t)
	at := w2.cyber.devices["pad-entry-n"]
	pl2.pos = vec3(at.pos)
	w2.handleEnter(pl2, message{"t": "enter", "dev": "pad-entry-n", "code": w2.cp.codes["entry-n"]})
	if !w2.cyber.devices["entry-n"].open {
		t.Fatalf("the north door must open by its own code from the street keypad")
	}

	// кассета → код выхода известен команде (до этого — нет)
	w3, clock3, pl3 := heistWorld(t)
	if w3.cp.known["exit0"] {
		t.Fatalf("exit code must not be known before the tape is taken")
	}
	pl3.pos = w3.cp.heist.tapeHome.add(vec3{0, 0, -0.8})
	coopPress(w3, pl3)
	out := advance(w3, clock3, 1)
	if !w3.cp.known["exit0"] || !w3.cp.heist.chasing {
		t.Fatalf("taking the tape must reveal the exit code")
	}
	for _, om := range out {
		if om.msg["t"] == "coop" && om.msg["ev"] == "secret" && om.msg["code"] == w3.cp.codes["exit0"] {
			return
		}
	}
	t.Fatalf("tape_taken must come with a secret event carrying the exit code")
}

// TestChaserUsesStairWellSafeZone — рев. 2027-01-01 (§18.11, плейтест: «нет
// попаданий в преследователя… он завис и не стреляет в ответ»): лестничные
// клетки 1↔0 и −1↔0 лежат в safe-зонах, но это единственные связки этажей —
// преследователь пересекает их, догоняет носителя на 0-м этаже и стреляет.
// Раньше на 0-м этаже он вставал ровно над/под игроком и был недосягаем.
func TestChaserUsesStairWellSafeZone(t *testing.T) {
	cases := []struct {
		name string
		port string
	}{
		{"from floor 1", "dp1c"},
		{"from floor -1", "dp-1c"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w, clock, pl := heistWorld(t)
			for id, p := range w.players {
				if p.bot != nil && !p.bot.aiDefender {
					delete(w.players, id)
				}
			}
			for _, d := range w.cyber.doors {
				d.open, d.locked = true, false
			}
			pl.pos = vec3{30, 0, 64}
			pl.alive = true
			w.cp.heist.held, pl.carry = pl.id, true
			w.cp.heist.tapeAt = pl.pos
			w.cp.heist.chasing = true
			var port vec3
			for _, p := range w.m.props {
				if p.ID == c.port {
					port = vec3(p.Pos)
				}
			}
			b := w.spawnDroid("guard", w.coopFloorOf(port[1]), port)
			b.name = "ПРЕСЛЕДОВАТЕЛЬ"
			b.bot.chaser = true
			w.takeOut()
			hp0 := pl.hp
			reached, hurt := false, false
			for i := 0; i < 30*45 && !(reached && hurt); i++ {
				advance(w, clock, 1)
				if math.Abs(b.pos[1]-pl.pos[1]) < 0.6 {
					reached = true
				}
				if pl.hp < hp0 {
					hurt = true
				}
			}
			if !reached {
				t.Fatalf("pursuer must reach the carrier's floor, pos=%v", b.pos)
			}
			if !hurt {
				t.Fatalf("pursuer on the carrier's floor must attack, player hp=%d", pl.hp)
			}
		})
	}
}

// TestChaserSafeTransitOnlyStairWells — safe-зоны: лестничные клетки
// транзитны для преследователя (§18.11), угловые убежища закрыты, а улица
// у южного входа (бывший карман спавна) — обычная территория.
func TestChaserSafeTransitOnlyStairWells(t *testing.T) {
	w, _, _ := heistWorld(t)
	f0, f1 := floorIndex(w, 0), floorIndex(w, 1)
	for _, c := range []struct {
		name      string
		floor     int
		x, z      float64
		stairSafe bool
	}{
		{"floor0 SW stairwell", f0, 21, 56, true},
		{"floor0 NE stairwell", f0, 63, 27, true},
		{"floor1 NE stairwell", f1, 63, 27, true},
		{"floor0 NW shelter", f0, 8, 8, false},
		{"floor0 NE shelter", f0, 76, 8, false},
		{"floor0 SE shelter", f0, 76, 76, false},
		{"floor0 entry-s street", f0, 30, 70, false},
	} {
		if got := w.coopInStairSafe(c.floor, c.x, c.z); got != c.stairSafe {
			t.Fatalf("%s: stairSafe=%v, want %v", c.name, got, c.stairSafe)
		}
	}
	for _, c := range []struct {
		name string
		x, z float64
		want bool
	}{
		{"NW shelter", 8, 8, false},
		{"entry-s street", 30, 70, true},
		{"SW stairwell", 21, 56, true},
	} {
		n, ok := w.cp.nav.nodeNear(vec3{c.x, 0, c.z})
		if !ok {
			t.Fatalf("%s: no nav node", c.name)
		}
		if got := w.droidChaseAllow(n); got != c.want {
			t.Fatalf("%s: chaser allow=%v, want %v", c.name, got, c.want)
		}
	}
}

// TestEntrySSpawnNoSafeZone — рев. 2027-01-01 (плейтест: «entry-S очень
// тупо получается, боты стоят когда дверь открывается и не стреляют...
// возможно надо зону безопасности оттуда убрать»): кармана спавна у entry-s
// в safe-зонах больше нет — при открытой двери дроид стреляет по игроку на
// точке спавна, а не стоит у границы зоны.
func TestEntrySSpawnNoSafeZone(t *testing.T) {
	w, clock, pl := heistWorld(t)
	for id, p := range w.players {
		if p.bot != nil {
			delete(w.players, id)
		}
	}
	f0 := floorIndex(w, 0)
	if w.coopInSafe(f0, 30, 70) {
		t.Fatalf("entry-s spawn point must not be in a safe zone")
	}
	w.cyber.devices["entry-s"].open, w.cyber.devices["entry-s"].locked = true, false
	pl.pos = vec3{30, 0, 70}
	pl.alive = true
	pl.protectUntil = w.now().Add(-1)
	hp0 := pl.hp
	// дроид в холле у южного входа (порт dp0c)
	b := w.spawnDroid("guard", f0, vec3{27.5, 0, 63.5})
	w.takeOut()
	hurt := false
	for i := 0; i < 30*15 && !hurt; i++ {
		advance(w, clock, 1)
		hurt = pl.hp < hp0
	}
	if !hurt {
		t.Fatalf("droid must shoot the player at entry-s spawn, droid pos=%v", b.pos)
	}
}
