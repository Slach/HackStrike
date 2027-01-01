package main

import "math"

// Цены программ и честные очереди по ресурсам (ГДД §20). Программа занимает
// долю процессора, пока работает: одна всегда идёт на полной скорости, несколько
// делят ресурс пропорционально ценам.

// progCost — цена программы (§20.1): CPU в TFLOPS, NPU в PFLOPS, NET в Мбит/с.
// RAM не дифференцирована — каждая программа деки занимает один слот.
type progCost struct{ cpu, npu, net float64 }

var progCosts = map[string]progCost{
	"portscan":  {cpu: 0.25, net: 10},
	"vulnscan":  {cpu: 0.5, net: 10},
	"trojan":    {cpu: 0.5, net: 10},
	"watcher":   {cpu: 0.1, net: 5},
	"firewall":  {cpu: 0.25, net: 5},
	"antivirus": {cpu: 0.25, net: 5},
	"rootkit":   {cpu: 0.5, net: 10},
	"cp":        {cpu: 0.1, net: 10},
	"mv":        {cpu: 0.1, net: 10},
	"rm":        {cpu: 0.2, net: 5},
}

const (
	// decrypt идёт на NPU — и на деке, и джобой на хосте (§16.4, §20.1).
	// 0.6: деке (NPU 0.5) хватает на одну программу, а на SRV (NPU 1.0)
	// вторая джоба уже перегружает хост — по 1/2 и trojan не ставится.
	decryptNPU = 0.6
	// копия, оставшаяся на хосте после джек-аута (§16.4), грузит его CPU
	hostCopyCPU = 0.1
)

// load2 — спрос на два ресурса хоста (TFLOPS / PFLOPS), сумма цен.
type load2 struct{ cpu, npu float64 }

func (c progCost) add(l load2) load2 {
	return load2{cpu: l.cpu + c.cpu, npu: l.npu + c.npu}
}

// share — скорость программы относительно полной при спросе demand на ресурс
// и паспорте host (§20.2, §20.3). Пока спрос влезает в паспорт, каждой
// программе хватает её доли — полный ход; при перегрузке ресурс делится
// пропорционально ценам (цена / спрос). Минимум по ресурсам, которые
// программа использует. Паспорт 0 означает «всегда перегружен».
func (c progCost) share(demand, host load2) float64 {
	s := 1.0
	if c.cpu > 0 && demand.cpu > host.cpu {
		s = math.Min(s, c.cpu/demand.cpu)
	}
	if c.npu > 0 && demand.npu > host.npu {
		s = math.Min(s, c.npu/demand.npu)
	}
	return s
}

// full — спрос достиг паспорта по CPU или NPU: хост занят (§20.4).
func (l load2) full(host load2) bool {
	const eps = 1e-9
	return (host.cpu > 0 && l.cpu >= host.cpu-eps) || (host.npu > 0 && l.npu >= host.npu-eps)
}

// used — загрузка в долях 0..1 (для графика на карте): спрос / паспорт.
func (l load2) used(host load2) float64 {
	if host.cpu <= 0 {
		return 0
	}
	return math.Min(1, l.cpu/host.cpu)
}

func (l load2) usedNPU(host load2) float64 {
	if host.npu <= 0 {
		return 0
	}
	return math.Min(1, l.npu/host.npu)
}

func (d *device) spec() load2 { return load2{cpu: d.cpu, npu: d.npu} }

// costOf — цена работающей программы.
func costOf(p *program) progCost {
	if p.prog == "decrypt" {
		return progCost{npu: decryptNPU}
	}
	return progCosts[p.prog]
}

// hosts — устройства, которые программа грузит, кроме деки (§20.1): сканы и
// софт — цель; cp/mv — источник и приёмник. portscan, rootkit (цель — дроид)
// и decrypt на деке хостов не трогают. «deck» и неизвестные id отсеиваются.
func (w *world) progHosts(p *program) []*device {
	var ids []string
	switch p.prog {
	case "cp", "mv":
		ids = []string{p.dev, p.dst}
	case "portscan", "rootkit", "decrypt":
		return nil
	default:
		ids = []string{p.dev}
	}
	var out []*device
	for _, id := range ids {
		if id == "" || id == "deck" {
			continue
		}
		if d := w.cyber.devices[id]; d != nil {
			out = append(out, d)
		}
	}
	return out
}

// hostDemands — спрос каждого устройства: программы всех хакеров (включая
// ИИ-защитника) и джобы хоста (decrypt — NPU, копия после джек-аута — CPU).
func (w *world) hostDemands() map[string]load2 {
	out := map[string]load2{}
	for _, pl := range w.players {
		if !pl.jacked {
			continue
		}
		for _, p := range pl.progs {
			c := costOf(p)
			for _, d := range w.progHosts(p) {
				out[d.id] = c.add(out[d.id])
			}
		}
	}
	for _, d := range w.cyber.devices {
		for _, j := range d.jobs {
			if j.dst == "" {
				out[d.id] = (progCost{npu: decryptNPU}).add(out[d.id])
			} else {
				out[d.id] = (progCost{cpu: hostCopyCPU}).add(out[d.id])
			}
		}
	}
	return out
}

// hostShare — во сколько раз замедлена программа хостами, на которых она
// работает (§20.3): доли перемножаются.
func (w *world) hostShare(p *program, demand map[string]load2) float64 {
	s := 1.0
	c := costOf(p)
	for _, d := range w.progHosts(p) {
		s *= c.share(demand[d.id], d.spec())
	}
	return s
}

// deckDemands — спрос деки игрока: CPU и NPU отдельно, чтобы decrypt на NPU не
// тормозил CPU-программы (§20.2).
func deckDemands(pl *player) load2 {
	var d load2
	for _, p := range pl.progs {
		d = costOf(p).add(d)
	}
	return d
}

// hostLoadNow — спрос хостов на текущий тик: снимок из simulateTick, а если
// тика после последнего изменения ещё не было — свежий расчёт.
func (w *world) hostLoadNow() map[string]load2 {
	if w.hostLoad == nil || w.hostLoadTick != w.tick {
		w.hostLoad, w.hostLoadTick = w.hostDemands(), w.tick
	}
	return w.hostLoad
}

// hostLoadView — загрузка известных игроку устройств для карты сети (§20.6):
// id → [cpu, npu] в долях 0..1, только занятые.
func (w *world) hostLoadView(pl *player, demand map[string]load2) map[string][2]float64 {
	out := map[string][2]float64{}
	for id, l := range demand {
		d := w.cyber.devices[id]
		if d == nil || !pl.scanned[id] {
			continue
		}
		v := [2]float64{round3(l.used(d.spec())), round3(l.usedNPU(d.spec()))}
		if v != [2]float64{} {
			out[id] = v
		}
	}
	return out
}
