// HackStrike game server.
//
// Authoritative-сервер (ГДД §9.1): одна комната-горутина, фиксированный тик
// 30 Гц, JSON поверх WS. Карта встроена (go:embed) и раздаётся клиенту через
// GET /api/map — единый источник геометрии.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	healthcheck := flag.Bool("healthcheck", false, "probe /healthz on the given address and exit")
	// -speed N — ускоренное время для e2e/локальных прогонов (см. simSpeed в
	// room.go); на стенде не выставляется — там реальные 30 Гц.
	speed := flag.Int("speed", 1, "simulation speed multiplier (tests only)")
	flag.Parse()
	if *speed >= 1 {
		simSpeed = *speed
	}

	if *healthcheck {
		os.Exit(runHealthcheck(*addr))
	}

	loadEnvFiles()
	auth, err := newAuthService(authConfigFromEnv())
	if err != nil {
		log.Fatalf("auth: %v", err)
	}
	defer func() { _ = auth.close() }()

	// §19: аналитика — SQLite-буфер → ClickHouse (async_insert). Не поднялась
	// (нет ClickHouse/не открылся буфер) — игра работает как раньше, события
	// просто не пишутся: аналитика не на критическом пути.
	acfg := analyticsConfigFromEnv()
	var sink *analyticsSink
	if sink, err = newAnalyticsSink(acfg); err != nil {
		log.Printf("analytics: отключена: %v", err)
	}
	analytics = sink
	defer func() { sink.close() }()

	m, err := parseGameMap(h2dm1JSON)
	if err != nil {
		log.Fatalf("map: embedded h2dm1.json is broken: %v", err)
	}

	// Две комнаты-горутины (ГДД §18): арена и кооп «СПУСК» — у каждой своя
	// карта-файл (h2dm1.json / firebird_ai.json) и мир; клиент выбирает
	// комнату в join-кадре.
	coopMap, err := parseGameMap(firebirdAIJSON)
	if err != nil {
		log.Fatalf("map: embedded firebird_ai.json is broken: %v", err)
	}
	arena, coop := newRoom(m), newCoopRoom(coopMap)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go arena.run(ctx)
	go coop.run(ctx)
	if sink != nil {
		go sink.run(ctx)
	}

	if simSpeed > 1 {
		log.Printf("main: TEST SPEED x%d — ticks %.0f/s, world clock is tick-based", simSpeed, float64(tickRate*simSpeed))
	}
	log.Printf("HackStrike server listening on %s (tick %d Hz, map %s: %d colliders; coop map %s: %d colliders)",
		*addr, tickRate, m.Name, len(m.Colliders), coopMap.Name, len(coopMap.Colliders))
	log.Printf("auth: google sign-in configured=%v required=%v db=%s",
		auth.configured(), auth.cfg.required, auth.cfg.dbPath)
	log.Fatal(http.ListenAndServe(*addr, newHTTPMux(arena, coop, auth, sink)))
}

// newHTTPMux — HTTP-роуты: healthz, карта (единый источник геометрии),
// WebSocket игры, вход через Google (§15.52). ?mode=coop — карта и комната
// коопа.
func newHTTPMux(arena, coop *room, auth *authService, sink *analyticsSink) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/api/map", func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if req.URL.Query().Get("mode") == "coop" {
			_, _ = w.Write(firebirdAIJSON)
			return
		}
		_, _ = w.Write(h2dm1JSON)
	})
	mux.HandleFunc("/api/auth/me", auth.handleAuthMe)
	mux.HandleFunc("/api/auth/logout", auth.handleAuthLogout)
	mux.HandleFunc("/api/auth/google/start", auth.handleAuthStart)
	mux.HandleFunc(authCallbackPath, auth.handleAuthCallback)
	mux.HandleFunc("/ws", gameWS(arena, coop, auth)) // комната — по mode в первом join (§18.1)
	// §15.40: диагностика ввода по нику: держатель стенда включает тестеру
	// счётчики («побегай, я сам вытащу») и забирает накопленный дамп (nginx
	// проксирует /api префиксом).
	// Диагностика ввода — только арены (в кооп-комнате держатель стенда не тестирует).
	mux.HandleFunc("/api/diag", arena.handleDiagGET)
	mux.HandleFunc("/api/diagdump", arena.handleDiagDumpGET)
	// §19.2: UI-события кибердека (сессия Google, per-session rate-limit).
	mux.HandleFunc("/api/events", auth.handleClientEvents(sink, newEventsRateLimiter()))
	return mux
}

// runHealthcheck backs `game-server -healthcheck`: a GET against our own
// /healthz endpoint. Exists because the docker image is FROM scratch (no
// shell, no wget), so the binary probes itself for the compose healthcheck.
func runHealthcheck(addr string) int {
	hostPort := addr
	if strings.HasPrefix(addr, ":") { // ":8080" -> probe localhost
		hostPort = "127.0.0.1" + addr
	}
	url := "http://" + hostPort + "/healthz"
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		fmt.Fprintln(os.Stderr, "healthcheck:", err)
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		fmt.Fprintln(os.Stderr, "healthcheck: unexpected status", resp.StatusCode)
		return 1
	}
	return 0
}
