package main

import "time"

// Классы и оружие — числа из ГДД §3.1/§3.3, менять только через ГДД.
type weapon struct {
	damage   int
	interval time.Duration // минимальный интервал между выстрелами
}

type classStats struct {
	hp     int
	speed  float64 // м/с
	weapon weapon
}

var classes = map[string]classStats{
	// sniper: ваншот всех, кроме heavy (2 выстрела) — ГДД §3.3; гейт
	// «сначала зум» — клиентский (авто-зум ×1.5 через 0.1 с в поле зрения).
	"sniper":  {hp: 100, speed: 5.5, weapon: weapon{damage: 150, interval: 1200 * time.Millisecond}},
	"assault": {hp: 125, speed: 6.5, weapon: weapon{damage: 10, interval: time.Second / 8}},
	"heavy":   {hp: 200, speed: 4.5, weapon: weapon{damage: 7, interval: time.Second / 12}},
	// hacker (§3.3): дефолт — пистолет; нож — переключение (Q, M2): melee
	// 1.8 м, 60 урона, 1.2 с, перерубает кабели (§12.1).
	"hacker": {hp: 100, speed: 6.0, weapon: weapon{damage: 18, interval: time.Second / 3}},
}

const defaultClass = "assault"

func classOr(cls string) (string, classStats) {
	if st, ok := classes[cls]; ok {
		return cls, st
	}
	return defaultClass, classes[defaultClass]
}

// histPosAt — позиция ног ago тиков назад (0 = текущая). Если истории мало
// (только заспавнился), отдаём самую старую известную.
func (pl *player) histPosAt(ago int) vec3 {
	if len(pl.posHist) == 0 {
		return pl.pos
	}
	i := len(pl.posHist) - 1 - ago
	if i < 0 {
		i = 0
	}
	return pl.posHist[i]
}

// keysState — клавиши из последнего input-сообщения. M2: interact (space) —
// edge-джек-ин у терминала/радио (§12.5).
type keysState struct {
	w, a, s, d, interact bool
}

// player — всё состояние игрока. Владелец — горутина комнаты (инвариант 2).
// pos — точка у ног; глаза = pos + eyeHeight.
type player struct {
	id   uint64
	name string
	team int
	cls  string
	host string // площадка клиента (location.host из join-кадра, §19.2); пусто у бота/гостя без host

	pos      vec3
	vy       float64
	grounded bool
	yaw      float64 // LH-конвенция Babylon: 0 = взгляд в +Z, рост по часовой сверху
	pitch    float64 // радианы, +вверх, кламп ±89°

	hp        int
	alive     bool
	respawnAt time.Time
	frags     int // личные фраги для таблицы конца матча (§3.3)

	diag       bool      // §15.40: игрок помечен держателем стенда — welcome.diag=1
	diagLastAt time.Time // §15.40: анти-спам приёма diagrec (не чаще 2 Гц)

	// posHist — недавние позиции ног (старая→новая), по одной за тик.
	// Lag compensation выстрелов (ГДД §9.4): клиент видит цель ~100 мс в
	// прошлом из-за интерполяции снапшотов, сервер проверяет и отмотанный AABB.
	posHist []vec3

	keys keysState

	lastShot         time.Time
	inputCount       int // анти-спам: не более maxInputRate в секунду
	inputWindowStart time.Time

	// Кибер-слой M2 (§12): состояние деки. Джекнутый стоит на месте и не
	// стреляет; progs — процессы на деке (честные очереди); scanned —
	// устройства, открытые своим portscan'ом (кибер-карта, туман войны).
	jacked        bool
	jackHost      *device
	jacking       *device // устройство, у которого ставится канал джек-ина (§12.1 «дорогой вход»; nil = нет)
	jackT         float64 // прогресс установки канала, с
	progs         []*program
	items         []dataItem // MEM деки: скопированные данные (§16.1; смерть стирает)
	nextProgID    int
	scanned       map[string]bool
	prevInteract  bool                 // edge-детект space между тиками
	interactPulse bool                 // interact-импульс короче тика (кнопка ДЕЙСТВИЕ на таче) — защёлка нажатия до ближайшего тика
	enterAt       time.Time            // §16.7: анти-флуд кода на клавиатуре d3 (1/2 с)
	padFreeze     map[string]time.Time // §16.7/§18.6: клавиатура → до какой заморожена ЛИЧНО этому игроку
	carry         bool                 // §16.6: несёт PHYSAFE (×0.5 скорость, джек-ин нельзя)

	// §14.2 (rev 2026-11-21): отравление газом — объёмный DoT продлевает его,
	// после выхода яд продолжает жечь gasPoisonDPS ещё gasPoisonDur.
	gasPoisonUntil time.Time
	gasPoisonOwner uint64 // кто взвёл отравивший газ (атрибуция килла)

	// Кооп «СПУСК» (§18): bot != nil — запись принадлежит дроиду ИИ, а не
	// клиенту; dlg — открытый узел диалога с архивной копией; hurtAt —
	// последний полученный урон (база регена §18.1).
	bot           *droidAI
	dlg           string
	empBlockUntil time.Time // §18.8: ЭМИ-ловушка — до этого момента джек-ин закрыт
	protectUntil  time.Time // §18.11 casual: защита после респауна (урон не проходит, дроиды не целиваются)
	// avWorn — antivirus'ы хозяина, изношенные пока он был мёртв (§13.6):
	// alert'ы мёртвому не шлём (§5.5) — отдаются на респауне
	avWorn          []string
	dlgAt, puzzleAt time.Time
	hurtAt          time.Time
}

// avWornNote — износ antivirus'а пока хозяин был мёртв (§13.6, ред.
// 2026-12-24): мёртвому alert не шлём (§5.5) — запоминаем устройство.
func (pl *player) avWornNote(devID string) {
	for _, id := range pl.avWorn {
		if id == devID {
			return
		}
	}
	pl.avWorn = append(pl.avWorn, devID)
}

// padFrozenUntil — до какой заморожена клавиатура этому игроку (§18.6).
func (pl *player) padFrozenUntil(devID string) time.Time {
	if pl.padFreeze == nil {
		return time.Time{}
	}
	return pl.padFreeze[devID]
}

// padFreeze — заморозить клавиатуру этому игроку до until.
func (pl *player) setPadFreeze(devID string, until time.Time) {
	if pl.padFreeze == nil {
		pl.padFreeze = map[string]time.Time{}
	}
	pl.padFreeze[devID] = until
}
