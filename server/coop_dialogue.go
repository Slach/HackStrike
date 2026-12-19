package main

import (
	"log"
	"math/rand"
	"time"
)

// Диалог с архивной копией ИИ и пятнашки-портрет (ГДД §18.3). Диалог —
// статичный граф узлов из файла уровня (LLM — бэклог §18.14); доска
// пятнашек живёт на сервере и перемешана легальными ходами — разрешима
// всегда.

// Узлы и варианты диалога — данные файла уровня (ГДД §18.2–18.3:
// блок dialogue в map/firebird_ai.json), копия №7 у двери Архива.
type dlgOption struct {
	ID   string `json:"id"`
	Text string `json:"text"`
	Next string `json:"next"`
}

type dlgNode struct {
	Lines   []string    `json:"lines"`
	Options []dlgOption `json:"options"`
	Next    string      `json:"next"` // куда идёт «продолжить», когда вариантов нет
}

// dialogueState — состояние беседы команды (пройден ли тест копии).
type dialogueState struct {
	passed bool
}

func newDialogueState() *dialogueState { return &dialogueState{} }

const (
	// puzzleSize — 3×3 (ревью владельца: 4×4 «кривая, неиграбельная, слишком
	// долго»): 8 тайлов решаются за ~20–30 ходов, портрет остаётся читаемым
	// (тайл — 8×8 пикселя общей картинки 24×24).
	puzzleSize = 3
	dlgRate    = 150 * time.Millisecond // анти-флуд реплик
	puzzleRate = 80 * time.Millisecond  // анти-флуд ходов
)

// puzzleState — доска 4×4: tiles[i] — номер тайла в клетке i (0 — пустая).
type puzzleState struct {
	tiles  [puzzleSize * puzzleSize]int
	blank  int
	moves  int
	solved bool
}

func (p *puzzleState) isSolved() bool {
	for i, t := range p.tiles {
		if t != (i+1)%len(p.tiles) {
			return false
		}
	}
	return true
}

// move — сдвинуть тайл idx в пустую клетку; false — ход не по правилам.
func (p *puzzleState) move(idx int) bool {
	b := p.blank
	ok := idx >= 0 && idx < len(p.tiles) && idx != b
	if ok {
		row, col := idx/puzzleSize, idx%puzzleSize
		brow, bcol := b/puzzleSize, b%puzzleSize
		ok = (row == brow && absInt(col-bcol) == 1) || (col == bcol && absInt(row-brow) == 1)
	}
	if !ok {
		return false
	}
	p.tiles[b], p.tiles[idx], p.blank = p.tiles[idx], 0, idx
	return true
}

// newPuzzleState — решённая доска, перемешанная 120 легальными ходами.
func newPuzzleState(r *rand.Rand) *puzzleState {
	p := &puzzleState{}
	for i := range p.tiles {
		p.tiles[i] = (i + 1) % len(p.tiles)
	}
	p.blank = len(p.tiles) - 1
	for i := 0; i < 60; i++ {
		b := p.blank
		var opts []int
		if b%puzzleSize > 0 {
			opts = append(opts, b-1)
		}
		if b%puzzleSize < puzzleSize-1 {
			opts = append(opts, b+1)
		}
		if b/puzzleSize > 0 {
			opts = append(opts, b-puzzleSize)
		}
		if b/puzzleSize < puzzleSize-1 {
			opts = append(opts, b+puzzleSize)
		}
		p.move(opts[r.Intn(len(opts))])
	}
	if p.isSolved() {
		p.move(p.blank - 1) // практически невозможно, но разрешимость важнее случайности
	}
	p.moves = 0
	return p
}

// puzzleMsg — состояние доски на клиенте (§18.10).
func (w *world) puzzleMsg() message {
	p := w.cp.puzzle
	tiles := make([]int, len(p.tiles))
	copy(tiles, p.tiles[:])
	return message{"t": "puzzle", "size": puzzleSize, "tiles": tiles, "solved": p.solved, "moves": p.moves}
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

// dlgMsg — узел диалога: реплики и варианты (узлы — из файла уровня).
func (w *world) dlgMsg(node string) message {
	n := w.m.Dialogue[node]
	opts := make([]map[string]string, 0, len(n.Options))
	for _, o := range n.Options {
		opts = append(opts, map[string]string{"id": o.ID, "text": o.Text})
	}
	m := message{"t": "dlg", "node": node, "who": "ai", "lines": n.Lines, "options": opts, "next": n.Next}
	return m
}

// dlgOpen — начало беседы у терминала-архива. Доску уже начали (есть
// ходы): вернулся после закрытия — сразу к ней, без повтора реплик.
func (w *world) dlgOpen(pl *player) {
	if w.cp.puzzle == nil {
		return
	}
	switch {
	case w.cp.dlg.passed:
		w.dlgSend(pl, "done")
	case w.cp.puzzle.moves > 0:
		w.dlgSend(pl, "puzzle")
	default:
		w.dlgSend(pl, "n0")
	}
}

func (w *world) dlgSend(pl *player, node string) {
	pl.dlg = node
	w.sendTo(pl.id, w.dlgMsg(node))
	if node == "puzzle" {
		w.sendTo(pl.id, w.puzzleMsg())
	}
}

// dlgClose — конец беседы (закрыл, отошёл, умер, джек-ин).
func (w *world) dlgClose(pl *player) {
	if pl.dlg == "" {
		return
	}
	pl.dlg = ""
	w.sendTo(pl.id, message{"t": "dlg", "node": "close"})
}

// handleDlg — выбор реплики / «продолжить» / закрыть.
func (w *world) handleDlg(pl *player, msg message) {
	if pl.dlg == "" || !pl.alive {
		return
	}
	if num(msg, "close") != 0 {
		w.dlgClose(pl)
		return
	}
	if w.now().Before(pl.dlgAt) {
		return // флуд
	}
	pl.dlgAt = w.now().Add(dlgRate)
	pick := str(msg, "pick")
	cur := w.m.Dialogue[pl.dlg]
	next := ""
	switch pick {
	case "__go":
		next = cur.Next
	case "":
	default:
		for _, o := range cur.Options {
			if o.ID == pick {
				next = o.Next
			}
		}
	}
	if next == "" {
		w.dlgClose(pl)
		return
	}
	w.dlgSend(pl, next)
}

// handlePuzzle — ход в пятнашках: только у терминала с открытым
// диалогом, только сосед пустой клетки.
func (w *world) handlePuzzle(pl *player, msg message) {
	p := w.cp.puzzle
	if p == nil || p.solved || pl.dlg != "puzzle" || !pl.alive {
		return
	}
	if w.now().Before(pl.puzzleAt) {
		return // флуд
	}
	pl.puzzleAt = w.now().Add(puzzleRate)
	if !p.move(int(num(msg, "move"))) {
		w.sendTo(pl.id, w.puzzleMsg()) // нелегальный ход — состояние без изменений
		return
	}
	p.moves++
	if p.isSolved() {
		p.solved = true
		w.coopPuzzleSolved(pl)
		return
	}
	w.broadcast(w.puzzleMsg())
}

// coopPuzzleSolved — портрет собран: копия открывает вход 1 навсегда.
func (w *world) coopPuzzleSolved(pl *player) {
	w.cp.dlg.passed = true
	if d := w.cyber.devices[w.cp.holdDoor]; d != nil {
		d.locked = false
		d.open = true
	}
	w.broadcast(w.puzzleMsg())
	w.dlgSend(pl, "done")
	w.coopEv("exit", map[string]any{"by": "archive", "text": "ДВЕРЬ АРХИВА ОТКРЫТА"})
	log.Printf("coop: puzzle solved in %d moves by player %d", w.cp.puzzle.moves, pl.id)
}
