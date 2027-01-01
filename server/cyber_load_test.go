package main

import (
	"testing"
	"time"
)

// Цены программ и честные очереди по ресурсам (ГДД §20).

func near(a, b float64) bool {
	const eps = 1e-9
	return a > b-eps && a < b+eps
}

// TestLoadShare — формула доли (§20.2): пока спрос в паспорте — полный ход,
// при перегрузке — цена/спрос; минимум по ресурсам программы.
func TestLoadShare(t *testing.T) {
	deck := load2{cpu: deckCPU, npu: deckNPU}
	scan := progCosts["vulnscan"]
	port := progCosts["portscan"]
	cases := []struct {
		name   string
		c      progCost
		demand load2
		want   float64
	}{
		{"lone scan", scan, scan.add(load2{}), 1},
		{"scan + portscan fit the deck", scan, scan.add(port.add(load2{})), 1},
		{"three scans overload: 1/3 each", scan, scan.add(scan.add(scan.add(load2{}))), 1.0 / 3},
		{"five portscans: 1/5 each (GDD §5.1)", port, func() load2 {
			var l load2
			for i := 0; i < 5; i++ {
				l = port.add(l)
			}
			return l
		}(), 0.2},
		{"scan among three scans: proportional", port, port.add(scan.add(scan.add(load2{}))), 0.25 / 1.25},
		{"decrypt on NPU ignores CPU demand", progCost{npu: decryptNPU}, load2{cpu: 9, npu: decryptNPU}, 1},
		{"two decrypts on the deck: 1/2", progCost{npu: decryptNPU}, load2{npu: 2 * decryptNPU}, 0.5},
	}
	for _, c := range cases {
		if got := c.c.share(c.demand, deck); !near(got, c.want) {
			t.Errorf("%s: share %v, want %v", c.name, got, c.want)
		}
	}
	// паспорт 0 — всегда перегружен
	if got := scan.share(scan.add(scan.add(load2{})), load2{}); !near(got, 0.5) {
		t.Errorf("zero passport: share %v, want 0.5", got)
	}
}

// progTick — один тик деки игрока и прирост прогресса каждой его программы.
func progTick(w *world, pl *player) []float64 {
	w.simulateTick()
	out := make([]float64, len(pl.progs))
	for i, p := range pl.progs {
		out[i] = p.progress
	}
	return out
}

// TestDeckQueueByCost — очереди деки (§20.2): лёгкие программы в паспорте не
// тормозят друг друга, за паспортом делят по ценам, decrypt идёт на NPU.
func TestDeckQueueByCost(t *testing.T) {
	dt := 1.0 / 30
	run := func(progs ...*program) []float64 {
		w, h, _ := decryptWorld(t)
		h.progs = progs
		return progTick(w, h)
	}
	two := run(&program{prog: "portscan", work: 2}, &program{prog: "portscan", work: 2})
	if !near(two[0], dt) || !near(two[1], dt) {
		t.Fatalf("two portscans fit the deck (0.5 of 1.0): both full speed, got %v", two)
	}
	var five []*program
	for i := 0; i < 5; i++ {
		five = append(five, &program{prog: "portscan", work: 2})
	}
	for i, v := range run(five...) {
		if !near(v, dt/5) {
			t.Fatalf("portscan %d of 5: progress %v, want %v", i, v, dt/5)
		}
	}
	mix := run(&program{prog: "portscan", work: 2}, &program{prog: "vulnscan", dev: "s1", work: 3})
	// спрос 0.75 ≤ 1.0 — обе на полном ходу (vulnscan одинока на хосте)
	if !near(mix[0], dt) || !near(mix[1], dt) {
		t.Fatalf("portscan + vulnscan fit the deck: both full speed, got %v", mix)
	}
	dec := run(&program{prog: "decrypt", dev: "deck", work: 1}, &program{prog: "vulnscan", dev: "s1", work: 3})
	if !near(dec[0], dt) || !near(dec[1], dt) {
		t.Fatalf("decrypt (NPU) must not slow a CPU program and vice versa, got %v", dec)
	}
	twoDec := run(&program{prog: "decrypt", dev: "deck", work: 1}, &program{prog: "decrypt", dev: "deck", work: 1})
	if !near(twoDec[0], dt/2) || !near(twoDec[1], dt/2) {
		t.Fatalf("two decrypts share NPU 0.5: half speed each, got %v", twoDec)
	}
}

// TestDeckStatusLoads — графики деки (§20.2) и загрузка устройств в deck
// (§20.6): суммы цен к паспорту.
func TestDeckStatusLoads(t *testing.T) {
	w, h, clock := decryptWorld(t)
	h.scanned["s1"] = true
	h.progs = []*program{
		{prog: "portscan", work: 2},
		{prog: "vulnscan", dev: "s1", work: 3},
		{prog: "decrypt", dev: "deck", work: 1},
	}
	var deck message
	for i := 0; i < deckStatusEvery && deck == nil; i++ {
		*clock = clock.Add(time.Second / 30)
		w.simulateTick()
		for _, m := range w.takeOut() {
			if m.to == h.id && m.msg["t"] == "deck" {
				deck = m.msg
			}
		}
	}
	if deck == nil {
		t.Fatal("no deck status in half a second")
	}
	if got := deck["cpuLoad"]; !near(got.(float64), 0.75) {
		t.Errorf("cpuLoad %v, want 0.75 (0.25 + 0.5)", got)
	}
	if got := deck["npuLoad"]; !near(got.(float64), 1) {
		t.Errorf("npuLoad %v, want 1 (decrypt 0.5 of NPU 0.5)", got)
	}
	if got := deck["ramUsed"]; got != 3 {
		t.Errorf("ramUsed %v, want 3 slots", got)
	}
	if got := deck["netLoad"]; !near(got.(float64), 0.2) {
		t.Errorf("netLoad %v, want 0.2 ((10 + 10 + 0) / terminal 100)", got)
	}
	load, ok := deck["load"].(map[string][2]float64)
	if !ok {
		t.Fatalf("load must be a map, got %T", deck["load"])
	}
	// vulnscan один на switch (паспорт CPU 0.2): спрос 0.5 = 100 %
	if load["s1"] != [2]float64{1, 0} || len(load) != 1 {
		t.Errorf("load %v, want only s1 at [1 0]", load)
	}
}

// TestHostLoadSlowsCompetitors — загрузка устройств (§20.3): один хакер на
// хосте идёт на полном ходу, два vulnscan на один switch — вдвое медленнее
// каждый, независимо от команды.
func TestHostLoadSlowsCompetitors(t *testing.T) {
	w, h, clock := decryptWorld(t)
	h2 := w.addPlayer(2, "h2", "hacker", 1)
	jackAt(w, h2, "t2")
	scan := func() *program { return &program{prog: "vulnscan", dev: "s1", work: 3} }
	h.progs = []*program{scan()}
	if got := progTick(w, h)[0]; !near(got, 1.0/30) {
		t.Fatalf("lone vulnscan on a host: full speed, got %v", got)
	}
	h.progs = []*program{scan()}
	h2.progs = []*program{scan()}
	*clock = clock.Add(time.Second / 30)
	w.simulateTick()
	if !near(h.progs[0].progress, 1.0/60) || !near(h2.progs[0].progress, 1.0/60) {
		t.Fatalf("two vulnscans on one switch (passport 0.2, demand 1.0): half speed each, got %v / %v",
			h.progs[0].progress, h2.progs[0].progress)
	}
}

// TestTrojanBusyOnLoadedHost — отказ busy (§20.4): SRV с двумя джобами
// decrypt (NPU 100 %) не принимает trojan, с одной — принимает; отказ уходит
// причиной busy.
func TestTrojanBusyOnLoadedHost(t *testing.T) {
	w, h, _ := decryptWorld(t)
	srv := w.cyber.devices["doorkey"]
	srv.vulnedBy[h.id] = true
	srv.items = append(srv.items,
		dataItem{Name: "door_key_2", MB: 60, Enc: true},
		dataItem{Name: "door_key_3", MB: 60, Enc: true})
	run := func() {
		w.handleMessage(h, message{"t": "run", "prog": "trojan", "dev": "doorkey"})
	}
	w.handleMessage(h, message{"t": "run", "prog": "decrypt", "dev": "doorkey", "data": "door_key_2"})
	run()
	if len(h.progs) != 1 || h.progs[0].prog != "trojan" {
		t.Fatalf("one decrypt job is 50%% of SRV NPU: trojan must start, progs=%v", h.progs)
	}
	h.progs = nil
	w.takeOut()
	w.handleMessage(h, message{"t": "run", "prog": "decrypt", "dev": "doorkey", "data": "door_key_3"})
	run()
	if len(h.progs) != 0 {
		t.Fatalf("two decrypt jobs load SRV NPU to 100%%: trojan must be refused, progs=%v", h.progs)
	}
	for _, m := range w.takeOut() {
		if m.to == h.id && m.msg["t"] == "denied" && m.msg["reason"] == "busy" {
			return
		}
	}
	t.Fatal("no denied busy for the trojan on a loaded host")
}
