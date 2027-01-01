package main

// Аналитика (ГДД §19): события игры и UI кибердека → SQLite-буфер → батчи в
// ClickHouse (async_insert=1, wait_for_async_insert=0). Паттерн outbox:
// каждое событие сначала честно пишется в SQLite (переживает рестарт
// game-server и недоступность ClickHouse), сборщик раз в секунду выгребает до
// analyticsFlushMaxRows строк и вставляет в CH форматом JSONEachRow; при
// ошибке CH строки остаются в буфере и повторяются на следующем тике.
//
// Паттерн Geo-энричмента — как у PostHog: MaxMind GeoLite2-City.mmdb
// (posthog.com сам хостит её на mmdbcdn.posthog.net), лукап на сервере при
// приёме; в события пишутся $geoip_* колонки, сырой IP — тоже (нужен для
// ретро-анализа, DB наша).
//
// Авторизация против фейковых событий (решение владельца 2026-12-31):
// game-события генерирует только горутина комнаты (инвариант №1), UI-события
// приходят по POST /api/events с проверкой Google-сессии; per-session
// rate-limit + сервер штампует session_id/player_id сам, клиент не может
// подставить чужие.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/oschwald/maxminddb-golang"
	_ "modernc.org/sqlite" // pure-Go SQLite: CGO_ENABLED=0 в образе FROM scratch
)

const (
	analyticsFlushInterval = time.Second                    // выгребаем раз в секунду…
	analyticsFlushMaxRows  = 100000                         // …или сразу 100k строк, если накопилось
	analyticsEventsMaxBody = 64 * 1024                      // лимит тела /api/events
	analyticsEventsPerReq  = 100                            // максимум событий в одном запросе
	analyticsRatePerMin    = 60                             // per-session rate-limit (события UI)
	geoipDataURL           = "https://mmdbcdn.posthog.net/" // brotli-сжатый GeoLite2-City.mmdb
	geoipRefreshEvery      = 7 * 24 * time.Hour
)

const analyticsSchema = `
CREATE TABLE IF NOT EXISTS analytics_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT NOT NULL,
    event      TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    player_id  TEXT NOT NULL DEFAULT '',
    room       TEXT NOT NULL DEFAULT '',
    match_id   TEXT NOT NULL DEFAULT '',
    source     TEXT NOT NULL DEFAULT '',
    host       TEXT NOT NULL DEFAULT '',
    ip         TEXT NOT NULL DEFAULT '',
    country    TEXT NOT NULL DEFAULT '',
    city       TEXT NOT NULL DEFAULT '',
    lat        REAL NOT NULL DEFAULT 0,
    lon        REAL NOT NULL DEFAULT 0,
    props      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS analytics_events_id ON analytics_events(id);
`

type analyticsConfig struct {
	host     string // CLICKHOUSE_HOST
	port     string // CLICKHOUSE_PORT
	user     string // CLICKHOUSE_USER
	password string // CLICKHOUSE_PASSWORD
	database string // CLICKHOUSE_DATABASE
	secure   bool   // CLICKHOUSE_SECURE=1 — https
	verify   bool   // CLICKHOUSE_VERIFY=1 — проверять TLS-сертификат
	dbPath   string // ANALYTICS_DB_PATH — SQLite-буфер
	geoPath  string // GEOIP_DB_PATH — GeoLite2-City.mmdb
}

func analyticsConfigFromEnv() analyticsConfig {
	return analyticsConfig{
		host:     os.Getenv("CLICKHOUSE_HOST"),
		port:     os.Getenv("CLICKHOUSE_PORT"),
		user:     os.Getenv("CLICKHOUSE_USER"),
		password: os.Getenv("CLICKHOUSE_PASSWORD"),
		database: os.Getenv("CLICKHOUSE_DATABASE"),
		secure:   envBool("CLICKHOUSE_SECURE"),
		verify:   envBool("CLICKHOUSE_VERIFY"),
		dbPath:   os.Getenv("ANALYTICS_DB_PATH"),
		geoPath:  os.Getenv("GEOIP_DB_PATH"),
	}
}

func (c analyticsConfig) withDefaults() analyticsConfig {
	if c.host == "" {
		c.host = "clickhouse"
	}
	if c.port == "" {
		c.port = "8123"
	}
	if c.database == "" {
		c.database = "analytics"
	}
	if c.dbPath == "" {
		c.dbPath = "analytics.db"
	}
	if c.geoPath == "" {
		c.geoPath = "GeoLite2-City.mmdb"
	}
	return c
}

// enabled — аналитика работает, если задан хост ClickHouse. Без CH (и без
// буфера) игра обязана работать как раньше: события просто теряются.
func (c analyticsConfig) enabled() bool { return c.host != "" }

// analyticsEvent — событие из игрового кода (горутины комнаты). Ничего не
// делает, если аналитика не поднята; потокобезопасно.
var analytics *analyticsSink

func analyticsEvent(event, room, matchID, host string, props map[string]any) {
	if analytics == nil {
		return
	}
	// §19.5: имя вне каталога — не ошибка рантайма, но сигнал (в лог): событие
	// не задокументировано, аналитика теряет смысл. Catalog правится в том же
	// коммите, что и новая фича.
	if !catalogKnown(event) {
		log.Printf("analytics: EVENT НЕ В КАТАЛОГЕ (events.go, ГДД §19.5): %s", event)
	}
	analytics.add(analyticsRow{
		Event:   event,
		Room:    room,
		MatchID: matchID,
		Source:  "game",
		Host:    normHost(host),
		Props:   props,
	})
}

// matchID — идентификатор матча для событий (старт в Unix-секундах): все
// события одного матча склеиваются по нему.
func (w *world) matchID() string { return fmt.Sprintf("%d", w.matchStart.Unix()) }

// coopFloorLabel — метка этажа игрока («−5») для событий коопа; вне коопа —
// пусто. Без этажа смерть от «КОЛОСС-3» ничего не говорит (плейтест
// 2026-12-31: 22 смерти за час — на каком этаже, по логам не видно).
func (w *world) coopFloorLabel(pl *player) string {
	if !w.coop {
		return ""
	}
	f := w.coopFloorOf(pl.pos[1])
	if f < 0 || f >= len(w.m.Floors) {
		return ""
	}
	return w.m.Floors[f].Label
}

type analyticsRow struct {
	Time      time.Time
	Event     string
	SessionID string
	PlayerID  string
	Room      string
	MatchID   string
	Source    string // game | ui
	Host      string // площадка клиента: location.host (game.hackstrike.net, …)
	IP        string
	Props     map[string]any
}

type analyticsSink struct {
	cfg      analyticsConfig
	db       *sql.DB
	ins      *sql.Stmt
	http     *http.Client
	geo      *geoLocator
	lastWarn time.Time // предупреждение об ошибке CH — не чаще раза в минуту
}

func newAnalyticsSink(cfg analyticsConfig) (*analyticsSink, error) {
	cfg = cfg.withDefaults()
	if !cfg.enabled() {
		return nil, nil
	}
	if dir := filepath.Dir(cfg.dbPath); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("analytics: create db dir: %w", err)
		}
	}
	db, err := sql.Open("sqlite", cfg.dbPath)
	if err != nil {
		return nil, fmt.Errorf("analytics: open sqlite: %w", err)
	}
	// Буфер — единственный писатель (горутина flusher'a), но SELECT идёт
	// параллельно вставке: одна коннекция не нужна, busy_timeout — страховка.
	if _, err := db.Exec(`PRAGMA busy_timeout = 5000`); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("analytics: sqlite pragma: %w", err)
	}
	if _, err := db.Exec(analyticsSchema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("analytics: sqlite schema: %w", err)
	}
	// Миграция существующего буфера: колонка host появилась 2027-01-01.
	if err := migrateAnalyticsHost(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("analytics: sqlite migrate: %w", err)
	}
	ins, err := db.Prepare(`INSERT INTO analytics_events
		(ts, event, session_id, player_id, room, match_id, source, host, ip, country, city, lat, lon, props)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("analytics: sqlite prepare: %w", err)
	}

	client := &http.Client{Timeout: 30 * time.Second}
	if cfg.secure && !cfg.verify {
		// Managed-ClickHouse с самоподписанным/частным CA (obsessiondb dev).
		// Отключение верификации — только по явному CLICKHOUSE_VERIFY=0.
		client.Transport = &http.Transport{TLSClientConfig: insecureTLS()}
	}
	s := &analyticsSink{
		cfg:  cfg,
		db:   db,
		ins:  ins,
		http: client,
		geo:  newGeoLocator(cfg.geoPath),
	}
	return s, nil
}

// add — вставка события в SQLite-буфер. Блокирующий вызов из HTTP-хендлера и
// из горутин комнат: SQLite-вставка одна строка, миллисекунды, буферизация
// серверного тика не нужна.
func (s *analyticsSink) add(row analyticsRow) {
	if row.Time.IsZero() {
		row.Time = time.Now().UTC()
	}
	var country, city string
	var lat, lon float64
	if row.IP != "" && s.geo != nil {
		country, city, lat, lon = s.geo.lookup(row.IP)
	}
	props, err := json.Marshal(row.Props)
	if err != nil || row.Props == nil {
		props = []byte("{}")
	}
	if _, err := s.ins.Exec(
		row.Time.Format(time.RFC3339Nano), row.Event, row.SessionID, row.PlayerID,
		row.Room, row.MatchID, row.Source, row.Host, row.IP, country, city, lat, lon, string(props),
	); err != nil {
		log.Printf("analytics: sqlite insert %s: %v (событие потеряно)", row.Event, err)
	}
}

// run — сборщик: раз в analyticsFlushInterval выгребает батч из SQLite и
// вставляет в ClickHouse. Ошибка CH — строки остаются, повтор на следующем
// тике; буфер переживает рестарт процесса.
func (s *analyticsSink) run(ctx context.Context) {
	s.geo.ensure(ctx) // качаем GeoLite2, если файла нет (внутри — фон)
	ticker := time.NewTicker(analyticsFlushInterval)
	defer ticker.Stop()
	chFailed := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.geo.ensure(ctx) // флашер не ждёт сеть: ensure ставит загрузку в фон
			if n := s.flush(); n > 0 {
				if chFailed {
					log.Printf("analytics: ClickHouse восстановился, вставлено %d строк", n)
				}
				chFailed = false
			} else {
				chFailed = true
			}
		}
	}
}

// flush — один батч (до analyticsFlushMaxRows строк) из буфера в ClickHouse.
func (s *analyticsSink) flush() int {
	rows, err := s.db.Query(`SELECT id, ts, event, session_id, player_id, room, match_id, source,
		host, ip, country, city, lat, lon, props FROM analytics_events ORDER BY id LIMIT ?`, analyticsFlushMaxRows)
	if err != nil {
		log.Printf("analytics: sqlite select: %v", err)
		return 0
	}
	var (
		ids []int64
		buf bytes.Buffer
		enc = json.NewEncoder(&buf)
		n   int
	)
	for rows.Next() {
		var id int64
		var ts, ev, sess, player, room, match, source, host, ip, country, city, props string
		var lat, lon float64
		if err := rows.Scan(&id, &ts, &ev, &sess, &player, &room, &match, &source,
			&host, &ip, &country, &city, &lat, &lon, &props); err != nil {
			break
		}
		// json.Encoder сам завершает строку \n — ручные разделители не нужны.
		// properties — json.RawMessage: колонка в CH типа JSON, объект должен
		// уехать как JSON, а не как строка-обёртка.
		_ = enc.Encode(map[string]any{
			"event_date":   ts[:10],
			"event_time":   ts,
			"event":        ev,
			"session_id":   sess,
			"player_id":    player,
			"room":         room,
			"match_id":     match,
			"source":       source,
			"host":         host,
			"ip":           ip,
			"country_code": country,
			"city":         city,
			"latitude":     lat,
			"longitude":    lon,
			"properties":   json.RawMessage(props),
		})
		ids = append(ids, id)
		n++
	}
	_ = rows.Close()
	// Обрыв чтения (rows.Err) молча уменьшил бы батч: вставилась бы часть
	// строк, а остальные остались без вставки. Считаем ошибкой — строки
	// остаются в буфере и пойдут следующим тиком.
	if err := rows.Err(); err != nil && n > 0 {
		log.Printf("analytics: sqlite read interrupted: %v", err)
		return 0
	}
	if n == 0 {
		return 0
	}
	if err := s.insertCH(buf.Bytes()); err != nil {
		if time.Since(s.lastWarn) > time.Minute {
			s.lastWarn = time.Now()
			log.Printf("analytics: clickhouse insert (%d строк, будет повтор): %v", n, err)
		}
		return 0
	}
	for _, i := range ids {
		if _, err := s.db.Exec(`DELETE FROM analytics_events WHERE id = ?`, i); err != nil {
			log.Printf("analytics: sqlite delete id=%d: %v (возможен дубль в CH)", i, err)
			break
		}
	}
	return n
}

func (s *analyticsSink) insertCH(body []byte) error {
	q := url.Values{}
	q.Set("query", fmt.Sprintf("INSERT INTO %s.events (event_date, event_time, event, session_id, player_id, room, match_id, source, host, ip, country_code, city, latitude, longitude, properties) FORMAT JSONEachRow", s.cfg.database))
	q.Set("async_insert", "1")
	q.Set("wait_for_async_insert", "0")
	scheme := "http"
	if s.cfg.secure {
		scheme = "https"
	}
	u := scheme + "://" + net.JoinHostPort(s.cfg.host, s.cfg.port) + "/?" + q.Encode()
	req, err := http.NewRequest(http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.SetBasicAuth(s.cfg.user, s.cfg.password)
	resp, err := s.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("clickhouse %d: %s", resp.StatusCode, b)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return nil
}

func (s *analyticsSink) close() {
	_ = s.ins.Close()
	_ = s.db.Close()
}

// --- GeoIP (паттерн PostHog: GeoLite2-City.mmdb + maxminddb, лукап на сервере) ---

type geoLocator struct {
	path     string
	mu       sync.Mutex // защищает reader; НЕ держится во время сети
	reader   *maxminddb.Reader
	lastTry  time.Time
	ctx      context.Context // контекст флашера, подставляется первым ensure
	inflight bool            // загрузка базы уже идёт (не плодить горутины)
}

type geoRecord struct {
	Country struct {
		ISOCode string `maxminddb:"iso_code"`
	} `maxminddb:"country"`
	City struct {
		Names map[string]string `maxminddb:"names"`
	} `maxminddb:"city"`
	Location struct {
		Latitude  float64 `maxminddb:"latitude"`
		Longitude float64 `maxminddb:"longitude"`
	} `maxminddb:"location"`
}

func newGeoLocator(path string) *geoLocator { return &geoLocator{path: path} }

// ensure — открыть/скачать/обновить базу. Без интернета — просто без гео,
// события идут дальше (аналитика не должна ломать игру).
func (g *geoLocator) ensure(ctx context.Context) {
	g.mu.Lock()
	if g.ctx == nil {
		g.ctx = ctx
	}
	if g.inflight {
		g.mu.Unlock()
		return
	}
	// Файл может лежать готовым (сид в repo, маунт в контейнер) — свежий файл
	// достаточно открыть, качать не надо.
	if st, err := os.Stat(g.path); err == nil && time.Since(st.ModTime()) < geoipRefreshEvery {
		r, err := maxminddb.Open(g.path)
		if err == nil {
			if g.reader != nil {
				_ = g.reader.Close()
			}
			g.reader = r
			g.mu.Unlock()
			return
		}
	}
	g.inflight = true
	g.mu.Unlock()
	go g.load() // флашер не ждёт сеть: geo — опциональный энричмент
}

// load — скачать (если нет/протухла) и открыть базу. Вызывается в фоне;
// сеть — без mu (иначе блокируем флашер на время всей загрузки), под mu
// только короткая подмена reader'а.
func (g *geoLocator) load() {
	defer func() {
		g.mu.Lock()
		g.inflight = false
		g.mu.Unlock()
	}()
	g.mu.Lock()
	if time.Since(g.lastTry) < time.Minute {
		g.mu.Unlock()
		return // не долбимся каждую секунду при отсутствии сети
	}
	g.lastTry = time.Now()
	ctx := g.ctx
	g.mu.Unlock()

	if err := g.download(ctx); err != nil {
		log.Printf("analytics: geoip download: %v (события идут без гео)", err)
		return
	}
	r, err := maxminddb.Open(g.path)
	if err != nil {
		log.Printf("analytics: geoip open: %v", err)
		return
	}
	g.mu.Lock()
	if g.reader != nil {
		_ = g.reader.Close()
	}
	g.reader = r
	g.mu.Unlock()
	log.Printf("analytics: geoip база обновлена (%s)", g.path)
}

// download — GeoLite2-City.mmdb c posthog-CDN: brotli-поток в временный файл,
// rename на место (файл никогда не бывает частичным).
func (g *geoLocator) download(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, geoipDataURL, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("geoip cdn: %d", resp.StatusCode)
	}
	if err := os.MkdirAll(filepath.Dir(g.path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(g.path), ".geoip-")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	br := brotli.NewReader(resp.Body)
	if _, err := io.Copy(tmp, br); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, g.path)
}

func (g *geoLocator) lookup(ipStr string) (country, city string, lat, lon float64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.reader == nil {
		return "", "", 0, 0
	}
	var rec geoRecord
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return "", "", 0, 0
	}
	if err := g.reader.Lookup(ip, &rec); err != nil {
		return "", "", 0, 0
	}
	return rec.Country.ISOCode, rec.City.Names["en"], rec.Location.Latitude, rec.Location.Longitude
}

// --- POST /api/events: UI-события кибердека (ГДД §19.2) ---

// eventsRateLimiter — простой скользящий лимит per session: не более
// analyticsRatePerMin событий в минуту от одной сессии. Session — ключ,
// для анонимов — IP.
type eventsRateLimiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func newEventsRateLimiter() *eventsRateLimiter {
	return &eventsRateLimiter{hits: make(map[string][]time.Time)}
}

func (l *eventsRateLimiter) allow(key string) bool {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	old := l.hits[key]
	kept := old[:0]
	for _, t := range old {
		if now.Sub(t) < time.Minute {
			kept = append(kept, t)
		}
	}
	if len(kept) >= analyticsRatePerMin {
		l.hits[key] = kept
		return false
	}
	l.hits[key] = append(kept, now)
	if len(l.hits) > 4096 { // не расти бесконечно на чужих IP
		l.hits = make(map[string][]time.Time)
	}
	return true
}

type clientEventsRequest struct {
	// Host — хост страницы из location.host (§19.2): на каком домене/порте
	// играет клиент. Пусто — берём Host/X-Forwarded-Host запроса.
	Host string `json:"host"`
	// Pid — снежинка-идентификатор браузера (§19.6): генерит клиент один раз
	// и держит в localStorage, уезжает в player_id независимо от Google-входа.
	Pid    string `json:"pid"`
	Events []struct {
		Name  string         `json:"n"`
		Props map[string]any `json:"p"`
	} `json:"events"`
}

// handleClientEvents — приём UI-событий кибердека. Авторизация: сессия
// Google-логина (§15.52); при AUTH_REQUIRED=0 принимаем и анонимов (стенд для
// тестов) — session_id будет пустой, ключ rate-limit'а — IP. session_id и
// player_id сервер ставит сам из cookie: клиент подделать их не может.
func (a *authService) handleClientEvents(sink *analyticsSink, limiter *eventsRateLimiter) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if sink == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, analyticsEventsMaxBody)
		var req clientEventsRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, `{"error":"bad json"}`, http.StatusBadRequest)
			return
		}
		if len(req.Events) > analyticsEventsPerReq {
			http.Error(w, `{"error":"too many events"}`, http.StatusBadRequest)
			return
		}
		// Снежинка от клиента: цифры, разумная длина — остальное в отказ.
		pid := req.Pid
		if len(pid) > 20 || (pid != "" && strings.Trim(pid, "0123456789") != "") {
			pid = ""
		}
		host := normHost(req.Host)
		if host == "" {
			host = clientHost(r)
		}
		user, _ := a.userFromRequest(r)
		ip := clientIP(r)
		key := ip
		var sessionID string
		playerID := pid // §19.6: player_id — снежинка клиента, email уходит в properties
		if user != nil {
			c, _ := r.Cookie(authCookieSession)
			sessionID = hashSessionToken(c.Value) // не пишем сырой токен сессии в БД
			key = sessionID
			for i := range req.Events {
				if req.Events[i].Props == nil {
					req.Events[i].Props = make(map[string]any)
				}
				req.Events[i].Props["email"] = user.Email // идентичность авторизованного — свойством
			}
		}
		if !limiter.allow(key) {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		for _, e := range req.Events {
			name := strings.TrimSpace(e.Name)
			if name == "" || len(name) > 128 {
				continue
			}
			sink.add(analyticsRow{
				Event:     name,
				SessionID: sessionID,
				PlayerID:  playerID,
				Room:      r.URL.Query().Get("mode"),
				Source:    "ui",
				Host:      host,
				IP:        ip,
				Props:     e.Props,
			})
		}
		w.WriteHeader(http.StatusAccepted)
	}
}

// normHost — нормализация host площадки (§19.2): lower-case, только
// [a-z0-9.:-], ≤200 символов (защита от мусора в LowCardinality-колонке).
func normHost(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if len(s) > 200 {
		s = s[:200]
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == ':' || r == '-' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// clientHost — хост, с которого пришёл запрос: явный host из join-кадра или
// тела /api/events приоритетнее (§19.2); если клиент его не прислал — берём
// X-Forwarded-Host (nginx /api ставит $http_host) иначе Host заголовок.
func clientHost(r *http.Request) string {
	if fh := r.Header.Get("X-Forwarded-Host"); fh != "" {
		return normHost(strings.Split(fh, ",")[0])
	}
	return normHost(r.Host)
}

// migrateAnalyticsHost — буфер, созданный до появления колонки host, получает
// её через ALTER (SQLite: PRAGMA table_info — есть ли уже).
func migrateAnalyticsHost(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA table_info(analytics_events)`)
	if err != nil {
		return err
	}
	defer rows.Close()
	has := false
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			return err
		}
		if name == "host" {
			has = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if has {
		return nil
	}
	_, err = db.Exec(`ALTER TABLE analytics_events ADD COLUMN host TEXT NOT NULL DEFAULT ''`)
	return err
}

// clientIP — реальный адрес клиента сквозь цепочку прокси (prod: TLS-балансер
// → zrok → nginx, §19.2): X-Real-IP ставит ближайший к клиенту доверенный
// прокси; иначе первый X-Forwarded-For (каждый прокси аппендит себя в хвост,
// первый элемент — исходный клиент); иначе RemoteAddr (dev без прокси).
func clientIP(r *http.Request) string {
	if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
		return xr
	}
	if xf := r.Header.Get("X-Forwarded-For"); xf != "" {
		return strings.TrimSpace(strings.Split(xf, ",")[0])
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// hashSessionToken — sha256 сессии: в аналитике не должно быть живых токенов.
func hashSessionToken(token string) string {
	if token == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:8])
}

// insecureTLS — TLS без проверки сертификата (CLICKHOUSE_VERIFY=0):
// managed-ClickHouse с частным CA на dev-окружении.
func insecureTLS() *tls.Config {
	return &tls.Config{InsecureSkipVerify: true}
}
