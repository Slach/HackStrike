package main

import (
	"context"
	"log"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const tickRate = 30

var nextClientID atomic.Uint64

type client struct {
	id    uint64
	conn  *websocket.Conn
	send  chan message // fed by the room goroutine, drained by the writer
	email string       // подтверждённый Google email из cookie-сессии (§15.52); пусто у гостя
	ip    string       // реальный адрес клиента (X-Forwarded-For/X-Real-IP, §19.2)
	host  string       // площадка клиента (Host/X-Forwarded-Host запроса, §19.2)
}

type taggedMessage struct {
	from *client
	msg  message
}

// room — единственный владелец игрового состояния (инвариант 2 из
// AGENTS.md): join/leave/inputs приходят по каналам, вся мутация мира —
// здесь; world только накапливает исходящие сообщения.
type room struct {
	world    *world
	clients  map[uint64]*client
	join     chan *client
	leave    chan *client
	inputs   chan taggedMessage
	diag     chan diagToggle  // §15.40: переключатель диагностики по нику
	diagDump chan diagDumpReq // §15.40: выгрузка накопленных записей
}

func newRoom(m *gameMap) *room {
	return newRoomWithWorld(newWorld(m))
}

// newCoopRoom — комната коопа «СПУСК» (§18.1): отдельная горутина и мир.
func newCoopRoom(m *gameMap) *room {
	return newRoomWithWorld(newCoopWorld(m))
}

func newRoomWithWorld(w *world) *room {
	return &room{
		world:    w,
		clients:  make(map[uint64]*client),
		join:     make(chan *client),
		leave:    make(chan *client),
		inputs:   make(chan taggedMessage, 128),
		diag:     make(chan diagToggle),
		diagDump: make(chan diagDumpReq),
	}
}

// simSpeed — во сколько раз быстрее реального времени живёт симуляция (флаг
// -speed N; только e2e и локальные прогоны, на стенде — 1). Шаг тика остаётся
// dt = 1/30: меняется лишь частота тиков, а часы мира (w.now) переведены со
// настенных на тиковые — респаун, анти-флуд, волны и таймер матча идут с той же
// скоростью, что и движение. Полный e2e коопа в реальном времени — ~12 минут,
// почти всё время бот просто идёт.
var simSpeed = 1

// tickInterval — пауза между тиками с учётом simSpeed.
func tickInterval() time.Duration {
	return time.Second / time.Duration(tickRate*simSpeed)
}

func (r *room) run(ctx context.Context) {
	ticker := time.NewTicker(tickInterval())
	defer ticker.Stop()
	sim := time.Now() // тиковые часы мира (при simSpeed > 1)
	if simSpeed > 1 {
		r.world.now = func() time.Time { return sim }
	}
	for {
		select {
		case <-ctx.Done():
			return
		case c := <-r.join:
			r.handleConnect(c)
		case c := <-r.leave:
			r.handleLeave(c)
		case in := <-r.inputs:
			r.handleInput(in)
		case cmd := <-r.diag:
			cmd.reply <- r.handleDiag(cmd) // §15.40
			r.flush()
		case q := <-r.diagDump:
			r.handleDiagDump(q) // §15.40
		case <-ticker.C:
			if simSpeed > 1 {
				sim = sim.Add(time.Second / tickRate)
			}
			r.world.simulateTick()
			r.flush()
		}
	}
}

// roomName — имя комнаты для событий аналитики (§19).
func roomName(w *world) string {
	if w.coop {
		return "coop"
	}
	return "arena"
}

func (r *room) handleConnect(c *client) {
	r.clients[c.id] = c
	r.world.forcePropsFull() // новому сокету нужна полная картина snap.props (§9.2)
	log.Printf("room: client %d connected (%d online)", c.id, len(r.clients))
}

func (r *room) handleLeave(c *client) {
	if _, ok := r.clients[c.id]; !ok {
		return // duplicate leave, already gone
	}
	delete(r.clients, c.id)
	r.world.removePlayer(c.id)
	close(c.send) // stops the writer goroutine
	log.Printf("room: client %d left (%d online)", c.id, len(r.clients))
}

func (r *room) handleInput(in taggedMessage) {
	// Кадр читается reader'ом до leave, но select может обслужить leave раньше:
	// send-канал уже закрыт, ответ (pong) паниковал на «send on closed channel»
	// и ронял ОБЕ комнаты. Ушедшего клиента больше нет — кадр пустой.
	if _, ok := r.clients[in.from.id]; !ok {
		return
	}
	switch in.msg["t"] {
	case "ping": // latency probe: echo the client timestamp back
		r.sendTo(in.from, message{
			"t":    "pong",
			"c":    in.msg["c"],
			"s":    time.Now().UnixMilli(),
			"tick": r.world.tick,
		})
	case "join":
		if _, playing := r.world.players[in.from.id]; playing {
			return // повторный join игнорируем
		}
		// §15.53: предпочтения «Поведения» (ff/diff) — до addPlayer: первый
		// человек в комнате задаёт их, welcome уйдёт уже с её значениями
		r.world.applyJoinPrefs(in.msg)
		wantTeam := -1 // -1 = авто-баланс; 0|1 = просьба игрока
		switch num(in.msg, "team") {
		case 0:
			wantTeam = 0
		case 1:
			wantTeam = 1
		}
		r.world.addPlayer(in.from.id, str(in.msg, "name"), str(in.msg, "cls"), wantTeam)
		pl := r.world.players[in.from.id]
		// §19.2: host площадки — явное поле join-кадра из location.host; если
		// клиент его не прислал — Host/X-Forwarded-Host WS-запроса.
		host := normHost(str(in.msg, "host"))
		if host == "" {
			host = in.from.host
		}
		pl.host = host
		log.Printf("room: player %d joined team %d as %s (auth=%q host=%q)", in.from.id,
			pl.team, pl.cls, in.from.email, pl.host)
		// §19: игровое событие входа (source=game, генерирует сервер)
		analyticsEvent("player_join", roomName(r.world), "", host, map[string]any{
			"player": pl.name,
			"team":   pl.team,
			"cls":    pl.cls,
			"auth":   in.from.email != "",
			"ip":     in.from.ip,
		})
	default:
		if pl := r.world.players[in.from.id]; pl != nil {
			r.world.handleMessage(pl, in.msg)
		}
	}
	r.flush()
}

// flush — доставка исходящих сообщений мира нужным клиентам.
func (r *room) flush() {
	for _, om := range r.world.takeOut() {
		if om.to == 0 {
			if om.msg["t"] == "snap" && r.world.coop {
				r.broadcastCoopSnap(om.msg)
				continue
			}
			r.broadcast(om.msg)
		} else if c := r.clients[om.to]; c != nil {
			r.sendTo(c, om.msg)
		}
	}
}

// broadcastCoopSnap — снапшот коопа персонально (ГДД §18.12): блок coop
// считается по этажу каждого игрока, остальное общее.
func (r *room) broadcastCoopSnap(snap message) {
	for _, c := range r.clients {
		m := make(message, len(snap)+1)
		for k, v := range snap {
			m[k] = v
		}
		m["coop"] = r.world.coopSnapFor(r.world.players[c.id])
		r.sendTo(c, m)
	}
}

// sendTo never blocks the tick loop: a client too slow to drain its buffer
// just misses messages (and gets dropped once the write deadline kills it).
func (r *room) sendTo(c *client, msg message) {
	select {
	case c.send <- msg:
	default:
		log.Printf("room: dropping message for slow client %d", c.id)
		// Сброшенный snap — потерянная дельта snap.props (§9.2): следующий кадр
		// всем несёт пропсы целиком.
		r.world.forcePropsFull()
	}
}

func (r *room) broadcast(msg message) {
	for _, c := range r.clients {
		r.sendTo(c, msg)
	}
}

// reader owns the connection lifecycle: when it returns the client is gone.
func (r *room) reader(ctx context.Context, c *client) {
	defer func() {
		r.leave <- c
		_ = c.conn.Close(websocket.StatusNormalClosure, "bye")
	}()
	for {
		var msg message
		if err := wsjson.Read(ctx, c.conn, &msg); err != nil {
			return
		}
		select {
		case r.inputs <- taggedMessage{from: c, msg: msg}:
		case <-ctx.Done():
			return
		}
	}
}

// writer serializes sends on the connection (coder/websocket allows one
// concurrent writer) and enforces a write deadline per frame.
func writer(ctx context.Context, c *client) {
	for msg := range c.send {
		wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := wsjson.Write(wctx, c.conn, msg)
		cancel()
		if err != nil {
			_ = c.conn.Close(websocket.StatusInternalError, "write failed")
			return // reader notices the closed conn and reports the leave
		}
	}
}

// preJoinIdle — сколько сервер терпит ТИШИНУ от ещё не присоединившегося
// клиента (сканеры, зависшие табы). Отсчёт — от последнего кадра: вкладка на
// join-экране живёт на ping'ах (каждые 5 с) и может не слать join сколь
// угодно долго — общий дедлайн «10 с с момента connect» рвал её каждые 10 с.
var preJoinIdle = 10 * time.Second

// gameWS — общий WebSocket обеих комнат (ГДД §18.1, §9.2; ревью владельца:
// режим выбирается на join-экране, без URL-параметров). Кадр join (или
// watch — наблюдатель) читаем до регистрации: mode:"coop" уезжает в
// кооп-комнату, иначе — в арену; выбранная комната получает уже прочитанный
// кадр. При AUTH_REQUIRED=1 без валидной сессии Google (§15.52) — 401.
func gameWS(arena, coop *room, auth *authService) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		email := ""
		if auth != nil {
			user, err := auth.userFromRequest(req)
			if err != nil {
				log.Printf("auth: ws session lookup: %v", err)
				http.Error(w, "auth lookup failed", http.StatusInternalServerError)
				return
			}
			if user != nil {
				email = user.Email
			}
			if auth.cfg.required && email == "" {
				http.Error(w, "google sign-in required", http.StatusUnauthorized)
				return
			}
		}
		// permessage-deflate с context takeover (ГДД §9.1, §11 2027-01-01):
		// кооп-кадр 18 КБ × 30 Гц несжиманным JSON — 529 КБ/с на клиента.
		// Клиент без расширения (Safari, скрипты) получает кадры как раньше.
		conn, err := websocket.Accept(w, req, &websocket.AcceptOptions{
			CompressionMode: websocket.CompressionContextTakeover,
		})
		if err != nil {
			log.Printf("ws: accept: %v", err)
			return
		}
		// TODO(game-design): validate Origin once the game has a fixed home.
		ctx, cancel := context.WithCancel(req.Context())
		defer cancel()

		// До join — только ping/pong: браузер меряет RTT сразу после open и
		// шлёт ping РАНЬШЕ join, а на join-экране может сидеть минуты. Комнату
		// выбирает кадр join — первый не-ping кадр. Ранее её выбирал «первый
		// кадр», им всегда оказывался ping, и игрок, выбравший «СПУСК» на
		// join-экране, попадал в арену: карта «Спуска» поверх симуляции арены
		// (баг-репорты владельца 2026-12-05 и 2026-12-19 «хожу сквозь стены»,
		// ГДД §11).
		var first message
		for {
			rctx, rcancel := context.WithTimeout(ctx, preJoinIdle)
			err = wsjson.Read(rctx, conn, &first)
			rcancel()
			if err != nil {
				_ = conn.Close(websocket.StatusPolicyViolation, "join expected as the first frame")
				return
			}
			if str(first, "t") != "ping" {
				break
			}
			pctx, pcancel := context.WithTimeout(ctx, 5*time.Second)
			_ = wsjson.Write(pctx, conn, message{"t": "pong", "c": first["c"], "s": time.Now().UnixMilli(), "tick": 0})
			pcancel()
		}
		// Комната — по mode в кадре (join; watch — наблюдатель без игрока:
		// трекер/диагностика); ?mode=coop в URL сокета — явная глубокая
		// ссылка, она приоритетнее.
		target := arena
		if room := req.URL.Query().Get("mode"); room != "" {
			if room == "coop" {
				target = coop
			}
		} else if str(first, "mode") == "coop" {
			target = coop
		}
		c := &client{id: nextClientID.Add(1), conn: conn, send: make(chan message, 64), email: email, ip: clientIP(req), host: clientHost(req)}
		target.join <- c
		go writer(ctx, c)
		// watch комнате не нужен: это не ввод, игрок не создаётся
		if str(first, "t") == "watch" {
			// §19.5: наблюдатель (грубая метрика «смотрят, а не играют»)
			analyticsEvent("player_watch", roomName(target.world), "", c.host, map[string]any{"ip": c.ip})
		} else {
			select {
			case target.inputs <- taggedMessage{from: c, msg: first}:
			case <-ctx.Done():
				return
			}
		}
		target.reader(ctx, c) // blocks until the client disconnects
	}
}
