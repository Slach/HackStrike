package main

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// wsRooms — httptest-сервер с горутами обеих комнат (join обрабатывает тик комнаты).
func wsRooms(t *testing.T) (*httptest.Server, func()) {
	t.Helper()
	arena, coop := newRoom(mustParseEmbeddedMap(t)), newCoopRoom(mustParseCoopMap(t))
	ctx, cancel := context.WithCancel(context.Background())
	go arena.run(ctx)
	go coop.run(ctx)
	srv := httptest.NewServer(newHTTPMux(arena, coop, testAuth(t), nil))
	return srv, func() { srv.Close(); cancel() }
}

// wsRoom — комната, в которую попадает клиент: с pingFirst первый кадр —
// ping (как браузер сразу после open), затем join. Возвращает mode из
// welcome ("" — арена).
func wsRoom(t *testing.T, srv *httptest.Server, path string, joinMode string, pingFirst bool) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, srv.URL+path, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", path, err)
	}
	defer c.Close(websocket.StatusNormalClosure, "")
	send := func(m map[string]any) {
		if err := wsjson.Write(ctx, c, m); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	if pingFirst {
		send(map[string]any{"t": "ping", "c": 1})
	}
	join := map[string]any{"t": "join", "name": "t", "cls": "hacker", "team": -1}
	if joinMode != "" {
		join["mode"] = joinMode
	}
	send(join)
	for {
		var m map[string]any
		err := wsjson.Read(ctx, c, &m)
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if m["t"] == "welcome" {
			mode, _ := m["mode"].(string)
			return mode
		}
	}
}

// Глубокая ссылка (ГДД §9.2): ?mode=coop в URL сокета выбирает комнату
// независимо от кадров.
func TestWSRoomBySocketQuery(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	if got := wsRoom(t, srv, "/ws?mode=coop", "", true); got != "coop" {
		t.Fatalf("ping-first + ?mode=coop landed in room %q, want coop", got)
	}
}

// Боты e2e: join первым кадром, mode в нём.
func TestWSRoomByJoinFrame(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	if got := wsRoom(t, srv, "/ws", "coop", false); got != "coop" {
		t.Fatalf("join-mode without query landed in room %q, want coop", got)
	}
}

// Баг-репорты владельца 2026-12-05 и 2026-12-19 (ГДД §11): режим выбран на
// join-экране, без ?mode в ссылке — браузер шлёт ping ДО join, и по «первому
// кадру» игрок улетал в арену (карта «Спуска» поверх симуляции арены: стены
// проходимы, невидимые стены). Комнату выбирает кадр join.
func TestWSRoomByJoinFrameAfterPing(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	if got := wsRoom(t, srv, "/ws", "coop", true); got != "coop" {
		t.Fatalf("ping then join{mode:coop} landed in room %q, want coop", got)
	}
}

// Ping до join получает pong (первый замер RTT сразу после open), и
// несколько ping подряд не считаются выбором комнаты.
func TestWSPingBeforeJoin(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, srv.URL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close(websocket.StatusNormalClosure, "")
	for i := 1; i <= 3; i++ {
		if err := wsjson.Write(ctx, c, map[string]any{"t": "ping", "c": i * 11}); err != nil {
			t.Fatalf("write ping: %v", err)
		}
		var m map[string]any
		if err := wsjson.Read(ctx, c, &m); err != nil {
			t.Fatalf("read pong: %v", err)
		}
		if m["t"] != "pong" || m["c"] != float64(i*11) {
			t.Fatalf("ping %d must be answered with pong echoing c: %v", i, m)
		}
	}
	if err := wsjson.Write(ctx, c, map[string]any{"t": "join", "name": "t", "cls": "hacker", "team": -1, "mode": "coop"}); err != nil {
		t.Fatalf("write join: %v", err)
	}
	for {
		var m map[string]any
		if err := wsjson.Read(ctx, c, &m); err != nil {
			t.Fatalf("read: %v", err)
		}
		if m["t"] == "welcome" {
			if mode, _ := m["mode"].(string); mode != "coop" {
				t.Fatalf("after pings join{mode:coop} landed in room %q, want coop", mode)
			}
			return
		}
	}
}

// Арена — дефолт: ни запроса, ни mode в join.
func TestWSRoomDefaultArena(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	if got := wsRoom(t, srv, "/ws", "", true); got != "" {
		t.Fatalf("no mode landed in room %q, want arena", got)
	}
}

// Наблюдатель (трекер владельца, диагностика): watch без mode — арена, с
// mode:"coop" — кооп; снапшоты идут, игрока комната не создаёт (welcome нет).
func TestWSWatchFrame(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, srv.URL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close(websocket.StatusNormalClosure, "")
	if err := wsjson.Write(ctx, c, map[string]any{"t": "watch", "mode": "coop"}); err != nil {
		t.Fatalf("write watch: %v", err)
	}
	for {
		var m map[string]any
		if err := wsjson.Read(ctx, c, &m); err != nil {
			t.Fatalf("read: %v", err)
		}
		if m["t"] == "welcome" {
			t.Fatalf("watch must not create a player")
		}
		if m["t"] == "snap" {
			if m["coop"] == nil {
				t.Fatalf("watch{mode:coop} must observe the coop room: %v", m)
			}
			return
		}
	}
}

// До join сервер рвёт только ТИШИНУ. Вкладка на join-экране шлёт ping каждые
// 5 с, а join — когда игрок нажмёт ДЕПЛОЙ, хоть через минуту: общий дедлайн
// «10 с с момента connect» (моя правка утра 19.12) рвал её каждые 10 с.
func TestWSJoinDeadlineIsSilence(t *testing.T) {
	srv, stop := wsRooms(t)
	defer stop()
	old := preJoinIdle
	preJoinIdle = 250 * time.Millisecond
	defer func() { preJoinIdle = old }()

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	// 1) тишина дольше дедлайна — соединение закрыто
	c, _, err := websocket.Dial(ctx, srv.URL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close(websocket.StatusNormalClosure, "")
	if err := wsjson.Write(ctx, c, map[string]any{"t": "ping", "c": 1}); err != nil {
		t.Fatalf("ping: %v", err)
	}
	t0 := time.Now()
	closed := false
	for i := 0; i < 20; i++ {
		var m map[string]any
		if err := wsjson.Read(ctx, c, &m); err != nil {
			closed = true
			break
		}
	}
	if !closed || time.Since(t0) > 3*time.Second {
		t.Fatalf("silent pre-join connection must be closed shortly after the idle deadline (closed=%v after %v)", closed, time.Since(t0))
	}
	// 2) pings держат соединение дольше дедлайна, join затем проходит
	c2, _, err := websocket.Dial(ctx, srv.URL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial 2: %v", err)
	}
	defer c2.Close(websocket.StatusNormalClosure, "")
	for i := 0; i < 8; i++ {
		if err := wsjson.Write(ctx, c2, map[string]any{"t": "ping", "c": i + 2}); err != nil {
			t.Fatalf("ping %d: %v", i, err)
		}
		var m map[string]any
		if err := wsjson.Read(ctx, c2, &m); err != nil || m["t"] != "pong" {
			t.Fatalf("ping %d after %v must still be answered: %v %v", i, time.Since(t0), m, err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := wsjson.Write(ctx, c2, map[string]any{"t": "join", "name": "t", "cls": "hacker", "team": -1, "mode": "coop"}); err != nil {
		t.Fatalf("join: %v", err)
	}
	for {
		var m map[string]any
		if err := wsjson.Read(ctx, c2, &m); err != nil {
			t.Fatalf("read: %v", err)
		}
		if m["t"] == "welcome" {
			if mode, _ := m["mode"].(string); mode != "coop" {
				t.Fatalf("join after a minute of pings landed in room %q, want coop", mode)
			}
			return
		}
	}
}

// -speed N (флаг тестов): тики чаще, шаг dt = 1/30 прежний — см. simSpeed.
func TestSimSpeedTickInterval(t *testing.T) {
	defer func() { simSpeed = 1 }()
	simSpeed = 1
	if got := tickInterval(); got != time.Second/tickRate {
		t.Fatalf("speed 1: interval %v, want %v", got, time.Second/tickRate)
	}
	simSpeed = 4
	if got := tickInterval(); got != time.Second/(tickRate*4) {
		t.Fatalf("speed 4: interval %v, want %v", got, time.Second/(tickRate*4))
	}
}
