package main

import (
	"fmt"
	"log"
	"math"
	"sort"
	"time"
)

// Дроиды ИИ (ГДД §18.7): записи *player с bot != nil. Сервер — источник
// истины: путь BFS по навигационной сетке (nav.go — считается из
// коллайдеров карты), стрельба — бросок точности по дистанции. Дроиды не
// покидают свой этаж и не заходят в безопасные зоны.

const (
	coopSightRange  = 24.0
	coopRepathEvery = 500 * time.Millisecond
	// coopDroidAim — задержка первого выстрела по вновь увиденной цели (§18.7,
	// ревизия 2026-12-31): как у турели (0,6 с); раньше дроид бил мгновенно
	coopDroidAim   = 500 * time.Millisecond
	coopFollowDist = 3.0 // союзный дроид держится в 3 м от хозяина
	coopNodeReach  = 0.2 // узел сетки (0,5 м) считается пройденным в 20 см
	// coopRoutesPerTick — бюджет поисков пути на тик. Дроиды пересчитывают
	// маршрут одновременно (у всех срок 500 мс от спауна), а поиск до
	// недостижимой цели заливает весь этаж (~5 мс, преследователь — все
	// этажи): без бюджета 13 маршрутов в одном тике = 63 мс при лимите 33 мс.
	// Преследователь стоит весь бюджет. Не успевшие пересчитаются в следующем
	// тике — идёт ли дроид по старому пути, решает droidMove.
	coopRoutesPerTick = 3
)

// droidType — v0-баланс дроидов (§18.3; править через ГДД).
type droidType struct {
	label    string
	hp       int
	speed    float64
	damage   int
	interval time.Duration
	rng      float64 // дальность стрельбы, м
	accNear  float64 // точность у 5 м
	accFar   float64 // точность на дальности
}

// Числа — таблица ГДД §18.7 (ревизия 2026-12-31: урон и точность снижены
// ~40 %, прежде скаут и страж имели одинаковый сырой урон 24 HP/с).
var droidTypes = map[string]droidType{
	"scout": {label: "СКАУТ", hp: 60, speed: 7.0, damage: 4, interval: 250 * time.Millisecond, rng: 12, accNear: 0.45, accFar: 0.20},
	"guard": {label: "СТРАЖ", hp: 125, speed: 4.2, damage: 6, interval: 333 * time.Millisecond, rng: 22, accNear: 0.50, accFar: 0.25},
	"tank":  {label: "КОЛОСС", hp: 220, speed: 2.6, damage: 16, interval: 1250 * time.Millisecond, rng: 18, accNear: 0.60, accFar: 0.30},
}

var droidKinds = []string{"scout", "guard", "tank"}

// droidAI — состояние ИИ и «жизни» дроида.
type droidAI struct {
	kind       string
	floor      int
	path       []navPt
	pathAt     int
	repathAt   time.Time
	lastShot   time.Time
	aimTarget  uint64    // цель, на которую дроид навёлся (0 — цели нет)
	aimUntil   time.Time // первый выстрел по новой цели — не раньше (coopDroidAim)
	stunUntil  time.Time // ЭМИ-оглушение (§18.6)
	ally       bool      // перепрошит (rootkit, §18.7): team 0, слушается хозяина
	owner      uint64    // хакер, перепрошивший дроида
	deadAt     time.Time
	told       bool   // код шлюза уже извлечён из памяти
	aiDefender bool   // это ИИ-защитник (§18.10), а не дроид: тела нет
	chaser     bool   // преследователь погони (§18.11): идёт за носителем через этажи
	pass       string // §18.6: группа кода шлюза — дроид «носитель пропуска»; смерть отдаёт код команде
	// анти-застревание: узел, к которому дроид не может подойти физически
	// (сетка считает опору «накрытой», а корпус в щель не лезет), закрыт
	// до avoid[n]; stuckAt/stuckPos — с каких пор дроид не сдвигается
	avoid    map[navPt]time.Time
	stuckAt  time.Time
	stuckPos vec3
	// patrol — маршрут патруля (§18.7): [][x,z] из пропса порта; пока дроид не
	// увидел цель, ходит по нему; patrolAt — к какому пункту идёт
	patrol   [][2]float64
	patrolAt int
}

// coopHumans — число людей в комнате (дроиды не в счёт).
func (w *world) coopHumans() int {
	n := 0
	for _, pl := range w.players {
		if pl.bot == nil {
			n++
		}
	}
	return n
}

// coopPorts — дроид-порты этажа (kind droidport).
func (w *world) coopPorts(f int) []vec3 {
	var out []vec3
	for _, p := range w.m.props {
		if p.Kind == "droidport" && w.coopFloorOf(p.Pos[1]) == f {
			out = append(out, vec3(p.Pos))
		}
	}
	return out
}

// spawnWave — волна этажа (§18.7): размер = база × 0,4 × n (w.waveSize,
// n — игроки (1..4); база и состав — из файла уровня; спавн из портов, дальние
// от игроков первыми. Возвращает число заспавненных дроидов.
func (w *world) spawnWave(f int, humans int) int {
	spec := &w.m.Floors[f].Wave
	if humans < 1 {
		humans = 1
	}
	if humans > 4 {
		humans = 4
	}
	n := w.waveSize(spec.Base, humans) // с множителем сложности (roomcfg.go)
	if f >= 5 && w.coopFactoryHeld() {
		// §18.7: коммутатор цеха (−4) наш — волны глубже вдвое меньше
		n = (n + 1) / 2
	}
	ports := w.coopPorts(f)
	if len(ports) == 0 || n <= 0 {
		return 0
	}
	type far struct {
		pos  vec3
		dist float64
	}
	ranked := make([]far, 0, len(ports))
	for _, p := range ports {
		best := math.Inf(1)
		for _, pl := range w.players {
			if pl.bot != nil {
				continue
			}
			if d := pl.pos.sub(p).length(); d < best {
				best = d
			}
		}
		ranked = append(ranked, far{p, best})
	}
	sort.Slice(ranked, func(i, j int) bool { return ranked[i].dist > ranked[j].dist })
	for i := 0; i < n; i++ {
		p := ranked[i%len(ranked)].pos
		// разброс внутри клетки, чтобы волна не стояла в точке
		p = p.add(vec3{(w.cp.rnd.Float64() - 0.5) * 1.6, 0, (w.cp.rnd.Float64() - 0.5) * 1.6})
		kind := droidPickKind(spec.Mix, w.cp.rnd.Float64()*100)
		if kind == "tank" && w.coopTankAlive(f) {
			kind = "guard" // §18.7: колосс на этаже — один живой
		}
		if i == 0 && w.coopPassNeeded(f) {
			kind = "guard" // носитель пропуска — заметный: крупнее разведчика
		}
		b := w.spawnDroid(kind, f, p)
		if i == 0 && w.coopPassNeeded(f) {
			b.bot.pass = w.cp.groups[w.coopNextFloor(f)]
		}
	}
	log.Printf("coop: floor %d wave %d droids", f+1, n)
	return n
}

// coopTankAlive — есть ли живой колосс на этаже f.
func (w *world) coopTankAlive(f int) bool {
	for _, pl := range w.players {
		if pl.bot != nil && pl.alive && pl.bot.kind == "tank" && pl.bot.floor == f && pl.team == 1 {
			return true
		}
	}
	return false
}

// coopPassNeeded — этаж открывает спуск пропуском (gate:"pass", §18.6), код
// ещё не известен и живого носителя на этаже нет: первый дроид волны —
// носитель. Записок у шлюзов больше нет (ревью владельца 2026-12-19
// «эти записочки это как-то тупо»).
func (w *world) coopPassNeeded(f int) bool {
	if f < 0 || f >= len(w.m.Floors) || w.m.Floors[f].Gate != "pass" {
		return false
	}
	g := w.coopNextGroup(f)
	if g == "" || w.cp.known[g] {
		return false
	}
	for _, pl := range w.players {
		if pl.bot != nil && pl.alive && pl.bot.pass == g {
			return false
		}
	}
	return true
}

// coopPassTick — носитель убит (кем угодно): пропуск поднят — команда
// узнаёт код шлюза. Смерть носителя бывает в пяти местах (бой, ловушки,
// бездна), поэтому проверка — одной проходкой по тикам.
func (w *world) coopPassTick() {
	for _, pl := range w.players {
		if pl.bot == nil || pl.alive || pl.bot.pass == "" {
			continue
		}
		g := pl.bot.pass
		pl.bot.pass = ""
		if next := w.coopFloorIndexOfGroup(g); next >= 0 {
			w.coopReveal(g, fmt.Sprintf("ПРОПУСК · КОД ШЛЮЗА %s", w.m.Floors[next].Label))
			log.Printf("coop: pass %s taken on floor %d", g, w.m.Floors[pl.bot.floor].N)
			// в кармане носителя подземного этажа — обрывок кода лифта:
			// «мясной» путь к шахте (записок-обрывков больше нет, §18.6);
			// носители на −3, −4, −7 дают все три разряда
			if pl.bot.floor >= 2 {
				for part := 0; part < 3; part++ {
					if w.cp.shaftParts&(1<<part) == 0 {
						w.coopRevealShaft(part, "В КАРМАНЕ НОСИТЕЛЯ · ОБРЫВОК КОДА ЛИФТА")
						break
					}
				}
			}
		}
	}
}

// coopFloorIndexOfGroup — индекс этажа, на котором стоят двери группы.
func (w *world) coopFloorIndexOfGroup(g string) int {
	for f, gr := range w.cp.groups {
		if gr == g {
			return f
		}
	}
	return -1
}

// coopUnlockGroup — механизм шлюза сработал (реле разбито, рубильник
// включен): команда узнаёт код группы, и двери группы открываются навсегда.
func (w *world) coopUnlockGroup(g, title string) {
	if g == "" || w.cp.codes[g] == "" {
		return
	}
	w.coopReveal(g, title)
	for id, d := range w.cyber.devices {
		if d.kind == "door" && d.codeGroup == g && (d.locked || !d.open) {
			d.locked = false
			d.open = true
			log.Printf("coop: gate %s open (%s)", id, title)
		}
	}
}

// droidPickKind — тип по процентному составу волны.
func droidPickKind(mix [3]int, r float64) string {
	for i, k := range droidKinds {
		if r < float64(mix[i]) {
			return k
		}
		r -= float64(mix[i])
	}
	return "guard"
}

var droidSeq = map[string]int{}

// spawnDroid — дроид как *player в общем списке тел.
func (w *world) spawnDroid(kind string, f int, pos vec3) *player {
	t := droidTypes[kind]
	w.cp.nextBot++
	droidSeq[kind]++
	id := coopBotIDBase + w.cp.nextBot
	b := &player{
		id: id, name: fmt.Sprintf("%s-%d", t.label, droidSeq[kind]), team: 1, cls: "assault",
		pos: pos, grounded: true, hp: w.droidHP(t.hp), alive: true, // HP × сложность
		bot: &droidAI{kind: kind, floor: f},
	}
	w.players[id] = b
	return b
}

// droidEnemyOf — живые противники дроида на его этаже.
func (w *world) droidEnemyOf(b *player) []*player {
	var out []*player
	f := b.bot.floor
	for _, pl := range w.players {
		// преследователь видит цель на любом этаже (погоня §18.11)
		if pl.id == b.id || !pl.alive || pl.team == b.team || pl.protected(w.now()) || (!b.bot.chaser && w.coopFloorOf(pl.pos[1]) != f) {
			continue
		}
		// safe-зона — убежище, кроме лестничных клеток: на лестнице и
		// площадке дроиды и преследователи стреляют (плейтест 2027-01-01
		// «боты все еще не стреляют когда я на лестничной площадке спускаюсь
		// или поднимаюсь»); респаун защищает coopSpawnProtect (3 с). Убежища
		// без лестниц (угловые укрытия и карман спавна на 0-м этаже, зона
		// ядра на −8) — по-прежнему не цель.
		if ef := w.coopFloorOf(pl.pos[1]); ef < len(w.m.Floors) &&
			w.coopInSafe(ef, pl.pos[0], pl.pos[2]) && !w.coopInStairSafe(ef, pl.pos[0], pl.pos[2]) {
			continue
		}
		out = append(out, pl)
	}
	return out
}

// droidTick — ИИ дроида: оглушённый стоит; враг в прямой видимости на
// дальности → стрельба; иначе путь BFS к ближайшему противнику (союзный —
// к хозяину, если отстал).
func (w *world) droidTick(b *player, now time.Time) {
	ai := b.bot
	typ := droidTypes[ai.kind]
	w.coopEMPField(b, now)
	if now.Before(ai.stunUntil) {
		return
	}
	eyes := b.pos.add(vec3{0, eyeHeight, 0})
	var target, move *player
	best := math.Inf(1)
	for _, e := range w.droidEnemyOf(b) {
		c := e.pos.add(vec3{0, playerHeight / 2, 0})
		d := c.sub(eyes).length()
		if d >= best || d > coopSightRange {
			continue
		}
		if w.segmentBlockedAll(eyes, c) {
			continue
		}
		best, target = d, e
	}
	if ai.ally {
		if target == nil {
			if o, ok := w.players[ai.owner]; ok && o.alive && o.pos.sub(b.pos).length() > coopFollowDist {
				move = o
			}
		}
	} else {
		move = target
		if move == nil && ai.chaser {
			move = w.coopHeistTarget() // погоня: за носителем через этажи
		}
		if move == nil {
			move = w.droidNearestHuman(b)
		}
		// тревога (§18.7): вне прямой видимости дроид идёт к точке тревоги
		if move == nil {
			if spot, ok := w.alarmTarget(ai.floor, now); ok {
				w.droidMove(b, spot, typ.speed, now)
				return
			}
		}
	}
	if target != nil && target.id != ai.aimTarget {
		ai.aimTarget, ai.aimUntil = target.id, now.Add(w.aimDelay()) // задержка × сложность
	} else if target == nil {
		ai.aimTarget = 0
	}
	if target != nil && best <= typ.rng {
		c := target.pos.add(vec3{0, playerHeight / 2, 0})
		rel := c.sub(eyes)
		b.yaw = math.Atan2(rel[0], rel[2])
		b.pitch = clampPitch(math.Atan2(rel[1], math.Hypot(rel[0], rel[2])))
		w.droidShoot(b, target)
		return
	}
	if move != nil {
		if w.droidMove(b, move.pos, typ.speed, now) {
			return
		}
		// пути нет (цель в safe-зоне или за закрытой дверью): не кемпим
		// проём — падаем в патруль, пока цель не станет достижимой
		// (плейтест 2026-12-29: «столпились в двери entry-s все и стоят»)
	}
	// патруль (§18.7): врагов не видно и тревоги нет — по своему маршруту
	if len(ai.patrol) > 0 {
		wpt := ai.patrol[ai.patrolAt]
		if math.Hypot(wpt[0]-b.pos[0], wpt[1]-b.pos[2]) < 0.6 {
			ai.patrolAt = (ai.patrolAt + 1) % len(ai.patrol)
			wpt = ai.patrol[ai.patrolAt]
		}
		w.droidMove(b, vec3{wpt[0], b.pos[1], wpt[1]}, typ.speed*0.55, now)
	}
}

// coopEMPField — враждебный дроид в радиусе действующего ЭМИ-поля (§18.6)
// оглушён до конца поля, в какой бы момент он ни вошёл.
func (w *world) coopEMPField(b *player, now time.Time) {
	if b.team != 1 || b.bot.ally || len(w.cp.empFields) == 0 {
		return
	}
	live := w.cp.empFields[:0]
	for _, f := range w.cp.empFields {
		if !now.Before(f.until) {
			continue // поле погасло
		}
		live = append(live, f)
		if b.pos.sub(f.dev.pos).length() <= empRadius && b.bot.stunUntil.Before(f.until) {
			b.bot.stunUntil = f.until
		}
	}
	w.cp.empFields = live
}

// droidNearestHuman — ближайший живой человек на этаже дроида.
func (w *world) droidNearestHuman(b *player) *player {
	var best *player
	bd := math.Inf(1)
	for _, pl := range w.players {
		if pl.bot != nil || !pl.alive || pl.protected(w.now()) || w.coopFloorOf(pl.pos[1]) != b.bot.floor {
			continue
		}
		// игрок в safe-зоне для дроида не существует: иначе волны стекаются к
		// выходу с чекпойнта и кемпят там (стрелять не могут, но встречают
		// всех выходящих). Лестничные клетки теперь не убежище от стрельбы
		// (droidEnemyOf, рев. 2027-01-01), но целенаправленно дроид туда не
		// идёт — стреляет только по видимости, чтобы не возвращать толпу у
		// двери; преследователь идёт за носителем отдельно (§18.11)
		if f := w.coopFloorOf(pl.pos[1]); w.coopInSafe(f, pl.pos[0], pl.pos[2]) {
			continue
		}
		if d := pl.pos.sub(b.pos).length(); d < bd {
			bd, best = d, pl
		}
	}
	return best
}

// droidChaseAllow — фильтр преследователя (§18.11): все этажи (сетка связана
// лестницами). На этажах 0 и 1 safe-зоны требуют обхода, кроме лестничных
// клеток: это единственные связки 0↔1 и −1↔0, и без них преследователь
// «зависал» прямо над/под игроком, не видя его и не стреляя (плейтест
// 2027-01-01; под землёй лестничные safe-зоны уже были открыты). Убежища
// (четыре угловых на улице), карман спавна и прочие safe-зоны остаются
// закрыты; в игрока в safe-зоне преследователь не стреляет (droidEnemyOf).
func (w *world) droidChaseAllow(n navPt) bool {
	f := w.coopFloorOf(n.y())
	if f < len(w.m.Floors) && w.m.Floors[f].N >= 0 &&
		w.coopInSafe(f, n.x(), n.z()) && !w.coopInStairSafe(f, n.x(), n.z()) {
		return false
	}
	return w.navDoorPassable(n)
}

// droidMove — шаг по маршруту к цели: путь BFS по навигационной сетке
// (свой этаж, вне безопасных зон), пересчёт 2 Гц; движение теми же осями и
// физикой, что у игроков (двери и геометрия — те же коллизии). Возвращает
// false, если маршрута к цели нет: вызывающий (droidTick) отступает в
// патруль — дроиды больше не кемпят проёмы дверей и границы safe-зон
// (плейтест 2026-12-29).
func (w *world) droidMove(b *player, to vec3, speed float64, now time.Time) bool {
	ai := b.bot
	g := w.cp.nav
	cur, ok := g.nodeNear(b.pos)
	if !ok {
		return false
	}
	cost := 1
	if ai.chaser {
		cost = coopRoutesPerTick
	}
	recomputed := false
	if (len(ai.path) == 0 || !now.Before(ai.repathAt)) && cost <= w.cp.routesLeft {
		w.cp.routesLeft -= cost
		allow := w.droidAllow(ai.floor)
		if ai.chaser {
			allow = w.droidChaseAllow // любые этажи, вне безопасных зон
		}
		if len(ai.avoid) > 0 {
			base := allow
			allow = func(n navPt) bool {
				if t, bad := ai.avoid[n]; bad && now.Before(t) {
					return false // физически недостижим — обходим
				}
				return base(n)
			}
		}
		ai.path = g.route(cur, to, allow)
		ai.pathAt = 1
		ai.repathAt = now.Add(coopRepathEvery)
		recomputed = true
	}
	if len(ai.path) <= 1 {
		// пути нет; после свежего пересчёта — точно недостижима (safe-зона,
		// закрытая дверь), иначе бюджет поисков этого тика кончился
		if recomputed {
			ai.path, ai.pathAt = nil, 0
		}
		return false
	}
	for ai.pathAt < len(ai.path)-1 {
		n := ai.path[ai.pathAt]
		if math.Hypot(n.x()-b.pos[0], n.z()-b.pos[2]) > coopNodeReach {
			break
		}
		ai.pathAt++
	}
	// застрял: секунду не сдвигался, хотя путь есть — следующий узел
	// физически недостижим, закрыт на 10 с и маршрут перевычисляется
	if math.Hypot(b.pos[0]-ai.stuckPos[0], b.pos[2]-ai.stuckPos[2]) < 0.05 {
		if now.Sub(ai.stuckAt) >= time.Second && ai.pathAt < len(ai.path)-1 {
			if ai.avoid == nil {
				ai.avoid = map[navPt]time.Time{}
			}
			ai.avoid[ai.path[ai.pathAt]] = now.Add(10 * time.Second)
			ai.path, ai.pathAt, ai.repathAt = nil, 0, time.Time{}
			ai.stuckAt = now
			return false // узел недостижим — ждём перевычисления
		}
	} else {
		ai.stuckAt, ai.stuckPos = now, b.pos
	}
	n := ai.path[ai.pathAt]
	wx, wz := n.x(), n.z()
	if last := ai.path[len(ai.path)-1]; ai.pathAt == len(ai.path)-1 && last.ix == g.key(to[0], to[2]).ix && last.iz == g.key(to[0], to[2]).iz {
		wx, wz = to[0], to[2] // цель достижима точно — идём в неё
	}
	dx, dz := wx-b.pos[0], wz-b.pos[2]
	d := math.Hypot(dx, dz)
	if d < 0.05 {
		return true // встали на конечный узел
	}
	step := speed * tickDT
	if step > d {
		step = d
	}
	ux, uz := dx/d, dz/d
	m := w.m
	blocked := w.doorBlocker(b)
	m.moveAxis(b, 0, ux*step, blocked)
	m.moveAxis(b, 2, uz*step, blocked)
	m.applyPhysics(b, tickDT, blocked)
	b.yaw = math.Atan2(ux, uz)
	b.pitch = 0
	return true
}

// droidShoot — выстрел дроида: не hitscan игрока, а бросок точности по
// дистанции (§18.3): попал — урон, всем — трассер shot (видно, откуда
// бьют).
func (w *world) droidShoot(b, t *player) {
	typ := droidTypes[b.bot.kind]
	now := w.now()
	if now.Before(b.bot.lastShot.Add(typ.interval)) || now.Before(b.bot.aimUntil) {
		return
	}
	b.bot.lastShot = now
	from := b.pos.add(vec3{0, eyeHeight, 0})
	tc := t.pos.add(vec3{0, playerHeight / 2, 0})
	d := tc.sub(from).length()
	k := math.Min(1, math.Max(0, (d-5)/(typ.rng-5)))
	hit := w.cp.rnd.Float64() < w.droidAcc(typ.accNear+(typ.accFar-typ.accNear)*k)
	to := tc
	if !hit {
		r := w.cp.rnd
		to = tc.add(vec3{(r.Float64() - 0.5) * 2.4, (r.Float64() - 0.5) * 1.8, (r.Float64() - 0.5) * 2.4})
	}
	shot := message{"t": "shot", "by": b.id, "hit": nil, "from": from.round2(), "to": to.round2()}
	if hit {
		shot["hit"] = t.id
		if t.bot != nil {
			t.hp -= typ.damage
			if t.hp <= 0 {
				t.hp, t.alive = 0, false
				t.bot.deadAt = now
				w.coopBotDied(t, b)
			}
		} else if w.damage(b, t, w.droidDMG(typ.damage)) {
			w.sendTo(t.id, message{"t": "death", "by": b.id, "respawnAt": t.respawnAt.UnixMilli()})
		}
	}
	w.broadcast(shot)
}

// coopBotDied — учёт гибели дроида (§18.3): +1 команде за враждебного,
// фраг убийце-человеку; союзный дроид — потеря без счёта.
func (w *world) coopBotDied(bot, killer *player) {
	if bot.team != 1 {
		return
	}
	w.cp.kills++
	if killer != nil && killer.bot == nil {
		killer.frags++
	}
}
