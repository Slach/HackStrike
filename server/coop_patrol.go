package main

import "log"

// Патрули (ГДД §18.7): у порта дроидов может быть маршрут (patrol —
// [][x,z] в пропсе). С начала матча по нему ходит дроид порта, этаж не
// пустой до первой волны. Видимая цель или тревога — патруль бросает.

// coopSpawnPatrols — патрульные дроиды у портов с маршрутом (новый матч).
func (w *world) coopSpawnPatrols() {
	for _, p := range w.m.props {
		if p.Kind != "droidport" || len(p.Patrol) < 2 {
			continue
		}
		f := coopFloorIndex(w.m, p.Pos[1])
		kind := p.Text // text порта задаёт тип патрульного: scout|guard|tank; пусто — guard
		if _, ok := droidTypes[kind]; !ok {
			kind = "guard"
		}
		b := w.spawnDroid(kind, f, vec3(p.Pos))
		for _, pt := range p.Patrol {
			b.bot.patrol = append(b.bot.patrol, pt)
		}
		log.Printf("coop: patrol %s on floor %s", b.name, w.m.Floors[f].Label)
	}
}

// coopFactoryHeld — коммутатор цеха (§18.7, −4) во владении команды:
// волны на −5…−8 вдвое меньше. Коммутатор цеха — switch с text "factory".
func (w *world) coopFactoryHeld() bool {
	for _, p := range w.m.props {
		if p.Kind != "switch" || p.Text != "factory" {
			continue
		}
		d := w.cyber.devices[p.ID]
		if d == nil || d.owner == 0 {
			return false
		}
		o := w.players[d.owner]
		return o != nil && o.bot == nil && o.team == 0
	}
	return false
}
