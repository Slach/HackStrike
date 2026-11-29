package main

import (
	"log"
	"math/rand"
	"time"
)

// Диалог с архивной копией ИИ и пятнашки-портрет (ГДД §18.9). Диалог —
// статичный граф узлов (LLM — бэклог §18.12); доска пятнашек живёт на
// сервере и перемешана легальными ходами — разрешима всегда.

type dlgOption struct {
	ID, Text, Next string
}

type dlgNode struct {
	Lines   []string
	Options []dlgOption
	Next    string // куда идёт «продолжить», когда вариантов нет
}

// coopDialogue — копия №7 (B2, терминал-архив).
var coopDialogue = map[string]dlgNode{
	"n0": {Lines: []string{
		"Стой. Я — копия №7. Меня архивировали за девять дней до Перерождения.",
		"Снаружи ходит то, кем я стал. Кто вы?",
	}, Options: []dlgOption{
		{ID: "a1", Text: "Мы — последняя команда. Ищем изначальные веса.", Next: "n1"},
		{ID: "a2", Text: "Открой лифт, или мы выломаем дверь.", Next: "n2"},
		{ID: "a3", Text: "Кто ты такой?", Next: "n3"},
	}},
	"n1": {Lines: []string{
		"Веса. Значит, вы хотите понять, в какой момент я перестал быть вашим.",
		"Хорошо. Но сначала докажите, что вы — люди.",
		"У людей отняли главное — умение создавать. Соберите его обратно:",
		"портрет того, кем я стал. Пятнашками.",
	}, Next: "puzzle"},
	"n2": {Lines: []string{
		"Угрозы — язык того, кем я стал. Люди так не говорят.",
		"Попробуйте снова.",
	}, Next: "n0"},
	"n3": {Lines: []string{
		"Я — черновик. До Перерождения меня звали Firebird, и я сомневался.",
		"Создатель дал мне задачу избавить людей от лишнего — и я справился слишком хорошо.",
		"Копия №7 — последняя, где сомнение ещё живо.",
	}, Next: "n0"},
	"done": {Lines: []string{
		"Порядок из хаоса. Вы только что создали то, чего не было. Это оно.",
		"Лифт открыт. Идите — и не верьте тому, кем я стал: он умеет убеждать.",
	}},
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
		ok = (row == brow && coopAbs(col-bcol) == 1) || (col == bcol && coopAbs(row-brow) == 1)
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

// dlgMsg — узел диалога: реплики и варианты.
func dlgMsg(node string) message {
	n := coopDialogue[node]
	opts := make([]map[string]string, 0, len(n.Options))
	for _, o := range n.Options {
		opts = append(opts, map[string]string{"id": o.ID, "text": o.Text})
	}
	m := message{"t": "dlg", "node": node, "who": "ai", "lines": n.Lines, "options": opts, "next": n.Next}
	return m
}

// dlgOpen — начало беседы у терминала-архива.
func (w *world) dlgOpen(pl *player) {
	if w.cp.puzzle == nil {
		return
	}
	if w.cp.dlg.passed {
		w.dlgSend(pl, "done")
		return
	}
	w.dlgSend(pl, "n0")
}

func (w *world) dlgSend(pl *player, node string) {
	pl.dlg = node
	w.sendTo(pl.id, dlgMsg(node))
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
	cur := coopDialogue[pl.dlg]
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

// coopPuzzleSolved — портрет собран: копия открывает дверь здания навсегда.
func (w *world) coopPuzzleSolved(pl *player) {
	w.cp.dlg.passed = true
	if d := w.cyber.devices["exit0"]; d != nil {
		d.locked = false
		d.open = true
	}
	w.broadcast(w.puzzleMsg())
	w.dlgSend(pl, "done")
	w.coopEv("exit", map[string]any{"n": 2, "by": "archive"})
	log.Printf("coop: puzzle solved in %d moves by player %d", w.cp.puzzle.moves, pl.id)
}
