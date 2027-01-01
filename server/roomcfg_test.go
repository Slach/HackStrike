package main

import (
	"testing"
	"time"
)

// Настройки комнаты «Поведение» (ГДД §15.53): огонь по своим, сложность,
// чьё значение побеждает, сброс пустой комнаты.

// Числа в кадрах — float64: как после JSON-декода (num() иначе вернёт 0).
// cfgSetup — мини-арена, трое людей: стрелок и союзник (team 0), враг
// (team 1) в одну линию по лучу взгляда (+Z): союзник ближе, враг за ним.
func cfgSetup(t *testing.T) (*world, *player, *player, *player) {
	t.Helper()
	w, _ := fireTestWorld(t)
	shooter := w.addPlayer(1, "shooter", "assault", 0)
	mate := w.addPlayer(2, "mate", "assault", 0)
	enemy := w.addPlayer(3, "enemy", "assault", 1)
	w.takeOut()
	mate.team = 0 // балансировщик выравнивает 2:1 — союзник нужен в команде стрелка
	shooter.pos, mate.pos, enemy.pos = vec3{10, 1, 10}, vec3{10, 1, 15}, vec3{10, 1, 20}
	for _, p := range []*player{shooter, mate, enemy} {
		p.protectUntil = time.Time{}
	}
	return w, shooter, mate, enemy
}

// (1) Дефолт — огонь по своим включён: союзник на линии огня получает урон
// и закрывает врага.
func TestRoomCfgFriendlyFireDefaultOn(t *testing.T) {
	w, shooter, mate, enemy := cfgSetup(t)
	if !w.cfg.ff || w.cfg.diff != diffNormal {
		t.Fatalf("defaults: ff=%t diff=%q, want on/normal", w.cfg.ff, w.cfg.diff)
	}
	w.fire(shooter, 0, 0)
	if mate.hp == 125 {
		t.Fatalf("ff on: teammate must take damage, hp=%d", mate.hp)
	}
	if enemy.hp != 125 {
		t.Fatalf("ff on: teammate blocks the shot, enemy hp=%d", enemy.hp)
	}
}

// (2) Огонь по своим выключен: союзник не ранен и не препятствует — пуля
// проходит насквозь во врага.
func TestRoomCfgFriendlyFireOff(t *testing.T) {
	w, shooter, mate, enemy := cfgSetup(t)
	w.cfg.ff = false
	w.fire(shooter, 0, 0)
	if mate.hp != 125 {
		t.Fatalf("ff off: teammate must be untouched, hp=%d", mate.hp)
	}
	if enemy.hp == 125 {
		t.Fatal("ff off: shot must pass through the teammate into the enemy")
	}
}

// (3) Сложность — множители таблицы §18.7; normal = числа параграфа как есть.
func TestRoomCfgDifficultyProfiles(t *testing.T) {
	w, _ := fireTestWorld(t)
	cases := []struct {
		diff          string
		size, hp, dmg int
		budget        int
		gap           time.Duration
		acc, accCap   float64
		aim           time.Duration
		regen         float64
	}{
		{diffEasy, 2, 100, 4, 2, 35 * time.Second, 0.36, 0.72, 800 * time.Millisecond, 2},
		{diffNormal, 3, 125, 6, 3, 25 * time.Second, 0.45, 0.9, 500 * time.Millisecond, 4},
		{diffHard, 4, 156, 8, 4, 20 * time.Second, 0.54, 0.95, 350 * time.Millisecond, 8},
	}
	for _, tc := range cases {
		w.cfg.diff = tc.diff
		if got := w.waveSize(4, 2); got != tc.size {
			t.Errorf("%s: wave size = %d, want %d", tc.diff, got, tc.size)
		}
		if got := w.waveCap(4, 2); got != tc.size+1 {
			t.Errorf("%s: wave cap = %d, want %d", tc.diff, got, tc.size+1)
		}
		if got := w.waveBudget(); got != tc.budget {
			t.Errorf("%s: budget = %d, want %d", tc.diff, got, tc.budget)
		}
		if got := w.waveGap(); got != tc.gap {
			t.Errorf("%s: gap = %s, want %s", tc.diff, got, tc.gap)
		}
		if got := w.droidHP(125); got != tc.hp {
			t.Errorf("%s: droid hp = %d, want %d", tc.diff, got, tc.hp)
		}
		if got := w.droidDMG(6); got != tc.dmg {
			t.Errorf("%s: droid dmg = %d, want %d", tc.diff, got, tc.dmg)
		}
		gotAcc := w.droidAcc(0.45)
		if diff := gotAcc - tc.acc; diff > 1e-9 || diff < -1e-9 {
			t.Errorf("%s: acc 0.45 → %g, want %g", tc.diff, gotAcc, tc.acc)
		}
		if got := w.droidAcc(0.9) - tc.accCap; got > 1e-9 || got < -1e-9 {
			t.Errorf("%s: acc 0.9 → %g, want %g (ceiling 0.95)", tc.diff, w.droidAcc(0.9), tc.accCap)
		}
		if got := w.aimDelay(); got != tc.aim {
			t.Errorf("%s: aim delay = %s, want %s", tc.diff, got, tc.aim)
		}
		if got := w.regenDPS(); got != tc.regen {
			t.Errorf("%s: regen = %g HP/s, want %g", tc.diff, got, tc.regen)
		}
	}
	// размер волны не ниже одного дроида даже на лёгком соло
	w.cfg.diff = diffEasy
	if got := w.waveSize(1, 1); got != 1 {
		t.Errorf("easy solo wave of base 1: size = %d, want 1", got)
	}
	// неизвестное слово в профиле — не паника, а обычный
	w.cfg.diff = "nightmare"
	if w.waveBudget() != 3 || w.droidHP(125) != 125 || w.regenDPS() != 4 {
		t.Error("unknown difficulty must fall back to normal")
	}
}

// (3b) Реген HP вне боя по сложности (§18.1, решение владельца 2027-01-01:
// «+2 легкий уровень - +4 средний, +8 hp/s хардкор»): после 6 с без урона
// HP растёт с скоростью профиля, до этого — стоит.
func TestRoomCfgRegenByDifficulty(t *testing.T) {
	cases := []struct {
		diff string
		dps  float64
	}{
		{diffEasy, 2},
		{diffNormal, 4},
		{diffHard, 8},
	}
	for _, tc := range cases {
		w, clock, pl := coopTestWorld(t)
		for id, p := range w.players {
			if p.bot != nil {
				delete(w.players, id)
			}
		}
		w.cfg.diff = tc.diff
		pl.pos = vec3{8, 0, 8} // угловое убежище: волны не мешают
		pl.alive = true
		pl.hp = 50
		pl.hurtAt = *clock
		advance(w, clock, 30*5)
		if pl.hp != 50 {
			t.Fatalf("%s: regen must wait 6 s after damage, hp=%d", tc.diff, pl.hp)
		}
		// окно задержки прошло — за 4 с регена HP растёт ровно по профилю
		pl.hurtAt = clock.Add(-10 * time.Second)
		advance(w, clock, 30*4)
		// debt копится в float с шагом тика: допускаем −1 HP от округления
		delta, want := pl.hp-50, int(tc.dps*4)
		if delta < want-1 || delta > want {
			t.Fatalf("%s: hp after 4 s of regen = %d (delta %d), want ~%d", tc.diff, pl.hp, delta, want)
		}
	}
}

// (4) Чьё значение побеждает: первый человек в пустой комнате приносит свои
// (join), вошедший в играющую компанию — нет; явный cfg действует всегда;
// welcome и рассылка несут текущие значения.
func TestRoomCfgJoinThenCfg(t *testing.T) {
	w, _ := fireTestWorld(t)
	w.applyJoinPrefs(message{"t": "join", "ff": 0.0, "diff": diffHard})
	if w.cfg.ff || w.cfg.diff != diffHard {
		t.Fatalf("first human's join prefs not applied: %+v", w.cfg)
	}
	w.addPlayer(1, "first", "assault", 0)
	out := w.takeOut()
	if len(out) == 0 || out[0].msg["ff"] != 0 || out[0].msg["diff"] != diffHard {
		t.Fatalf("welcome must carry room cfg, got %v", out)
	}

	join := message{"t": "join", "ff": 1.0, "diff": diffEasy}
	w.applyJoinPrefs(join) // в комнате уже есть человек — предпочтения игнорируются
	if w.cfg.ff || w.cfg.diff != diffHard {
		t.Fatalf("second joiner must not override room cfg: %+v", w.cfg)
	}

	// предложение из настроек — голосование; одинокий игрок проходит сразу
	first := w.players[1]
	w.handleMessage(first, message{"t": "cfg", "ff": 1.0, "diff": diffEasy})
	if !w.cfg.ff || w.cfg.diff != diffEasy {
		t.Fatalf("solo proposal must pass at once: %+v", w.cfg)
	}
	out = w.takeOut()
	if len(out) != 3 || out[0].msg["t"] != "vote" || out[0].msg["st"] != "open" || out[1].msg["st"] != "passed" ||
		out[2].msg["t"] != "cfg" || out[2].msg["ff"] != 1 || out[2].msg["diff"] != diffEasy {
		t.Fatalf("want vote open → passed → cfg to everyone, got %v", out)
	}

	// невалидная сложность — кадр целиком игнорируется
	w.handleMessage(first, message{"t": "cfg", "ff": 0.0, "diff": "nightmare"})
	if !w.cfg.ff || w.cfg.diff != diffEasy {
		t.Fatalf("invalid diff must be ignored, got %+v", w.cfg)
	}
	if out = w.takeOut(); len(out) != 0 {
		t.Fatalf("ignored cfg must not be broadcast, got %v", out)
	}
}

// (4b) Голосование: без единогласия комната не меняется; «против» закрывает
// сразу; пока идёт — новое предложение и смена настроек не проходят.
func TestRoomCfgVoteUnanimous(t *testing.T) {
	w, shooter, mate, _ := cfgSetup(t) // двое людей team 0 + враг
	w.handleMessage(shooter, message{"t": "cfg", "ff": 0.0, "diff": diffHard})
	if w.cfg.ff != true || w.cfg.diff != diffNormal || w.vote == nil {
		t.Fatalf("proposal must open a vote, not change the room: cfg=%+v vote=%v", w.cfg, w.vote)
	}
	out := w.takeOut()
	if len(out) != 1 || out[0].to != 0 || out[0].msg["t"] != "vote" || out[0].msg["yes"] != 1 || out[0].msg["need"] != 3 || out[0].msg["name"] != "shooter" {
		t.Fatalf("vote open must be one broadcast with name/yes/need, got %v", out)
	}
	w.handleMessage(shooter, message{"t": "cfg", "ff": 1.0, "diff": diffEasy}) // уже голосуют
	w.handleMessage(shooter, message{"t": "vote", "pick": 1.0})                // предложивший не голосует
	w.handleMessage(mate, message{"t": "vote", "pick": 1.0})
	if w.cfg.ff != true || w.vote == nil {
		t.Fatalf("one of two others agreed — still open: cfg=%+v", w.cfg)
	}
	w.handleMessage(w.players[3], message{"t": "vote", "pick": 0.0}) // враг против
	if w.cfg.ff != true || w.vote != nil {
		t.Fatalf("a single no closes the vote, room unchanged: cfg=%+v vote=%v", w.cfg, w.vote)
	}
	if out = w.takeOut(); len(out) != 2 || out[0].msg["st"] != "open" || out[0].msg["yes"] != 2 || out[1].msg["st"] != "rejected" {
		t.Fatalf("want progress then rejected, got %v", out)
	}
	// пауза после отказа; по её истечении — единогласно проходит
	w.handleMessage(shooter, message{"t": "cfg", "ff": 0.0, "diff": diffHard})
	if w.vote != nil {
		t.Fatal("cooldown after rejection must hold new proposals")
	}
	w.now = func() time.Time { return time.Now().Add(voteCooldown + time.Second) }
	w.handleMessage(shooter, message{"t": "cfg", "ff": 0.0, "diff": diffHard})
	w.handleMessage(mate, message{"t": "vote", "pick": 1.0})
	w.handleMessage(w.players[3], message{"t": "vote", "pick": 1.0})
	if w.cfg.ff || w.cfg.diff != diffHard || w.vote != nil {
		t.Fatalf("unanimous yes must apply: cfg=%+v vote=%v", w.cfg, w.vote)
	}
	if out = w.takeOut(); out[len(out)-1].msg["t"] != "cfg" || out[len(out)-1].msg["diff"] != diffHard {
		t.Fatalf("cfg must follow the passed vote, got %v", out)
	}
}

// (4c) Никто не ответил — голосование истекает по тику, комната не меняется.
func TestRoomCfgVoteExpires(t *testing.T) {
	w, shooter, _, _ := cfgSetup(t)
	w.handleMessage(shooter, message{"t": "cfg", "ff": 0.0, "diff": diffEasy})
	w.takeOut()
	w.now = func() time.Time { return time.Now().Add(voteLen + time.Second) }
	w.voteTick()
	if w.vote != nil || w.cfg.ff != true {
		t.Fatalf("expired vote must close without changes: vote=%v cfg=%+v", w.vote, w.cfg)
	}
	if out := w.takeOut(); len(out) != 1 || out[0].msg["st"] != "expired" {
		t.Fatalf("want expired, got %v", out)
	}
}

// (5) Пустая комната (ни одного человека — дроиды не в счёт) возвращается к
// дефолтам.
func TestRoomCfgResetWhenEmpty(t *testing.T) {
	w, _ := fireTestWorld(t)
	w.applyJoinPrefs(message{"t": "join", "ff": 0.0, "diff": diffEasy})
	w.addPlayer(1, "p", "assault", 0)
	w.takeOut()
	w.players[coopBotIDBase+1] = &player{id: coopBotIDBase + 1, team: 1, bot: &droidAI{kind: "scout"}}
	w.removePlayer(1)
	if w.cfg.ff != true || w.cfg.diff != diffNormal {
		t.Fatalf("empty room must reset to defaults, got %+v", w.cfg)
	}
}

// (6) Кадр без ff/diff ничего не меняет; ff без diff оставляет сложность.
func TestRoomCfgParsePartial(t *testing.T) {
	w, _ := fireTestWorld(t)
	w.applyJoinPrefs(message{"t": "join", "ff": 0.0})
	if w.cfg.ff || w.cfg.diff != diffNormal {
		t.Fatalf("ff only: %+v", w.cfg)
	}
	w.applyJoinPrefs(message{"t": "join"})
	if !w.cfg.ff {
		t.Fatal("frame without prefs must keep ff")
	}
}
