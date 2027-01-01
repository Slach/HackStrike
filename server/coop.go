package main

import (
	"log"
	"math"
	"math/rand"
	"time"
)

// Кооператив «СПУСК» (ГДД §18): состояние на world.cp, тик — комната-
// горутина. Всё, что можно, читается из файла уровня (map/firebird_ai.json):
// этажи, чекпойнты, безопасные зоны, волны, записки, диалог. Дроиды —
// записи *player с bot != nil (coop_droid.go), поэтому стрельба, ловушки и
// снапшот арены работают на них без специального кода. Здесь: этажи и
// чекпойнты, волны, реген, коды и записки. Мосты/бездна — в coop_world.go,
// ЭМИ/rootkit/реле — в coop_hack.go, диалог — в coop_dialogue.go.

const (
	coopMatchLen       = 60 * time.Minute
	coopRespawnDelay   = 8 * time.Second
	coopRegenDelay     = 6 * time.Second // пауза без урона перед регеном; скорость — в diffProfile.regen (§18.1)
	coopWaveFirst      = 4 * time.Second
	coopWaveGap        = 25 * time.Second // после зачисты волны (реген тяжёлого — 25 с, §18.7)
	coopWaveMaxWait    = 45 * time.Second // или принудительно после её спавна
	coopWaveEndlessGap = 25 * time.Second // ядро: волны без остановки
	coopSpawnMinDist   = 12.0             // дроид-порт не ближе к игрокам
	coopInteractRadius = 2.6
	// coopBreakerCallRadius — в этих пределах промах мимо рубильника отвечает
	// «подойди ближе», а не молчит (§18.7)
	coopBreakerCallRadius = 8.0
	coopBotCleanup        = 2 * time.Second // мёртвый дроид лежит, потом удаляется
	coopBotIDBase         = uint64(1) << 40 // не пересекается с id клиентов
	coopShaftGroup        = "shaft"         // группа кода шахты лифта (§18.6)
)

// coopFloorState — динамика этажа: активирован, шлюз вскрыт, волны.
type empField struct {
	dev   *device
	until time.Time
}

type coopFloorState struct {
	awake       bool
	open        bool // шлюз этого этажа (дверь клетки) вскрыт
	waves       int
	rush        bool // тревога требует волну сверх бюджета (следующий тик)
	alive       int  // живых враждебных дроидов на этаже
	nextWaveAt  time.Time
	waveSpawnAt time.Time
}

// relayState — реле-ловушка (§18.8): ящик с HP; уничтожен → связанные
// устройства отключаются навсегда (дверь под реле — открывается).
type relayState struct {
	id       string
	box      aabb
	floor    int
	hp       int
	dead     bool
	disables []string
	gives    string // §18.6: группа кода шлюза, которую открывает реле
}

// pitZone — бездна (§18.9): объём на этаже ниже под проёмами у моста.
type pitZone struct {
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

// noteState — записка (§18.6): физический источник кода; любой класс,
// space в радиусе.
type noteState struct {
	id    string
	pos   vec3
	gives string
	part  []int // разряды кода лифта (0..5), которые открывает записка
	text  string
}

// coopState — всё состояние режима; трогает только горутина комнаты.
type coopState struct {
	nav *walkGrid
	// routesLeft — поиски пути, разрешённые в текущем тике (сбрасывает
	// coopTick): хор дроидов с одним расписанием не съедает тик.
	routesLeft int
	// empFields — активные ЭМИ-поля (§18.6): дроиды, входящие в радиус,
	// оглушены до конца поля
	empFields []empField
	floors    []coopFloorState
	cur       int // достигнутый этаж (чекпойнт); глубина = индекс в m.Floors
	kills     int
	losses    int
	nextBot   uint64

	relays map[string]*relayState
	// hotspot — точка тревоги по этажам (§18.7); lockedUntil / armedUntil —
	// двери, закрытые тревогой, и ловушки, включённые ею (до когда)
	hotspot     map[int]alarmSpot
	lockedUntil map[string]time.Time
	armedUntil  map[string]time.Time
	floodDebt   map[uint64]float64 // §18.8: накопленный урон утопления
	pits        []pitZone
	bridges     []bridgeState
	traps       []trap               // ловушки (§18.8), порядок — порядок пропсов карты
	ai          *aiState             // ИИ-защитник Firebird (§18.10)
	heist       heistState           // кибер-хайст весов (§18.11)
	navDoors    map[navKey][]*device // клетки дверей: узлы сетки под закрытой створкой дроидам закрыты
	// stairSafe[f][i] — safe-прямоугольник этажа f накрывает лестницу
	// (лестничная клетка): преследователям (§18.11) его можно пересекать,
	// иначе 0↔1 и −1↔0 им непроходимы (§18.4).
	stairSafe [][]bool

	archives   []vec3
	holdDoor   string            // дверь, которую держит копия №7 до пятнашек
	breakers   []string          // рубильники питания (§18.4): матч начинают выключенными
	breakGives map[string]string // §18.6: рубильник → группа кода шлюза, который он открывает
	// powerIDs — рубильники, чьё питание что-то требует (needs): шахта лифта.
	// Рубильник шлюза (gives) питание не питает — в проверку не входит.
	powerIDs []string
	notes    []*noteState
	// codes — коды замков на матч (§18.6): группа → цифры; known — что
	// команда уже узнала (записка, дроид, верный ввод); shaftParts —
	// известные пары разрядов кода лифта.
	codes      map[string]string
	known      map[string]bool
	shaftParts int // битовая маска: разряды 1–2 = 1, 3–4 = 2, 5–6 = 4
	// groups — группа кода дверей этажа (по индексу этажа): ею открывают
	// шлюз, ведущий на этот этаж.
	groups map[int]string

	over   bool
	dlg    *dialogueState
	puzzle *puzzleState
	regen  map[uint64]float64
	rnd    *rand.Rand
}

// newCoopState — из пропсов и этажей карты: реле, бездна, мосты, ядро,
// архив, записки, группы кодов. Навигационная сетка — из коллайдеров
// (buildCyber уже сложил корпуса устройств в m.deviceBoxes).
func newCoopState(m *gameMap) *coopState {
	cp := &coopState{
		nav:         buildWalkGrid(m),
		traps:       newTraps(m),
		floors:      make([]coopFloorState, len(m.Floors)),
		stairSafe:   stairSafeRects(m),
		relays:      map[string]*relayState{},
		hotspot:     map[int]alarmSpot{},
		lockedUntil: map[string]time.Time{},
		armedUntil:  map[string]time.Time{},
		floodDebt:   map[uint64]float64{},
		notes:       nil,
		codes:       map[string]string{},
		known:       map[string]bool{},
		breakGives:  map[string]string{},
		powerIDs:    nil,
		groups:      map[int]string{},
		regen:       map[uint64]float64{},
		rnd:         rand.New(rand.NewSource(time.Now().UnixNano())),
	}
	for _, p := range m.props {
		switch p.Kind {
		case "relay":
			pos := vec3(p.Pos)
			cp.relays[p.ID] = &relayState{
				id: p.ID, floor: coopFloorIndex(m, pos[1]), hp: relayHP, disables: p.Disables, gives: p.Gives,
				box: aabb{
					min: vec3{pos[0] - 0.35, pos[1] - 0.6, pos[2] - 0.25},
					max: vec3{pos[0] + 0.35, pos[1] + 0.6, pos[2] + 0.25},
				},
			}
		case "pit":
			cp.pits = append(cp.pits, pitZone{
				floor: coopFloorIndex(m, p.Pos[1]) - 1,
				box: aabb{
					min: vec3{p.Pos[0] - p.Size[0]/2, p.Pos[1] - p.Size[1]/2, p.Pos[2] - p.Size[2]/2},
					max: vec3{p.Pos[0] + p.Size[0]/2, p.Pos[1] + p.Size[1]/2, p.Pos[2] + p.Size[2]/2},
				},
			})
		case "bridge":
			cp.bridges = append(cp.bridges, bridgeState{
				id: p.ID, x: p.Pos[0], z: p.Pos[2], hx: p.Size[0] / 2, hz: p.Size[2] / 2, thick: p.Size[1],
				top: p.Pos[1], yIn: p.Pos[1], yOut: p.Pos[1] + coopBridgeLift, target: p.Pos[1], sw: p.To,
			})
		case "tape":
			cp.heist.tapeOn = true
			cp.heist.tapeHome, cp.heist.tapeAt = vec3(p.Pos), vec3(p.Pos)
		case "extract":
			cp.heist.zone, cp.heist.hasZone = aabb{
				min: vec3{p.Pos[0] - p.Size[0]/2, p.Pos[1] - 0.5, p.Pos[2] - p.Size[2]/2},
				max: vec3{p.Pos[0] + p.Size[0]/2, p.Pos[1] + 2.6, p.Pos[2] + p.Size[2]/2},
			}, true
		case "archive":
			cp.archives = append(cp.archives, vec3(p.Pos))
			if p.Holds != "" {
				cp.holdDoor = p.Holds
			}
		case "breaker":
			cp.breakers = append(cp.breakers, p.ID)
			if p.Gives != "" {
				cp.breakGives[p.ID] = p.Gives
			}
		case "note":
			cp.notes = append(cp.notes, &noteState{
				id: p.ID, pos: vec3(p.Pos),
				gives: p.Gives, part: p.Part, text: p.Text,
			})
		case "door", "lift":
			if p.Kind == "door" && p.CodeLen > 0 {
				cp.groups[coopFloorIndex(m, p.Pos[1])] = codeGroupOf(p)
			}
			if p.Needs != "" {
				cp.powerIDs = append(cp.powerIDs, p.Needs)
			}
		}
	}
	return cp
}

// codeGroupOf — группа кода двери: своя или id (для уникальных замков).
func codeGroupOf(p mapProp) string {
	if p.CodeGroup != "" {
		return p.CodeGroup
	}
	return p.ID
}

// coopFloorIndex — индекс этажа по высоте ног: последний в списке (сверху
// вниз) чей пол не выше. Границу берём на 5 см выше пола: стоящий на полу
// принадлежит своему этажу даже с погрешностью float.
func coopFloorIndex(m *gameMap, y float64) int {
	last := 0
	for i := range m.Floors {
		if m.Floors[i].Y <= y+0.05 {
			return i
		}
	}
	return last
}

func (w *world) coopFloorOf(y float64) int { return coopFloorIndex(w.m, y) }

// coopEv — событие режима всем (§18.12): тосты и HUD.
func (w *world) coopEv(ev string, extra map[string]any) {
	m := message{"t": "coop", "ev": ev}
	for k, v := range extra {
		m[k] = v
	}
	w.broadcast(m)
}

// coopDescend — команда впервые ступила на этаж f (глубже прежнего):
// чекпойнт, событие с данными этажа из файла уровня.
func (w *world) coopDescend(f int) {
	cp := w.cp
	cp.cur = f
	fl := &w.m.Floors[f]
	w.coopEv("floor", map[string]any{"n": fl.N, "label": fl.Label, "name": fl.Name, "obj": fl.Obj, "story": fl.Story})
	log.Printf("coop: team reached floor %s (%s)", fl.Label, fl.Name)
	analyticsEvent("coop_floor", roomName(w), w.matchID(), w.hostOfRoom(), map[string]any{
		"floor": fl.Label, "name": fl.Name,
		"elapsed": int(w.now().Sub(w.matchStart).Seconds()),
	})
}

// coopSpawnPos — точка респауна: чекпойнт последнего достигнутого этажа
// (spawn из файла уровня).
func (w *world) coopSpawnPos() vec3 {
	f := w.cp.cur
	if s := w.m.Floors[f].Spawn; len(s) > 0 {
		return vec3(s[w.cp.rnd.Intn(len(s))])
	}
	return vec3{30, 0, 70}
}

// coopInSafe — точка в безопасной зоне этажа (дроиды туда не заходят).
func (w *world) coopInSafe(f int, x, z float64) bool {
	if f < 0 || f >= len(w.m.Floors) {
		return true
	}
	for _, r := range w.m.Floors[f].Safe {
		if x >= r[0] && x <= r[2] && z >= r[1] && z <= r[3] {
			return true
		}
	}
	return false
}

// stairSafeRects — какие safe-прямоугольники этажей накрывают лестницы
// (лестничные клетки): совпадение по XZ-проекции с коллайдерами kind:"stair".
// Лестницы стоят в углах и с убежищами/карманами спавна не пересекаются —
// это именно площадки и пролёты, единственные связки этажей (§18.4).
func stairSafeRects(m *gameMap) [][]bool {
	out := make([][]bool, len(m.Floors))
	for f, fl := range m.Floors {
		out[f] = make([]bool, len(fl.Safe))
		for i, r := range fl.Safe {
			for _, c := range m.Colliders {
				if c.Kind != "stair" {
					continue
				}
				if c.Min[0] <= r[2] && c.Max[0] >= r[0] && c.Min[2] <= r[3] && c.Max[2] >= r[1] {
					out[f][i] = true
					break
				}
			}
		}
	}
	return out
}

// coopInStairSafe — точка внутри safe-прямоугольника лестничной клетки:
// его преследователь может пересекать на любом этаже, включая 0 и 1.
func (w *world) coopInStairSafe(f int, x, z float64) bool {
	if f < 0 || f >= len(w.m.Floors) || f >= len(w.cp.stairSafe) {
		return false
	}
	for i, r := range w.m.Floors[f].Safe {
		if i < len(w.cp.stairSafe[f]) && w.cp.stairSafe[f][i] &&
			x >= r[0] && x <= r[2] && z >= r[1] && z <= r[3] {
			return true
		}
	}
	return false
}

// droidAllow — фильтр узлов навигации для дроида этажа f: только свой этаж
// и вне безопасных зон (§18.7).
func (w *world) droidAllow(f int) navAllow {
	return func(n navPt) bool {
		fi := w.coopFloorOf(n.y())
		return fi == f && !w.coopInSafe(fi, n.x(), n.z()) && w.navDoorPassable(n)
	}
}

// navDoorPassable — узел не накрыт закрытой дверью: двери — динамические
// коллайдеры, в статической сетке их нет, и маршрут иначе ведёт сквозь
// запертый шлюз (дроида толкает в створку). Индекс клеток — по коробке
// двери с запасом на корпус.
func (w *world) navDoorPassable(n navPt) bool {
	for _, d := range w.cp.navDoors[navKey{n.ix, n.iz}] {
		if !d.open {
			return false
		}
	}
	return true
}

// navDoorIndex — однократно: какие двери какие клетки сетки накрывают.
func (w *world) navDoorIndex() {
	if w.cp.navDoors != nil {
		return
	}
	w.cp.navDoors = map[navKey][]*device{}
	for _, d := range w.cyber.doors {
		k0 := w.cp.nav.key(d.box.min[0]-playerHalf, d.box.min[2]-playerHalf)
		k1 := w.cp.nav.key(d.box.max[0]+playerHalf, d.box.max[2]+playerHalf)
		for ix := k0.ix; ix <= k1.ix; ix++ {
			for iz := k0.iz; iz <= k1.iz; iz++ {
				k := navKey{ix, iz}
				w.cp.navDoors[k] = append(w.cp.navDoors[k], d)
			}
		}
	}
}

// coopTick — порядок: бездна → игроки (этаж, реген) → волны → дроиды →
// шлюзы → мосты → уборка мёртвых дроидов.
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
		f := w.coopFloorOf(pl.pos[1])
		if f > cp.cur {
			w.coopDescend(f)
		}
		if !cp.floors[f].awake {
			cp.floors[f].awake = true
			cp.floors[f].nextWaveAt = now.Add(coopWaveFirst)
		}
		// реген вне боя (§18.1)
		if now.Sub(pl.hurtAt) >= coopRegenDelay && pl.hp < classes[pl.cls].hp {
			debt := cp.regen[pl.id] + w.regenDPS()*tickDT
			if whole := int(debt); whole > 0 {
				debt -= float64(whole)
				pl.hp = int(math.Min(float64(classes[pl.cls].hp), float64(pl.hp+whole)))
			}
			cp.regen[pl.id] = debt
		}
	}
	w.coopPassTick() // §18.6: убитый носитель пропуска — код команды
	w.coopWaveTick(now)
	w.aiTick(now)
	cp.routesLeft = coopRoutesPerTick
	for _, pl := range w.players {
		if pl.bot != nil && pl.alive {
			w.droidTick(pl, now)
		}
	}
	// код шахты известен (три обрывка или взлом) — калитка шахты отпирается
	// и открывается: иначе команда с кодом, но без ввода (собрала обрывки на
	// глубине) не могла бы войти в кабину
	if cp.known[coopShaftGroup] {
		for id, d := range w.cyber.devices {
			if d.kind == "door" && d.codeGroup == coopShaftGroup && (d.locked || !d.open) {
				d.locked = false
				d.open = true
				log.Printf("coop: shaft gate %s open (code known)", id)
			}
		}
	}
	// мосты и ловушки пишут динамические коллайдеры (после liftTick,
	// который пишет m.dynamic целиком) — до снапшота
	w.coopBridgeTick()
	w.trapTick()
	w.alarmTick()
	w.coopHeistTick(now)
	// шлюз этажа считается вскрытым, когда створка открыта — любым путём
	for id, d := range w.cyber.devices {
		if d.kind != "door" || !d.open || d.locked || d.codeLen == 0 {
			continue
		}
		f := w.coopFloorOf(d.pos[1])
		if f < len(cp.floors) && !cp.floors[f].open {
			cp.floors[f].open = true
			w.coopEv("exit", map[string]any{"n": w.m.Floors[f].N, "label": w.m.Floors[f].Label, "dev": id})
		}
	}
	for id, pl := range w.players {
		if pl.bot != nil && !pl.alive && now.Sub(pl.bot.deadAt) > coopBotCleanup {
			delete(w.players, id)
		}
	}
	w.scores = [2]int{cp.kills, cp.losses}
}

// coopWaveTick — волны по этажам (§18.7): размер по числу игроков; на этаже
// coopWaveBudget волн, дальше этаж затихает (ред. 2026-12-31, плейтест: «они
// набегают и набегают … скучно»; до этого волны не кончались, пока команда
// на этаже). Тревога (rush) и нужный носитель пропуска дают волну сверх
// бюджета. У ядра (последний этаж) — без остановки.
func (w *world) coopWaveTick(now time.Time) {
	cp := w.cp
	alive := make([]int, len(w.m.Floors))
	humans := 0
	for _, pl := range w.players {
		if pl.bot != nil {
			// патрульные (с маршрутом) в потолок волн не входят: иначе три
			// патрульных на этаже останавливают волны (§18.7)
			if pl.alive && pl.team == 1 && len(pl.bot.patrol) == 0 && !pl.bot.aiDefender && !pl.bot.chaser {
				alive[w.coopFloorOf(pl.pos[1])]++
			}
			continue
		}
		humans++
	}
	for f := range cp.floors {
		cp.floors[f].alive = alive[f]
		fl := &cp.floors[f]
		if !fl.awake {
			continue
		}
		spec := &w.m.Floors[f].Wave
		if now.Before(fl.nextWaveAt) {
			continue
		}
		last := f == len(w.m.Floors)-1
		if fl.alive >= w.waveCap(spec.Base, humans) {
			fl.nextWaveAt = now.Add(w.waveGap()) // этаж насыщен — следующая позже
			continue
		}
		if !last && fl.alive > 0 && now.Sub(fl.waveSpawnAt) < coopWaveMaxWait {
			continue // ждём зачисты (или 45 с)
		}
		if !last && fl.waves >= w.waveBudget() && !fl.rush && !w.coopPassNeeded(f) {
			// бюджет волн этажа выбран: спокойствие до тревоги
			fl.nextWaveAt = time.Time{}
			continue
		}
		fl.rush = false
		n := w.spawnWave(f, humans)
		fl.waves++
		fl.waveSpawnAt = now
		fl.nextWaveAt = now.Add(w.waveGap())
		if last {
			fl.nextWaveAt = now.Add(coopWaveEndlessGap)
		}
		w.coopEv("wave", map[string]any{"n": fl.waves, "floor": w.m.Floors[f].N, "left": n, "total": w.waveBudget(), "rush": last})
	}
}

// coopWaveTotal — бюджет волн этажа для HUD («волна 2/3»); у ядра — 0.
func (w *world) coopWaveTotal(f int) int {
	if f == len(w.m.Floors)-1 {
		return 0
	}
	return w.waveBudget()
}

// coopWaveBudget — сколько волн приходит на этаж, пока команда на нём (кроме
// ядра), на «обычном»; текущее значение комнаты — w.waveBudget() (сложность,
// roomcfg.go). Вдвоём на −1 это 3 волны по 2 дроида; тревога лазера или ИИ
// (coopAlarm с rush) приносит дополнительную.
const coopWaveBudget = 3

// coopNextFloor — индекс этажа, на который ведёт шлюз с этажа f: этажом
// ниже; для 1-го и 0-го это один и тот же шлюз −1 (между ними лестницы
// свободны). -1 — ниже ехать некуда.
func (w *world) coopNextFloor(f int) int {
	next := f + 1
	if next < 2 {
		next = 2 // первый шлюз — на −1
	}
	if next >= len(w.m.Floors) {
		return -1
	}
	return next
}

// coopStartFloor — индекс этажа, где команда начинает: этаж 0 (улица).
func (w *world) coopStartFloor() int {
	for i := range w.m.Floors {
		if w.m.Floors[i].N == 0 {
			return i
		}
	}
	return 0
}

// coopNextGroup — группа кода шлюза, ведущего с этажа f вниз.
func (w *world) coopNextGroup(f int) string {
	if n := w.coopNextFloor(f); n >= 0 {
		return w.cp.groups[n]
	}
	return ""
}

// coopReveal — команда узнала код группы (записка, дроид, верный ввод):
// событие secret и флаг для срезов; false — кода нет или он уже известен.
func (w *world) coopReveal(group string, title string) bool {
	cp := w.cp
	code, ok := cp.codes[group]
	if !ok {
		return false
	}
	cp.known[group] = true
	text := title + ": " + code
	w.coopEv("secret", map[string]any{"text": text, "code": code, "gives": group, "floor": w.m.Floors[cp.cur].N})
	return true
}

// coopRevealShaft — команда узнала пару разрядов кода лифта.
func (w *world) coopRevealShaft(part int, title string) {
	cp := w.cp
	code, ok := cp.codes[coopShaftGroup]
	if !ok || part < 0 || part > 2 {
		return
	}
	cp.shaftParts |= 1 << part
	if cp.shaftParts == 7 {
		// все три обрывка собраны — код лифта известен команде целиком:
		// калитка шахты отпирается (coopTick) и вызов с −8 работает
		cp.known[coopShaftGroup] = true
	}
	digits := code[2*part : 2*part+2]
	w.coopEv("secret", map[string]any{
		"text": title + ": " + digits, "code": digits, "gives": coopShaftGroup, "part": part,
		"floor": w.m.Floors[cp.cur].N,
	})
}

// coopShaftMasked — код лифта с «?» на неизвестных местах (для HUD).
func (w *world) coopShaftMasked() string {
	code, ok := w.cp.codes[coopShaftGroup]
	if !ok {
		return ""
	}
	out := []byte(code)
	for part := 0; part < 3; part++ {
		if w.cp.shaftParts&(1<<part) == 0 && !w.cp.known[coopShaftGroup] {
			out[2*part], out[2*part+1] = '?', '?'
		}
	}
	return string(out)
}

// coopReadNote — space у записки (§18.6): команда получает код события.
// true — записка сказала что-то новое. Part записки — номера разрядов кода
// лифта (0..5); пара разрядов = номер обрывка.
func (w *world) coopReadNote(pl *player, n *noteState) bool {
	fresh := false
	if n.gives == coopShaftGroup && len(n.part) > 0 {
		part := n.part[0] / 2
		fresh = w.cp.shaftParts&(1<<part) == 0
		w.coopRevealShaft(part, n.text)
	} else {
		fresh = !w.cp.known[n.gives]
		w.coopReveal(n.gives, n.text)
	}
	return fresh
}

// coopGenCodes — коды замков на матч (§18.6): случайные цифры для каждой
// группы дверей с codeLen и для групп, которые называют только записки
// (код лифта: длина — в записке). Двери с кодом начинают матч запертыми.
func (w *world) coopGenCodes() {
	cp := w.cp
	cp.known = map[string]bool{}
	cp.shaftParts = 0
	for _, p := range w.m.props {
		switch p.Kind {
		case "door":
			if p.CodeLen > 0 && cp.codes[codeGroupOf(p)] == "" {
				cp.codes[codeGroupOf(p)] = randomCode(p.CodeLen, cp.rnd)
			}
		case "note":
			if p.Gives != "" && p.CodeLen > 0 && cp.codes[p.Gives] == "" {
				cp.codes[p.Gives] = randomCode(p.CodeLen, cp.rnd)
			}
		case "keypad":
			// §18.6: клавиатура выхода — свой код, другой цифрами, чем код входа
			if p.CodeLen > 0 && cp.codes[codeGroupOf(p)] == "" {
				cp.codes[codeGroupOf(p)] = randomCode(p.CodeLen, cp.rnd)
			}
		}
	}
	for _, d := range w.cyber.devices {
		if d.kind == "door" && d.codeLen > 0 {
			d.code = cp.codes[d.codeGroup]
			d.locked = true
		}
		if d.kind == "keypad" && d.codeLen > 0 {
			d.code = cp.codes[d.codeGroup]
		}
	}
}

// randomCode — цифровой код нужной длины.
func randomCode(n int, r *rand.Rand) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte('0' + r.Intn(10))
	}
	return string(b)
}

// coopSnapFor — срез режима в снапшоте для конкретного игрока (§18.12):
// этаж, волны и дроиды — там, где стоит игрок (живой), а не на чекпойнте
// команды; keyKnown — он знает код шлюза, ведущего вниз с его этажа
// (указатель цели ведёт к выходу, а не к записке); exit — этот шлюз уже
// открыт; codes — известные команде коды по группам; shaft — код лифта с
// «?» на неизвестных разрядах; cur — чекпойнт команды (респаун).
func (w *world) coopSnapFor(pl *player) message {
	cp := w.cp
	f := cp.cur
	if pl != nil && pl.bot == nil && pl.alive {
		f = w.coopFloorOf(pl.pos[1])
	}
	next := w.coopNextFloor(f)
	codes := map[string]string{}
	for g := range cp.known {
		if c := cp.codes[g]; c != "" {
			codes[g] = c
		}
	}
	return message{
		"floor":    w.m.Floors[f].N,
		"label":    w.m.Floors[f].Label,
		"keyKnown": next < 0 || cp.known[cp.groups[next]],
		"gate":     w.m.Floors[f].Gate,
		"exit":     next >= 0 && cp.floors[next].open,
		"left":     cp.floors[f].alive,
		"wave":     cp.floors[f].waves,
		"total":    w.coopWaveTotal(f), // волн на этаж (0 — без конца, у ядра)
		"kills":    cp.kills,
		"losses":   cp.losses,
		"codes":    codes,
		"shaft":    w.coopShaftMasked(),
		"cur":      w.m.Floors[cp.cur].N,
		"heist":    w.coopHeistSnap(pl),
	}
}

// coopSnap — срез режима для чекпойнта команды (широковещательная копия
// снапшота; комната подменяет его персональным через coopSnapFor).
func (w *world) coopSnap() message { return w.coopSnapFor(nil) }

// coopLiftArrived — многоразовый лифт прибыл на верхний этаж: калитка
// шахты открывается перед вышедшими (§18.4), если код шахты известен.
func (w *world) coopLiftArrived(l *liftState) {
	if !w.cp.known[coopShaftGroup] || math.Abs(l.top-l.yHi) > 0.05 {
		return
	}
	for _, d := range w.cyber.devices {
		if d.kind == "door" && d.codeGroup == coopShaftGroup && math.Abs(d.pos[1]-l.yHi) < 1 {
			d.locked = false
			d.open = true
		}
	}
}
