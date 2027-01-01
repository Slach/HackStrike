package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
)

//go:embed map/h2dm1.json
var h2dm1JSON []byte

// firebirdAIJSON — карта коопа «Firebird.ai» (ГДД §18.2): обычный JSON-файл
// уровня в том же формате, что h2dm1.json. Никакого кода, создающего
// уровень, нет: Go только читает и проверяет файл.
//
//go:embed map/firebird_ai.json
var firebirdAIJSON []byte

// collider — AABB-бокс геометрии карты. kind: floor | wall | stair
// (stair — ступень высотой <=0.5, взбираемся autostep'ом).
type collider struct {
	Min  [3]float64 `json:"min"`
	Max  [3]float64 `json:"max"`
	Kind string     `json:"kind"`
}

type gameMap struct {
	// deviceBoxes — корпуса устройств как препятствия (строит buildCyber,
	// проверяет doorBlocker): сеть и физика обязаны сойтись.
	deviceBoxes []aabb

	// dynamic — коллайдеры, двигающиеся каждый тик (платформы лифтов,
	// §16.12): applyPhysics приземляет игроков на них, как на пол.
	// Пишет liftTick до движения игроков.
	dynamic []collider
	Name    string     `json:"name"`
	Bounds  [3]float64 `json:"bounds"`
	// Building — footprint здания [x0, z0, x1, z1] (кооп): устройства вне него
	// — улица, отдельный ярус неткарты (§18.15). У арены nil.
	Building  *[4]float64             `json:"building"`
	Colliders []collider              `json:"colliders"`
	Spawns    map[string][][3]float64 `json:"spawns"` // "0"/"1" → точки спавна (у ног)
	Props     []any                   `json:"props"`  // сырые M2-пропсы (§12.3)
	// Mode/Floors — кооп-карта «Firebird.ai» (§18.2): арена поля не несёт (пустая
	// строка = арена). Floors — данные этажей из файла уровня: верх пола, имя,
	// цель, реплика, чекпойнт, безопасная зона, волны.
	Mode   string          `json:"mode"`
	Floors []coopFloorInfo `json:"floors"`
	// Dialogue — граф диалога с копией №7 (§18.3): узлы и варианты из файла
	// уровня; у арены пуст.
	Dialogue map[string]dlgNode `json:"dialogue"`

	// props — типизированные пропсы (заполняет parseProps до validate,
	// чтобы validate проверял связи door.to / cable.from-to).
	props []mapProp
}

// mapProp — один проп карты (§12.3). Поля используются по kind: кабель —
// ребро сети from→to с полилинией points (без точек — прямой сегмент между
// устройствами, удобно для мини-карт в тестах); дверь — size [w,h,depth] и
// axis (ось панели, для рендера клиента), to — switch «коротким кабелем».
type mapProp struct {
	Kind   string       `json:"kind"`
	ID     string       `json:"id"`
	Pos    [3]float64   `json:"pos"`
	Radius float64      `json:"radius"` // radio
	Size   [3]float64   `json:"size"`   // door, gas (§14.2), fire (§14.6.1)
	Axis   string       `json:"axis"`   // door
	To     string       `json:"to"`     // door|gas|valve → switch; fire → valve
	From   string       `json:"from"`   // cable
	Points [][3]float64 `json:"points"` // cable
	BW     float64      `json:"bw"`     // cable: пропускная способность, МБ/с (§16.3; 0 → дефолт по kind)
	// Backplane — switch: суммарная шина транзита, МБ/с (§16.3; 0 → дефолт).
	Backplane float64 `json:"backplane"`
	// Locked — door: код-замок (§16.7, d3). Только код с клавиатуры.
	Locked bool `json:"locked"`
	// Yaw/Pitch — camera (§13.7 M6): стартовая ориентация объектива (рад);
	// дальше ориентация живёт на сервере устройства. 0/0 → «в центр карты»
	// достраивает клиент (карта — данные, направление — наблюдаемо).
	Yaw   float64 `json:"yaw"`
	Pitch float64 `json:"pitch"`
	// Code — door (кооп §18.4): код ЭТОЙ двери на её клавиатуре (арена
	// кодов в пропсах не несёт — там глобальный door_key §16.5).
	Code string `json:"code"`
	// Text — sign (кооп §18.2): надпись на панели (вывеска «Firebird.ai»,
	// таблички «СПУСК −N» у проёмов). Клиент рисует DynamicTexture.
	Text string `json:"text"`
	// Img — sign: картинка-ассет вместо текста (логотип на наружной стене,
	// §18.3); поворот — общее поле Yaw. Декор, состояния нет.
	Img string `json:"img"`
	// Drop — lift (§18.4): ход платформы вниз, м (шахта лифта 0 → −8);
	// 0 — один этаж. Speed — скорость платформы, м/с (0 — аренная 2,8).
	Drop  float64 `json:"drop"`
	Speed float64 `json:"speed"`
	// Call — liftbtn (§18.4): кнопка ВЫЗОВА у шахты (не на платформе):
	// подгоняет кабину к этажу кнопки.
	Call bool `json:"call"`
	// Needs — door/lift (§18.4): id рубильника, без питания которого
	// замок и лифт не отвечают.
	Needs string `json:"needs"`
	// Mode — ловушка (§18.8): "sensor" — цикл по датчику тела; иначе
	// автоцикл. Phase — сдвиг автоцикла, с (чередование соседних полос).
	Mode  string  `json:"mode"`
	Phase float64 `json:"phase"`
	// Lock / Arm — laser (§18.8): двери, которые закрывает тревога, и
	// ловушки, которые она включает. Style — zap: "steam" даёт пар вместо
	// разряда (тот же класс). Patrol — droidport: маршрут патруля [x,z].
	Lock   []string     `json:"lock"`
	Arm    []string     `json:"arm"`
	Style  string       `json:"style"`
	Patrol [][2]float64 `json:"patrol"`
	// OnPlatform — liftbtn (§18.2, решение владельца 2026-11-29): кнопка
	// стоит на самой платформе и ездит с ней; нажать может только тот, кто
	// стоит на платформе. Корпус такой кнопки — не препятствие (платформа
	// едет, статический бокс остался бы висеть в шахте).
	OnPlatform bool `json:"onPlatform"`
	// Sleep — turret (§18.11, идея владельца 2026-12-05 «хакер перепрошивает
	// турель, она его защищает»): обесточена — ни у кого и у ИИ не стреляет;
	// начинает бить чужих для хозяина только после trojan игрока.
	Sleep bool `json:"sleep"`
	// Local — сервер (§18.11, решение владельца 2026-12-05 «закрыть доступ
	// с улицы»): локальный сегмент — доступен только с точки входа,
	// подключённой к нему напрямую (иначе ядро взламывалось по стволу с
	// радио на улице, без спуска на −8; firewall не спасал бы: видимое
	// устройство всегда можно взять trojan'ом).
	Local bool `json:"local"`
	// Reusable — lift (§18.2): многоразовый лифт между двумя этажами
	// (ход вниз/вверх по кнопкам); без флага — «один спуск за матч» (§16.12).
	Reusable bool `json:"reusable"`
	// Disables — relay (§18.5): ловушки (gas/fire/valve/bridge), которые
	// навсегда отключает уничтожение этого реле.
	Disables []string `json:"disables"`
	// CodeLen — door (§18.6): длина кода; сам код сервер генерирует на матч
	// (в файле уровня кодов нет). CodeGroup — двери одной группы открываются
	// одним кодом (две лестничные клетки этажа).
	CodeLen   int    `json:"codeLen"`
	CodeGroup string `json:"codeGroup"`
	// Freeze — keypad (§18.6): после неверного кода панель заморожена на
	// столько секунд целиком (у всех игроков); 0 — только анти-флуд §16.7.
	Freeze float64 `json:"freeze"`
	// Holds — archive (§18.3): дверь, которую держит копия №7 до пятнашек.
	Holds string `json:"holds"`
	// Gives / Part / Text — note (§18.6): что даёт записка — id замка или
	// группа кода; для кода лифта — какие разряды (0-based); Text — заголовок.
	Gives string `json:"gives"`
	Part  []int  `json:"part"`
}

// coopWaveSpec — волны этажа из файла уровня (§18.7): base — размер волны
// при одном игроке (×(0.5 + 0.5·n)), mix — состав скаут/страж/колосс в
// процентах.
type coopWaveSpec struct {
	Base int    `json:"base"`
	Mix  [3]int `json:"mix"`
}

// coopFloorInfo — этаж в файле уровня (§18.2). N — настоящий номер (1, 0,
// −1…−8; он же в протоколе), Y — верх пола, Label — подпись HUD. Spawn —
// чекпойнт (респаун), Safe — прямоугольники [x0, z0, x1, z1], куда дроиды
// не заходят. Key — точка, где лежит код следующего шлюза, Goal — выход с
// этажа (на −8 — ядро): по ним клиент ведёт указатель цели.
type coopFloorInfo struct {
	N     int          `json:"n"`
	Label string       `json:"label"`
	Y     float64      `json:"y"`
	Name  string       `json:"name"`
	Obj   string       `json:"obj"`
	Story string       `json:"story"`
	Spawn [][3]float64 `json:"spawn"`
	Safe  [][4]float64 `json:"safe"`
	Key   [3]float64   `json:"key"`
	Goal  [3]float64   `json:"goal"`
	Wave  coopWaveSpec `json:"wave"`
	// Gate — механизм спуска на этом этаже (§18.6, ревизия 2026-12-19):
	// pass — пропуск у носителя в волне, relay — расстрелять реле (gives),
	// breaker — включить рубильник (gives); пусто — этаж без механизма.
	Gate string `json:"gate"`
}

// codeGroupExists — есть ли в карте дверь с такой группой кода.
func codeGroupExists(m *gameMap, group string) bool {
	for _, p := range m.props {
		if p.Kind == "door" && p.CodeLen > 0 && codeGroupOf(p) == group {
			return true
		}
	}
	return false
}

// parseGameMap — парсинг + валидация: карта встроенная, ошибка означает
// сломанный билд, поэтому вызывается один раз на старте.
func parseGameMap(data []byte) (*gameMap, error) {
	var m gameMap
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	if err := m.parseProps(); err != nil {
		return nil, err
	}
	if err := m.validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// parseProps — типизация сырых пропсов: kind известен, id непуст и уникален.
func (m *gameMap) parseProps() error {
	ids := map[string]bool{}
	for i, raw := range m.Props {
		b, err := json.Marshal(raw)
		if err != nil {
			return fmt.Errorf("map: prop %d: %w", i, err)
		}
		var p mapProp
		if err := json.Unmarshal(b, &p); err != nil {
			return fmt.Errorf("map: prop %d: %w", i, err)
		}
		switch p.Kind {
		case "terminal", "radio", "switch", "door", "gas", "fire", "valve", "camera", "cable", "srv", "keypad", "safe", "physafe", "lift", "liftbtn",
			// кооп «СПУСК» (§18): ЭМИ-излучатель (сеть), реле-ловушка, мост,
			// бездна, дроид-порт, терминал-архив, ядро (последние — физика/декор)
			"emp", "relay", "bridge", "pit", "droidport", "archive", "core",
			// улица-подъезд (§18.2, ревью «улица пустая, вход не читается»):
			// вывеска, рамка-сканер, фонари, машины/контейнеры, разметка
			"sign", "arch", "lamp", "car", "crate", "stripe",
			// записка (§18.6): физический источник кода, вне сети
			"note",
			// рубильник (§18.4): сетевой выключатель питания — любой класс
			// включить space'ом, хакер — ctrl
			"breaker",
			// ловушки (§18.8): сетевые контроллеры, физика — на world.cp
			"crusher", "trapdoor", "compactor", "mine", "turret", "zap", "laser", "emptrap", "flood",
			// слив затопляемой камеры — контроллер, как клапан
			"drain",
			// финал (§18.11): кассета с копией весов (физический объект, вне
			// сети) и зона эвакуации на улице (площадь, не препятствие)
			"tape", "extract":
		default:
			return fmt.Errorf("map: prop %d: unknown kind %q", i, p.Kind)
		}
		if p.ID == "" || ids[p.ID] {
			return fmt.Errorf("map: prop %d: empty or duplicate id %q", i, p.ID)
		}
		ids[p.ID] = true
		m.props = append(m.props, p)
	}
	return nil
}

func (m *gameMap) validate() error {
	if m.Name == "" {
		return fmt.Errorf("map: empty name")
	}
	for i, b := range m.Bounds {
		if !(b > 0) || math.IsNaN(b) {
			return fmt.Errorf("map: bad bounds[%d]=%v", i, b)
		}
	}
	if len(m.Colliders) == 0 {
		return fmt.Errorf("map: no colliders")
	}
	for i, c := range m.Colliders {
		for ax := 0; ax < 3; ax++ {
			if !(c.Min[ax] < c.Max[ax]) || math.IsNaN(c.Min[ax]) || math.IsNaN(c.Max[ax]) {
				return fmt.Errorf("map: collider %d bad on axis %d: %v..%v", i, ax, c.Min[ax], c.Max[ax])
			}
		}
	}
	// В коопе команда одна (§18.1): спавны команды 1 не обязательны.
	for _, team := range []string{"0", "1"} {
		if len(m.Spawns[team]) == 0 && !(m.Mode == "coop" && team == "1") {
			return fmt.Errorf("map: no spawns for team %s", team)
		}
		for i, s := range m.Spawns[team] {
			for ax := 0; ax < 3; ax++ {
				if s[ax] < 0 || s[ax] > m.Bounds[ax] {
					return fmt.Errorf("map: spawn %s[%d] out of bounds", team, i)
				}
			}
		}
	}
	stairs := 0
	for _, c := range m.Colliders {
		if c.Kind == "stair" {
			stairs++
			if c.Max[1]-c.Min[1] > 0.5+1e-9 {
				return fmt.Errorf("map: stair %v higher than 0.5 (autostep is 0.55)", c)
			}
		}
	}
	if stairs == 0 {
		return fmt.Errorf("map: no stairs — second floor unreachable")
	}
	if err := m.validateProps(); err != nil {
		return err
	}
	return m.validateFloors()
}

// inXZ — точка в горизонтальных пределах карты и с конечной высотой (у
// подземных этажей y отрицательный — в bounds только верх здания).
func (m *gameMap) inXZ(p [3]float64) bool {
	for _, ax := range []int{0, 1, 2} {
		if math.IsNaN(p[ax]) || math.IsInf(p[ax], 0) {
			return false
		}
	}
	return p[0] >= 0 && p[0] <= m.Bounds[0] && p[2] >= 0 && p[2] <= m.Bounds[2]
}

// validateFloors — блок floors кооп-карты (§18.2): у арены пуст; у коопа не
// меньше двух этажей, номера уникальны, чекпойнт и цель — в пределах карты,
// безопасные зоны — прямоугольники, состав волн — 100 %. Список
// упорядочивается по номеру сверху вниз: индекс этажа в нём — его глубина.
func (m *gameMap) validateFloors() error {
	if len(m.Floors) == 0 {
		if m.Mode == "coop" {
			return fmt.Errorf("map: coop map has no floors")
		}
		return nil
	}
	seen := map[int]bool{}
	for i := range m.Floors {
		f := &m.Floors[i]
		if seen[f.N] {
			return fmt.Errorf("map: duplicate floor n=%d", f.N)
		}
		seen[f.N] = true
		if f.Label == "" || f.Name == "" {
			return fmt.Errorf("map: floor %d needs label and name", f.N)
		}
		if len(f.Spawn) == 0 || !m.inXZ(f.Goal) {
			return fmt.Errorf("map: floor %d needs spawn and goal", f.N)
		}
		for _, s := range f.Spawn {
			if !m.inXZ(s) {
				return fmt.Errorf("map: floor %d spawn %v out of bounds", f.N, s)
			}
		}
		if f.Key != ([3]float64{}) && !m.inXZ(f.Key) {
			return fmt.Errorf("map: floor %d key %v out of bounds", f.N, f.Key)
		}
		for _, r := range f.Safe {
			if !(r[0] < r[2] && r[1] < r[3]) || math.IsNaN(r[0]) || math.IsNaN(r[3]) {
				return fmt.Errorf("map: floor %d bad safe rect %v", f.N, r)
			}
		}
		if f.Wave.Base < 0 || f.Wave.Base > 50 || (f.Wave.Base > 0 && f.Wave.Mix[0]+f.Wave.Mix[1]+f.Wave.Mix[2] != 100) {
			return fmt.Errorf("map: floor %d bad wave %+v", f.N, f.Wave)
		}
	}
	sort.Slice(m.Floors, func(i, j int) bool { return m.Floors[i].N > m.Floors[j].N })
	return nil
}

// validateProps — связи M2-пропсов (§12.3): дверь ссылается на switch,
// кабель — на устройства (не на другие кабели), размеры двери осмысленны.
func (m *gameMap) validateProps() error {
	kinds := map[string]string{} // id → kind
	for _, p := range m.props {
		kinds[p.ID] = p.Kind
	}
	for _, p := range m.props {
		switch p.Kind {
		case "terminal", "radio", "switch", "camera", // §13.7: камера — точечное устройство в bounds
			"emp", "relay", "droidport", "archive", "core": // кооп §18: точечные объекты в bounds
			// relay: gives — группа кода шлюза, которую реле открывает (§18.6)
			if p.Kind == "relay" && p.Gives != "" && !codeGroupExists(m, p.Gives) {
				return fmt.Errorf("map: relay %s gives unknown code group %q", p.ID, p.Gives)
			}
			for ax := 0; ax < 3; ax++ {
				// Y может быть отрицательным: подземные этажи «СПУСКА» уходят
				// вниз от земли (bounds — высота только сверху)
				if math.IsNaN(p.Pos[ax]) || p.Pos[ax] > m.Bounds[ax] || (ax != 1 && p.Pos[ax] < 0) {
					return fmt.Errorf("map: prop %s pos out of bounds: %v", p.ID, p.Pos)
				}
			}
		case "keypad": // §18.6: клавиатура ведёт к двери; с codeLen — свой код (код выхода)
			if kinds[p.To] != "door" {
				return fmt.Errorf("map: keypad %s must reference a door via \"to\", got %q", p.ID, p.To)
			}
			if p.CodeLen < 0 || p.CodeLen > 8 {
				return fmt.Errorf("map: keypad %s bad codeLen %d", p.ID, p.CodeLen)
			}
		case "pit": // §18.2: бездна — объём сброса, size обязателен
			for ax := 0; ax < 3; ax++ {
				if !(p.Size[ax] > 0) || math.IsNaN(p.Size[ax]) {
					return fmt.Errorf("map: pit %s bad size %v", p.ID, p.Size)
				}
			}
		case "bridge": // §18.2: мост — платформа size [w, thick, d]
			for ax := 0; ax < 3; ax++ {
				if !(p.Size[ax] > 0) || math.IsNaN(p.Size[ax]) {
					return fmt.Errorf("map: bridge %s bad size %v", p.ID, p.Size)
				}
			}
		case "door":
			for ax := 0; ax < 3; ax++ {
				if !(p.Size[ax] > 0) || math.IsNaN(p.Size[ax]) {
					return fmt.Errorf("map: door %s bad size %v", p.ID, p.Size)
				}
			}
			if p.Axis != "x" && p.Axis != "z" {
				return fmt.Errorf("map: door %s axis must be \"x\"|\"z\", got %q", p.ID, p.Axis)
			}
			if kinds[p.To] != "switch" {
				return fmt.Errorf("map: door %s must reference a switch via \"to\", got %q", p.ID, p.To)
			}
			if p.CodeLen < 0 || p.CodeLen > 8 {
				return fmt.Errorf("map: door %s bad codeLen %d", p.ID, p.CodeLen)
			}
			if p.Needs != "" && kinds[p.Needs] != "breaker" {
				return fmt.Errorf("map: door %s needs unknown breaker %q", p.ID, p.Needs)
			}
		case "drain": // §18.8: слив — как клапан
			if !m.inXZ(p.Pos) || kinds[p.To] != "switch" {
				return fmt.Errorf("map: drain %s needs pos in bounds and a switch in \"to\"", p.ID)
			}
		case "crusher", "trapdoor", "compactor", "mine", "turret", "zap", "laser", "emptrap", "flood":
			// §18.8: ловушка — точка в bounds с габаритом, в сети — как клапан
			if !m.inXZ(p.Pos) {
				return fmt.Errorf("map: %s %s pos out of bounds: %v", p.Kind, p.ID, p.Pos)
			}
			for ax := 0; ax < 3; ax++ {
				if !(p.Size[ax] > 0) || math.IsNaN(p.Size[ax]) {
					return fmt.Errorf("map: %s %s bad size %v", p.Kind, p.ID, p.Size)
				}
			}
			if kinds[p.To] != "switch" {
				return fmt.Errorf("map: %s %s must reference a switch via \"to\", got %q", p.Kind, p.ID, p.To)
			}
			for _, id := range append(append([]string{}, p.Disables...), p.Lock...) {
				if kinds[id] == "" {
					return fmt.Errorf("map: %s %s references unknown %q", p.Kind, p.ID, id)
				}
			}
		case "breaker": // §18.4: рубильник в сети — как клапан, и в bounds
			// gives — группа кода шлюза, которую рубильник открывает (§18.6)
			if p.Gives != "" && !codeGroupExists(m, p.Gives) {
				return fmt.Errorf("map: breaker %s gives unknown code group %q", p.ID, p.Gives)
			}
			if kinds[p.To] != "switch" {
				return fmt.Errorf("map: breaker %s must reference a switch via \"to\", got %q", p.ID, p.To)
			}
			if !m.inXZ(p.Pos) {
				return fmt.Errorf("map: breaker %s pos out of bounds: %v", p.ID, p.Pos)
			}
		case "lift":
			if p.Speed < 0 || p.Drop < 0 {
				return fmt.Errorf("map: lift %s bad speed/drop", p.ID)
			}
			if p.Needs != "" && kinds[p.Needs] != "breaker" {
				return fmt.Errorf("map: lift %s needs unknown breaker %q", p.ID, p.Needs)
			}
		case "note": // §18.6: записка — точечный объект в bounds и с адресатом кода
			if p.Gives == "" {
				return fmt.Errorf("map: note %s must say what it gives", p.ID)
			}
			if !m.inXZ(p.Pos) {
				return fmt.Errorf("map: note %s pos out of bounds: %v", p.ID, p.Pos)
			}
		case "gas":
			// §14.2: газовая ловушка — объём-ловушка: size [w,h,d] обязателен,
			// to → switch (клапан — сетевое устройство, как дверь). Axis не
			// нужен: ориентация объёма не влияет ни на что на сервере.
			for ax := 0; ax < 3; ax++ {
				if !(p.Size[ax] > 0) || math.IsNaN(p.Size[ax]) {
					return fmt.Errorf("map: gas %s bad size %v", p.ID, p.Size)
				}
			}
			if kinds[p.To] != "switch" {
				return fmt.Errorf("map: gas %s must reference a switch via \"to\", got %q", p.ID, p.To)
			}
		case "valve":
			// §14.6.1: водяной клапан — сетевой контроллер огня, механика
			// газа: to → switch, кабель — отдельный проп (как у двери/газа).
			// Size не нужен — device-проп.
			if kinds[p.To] != "switch" {
				return fmt.Errorf("map: valve %s must reference a switch via \"to\", got %q", p.ID, p.To)
			}
		case "fire":
			// §14.6.1 (ревизия v1): огонь — стихия, не устройство: size
			// обязателен; `to` → существующий клапан (его water open тушит
			// пул); `from` и кабель к огню запрещены (не сетевой конец).
			for ax := 0; ax < 3; ax++ {
				if !(p.Size[ax] > 0) || math.IsNaN(p.Size[ax]) {
					return fmt.Errorf("map: fire %s bad size %v", p.ID, p.Size)
				}
			}
			if p.From != "" {
				return fmt.Errorf("map: fire %s is not a network device: from must be absent", p.ID)
			}
			if kinds[p.To] != "valve" {
				return fmt.Errorf("map: fire %s must reference a valve via \"to\", got %q", p.ID, p.To)
			}
		case "cable":
			// §14.6.1: огонь не устройство — ребро к/от него недопустимо
			// (иначе buildCyber схлопнется на nil при «прямом сегменте»).
			if p.From == p.To || kinds[p.From] == "" || kinds[p.To] == "" ||
				kinds[p.From] == "cable" || kinds[p.To] == "cable" ||
				kinds[p.From] == "fire" || kinds[p.To] == "fire" {
				return fmt.Errorf("map: cable %s bad endpoints %q..%q", p.ID, p.From, p.To)
			}
		}
	}
	return nil
}

// teamSpawns — точки спавна команды (0/1); пусто быть не может (validate).
func (m *gameMap) teamSpawns(team int) [][3]float64 {
	return m.Spawns[strconv.Itoa(team)]
}

// floorStep — расстояние между этажами карты (разность полов двух первых
// этажей); у одноэтажной карты — 6 м (шаг «Firebird.ai»).
func floorStep(m *gameMap) float64 {
	if len(m.Floors) > 1 {
		return m.Floors[0].Y - m.Floors[1].Y
	}
	return 6
}

// devText — поле text пропса-устройства по id ("" — нет пропса или текста):
// так опознают коммутатор цеха (text "factory") и тип патрульного дроида.
func (m *gameMap) devText(id string) string {
	for i := range m.props {
		if m.props[i].ID == id {
			return m.props[i].Text
		}
	}
	return ""
}
