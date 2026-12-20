package main

import (
	"log"
	"time"
)

// ИИ-защитник Firebird (ГДД §18.10): скрытый игрок-хакер на стороне ИИ.
// «По тем же правилам, что играют игроки»: дека с теми же константами
// (4 слота RAM, CPU/NPU хакера), программы запускаются ТЕМ ЖЕ обработчиком
// (handleRun) и подчиняются всем правилам — слот RAM, путь по кабелям,
// vulnscan перед trojan, чужие firewall и antivirus его останавливают.
// Способностей сверх программ игрока нет. Политика — правила (LLM — бэклог).
//
// Восприятие — только сеть: события его watcher'ов (вход хакера, попытки
// trojan/vulnscan, перебор кода) и потеря владельца на своём устройстве.
// По тревоге — дроиды этажа к точке.

const (
	aiID         = coopBotIDBase + 1 // фиксированный id, не пересекается с клиентами
	aiName       = "FIREBIRD"
	aiReact      = 3 * time.Second
	aiActEvery   = 6 * time.Second
	aiScanEvery  = 20 * time.Second
	aiRootSwitch = "sw-8" // коммутатор ядра: точка джек-ина ИИ
	aiQueueCap   = 24
)

// aiEvent — замеченное ИИ событие на устройстве.
type aiEvent struct {
	dev    string
	who    uint64
	ev     string
	at     time.Time
	prio   int
	urgent bool // ответ antivirus (защита) — раньше отбивки
}

// aiState — память ИИ.
type aiState struct {
	pl       *player
	pending  []aiEvent
	nextAct  time.Time
	nextScan time.Time
}

// aiRank — приоритет устройства для ИИ: ядро > шлюзы > ловушки/рубильники >
// терминалы. Коммутатор цеха (text "factory") — как ядро.
func (w *world) aiRank(d *device) int {
	switch {
	case d.kind == "srv":
		return 5
	case d.kind == "switch" && w.m.devText(d.id) == "factory":
		return 5
	case d.kind == "door" && d.codeLen > 0:
		return 4
	case d.kind == "door" || trapKinds[d.kind] || d.kind == "breaker":
		return 3
	}
	return 1
}

// aiNew — ИИ появляется на старте матча: джек-ин у коммутатора ядра; свою
// сеть он знает целиком (portscan ему не нужен — он её администратор).
func (w *world) aiNew() {
	root := w.cyber.devices[aiRootSwitch]
	if root == nil {
		return // карта без ядра — ИИ не живёт
	}
	pl := &player{
		id: aiID, name: aiName, team: 1, cls: "hacker", alive: true,
		jacked: true, jackHost: root, pos: root.pos, scanned: map[string]bool{},
		bot: &droidAI{kind: "ai", floor: len(w.m.Floors) - 1, aiDefender: true},
	}
	for id := range w.cyber.devices {
		pl.scanned[id] = true
	}
	w.players[aiID] = pl
	w.cp.ai = &aiState{pl: pl, nextAct: w.now().Add(aiReact), nextScan: w.now().Add(aiScanEvery)}
	// ИИ — изначальный владелец своих контроллеров (ловушки, шлюзы без кода,
	// рубильник выключен): команда отбивает их trojan'ом, ИИ — возвращает.
	for _, d := range w.cyber.devices {
		// Uplink (0-й этаж) — инфраструктурный сервер ИИ: с матча под его
		// защитой (aiRank srv = 5), команда отбивает trojan'ом и получает
		// станцию быстрой расшифровки ×3 (owner 2026-12-20: «зачем uplink,
		// если на нём ничего интересного» — теперь спорный узел).
		if (trapKinds[d.kind] || d.kind == "breaker" || d.kind == "door" || (d.kind == "srv" && !d.local)) && d.owner == 0 {
			d.owner = aiID
		}
	}
	log.Printf("coop: AI defender online at %s", aiRootSwitch)
}

// aiNotice — ИИ заметил событие (его watcher увидел хакера или хакер
// завладел устройством). pending — ограниченная очередь.
func (w *world) aiNotice(devID string, who uint64, ev string) {
	a := w.cp.ai
	if a == nil || who == aiID {
		return
	}
	d := w.cyber.devices[devID]
	if d == nil {
		return
	}
	// событие на устройстве ИИ видит, только если стоит его watcher или
	// устройство его (иначе — не его сеть)
	if !d.watcherBy[aiID] && d.owner != aiID {
		return
	}
	a.pending = append(a.pending, aiEvent{dev: devID, who: who, ev: ev, at: w.now(), prio: w.aiRank(d), urgent: ev == "trojan" || ev == "vulnscan"})
	if len(a.pending) > aiQueueCap {
		a.pending = a.pending[len(a.pending)-aiQueueCap:]
	}
	// тревога: дроиды этажа идут к устройству, где взламывают
	if d.pos[1] < 1 && w.m.Floors[coopFloorIndex(w.m, d.pos[1])].Wave.Base > 0 {
		w.coopAlarm(coopFloorIndex(w.m, d.pos[1]), d.pos, nil, nil)
	}
}

// aiLost — команда завладела устройством: ИИ поставит его в очередь.
func (w *world) aiLost(devID string, who uint64) {
	a := w.cp.ai
	if a == nil {
		return
	}
	d := w.cyber.devices[devID]
	if d == nil || who == aiID || who == 0 {
		return
	}
	a.pending = append(a.pending, aiEvent{dev: devID, who: who, ev: "lost", at: w.now(), prio: w.aiRank(d)})
	if len(a.pending) > aiQueueCap {
		a.pending = a.pending[len(a.pending)-aiQueueCap:]
	}
}

// aiTick — шаг ИИ (вызов — раз в тик, действие — не чаще aiActEvery).
func (w *world) aiTick(now time.Time) {
	a := w.cp.ai
	if a == nil || w.cp.over {
		return
	}
	// пересмотр: что захвачено — ИИ замечает сам (без watcher'а). До
	// пустой очереди: иначе после отбитой попытки (щит) ИИ больше никогда
	// не возвращался к устройству
	if !now.Before(a.nextScan) {
		a.nextScan = now.Add(aiScanEvery)
		for _, id := range w.cyber.order {
			if d := w.cyber.devices[id]; d.owner != 0 && d.owner != aiID {
				w.aiLost(id, d.owner)
			}
		}
	}
	if len(a.pending) == 0 || now.Before(a.nextAct) {
		return
	}
	// самое важное из очереди, с учётом реакции; протухшие — выбрасываем
	best, bestI := aiEvent{}, -1
	for i, e := range a.pending {
		d := w.cyber.devices[e.dev]
		if d == nil || now.Sub(e.at) < aiReact {
			continue
		}
		if bestI < 0 || e.prio > best.prio || (e.prio == best.prio && e.at.Before(best.at)) {
			best, bestI = e, i
		}
	}
	if bestI < 0 {
		return
	}
	a.pending = append(a.pending[:bestI], a.pending[bestI+1:]...)
	a.nextAct = now.Add(aiActEvery)
	d := w.cyber.devices[best.dev]
	// защита: на СВОЁМ устройстве под атакой — antivirus; иначе — отбивка
	if d.owner == aiID && (best.ev == "trojan" || best.ev == "vulnscan") && d.antivirused != aiID {
		if w.aiRun("antivirus", d.id) {
			return
		}
	}
	if d.owner == aiID {
		return // уже наше — нечего отбивать
	}
	if !w.reachableFor(aiRootSwitch, a.pl)[d.id] {
		return // firewall отрезал: ИИ, как игрок, ничего не может
	}
	// дисциплина деки: пока на устройстве уже идёт программа ИИ, новую не
	// запускаем — иначе несколько событий очереди стартовали по vulnscan на
	// одну цель, заполняли RAM, и дальнейшие приказы падали с ram_full
	// ( захват ИИ не отбивал никогда); событие возвращается в очередь
	for _, pr := range a.pl.progs {
		if pr.dev == d.id {
			w.aiRequeue(best, now.Add(aiActEvery))
			return
		}
	}
	// щит SRV отбивает попытки ИИ (после перезарядки щита ядра — три подряд):
	// заряд потрачен, ИИ повторяет своим темпом (6 с), иначе попытки раз в
	// 20 с (пересмотр) не обгоняют реген щита +1/30 с и захват не отбивают
	ok := false
	if d.vulnedBy[aiID] {
		ok = w.aiRun("trojan", d.id)
	} else if w.aiRun("vulnscan", d.id) {
		ok = true
		// цепочка vulnscan → trojan: следующий шаг на то же устройство
		a.pending = append(a.pending, aiEvent{dev: d.id, who: best.who, ev: "lost", at: now.Add(aiActEvery), prio: w.aiRank(d)})
		if len(a.pending) > aiQueueCap {
			a.pending = a.pending[len(a.pending)-aiQueueCap:]
		}
	}
	if !ok {
		w.aiRequeue(best, now.Add(aiActEvery))
	}
}

// aiRequeue — вернуть событие в очередь на момент at (ограничение ёмкости то же).
func (w *world) aiRequeue(e aiEvent, at time.Time) {
	a := w.cp.ai
	e.at = at
	a.pending = append(a.pending, e)
	if len(a.pending) > aiQueueCap {
		a.pending = a.pending[len(a.pending)-aiQueueCap:]
	}
}

// aiRun — ИИ запускает программу КАК ИГРОК: тот же handleRun, все проверки.
// Возвращает true, когда программа встала в слот.
func (w *world) aiRun(prog, devID string) bool {
	a := w.cp.ai
	if a == nil || !a.pl.jacked || !a.pl.alive {
		return false
	}
	before := len(a.pl.progs)
	w.handleRun(a.pl, message{"t": "run", "prog": prog, "dev": devID})
	if len(a.pl.progs) <= before {
		return false // отказ: RAM, too_far, firewall — как у игрока
	}
	log.Printf("coop: AI %s %s", prog, devID)
	w.coopEv("ai", map[string]any{"text": "FIREBIRD: " + aiWhat(prog, devID), "dev": devID, "prog": prog})
	return true
}

// aiWhat — подпись действия ИИ для тоста.
func aiWhat(prog, devID string) string {
	name := devID
	switch prog {
	case "vulnscan":
		return "СКАНИРУЕТ " + name
	case "trojan":
		return "ОТБИВАЕТ " + name
	case "antivirus":
		return "ЗАЩИЩАЕТ " + name
	case "firewall":
		return "СТАВИТ FIREWALL " + name
	}
	return prog + " " + name
}

// aiOnTrojanDone — trojan ИИ завершился: вернуть исходное состояние
// контроллера (дверь закрыта, ловушка включена, рубильник выключен).
func (w *world) aiOnTrojanDone(d *device) {
	if d.owner != aiID {
		return
	}
	switch {
	case d.kind == "door":
		if !d.locked {
			d.open = false
		}
	case trapKinds[d.kind]:
		d.open = true
	case d.kind == "breaker":
		d.open = false
	}
}
