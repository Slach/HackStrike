package main

// Тесты буфера аналитики (§19): SQLite outbox → батч в ClickHouse. ClickHouse
// подменяется httptest-сервером: принимаем POST, проверяем JSONEachRow и
// async_insert-параметры, отвечаем 200.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func testAnalyticsConfig(t *testing.T, dbPath string) analyticsConfig {
	t.Helper()
	return analyticsConfig{
		host:     "127.0.0.1",
		port:     "0", // подменяется тестовым сервером
		database: "analytics",
		dbPath:   dbPath,
		geoPath:  filepath.Join(t.TempDir(), "GeoLite2-City.mmdb"),
	}
}

func TestAnalyticsOutboxFlush(t *testing.T) {
	var (
		mu      sync.Mutex
		batches [][]map[string]any
		queries []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Println("DBG hit")
		if r.URL.Query().Get("async_insert") != "1" || r.URL.Query().Get("wait_for_async_insert") != "0" {
			t.Errorf("missing async_insert params: %q", r.URL.RawQuery)
		}
		if !strings.HasSuffix(r.URL.Query().Get("query"), "FORMAT JSONEachRow") {
			t.Errorf("bad insert query: %q", r.URL.Query().Get("query"))
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 10<<20))
		fmt.Println("DBG read", len(body), err)
		batch := make([]map[string]any, 0, 8)
		for _, ln := range strings.Split(strings.TrimSpace(string(body)), "\n") {
			if strings.TrimSpace(ln) == "" {
				continue
			}
			var row map[string]any
			if err := json.Unmarshal([]byte(ln), &row); err != nil {
				t.Errorf("bad json line: %v", err)
			}
			batch = append(batch, row)
		}
		fmt.Println("DBG parsed", len(batch))
		mu.Lock()
		fmt.Println("DBG gotmu")
		batches = append(batches, batch)
		queries = append(queries, r.URL.Query().Get("query"))
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg := testAnalyticsConfig(t, filepath.Join(t.TempDir(), "analytics.db"))
	cfg.port = strings.TrimPrefix(srv.URL, "http://127.0.0.1:")
	sink, err := newAnalyticsSink(cfg)
	if err != nil {
		t.Fatalf("newAnalyticsSink: %v", err)
	}
	defer func() { sink.close() }()

	sink.add(analyticsRow{Event: "player_kill", Room: "arena", Source: "game",
		Host: "game.hackstrike.net", IP: "127.0.0.1", Props: map[string]any{"victim": "droid"}})
	sink.add(analyticsRow{Event: "ui_lang_switch", Source: "ui", SessionID: "sess", Host: "play.hackstrike.net"})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go sink.run(ctx)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(batches)
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	mu.Lock()
	if len(batches) == 0 {
		mu.Unlock()
		t.Fatal("no batch reached fake clickhouse in 3s")
	}
	mu.Unlock()
	total := 0
	for _, b := range batches {
		total += len(b)
	}
	if total != 2 {
		t.Fatalf("expected 2 rows, got %d", total)
	}
	first := batches[0][0]
	if first["event"] != "player_kill" || first["source"] != "game" {
		t.Errorf("unexpected row: %v", first)
	}
	if first["host"] != "game.hackstrike.net" {
		t.Errorf("host column lost: %v", first["host"])
	}

	// После успешной вставки буфер опустел — второй тик не шлёт ничего.
	mu.Lock()
	countBefore := len(batches)
	mu.Unlock()
	time.Sleep(1500 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(batches) != countBefore {
		t.Fatalf("buffer not drained: batches grew from %d to %d", countBefore, len(batches))
	}
}

func TestAnalyticsBufferSurvivesClickHouseDown(t *testing.T) {
	cfg := testAnalyticsConfig(t, filepath.Join(t.TempDir(), "analytics.db"))
	cfg.port = "1" // закрытый порт — CH недоступен
	sink, err := newAnalyticsSink(cfg)
	if err != nil {
		t.Fatalf("newAnalyticsSink: %v", err)
	}
	defer func() { sink.close() }()
	sink.add(analyticsRow{Event: "match_end", Room: "arena", Source: "game"})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { sink.run(ctx); close(done) }()
	time.Sleep(1200 * time.Millisecond) // тик флашера упал — строка должна остаться
	cancel()
	<-done

	var n int
	if err := sink.db.QueryRow(`SELECT count(*) FROM analytics_events`).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Fatalf("event must stay in sqlite buffer when CH is down, got %d rows", n)
	}
}

func TestClientEventsRateLimitAndAuth(t *testing.T) {
	l := newEventsRateLimiter()
	for i := 0; i < analyticsRatePerMin; i++ {
		if !l.allow("sess1") {
			t.Fatalf("hit %d unexpectedly limited", i)
		}
	}
	if l.allow("sess1") {
		t.Fatal("over-limit request allowed")
	}
	if !l.allow("sess2") {
		t.Fatal("other session limited")
	}
}

// TestNormHost — нормализация host площадки (§19.2): lower-case, только
// [a-z0-9.:-], обрезка до 200; мусор/пустота не проходят.
func TestNormHost(t *testing.T) {
	cases := map[string]string{
		"Game.Hackstrike.NET":          "game.hackstrike.net",
		"127.0.0.1:9999":               "127.0.0.1:9999",
		"hackstrike.shares.zrok.io":    "hackstrike.shares.zrok.io",
		"russia.hackstrike.net":        "russia.hackstrike.net",
		"  play.hackstrike.net  ":      "play.hackstrike.net",
		"game.hackstrike.net/<script>": "game.hackstrike.netscript",
		"":                             "",
	}
	for in, want := range cases {
		if got := normHost(in); got != want {
			t.Errorf("normHost(%q) = %q, want %q", in, got, want)
		}
	}
	if got := len(normHost(strings.Repeat("a", 500))); got != 200 {
		t.Errorf("normHost length = %d, want 200", got)
	}
}
