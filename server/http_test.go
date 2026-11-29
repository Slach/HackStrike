package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// /api/map отдаёт ровно встроенную карту (bytes-в--bytes), /healthz — ok;
// ?mode=coop — карту «Firebird.ai» (§18.2), тоже проходящую валидатор.
func TestHTTPMapAndHealthz(t *testing.T) {
	r := newRoom(mustParseEmbeddedMap(t))
	coopMap, coopGrids := mustBuildCoopMap()
	srv := httptest.NewServer(newHTTPMux(r, newCoopRoom(coopMap, coopGrids)))
	defer srv.Close()
	client := srv.Client()

	resp, err := client.Get(srv.URL + "/api/map")
	if err != nil {
		t.Fatalf("GET /api/map: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("content-type = %q", ct)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if string(body) != string(h2dm1JSON) {
		t.Fatalf("/api/map body differs from embedded map (%d vs %d bytes)", len(body), len(h2dm1JSON))
	}
	if _, err := parseGameMap(body); err != nil {
		t.Fatalf("served map must parse: %v", err)
	}

	coopResp, err := client.Get(srv.URL + "/api/map?mode=coop")
	if err != nil {
		t.Fatalf("GET /api/map?mode=coop: %v", err)
	}
	defer coopResp.Body.Close()
	coopBody, err := io.ReadAll(coopResp.Body)
	if err != nil {
		t.Fatalf("read coop body: %v", err)
	}
	cm, err := parseGameMap(coopBody)
	if err != nil {
		t.Fatalf("served coop map must parse: %v", err)
	}
	if cm.Mode != "coop" || len(cm.Floors) != coopFloors {
		t.Fatalf("coop map mode=%q floors=%d", cm.Mode, len(cm.Floors))
	}

	hc, err := client.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	defer hc.Body.Close()
	if hc.StatusCode != http.StatusOK {
		t.Fatalf("healthz status = %d", hc.StatusCode)
	}
}
