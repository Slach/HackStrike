package main

import (
	"fmt"
	"log"
	"math"
	"sort"
	"time"
)

// Дроиды ИИ (ГДД §18.3): записи *player с bot != nil. Сервер — источник
// истины: путь BFS по сетке этажа, стрельба — бросок точности по
// дистанции. Дроиды не покидают свой этаж (шахты/лестницы для сетки
// непроходимы).

const (
	coopSightRange  = 24.0
	coopRepathEvery = 500 * time.Millisecond
	coopFollowDist  = 3.0 // союзный дроид держится в 3 м от хозяина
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

var droidTypes = map[string]droidType{
	"scout": {label: "СКАУТ", hp: 60, speed: 7.0, damage: 6, interval: 250 * time.Millisecond, rng: 12, accNear: 0.55, accFar: 0.25},
	"guard": {label: "СТРАЖ", hp: 125, speed: 4.2, damage: 8, interval: 333 * time.Millisecond, rng: 22, accNear: 0.60, accFar: 0.30},
	"tank":  {label: "КОЛОСС", hp: 320, speed: 2.6, damage: 22, interval: 1250 * time.Millisecond, rng: 18, accNear: 0.65, accFar: 0.35},
}

var droidKinds = []string{"scout", "guard", "tank"}

// droidAI — состояние ИИ и «жизни» дроида.
type droidAI struct {
	kind      string
	floor     int
	path      []coopCellIdx
	pathAt    int
	repathAt  time.Time
	lastShot  time.Time
	stunUntil time.Time // ЭМИ-оглушение (§18.6)
	home      vec3
	ally      bool   // перепрошит (subvert, §18.7): team 0, слушается хозяина
	owner     uint64 // хакер, перепрошивший дроида
	deadAt    time.Time
	told      bool // код шлюза уже извлечён из памяти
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
		if p.Kind == "droidport" && coopFloorOf(p.Pos[1]) == f {
			out = append(out, vec3(p.Pos))
		}
	}
	return out
}

// spawnWave — волна этажа (§18.3): размер = база × (0.5 + 0.5·n), n —
// игроки (1..4); спавн из портов, дальние от игроков первыми. Возвращает
// число заспавненных дроидов.
func (w *world) spawnWave(f int, humans int) int {
	spec := &coopFloorSpec[f]
	if humans < 1 {
		humans = 1
	}
	if humans > 4 {
		humans = 4
	}
	n := int(math.Round(float64(spec.wave) * (0.5 + 0.5*float64(humans))))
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
		w.spawnDroid(droidPickKind(spec.mix, w.cp.rnd.Float64()*100), f, p)
	}
	log.Printf("coop: floor %d wave %d droids", f+1, n)
	return n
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
		pos: pos, grounded: true, hp: t.hp, alive: true,
		bot: &droidAI{kind: kind, floor: f, home: pos},
	}
	w.players[id] = b
	return b
}

// droidEnemyOf — живые противники дроида на его этаже.
func (w *world) droidEnemyOf(b *player) []*player {
	var out []*player
	f := b.bot.floor
	for _, pl := range w.players {
		if pl.id == b.id || !pl.alive || pl.team == b.team || coopFloorOf(pl.pos[1]) != f {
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
		if move == nil {
			move = w.droidNearestHuman(b)
		}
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
		w.droidMove(b, move.pos, typ.speed, now)
	}
}

// droidNearestHuman — ближайший живой человек на этаже дроида.
func (w *world) droidNearestHuman(b *player) *player {
	var best *player
	bd := math.Inf(1)
	for _, pl := range w.players {
		if pl.bot != nil || !pl.alive || coopFloorOf(pl.pos[1]) != b.bot.floor {
			continue
		}
		if d := pl.pos.sub(b.pos).length(); d < bd {
			bd, best = d, pl
		}
	}
	return best
}

// droidMove — шаг по маршруту к клетке цели: путь BFS по сетке этажа,
// пересчёт 2 Гц; движение теми же осями/физикой, что у игроков (двери и
// геометрия — те же коллизии).
func (w *world) droidMove(b *player, to vec3, speed float64, now time.Time) {
	ai := b.bot
	cell := coopCellOf(to)
	if len(ai.path) == 0 || !now.Before(ai.repathAt) || ai.path[len(ai.path)-1] != cell {
		// путь дроида не ведёт в карман прибытия; цель в укрытии — идём к
		// ближнему входу в него и ждём игрока на границе
		g := w.cp.grids[ai.floor]
		ai.path = g.pathBot(coopCellOf(b.pos), cell)
		if len(ai.path) == 0 {
			for _, gate := range []coopCellIdx{{8, 6}, {8, 10}} {
				if ai.path = g.pathBot(coopCellOf(b.pos), gate); len(ai.path) > 0 {
					break
				}
			}
		}
		ai.pathAt = 1
		ai.repathAt = now.Add(coopRepathEvery)
	}
	if len(ai.path) <= 1 {
		return // пути нет (цель в укрытии) либо дроид уже в клетке цели
	}
	for ai.pathAt < len(ai.path)-1 {
		x, z := coopCellCenter(ai.path[ai.pathAt].cx, ai.path[ai.pathAt].cz)
		if math.Hypot(x-b.pos[0], z-b.pos[2]) > 0.45 {
			break
		}
		ai.pathAt++
	}
	wx, wz := coopCellCenter(ai.path[ai.pathAt].cx, ai.path[ai.pathAt].cz)
	if ai.pathAt == len(ai.path)-1 {
		wx, wz = to[0], to[2] // последняя точка — сама цель
	}
	dx, dz := wx-b.pos[0], wz-b.pos[2]
	d := math.Hypot(dx, dz)
	if d < 0.05 {
		return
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
}

// droidShoot — выстрел дроида: не hitscan игрока, а бросок точности по
// дистанции (§18.3): попал — урон, всем — трассер shot (видно, откуда
// бьют).
func (w *world) droidShoot(b, t *player) {
	typ := droidTypes[b.bot.kind]
	now := w.now()
	if now.Before(b.bot.lastShot.Add(typ.interval)) {
		return
	}
	b.bot.lastShot = now
	from := b.pos.add(vec3{0, eyeHeight, 0})
	tc := t.pos.add(vec3{0, playerHeight / 2, 0})
	d := tc.sub(from).length()
	k := math.Min(1, math.Max(0, (d-5)/(typ.rng-5)))
	hit := w.cp.rnd.Float64() < typ.accNear+(typ.accFar-typ.accNear)*k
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
		} else if w.damage(b, t, typ.damage) {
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
