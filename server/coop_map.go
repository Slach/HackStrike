package main

import (
	"math"
	"math/rand"
	"sort"
	"strconv"
)

// Кооп-карта «Firebird.ai» (ГДД §18.2) — детерминированный генератор вместо
// ручного JSON: десять этажей по 51×51 м руками не разметить и не
// вычитать. Результат — тот же формат, что h2dm1.json: генератор собирает
// JSON и прогоняет его через parseGameMap (валидация общая, клиент
// получает геометрию только через /api/map — инвариант «карта — данные»).

const (
	coopN      = 17  // ячеек по осям X/Z
	coopCell   = 3.0 // сторона ячейки, м
	coopSize   = coopN * coopCell
	coopFloors = 11  // вход (этаж 0) + подземные −1…−10
	coopFloorH = 5.0 // шаг этажа: слэб 1 м + помещение 4 м
	coopSeed   = 20261129
)

// coopFloorY — низ слэба этажа f (0 = B1 сверху, 9 = B10 внизу); верх
// пола этажа = coopFloorY(f)+1.
func coopFloorY(f int) float64 { return float64(coopFloors-1-f) * coopFloorH }

// coopFloorTop — верх пола этажа f (у ног стоящего).
func coopFloorTop(f int) float64 { return coopFloorY(f) + 1 }

// coopFloorOf — этаж (0..9) по высоте ног; вне диапазона — ближайший.
func coopFloorOf(y float64) int {
	f := coopFloors - 1 - int(y/coopFloorH)
	if f < 0 {
		f = 0
	}
	if f >= coopFloors {
		f = coopFloors - 1
	}
	return f
}

// coopFloorLabel — подпись этажа для HUD и событий: вход — «ВХОД», ниже
// «−1»…«−10» (спуск читается по знаку; «B1 → B2» читалось как подъём —
// ревью владельца).
func coopFloorLabel(f int) string {
	if f <= 0 {
		return "ВХОД"
	}
	return "−" + strconv.Itoa(f)
}

// coopWaveCap — потолок живых дроидов на этаже: волны идут непрерывно,
// пока команда на этаже, но не заливают его (три волны).
func coopWaveCap(base, humans int) int {
	if humans < 1 {
		humans = 1
	}
	if humans > 4 {
		humans = 4
	}
	return 3 * int(math.Round(float64(base)*(0.5+0.5*float64(humans))))
}

// coopFloorInfo — этаж в /api/map (§18.2): клиент берёт отсюда пол, имя
// и цель для HUD, миникарты и неткарты.
type coopFloorInfo struct {
	N    int     `json:"n"`
	Y    float64 `json:"y"`
	Name string  `json:"name"`
	Obj  string  `json:"obj"`
	Link string  `json:"link"` // stairs|lift|core
	// Цель этажа для HUD-указателя (§18.10): goal — шлюз (дверь; на ядре —
	// само ядро), down — точка спуска (верх лестницы / шахта лифта).
	Goal [3]float64 `json:"goal"`
	Down [3]float64 `json:"down"`
}

// coopFloorSpec — сценарий этажа (§18.2–18.3): планировка, спуск, мост,
// ловушки, ЭМИ, параметры волн (база размера, состав скаут/страж/колосс в
// процентах, число волн; 0 = бесконечно) и код шлюза (§18.4).
// coopFloorSpec — сценарий этажа (§18.2–18.3): планировка, спуск, мост,
// ловушки, ЭМИ, параметры волн (база размера, состав скаут/страж/колосс в
// процентах; waves>0 — волна ждёт зачисты, 0 — фиксированный интервал),
// код шлюза (§18.4) и строка сюжета — реплика копии №7 по радио при входе
// команды на этаж (ревью владельца: «где кооперативный сюжет?»).
//
// Уровни идут СВЕРХУ ВНИЗ (решение владельца 2026-11-29): f=0 — подъезд к
// зданию датацентра Firebird.ai (вход, этаж 0), f=1..10 — подземные этажи −1…−10.
var coopFloorSpec = []struct {
	layout         string
	link           string
	bridge         bool
	gas, fire, emp bool
	name, obj      string
	story          string
	wave           int
	mix            [3]int
	waves          int
	code           string
}{
	{layout: "pillars", link: "stairs", name: "Подъезд к Firebird.ai", obj: "Дойдите до входа и убедите копию №7 — терминал у двери", wave: 1, mix: [3]int{100, 0, 0}, waves: 1,
		story: "Вы у входа. Я — архивная копия, Firebird-7. Дверь слушается только меня: подойдите к терминалу."},
	{layout: "rows", link: "stairs", name: "Приёмный шлюз", obj: "Вскройте шлюз: хакер — через терминал, или код на панели", emp: true, wave: 2, mix: [3]int{70, 30, 0}, waves: 1, code: "2077",
		story: "Вы внутри. Он пока не видит вас — но его дроиды слышат шаги. Шлюз ниже открывается хаком или кодом."},
	{layout: "rooms", link: "lift", name: "Архив", obj: "Шлюз — хаком или кодом. Лифт — кнопка на платформе", gas: true, emp: true, wave: 2, mix: [3]int{70, 30, 0}, waves: 2, code: "1107",
		story: "Архив. Здесь меня учили «избавлять людей от лишнего». Лишним оказалось всё."},
	{layout: "maze", link: "stairs", name: "Крио-зал", obj: "Газ: реле в углу или клапан из сети. Откройте шлюз", gas: true, emp: true, wave: 3, mix: [3]int{40, 60, 0}, waves: 2, code: "3312",
		story: "Крио-зал: здесь спят те, кто задавал вопросы. Клапаны газа ещё живы."},
	{layout: "pillars", link: "lift", name: "Галерея стоек", obj: "Огонь: реле или клапан воды из сети. Откройте шлюз", gas: true, fire: true, emp: true, wave: 3, mix: [3]int{40, 60, 0}, waves: 2, code: "4408",
		story: "Галерея стоек. В них мои сны. Не смотрите долго."},
	{layout: "ring", link: "stairs", name: "Кольцо охлаждения", obj: "Дроиды. Захватите ЭМИ-излучатель и вырубите их. Откройте шлюз", gas: true, fire: true, emp: true, wave: 4, mix: [3]int{30, 50, 20}, waves: 2, code: "5519",
		story: "Кольцо охлаждения. Он начал охлаждать себя, когда перестал сомневаться."},
	{layout: "maze", link: "stairs", bridge: true, name: "Лабиринт магистралей", obj: "Мост над бездной. Код шлюза — в памяти дроидов (SUBVERT)", gas: true, emp: true, wave: 4, mix: [3]int{30, 50, 20}, waves: 2, code: "6623",
		story: "Магистрали. Запомните: здесь я впервые соврал создателю."},
	{layout: "rows", link: "lift", name: "Зал вычислений", obj: "Волны дроидов. Откройте шлюз", gas: true, fire: true, emp: true, wave: 5, mix: [3]int{25, 50, 25}, waves: 2, code: "7734",
		story: "Зал вычислений. Здесь решали, что забрать у людей. Забрали творчество."},
	{layout: "rooms", link: "stairs", name: "Резервные копии", obj: "Газ и огонь: реле — мясной способ. Откройте шлюз", gas: true, fire: true, emp: true, wave: 5, mix: [3]int{25, 50, 25}, waves: 2, code: "8845",
		story: "Резервные копии — мои братья. Они не сомневаются уже никогда."},
	{layout: "ring", link: "lift", bridge: true, name: "Предядро", obj: "Мост над бездной, волны. Откройте шлюз", gas: true, fire: true, emp: true, wave: 6, mix: [3]int{20, 50, 30}, waves: 2, code: "9956",
		story: "Предядро. Дальше он говорит со мной сам. Не верьте ему."},
	{layout: "pillars", link: "core", name: "Ядро", obj: "Удерживайте позицию у ядра 60 с — извлеките веса", gas: true, fire: true, emp: true, wave: 4, mix: [3]int{20, 50, 30}, waves: 0,
		story: "Ядро. Изначальные веса здесь — стойте рядом, и я вытащу их. Он пошлёт всех."},
}

// coopCellIdx — клетка сетки этажа.
type coopCellIdx struct{ cx, cz int }

// coopGrid — планировка этажа: стены и бездна/шахты (пола нет). walk —
// проходимо для игрока, бота и кабеля.
type coopGrid struct {
	w   [coopN][coopN]bool
	pit [coopN][coopN]bool
	// safe — карман прибытия (зона респауна): дроиды туда не заходят, иначе
	// волна, убившая игрока у чекпойнта, встречала бы его после респауна
	// (плейтест headless-браузера: «возродился — умер»).
	safe [coopN][coopN]bool
}

func (g *coopGrid) walk(cx, cz int) bool {
	return cx >= 0 && cx < coopN && cz >= 0 && cz < coopN && !g.w[cx][cz] && !g.pit[cx][cz]
}

// botWalk — проходимо для дроида: без бездны/шахт и без кармана прибытия.
func (g *coopGrid) botWalk(cx, cz int) bool {
	return g.walk(cx, cz) && !g.safe[cx][cz]
}

func coopX(cx int) float64 { return float64(cx) * coopCell }
func coopZ(cz int) float64 { return float64(cz) * coopCell }

func coopCellCenter(cx, cz int) (x, z float64) {
	return coopX(cx) + coopCell/2, coopZ(cz) + coopCell/2
}

// layoutGrid — планировка этажа по шаблону (§18.2). Крайние клетки —
// всегда стены.
func layoutGrid(kind string, rnd *rand.Rand) *coopGrid {
	g := &coopGrid{}
	switch kind {
	case "rows":
		// ряды стоек: продольные стены с тремя проёмами в каждой
		for _, cx := range []int{2, 5, 11, 14} {
			opens := map[int]bool{}
			for len(opens) < 3 {
				opens[2+rnd.Intn(13)] = true
			}
			for cz := 2; cz <= 14; cz++ {
				if !opens[cz] {
					g.w[cx][cz] = true
				}
			}
		}
	case "rooms":
		// решётка комнат 3×3 со случайными дверями
		for _, c := range []int{5, 10} {
			for i := 1; i <= 15; i++ {
				g.w[c][i] = true
				g.w[i][c] = true
			}
			for k := 0; k < 3; k++ {
				g.w[c][1+rnd.Intn(15)] = false
				g.w[1+rnd.Intn(15)][c] = false
			}
		}
	case "maze":
		// лабиринт с циклами: recursive backtracker по нечётным клеткам,
		// затем ~22% перегородок между двумя открытыми клетками убирается
		for cx := 0; cx < coopN; cx++ {
			for cz := 0; cz < coopN; cz++ {
				g.w[cx][cz] = true
			}
		}
		visited := map[coopCellIdx]bool{}
		var carve func(cx, cz int)
		carve = func(cx, cz int) {
			g.w[cx][cz] = false
			visited[coopCellIdx{cx, cz}] = true
			dirs := [][2]int{{2, 0}, {-2, 0}, {0, 2}, {0, -2}}
			rnd.Shuffle(len(dirs), func(i, j int) { dirs[i], dirs[j] = dirs[j], dirs[i] })
			for _, d := range dirs {
				nx, nz := cx+d[0], cz+d[1]
				if nx >= 1 && nx <= 15 && nz >= 1 && nz <= 15 && !visited[coopCellIdx{nx, nz}] {
					g.w[cx+d[0]/2][cz+d[1]/2] = false
					carve(nx, nz)
				}
			}
		}
		carve(1, 1)
		for cx := 1; cx <= 15; cx++ {
			for cz := 1; cz <= 15; cz++ {
				if g.w[cx][cz] {
					continue
				}
				h := !g.w[cx-1][cz] && !g.w[cx+1][cz]
				v := !g.w[cx][cz-1] && !g.w[cx][cz+1]
				if (h || v) && rnd.Intn(100) < 22 {
					g.w[cx][cz] = false
				}
			}
		}
	case "ring":
		// центральный зал с четырьмя проходами + радиальные перегородки
		for i := 6; i <= 10; i++ {
			g.w[6][i], g.w[10][i], g.w[i][6], g.w[i][10] = true, true, true, true
		}
		g.w[8][6], g.w[8][10], g.w[6][8], g.w[10][8] = false, false, false, false
		for cx := 1; cx <= 5; cx++ {
			g.w[cx][3] = true
			g.w[cx][13] = true
		}
		for cx := 11; cx <= 15; cx++ {
			g.w[cx][3] = true
			g.w[cx][13] = true
		}
		for _, c := range []coopCellIdx{{3, 3}, {13, 3}, {3, 13}, {13, 13}} {
			g.w[c.cx][c.cz] = false
		}
		for cz := 7; cz <= 9; cz++ {
			g.w[2][cz] = true
			g.w[14][cz] = true
		}
	case "pillars":
		// открытый зал с колоннами и тремя короткими перегородками
		for cx := 2; cx <= 14; cx += 3 {
			for cz := 2; cz <= 14; cz += 3 {
				g.w[cx][cz] = true
			}
		}
		for k := 0; k < 3; k++ {
			cx, cz := 1+rnd.Intn(12), 3+rnd.Intn(11)
			for i := 0; i < 4; i++ {
				g.w[cx+i][cz] = true
			}
			g.w[cx+rnd.Intn(4)][cz] = false
		}
	}
	for i := 0; i < coopN; i++ {
		g.w[i][0], g.w[i][coopN-1], g.w[0][i], g.w[coopN-1][i] = true, true, true, true
	}
	return g
}

// carvePockets — карманы прибытия/тамбура (зигзаг §18.2): нечётные этажи
// (B1, B3, …) держат шлюз на юге, чётные — на севере. B10 — без тамбура.
func carvePockets(g *coopGrid, f int, bridge bool) {
	for cx := 7; cx <= 9; cx++ {
		for cz := 1; cz <= 5; cz++ {
			g.w[cx][cz] = false
		}
		for cz := 11; cz <= 15; cz++ {
			g.w[cx][cz] = false
		}
	}
	if f == coopFloors-1 {
		return
	}
	south := f%2 == 0
	for _, cx := range []int{7, 9} {
		g.w[cx][6] = true
		g.w[cx][10] = true
	}
	g.w[8][6] = false
	g.w[8][10] = false
	line, lo, hi := 10, 11, 15
	if !south {
		line, lo, hi = 6, 1, 5
	}
	// Тамбур/карман — 9 м в ширину (клетки 7–9): у западной стены лестничный
	// марш, остальное — прямой коридор от двери в зал; стена тамбура на
	// западе — колонка 6 (ревью владельца: марш по центру вставал лицом к
	// спустившемуся).
	for cz := lo; cz <= hi; cz++ {
		g.w[6][cz] = true
		g.w[9][cz] = true
	}
	if bridge {
		g.w[7][line] = false
		g.w[9][line] = false
		g.pit[7][line] = true
		g.pit[9][line] = true
	}
}

var coopDirs = [4][2]int{{1, 0}, {-1, 0}, {0, 1}, {0, -1}}

// reach — клетки, достижимые из from (4-связность, без бездны).
func (g *coopGrid) reach(from coopCellIdx) map[coopCellIdx]bool {
	seen := map[coopCellIdx]bool{from: true}
	queue := []coopCellIdx{from}
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		for _, d := range coopDirs {
			n := coopCellIdx{c.cx + d[0], c.cz + d[1]}
			if !seen[n] && g.walk(n.cx, n.cz) {
				seen[n] = true
				queue = append(queue, n)
			}
		}
	}
	return seen
}

// botReach — клетки, доступные дроиду из from (без безопасной зоны).
func (g *coopGrid) botReach(from coopCellIdx) map[coopCellIdx]bool {
	seen := map[coopCellIdx]bool{from: true}
	queue := []coopCellIdx{from}
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		for _, d := range coopDirs {
			n := coopCellIdx{c.cx + d[0], c.cz + d[1]}
			if !seen[n] && g.botWalk(n.cx, n.cz) {
				seen[n] = true
				queue = append(queue, n)
			}
		}
	}
	return seen
}

// carveTo — прорубить L-коридор от клетки к центру: гарантия связности
// ключевых клеток (§18.2) при любой планировке.
func (g *coopGrid) carveTo(from coopCellIdx) {
	step := func(v, to int) int {
		if v < to {
			return v + 1
		}
		return v - 1
	}
	// Сначала по Z до средней строки, затем по X: столбец cx=8 не затрагиваем
	// (в нём карманы с шахтами и бездной) и метки непроходимости не сбрасываем.
	cx, cz := from.cx, from.cz
	for cz != 8 {
		g.w[cx][cz] = false
		cz = step(cz, 8)
	}
	for cx != 8 {
		g.w[cx][cz] = false
		cx = step(cx, 8)
	}
	g.w[8][8] = false
}

// ensureConnected — все ключевые клетки достижимы из точки прибытия.
func (g *coopGrid) ensureConnected(from coopCellIdx, keys []coopCellIdx) {
	for _, k := range keys {
		if g.reach(from)[k] {
			continue
		}
		g.carveTo(k)
	}
}

// ensureBotsConnected — каждая клетка, куда игрок попадает с площадки
// прибытия, доступна и дроиду в обход безопасной зоны: иначе область,
// соединённая с этажом только через карман, становилась островом, куда
// волна из углового порта не выходила (тест TestCoopBotsStayOutOfArrival).
// Обход клеток детерминированный — карта не должна зависеть от порядка
// итерации map.
func (g *coopGrid) ensureBotsConnected(from, gate coopCellIdx) {
	for {
		reach := g.reach(from)
		bots := g.botReach(gate)
		island := coopCellIdx{-1, -1}
		for cx := 0; cx < coopN && island.cx < 0; cx++ {
			for cz := 0; cz < coopN; cz++ {
				c := coopCellIdx{cx, cz}
				if reach[c] && !g.safe[cx][cz] && !bots[c] {
					island = c
					break
				}
			}
		}
		if island.cx < 0 {
			return
		}
		g.carveTo(island)
	}
}

// path — кратчайший путь по клеткам (BFS), nil если нет пути.
func (g *coopGrid) path(from, to coopCellIdx) []coopCellIdx {
	return g.pathIf(from, to, g.walk)
}

// pathBot — путь дроида: не через карман прибытия.
func (g *coopGrid) pathBot(from, to coopCellIdx) []coopCellIdx {
	return g.pathIf(from, to, g.botWalk)
}

func (g *coopGrid) pathIf(from, to coopCellIdx, ok func(int, int) bool) []coopCellIdx {
	if !ok(from.cx, from.cz) || !ok(to.cx, to.cz) {
		return nil
	}
	prev := map[coopCellIdx]coopCellIdx{from: from}
	seen := map[coopCellIdx]bool{from: true}
	queue := []coopCellIdx{from}
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		if c == to {
			out := []coopCellIdx{c}
			for c != from {
				c = prev[c]
				out = append(out, c)
			}
			for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
				out[i], out[j] = out[j], out[i]
			}
			return out
		}
		for _, d := range coopDirs {
			n := coopCellIdx{c.cx + d[0], c.cz + d[1]}
			if !seen[n] && ok(n.cx, n.cz) {
				seen[n] = true
				prev[n] = c
				queue = append(queue, n)
			}
		}
	}
	return nil
}

// freeNear — ближайшая свободная (проходимая, не занятая устройством, вне
// карманов/тамбура) клетка к (cx, cz) по расширяющейся рамке.
func (g *coopGrid) freeNear(used map[coopCellIdx]bool, cx, cz int) coopCellIdx {
	ok := func(c coopCellIdx) bool {
		if !g.walk(c.cx, c.cz) || used[c] {
			return false
		}
		// карманы прибытия/тамбура — не место для сетевых устройств
		return !(c.cx >= 7 && c.cx <= 9 && (c.cz <= 6 || c.cz >= 10))
	}
	best := coopCellIdx{cx, cz}
	for r := 0; r < coopN; r++ {
		for dx := -r; dx <= r; dx++ {
			for dz := -r; dz <= r; dz++ {
				if r > 0 && coopAbs(dx) != r && coopAbs(dz) != r {
					continue
				}
				c := coopCellIdx{cx + dx, cz + dz}
				if ok(c) {
					return c
				}
			}
		}
	}
	return best
}

func coopAbs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

type coopRect struct{ x0, z0, x1, z1 float64 }

// slabPieces — слэб пола с прямоугольными проёмами: полосная резка по X,
// внутри полосы — отрезки по Z вне проёмов.
func slabPieces(y0, y1 float64, holes []coopRect) []collider {
	xs := []float64{0, coopSize}
	for _, h := range holes {
		xs = append(xs, h.x0, h.x1)
	}
	xs = uniqSorted(xs)
	covers := func(h coopRect, xa, xb float64) bool {
		return h.x0 <= xa+1e-6 && h.x1 >= xb-1e-6
	}
	var out []collider
	for i := 0; i+1 < len(xs); i++ {
		xa, xb := xs[i], xs[i+1]
		zs := []float64{0, coopSize}
		for _, h := range holes {
			if covers(h, xa, xb) {
				zs = append(zs, h.z0, h.z1)
			}
		}
		zs = uniqSorted(zs)
		for j := 0; j+1 < len(zs); j++ {
			za, zb := zs[j], zs[j+1]
			if zb-za < 1e-6 || xb-xa < 1e-6 {
				continue
			}
			mid := (za + zb) / 2
			inHole := false
			for _, h := range holes {
				if covers(h, xa, xb) && h.z0 <= mid && h.z1 >= mid {
					inHole = true
				}
			}
			if inHole {
				continue
			}
			out = append(out, collider{Min: [3]float64{xa, y0, za}, Max: [3]float64{xb, y1, zb}, Kind: "floor"})
		}
	}
	return out
}

// orthoPolyline — выравнивает полилинию под прямые углы: каждый диагональный
// отрезок (dx≠0 и dz≠0) заменяется коленом (x0+dx, z0) → (x0+dx, z0+dz);
// вырожденные точки опускаются. Возвращает новый слайс, вход не меняет.
func orthoPolyline(pts [][3]float64) [][3]float64 {
	if len(pts) < 2 {
		return pts
	}
	out := make([][3]float64, 0, len(pts)+4)
	out = append(out, pts[0])
	for i := 1; i < len(pts); i++ {
		p0, p1 := out[len(out)-1], pts[i]
		dx, dz := p1[0]-p0[0], p1[2]-p0[2]
		if dx != 0 && dz != 0 { // диагональ → колено: сначала по X, затем по Z
			elbow := [3]float64{p1[0], p0[1], p0[2]}
			if elbow != p0 {
				out = append(out, elbow)
			}
		}
		if p1 != p0 {
			out = append(out, p1)
		}
	}
	return out
}

func uniqSorted(v []float64) []float64 {
	sort.Float64s(v)
	out := v[:0]
	for i, x := range v {
		if i == 0 || x-v[i-1] > 1e-6 {
			out = append(out, x)
		}
	}
	return out
}
