package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// testAuth — изолированная SQLite-база на тест; Google-эндпоинты остаются
// дефолтными, в сеть тесты не ходят (кроме тех, что поднимают fakeGoogle).
func testAuth(t *testing.T) *authService {
	t.Helper()
	svc, err := newAuthService(authConfig{
		googleClientID:     "test-client-id",
		googleClientSecret: "test-client-secret",
		dbPath:             filepath.Join(t.TempDir(), "auth.db"),
	})
	if err != nil {
		t.Fatalf("newAuthService: %v", err)
	}
	t.Cleanup(func() {
		if err := svc.close(); err != nil {
			t.Errorf("close auth db: %v", err)
		}
	})
	return svc
}

type fakeGoogle struct {
	server  *httptest.Server
	mu      sync.Mutex
	form    url.Values
	authHdr string
	user    googleUserinfo
	status  int // статус /token, 0 = 200
}

func newFakeGoogle(t *testing.T) *fakeGoogle {
	t.Helper()
	fg := &fakeGoogle{user: googleUserinfo{Email: "bloodjazman@gmail.com", EmailVerified: true, Name: "Slach", Picture: "https://example.test/p.png"}}
	mux := http.NewServeMux()
	mux.HandleFunc("/auth", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "browser should not come here", http.StatusOK)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		fg.mu.Lock()
		fg.form = r.PostForm
		status := fg.status
		fg.mu.Unlock()
		if status != 0 {
			http.Error(w, `{"error":"invalid_grant"}`, status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"fake-access-token","token_type":"Bearer"}`))
	})
	mux.HandleFunc("/userinfo", func(w http.ResponseWriter, r *http.Request) {
		fg.mu.Lock()
		fg.authHdr = r.Header.Get("Authorization")
		user := fg.user
		fg.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(user)
	})
	fg.server = httptest.NewServer(mux)
	t.Cleanup(fg.server.Close)
	return fg
}

func (fg *fakeGoogle) authConfig(t *testing.T) authConfig {
	t.Helper()
	return authConfig{
		googleClientID:     "test-client-id",
		googleClientSecret: "test-client-secret",
		redirectURI:        "https://game.example.test/api/auth/google/callback",
		dbPath:             filepath.Join(t.TempDir(), "auth.db"),
		googleAuthURL:      fg.server.URL + "/auth",
		googleTokenURL:     fg.server.URL + "/token",
		googleUserinfoURL:  fg.server.URL + "/userinfo",
	}
}

func newAuthTestService(t *testing.T, cfg authConfig) *authService {
	t.Helper()
	svc, err := newAuthService(cfg)
	if err != nil {
		t.Fatalf("newAuthService: %v", err)
	}
	t.Cleanup(func() {
		if err := svc.close(); err != nil {
			t.Errorf("close auth db: %v", err)
		}
	})
	return svc
}

func newAuthTestServer(t *testing.T, svc *authService) *httptest.Server {
	t.Helper()
	arena, coop := newRoom(mustParseEmbeddedMap(t)), newCoopRoom(mustParseCoopMap(t))
	ctx, cancel := context.WithCancel(context.Background())
	go arena.run(ctx)
	go coop.run(ctx)
	srv := httptest.NewServer(newHTTPMux(arena, coop, svc, nil))
	t.Cleanup(func() {
		srv.Close()
		cancel()
	})
	return srv
}

func noRedirectClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func findCookie(cookies []*http.Cookie, name string) *http.Cookie {
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// Полный happy-path: /me → /start → Google → /callback → users+sessions в
// SQLite → /me с cookie → /logout. Проверяет, что email реально сохранён,
// а сырой токен сессии в БД не лежит (только SHA-256 хеш).
func TestAuthGoogleFlowStoresEmailInSQLite(t *testing.T) {
	fg := newFakeGoogle(t)
	svc := newAuthTestService(t, fg.authConfig(t))
	srv := newAuthTestServer(t, svc)
	client := noRedirectClient()

	resp, err := client.Get(srv.URL + "/api/auth/me")
	if err != nil {
		t.Fatalf("GET /api/auth/me: %v", err)
	}
	var me authMeResponse
	if err := json.NewDecoder(resp.Body).Decode(&me); err != nil {
		t.Fatalf("decode /me: %v", err)
	}
	resp.Body.Close()
	if !me.Configured || me.Required || me.Authenticated {
		t.Fatalf("/me before login = %+v, want configured, optional, anonymous", me)
	}

	startResp, err := client.Get(srv.URL + "/api/auth/google/start")
	if err != nil {
		t.Fatalf("GET /start: %v", err)
	}
	startResp.Body.Close()
	if startResp.StatusCode != http.StatusFound {
		t.Fatalf("/start status = %d, want 302", startResp.StatusCode)
	}
	authLoc, err := url.Parse(startResp.Header.Get("Location"))
	if err != nil {
		t.Fatalf("parse /start Location: %v", err)
	}
	if authLoc.Path != "/auth" || authLoc.Query().Get("client_id") != "test-client-id" ||
		authLoc.Query().Get("redirect_uri") != "https://game.example.test/api/auth/google/callback" ||
		authLoc.Query().Get("scope") != "openid email profile" {
		t.Fatalf("unexpected Google auth URL: %s", authLoc.String())
	}
	state := authLoc.Query().Get("state")
	if state == "" {
		t.Fatal("state is empty")
	}
	stateCookie := findCookie(startResp.Cookies(), authCookieState)
	if stateCookie == nil || stateCookie.Value != state {
		t.Fatalf("state cookie = %+v, want value %q", stateCookie, state)
	}

	cbReq, err := http.NewRequest(http.MethodGet, srv.URL+"/api/auth/google/callback?code=fake-code&state="+url.QueryEscape(state), nil)
	if err != nil {
		t.Fatalf("build callback: %v", err)
	}
	cbReq.AddCookie(stateCookie)
	cbResp, err := client.Do(cbReq)
	if err != nil {
		t.Fatalf("GET /callback: %v", err)
	}
	cbResp.Body.Close()
	if cbResp.StatusCode != http.StatusFound || cbResp.Header.Get("Location") != "/?auth=ok" {
		t.Fatalf("callback status=%d location=%q, want 302 /?auth=ok", cbResp.StatusCode, cbResp.Header.Get("Location"))
	}
	sessionCookie := findCookie(cbResp.Cookies(), authCookieSession)
	if sessionCookie == nil || sessionCookie.Value == "" {
		t.Fatalf("session cookie missing: %+v", cbResp.Cookies())
	}
	if !sessionCookie.HttpOnly || sessionCookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("session cookie flags HttpOnly=%v SameSite=%v", sessionCookie.HttpOnly, sessionCookie.SameSite)
	}

	fg.mu.Lock()
	gotForm := fg.form
	gotAuth := fg.authHdr
	fg.mu.Unlock()
	if gotForm.Get("code") != "fake-code" || gotForm.Get("client_secret") != "test-client-secret" ||
		gotForm.Get("grant_type") != "authorization_code" ||
		gotForm.Get("redirect_uri") != "https://game.example.test/api/auth/google/callback" {
		t.Fatalf("token exchange form = %v", gotForm)
	}
	if gotAuth != "Bearer fake-access-token" {
		t.Fatalf("userinfo Authorization = %q", gotAuth)
	}

	var users, sessions int
	if err := svc.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users); err != nil {
		t.Fatalf("count users: %v", err)
	}
	if err := svc.db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&sessions); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	if users != 1 || sessions != 1 {
		t.Fatalf("users=%d sessions=%d, want 1/1", users, sessions)
	}
	var email, name, picture, lastLogin string
	if err := svc.db.QueryRow(`SELECT email, name, picture, last_login_at FROM users`).Scan(&email, &name, &picture, &lastLogin); err != nil {
		t.Fatalf("select user: %v", err)
	}
	if email != "bloodjazman@gmail.com" || name != "Slach" || picture != "https://example.test/p.png" || lastLogin == "" {
		t.Fatalf("stored user = %q %q %q %q", email, name, picture, lastLogin)
	}
	var storedHash string
	if err := svc.db.QueryRow(`SELECT token_hash FROM sessions`).Scan(&storedHash); err != nil {
		t.Fatalf("select session: %v", err)
	}
	if storedHash == sessionCookie.Value || storedHash != hashToken(sessionCookie.Value) {
		t.Fatalf("session token must be stored as SHA-256 hash, got %q", storedHash)
	}

	meReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/auth/me", nil)
	meReq.AddCookie(sessionCookie)
	meResp, err := client.Do(meReq)
	if err != nil {
		t.Fatalf("GET /me with session: %v", err)
	}
	if err := json.NewDecoder(meResp.Body).Decode(&me); err != nil {
		t.Fatalf("decode /me with session: %v", err)
	}
	meResp.Body.Close()
	if !me.Authenticated || me.Email != "bloodjazman@gmail.com" {
		t.Fatalf("/me with session = %+v", me)
	}

	// Повторный вход тем же email (другой регистр) не плодит пользователей.
	if _, err := svc.upsertUser(context.Background(), authUser{Email: "BLOODJAZMAN@gmail.com", Name: "Slach2"}); err != nil {
		t.Fatalf("upsert duplicate: %v", err)
	}
	if err := svc.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users); err != nil {
		t.Fatalf("count users: %v", err)
	}
	if users != 1 {
		t.Fatalf("users after duplicate upsert = %d, want 1", users)
	}

	logoutReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/auth/logout", nil)
	logoutReq.AddCookie(sessionCookie)
	logoutResp, err := client.Do(logoutReq)
	if err != nil {
		t.Fatalf("POST /logout: %v", err)
	}
	logoutResp.Body.Close()
	if logoutResp.StatusCode != http.StatusOK {
		t.Fatalf("logout status = %d", logoutResp.StatusCode)
	}
	if err := svc.db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&sessions); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	if sessions != 0 {
		t.Fatalf("sessions after logout = %d, want 0", sessions)
	}
}

func TestAuthRejectsStateMismatch(t *testing.T) {
	fg := newFakeGoogle(t)
	svc := newAuthTestService(t, fg.authConfig(t))
	srv := newAuthTestServer(t, svc)
	client := noRedirectClient()

	resp, err := client.Get(srv.URL + "/api/auth/google/callback?code=fake&state=wrong")
	if err != nil {
		t.Fatalf("GET /callback: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/?auth=error" {
		t.Fatalf("callback status=%d location=%q, want 302 /?auth=error", resp.StatusCode, resp.Header.Get("Location"))
	}
	var sessions int
	if err := svc.db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&sessions); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	if sessions != 0 {
		t.Fatalf("sessions = %d, want 0", sessions)
	}
}

func TestAuthUnconfigured(t *testing.T) {
	svc, err := newAuthService(authConfig{dbPath: filepath.Join(t.TempDir(), "auth.db")})
	if err != nil {
		t.Fatalf("newAuthService: %v", err)
	}
	t.Cleanup(func() { _ = svc.close() })
	srv := newAuthTestServer(t, svc)
	client := noRedirectClient()

	resp, err := client.Get(srv.URL + "/api/auth/me")
	if err != nil {
		t.Fatalf("GET /me: %v", err)
	}
	var me authMeResponse
	if err := json.NewDecoder(resp.Body).Decode(&me); err != nil {
		t.Fatalf("decode /me: %v", err)
	}
	resp.Body.Close()
	if me.Configured || me.Authenticated {
		t.Fatalf("/me unconfigured = %+v", me)
	}
	startResp, err := client.Get(srv.URL + "/api/auth/google/start")
	if err != nil {
		t.Fatalf("GET /start: %v", err)
	}
	startResp.Body.Close()
	if startResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("/start status = %d, want 503", startResp.StatusCode)
	}
}

func TestAuthRejectsUnverifiedEmail(t *testing.T) {
	fg := newFakeGoogle(t)
	fg.user.EmailVerified = false
	svc := newAuthTestService(t, fg.authConfig(t))
	srv := newAuthTestServer(t, svc)
	client := noRedirectClient()

	startResp, err := client.Get(srv.URL + "/api/auth/google/start")
	if err != nil {
		t.Fatalf("GET /start: %v", err)
	}
	startResp.Body.Close()
	stateCookie := findCookie(startResp.Cookies(), authCookieState)
	if stateCookie == nil {
		t.Fatal("state cookie missing")
	}
	authLoc, _ := url.Parse(startResp.Header.Get("Location"))
	state := authLoc.Query().Get("state")
	cbReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/auth/google/callback?code=fake&state="+url.QueryEscape(state), nil)
	cbReq.AddCookie(stateCookie)
	cbResp, err := client.Do(cbReq)
	if err != nil {
		t.Fatalf("GET /callback: %v", err)
	}
	cbResp.Body.Close()
	if cbResp.StatusCode != http.StatusFound || cbResp.Header.Get("Location") != "/?auth=error" {
		t.Fatalf("callback status=%d location=%q, want 302 /?auth=error", cbResp.StatusCode, cbResp.Header.Get("Location"))
	}
	var users int
	if err := svc.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users); err != nil {
		t.Fatalf("count users: %v", err)
	}
	if users != 0 {
		t.Fatalf("users = %d, want 0", users)
	}
}

// AUTH_REQUIRED=1: без cookie сессии WebSocket отвечает 401; с сессией —
// обычный join. Гость при необязательном входе допускается (см. TestWSRoom*).
func TestAuthRequiredGatesWebSocket(t *testing.T) {
	fg := newFakeGoogle(t)
	cfg := fg.authConfig(t)
	cfg.required = true
	svc := newAuthTestService(t, cfg)

	userID, err := svc.upsertUser(context.Background(), authUser{Email: "bloodjazman@gmail.com"})
	if err != nil {
		t.Fatalf("upsert user: %v", err)
	}
	token, err := svc.createSession(context.Background(), userID)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	srv := newAuthTestServer(t, svc)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, resp, err := websocket.Dial(ctx, wsURL, nil); err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("guest ws dial err=%v resp=%v, want 401", err, resp)
	}

	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": {authCookieSession + "=" + token}},
	})
	if err != nil {
		t.Fatalf("authenticated ws dial: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	if err := wsjson.Write(ctx, conn, map[string]any{"t": "join", "name": "t", "cls": "hacker", "team": -1}); err != nil {
		t.Fatalf("write join: %v", err)
	}
	for {
		var msg map[string]any
		if err := wsjson.Read(ctx, conn, &msg); err != nil {
			t.Fatalf("read welcome: %v", err)
		}
		if msg["t"] == "welcome" {
			break
		}
	}
}

func TestAuthRedirectURIDerivation(t *testing.T) {
	svc := newAuthTestService(t, authConfig{
		googleClientID:     "id",
		googleClientSecret: "secret",
		googleAuthURL:      "http://google.test/auth",
		dbPath:             filepath.Join(t.TempDir(), "auth.db"),
	})
	req := httptest.NewRequest(http.MethodGet, "http://game.local/api/auth/google/start", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Forwarded-Host", "hackstrike.example")
	if got := svc.googleRedirectURI(req); got != "https://hackstrike.example/api/auth/google/callback" {
		t.Fatalf("derived redirect URI = %q", got)
	}
	svc.cfg.publicBaseURL = "https://public.example/"
	if got := svc.googleRedirectURI(req); got != "https://public.example/api/auth/google/callback" {
		t.Fatalf("PUBLIC_BASE_URL redirect URI = %q", got)
	}
	svc.cfg.redirectURI = "https://explicit.example/cb"
	if got := svc.googleRedirectURI(req); got != "https://explicit.example/cb" {
		t.Fatalf("explicit redirect URI = %q", got)
	}
}

func TestLoadEnvFileDoesNotOverrideExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".env")
	content := "# comment\nGOOGLE_CLIENT_ID=\"client-123\"\nGOOGLE_CLIENT_SECRET='secret-456'\nEXISTING_KEY=new\n\nBROKEN_LINE\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write env: %v", err)
	}
	for _, key := range []string{"GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"} {
		if old, ok := os.LookupEnv(key); ok {
			t.Cleanup(func() { _ = os.Setenv(key, old) })
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(key) })
		}
		_ = os.Unsetenv(key)
	}
	t.Setenv("EXISTING_KEY", "old")
	// os.LookupEnv видит уже выставленные переменные — loadEnvFile не должен их трогать.
	if err := loadEnvFile(path); err != nil {
		t.Fatalf("loadEnvFile: %v", err)
	}
	if got := os.Getenv("GOOGLE_CLIENT_ID"); got != "client-123" {
		t.Fatalf("GOOGLE_CLIENT_ID = %q", got)
	}
	if got := os.Getenv("GOOGLE_CLIENT_SECRET"); got != "secret-456" {
		t.Fatalf("GOOGLE_CLIENT_SECRET = %q", got)
	}
	if got := os.Getenv("EXISTING_KEY"); got != "old" {
		t.Fatalf("EXISTING_KEY = %q, want old (existing env must win)", got)
	}
}
