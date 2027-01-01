package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Игровые константы матча (ГДД §3.3): респаун 5 с, лимит 50 фрагов,
// матч 10 минут с момента первого join.
const (
	respawnDelay  = 5 * time.Second
	matchDuration = 10 * time.Minute
	fragLimit     = 50
	maxInputRate  = 60 // input-сообщений в секунду; сверх — отбрасываем
	tickDT        = 1.0 / float64(tickRate)
	posHistoryLen = 8 // тиков позиции для lag compensation (~267 мс)
)

// outMsg — исходящее сообщение; to == 0 значит broadcast.
type outMsg struct {
	to  uint64
	msg message
}

// world — состояние матча. Трогает только горутина комнаты (инвариант 2);
// исходящие сообщения копятся в out и флашатся комнатой.
type world struct {
	// propSig — последние отправленные JSON-сигнатуры пропсов по позиции в
	// списке (дельта snap.props, §9.2); propsFull — следующий снапшот несёт
	// пропсы целиком.
	propSig   []string
	propsFull bool
	m         *gameMap
	players   map[uint64]*player
	scores    [2]int
	tick      uint64
	cyber     *cyberState

	matchActive    bool
	matchEndsAt    time.Time
	matchRestartAt time.Time // §16.6: пауза 10 с после конца матча (end-оверлей)
	matchStart     time.Time // §16.5: старт матча — база ротации door_key
	fragLimit      int
	matchLen       time.Duration

	// cfg — настройки комнаты «Поведение» (§15.53): огонь по своим и
	// сложность коопа. Дефолт — newRoomCfg(); меняют join (первый человек)
	// и кадр cfg (через голосование).
	cfg roomCfg
	// vote — открытое голосование за новые cfg (§15.53); voteNotBefore — пауза
	// после отказа/истечения.
	vote          *roomVote
	voteNotBefore time.Time

	// §16.5 (ревизия 2026-11-18): door_key — лут на время. DOORKEY генерит
	// поколение раз в doorKeyRot; код d3 меняется с поколением (грейс —
	// предыдущее валидно). Старые ключи не удаляются сами — чистятся rm.
	doorKeyHost     string
	doorKeyGen      int
	doorKeyName     string
	doorKeyCode     string
	doorKeyPrevCode string

	// doorCodes — коды, УЗНАННЫЕ командой через decrypt (§16.4: «команда
	// получает код навсегда»): HUD «КОД D3», переживает смерть игрока,
	// отсылается вошедшим позже (addPlayer). Чистится на новом матче.
	doorCodes map[int]string

	// §15.40: диагностика ввода — имена, включённые держателем стенда через
	// GET /api/diag; новый join под таким именем получает welcome.diag=1.
	// diagBufs — накопленные секундные записями diagrec по канону ника
	// (кольцевые, diagMaxRecs); переживают выход/ресезсию, слетают на рестарте.
	diag     map[string]bool
	diagBufs map[string][]diagRec

	// §16.6: safe_key на NETSAFE — код сейфа (итерация 5): фиксирован на
	// матч (safe_key не ротируется, в отличие от door_key), узнаётся тем же
	// decrypt-путём (cp → decrypt → codes.safe → HUD «КОД СЕЙФА»).
	safeKeyHost string
	safeCode    string
	safeCodes   map[int]string
	// §19.2 (решение владельца 2026-11-20): safe_key отсутствует ВЕЗДЕ дольше
	// safeKeyRegenDelay — регенерация на NETSAFE (rm = задержка, не убийство
	// extract-победы). Zero = ключ на месте / таймер не идёт.
	safeKeyRegenAt time.Time

	// §16.6 PHYSAFE (итерация 7): физический сейф — офлайн, вне графа.
	// Взятие space (любой класс), ×0.5, дроп при смерти/F5; канал «вскрываем
	// 3 с» (код у сейфа или база) → matchend reason=extract.
	physafe          physafeState
	physafeHome      vec3
	physafePresent   bool
	safeFragsAwarded bool

	// §16.12 лифты (итерация 8.5): платформы-физика, один спуск за матч.
	lifts []liftState

	// now инъектится для тестов; в проде time.Now.
	now func() time.Time
	out []outMsg

	// sessions — отключившиеся игроки по имени: F5/обрыв не должен
	// телепортировать домой и сбрасывать захваты (плейтест M2).
	sessions map[string]*session

	// gasDebt — накопленный float-долг урона газа (§14.2): ключ — (устройство,
	// счётчик взвода, игрок). Урон начисляется целыми очками при переполнении
	// долга, не зависит от тик-рейта; gasArmCount в ключе делает долг
	// невалидным после close→open (телеграф рестартит).
	gasDebt map[gasDebtKey]float64

	// fireDebt — накопленный float-долг урона огня (§14.6.1): ключ — (пул,
	// игрок). Лава без arm-цикла, поэтому ключ проще газового (без счётчика
	// взвода); списания — целыми очками, не зависят от тик-рейта.
	fireDebt map[fireDebtKey]float64

	// gasPoisonDebt — float-долг отравления (§14.2 rev 2026-11-21): яд после
	// выхода из объёма, ключ — игрок (отравление одно на игрока, источник
	// перезаписывается последним урон-тиком в объёме).
	gasPoisonDebt map[uint64]float64

	// Каналы physafe (§16.6) — поля, а не константы: бенч-абляции (флаг
	// -sim.basework) меняют длительность base-канала per-match без правки
	// боевых констант ГДД.
	physafeCrackWork float64
	physafeBaseWork  float64

	// netF — сетевой фактор прогресса программ на ТЕКУЩИЙ тик (§16.3,
	// честные очереди на линках). Пересчитывается в начале simulateTick по
	// всем игрокам сразу — конкуренция за bw межигроковая.
	netF map[*program]float64

	// hostLoad — спрос (CPU/NPU) каждого устройства на текущий тик (§20.3):
	// программы всех хакеров + джобы хоста. Снимок делается в начале
	// simulateTick; hostLoadNow достраивает его, если тика ещё не было.
	hostLoad     map[string]load2
	hostLoadTick uint64

	// Кооп «СПУСК» (§18): coop — это комната коопа (вторая рядом с
	// ареной), cp — состояние режима (этажи, дроиды, диалог, весы).
	coop bool
	cp   *coopState
}

// gasDebtKey — ключ накопленного долга: gasArmCount растёт на каждое
// взведение клапана, поэтому после close→open старый долг не переиспользуется.
type gasDebtKey struct {
	dev string
	arm uint64
	pl  uint64
}

// fireDebtKey — ключ долга огня (§14.6.1): полосы не пересекаются с
// газовыми id, отдельная карта чище, чем общий ключ.
type fireDebtKey struct {
	pool string
	pl   uint64
}

// sessionTTL — сколько ждём вернувшегося игрока.
const sessionTTL = 5 * time.Minute

// session — что переживает переподключение. oldID нужен, чтобы перемапить
// device.owner/vulnedBy на новый id.
type session struct {
	oldID    uint64
	team     int
	cls      string
	pos      vec3
	vy       float64
	grounded bool
	hp       int
	alive    bool
	scanned  map[string]bool
	items    []dataItem // §16.1: инвентарь деки переживает reconnect («хром»)
	at       time.Time
}

func newWorld(m *gameMap) *world {
	w := &world{
		m:                m,
		players:          make(map[uint64]*player),
		sessions:         make(map[string]*session),
		diag:             make(map[string]bool),
		diagBufs:         make(map[string][]diagRec),
		cyber:            buildCyber(m),
		fragLimit:        fragLimit,
		matchLen:         matchDuration,
		cfg:              newRoomCfg(),
		now:              time.Now,
		gasDebt:          make(map[gasDebtKey]float64),
		fireDebt:         make(map[fireDebtKey]float64),
		gasPoisonDebt:    make(map[uint64]float64),
		physafeCrackWork: physafeChannelWork,
		physafeBaseWork:  physafeBaseChannelWork,
	}
	// §16.6: домашняя позиция PHYSAFE из карты (за код-дверьми, у лавы)
	for _, p := range m.props {
		if p.Kind == "physafe" {
			w.physafeHome = vec3(p.Pos)
			w.physafePresent = true
		}
		if p.Kind == "lift" {
			l := liftState{
				id: p.ID, x: p.Pos[0], z: p.Pos[2],
				half: p.Size[0] / 2, thick: p.Size[1],
				top: liftFloor2Y, // старт: платформа на 2 этаже
				yHi: liftFloor2Y, yLo: liftFloor1Y, target: liftFloor2Y,
			}
			if p.Reusable {
				// §18.4: многоразовый лифт ходит между этажом пропса и
				// этажом ниже (шаг этажей — из данных карты), стартует вверху;
				// drop — заданный в карте ход (шахта 0 → −8), иначе один этаж
				l.top, l.yHi, l.target = p.Pos[1], p.Pos[1], p.Pos[1]
				l.yLo = p.Pos[1] - floorStep(m)
				if p.Drop > 0 {
					l.yLo = p.Pos[1] - p.Drop
				}
				l.reusable = true
				l.speed = liftSpeed
				if p.Speed > 0 {
					l.speed = p.Speed
				}
				l.needs = p.Needs
			}
			w.lifts = append(w.lifts, l)
		}
	}
	w.physafe.pos = w.physafeHome
	w.seedData() // §16.1: стартовые данные матча (итерация 2: door_key на t1)
	return w
}

// newCoopWorld — мир коопа «СПУСК» (§18): та же симуляция и кибер-слой,
// что у арены, плюс состояние режима; матч 60 минут.
func newCoopWorld(m *gameMap) *world {
	w := newWorld(m)
	w.coop = true
	w.cp = newCoopState(m)
	w.navDoorIndex()
	w.cp.puzzle = newPuzzleState(w.cp.rnd)
	w.cp.dlg = newDialogueState()
	w.matchLen = coopMatchLen
	return w
}

// respawnDelayFor — задержка респауна: арена 5 с (§3.3), кооп 8 с (§18.1).
func (w *world) respawnDelayFor() time.Duration {
	if w.coop {
		return coopRespawnDelay
	}
	return respawnDelay
}

func (w *world) sendTo(id uint64, msg message) { w.out = append(w.out, outMsg{id, msg}) }
func (w *world) broadcast(msg message)         { w.out = append(w.out, outMsg{0, msg}) }
func (w *world) takeOut() []outMsg             { o := w.out; w.out = nil; return o }

// pickTeam — балансировка по численности: в меньшую команду, при равенстве в 0.
func (w *world) pickTeam() int {
	if w.coop {
		return 0 // §18.1: одна команда
	}
	counts := [2]int{}
	for _, p := range w.players {
		counts[p.team]++
	}
	if counts[0] <= counts[1] {
		return 0
	}
	return 1
}

// spawnPlayer — (пере)спавн на своей базе: полный HP класса, точка из пула.
func (w *world) spawnPlayer(pl *player, cls string) {
	w.jackout(pl) // телепорт (респаун/ребаланс) выкидывает из деки
	cls, st := classOr(cls)
	pl.cls = cls
	pos := vec3{0, 1, 0} // fallback для карт без спавнов (тестовые мини-арены)
	if w.coop {
		pos = w.coopSpawnPos() // §18.1: чекпойнт последнего достигнутого этажа
	} else if spawns := w.m.teamSpawns(pl.team); len(spawns) > 0 {
		s := spawns[rand.Intn(len(spawns))]
		pos = vec3{s[0], s[1], s[2]}
	}
	pl.pos = pos
	pl.posHist = pl.posHist[:0] // rewind не должен смотреть на позицию до спавна
	pl.vy = 0
	pl.grounded = true
	pl.hp = st.hp
	pl.alive = true
	w.flushAvWorn(pl) // §13.6: износ AV за смерть — хозяин узнаёт на респауне
}

// protected — игрок под защитой после респауна.
func (pl *player) protected(now time.Time) bool { return now.Before(pl.protectUntil) }

// startMatchIfNeeded — таймер матча стартует с первым игроком (§3.3).
func (w *world) startMatchIfNeeded() {
	// §16.6 (плейтест «непонятно что произошло, где анимация про победу»):
	// следующий матч стартует не мгновенно — end-оверлей с таблицей фрагов
	// должен пожить свои 10 с (клиент END_RESTART_MS=10000).
	if !w.matchActive && w.coopHumans() > 0 && (w.matchRestartAt.IsZero() || !w.now().Before(w.matchRestartAt)) {
		w.matchActive = true
		w.matchEndsAt = w.now().Add(w.matchLen)
		// §16.5: новый раунд — новое поколение door_key, старые поколения
		// (DOORKEY и деки) из прошлого матча не переезжают. Коды, узнанные
		// командами (§16.4), тоже матч-специфичны.
		w.resetDoorKey()
		w.resetCyberMatchState()
		w.doorCodes = map[int]string{}
		w.safeCodes = map[int]string{}
		// §16.6: новый матч — сейф дома, каналы сброшены, +10 ещё не давали
		w.physafe.pos = w.physafeHome
		w.physafe.carrier = 0
		w.physafe.chKind = ""
		w.safeFragsAwarded = false
		for _, p := range w.players {
			p.carry = false
		}
		// §16.12: лифты наверх — один спуск за матч
		for i := range w.lifts {
			w.lifts[i].top = w.lifts[i].yHi
			w.lifts[i].target = w.lifts[i].yHi
			w.lifts[i].moving = false
		}
		// §18: новый спуск — дроиды, этажи, реле, мосты и диалог с нуля
		if w.coop {
			w.coopResetMatch()
		}
	}
}

// uniqueName — имена в комнате уникальны: занятое имя получает суффикс -2,
// -3… (в комнате не должно быть двух «Slach», иначе ростер/киллфед нечитаемы).
func (w *world) uniqueName(want string) string {
	base := sanitizeName(want)
	name := base
	for i := 2; i < 100; i++ {
		taken := false
		for _, p := range w.players {
			if p.name == name {
				taken = true
				break
			}
		}
		if !taken {
			return name
		}
		name = base + "-" + strconv.Itoa(i)
	}
	return name
}

// hostOfRoom — хост площадки, самый частый среди людей в комнате (§19.2):
// для world-level событий без конкретного игрока (match_end, coop_floor,
// coop_alarm). Пусто — людей с host нет (боты/гости без поля).
func (w *world) hostOfRoom() string {
	counts := make(map[string]int)
	for _, p := range w.players {
		if p.bot != nil || p.host == "" {
			continue
		}
		counts[p.host]++
	}
	best, bestN := "", 0
	for h, n := range counts {
		if n > bestN || (n == bestN && (best == "" || h < best)) {
			best, bestN = h, n
		}
	}
	return best
}

// addPlayer — вход в игру по "join": спавн, welcome. Команда: просьба
// игрока (wantTeam 0|1) уважается, если не создаёт перекос ≥2 (друзья,
// зашедшие вместе, больше не окажутся в одной команде из-за тай-брейка
// балансира); -1 = обычный баланс по численности.
func (w *world) addPlayer(id uint64, name, cls string, wantTeam int) *player {
	team := w.pickTeam()
	if (wantTeam == 0 || wantTeam == 1) && !w.coop {
		counts := [2]int{}
		for _, p := range w.players {
			counts[p.team]++
		}
		if counts[wantTeam]+1-counts[1-wantTeam] < 2 {
			team = wantTeam
		}
	}
	pl := &player{id: id, name: w.uniqueName(name), team: team}
	canon := sanitizeName(name)
	pl.diag = w.diag[strings.ToLower(canon)] // §15.40: отметка регистронезависима
	if s, ok := w.sessions[canon]; ok && w.now().Sub(s.at) < sessionTTL {
		// Вернувшийся игрок: команда/позиция/класс/hp/знания сети как было,
		// владение устройствами и vulned-заметки перемапливаются на новый id.
		delete(w.sessions, canon)
		team = s.team
		pl.team = team
		// Класс: сессия хранит прежний, НО явно выбранный на экране входа
		// другой класс уважается (плейтест 2026-11-17: «выбираю хакер — всё
		// равно не хакер»; смена класса законна и у живого игрока).
		if cls != "" && cls != s.cls {
			pl.cls = cls
		} else {
			pl.cls = s.cls
		}
		pl.pos, pl.vy, pl.grounded = s.pos, s.vy, s.grounded
		pl.hp, pl.alive, pl.scanned = s.hp, s.alive, s.scanned
		// §16.1: MEM деки переживает reconnect (плейтест «хром»: cp сделал —
		// перезашёл — дека пуста; джек-аут данные не стирает, reconnect тоже)
		if len(s.items) > 0 {
			pl.items = append([]dataItem(nil), s.items...)
		}
		// Ремап нужен только при смене id: реконнект под тем же id (быстрый
		// рестарт страницы) при безусловном delete стирал бы метки
		// vulnedBy/watcherBy (плейтест 2026-11-17, TestSessionRestore).
		if s.oldID != id {
			for _, d := range w.cyber.devices {
				if d.owner == s.oldID {
					d.owner = id
				}
				if d.vulnedBy[s.oldID] {
					d.vulnedBy[id] = true
					delete(d.vulnedBy, s.oldID)
				}
				if d.watcherBy[s.oldID] { // §13.1: F5 не снимает watcher'ы
					d.watcherBy[id] = true
					delete(d.watcherBy, s.oldID)
				}
				for i := range d.log { // §13.1 №1: журнал перемапливает «кто» на новый id
					if d.log[i].Who == s.oldID {
						d.log[i].Who = id
					}
				}
				if d.firewalled == s.oldID { // §13.5: F5 не снимает firewall
					d.firewalled = id
				}
				if d.antivirused == s.oldID { // §13.6: F5 не снимает antivirus
					d.antivirused = id
				}
			}
		}
		if !pl.alive {
			pl.respawnAt = w.now()
		}
	} else {
		w.spawnPlayer(pl, cls)
	}
	w.players[id] = pl
	w.startMatchIfNeeded()
	wl := message{"t": "welcome", "id": id, "team": pl.team, "tick": w.tick}
	if w.coop {
		wl["mode"] = "coop" // §18.10: клиент включает кооп-оверлеи
	}
	if pl.diag {
		wl["diag"] = 1 // §15.40: клиент сам поднимет оверлей ?inputdiag
	}
	// §15.53: текущее «Поведение» комнаты — клиент приводит к нему настройки
	wl["ff"] = b2i(w.cfg.ff)
	wl["diff"] = w.cfg.diff
	w.sendTo(id, wl)
	// §16.4/§16.6: коды, узнанные командой (decrypt → HUD), знает навсегда
	// в рамках матча — вошедшему позже досылаем (вор убил носителя — код
	// у команды не пропадает).
	w.sendCodes(pl.team)
	w.sendOpenVote(id) // §15.53: идёт голосование — новый тоже голосует
	// Death overlay is drawn only by the private `death` message; при возврате
	// из сессии мёртвым оно уже упущено — без досыла игрок застревает с 0 HP
	// без кнопки респавна (баг-репорт владельца 2026-11-17, ГДД §9.2/§11).
	// by=-1 — убийца после F5 неизвестен (клиент рисует '?'), respawnAt уже
	// прощён выше — оверлей сразу даёт кнопку.
	if !pl.alive {
		w.sendTo(id, message{"t": "death", "by": int64(-1), "respawnAt": pl.respawnAt.UnixMilli()})
	}
	if w.coop {
		// §18.10: вошедшему позже — текущий этаж команды (чекпойнт, цель)
		fl := &w.m.Floors[w.cp.cur]
		w.sendTo(id, message{"t": "coop", "ev": "floor", "n": fl.N, "label": fl.Label, "name": fl.Name, "obj": fl.Obj, "story": fl.Story})
		w.sendTo(id, w.puzzleMsg())
	}
	return pl
}

func (w *world) removePlayer(id uint64) {
	if pl, ok := w.players[id]; ok {
		if pl.carry {
			// §16.6: носитель вышел (F5) — сейф остаётся на земле, каналы сброшены
			w.physafe.pos = pl.pos
			w.dropSafe()
			if w.coop {
				w.coopDropTape(pl) // §18.11: кассета тоже остаётся на земле
			}
		}
		// Сессия по имени: F5/обрыв восстанавливает команду, позицию, класс,
		// hp, знания сети; владение устройствами перемапится на новый id
		// при возврате (см. addPlayer). Экспирация — sessionTTL.
		w.sessions[pl.name] = &session{
			oldID:    id,
			team:     pl.team,
			cls:      pl.cls,
			pos:      pl.pos,
			vy:       pl.vy,
			grounded: pl.grounded,
			hp:       pl.hp,
			alive:    pl.alive,
			scanned:  pl.scanned,
			items:    append([]dataItem(nil), pl.items...), // §16.1: дека с собой
			at:       w.now(),
		}
	}
	delete(w.players, id)
	w.resetCfgIfEmpty() // §15.53: пустая комната — дефолты «Поведения»
}

// rebalanceTeams — если команды перекошены на 2+ (ушёл игрок, призрак
// отключился), последнего пришедшего из большой команды перекидываем в
// меньшую: респаун на новой базе + уведомление {"t":"team"}. Вызывается
// каждый тик — состояние самоизлечивается из любой ситуации.
func (w *world) rebalanceTeams() {
	if w.coop {
		return // §18.1: команда одна
	}
	for {
		counts := [2]int{}
		for _, p := range w.players {
			counts[p.team]++
		}
		from, to := 0, 1
		if counts[1]-counts[0] >= 2 {
			from, to = 1, 0
		} else if counts[0]-counts[1] < 2 {
			return
		}
		// Последний пришедший — максимальный id (id монотонны). Джекнутых
		// не трогаем: телепорт хакера из-под деки ломает сессию сканирования.
		var mover *player
		for _, p := range w.players {
			if p.team == from && !p.jacked && (mover == nil || p.id > mover.id) {
				mover = p
			}
		}
		if mover == nil {
			return // двигать некого (все джекнуты) — подождём, Jack-out ослабит перекос
		}
		mover.team = to
		if mover.alive {
			w.spawnPlayer(mover, mover.cls)
		}
		w.sendTo(mover.id, message{"t": "team", "team": to})
	}
}

// handleMessage — C→S игровые сообщения (кроме join/ping, это комната).
func (w *world) handleMessage(pl *player, msg message) {
	switch msg["t"] {
	case "input":
		w.handleInput(pl, msg)
	case "fire":
		w.handleFire(pl, msg)
	case "respawn":
		w.handleRespawn(pl, str(msg, "cls"))
	case "jackout": // CTRL/CMD+ALT+DEL, мгновенно (§12.1)
		w.jackout(pl)
	case "run": // программа деки (§12.5)
		w.handleRun(pl, msg)
	case "ctrl": // контроллер устройства (§12.5)
		w.handleCtrl(pl, msg)
	case "camrot": // доворот камеры союзником владельца (§13.7 M6)
		w.handleCamrot(pl, msg)
	case "campatrol": // автопатруль камеры (§13.7 M6)
		w.handleCampatrol(pl, msg)
	case "camview": // heartbeat смотрящего камеры (§13.7 REC)
		w.handleCamview(pl, msg)
	case "enter": // ввод кода на клавиатуре d3 (§16.7)
		w.handleEnter(pl, msg)
	case "diagrec": // секундная запись диагностики ввода (§15.40)
		w.handleDiagRec(pl, msg)
	case "dlg": // реплика в диалоге с копией ИИ (§18.9)
		w.handleDlg(pl, msg)
	case "puzzle": // ход в пятнашках-портрете (§18.9)
		w.handlePuzzle(pl, msg)
	case "cfg": // предложение «Поведения» комнаты — открывает голосование (§15.53)
		w.handleCfg(pl, msg)
	case "vote": // ответ на голосование: pick 1 = за, иначе против (§15.53)
		w.handleVotePick(pl, msg)
	}
}

// handleInput — кламп частоты (>60/с отбрасываем) и хранение последнего
// инпута; движение применится в тике.
func (w *world) handleInput(pl *player, msg message) {
	now := w.now()
	if pl.inputWindowStart.IsZero() || now.Sub(pl.inputWindowStart) >= time.Second {
		pl.inputWindowStart = now
		pl.inputCount = 0
	}
	pl.inputCount++
	if pl.inputCount > maxInputRate {
		return
	}
	pl.yaw = num(msg, "yaw")
	pl.pitch = clampPitch(num(msg, "pitch"))
	if keys, ok := msg["keys"].(map[string]any); ok {
		next := keysState{
			w:        keyBool(keys, "w"),
			a:        keyBool(keys, "a"),
			s:        keyBool(keys, "s"),
			d:        keyBool(keys, "d"),
			interact: keyBool(keys, "interact"),
		}
		// Растущий фронт interact ловим ЗДЕСЬ, а не выборкой в тике: кнопка
		// ДЕЙСТВИЕ на таче шлёт interact=1 одним кадром ввода (17–50 мс); оба
		// кадра — «1» и следом «0» — могли прийти между тиками, и тик не видел
		// нажатия вовсе (замер: при 17 мс терялось 6 из 10 — у архива диалог с
		// копией «не открывался», баг-репорт owner 2026-12-27 «диалог с копией
		// не работает под мобилой»). Защёлку расходует interactTick.
		if next.interact && !pl.keys.interact {
			pl.interactPulse = true
		}
		pl.keys = next
	}
}

// handleRespawn — только мёртвым и после respawnAt; класс можно сменить.
func (w *world) handleRespawn(pl *player, cls string) {
	if pl.alive || w.now().Before(pl.respawnAt) {
		return
	}
	w.spawnPlayer(pl, cls)
	if w.coop {
		// §18.11 casual (2026-12-04): 3 с после респауна — без урона и не цель
		// (только респаун: первый вход и старт матча — без защиты)
		pl.protectUntil = w.now().Add(coopSpawnProtect)
	}
}

// simulateTick — порядок симуляции: номер тика → движение из последнего
// инпута (джекнутый стоит) с историей позиций для lag compensation →
// кибер-слой (очереди программ, edge-джек-ин) → проверка конца матча →
// снапшот всем.
func (w *world) simulateTick() {
	w.tick++
	w.voteTick()                                         // §15.53: срок голосования за «Поведение»
	w.netF = w.computeNetFactors()                       // §16.3: конкуренция за bw — до очередей CPU
	w.hostLoad, w.hostLoadTick = w.hostDemands(), w.tick // §20.3: загрузка хостов
	for _, pl := range w.players {
		if pl.bot != nil {
			// Кооп: дроид движется своим ИИ в coopTick; история позиций —
			// для lag compensation по нему как по игроку
			if pl.alive {
				pl.posHist = append(pl.posHist, pl.pos)
				if len(pl.posHist) > posHistoryLen {
					pl.posHist = pl.posHist[len(pl.posHist)-posHistoryLen:]
				}
			}
			// ИИ-защитник (§18.10) — «игрок»: его программы (vulnscan,
			// trojan, antivirus) идут в тех же очередях, иначе они никогда
			// не завершатся. Движения/джек-канала у него нет.
			if pl.bot.aiDefender {
				w.cyberTick(pl, tickDT)
			}
			continue
		}
		if pl.alive {
			w.movePlayer(pl, tickDT)
			pl.posHist = append(pl.posHist, pl.pos)
			if len(pl.posHist) > posHistoryLen {
				pl.posHist = pl.posHist[len(pl.posHist)-posHistoryLen:]
			}
		}
		w.cyberTick(pl, tickDT)
		w.interactTick(pl)
		w.jackChannelTick(pl, tickDT) // §12.1 «дорогой вход»: канал не-точки входа
	}
	w.liftTick() // §16.12: платформы лифтов (до движения игроков — райдеры едут)
	if w.coop {
		w.coopTick() // §18: этажи, волны, дроиды, мосты (дописывают dynamic), бездна, весы
	}
	w.shieldRegenTick()   // §16.5: щит SRV +1/30 с (общий таймер от последнего отбоя)
	w.doorKeyTick()       // §16.5: ротация door_key на DOORKEY (T=120 с)
	w.safeKeyTick()       // §19.2: регенерация safe_key после rm (150 с отсутствия)
	w.devJobTick()        // §16.4: SRV-decrypt джобы (живут на хосте, job 1 Гц)
	w.physafeTick(tickDT) // §16.6: канал «вскрываем 3 с» (код у сейфа / база)
	w.gasTick(tickDT)     // §14.2: DoT газовых ловушек (после кибер-слоя, до снапа)
	w.fireTick(tickDT)    // §14.6.1: DoT огня (сразу за газом, тот же порядок)
	w.matchCheck()
	w.rebalanceTeams()
	w.deckStatusTick()
	w.camFeedTick()   // §13.7: лента камер владельцам
	w.radarFeedTick() // §13.1 №3: радар-срезы хозяевам watcher'ов
	// На -speed N снапшот — раз в N тиков: получателю те же 30/с стенного
	// времени, как в реальной игре (каждый тик тонет клиента в разборе JSON).
	if simSpeed <= 1 || w.tick%uint64(simSpeed) == 0 {
		w.broadcastSnap()
	}
}

// matchCheck — победа по фрагам или таймеру; после конца счёт и таймер
// сбрасываются, игроки остаются и следующий матч стартует тут же.
func (w *world) matchCheck() {
	if !w.matchActive {
		w.startMatchIfNeeded()
		return
	}
	if w.coop {
		// §18.1: конец только по времени (победа «weights» — в coopExtractTick)
		if !w.now().Before(w.matchEndsAt) {
			w.cp.over = true
			w.endMatch(-1, "time")
		}
		return
	}
	now := w.now()
	winner := -1
	reason := ""
	switch {
	case w.scores[0] >= w.fragLimit:
		winner, reason = 0, "frags"
	case w.scores[1] >= w.fragLimit:
		winner, reason = 1, "frags"
	case !now.Before(w.matchEndsAt):
		// плейтест 2026-11-20: конец матча по таймеру посреди decrypt джобы
		// выглядел «меня выбросило из коннекта» — end-оверлей обязан сказать
		// ПОЧЕМУ матч кончился (+ лор: матч-специфичный лут стёрт)
		reason = "time"
		if w.scores[0] > w.scores[1] {
			winner = 0
		} else if w.scores[1] > w.scores[0] {
			winner = 1
		}
	default:
		return
	}
	w.endMatch(winner, reason)
}

// endMatch — финал матча (§16.9): reason опционален (extract — победа
// извлечением PHYSAFE, итерация 7).
func (w *world) endMatch(winner int, reason string) {
	// таблица фрагов по игрокам (плейтест: end-оверлей со счётом-раскрытием)
	type row struct {
		N string `json:"n"`
		T int    `json:"t"`
		F int    `json:"f"`
	}
	rows := make([]row, 0, len(w.players))
	for _, p := range w.players {
		if p.bot != nil {
			continue // дроиды — не участники таблицы
		}
		rows = append(rows, row{N: p.name, T: p.team, F: p.frags})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].F != rows[j].F {
			return rows[i].F > rows[j].F
		}
		return rows[i].N < rows[j].N
	})
	m := message{"t": "matchend", "scores": w.scores, "winner": winner, "players": rows}
	if reason != "" {
		m["reason"] = reason
	}
	// §19: финал матча — событие аналитики (source=game, сервер). match_id —
	// момент старта матча (секунды): один матч — один id во всех событиях.
	analyticsEvent("match_end", roomName(w), fmt.Sprintf("%d", w.matchStart.Unix()), w.hostOfRoom(), map[string]any{
		"winner": winner,
		"reason": reason,
		"scores": w.scores,
	})
	w.broadcast(m)
	w.cancelSafeChannel() // матч кончился — канал «вскрываем сейф» рвём явно: клиент прячет бар
	w.scores = [2]int{}
	w.matchActive = false
	w.matchRestartAt = w.now().Add(matchRestartDelay)
	for _, p := range w.players {
		p.frags = 0 // новый матч — таблица с нуля
	}
}

// timeLeftMs — сколько осталось текущему матчу.
func (w *world) timeLeftMs() int64 {
	if !w.matchActive {
		return w.matchLen.Milliseconds()
	}
	d := w.matchEndsAt.Sub(w.now()).Milliseconds()
	if d < 0 {
		d = 0
	}
	return d
}

type snapPlayer struct {
	ID   uint64 `json:"id"`
	Name string `json:"name"`
	Team int    `json:"team"`
	// Cls — пустой (и тогда не в кадре) у дроидов: всегда assault (§9.2).
	Cls   string  `json:"cls,omitempty"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	Z     float64 `json:"z"`
	Yaw   float64 `json:"yaw"`
	Pitch float64 `json:"pitch"`
	HP    int     `json:"hp"`
	Alive bool    `json:"alive"`
	Safe  bool    `json:"safe"` // всегда false в M1
	// Jacked — хакер стоит в деке (M2): тело уязвимо и не двигается. Клиент
	// использует флаг для самоисцеления десинка «сервер джекнут, дека не
	// показана» — иначе ESC мёртв и игрок застревает (плейтест M2-2).
	Jacked bool `json:"jacked,omitempty"`
	// Droid — кооп §18.3: тип дроида (scout|guard|tank); пусто у людей.
	Droid string `json:"droid,omitempty"`
	// Pass — дроид несёт пропуск шлюза (§18.6): убить — команда узнает код.
	Pass bool `json:"pass,omitempty"`
	// Stun — дроид оглушён ЭМИ (стоит); Ally — перепрошит (team 0).
	Stun bool `json:"stun,omitempty"`
	Ally bool `json:"ally,omitempty"`
}

// snapProps — снап пропсов (§12.5) + PHYSAFE (§16.6): позиция дублирует
// носителя, carriedBy — кто несёт (клиент двигает меш и глиф миникарты).
func (w *world) snapProps() []any {
	props := w.cyber.snapProps(w.now())
	if w.physafePresent {
		// id обязателен: клиентский parseProp дропает пропсы без id
		// (плейтест «бокс не двигается» — снап physafe откладывался целиком)
		m := message{
			"id":   "physafe",
			"kind": "physafe",
			"x":    round3(w.physafe.pos[0]),
			"y":    round3(w.physafe.pos[1]),
			"z":    round3(w.physafe.pos[2]),
		}
		if w.physafe.carrier != 0 {
			m["carriedBy"] = w.physafe.carrier
		}
		props = append(props, m)
	}
	if w.coop && w.cp.heist.tapeOn {
		// §18.11: кассета — позиция ездит с носителем (как PHYSAFE)
		m := message{"id": "tape", "kind": "tape", "x": round3(w.cp.heist.tapeAt[0]), "y": round3(w.cp.heist.tapeAt[1]), "z": round3(w.cp.heist.tapeAt[2])}
		if w.cp.heist.held != 0 {
			m["carriedBy"] = w.cp.heist.held
		}
		props = append(props, m)
	}
	// §16.12: платформы лифтов — текущий top (плейтест «опустилась, а
	// осталась на F2»: без снапа клиентский меш навсегда стоял на позиции
	// из /api/map, а коллайдер уезжал вниз — ходьба по невидимому полу)
	for i := range w.lifts {
		l := &w.lifts[i]
		props = append(props, message{
			"id":   l.id,
			"kind": "lift",
			"x":    round3(l.x),
			"y":    round3(l.top),
			"z":    round3(l.z),
		})
	}
	if w.coop {
		props = append(props, w.coopPropsSnap()...) // §18.10: мосты и реле
	}
	return props
}

func (w *world) broadcastSnap() {
	ids := slices.Sorted(maps.Keys(w.players))
	players := make([]snapPlayer, 0, len(ids))
	for _, id := range ids {
		p := w.players[id]
		if p.bot != nil && p.bot.aiDefender {
			continue // ИИ-защитник — без тела, в снапшот не попадает (§18.10)
		}
		pos := p.pos.round2()
		sp := snapPlayer{
			ID: p.id, Name: p.name, Team: p.team, Cls: p.cls,
			X: pos[0], Y: pos[1], Z: pos[2],
			Yaw: round3(p.yaw), Pitch: round3(p.pitch),
			HP: p.hp, Alive: p.alive, Safe: p.carry, Jacked: p.jacked,
		}
		if p.bot != nil {
			sp.Cls = "" // у дроидов класс постоянный — клиент подставляет assault
			sp.Droid, sp.Ally = p.bot.kind, p.bot.ally
			sp.Pass = p.bot.pass != ""
			sp.Stun = p.alive && w.now().Before(p.bot.stunUntil)
		}
		players = append(players, sp)
	}
	// timeLeft — миллисекунды; клиент читает только его (дубль timeLeftMs
	// убран 2027-01-01).
	snap := message{
		"t":        "snap",
		"tick":     w.tick,
		"now":      w.now().UnixMilli(),
		"players":  players,
		"scores":   w.scores,
		"timeLeft": w.timeLeftMs(),
		// §16.5: остаток до смены поколения door_key (ротация T=120 с) —
		// таймер «до смены кода осталось» в паде d3. −1: вне матча.
		"keyLeft": w.doorKeyLeftMs(),
	}
	// M2: двери/кабели/точки входа (§12.5) + PHYSAFE (§16.6) — дельтой.
	if props := w.deltaProps(w.snapProps()); len(props) > 0 {
		snap["props"] = props
	}
	if w.coop {
		snap["coop"] = w.coopSnap() // §18.10: этаж, волна, шлюз, весы
	}
	w.broadcast(snap)
}

// propsFullEvery — период полного snap.props в тиках (2 с): страховка для
// клиента, пропустившего дельту способами, которые сервер не заметил.
const propsFullEvery = 60

// forcePropsFull — следующий снапшот несёт snap.props целиком (§9.2): новый
// сокет в комнате или сброшенный кадр медленному клиенту.
func (w *world) forcePropsFull() { w.propsFull = true }

// deltaProps — из полного списка пропсов оставляет изменившиеся с прошлого
// снапшота (сравнение — по JSON-сигнатуре записи: поля уходят целиком, так
// что исчезнувшее поле тоже попадает в кадр). Полный список — по
// forcePropsFull и каждые propsFullEvery тиков. Сигнатуры хранятся по
// позиции в списке, не по id: у ловушки две записи с одним id (устройство
// из кибер-слоя и фаза из коопа), по id они перетирали бы друг друга каждый
// тик. Состав списка изменился (появился/пропал PHYSAFE, кассета, лифт) —
// тоже полный кадр.
func (w *world) deltaProps(all []any) []any {
	full := w.propsFull || w.tick%propsFullEvery == 0 || len(w.propSig) != len(all)
	w.propsFull = false
	if full {
		w.propSig = make([]string, len(all))
	}
	out := make([]any, 0, len(all))
	for i, p := range all {
		// ошибка marshal не ожидается; тогда пропс уходит как изменившийся —
		// лишний кадр лучше «зависшего» состояния у клиента
		sig := ""
		if b, err := json.Marshal(p); err == nil {
			sig = string(b)
		}
		if !full && w.propSig[i] == sig {
			continue
		}
		out = append(out, p)
		w.propSig[i] = sig
	}
	return out
}

// coopPropsSnap — динамические пропсы коопа (§18.12): мосты, реле и
// ловушки. Ловушка несёт фазу st (idle|warn|strike|hold|recover — клиент
// рисует телеграф), dead/hp (разрушаемые корпуса), дробитель — верх плиты
// y, компактор — просвет gap, затопление — уровень level, турель — цель.
func (w *world) coopPropsSnap() []any {
	cp := w.cp
	out := make([]any, 0, len(cp.bridges)+len(cp.relays)+len(cp.traps))
	for i := range cp.bridges {
		b := &cp.bridges[i]
		out = append(out, message{"id": b.id, "kind": "bridge", "x": round3(b.x), "y": round3(b.top), "z": round3(b.z)})
	}
	ids := slices.Sorted(maps.Keys(cp.relays))
	for _, id := range ids {
		r := cp.relays[id]
		out = append(out, message{"id": r.id, "kind": "relay", "hp": r.hp, "dead": r.dead})
	}
	for i := range cp.traps {
		t := &cp.traps[i]
		m := message{"id": t.id, "kind": t.kind, "st": t.st, "dead": t.dead}
		if !t.armed(w.cyber.devices[t.id]) {
			m["off"] = 1 // §18.12: обесточена — клиент гасит индикаторы
		}
		switch t.kind {
		case "crusher":
			m["y"] = round3(crusherTop(t, w.m.Floors[t.floor].Y, t.elapsed(w.now())))
		case "compactor":
			m["gap"] = round3(t.gap)
		case "flood":
			m["level"] = round3(t.level)
		case "turret":
			if t.target != 0 {
				m["target"] = t.target
			}
			m["hp"] = t.hp
		case "laser", "emptrap":
			m["hp"] = t.hp
		}
		out = append(out, m)
	}
	return out
}
