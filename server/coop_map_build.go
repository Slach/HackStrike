package main

import (
	"encoding/json"
	"math/rand"
	"strconv"
)

// buildCoopMap — карта «Firebird.ai»: JSON в формате /api/map (§18.2) и сетки
// этажей (навигация дроидов, BFS кабелей, тесты связности).
func buildCoopMap() ([]byte, []*coopGrid) {
	grids := make([]*coopGrid, 0, coopFloors)
	m := struct {
		Name      string                  `json:"name"`
		Mode      string                  `json:"mode"`
		Bounds    [3]float64              `json:"bounds"`
		Colliders []collider              `json:"colliders"`
		Spawns    map[string][][3]float64 `json:"spawns"`
		Props     []mapProp               `json:"props"`
		Floors    []coopFloorInfo         `json:"floors"`
	}{
		Name:   "firebird",
		Mode:   "coop",
		Bounds: [3]float64{coopSize, coopFloors*coopFloorH + 1, coopSize},
		Spawns: map[string][][3]float64{
			// старт — у северного края подъезда: здание и вход — на юге (идём к нему)
			"0": {{22.5, coopFloorTop(0), 4.5}, {28.5, coopFloorTop(0), 4.5}, {22.5, coopFloorTop(0), 7.5}, {28.5, coopFloorTop(0), 7.5}},
			"1": {{22.5, coopFloorTop(0), 13.5}},
		},
	}
	for f := range coopFloorSpec {
		grids = append(grids, buildCoopFloor(&m.Colliders, &m.Props, &m.Floors, f))
	}
	b, err := json.Marshal(m)
	if err != nil {
		panic("coop map: marshal: " + err.Error()) // структура статична — ошибка невозможна
	}
	return b, grids
}

// coopMapJSON — карта коопа для /api/map?mode=coop (генератор
// детерминированный — ответ одинаков при каждом вызове).
func coopMapJSON() []byte {
	data, _ := buildCoopMap()
	return data
}

// mustBuildCoopMap — распарсенная карта коопа (валидация та же, что у
// арены) и сетки этажей; вызывается один раз на старте.
func mustBuildCoopMap() (*gameMap, []*coopGrid) {
	data, grids := buildCoopMap()
	m, err := parseGameMap(data)
	if err != nil {
		panic("coop map: generator produced invalid map: " + err.Error())
	}
	return m, grids
}

// buildCoopFloor — один этаж: тамбур/спуск, устройства, ловушки, слэб с
// проёмами и стены, слитые по строкам. Сид этажа свой — планировки не
// повторяются, карта в целом детерминирована.
func buildCoopFloor(cols *[]collider, props *[]mapProp, floors *[]coopFloorInfo, f int) *coopGrid {
	spec := &coopFloorSpec[f]
	rnd := rand.New(rand.NewSource(int64(coopSeed + f*7919)))
	fy, top := coopFloorY(f), coopFloorTop(f)
	south := f%2 == 0 // шлюз на юге (вход, −2, …) или на севере
	last := f == coopFloors-1
	id := strconv.Itoa(f)
	addWall := func(min, max [3]float64) {
		*cols = append(*cols, collider{Min: min, Max: max, Kind: "wall"})
	}
	prop := func(p mapProp) { *props = append(*props, p) }

	g := layoutGrid(spec.layout, rnd)
	carvePockets(g, f, spec.bridge)
	if f == 0 {
		// подъезд (ревью владельца: «сначала идём к зданию…»): улица без
		// потолка, фасад датацентра на всю ширину с единственной дверью — её
		// открывает копия №7 после разговора и пятнашек (§18.9)
		for cx := 1; cx <= 15; cx++ {
			if cx != 8 {
				g.w[cx][10] = true
			}
		}
		// улица (ревью владельца: «улица пустая», «вход не читается»,
		// «где сука дверь то?»): вывеска и светящаяся рамка-сканер делают
		// дверь заметной издалека, разметка ведёт от спавна к входу; детали
		// — по краям улицы, центр и путь к двери свободны (навигация
		// дроидов и e2e). Коллайдеры — только у корпусов.
		prop(mapProp{Kind: "sign", ID: "signFirebird", Pos: [3]float64{25.5, top + 5.6, 29.7}, Size: [3]float64{10, 1.8, 0.3}, Text: "Firebird.ai"})
		prop(mapProp{Kind: "arch", ID: "archIn", Pos: [3]float64{25.5, top, 28.6}})
		addWall([3]float64{23.15, top, 28.35}, [3]float64{23.65, top + 3.6, 28.85})
		addWall([3]float64{27.35, top, 28.35}, [3]float64{27.85, top + 3.6, 28.85})
		for i, lp := range [][2]float64{{12, 8}, {12, 16}, {12, 24}, {39, 8}, {39, 16}, {39, 24}} {
			prop(mapProp{Kind: "lamp", ID: "lamp" + strconv.Itoa(i), Pos: [3]float64{lp[0], top, lp[1]}})
			addWall([3]float64{lp[0] - 0.15, top, lp[1] - 0.15}, [3]float64{lp[0] + 0.15, top + 5.4, lp[1] + 0.15})
		}
		// машины/контейнеры — у краёв; клетки под корпусами закрыты для
		// ботов и кабелей (иначе BFS ведёт их сквозь стену корпуса)
		block := func(bid, kind string, x, z, w, d float64) {
			prop(mapProp{Kind: kind, ID: bid, Pos: [3]float64{x, top, z}, Size: [3]float64{w, 1.5, d}})
			addWall([3]float64{x - w/2, top, z - d/2}, [3]float64{x + w/2, top + 1.5, z + d/2})
			for cx := int((x - w/2) / coopCell); cx <= int((x+w/2)/coopCell); cx++ {
				for cz := int((z - d/2) / coopCell); cz <= int((z+d/2)/coopCell); cz++ {
					if cx >= 0 && cx < coopN && cz >= 0 && cz < coopN {
						g.pit[cx][cz] = true
					}
				}
			}
		}
		// краевые колонны cx1/cx15 свободны: порты дроидов в углах, колонна
		// — их единственный маршрут вдоль края
		block("car1", "car", 9.75, 10.5, 4.5, 2.2)
		block("car2", "car", 41.25, 21, 4.5, 2.2)
		// crate — не на строке z 8 (ряд 8): единственный бот-переход между
		// западной колонной и воротами кармана идёт по ряду 8, pit-метки
		// контейнера резали её и вешали ensureBotsConnected (island-цикл)
		block("crate1", "crate", 7.5, 22, 3, 2.5)
		block("crate2", "crate", 46.5, 12, 3, 3)
		// разметка-полосы от спавна к входу (без коллайдеров)
		for i := 0; i < 5; i++ {
			prop(mapProp{Kind: "stripe", ID: "stripIn" + strconv.Itoa(i), Pos: [3]float64{25.5, top + 0.06, 10 + float64(i)*4}, Size: [3]float64{2.4, 0.05, 1.4}})
		}
	}
	var holes []coopRect
	var keys []coopCellIdx

	// дроид-порты — углы этажа (§18.3)
	for i, p := range []coopCellIdx{{1, 1}, {15, 1}, {1, 15}, {15, 15}} {
		g.w[p.cx][p.cz] = false
		g.pit[p.cx][p.cz] = false
		keys = append(keys, p)
		x, z := coopCellCenter(p.cx, p.cz)
		prop(mapProp{Kind: "droidport", ID: "dp" + id + strconv.Itoa(i), Pos: [3]float64{x, top, z}})
	}

	lockLine, doorZ, outCz := 10, 33.0, 9 // линия двери, Z двери, клетка перед дверью
	if !south {
		lockLine, doorZ, outCz = 6, 18.0, 7
	}
	if last {
		// ядро: тамбура нет — оба кармана вливаются в зал
		for _, c := range []coopCellIdx{{7, 6}, {8, 6}, {9, 6}, {7, 10}, {8, 10}, {9, 10}} {
			g.w[c.cx][c.cz] = false
			g.pit[c.cx][c.cz] = false
		}
	} else {
		switch spec.link {
		case "stairs":
			// прямой марш: 10 ступеней 0.5 м (шаг этажа 5 м); проём — над ВСЕМ
			// маршем: под плитой у кромки проёма игрок застревал (e2e, тест).
			// Марш — у ЗАПАДНОЙ стены тамбура (ревью владельца: «если у нас
			// спуск, зачем этажи ведут наверх?»): по центру марш вставал
			// лицом к спустившемуся, и дальше шли в обход; теперь от двери до
			// зала прямой коридор 6 м, лестница сбоку, верхняя ступень —
			// вровень с полом у самой двери.
			for k := 0; k < 10; k++ {
				z0 := 43.0 - float64(k)
				if !south {
					z0 = 7.0 + float64(k)
				}
				slabMin := fy - 4 + 0.5*float64(k)
				*cols = append(*cols, collider{
					Min:  [3]float64{21, slabMin, z0},
					Max:  [3]float64{24, slabMin + 0.5, z0 + 1},
					Kind: "stair",
				})
				// Ревью владельца («геометрия нарушена… скрытая стена»):
				// под низкими ступенями просвет < роста игрока — плита на
				// высоте груди выглядит как пустота и блокирует движение.
				// Зашиваем низ марша видимой массой стены (сплошная
				// лестница у низа); верхняя половина марша — открытый
				// проход под ней (просвет ≥ 2 м).
				if slabMin-(fy-4) < playerHeight {
					// k=0: плита лежит на полу — масса ступени и есть пол
					lo := fy - 4
					if slabMin <= lo+0.01 {
						lo = slabMin // пустого бокса не строим
					}
					if slabMin > lo+0.01 {
						addWall([3]float64{21, lo, z0}, [3]float64{24, slabMin, z0 + 1})
					}
				}
				g.pit[7][int(z0/coopCell)] = true // боты и кабели — не по лестнице
			}
			if south {
				holes = append(holes, coopRect{21, 34, 24, 44})
			} else {
				holes = append(holes, coopRect{21, 7, 24, 17})
			}
		case "lift":
			liftZ, liftCz, hole := 40.5, 13, coopRect{24, 39, 27, 42}
			if !south {
				liftZ, liftCz, hole = 10.5, 3, coopRect{24, 9, 27, 12}
			}
			holes = append(holes, hole)
			g.pit[8][liftCz] = true
			prop(mapProp{Kind: "lift", ID: "lift" + id, Pos: [3]float64{25.5, top, liftZ}, Size: [3]float64{3, 0.5, 3}, Reusable: true})
			// кнопка — на самой платформе (решение владельца 2026-11-29):
			// у западного края кабины, едет вместе с ней; лифт многоразовый —
			// по нажатию стоящего на платформе едет на другой этаж
			prop(mapProp{Kind: "liftbtn", ID: "lb" + id, Pos: [3]float64{24.45, top, liftZ}, To: "lift" + id, OnPlatform: true})
		}
		// дверь шлюза + клавиатура (§18.4): клавиатура на стене по бокам
		// проёма; у моста стены там нет — косяк-стойка со стороны моста
		padZ, jambMin, jambMax := doorZ-1.5, -1.0, -1.0
		if !south {
			padZ = doorZ + 1.5
		}
		if spec.bridge {
			padZ, jambMin, jambMax = doorZ-0.25, doorZ-0.5, doorZ
			if !south {
				padZ, jambMin, jambMax = doorZ+0.25, doorZ, doorZ+0.5
			}
			addWall([3]float64{27, top - coopFloorH, jambMin}, [3]float64{27.5, top + 4, jambMax})
		}
		prop(mapProp{Kind: "door", ID: "exit" + id, Pos: [3]float64{25.5, top, doorZ}, Size: [3]float64{3, 4, 0.4}, Axis: "x", To: "sw" + id, Code: spec.code})
		prop(mapProp{Kind: "keypad", ID: "pad" + id, Pos: [3]float64{26.95, top + 1.3, padZ}, To: "exit" + id})
		if spec.bridge {
			// мост над бездной (§18.2): центр — платформа, бока — проёмы
			// насквозь; под ними на этаже ниже — объём сброса
			mz, bz, bh := 31.5, 31.5, []coopRect{{21, 30, 24, 33}, {27, 30, 30, 33}, {24, 30, 27, 33}}
			if !south {
				mz, bz, bh = 19.5, 19.5, []coopRect{{21, 18, 24, 21}, {27, 18, 30, 21}, {24, 18, 27, 21}}
			}
			holes = append(holes, bh...)
			prop(mapProp{Kind: "bridge", ID: "br" + id, Pos: [3]float64{25.5, top, mz}, Size: [3]float64{3, 0.5, 3}, To: "sw" + id})
			prop(mapProp{Kind: "pit", ID: "pit" + id + "a", Pos: [3]float64{22.5, top - coopFloorH + 1.5, bz}, Size: [3]float64{3, 3, 3}})
			prop(mapProp{Kind: "pit", ID: "pit" + id + "b", Pos: [3]float64{28.5, top - coopFloorH + 1.5, bz}, Size: [3]float64{3, 3, 3}})
		}
	}

	// карман прибытия — безопасная зона: дроиды в неё не заходят (§18.3);
	// на ядре безопасны оба кармана
	safeLo, safeHi := 11, 15
	if south {
		safeLo, safeHi = 1, 5
	}
	if last {
		safeLo, safeHi = 1, 15 // ниже вырезаем зал между карманами
	}
	for cx := 7; cx <= 9; cx++ {
		for cz := safeLo; cz <= safeHi; cz++ {
			if last && cz >= 6 && cz <= 10 {
				continue // ядро и подходы к нему — зал, дроиды туда ходят
			}
			g.safe[cx][cz] = true
		}
	}

	// под нижними ступенями лестницы этажом выше не пройти: для ботов и
	// кабелей эти клетки закрыты (игрок поднимается обратно по маршу)
	if f > 0 && coopFloorSpec[f-1].link == "stairs" {
		if (f-1)%2 == 0 {
			g.pit[7][13], g.pit[7][14] = true, true
		} else {
			g.pit[7][2], g.pit[7][3] = true, true
		}
	}

	// терминал прибытия — точка входа хакера на этаже; клетка прибытия —
	// чекпойнт респауна (первая свободная клетка кармана)
	termZ, termCz := 44.5, 14
	arrival := coopCellIdx{8, 11}
	if south {
		termZ, termCz, arrival = 6.5, 1, coopCellIdx{8, 5}
	}
	termCell := coopCellIdx{7, termCz}
	prop(mapProp{Kind: "terminal", ID: "t" + id, Pos: [3]float64{28.5, top, termZ}}) // у восточной стены: запад занят лестницей этажом выше
	used := map[coopCellIdx]bool{arrival: true, termCell: true}

	// ловушки (§18.5): газ — перед дверью шлюза (обязательный проход),
	// огонь — следующая к центру клетка; на ядре — подходы с двух сторон
	var gasC, fireC coopCellIdx
	if spec.gas {
		c := coopCellIdx{8, outCz}
		if last {
			c = coopCellIdx{8, 6}
		}
		g.w[c.cx][c.cz], g.pit[c.cx][c.cz] = false, false
		gasC, used[c] = c, true
		keys = append(keys, c)
	}
	if spec.fire {
		c := coopCellIdx{8, 8}
		if last {
			c = coopCellIdx{8, 10}
		}
		g.w[c.cx][c.cz], g.pit[c.cx][c.cz] = false, false
		fireC, used[c] = c, true
		keys = append(keys, c)
	}
	// центр и клетка перед дверью всегда открыты: площадка прибытия
	// гарантированно связана с центром, от него прорубаются ключевые клетки
	g.w[8][8] = false
	for _, cz := range []int{7, 9} {
		g.w[8][cz], g.pit[8][cz] = false, false
	}
	pick := func(cx, cz int) coopCellIdx {
		c := g.freeNear(used, cx, cz)
		used[c] = true
		keys = append(keys, c)
		return c
	}
	swC := pick(5, 8)
	var empC, valveC coopCellIdx
	if spec.emp {
		empC = pick(12, 8)
	}
	if spec.fire {
		valveC = pick(fireC.cx-2, fireC.cz)
	}
	if f == 0 {
		// терминал-архив копии №7 — у самой двери здания (§18.9)
		g.w[7][9], g.pit[7][9] = false, false
		keys = append(keys, coopCellIdx{7, 9})
		prop(mapProp{Kind: "archive", ID: "archive", Pos: [3]float64{22.5, top, 28.5}})
	}
	if last {
		prop(mapProp{Kind: "core", ID: "core", Pos: [3]float64{25.5, top, 25.5}})
	}
	g.ensureConnected(arrival, keys)
	// дроиды не заходят в карман прибытия — связность зала проверяем и для
	// них: от ворот кармана (центральной клетки на границе с залом)
	gate := coopCellIdx{8, 6}
	if south {
		gate = coopCellIdx{8, 10}
	}
	if last {
		gate = coopCellIdx{8, 8}
	}
	g.ensureBotsConnected(arrival, gate)

	// слэб пола (он же потолок этажа ниже) с проёмами; над подъездом —
	// открытое небо (этаж 0 на поверхности)
	*cols = append(*cols, slabPieces(fy, fy+1, holes)...)
	// стены-ячейки, слитые по строкам (меньше мешей и коллайдеров). На
	// подъезде (этаж 0, улица перед фасадом — строки до линии двери) стены
	// города ниже уровня глаз: парапет, а не коробка — иначе улица читается
	// как помещение, «я внутри здания» (ревью владельца).
	for cz := 0; cz < coopN; cz++ {
		h := 4.0
		if f == 0 && cz < lockLine {
			h = 1.2
		}
		for cx := 0; cx < coopN; {
			if !g.w[cx][cz] {
				cx++
				continue
			}
			cx0 := cx
			for cx < coopN && g.w[cx][cz] {
				cx++
			}
			addWall([3]float64{coopX(cx0), top, coopZ(cz)}, [3]float64{coopX(cx), top + h, coopZ(cz + 1)})
		}
	}

	// сетевые устройства — в углу своей клетки (не перегораживают проход)
	corner := func(c coopCellIdx) [3]float64 {
		x, z := coopCellCenter(c.cx, c.cz)
		return [3]float64{x + 1.0, top, z - 1.0}
	}
	swPos := corner(swC)
	prop(mapProp{Kind: "switch", ID: "sw" + id, Pos: swPos})
	if spec.emp {
		prop(mapProp{Kind: "emp", ID: "emp" + id, Pos: corner(empC)})
	}
	if spec.gas {
		gx, gz := coopCellCenter(gasC.cx, gasC.cz)
		prop(mapProp{Kind: "gas", ID: "g" + id, Pos: [3]float64{gx, top + 1.2, gz}, Size: [3]float64{3, 2.4, 3}, To: "sw" + id})
	}
	if spec.fire {
		fx, fz := coopCellCenter(fireC.cx, fireC.cz)
		prop(mapProp{Kind: "fire", ID: "lv" + id, Pos: [3]float64{fx, top + 0.1, fz}, Size: [3]float64{3, 0.2, 3}, To: "vl" + id})
		vx, vz := coopCellCenter(valveC.cx, valveC.cz)
		prop(mapProp{Kind: "valve", ID: "vl" + id, Pos: [3]float64{vx, top + 1.5, vz}, To: "sw" + id})
	}
	// реле — ящик в углу клетки ловушки: расстрелять = отключить навсегда
	relay := func(rid, trapID string, c coopCellIdx) {
		x, z := coopX(c.cx), coopZ(c.cz)
		addWall([3]float64{x + 0.1, top, z + 0.05}, [3]float64{x + 0.8, top + 1.2, z + 0.55})
		prop(mapProp{Kind: "relay", ID: rid, Pos: [3]float64{x + 0.45, top + 0.6, z + 0.3}, Disables: []string{trapID}})
	}
	if spec.gas {
		relay("r"+id+"a", "g"+id, gasC)
	}
	if spec.fire {
		relay("r"+id+"b", "vl"+id, fireC)
	}

	// кабели — по коридорам (BFS по клеткам), не сквозь стены; трасса —
	// строго ортогональная (ревью владельца: «кабели … должны сгибаться
	// под прямым углом»): диагональные отрезки корпус→клетка заменяются
	// Г-образным коленом (сначала по X, потом по Z)
	cable := func(cid, from, to string, a, b coopCellIdx, pa, pb [3]float64) {
		pts := [][3]float64{pa}
		if p := g.path(a, b); len(p) > 2 {
			for _, c := range p[1 : len(p)-1] {
				x, z := coopCellCenter(c.cx, c.cz)
				pts = append(pts, [3]float64{x, top + 0.12, z})
			}
		}
		pts = append(pts, pb)
		prop(mapProp{Kind: "cable", ID: cid, From: from, To: to, Points: orthoPolyline(pts)})
	}
	exitCell := coopCellIdx{8, lockLine}
	if last {
		exitCell = coopCellIdx{8, 8}
	}
	exitPos := [3]float64{25.5, top + 1.2, doorZ}
	if last {
		exitPos = [3]float64{25.5, top + 1.2, 25.5}
	}
	// пропсы уже добавлены: берём их позиции по id, чтобы кабель начинался
	// у корпуса, а не у центра клетки
	posOf := func(pid string) [3]float64 {
		for _, p := range *props {
			if p.ID == pid {
				return p.Pos
			}
		}
		return exitPos
	}
	cable("c"+id+"t", "t"+id, "sw"+id, termCell, swC, posOf("t"+id), swPos)
	if !last {
		cable("c"+id+"d", "sw"+id, "exit"+id, swC, exitCell, swPos, exitPos)
	}
	if spec.emp {
		cable("c"+id+"e", "sw"+id, "emp"+id, swC, empC, swPos, posOf("emp"+id))
	}
	if spec.gas {
		cable("c"+id+"g", "sw"+id, "g"+id, swC, gasC, swPos, posOf("g"+id))
	}
	if spec.fire {
		cable("c"+id+"v", "sw"+id, "vl"+id, swC, valveC, swPos, posOf("vl"+id))
	}
	if spec.bridge {
		cable("c"+id+"b", "sw"+id, "br"+id, swC, exitCell, swPos, posOf("br"+id))
	}

	// цель этажа для HUD-указателя (§18.10, ревью владельца «надо понимать,
	// что делать на уровне»): goal — шлюз (на ядре — само ядро), down —
	// точка спуска. Координаты спуска повторяют константы case'ов выше —
	// шахта/марш там же, где строится геометрия.
	down := exitPos
	if !last {
		switch spec.link {
		case "stairs":
			down = [3]float64{22.5, top, 43.5} // верх марша у западной стены
			if !south {
				down = [3]float64{22.5, top, 7.5}
			}
		case "lift":
			down = [3]float64{25.5, top, 40.5} // шахта лифта
			if !south {
				down = [3]float64{25.5, top, 10.5}
			}
		}
	}
	// табличка спуска над проёмом (ревью владельца: «спуск не читается»):
	// над верхом марша / шахтой лифта — светящаяся панель с подписью
	// следующего этажа; клиент рисует текст по данным карты
	if !last {
		if spec.link == "stairs" {
			sz := 34.4
			if !south {
				sz = 16.6
			}
			prop(mapProp{Kind: "sign", ID: "sgn" + id, Pos: [3]float64{22.5, top + 3.4, sz}, Size: [3]float64{2.8, 1.0, 0.18}, Text: "СПУСК " + coopFloorLabel(f+1)})
		} else if spec.link == "lift" {
			lz := 38.4
			if !south {
				lz = 12.6
			}
			prop(mapProp{Kind: "sign", ID: "sgn" + id, Pos: [3]float64{25.5, top + 3.4, lz}, Size: [3]float64{2.8, 1.0, 0.18}, Text: "ЛИФТ " + coopFloorLabel(f+1)})
		}
	}
	*floors = append(*floors, coopFloorInfo{N: f + 1, Y: top, Name: spec.name, Obj: spec.obj, Link: spec.link, Goal: exitPos, Down: down})
	return g
}
