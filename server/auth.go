package main

// Простая авторизация через Google (ГДД §15.52): OAuth 2.0 code flow прямо в
// Go-сервере + SQLite для email и сессий. Внешний IdP и PostgreSQL не нужны —
// на стенде мало RAM, а цель пока одна: получить подтверждённый Google email и
// сохранить его. Паролей и секретов в браузере нет: GOOGLE_CLIENT_SECRET
// знает только сервер.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite" // pure-Go SQLite: работает при CGO_ENABLED=0 в образе FROM scratch
)

const (
	authCookieSession = "hs_session"
	authCookieState   = "hs_oauth_state"
	authSessionTTL    = 30 * 24 * time.Hour
	authStateTTL      = 10 * time.Minute
	authCookiePath    = "/"
	authStatePath     = "/api/auth/google"
	authCallbackPath  = "/api/auth/google/callback"

	defaultGoogleAuthURL     = "https://accounts.google.com/o/oauth2/v2/auth"
	defaultGoogleTokenURL    = "https://oauth2.googleapis.com/token"
	defaultGoogleUserinfoURL = "https://openidconnect.googleapis.com/v1/userinfo"
)

const authSchema = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    picture TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_login_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
`

// authConfig — только переменные окружения (ГДД §15.52). Значения по
// умолчанию и Google-эндпоинты подставляются в withDefaults: в тестах их
// можно переопределить на httptest-сервер без выхода в интернет.
type authConfig struct {
	googleClientID     string
	googleClientSecret string
	redirectURI        string // GOOGLE_REDIRECT_URI; пусто — вычислить из запроса
	publicBaseURL      string // PUBLIC_BASE_URL; пусто — из Host/Forwarded
	dbPath             string // AUTH_DB_PATH; по умолчанию ./hackstrike.db
	required           bool   // AUTH_REQUIRED=1 — без сессии /ws отвечает 401
	googleAuthURL      string
	googleTokenURL     string
	googleUserinfoURL  string
}

func authConfigFromEnv() authConfig {
	return authConfig{
		googleClientID:     os.Getenv("GOOGLE_CLIENT_ID"),
		googleClientSecret: os.Getenv("GOOGLE_CLIENT_SECRET"),
		redirectURI:        os.Getenv("GOOGLE_REDIRECT_URI"),
		publicBaseURL:      strings.TrimRight(os.Getenv("PUBLIC_BASE_URL"), "/"),
		dbPath:             os.Getenv("AUTH_DB_PATH"),
		required:           envBool("AUTH_REQUIRED"),
		googleAuthURL:      os.Getenv("GOOGLE_AUTH_URL"),
		googleTokenURL:     os.Getenv("GOOGLE_TOKEN_URL"),
		googleUserinfoURL:  os.Getenv("GOOGLE_USERINFO_URL"),
	}
}

func (c authConfig) withDefaults() authConfig {
	if c.dbPath == "" {
		c.dbPath = "hackstrike.db"
	}
	if c.googleAuthURL == "" {
		c.googleAuthURL = defaultGoogleAuthURL
	}
	if c.googleTokenURL == "" {
		c.googleTokenURL = defaultGoogleTokenURL
	}
	if c.googleUserinfoURL == "" {
		c.googleUserinfoURL = defaultGoogleUserinfoURL
	}
	c.publicBaseURL = strings.TrimRight(c.publicBaseURL, "/")
	return c
}

func envBool(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

type authUser struct {
	Email   string
	Name    string
	Picture string
}

type authMeResponse struct {
	Configured    bool   `json:"configured"`
	Required      bool   `json:"required"`
	Authenticated bool   `json:"authenticated"`
	Email         string `json:"email,omitempty"`
	Name          string `json:"name,omitempty"`
	Picture       string `json:"picture,omitempty"`
}

type googleUserinfo struct {
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Name          string `json:"name"`
	Picture       string `json:"picture"`
}

type authService struct {
	cfg        authConfig
	db         *sql.DB
	httpClient *http.Client
}

func newAuthService(cfg authConfig) (*authService, error) {
	cfg = cfg.withDefaults()
	if dir := filepath.Dir(cfg.dbPath); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("auth: create db dir %s: %w", dir, err)
		}
	}
	db, err := sql.Open("sqlite", cfg.dbPath)
	if err != nil {
		return nil, fmt.Errorf("auth: open sqlite %s: %w", cfg.dbPath, err)
	}
	// Одна сессия БД: трафик авторизации мизерный, зато нет гонок за
	// блокировку файла SQLite между параллельными запросами.
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`PRAGMA busy_timeout = 5000`); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("auth: sqlite pragma: %w", err)
	}
	if _, err := db.Exec(authSchema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("auth: sqlite schema: %w", err)
	}
	return &authService{
		cfg:        cfg,
		db:         db,
		httpClient: &http.Client{Timeout: 15 * time.Second},
	}, nil
}

func (a *authService) close() error {
	return a.db.Close()
}

// configured — задана ли пара client id/secret; без неё кнопка входа скрыта,
// а /api/auth/google/start отвечает 503.
func (a *authService) configured() bool {
	return a.cfg.googleClientID != "" && a.cfg.googleClientSecret != ""
}

func (a *authService) googleRedirectURI(r *http.Request) string {
	if a.cfg.redirectURI != "" {
		return a.cfg.redirectURI
	}
	base := a.cfg.publicBaseURL
	if base == "" {
		host := requestHost(r)
		scheme := "https"
		if proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); proto != "" {
			scheme = strings.ToLower(proto)
		} else if isLocalHost(host) {
			scheme = "http"
		}
		base = scheme + "://" + host
	}
	return strings.TrimRight(base, "/") + authCallbackPath
}

func requestHost(r *http.Request) string {
	if fh := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); fh != "" {
		return fh
	}
	return r.Host
}

// isLocalHost — dev-запуск на localhost/127.0.0.1 идёт по http; публичный
// стенд за zrok — https даже если прокси не пробросил X-Forwarded-Proto.
func isLocalHost(host string) bool {
	h := host
	if hostOnly, _, err := net.SplitHostPort(host); err == nil {
		h = hostOnly
	}
	switch strings.ToLower(strings.Trim(h, "[]")) {
	case "localhost", "127.0.0.1", "::1":
		return true
	default:
		return false
	}
}

func (a *authService) isHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if strings.HasPrefix(a.cfg.publicBaseURL, "https://") || strings.HasPrefix(a.cfg.redirectURI, "https://") {
		return true
	}
	if proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); proto != "" {
		return strings.EqualFold(proto, "https")
	}
	return !isLocalHost(requestHost(r))
}

func randomToken(bytes int) (string, error) {
	buf := make([]byte, bytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("auth: write json: %v", err)
	}
}

func (a *authService) upsertUser(ctx context.Context, u authUser) (int64, error) {
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := a.db.ExecContext(ctx, `
		INSERT INTO users (email, name, picture, created_at, last_login_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(email) DO UPDATE SET
			name = excluded.name,
			picture = excluded.picture,
			last_login_at = excluded.last_login_at
	`, u.Email, u.Name, u.Picture, now, now); err != nil {
		return 0, err
	}
	var id int64
	if err := a.db.QueryRowContext(ctx, `SELECT id FROM users WHERE email = ?`, u.Email).Scan(&id); err != nil {
		return 0, err
	}
	return id, nil
}

func (a *authService) createSession(ctx context.Context, userID int64) (string, error) {
	token, err := randomToken(32)
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	// Просроченные сессии чистим на каждом входе — отдельный таймер не нужен.
	if _, err := a.db.ExecContext(ctx, `DELETE FROM sessions WHERE expires_at <= ?`, now.Format(time.RFC3339)); err != nil {
		return "", err
	}
	expires := now.Add(authSessionTTL)
	if _, err := a.db.ExecContext(ctx,
		`INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
		hashToken(token), userID, now.Format(time.RFC3339), expires.Format(time.RFC3339)); err != nil {
		return "", err
	}
	return token, nil
}

func (a *authService) userBySession(ctx context.Context, token string) (*authUser, error) {
	if token == "" {
		return nil, nil
	}
	var u authUser
	err := a.db.QueryRowContext(ctx, `
		SELECT u.email, u.name, u.picture
		FROM sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = ? AND s.expires_at > ?
	`, hashToken(token), time.Now().UTC().Format(time.RFC3339)).Scan(&u.Email, &u.Name, &u.Picture)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

func (a *authService) deleteSession(ctx context.Context, token string) error {
	if token == "" {
		return nil
	}
	_, err := a.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash = ?`, hashToken(token))
	return err
}

func (a *authService) userFromRequest(r *http.Request) (*authUser, error) {
	c, err := r.Cookie(authCookieSession)
	if err != nil {
		return nil, nil
	}
	return a.userBySession(r.Context(), c.Value)
}

func (a *authService) setStateCookie(w http.ResponseWriter, r *http.Request, state string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     authCookieState,
		Value:    state,
		Path:     authStatePath,
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   a.isHTTPS(r),
	})
}

func (a *authService) setSessionCookie(w http.ResponseWriter, r *http.Request, token string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     authCookieSession,
		Value:    token,
		Path:     authCookiePath,
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   a.isHTTPS(r),
	})
}

// handleAuthStart — GET /api/auth/google/start: state в cookie и редирект на
// Google.
func (a *authService) handleAuthStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	if !a.configured() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "google_auth_not_configured"})
		return
	}
	state, err := randomToken(32)
	if err != nil {
		log.Printf("auth: state generation: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "state_generation_failed"})
		return
	}
	a.setStateCookie(w, r, state, int(authStateTTL.Seconds()))
	q := url.Values{}
	q.Set("client_id", a.cfg.googleClientID)
	q.Set("redirect_uri", a.googleRedirectURI(r))
	q.Set("response_type", "code")
	q.Set("scope", "openid email profile")
	q.Set("state", state)
	q.Set("access_type", "online")
	q.Set("prompt", "select_account")
	http.Redirect(w, r, a.cfg.googleAuthURL+"?"+q.Encode(), http.StatusFound)
}

// handleAuthCallback — GET /api/auth/google/callback: сверка state, обмен
// code→access_token, userinfo, upsert email в SQLite и сессия.
func (a *authService) handleAuthCallback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	a.setStateCookie(w, r, "", -1)
	if !a.configured() {
		redirectAuthResult(w, r, "error")
		return
	}
	if e := strings.TrimSpace(r.URL.Query().Get("error")); e != "" {
		log.Printf("auth: google callback error: %s", e)
		redirectAuthResult(w, r, "error")
		return
	}
	state := r.URL.Query().Get("state")
	stateCookie, err := r.Cookie(authCookieState)
	if err != nil || stateCookie.Value == "" ||
		subtle.ConstantTimeCompare([]byte(stateCookie.Value), []byte(state)) != 1 {
		log.Printf("auth: google callback state mismatch")
		redirectAuthResult(w, r, "error")
		return
	}
	code := strings.TrimSpace(r.URL.Query().Get("code"))
	if code == "" {
		log.Printf("auth: google callback without code")
		redirectAuthResult(w, r, "error")
		return
	}
	accessToken, err := a.exchangeCode(r.Context(), code, a.googleRedirectURI(r))
	if err != nil {
		log.Printf("auth: google token exchange: %v", err)
		redirectAuthResult(w, r, "error")
		return
	}
	user, err := a.fetchUserinfo(r.Context(), accessToken)
	if err != nil {
		log.Printf("auth: google userinfo: %v", err)
		redirectAuthResult(w, r, "error")
		return
	}
	user.Email = strings.TrimSpace(user.Email)
	if user.Email == "" || !strings.Contains(user.Email, "@") {
		log.Printf("auth: google userinfo without email")
		redirectAuthResult(w, r, "error")
		return
	}
	userID, err := a.upsertUser(r.Context(), user)
	if err != nil {
		log.Printf("auth: upsert user: %v", err)
		redirectAuthResult(w, r, "error")
		return
	}
	sessionToken, err := a.createSession(r.Context(), userID)
	if err != nil {
		log.Printf("auth: create session: %v", err)
		redirectAuthResult(w, r, "error")
		return
	}
	a.setSessionCookie(w, r, sessionToken, int(authSessionTTL.Seconds()))
	log.Printf("auth: google sign-in %s (user %d)", user.Email, userID)
	// §19.5: логирование входа через Google (серверное событие)
	analyticsEvent("player_login", "", "", clientHost(r), map[string]any{"email": user.Email})
	redirectAuthResult(w, r, "ok")
}

func redirectAuthResult(w http.ResponseWriter, r *http.Request, result string) {
	http.Redirect(w, r, "/?auth="+url.QueryEscape(result), http.StatusFound)
}

func (a *authService) exchangeCode(ctx context.Context, code, redirectURI string) (string, error) {
	form := url.Values{}
	form.Set("code", code)
	form.Set("client_id", a.cfg.googleClientID)
	form.Set("client_secret", a.cfg.googleClientSecret)
	form.Set("redirect_uri", redirectURI)
	form.Set("grant_type", "authorization_code")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.cfg.googleTokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("token endpoint status %d: %s", resp.StatusCode, bodySnippet(body))
	}
	var out struct {
		AccessToken string `json:"access_token"`
		Error       string `json:"error"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return "", fmt.Errorf("decode token response: %w", err)
	}
	if out.Error != "" {
		return "", fmt.Errorf("token endpoint error: %s", out.Error)
	}
	if out.AccessToken == "" {
		return "", errors.New("token endpoint returned empty access_token")
	}
	return out.AccessToken, nil
}

func (a *authService) fetchUserinfo(ctx context.Context, accessToken string) (authUser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.cfg.googleUserinfoURL, nil)
	if err != nil {
		return authUser{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return authUser{}, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return authUser{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return authUser{}, fmt.Errorf("userinfo endpoint status %d: %s", resp.StatusCode, bodySnippet(body))
	}
	var info googleUserinfo
	if err := json.Unmarshal(body, &info); err != nil {
		return authUser{}, fmt.Errorf("decode userinfo: %w", err)
	}
	if !info.EmailVerified {
		return authUser{}, errors.New("google email is not verified")
	}
	return authUser{Email: info.Email, Name: info.Name, Picture: info.Picture}, nil
}

func bodySnippet(body []byte) string {
	const max = 300
	s := strings.TrimSpace(string(body))
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}

// handleAuthMe — GET /api/auth/me: состояние входа и профиль для UI.
func (a *authService) handleAuthMe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	user, err := a.userFromRequest(r)
	if err != nil {
		log.Printf("auth: session lookup: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "session_lookup_failed"})
		return
	}
	resp := authMeResponse{
		Configured:    a.configured(),
		Required:      a.cfg.required,
		Authenticated: user != nil,
	}
	if user != nil {
		resp.Email = user.Email
		resp.Name = user.Name
		resp.Picture = user.Picture
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleAuthLogout — POST /api/auth/logout: удалить сессию из SQLite и сбросить
// cookie (IDOR-безопасно: удаляем только по своему cookie).
func (a *authService) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	if c, err := r.Cookie(authCookieSession); err == nil {
		if err := a.deleteSession(r.Context(), c.Value); err != nil {
			log.Printf("auth: logout delete session: %v", err)
		} else {
			// §19.5: выход из Google-сессии
			analyticsEvent("player_logout", "", "", clientHost(r), nil)
		}
	}
	a.setSessionCookie(w, r, "", -1)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// loadEnvFiles подхватывает .env для локального `go run .`: docker-compose
// передаёт переменные через environment, а при запуске из server/ корневой
// .env лежит уровнем выше. Уже выставленные в окружении переменные не
// перетираются. ENV_FILE задаёт путь явно.
func loadEnvFiles() {
	if p := os.Getenv("ENV_FILE"); p != "" {
		if err := loadEnvFile(p); err != nil {
			log.Printf("auth: %v", err)
		}
		return
	}
	for _, p := range []string{".env", "../.env"} {
		if _, err := os.Stat(p); err != nil {
			continue
		}
		if err := loadEnvFile(p); err != nil {
			log.Printf("auth: %v", err)
		}
		log.Printf("auth: loaded env file %s", p)
		return
	}
}

func loadEnvFile(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read env file %s: %w", path, err)
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		if _, exists := os.LookupEnv(key); exists {
			continue
		}
		val = strings.TrimSpace(val)
		if len(val) >= 2 &&
			((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = val[1 : len(val)-1]
		}
		if err := os.Setenv(key, val); err != nil {
			return fmt.Errorf("set %s: %w", key, err)
		}
	}
	return nil
}
