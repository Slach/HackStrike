package main

import (
	"log"
	"math"
	"time"
)

// Настройки комнаты «Поведение» (ГДД §15.53): огонь по своим и сложность
// коопа. Общие на комнату — сервер единственный источник истины: клиент
// присылает предпочтение в кадре join или явную смену (cfg), сервер
// валидирует, применяет ко всей комнате и рассылает cfg всем.

const (
	diffEasy   = "easy"
	diffNormal = "normal"
	diffHard   = "hard"
)

// roomCfg — текущие настройки комнаты. Дефолт — newRoomCfg(); пустая
// комната возвращается к нему (resetCfgIfEmpty).
type roomCfg struct {
	ff   bool   // огонь по своим: оружие игрока ранит союзников-людей
	diff string // сложность коопа: diffEasy | diffNormal | diffHard
}

func newRoomCfg() roomCfg {
	return roomCfg{ff: true, diff: diffNormal}
}

// diffProfile — множители сложности (таблица ГДД §18.7). normal — все
// единицы: числа параграфа как есть.
type diffProfile struct {
	count  float64       // число дроидов в волне
	hp     float64       // HP дроида при спавне
	dmg    float64       // урон выстрела дроида
	acc    float64       // точность дроида
	aim    time.Duration // задержка первого выстрела по новой цели
	budget int           // волн на этаж
	gap    time.Duration // пауза после зачисты
	regen  float64       // §18.1: HP/с регена вне боя
}

var diffProfiles = map[string]diffProfile{
	diffEasy:   {count: 0.7, hp: 0.8, dmg: 0.65, acc: 0.8, aim: 800 * time.Millisecond, budget: 2, gap: 35 * time.Second, regen: 2},
	diffNormal: {count: 1, hp: 1, dmg: 1, acc: 1, aim: coopDroidAim, budget: coopWaveBudget, gap: coopWaveGap, regen: 4},
	diffHard:   {count: 1.4, hp: 1.25, dmg: 1.3, acc: 1.2, aim: 350 * time.Millisecond, budget: 4, gap: 20 * time.Second, regen: 8},
}

// profile сложности комнаты. Арена сложность не использует, но метод
// доступен и там (normal).
func (w *world) profile() diffProfile {
	if p, ok := diffProfiles[w.cfg.diff]; ok {
		return p
	}
	return diffProfiles[diffNormal]
}

// waveSize — размер волны: база × 0,4 × n (минимум 1) × k, n — игроки
// (1..4), k — множитель числа дроидов сложности (1 = «обычный»). Решение
// владельца 2026-12-04 «нужен casual»: прежде было base × (0,5 + 0,5·n) —
// одиночка получал полную базу, e2e-бот терял 1–3 жизни на этаж. Теперь
// одиночка — 1–2 дроида в волне, четверо — 1,6 базы.
func (w *world) waveSize(base, humans int) int {
	p := w.profile()
	return max(1, int(math.Round(float64(base)*0.4*float64(clampHumans(humans))*p.count)))
}

// waveCap — потолок живых дроидов волн на этаже: волны идут непрерывно,
// пока команда на этаже, но не заливают его — размер волны + 1 (ревизия
// 2026-12-31, плейтест вдвоём: «двух пулемётчиков разматывает охрана −1 за
// 5 с» — при двух волнах на двоих это 4 дроида плюс 3 патрульных).
func (w *world) waveCap(base, humans int) int {
	return w.waveSize(base, humans) + 1
}

func (w *world) waveBudget() int        { return w.profile().budget }
func (w *world) waveGap() time.Duration { return w.profile().gap }

// droidHP — HP дроида при спавне с учётом сложности.
func (w *world) droidHP(hp int) int {
	return max(1, int(math.Round(float64(hp)*w.profile().hp)))
}

// droidDMG — урон выстрела дроида (целое, минимум 1).
func (w *world) droidDMG(dmg int) int {
	return max(1, int(math.Round(float64(dmg)*w.profile().dmg)))
}

// droidAcc — точность дроида; потолок 0,95 — на «сложном» скаут в упор не
// превращается в стопроцентного.
func (w *world) droidAcc(acc float64) float64 {
	return math.Min(0.95, acc*w.profile().acc)
}

func (w *world) aimDelay() time.Duration { return w.profile().aim }

// regenDPS — скорость регена HP вне боя (§18.1): +2 лёгкий, +4 обычный,
// +8 HP/с тяжёлый (решение владельца 2027-01-01).
func (w *world) regenDPS() float64 { return w.profile().regen }

func clampHumans(n int) int {
	return max(1, min(4, n))
}

// cfgMsg — кадр cfg для рассылки: текущие настройки комнаты.
func (w *world) cfgMsg() message {
	ff := 0
	if w.cfg.ff {
		ff = 1
	}
	return message{"t": "cfg", "ff": ff, "diff": w.cfg.diff}
}

// parseCfg — ff/diff из кадра join или cfg. ok = false, если diff задан
// вне трёх слов (кадр целиком игнорируется, ГДД §15.53).
func parseCfg(msg message) (roomCfg, bool) {
	c := newRoomCfg()
	if _, ok := msg["ff"]; ok {
		c.ff = num(msg, "ff") == 1
	}
	if _, ok := msg["diff"]; ok {
		d := str(msg, "diff")
		if _, known := diffProfiles[d]; !known {
			return c, false
		}
		c.diff = d
	}
	return c, true
}

// applyJoinPrefs — предпочтения «Поведения» из кадра join применяются,
// только если в комнате ещё нет людей: первый человек приносит свои, кто
// вошёл в играющую компанию — принимает её настройки (ГДД §15.53).
func (w *world) applyJoinPrefs(msg message) {
	if w.coopHumans() > 0 {
		return
	}
	if c, ok := parseCfg(msg); ok {
		w.cfg = c
	}
}

// roomVote — открытое голосование за новые настройки комнаты (§15.53):
// единогласно «за» всех людей комнаты. Одинокий игрок проходит сразу.
type roomVote struct {
	target   roomCfg
	yes      map[uint64]bool // проголосовавшие «за» (предложивший — сразу)
	by       uint64
	deadline time.Time
}

const (
	voteLen      = 30 * time.Second // сколько ждём голосов
	voteCooldown = 5 * time.Second  // после отказа/истечения новое предложение — не сразу
)

// handleCfg — кадр cfg больше не меняет комнату сам: это ПРЕДЛОЖЕНИЕ,
// открывающее голосование (решение владельца 2027-01-01 «давай делать
// голосование»). Рассылка vote{st:"open"}; после единогласия — cfg всем.
func (w *world) handleCfg(pl *player, msg message) {
	c, ok := parseCfg(msg)
	if !ok {
		return
	}
	if w.vote != nil || w.now().Before(w.voteNotBefore) {
		return // уже голосуют / только что отказали
	}
	w.vote = &roomVote{target: c, yes: map[uint64]bool{pl.id: true}, by: pl.id, deadline: w.now().Add(voteLen)}
	log.Printf("room: player %d proposed room cfg ff=%t diff=%s", pl.id, c.ff, c.diff)
	w.broadcast(w.voteMsg())
	w.settleVote()
}

// handleVotePick — ответ «за»/«против»; «против» закрывает голосование сразу.
func (w *world) handleVotePick(pl *player, msg message) {
	v := w.vote
	if v == nil || pl.id == v.by || v.yes[pl.id] {
		return // нечего решать: нет голосования, предложивший или уже «за»
	}
	if num(msg, "pick") != 1 {
		w.closeVote("rejected")
		return
	}
	v.yes[pl.id] = true
	w.broadcast(w.voteMsg())
	w.settleVote()
}

// settleVote — все люди комнаты «за» (их число живое: вошедший во время
// голосования тоже должен сказать) — применяем и рассылаем cfg.
func (w *world) settleVote() {
	v := w.vote
	if v == nil {
		return
	}
	for _, pl := range w.players {
		if pl.bot == nil && !v.yes[pl.id] {
			return
		}
	}
	w.cfg = v.target
	w.closeVote("passed")
	w.broadcast(w.cfgMsg())
}

// voteTick — истечение срока; вызывается из simulateTick (горутина комнаты).
func (w *world) voteTick() {
	if v := w.vote; v != nil && !w.now().Before(v.deadline) {
		w.closeVote("expired")
	}
}

// closeVote — рассылка исхода и пауза перед следующим предложением.
func (w *world) closeVote(st string) {
	m := w.voteMsg()
	m["st"] = st
	w.broadcast(m)
	if st != "passed" {
		w.voteNotBefore = w.now().Add(voteCooldown)
	}
	w.vote = nil
}

func (w *world) voteMsg() message {
	v := w.vote
	m := message{"t": "vote", "st": "open", "ff": b2i(v.target.ff), "diff": v.target.diff, "by": v.by, "yes": len(v.yes), "need": w.coopHumans()}
	if name := w.playerName(v.by); name != "" {
		m["name"] = name
	}
	if left := v.deadline.Sub(w.now()); left > 0 {
		m["left"] = int(left/time.Second) + 1
	}
	return m
}

func (w *world) playerName(id uint64) string {
	if pl, ok := w.players[id]; ok {
		return pl.name
	}
	return ""
}

// sendOpenVote — вошедшему при живом голосовании (чтобы проголосовать).
func (w *world) sendOpenVote(id uint64) {
	if w.vote != nil {
		w.sendTo(id, w.voteMsg())
	}
}

// resetCfgIfEmpty — ни одного человека (дроиды не в счёт): комната
// возвращается к дефолтам, следующая компания начинает с чистого листа.
func (w *world) resetCfgIfEmpty() {
	if w.coopHumans() == 0 {
		w.cfg = newRoomCfg()
		w.vote, w.voteNotBefore = nil, time.Time{}
	}
}
