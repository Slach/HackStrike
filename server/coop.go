package main

import (
	"log"
	"math"
	"math/rand"
	"strconv"
	"time"
)

// Кооператив «СПУСК» (ГДД §18): состояние на world.cp, тик — комната-
// горутина. Дроиды — записи *player с bot != nil (coop_droid.go), поэтому
// стрельба, ловушки и снапшот арены работают на них без специального кода.
// Здесь: этажи и чекпойнты, волны, реген. Мосты/бездна/извлечение — в
// coop_world.go, ЭМИ/subvert/реле — в coop_hack.go, диалог — в
// coop_dialogue.go.

const (
	coopMatchLen       = 60 * time.Minute
	coopRespawnDelay   = 8 * time.Second
	coopRegenDelay     = 6 * time.Second
	coopRegenDPS       = 8.0 // HP/с
	coopWaveFirst      = 4 * time.Second
	coopWaveGap        = 18 * time.Second // после зачисты волны
	coopWaveMaxWait    = 45 * time.Second // или принудительно после её спавна
	coopEndlessGap     = 25 * time.Second // B10: волны без остановки
	coopSpawnMinDist   = 12.0             // дроид-порт не ближе к игрокам
	coopInteractRadius = 2.6
	coopBotCleanup     = 2 * time.Second // мёртвый дроид лежит, потом удаляется
	coopBotIDBase      = uint64(1) << 40 // не пересекается с id клиентов
)

// coopFloorState — динамика этажа: активирован, шлюз вскрыт, волны.
type coopFloorState struct {
	awake       bool
	open        bool // шлюз вскрыт (хак / код / диалог)
	done        bool // команда уже спустилась глубже
	waves       int
	alive       int // живых враждебных дроидов на этаже
	nextWaveAt  time.Time
	waveSpawnAt time.Time
}

// relayState — реле-ловушка (§18.5): ящик с HP; уничтожен → связанные
// ловушки отключаются навсегда.
type relayState struct {
	id       string
	box      aabb
	floor    int
	hp       int
	dead     bool
	disables []string
}

// pitZone — бездна (§18.2): объём на этаже ниже под проёмами у моста.
type pitZone struct {
	id    string
	box   aabb
	floor int // этаж, где стоит мост (сброс возвращает на его чекпойнт)
}

// bridgeState — выдвижной мост: платформа с двумя положениями.
type bridgeState struct {
	id                  string
	x, z, hx, hz, thick float64
	top, yIn, yOut      float64
	target              float64
	out, moving         bool
	sw                  string
}

// coopState — всё состояние режима; трогает только горутина комнаты.
type coopState struct {
	grids      []*coopGrid
	floors     []coopFloorState
	cur        int // достигнутый этаж (чекпойнт)
	kills      int
	losses     int
	nextBot    uint64
	relays     map[string]*relayState
	pits       []pitZone
	bridges    []bridgeState
	core       vec3
	hasCore    bool
	archive    vec3
	hasArchive bool
	extract    float64
	over       bool
	dlg        *dialogueState
	puzzle     *puzzleState
	regen      map[uint64]float64
	rnd        *rand.Rand
}

// newCoopState — из пропсов карты: реле, бездна, мосты, ядро, архив.
func newCoopState(grids []*coopGrid, m *gameMap) *coopState {
	cp := &coopState{
		grids:  grids,
		floors: make([]coopFloorState, coopFloors),
		relays: map[string]*relayState{},
		regen:  map[uint64]float64{},
		rnd:    rand.New(rand.NewSource(time.Now().UnixNano())),
	}
	for _, p := range m.props {
		switch p.Kind {
		case "relay":
			pos := vec3(p.Pos)
			cp.relays[p.ID] = &relayState{
				id: p.ID, floor: coopFloorOf(pos[1]), hp: relayHP, disables: p.Disables,
				box: aabb{
					min: vec3{pos[0] - 0.35, pos[1] - 0.6, pos[2] - 0.25},
					max: vec3{pos[0] + 0.35, pos[1] + 0.6, pos[2] + 0.25},
				},
			}
		case "pit":
			cp.pits = append(cp.pits, pitZone{
				id: p.ID, floor: coopFloorOf(p.Pos[1]) - 1,
				box: aabb{
					min: vec3{p.Pos[0] - p.Size[0]/2, p.Pos[1] - p.Size[1]/2, p.Pos[2] - p.Size[2]/2},
					max: vec3{p.Pos[0] + p.Size[0]/2, p.Pos[1] + p.Size[1]/2, p.Pos[2] + p.Size[2]/2},
				},
			})
		case "bridge":
			top := coopFloorTop(coopFloorOf(p.Pos[1]))
			cp.bridges = append(cp.bridges, bridgeState{
				id: p.ID, x: p.Pos[0], z: p.Pos[2], hx: p.Size[0] / 2, hz: p.Size[2] / 2, thick: p.Size[1],
				top: top, yIn: top, yOut: top + coopBridgeLift, target: top, sw: p.To,
			})
		case "core":
			cp.core, cp.hasCore = vec3(p.Pos), true
		case "archive":
			cp.archive, cp.hasArchive = vec3(p.Pos), true
		}
	}
	return cp
}

// coopEv — событие режима всем (§18.10): тосты и HUD.
func (w *world) coopEv(ev string, extra map[string]any) {
	m := message{"t": "coop", "ev": ev}
	for k, v := range extra {
		m[k] = v
	}
	w.broadcast(m)
}

// coopDescend — команда впервые ступила на этаж f: чекпойнт, событие.
func (w *world) coopDescend(f int) {
	cp := w.cp
	if f > 0 {
		cp.floors[f-1].done = true
	}
	cp.cur = f
	w.coopEv("floor", map[string]any{"n": f + 1, "label": coopFloorLabel(f), "name": coopFloorSpec[f].name, "obj": coopFloorSpec[f].obj, "story": coopFloorSpec[f].story})
	log.Printf("coop: team reached floor %s (%s)", coopFloorLabel(f), coopFloorSpec[f].name)
}

// coopSpawnPos — точка респауна: чекпойнт последнего достигнутого этажа
// (B1 — пул спавнов карты).
func (w *world) coopSpawnPos() vec3 {
	f := w.cp.cur
	if f == 0 {
		if s := w.m.teamSpawns(0); len(s) > 0 {
			return vec3(s[w.cp.rnd.Intn(len(s))])
		}
	}
	// дальняя от двери клетка кармана прибытия: под сплошным слэбом, вне
	// лестничного марша/шахты этажа выше (тест TestCoopPitAndEnd ловил
	// респаун внутри верхней ступени)
	if f%2 == 0 { // шлюз на юге → прибытие на севере
		return vec3{28.5, coopFloorTop(f), 4.5} // восточный коридор кармана: запад занят лестницей
	}
	return vec3{28.5, coopFloorTop(f), 46.5}
}

// coopArrivalCell — клетка прибытия этажа (начало BFS связности).
func coopArrivalCell(f int) coopCellIdx {
	if f%2 == 0 {
		return coopCellIdx{8, 5}
	}
	return coopCellIdx{8, 11}
}

// coopCellOf — клетка сетки этажа по позиции ног.
func coopCellOf(p vec3) coopCellIdx {
	return coopCellIdx{int(p[0] / coopCell), int(p[2] / coopCell)}
}

// coopTick — порядок: бездна → игроки (этаж, реген) → волны → дроиды →
// шлюзы → мосты → извлечение → уборка мёртвых дроидов.
func (w *world) coopTick() {
	cp := w.cp
	now := w.now()
	if cp.over {
		return
	}
	// бездна — до учёта этажей: упавший с моста «ступил» на этаж ниже, но
	// это сброс, а не достижение — чекпойнт не сдвигается
	w.coopPitTick()
	for _, pl := range w.players {
		if pl.bot != nil || !pl.alive {
			continue
		}
		f := coopFloorOf(pl.pos[1])
		if f > cp.cur {
			w.coopDescend(f)
		}
		if !cp.floors[f].awake {
			cp.floors[f].awake = true
			cp.floors[f].nextWaveAt = now.Add(coopWaveFirst)
		}
		// реген вне боя (§18.1)
		if now.Sub(pl.hurtAt) >= coopRegenDelay && pl.hp < classes[pl.cls].hp {
			debt := cp.regen[pl.id] + coopRegenDPS*tickDT
			if whole := int(debt); whole > 0 {
				debt -= float64(whole)
				pl.hp = int(math.Min(float64(classes[pl.cls].hp), float64(pl.hp+whole)))
			}
			cp.regen[pl.id] = debt
		}
	}
	w.coopWaveTick(now)
	for _, pl := range w.players {
		if pl.bot != nil && pl.alive {
			w.droidTick(pl, now)
		}
	}
	// шлюз считается вскрытым, когда створка открыта — любым из трёх путей
	for f := 0; f < coopFloors-1; f++ {
		if d := w.cyber.devices["exit"+strconv.Itoa(f)]; d != nil && d.open && !cp.floors[f].open {
			cp.floors[f].open = true
			w.coopEv("exit", map[string]any{"n": f + 1})
		}
	}
	w.coopBridgeTick()
	w.coopExtractTick()
	for id, pl := range w.players {
		if pl.bot != nil && !pl.alive && now.Sub(pl.bot.deadAt) > coopBotCleanup {
			delete(w.players, id)
		}
	}
	w.scores = [2]int{cp.kills, cp.losses}
}

// coopWaveTick — волны по этажам (§18.3): размер по числу игроков; волны
// НЕ КОНЧАЮТСЯ, пока команда на этаже (ревью владельца: «где волны?»),
// следующая — после зачисты или принудительно; потолок живых — три волны.
func (w *world) coopWaveTick(now time.Time) {
	cp := w.cp
	alive := make([]int, coopFloors)
	humans := 0
	for _, pl := range w.players {
		if pl.bot != nil {
			if pl.alive && pl.team == 1 {
				alive[coopFloorOf(pl.pos[1])]++
			}
			continue
		}
		humans++
	}
	for f := range cp.floors {
		cp.floors[f].alive = alive[f]
		fl := &cp.floors[f]
		if !fl.awake || fl.done {
			continue
		}
		spec := &coopFloorSpec[f]
		if now.Before(fl.nextWaveAt) {
			continue
		}
		if fl.alive >= coopWaveCap(spec.wave, humans) {
			fl.nextWaveAt = now.Add(coopWaveGap) // этаж насыщен — следующая позже
			continue
		}
		if fl.waves > 0 && fl.alive > 0 && now.Sub(fl.waveSpawnAt) < coopWaveMaxWait && spec.waves > 0 {
			continue // ждём зачисты (или 45 с)
		}
		n := w.spawnWave(f, humans)
		fl.waves++
		fl.waveSpawnAt = now
		fl.nextWaveAt = now.Add(coopWaveGap)
		if spec.waves == 0 {
			fl.nextWaveAt = now.Add(coopEndlessGap)
		}
		w.coopEv("wave", map[string]any{"n": fl.waves, "floor": f + 1, "left": n})
	}
}

// coopSnap — срез режима в снапшоте (§18.10).
func (w *world) coopSnap() message {
	cp := w.cp
	fl := &cp.floors[cp.cur]
	return message{
		"floor":   cp.cur + 1,
		"wave":    fl.waves,
		"left":    fl.alive,
		"exit":    fl.open,
		"kills":   cp.kills,
		"losses":  cp.losses,
		"extract": math.Round(cp.extract*100) / 100,
	}
}
