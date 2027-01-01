// E2E кооператива «СПУСК» (ГДД §18): поднимает ВЫДЕЛЕННЫЙ чистый сервер
// (go run) и прогоняет живой конвейер кооп-комнаты по файлу уровня
// firebird_ai.json: карта ?mode=coop → welcome.mode=coop → срез snap.coop →
// улица: архив (диалог → пятнашки) → западная дверь → наверх на 1-й этаж →
// носитель пропуска в волне (◆ ПРОПУСК) → вниз по лестнице → шлюз → этаж −1 →
// реле шлюза → … этаж за этажом честным путём (§18.6: носитель / реле /
// рубильник → код → клавиатура → спуск), до ядра на −8. Записок нет; коды
// ходок узнаёт только из среза coop.codes после механизма этажа.
// Смерть от дроида ходок не обрывает: ждёт респавна на чекпойнте и идёт дальше.
// Финал (§18.11): heavy/assault/sniper несут кассету; хакер идёт кибер-дорогой
// (взлом ядра → cp в деку → jack-out → улица → расшифровка у радио → зона).
// Против стенда: BASE_URL=http://127.0.0.1:9999 node scripts/e2e_coop.mjs
// Запуск класса: E2E_CLS=hacker E2E_STOP=1 node scripts/e2e_coop.mjs
// По умолчанию в комнату входит и ВТОРОЙ ходок (E2E_MATE, класс heavy) — кооп
// вдвоём: волны и потолок считаются на двоих, напарник ходит за ведущим,
// отстреливается (не стреляя сквозь напарника — friendly fire), возрождается
// на чекпойнте и догоняет. E2E_MATE=0 — соло-прогон. Смерти напарника — в
// итоговой строке. Повод: соло-бот проходил уровень, а пара живых тяжёлых
// не могла уйти с −1 (плейтест 2026-12-31).
// (E2E_STOP=1 — три провала подряд останавливают прогон; E2E_NAV=1 — трассировка;
// E2E_SPEED=N — ускорение времени, по умолчанию x4)

import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let BASE = process.env.BASE_URL
let ownServer = null
// E2E_SPEED — во сколько раз ускорено время сервера (флаг -speed N) и ходока.
// Сервер поднят скриптом — по умолчанию x4; чужой стенд (BASE_URL) — реальное
// время, если только E2E_SPEED не задан явно (стенд должен быть запущен с -speed).
const SPEED = Number(process.env.E2E_SPEED ?? (process.env.BASE_URL ? 1 : 4))

if (!BASE) {
  const port = 20000 + Math.floor(Math.random() * 2000)
  BASE = `http://127.0.0.1:${port}`
  ownServer = spawn('go', ['run', '.', '-addr', `127.0.0.1:${port}`, '-speed', String(SPEED)], {
    cwd: new URL('../server', import.meta.url).pathname,
    // база GeoIP — во временную папку: по умолчанию сервер кладёт её в текущую
    // (50 МБ скачивались в server/ при каждом прогоне)
    env: { ...process.env, GEOIP_DB_PATH: `${mkdtempSync(join(tmpdir(), 'e2e-geoip-'))}/GeoLite2-City.mmdb` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  ownServer.stderr.on('data', (d) => process.stderr.write(`[srv] ${d}`))
  process.on('exit', () => ownServer.kill())
  process.on('SIGINT', () => { ownServer.kill(); process.exit(130) })
  const t0 = Date.now()
  for (;;) {
    try {
      const r = await fetch(`${BASE}/healthz`)
      if (r.ok) break
    } catch { /* ещё не слушает */ }
    if (Date.now() - t0 > 30000) { console.error('FAIL — сервер не поднялся за 30 с'); ownServer.kill(); process.exit(1) }
    await new Promise((r) => setTimeout(r, 300))
  }
  console.log(`выделенный сервер: ${BASE}`)
}

let failures = 0
let streak = 0 // провалы подряд
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${name}${extra ? '  [' + extra + ']' : ''}` + (process.env.E2E_DEBUG && state.snap ? `  ⟨loop ${state.loopN} итераций, средн. ${(state.loopMs / Math.max(1, state.loopN)).toFixed(1)} мс, план ${(state.planMs / Math.max(1, state.planN)).toFixed(1)}×${state.planN} мс, fight ${(state.fightMs/1000).toFixed(1)} с; tick=${state.snap?.tick} wall=${((Date.now() - bootWall) / 1000).toFixed(1)}s snaps=${state.snaps} now−wall=${((now() - Date.now()) / 1000).toFixed(1)}s⟩` : ''))
  if (!cond) failures++
  // E2E_STOP=1: три провала подряд — дальше сценарий не имеет смысла (каждый
  // шаг потом гаснет по таймауту, прогон длится час); свернуть сразу
  streak = cond ? 0 : streak + 1
  if (process.env.E2E_STOP === '1' && streak >= 3) {
    console.log(`\nE2E КООП: ОСТАНОВ — три провала подряд (всего ${failures}, смертей: ${state.deaths})`)
    stop(); firing = false; clearInterval(pump); ws.close()
    process.exit(1)
  }
}
// Время ходока — игровое (мс): паузы и бюджеты скрипта заданы в игровом
// времени и делятся на SPEED. now() откалиброван по полю now снапшота: часы
// сервера при -speed N тиковые и убегают от настенных.
const wall = (gameMs) => Math.max(1, Math.round(gameMs / SPEED))
let calAt = Date.now(), calSim = null, calSim0 = 0
const bootWall = Date.now()
const now = () => (calSim === null ? Date.now() : calSim + (Date.now() - calAt) * SPEED)
// пауза — до истечения ms ИГРОВОГО времени (не настенного x 1/SPEED): если
// сервер не успевает за тикером, его часы отстают, и фиксированная пауза
// короче окна анти-флуда — ходы молча терялись
const sleep = async (ms) => {
  const t0 = now()
  for (;;) {
    const left = ms - (now() - t0)
    if (left <= 0) return
    await new Promise((r) => setTimeout(r, Math.max(1, Math.round(left / SPEED) + 1)))
  }
}

const state = { snap: null, welcome: null, msgs: [], deaths: 0, loopN: 0, loopMs: 0, planN: 0, planMs: 0, fightMs: 0 }
let doorBoxes = [] // коробки дверей карты — заполняется после /api/map
// класс бота: heavy по умолчанию (200 HP, 7 × 12/с) — живучий автомат; класс
// задаёт E2E_CLS (sniper|assault|heavy|hacker)
const CLS = process.env.E2E_CLS ?? 'heavy'
// финал (§18.11): хакер идёт кибер-дорогой, остальные несут кассету;
// E2E_FINALE=tape|cyber задаёт явно
const FINALE = process.env.E2E_FINALE ?? (CLS === 'hacker' ? 'cyber' : 'tape')
const until = (pred, ms) => new Promise((res) => {
  const t0 = now()
  const iv = setInterval(() => {
    if (pred() || now() - t0 > ms) { clearInterval(iv); res(pred()) }
  }, wall(50))
})
let deadTraps = new Set() // id разрушенных корпусов ловушек (кооп-строки снапшота)
let doorsChanged = false
// --- клиент кооп-комнаты ---
const WS = BASE.replace(/^http/, 'ws') + '/ws'
const ws = new WebSocket(WS)
await new Promise((res) => { ws.onopen = res })

ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.t === 'snap') {
    state.snap = m
    if (calSim0 === 0) calSim0 = m.now
    state.snaps = (state.snaps ?? 0) + 1
    calSim = m.now // калибровка часов ходока по часам сервера
    calAt = Date.now()
    for (const sp of doorBoxes.length > 0 ? m.props ?? [] : []) {
      if (sp.kind !== 'door' || sp.open === undefined) continue
      const d = doorBoxes.find((x) => x.id === sp.id)
      if (d && d.open !== sp.open) { d.open = sp.open; doorsChanged = true }
    }
    if (doorsChanged) { rebuildDoorIndex(); doorsChanged = false }
    deadTraps.clear()
    for (const sp of m.props ?? []) if (sp.dead === true) deadTraps.add(sp.id)
  }
  else {
    if (m.t === 'welcome') state.welcome = m
    if (m.t === 'death') {
      state.deaths++
      if (mate && m.by === mate.id) {
        const a = me(), b = mateMe()
        const rel = b ? Math.atan2(a.x - b.x, a.z - b.z) : 0
        console.log(`FF-ДИАГ: напарник убил ведущего · ведущий [${a.x.toFixed(1)}, ${a.y.toFixed(1)}, ${a.z.toFixed(1)}] hp=${a.hp} · напарник [${b.x.toFixed(1)}, ${b.y.toFixed(1)}, ${b.z.toFixed(1)}] yaw=${mate.yaw.toFixed(2)} на ведущего=${rel.toFixed(2)} pitch=${mate.pitch.toFixed(2)} fire=${mate.firing} fightFor=${mate.fightFor}`)
      }
    }
    state.msgs.push({ ...m, at: now() })
  }
}
// --- 1. HTTP: файл уровня ---
const map = await (await fetch(`${BASE}/api/map?mode=coop`)).json()
const FLOORS = [1, 0, -1, -2, -3, -4, -5, -6, -7, -8]
check('GET /api/map?mode=coop → mode=coop, этажи 1, 0, −1…−8 с y=6n', map.mode === 'coop' && map.name === 'firebird_ai' && Array.isArray(map.floors) && map.floors.length === 10 && map.floors.every((f, i) => f.n === FLOORS[i] && f.y === 6 * f.n), `colliders=${map.colliders.length} props=${map.props.length}`)
check('этажи несут точку кода и выход (кроме последнего)', map.floors.every((f, i) => (i === 9 || Array.isArray(f.key)) && Array.isArray(f.goal) && f.goal.length === 3 && Array.isArray(f.spawn)))
check('кодов в карте нет — только длина (§18.6)', map.props.every((p) => p.code === undefined) && map.props.filter((p) => p.kind === 'door' && p.codeLen > 0).length === 16) // южный и северный входы, шахта, 5 решёток спуска, 8 шлюзов прибытия; коды выхода — на клавиатурах (codeLen у keypad)
check('диалог — данные файла уровня', typeof map.dialogue === 'object' && map.dialogue !== null)
check('записок в уровне нет; на каждом этаже со спуском — механизм (§18.6)', map.props.filter((p) => p.kind === 'note').length === 0 && map.floors.filter((f) => f.n === 1 || (f.n < 0 && f.n > -8)).every((f) => ['pass', 'relay', 'breaker'].includes(f.gate)) && ['pass', 'relay', 'breaker'].filter((g) => map.floors.some((f) => f.gate === g)).length === 3)
const arena = await (await fetch(`${BASE}/api/map`)).json()
check('GET /api/map без режима — по-прежнему арена', arena.mode === undefined && arena.name !== map.name)

// --- ввод ходока: pump шлёт input 30 Гц; огонь — отдельным сообщением fire
const IDLE = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
let keys = IDLE
let yaw = 0
let pitch = 0
// ходок отстреливается: увидев дроида (прямая видимость ≤ 22 м), встаёт,
// целится в грудь и шлёт fire с темпом оружия (сервер режет темп)
let firing = false
const pump = setInterval(() => {
  ws.send(JSON.stringify({ t: 'input', seq: 1, keys, yaw, pitch }))
  if (firing) ws.send(JSON.stringify({ t: 'fire', yaw, pitch })) // intent автоогня: темп режет сервер
}, wall(33))
const stop = () => { keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 } }

ws.send(JSON.stringify({ t: 'join', name: `e2e-coop-${CLS}`, cls: CLS, team: -1, mode: 'coop' }))
check('welcome кооп-комнаты: mode=coop, одна команда', await until(() => state.welcome !== null, 3000) && state.welcome.mode === 'coop' && state.welcome.team === 0)

// --- второй ходок: тот же протокол, свой сокет, снапшот и ввод ---
const MATE_CLS = process.env.E2E_MATE === '0' ? '' : (process.env.E2E_MATE ?? 'heavy')
const mate = MATE_CLS ? { ws: null, snap: null, msgs: [], id: 0, deaths: 0, respawnAt: 0, minY: 99, keys: IDLE, yaw: 0, pitch: 0, firing: false, fightFor: 0, traceAt: 0, trail: [], path: null, pi: 0, lastPlan: 0, lastPos: null, stuckFor: 0, unstickAt: 0 } : null
const mateMe = () => mate?.snap?.players.find((q) => q.id === mate.id)
if (mate) {
  mate.ws = new WebSocket(WS)
  await new Promise((res) => { mate.ws.onopen = res })
  mate.ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.t === 'snap') { mate.snap = m; return }
    if (m.t === 'welcome') mate.id = m.id
    if (m.t === 'death') { mate.deaths++; mate.respawnAt = m.respawnAt }
    mate.msgs.push(m)
  }
  mate.ws.send(JSON.stringify({ t: 'join', name: `e2e-coop-mate-${MATE_CLS}`, cls: MATE_CLS, team: -1, mode: 'coop' }))
  check('второй ходок вошёл в кооп-комнату', await until(() => mate.id !== 0 && mateMe() !== undefined, 3000), `класс=${MATE_CLS}`)
  setInterval(() => {
    if (mate.ws.readyState !== 1) return
    mate.ws.send(JSON.stringify({ t: 'input', seq: 1, keys: mate.keys, yaw: mate.yaw, pitch: mate.pitch }))
    if (mate.firing) mate.ws.send(JSON.stringify({ t: 'fire', yaw: mate.yaw, pitch: mate.pitch }))
  }, wall(33))
}
check('срез snap.coop: старт на улице (этаж 0)', await until(() => state.snap?.coop?.floor === 0, 3000), `coop=${JSON.stringify(state.snap?.coop)}`)
check('матч 60 минут', Math.abs(state.snap.timeLeft - 60 * 60 * 1000) < 20000, `timeLeft=${state.snap.timeLeft} мс`)
check('событие floor: этаж 0 с репликой копии №7', state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === 0 && m.label === '0' && typeof m.story === 'string' && m.story.length > 0))
check('указатель цели: код спуска пока не известен', state.snap.coop.keyKnown === false && state.snap.coop.shaft === '??????')

const me = () => state.snap.players.find((p) => p.id === state.welcome.id)
const droids = () => state.snap.players.filter((p) => p.droid !== undefined)
const prop = (id) => map.props.find((p) => p.id === id)
const floor = (n) => map.floors.find((f) => f.n === n)
// коробки дверей карты (open — из снапшота): видимость ходока сквозь
// закрытую створку — ложная
doorBoxes = map.props.filter((p) => p.kind === 'door' && p.size).map((p) => ({
  min: [p.pos[0] - p.size[0] / 2, p.pos[1], p.pos[2] - p.size[2] / 2],
  max: [p.pos[0] + p.size[0] / 2, p.pos[1] + p.size[1], p.pos[2] + p.size[2] / 2],
  id: p.id, open: false,
}))

// --- навигация ходока: та же сетка, что у дроидов сервера (server/nav.go):
// клетка 0,5 м; узел — (x, z, опора); опора по перекрытию с полом/ступенью,
// тело 0,6×1,8 над опорой свободно; соседи при перепаде ≤ 0,55.
const CELL = 0.5, HALF = 0.3, BODY = 1.8, AUTO = 0.55
const DEV = { terminal: [0.3, 1.2, 0.3], switch: [0.25, 0.85, 0.15], camera: [0.2, 0.3, 0.2], srv: [0.6, 2.2, 0.4], radio: [0.15, 1.6, 0.15], safe: [0.5, 1.1, 0.5], emp: [0.5, 1.6, 0.4], liftbtn: [0.17, 1.1, 0.17] }
const boxes = map.colliders.map((c) => ({ min: c.min, max: c.max, kind: c.kind }))
for (const p of map.props) {
  const h = DEV[p.kind]
  if (h && !p.onPlatform) boxes.push({ min: [p.pos[0] - h[0], p.pos[1], p.pos[2] - h[2]], max: [p.pos[0] + h[0], p.pos[1] + h[1], p.pos[2] + h[2]], kind: 'wall' })
}
const BUCKET = 4
const buckets = new Map()
const bkeys = (lo, hi) => {
  const out = []
  for (let gx = Math.floor(lo[0] / BUCKET); gx <= Math.floor(hi[0] / BUCKET); gx++)
    for (let gz = Math.floor(lo[2] / BUCKET); gz <= Math.floor(hi[2] / BUCKET); gz++) out.push(gx * 1000 + gz)
  return out
}
boxes.forEach((b, i) => { for (const k of bkeys(b.min, b.max)) { if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(i) } })
const overlap = (a, b) => a.min[0] < b.max[0] && a.max[0] > b.min[0] && a.min[1] < b.max[1] && a.max[1] > b.min[1] && a.min[2] < b.max[2] && a.max[2] > b.min[2]
const blocked = (box) => {
  for (const k of bkeys(box.min, box.max)) {
    for (const i of buckets.get(k) ?? []) if (overlap(box, boxes[i])) return true
  }
  return false
}
const W = Math.floor(map.bounds[0] / CELL) + 1, H = Math.floor(map.bounds[2] / CELL) + 1
const support = new Map()
boxes.forEach((b) => {
  if (b.kind === 'wall') return
  const top = Math.round(b.max[1] * 100)
  for (let ix = Math.floor((b.min[0] - 0.25 - HALF) / CELL); ix <= Math.ceil((b.max[0] - 0.25 + HALF) / CELL); ix++) {
    if (ix < 0 || ix >= W) continue
    const x = 0.25 + CELL * ix
    if (x + HALF <= b.min[0] || x - HALF >= b.max[0]) continue
    for (let iz = Math.floor((b.min[2] - 0.25 - HALF) / CELL); iz <= Math.ceil((b.max[2] - 0.25 + HALF) / CELL); iz++) {
      if (iz < 0 || iz >= H) continue
      const z = 0.25 + CELL * iz
      if (z + HALF <= b.min[2] || z - HALF >= b.max[2]) continue
      const k = ix * 1000 + iz
      if (!support.has(k)) support.set(k, new Set())
      support.get(k).add(top)
    }
  }
})
const cells = new Map()
for (const [k, tops] of support) {
  const ix = Math.floor(k / 1000), iz = k % 1000
  const x = 0.25 + CELL * ix, z = 0.25 + CELL * iz
  const free = []
  for (const t of [...tops].sort((a, b) => a - b)) {
    const y = t / 100
    if (!blocked({ min: [x - HALF, y + 0.01, z - HALF], max: [x + HALF, y + BODY + 0.01, z + HALF] })) free.push(t)
  }
  if (free.length) cells.set(k, free)
}
const nodeKey = (n) => `${n.ix},${n.iz},${n.top}`
// закрытые двери — препятствие для поиска пути: без этого кратчайший маршрут
// идёт сквозь створку (в статической сетке дверей нет), и ходок, стоя южной
// улицей перед entry-s, до конца прогона толкался в неё вместо обхода через
// западную дверь. Индекс: клетка → закрытая дверь над ней (по высоте этажа)
let doorIndex = new Map()
const rebuildDoorIndex = () => {
  doorIndex = new Map()
  for (const d of doorBoxes) {
    if (d.open) continue
    for (let ix = Math.floor((d.min[0] - HALF) / CELL); ix <= Math.floor((d.max[0] + HALF) / CELL); ix++) {
      for (let iz = Math.floor((d.min[2] - HALF) / CELL); iz <= Math.floor((d.max[2] + HALF) / CELL); iz++) doorIndex.set(ix * 1000 + iz, d)
    }
  }
}
const underClosedDoor = (k, top) => {
  const d = doorIndex.get(k)
  return d !== undefined && top + BODY > d.min[1] && top + 0.3 < d.max[1]
}
const neighbors = (n) => {
  const out = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const k = (n.ix + dx) * 1000 + (n.iz + dz)
    for (const t of cells.get(k) ?? []) if (Math.abs(t - n.top) <= AUTO * 100 + 0.5 && !underClosedDoor(k, t / 100)) out.push({ ix: n.ix + dx, iz: n.iz + dz, top: t })
  }
  return out
}
rebuildDoorIndex()
const nodeX = (n) => 0.25 + CELL * n.ix
const nodeZ = (n) => 0.25 + CELL * n.iz
const nodeY = (n) => n.top / 100
// ближайший узел в окрестности r клеток с опорой в пределах метра от высоты
function nodeNear(x, y, z, r = 3) {
  let best = null, bd = Infinity
  const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL)
  for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
    const k = (cx + dx) * 1000 + (cz + dz)
    for (const t of cells.get(k) ?? []) {
      if (Math.abs(t / 100 - y) > 1.0) continue
      const d = Math.hypot(0.25 + CELL * (cx + dx) - x, 0.25 + CELL * (cz + dz) - z)
      if (d < bd) { bd = d; best = { ix: cx + dx, iz: cz + dz, top: t } }
    }
  }
  return best
}
// путь от from к достижимому узлу, ближайшему к цели (BFS, как на сервере).
// Высота входит в метрику с весом: иначе «ближайший» к площадке 1-го этажа
// узел — та же точка этажом ниже, и ходок не поднимался по лестнице.
const route = (from, tx, ty, tz) => {
  const seen = new Set([nodeKey(from)])
  const prev = new Map([[nodeKey(from), null]])
  const q = [from]
  const metric = (n) => Math.hypot(nodeX(n) - tx, nodeZ(n) - tz) + Math.abs(nodeY(n) - ty) * 2
  let best = from, bd = metric(from)
  for (let qi = 0; qi < q.length; qi++) {
    const n = q[qi]
    const d = metric(n)
    if (d < bd) { bd = d; best = n }
    for (const m of neighbors(n)) {
      const k = nodeKey(m)
      if (seen.has(k)) continue
      seen.add(k)
      prev.set(k, n)
      q.push(m)
    }
  }
  const path = []
  for (let n = best; n !== null && n !== undefined; n = prev.get(nodeKey(n))) path.unshift(n)
  return { path, dist: bd }
}
// прямая видимость: шаг 0,25 м вдоль отрезка, точка внутри стены/плиты — blocked
const pointBucket = (x, z) => Math.floor(x / BUCKET) * 1000 + Math.floor(z / BUCKET)
const losClear = (a, b) => {
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.25))
  for (let i = 1; i < n; i++) {
    const x = a[0] + ((b[0] - a[0]) * i) / n, y = a[1] + ((b[1] - a[1]) * i) / n, z = a[2] + ((b[2] - a[2]) * i) / n
    for (const bi of buckets.get(pointBucket(x, z)) ?? []) {
      const bx = boxes[bi]
      if (bx.kind !== 'wall' && bx.kind !== 'floor') continue
      if (x > bx.min[0] && x < bx.max[0] && y > bx.min[1] && y < bx.max[1] && z > bx.min[2] && z < bx.max[2]) return false
    }
  }
  return true
}
// закрытые двери — препятствие для видимости: дроид, ждущий у запертого
// шлюза снаружи, иначе «виден» сквозь створку, и ходок встаёт стрелять в
// дверь вместо того чтобы идти к клавиатуре
const closedDoorBlocks = (a, b) => {
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.25))
  for (let i = 1; i < n; i++) {
    const x = a[0] + ((b[0] - a[0]) * i) / n, y = a[1] + ((b[1] - a[1]) * i) / n, z = a[2] + ((b[2] - a[2]) * i) / n
    for (const d of doorBoxes) {
      if (d.open) continue
      if (x > d.min[0] && x < d.max[0] && y > d.min[1] && y < d.max[1] && z > d.min[2] && z < d.max[2]) return true
    }
  }
  return false
}
// другой ходок на линии огня — не стрелять: friendly fire включён, и сервер
// попадает ещё и по позиции цели 133 мс назад (lag-компенсация); корпус
// 0,6 м в 2 м — это ±8,5°, плюс доворот 2° и движение — держим огонь в конусе
// 20° на напарника (при 12° напарник дважды добивал хакера с 1–3 HP)
const MATE_HOLD_COS = Math.cos((20 * Math.PI) / 180)
// точки напарника: текущая и след за 250 мс игрового времени (mate.trail) —
// сервер видит цель и 100 мс назад: идущий поперёк линии огня напарник
// успевал в неё попасть
const teammateOnLine = (p, eye, to) => {
  if (!mate) return false
  const o = p.id === mate.id ? me() : mateMe()
  if (o === undefined || !o.alive) return false
  const points = [[o.x, o.y, o.z], ...(p.id === mate.id ? mate.trail : [])]
  const w = [to[0] - eye[0], to[1] - eye[1], to[2] - eye[2]]
  const lw = Math.hypot(...w)
  if (lw < 1e-6) return false
  for (const [x, y, z] of points) {
    const v = [x - eye[0], y + 0.9 - eye[1], z - eye[2]]
    const lv = Math.hypot(...v)
    if (lv < 1e-6) continue
    if (lv < 1.5) return true // вплотную: через плечо не стреляем даже вне конуса
    // на любом расстоянии: цель за тонким укрытием не останавливает пулю
    if ((v[0] * w[0] + v[1] * w[1] + v[2] * w[2]) / (lv * lw) > MATE_HOLD_COS) return true
  }
  return false
}
const visibleDroid = (p) => {
  const eye = [p.x, p.y + 1.6, p.z]
  let target = null, td = 22
  for (const d of droids()) {
    if (!d.alive || d.ally) continue
    const chest = [d.x, d.y + 0.9, d.z]
    const dist = Math.hypot(d.x - p.x, d.y - p.y, d.z - p.z)
    if (dist < td && losClear(eye, chest) && !closedDoorBlocks(eye, chest) && !teammateOnLine(p, eye, chest)) { td = dist; target = chest }
  }
  // турели на пути — тоже мишени (коробка попаданий [t.y, t.y+0,5], целимся в центр)
  for (const t of state.snap.props ?? []) {
    // разрушенный корпус — отдельная кооп-строка снапшота ({id, dead}) рядом
    // со строкой устройства ({id, x, y, z}): по одной строке устройства
    // разбитая турель оставалась мишенью навсегда (15 с боя перед каждым шагом)
    if (t.kind !== 'turret' || t.dead === true || deadTraps.has(t.id)) continue
    if (prop(t.id)?.sleep === true) continue // без питания: не стреляет — не цель (её взламывает хакер)
    const c = [t.x, t.y + 0.25, t.z]
    const dist = Math.hypot(c[0] - p.x, c[2] - p.z)
    if (dist < 14 && dist < td && losClear(eye, c) && !closedDoorBlocks(eye, c) && !teammateOnLine(p, eye, c)) { td = dist; target = c }
  }
  return target
}
// шлюз в 2,6 м от игрока (клавиатура — как серверный [ДЕЙСТВИЕ]), закрыт, и
// код его группы команде известен → ввести. true — код принят
// io — чей сокет и чей журнал событий (ведущий или напарник)
const unstickDoor = async (p, io = { ws, msgs: state.msgs, codes: state.snap?.coop?.codes }) => {
  const codes = io.codes ?? {}
  for (const pad of map.props.filter((q) => q.kind === 'keypad' && q.to)) {
    if (Math.hypot(pad.pos[0] - p.x, pad.pos[2] - p.z) > 2.6 || Math.abs(pad.pos[1] - p.y) > 2) continue
    const door = prop(pad.to)
    if (!door || doorBoxes.find((d) => d.id === door.id)?.open === true) continue
    const code = codes[door.codeGroup]
    if (!code) continue
    const before = io.msgs.length
    io.ws.send(JSON.stringify({ t: 'enter', dev: pad.id, code }))
    if (await until(() => io.msgs.slice(before).some((m) => m.t === 'code' && m.dev === pad.id && m.ok === true), 3000)) return true
  }
  return false
}

let gotoTraceAt = 0
// Чекпойнт 0-го этажа — улица (§18.6: cur 0): после смерти ходок стоит перед
// южной дверью entry-s, а кратчайший путь к любой цели внутри здания лежит
// через неё. Код южной двери команде неизвестен (перебор — путь человека), и
// ходок жался в створку до таймаута. Вход — через западную дверь entry-w,
// открытую архивом (§18.3): сначала к ней снаружи, затем внутрь.
const reenterViaWest = async () => {
  if (doorBoxes.find((d) => d.id === 'entry-w')?.open !== true) return false
  return (await gotoPoint([16.5, 0, 30], 1.0, 60000)) && (await gotoPoint([21, 0, 30], 1.0, 30000))
}
const onSouthStreet = (p, gx, gz) =>
  Math.abs(p.y) < 0.5 && p.z > 66.2 && map.building[0] <= gx && gx <= map.building[2] && map.building[1] <= gz && gz <= map.building[3]
const gotoPoint = async ([gx, gy, gz], tol = 1.2, ms = 90000) => {
  let t0 = now()
  let wall0 = Date.now() // страховка: игровой календарь бота идёт по снапшотам
  let lastDeath = state.deaths
  let lastPos = null, stuckFor = 0, lastPlan = 0, fightFor = 0
  let path = null, pi = 0, stallLog = 0, stuckTotal = 0, unstickAt = 0
  let anchor = null, anchorAt = now()
  let stepToggle = false
  for (;;) {
    const p = me()
    if (!p) { await sleep(60); continue }
    if (!p.alive) {
      if (state.deaths !== lastDeath) { lastDeath = state.deaths; stop() }
      const death = state.msgs.filter((m) => m.t === 'death').at(-1)
      if (death && now() >= death.respawnAt) ws.send(JSON.stringify({ t: 'respawn', cls: CLS }))
      await sleep(300)
      continue
    }
    if (Math.hypot(p.x - gx, p.z - gz) < tol && Math.abs(p.y - gy) < 1.2) { stop(); firing = false; return true }
    if (onSouthStreet(p, gx, gz)) {
      const back = await reenterViaWest()
      if (!back) { stop(); firing = false; return false }
      path = null; lastPos = null; anchor = null
      // обход к западной двери — не время шага: бюджет отсчитываем заново,
      // иначе «проход в здание» фиксировался как FAIL уже стоя внутри
      t0 = now(); wall0 = Date.now(); fightFor = 0
      continue
    }
    if (now() - t0 > ms || Date.now() - wall0 > ms * 2 + 20000) { stop(); firing = false; return false }
    // дроид в прямой видимости: ближнего (<22 м) встречаем остановкой;
    // перестрелка дольше 15 с — идём дальше (цель недосягаема)
    const target = visibleDroid(p)
    const td = target !== null ? Math.hypot(target[0] - p.x, target[2] - p.z) : Infinity
    if (target !== null && td < 22 && fightFor < 15000) {
      // ближний бой: стоим, цель в грудь
      stop()
      firing = true
      fightFor += 60
      if (fightFor > 3000 && stallLog++ % 40 === 0) {
        const q = droids().find((d) => Math.abs(d.x - target[0]) < 0.6 && Math.abs(d.z - target[2]) < 0.6 && Math.abs(d.y + 0.9 - target[1]) < 0.8)
        const m = mateMe()
        console.log('STALL fight', [p.x, p.y, p.z].map((v) => +v.toFixed(1)), 'goal', [gx, gy, gz], 'td', +td.toFixed(1), 'target', target.map((v) => +v.toFixed(1)), q ? `дроид ${q.name} hp=${q.hp} y=${q.y} ally=${q.ally === true} stun=${q.stun === true}` : 'не дроид (турель?)', m ? `напарник [${m.x.toFixed(1)}, ${m.y.toFixed(1)}, ${m.z.toFixed(1)}] alive=${m.alive} hp=${m.hp} fire=${mate.firing}` : '')
      }
      yaw = Math.atan2(target[0] - p.x, target[2] - p.z)
      pitch = Math.atan2(target[1] - (p.y + 1.6), Math.hypot(target[0] - p.x, target[2] - p.z))
      await sleep(50)
      continue
    }
    if (target !== null) {
      // дальняя перестрелка на ходу: огонь идёт по ходу движения (yaw — к узлу
      // пути), напарник в этом направлении — не стреляем
      firing = !teammateOnLine(p, [p.x, p.y + 1.6, p.z], [p.x + Math.sin(yaw) * 10, p.y + 1.6, p.z + Math.cos(yaw) * 10])
      pitch = 0
    } else {
      firing = false
      fightFor = 0
      pitch = 0
    }
    if (now() - t0 > 20000 && now() - gotoTraceAt > 2000) {
      gotoTraceAt = now()
      const nx = pi < (path ?? []).length ? [nodeX(path[pi]), nodeY(path[pi]), nodeZ(path[pi])].map((v) => +v.toFixed(1)) : null
      console.log('TRACE', [p.x, p.y, p.z].map((v) => +v.toFixed(2)), 'goal', [gx, gy, gz], 'target', target !== null, 'fight', fightFor, 'stuck', stuckFor, stuckTotal, 'keys', JSON.stringify(keys), 'yaw', +yaw.toFixed(2), 'path', path?.length, pi, 'next', nx, 'hp', p.hp)
    }
    const cur = nodeNear(p.x, p.y, p.z, 2)
    if (cur === null) {
      // пола нет в статической сетке (кабина лифта — динамический коллайдер):
      // идём на цель напрямую, пока не выйдем на узел
      yaw = Math.atan2(gx - p.x, gz - p.z)
      pitch = 0
      // тихий ход: у цели (клавиатура, записка, кнопка) — шаг/пауза. На
      // ускорении реакция ходока в игровом времени грубее, и он проскакивал
      // точку на 1.3 м, пинг-понгуя вокруг неё
      const near = Math.hypot(gx - p.x, gz - p.z) < 1.2 + 0.4 * SPEED
      stepToggle = near ? !stepToggle : false
      keys = stepToggle ? { w: 0, a: 0, s: 0, d: 0, interact: 0 } : { w: 1, a: 0, s: 0, d: 0, interact: 0 }
      await sleep(60)
      continue
    }
    state.loopN++; state.loopMs += Date.now() - (state.loopAt ?? Date.now()); state.loopAt = Date.now()
    // план: раз в полсекунды, либо когда узел пути кончился. На ускорении
    // каденс — стенной (500 мс × SPEED игрового): поиск пути 70 мс, и на x4
    // перепланирование каждые 500 игровых мс съедало больше половины времени бота
    if (path === null || pi >= path.length || now() - lastPlan > 500 * SPEED) {
      const planT0 = Date.now()
      const r = route(cur, gx, gy, gz)
      state.planN++; state.planMs += Date.now() - planT0
      path = r.path
      pi = 0
      lastPlan = now()
    }
    // Захват узла и упреждение — пропорциональны скорости: на xN реакция
    // ходока в игровом времени в N раз грубее, точку пути он проскакивает на
    // ~0.3 м, и с радиусом захвата 0.22 м пинг-понгует вокруг каждой (yaw
    // мечется туда-сюда, скорость падала до 0.4 м/с). Узел пропускается, если
    // следующий виден по прямой; цель — дальний узел в пределах упреждения.
    const reach = 0.22 * SPEED, look = 0.35 * SPEED
    const seen = (n) => losClear([p.x, p.y + 0.4, p.z], [nodeX(n), nodeY(n) + 0.4, nodeZ(n)]) && losClear([p.x, p.y + 1.5, p.z], [nodeX(n), nodeY(n) + 1.5, nodeZ(n)])
    while (pi < path.length && Math.hypot(nodeX(path[pi]) - p.x, nodeZ(path[pi]) - p.z) < reach && (pi + 1 >= path.length || seen(path[pi + 1]))) pi++ // последний узел тоже пропускается — иначе цель в 0.3 м от него недостижима
    let tx = gx, tz = gz
    if (pi < path.length) {
      tx = nodeX(path[pi]); tz = nodeZ(path[pi])
      for (let j = pi + 1; j < path.length; j++) {
        if (Math.hypot(nodeX(path[j]) - p.x, nodeZ(path[j]) - p.z) > look) break
        if (!seen(path[j])) break
        tx = nodeX(path[j]); tz = nodeZ(path[j])
      }
    }
    yaw = Math.atan2(tx - p.x, tz - p.z)
    if (lastPos !== null && Math.hypot(p.x - lastPos[0], p.z - lastPos[1]) < 0.12) stuckFor += 60
    else stuckFor = 0
    // прогресс: якорь сдвигается, когда ушли от него дальше метра
    if (anchor === null || Math.hypot(p.x - anchor[0], p.z - anchor[1]) > 1.0 || Math.abs(p.y - anchor[2]) > 0.6) { anchor = [p.x, p.y, p.z]; anchorAt = now() }
    stuckTotal = now() - anchorAt
    // заперт в клетке (респаун на чётном этаже: шлюз закрыт, марш — только
    // вверх): как игрок, открываем ближайший к клавиатуре шлюз известным кодом
    if (now() - t0 > 8000 && now() > unstickAt) {
      unstickAt = now() + 15000
      const opened = await unstickDoor(p)
      if (opened) { path = null; lastPos = null; anchor = null }
    }
    lastPos = [p.x, p.z]
    // на лестнице (высота не кратна этажу) вбок не стрейфим — можно сойти с марша
    const onStairs = Math.abs(p.y / 0.5 - Math.round(p.y / 0.5)) > 0.05
    keys = stuckFor > 900 && !onStairs ? { w: 0, a: 1, s: 0, d: 0, interact: 0 } : { w: 1, a: 0, s: 0, d: 0, interact: 0 }
    if (stuckFor > 1800) stuckFor = 0
    await sleep(60)
  }
}

// [ДЕЙСТВИЕ] у объекта (кнопка лифта, рубильник): нажать и отпустить
const pressAction = async (at) => {
  // допуск 1,0 м: серверные кнопки слушают в ~2 м, а ходок подходит с погрешностью
  if (at !== undefined && !(await gotoPoint(at, 1.0, 60000))) return false // на x4 игровой таймаут короток: по дороге возможен бой
  keys = { w: 0, a: 0, s: 0, d: 0, interact: 1 }
  await sleep(150)
  keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
  await sleep(150)
  return true
}
const liftY = () => state.snap.props.find((p) => p.id === 'shaft')?.y ?? 99
// экспресс −8 → 0: вызов с −8, войти в кабину, кнопка на платформе. До 5
// попыток: у ядра волны без конца — ходок гибнет и возрождается на чекпойнте
const rideLiftTo0 = async () => {
  const call = prop('shaft-call')
  let rode = false
  for (let attempt = 0; attempt < 5 && !rode; attempt++) {
    if (!(await gotoPoint([call.pos[0], -48, call.pos[2] - 1.2], 1.4, 60000))) continue
    await pressAction()
    if (!(await until(() => liftY() < -47.5, 20000))) continue // кабина у шахты
    if (!(await gotoPoint([40, -48, 37.45], 0.8, 60000))) continue // вошли
    await pressAction([38.75, -48, 37.45]) // кнопка на платформе
    const at = me()
    console.log(`finale: лифт — кнопка нажата, ходок [${[at.x, at.y, at.z].map((v) => +v.toFixed(2))}] кабина y=${liftY().toFixed(2)} carry=${at.safe === true}`)
    rode = await until(() => Math.abs(me().y) < 0.3 && Math.abs(liftY()) < 0.3, 20000)
    const after = me()
    console.log(`finale: лифт — итог rode=${rode} ходок [${[after.x, after.y, after.z].map((v) => +v.toFixed(2))}] кабина y=${liftY().toFixed(2)} alive=${after.alive}`)
  }
  return rode
}
// клавиатура: подойти и ввести код. stand — точка, откуда вводим, если сама
// клавиатура за закрытой дверью (клавиатуры клеток стоят внутри: снаружи
// вводим из коридора/холла — радиус ввода 2,5 м)
const enterCode = async (padId, code, stand = null, tol = 0.7) => {
  const pad = prop(padId)
  if (!pad || !code) return false
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = state.msgs.length
    if (!(await gotoPoint(stand ?? pad.pos, stand ? tol : 1.4, 120000))) continue
    ws.send(JSON.stringify({ t: 'enter', dev: padId, code }))
    if (await until(() => state.msgs.slice(before).some((m) => m.t === 'code' && m.dev === padId && m.ok === true), 4000)) return true
  }
  return false
}
// разбить реле стрельбой (решётки спуска на реле, §18.13): встать рядом,
// целиться в корпус и бить, пока в снапшоте оно не dead
const shootRelay = async (id, stand) => {
  const r = prop(id)
  if (!r || !(await gotoPoint(stand, 0.8, 60000))) return false
  const t0 = now()
  const wall0 = Date.now()
  stop()
  while (now() - t0 < 20000 && Date.now() - wall0 < 60000) {
    const p = me()
    const st = state.snap.props.find((q) => q.id === id)
    if (st?.dead === true) { firing = false; return true }
    if (!p?.alive) { firing = false; return false }
    const dx = r.pos[0] - p.x, dz = r.pos[2] - p.z, d = Math.hypot(dx, dz)
    yaw = Math.atan2(dx, dz)
    pitch = Math.atan2(r.pos[1] - (p.y + 1.6), d)
    firing = true
    await sleep(60)
  }
  firing = false
  return state.snap.props.find((q) => q.id === id)?.dead === true
}
const exitEvent = (label) => state.msgs.some((m) => m.t === 'coop' && m.ev === 'exit' && m.label === label)

// --- цикл напарника: видимый дроид — остановиться и отстреливаться (до 15 с);
// иначе — идти к ведущему тем же маршрутом (BFS по сетке), в 2,5 м — стоять.
// Ведущий далеко (> 60 м или другим маршрутом недостижим) — держит позицию:
// лифт финала и кибер-дорога — его дело. После смерти — респаун на чекпойнте
// и догоняет; запертый шлюз рядом открывает известным команде кодом; с южной
// улицы к ведущему внутри здания — через западную дверь
const mateNear = async (ms = 30000) => !mate || await until(() => { const a = mateMe(), b = me(); return a?.alive && b?.alive && Math.hypot(a.x - b.x, a.z - b.z) < 6 && Math.abs(a.y - b.y) < 3 }, ms)
const mateLoop = async () => {
  for (;;) {
    await sleep(60)
    const p = mateMe(), L = me()
    if (!p || !L) continue
    if (p.y < mate.minY) mate.minY = p.y
    if (L.alive) {
      mate.trail.push([L.x, L.y, L.z, now()])
      while (mate.trail.length > 0 && now() - mate.trail[0][3] > 250) mate.trail.shift()
    } else mate.trail.length = 0
    // отстал: раз в 10 с игрового времени — где стоит и что вокруг
    const sep = Math.hypot(p.x - L.x, p.y - L.y, p.z - L.z)
    if (sep > 8 && now() - mate.traceAt > 10000) {
      mate.traceAt = now()
      const shut = doorBoxes.filter((d) => d.open !== true && Math.hypot((d.min[0] + d.max[0]) / 2 - p.x, (d.min[2] + d.max[2]) / 2 - p.z) < 6).map((d) => d.id)
      console.log(`mate: отстал на ${sep.toFixed(0)} м · напарник [${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}] alive=${p.alive} fire=${mate.firing} · ведущий [${L.x.toFixed(1)}, ${L.y.toFixed(1)}, ${L.z.toFixed(1)}] · закрытые двери рядом: ${shut.join(',') || '—'}`)
    }
    if (!p.alive) {
      Object.assign(mate, { firing: false, fightFor: 0, keys: IDLE, path: null, pitch: 0 })
      if (mate.respawnAt && now() >= mate.respawnAt) mate.ws.send(JSON.stringify({ t: 'respawn', cls: MATE_CLS }))
      continue
    }
    const target = visibleDroid(p)
    const td = target !== null ? Math.hypot(target[0] - p.x, target[2] - p.z) : Infinity
    if (target !== null && td < 22 && mate.fightFor < 15000) {
      mate.keys = IDLE
      mate.firing = true
      mate.fightFor += 60
      mate.yaw = Math.atan2(target[0] - p.x, target[2] - p.z)
      mate.pitch = Math.atan2(target[1] - (p.y + 1.6), Math.hypot(target[0] - p.x, target[2] - p.z))
      continue
    }
    Object.assign(mate, { firing: false, fightFor: 0, pitch: 0 })
    // позиция напарника — в 2,2 м сбоку от ведущего (по его yaw): стоя за
    // спиной, он смотрел на каждую цель через ведущего и не мог стрелять
    const fx = Math.sin(L.yaw), fz = Math.cos(L.yaw)
    let gx = L.x - fz * 2.2, gz = L.z + fx * 2.2
    if (onSouthStreet(p, L.x, L.z)) { gx, gz = 16.5, 30 } // ведущий в здании — вход через западную дверь
    const d = Math.hypot(p.x - gx, p.z - gz)
    if (d < 1.0 || Math.hypot(p.x - L.x, p.z - L.z) > 60) { mate.keys = IDLE; mate.path = null; continue }
    const cur = nodeNear(p.x, p.y, p.z, 2)
    if (cur === null) { // кабина лифта — пола в статической сетке нет: напрямую
      mate.yaw = Math.atan2(L.x - p.x, L.z - p.z)
      mate.keys = { ...IDLE, w: 1 }
      continue
    }
    const gy = L.y
    if (mate.path === null || mate.pi >= mate.path.length || now() - mate.lastPlan > 500 * SPEED) {
      mate.path = route(cur, gx, gy, gz).path
      mate.pi = 0
      mate.lastPlan = now()
    }
    const reach = 0.22 * SPEED, look = 0.35 * SPEED
    const seen = (n) => losClear([p.x, p.y + 0.4, p.z], [nodeX(n), nodeY(n) + 0.4, nodeZ(n)]) && losClear([p.x, p.y + 1.5, p.z], [nodeX(n), nodeY(n) + 1.5, nodeZ(n)])
    while (mate.pi < mate.path.length && Math.hypot(nodeX(mate.path[mate.pi]) - p.x, nodeZ(mate.path[mate.pi]) - p.z) < reach && (mate.pi + 1 >= mate.path.length || seen(mate.path[mate.pi + 1]))) mate.pi++
    let tx = gx, tz = gz
    if (mate.pi < mate.path.length) {
      tx = nodeX(mate.path[mate.pi]); tz = nodeZ(mate.path[mate.pi])
      for (let j = mate.pi + 1; j < mate.path.length; j++) {
        if (Math.hypot(nodeX(mate.path[j]) - p.x, nodeZ(mate.path[j]) - p.z) > look) break
        if (!seen(mate.path[j])) break
        tx = nodeX(mate.path[j]); tz = nodeZ(mate.path[j])
      }
    }
    mate.yaw = Math.atan2(tx - p.x, tz - p.z)
    if (mate.lastPos !== null && Math.hypot(p.x - mate.lastPos[0], p.z - mate.lastPos[1]) < 0.12) mate.stuckFor += 60
    else mate.stuckFor = 0
    if (now() > mate.unstickAt) {
      mate.unstickAt = now() + 15000
      if (await unstickDoor(p, { ws: mate.ws, msgs: mate.msgs, codes: mate.snap?.coop?.codes })) { mate.path = null; mate.lastPos = null }
    }
    mate.lastPos = [p.x, p.z]
    const onStairs = Math.abs(p.y / 0.5 - Math.round(p.y / 0.5)) > 0.05
    mate.keys = mate.stuckFor > 900 && !onStairs ? { ...IDLE, a: 1 } : { ...IDLE, w: 1 }
    if (mate.stuckFor > 1800) mate.stuckFor = 0
  }
}
// unstickDoor шлёт ввод на сокет напарника
if (mate) mateLoop().catch((e) => { console.log('mate: цикл упал —', e?.message ?? e) })
// --- улица → 1-й этаж ---
check('волна дроидов на 0-м этаже через ~4 с (лёгкая)', await until(() => droids().some((p) => p.alive), 9000), `дроидов=${droids().length}`)
let floorCode = null // код текущего подземного этажа — им открывают и вторую лестницу
// --- вход через архив (§18.3; ревизия 2026-12-19 — записки у входа больше нет) ---
check('записки у входа нет — код южной двери не лежит на виду', prop('note-entry-s') === undefined)
const lastMsg = (t) => state.msgs.findLast((m) => m.t === t)
if (await gotoPoint([17.3, 0, 33.6], 0.9, 30000)) {
  await pressAction()
  await until(() => state.msgs.some((m) => m.t === 'dlg'), 3000)
  ws.send(JSON.stringify({ t: 'dlg', pick: 'a1' }))
  await until(() => lastMsg('dlg')?.node === 'n1', 3000)
  await sleep(250) // dlgRate 150 мс на сервере: реплика сразу за репликой — флуд
  ws.send(JSON.stringify({ t: 'dlg', pick: '__go' }))
  await until(() => lastMsg('dlg')?.node === 'puzzle' && state.msgs.some((m) => m.t === 'puzzle'), 3000)
}
check('архив: диалог ведёт к доске пятнашек', lastMsg('dlg')?.node === 'puzzle', `dlg=${lastMsg('dlg')?.node}`)
// решатель 3×3: BFS от раскладки к собранной, ходы — индексы тайлов у пустой
const solveTiles = (start) => {
  const goal = Array.from({ length: 9 }, (_, i) => (i + 1) % 9).join('')
  const seen = new Map([[start.join(''), null]])
  const queue = [start]
  for (let head = 0; head < queue.length; head++) { // без shift(): полный перебор — за долю секунды
    const cur = queue[head]
    const blank = cur.indexOf(0)
    for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const r = Math.floor(blank / 3) + dr, c = (blank % 3) + dc
      if (r < 0 || r > 2 || c < 0 || c > 2) continue
      const i = r * 3 + c
      const next = [...cur]
      ;[next[blank], next[i]] = [next[i], next[blank]]
      const key = next.join('')
      if (seen.has(key)) continue
      seen.set(key, [cur.join(''), i])
      if (key === goal) {
        const moves = [i]
        for (let k = cur.join(''); seen.get(k) !== null; k = seen.get(k)[0]) moves.push(seen.get(k)[1])
        return moves.reverse()
      }
      queue.push(next)
    }
  }
  return null
}
// ход — по факту: каждый отправляем по последнему кадру доски и ждём ответ
// (ходы «вслепую» по списку рассыпались, когда один терялся во флуде)
let movesSent = 0
for (; movesSent < 40 && !lastMsg('puzzle')?.solved; movesSent++) {
  const mv = solveTiles(lastMsg('puzzle').tiles)?.[0]
  if (mv === undefined) break
  const want = lastMsg('puzzle').moves + 1
  await sleep(150) // puzzleRate 80 мс игрового времени на сервере
  ws.send(JSON.stringify({ t: 'puzzle', move: mv }))
  await until(() => lastMsg('puzzle').moves >= want || lastMsg('puzzle').solved === true, 2000)
}
check('архив: пятнашки собраны → западная дверь открыта', await until(() => state.msgs.some((m) => m.t === 'coop' && m.ev === 'exit' && m.by === 'archive'), 8000), `solved=${lastMsg('puzzle')?.solved} ходов=${movesSent}`)
ws.send(JSON.stringify({ t: 'dlg', close: 1 })) // выйти из беседы (Esc)
check('проход в здание: холл ядра', await gotoPoint([42, 0, 43], 1.5, 30000), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)}`)
check('подъём на 1-й этаж по лестнице в северо-восточном углу', await gotoPoint(floor(1).spawn[0], 0.6, 90000), `y=${me().y.toFixed(1)} deaths=${state.deaths}`)
await sleep(100)
check('HUD: блок coop считает этаж игрока (1-й), чекпойнт — улица', state.snap.coop.floor === 1 && state.snap.coop.label === '1' && state.snap.coop.cur === 0, `coop=${JSON.stringify(state.snap.coop)}`)
check('волна дроидов на 1-м этаже', await until(() => droids().some((p) => p.alive && Math.abs(p.y - 6) < 1), 9000), `дроидов=${droids().length}`)

// --- честный спуск (§18.6, ревизия 2026-12-19): механизм этажа → код →
// клавиатура → лестница, этаж за этажом. Пропуск — у носителя в волне
// («◆ ПРОПУСК»): ходок идёт к нему, автоогонь делает остальное
const carrier = () => state.snap.players.find((p) => p.pass === true && p.alive)
const takePass = async (group, ms = 90000) => {
  const t0 = now()
  while (now() - t0 < ms && state.snap.coop.codes[group] === undefined) {
    const c = carrier()
    if (c) await gotoPoint([c.x, c.y, c.z], 6, 20000)
    else await sleep(300) // носитель придёт со следующей волной
  }
  return state.snap.coop.codes[group] ?? null
}
// Спуск по углам (§18.4, §18.13, ревизия 2026-12-19): на каждом пролёте —
// своя клетка в углу здания. На этаже f: дверь клетки спуска (прибытие на
// этаж выше было в другом углу) → марши вниз → шлюз прибытия gateA.
// Угол клетки спуска с этажа n (верхняя площадка на n)
const CORN = {
  NW: { cx: 21, door: 31.25, dir: 1, in: 29.9 },  // дверь на юг
  NE: { cx: 63, door: 30.75, dir: 1, in: 29.4 },
  SW: { cx: 21, door: 52.75, dir: -1, in: 54.1 }, // дверь на север
  SE: { cx: 63, door: 52.75, dir: -1, in: 54.1 },
}
const depCorner = { 1: 'NE', 0: 'SW', '-1': 'NW', '-2': 'SE', '-3': 'NW', '-4': 'SW', '-5': 'NE', '-6': 'SE', '-7': 'NE' }
const cell = (n) => CORN[depCorner[n]]
const outPt = (n, y) => [cell(n).cx, y, cell(n).door + 1.4 * cell(n).dir] // перед дверью клетки
const standPt = (n, y) => [cell(n).cx + 1.6, y, cell(n).door + 2.35 * cell(n).dir] // у стойки реле/клавиатуры, за электро-полом
const topPt = (n) => [cell(n).cx, 6 * n, cell(n).in] // верхняя площадка (этаж n)
const bottomPt = (n) => [cell(n).cx, 6 * (n - 1), cell(n).in] // нижняя площадка (этаж n−1)
// дверь клетки спуска с этажа n (gdA-|n|): код с наружной клавиатуры либо реле у двери
const openDescentDoor = async (n) => {
  const k = -n
  const y = 6 * n
  check(`[${n}] через этаж к двери спуска (угол ${depCorner[n]})`, await gotoPoint(outPt(n, y), 1.0, 120000), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
  const gd = doorBoxes.find((d) => d.id === `gdA-${k}`)
  if (gd === undefined || gd.open === true) return true
  if (k === 2 || k === 6) {
    const r = map.props.find((p) => p.kind === 'relay' && (p.disables ?? []).includes(`gdA-${k}`))
    return r !== undefined && (await shootRelay(r.id, standPt(n, y)))
  }
  return enterCode(`pdA-${k}`, floorCode, standPt(n, y), 0.6)
}
const mechOf = (group) => map.props.find((p) => (p.kind === 'relay' || p.kind === 'breaker') && p.gives === group)
// на этаже −k: механизм открывает шлюзы этажа −(k+1); реле/рубильник — у двери
// следующего спуска (клетка с этажа −k), стрелок/рука — с точки у двери
const gateMechanism = async (k) => {
  const group = `floor${k + 1}`
  const gate = floor(-k).gate
  if (gate === 'pass') {
    const known = (state.snap.coop.shaft.match(/\d/g) ?? []).length
    const c = await takePass(group)
    check(`[−${k}] носитель пропуска убит — код шлюза −${k + 1}`, typeof c === 'string' && c.length === 4, `code=${c}`)
    if (k >= 2) { // в кармане носителя подземного этажа — обрывок кода лифта
      await until(() => (state.snap.coop.shaft.match(/\d/g) ?? []).length > known, 3000)
      check(`[−${k}] в кармане носителя — обрывок кода лифта`, (state.snap.coop.shaft.match(/\d/g) ?? []).length === known + 2, `shaft=${state.snap.coop.shaft}`)
    }
    return c
  }
  const y = -6 * k
  const m = mechOf(group)
  if (gate === 'relay') {
    check(`[−${k}] реле шлюза разбито стрельбой`, m !== undefined && await shootRelay(m.id, standPt(-k, y)), `relay=${m?.id}`)
  } else {
    // два подхода: на x4 боевой таймаут 60 с короток, под огнением ходок не успевал
    check(`[−${k}] рубильник шлюза включён [ДЕЙСТВИЕМ]`, m !== undefined && ((await pressAction(standPt(-k, y))) || (await pressAction(standPt(-k, y)))) && state.msgs.some((x) => x.t === 'coop' && x.ev === 'power' && x.id === m.id), `breaker=${m?.id}`)
  }
  await until(() => state.snap.coop.codes[group] !== undefined, 3000)
  // реле рядом с дверью спуска отпирает её (disables); рубильник открывает
  // все двери названной группы (шлюз прибытия и решётка следующего спуска)
  const isOpen = (id) => doorBoxes.find((d) => d.id === id)?.open === true
  const opened = gate === 'relay'
    ? (m.disables ?? []).every((id) => isOpen(id))
    : map.props.some((p) => p.kind === 'door' && p.codeGroup === group && isOpen(p.id))
  check(`[−${k}] механизм открыл шлюзы −${k + 1} (дверь группы)`, opened)
  return state.snap.coop.codes[group] ?? null
}
let code = await takePass('floor1')
check('носитель пропуска на 1-м этаже убит — код шлюза −1', typeof code === 'string' && code.length === 4, `code=${code}`)
check('указатель цели: код спуска известен', await until(() => state.snap.coop?.keyKnown === true, 2000)) // срез приходит позже события secret
check('код лифта до подземных этажей неизвестен', state.snap.coop.shaft === '??????', `shaft=${state.snap.coop.shaft}`)
// рубильник питания шахты — на южной стене поста охраны (любой класс)
const brk = prop('breaker')
check('проход к рубильнику на посту охраны', await gotoPoint([brk.pos[0], 6, brk.pos[2] - 1.6], 1.2), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)}`)
await pressAction([brk.pos[0], 6, brk.pos[2] - 1.6])
check('рубильник: питание шахты включено [ДЕЙСТВИЕМ]', state.msgs.some((m) => m.t === 'coop' && m.ev === 'power' && m.on === true) && state.snap.props.find((p) => p.id === 'breaker')?.open === true)

// пролёт 1 → 0: клетка в северо-восточном углу, двери открыты
check('[1] вход в клетку 1 → 0 (северо-восток)', await gotoPoint(topPt(1), 0.8, 90000), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
check('[1] спуск на 0-й по лестнице', await gotoPoint(bottomPt(1), 0.9, 120000), `y=${me().y.toFixed(1)}`)
// этаж за этажом: дверь спуска → марши → шлюз прибытия → выход → механизм этажа
for (let k = 1; k <= 8; k++) {
  const from = 1 - k // этаж, где стоит команда
  const yCur = 6 * from
  const label = `−${k}`
  await openDescentDoor(from)
  check(`[${label}] спуск по лестнице к шлюзу прибытия`, await gotoPoint(bottomPt(from), 0.9, 120000), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
  if (doorBoxes.find((d) => d.id === `gateA-${k}`)?.open !== true) {
    await mateNear(20000) // створку ИИ закрывает через 8 с: напарник должен быть рядом
    check(`[${label}] шлюз вскрыт: код (клавиатура на площадке)`, await enterCode(`padA-${k}`, code), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
  }
  floorCode = code
  // событие exit уходит тиком позже ответа клавиатуры — ждём, а не читаем мгновенно
  check(`[${label}] шлюз вскрыт: событие exit`, await until(() => exitEvent(label), 2000))
  check(`[${label}] чекпойнт — этаж ${label}`, await until(() => state.snap?.coop?.floor === -k, 3000) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === -k))
  check(`[${label}] выход из клетки на этаж`, await gotoPoint(outPt(from, yCur - 6), 0.8, 30000), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)}`)
  if (k < 8) code = await gateMechanism(k) // механизм — на этаже −k, куда только что спустились
  console.log(`[${label}] пройден · смертей нарастающим итогом: ведущий ${state.deaths}${mate ? `, напарник ${mate.deaths}` : ''}`)
}
check('дошли до ядра на −8', await gotoPoint(floor(-8).goal, 1.5, 60000) && Math.abs(me().y + 48) < 0.8, `y=${me().y.toFixed(1)} deaths=${state.deaths}`)

// --- эвакуация экспрессом: три обрывка (носители) = код лифта известен → вызов с −8 →
// кабина везёт наверх, калитка открывается по прибытии (§18.4, §18.6)
await sleep(100)
check('код лифта собран из трёх карманов носителей (−3, −4, −7)', typeof state.snap.coop.codes.shaft === 'string' && /^\d{6}$/.test(state.snap.coop.shaft), `shaft=${state.snap.coop.shaft}`)
const call = prop('shaft-call')
const rode = await rideLiftTo0()
check('вызов кабины на −8, вход, экспресс до 0-го (до 5 попыток: у ядра волны без конца)', rode, `y=${me().y.toFixed(1)} liftY=${liftY()} deaths=${state.deaths}`)
check('калитка шахты открылась по прибытии: вышли в холл 0-го', await gotoPoint([40, 0, 41.5], 1.0, 20000) && state.snap.coop.floor === 0, `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)}`)
// клавиатура шахты: неверный код замораживает панель на 30 с (перебор ≈ 5 мин)
const padShaft = prop('pad-shaft')
await gotoPoint([padShaft.pos[0], 0, padShaft.pos[2]], 1.2)
let before = state.msgs.length
ws.send(JSON.stringify({ t: 'enter', dev: 'pad-shaft', code: '000000' }))
check('шахта: неверный код → заморозка 30 с', await until(() => state.msgs.slice(before).some((m) => m.t === 'code' && m.freeze === 30), 3000))
before = state.msgs.length
await sleep(2100)
ws.send(JSON.stringify({ t: 'enter', dev: 'pad-shaft', code: '111111' }))
check('шахта: замороженная панель не даёт подсказок', await until(() => state.msgs.slice(before).some((m) => m.t === 'code' && m.frozen > 20 && m.match === undefined), 3000))
check('дроиды не заходили в безопасные зоны (снапшот)', await (async () => {
  // финальная сверка: ни один живой дроид не стоит в клетке лестниц —
  // безопасные зоны берём из данных карты (floors[].safe: [xmin, zmin, xmax, zmax])
  for (let i = 0; i < 20; i++) {
    for (const d of droids()) {
      if (!d.alive) continue
      const f = map.floors[1 - Math.round(d.y / 6)]
      if (f === undefined) continue
      if ((f.safe ?? []).some((r) => d.x > r[0] && d.x < r[2] && d.z > r[1] && d.z < r[3])) return false
    }
    await sleep(50)
  }
  return true
})())

// --- финал (§18.11): веса с ядра → улица, зона эвакуации → канал 3 с →
// matchend reason:"weights". Смерть носителя роняет кассету / стирает MEM
// деки: ходок возрождается на чекпойнте и берёт веса снова.
const tapePos = () => state.snap.props.find((p) => p.id === 'tape') ?? prop('tape')
const lastDeck = () => [...state.msgs].reverse().find((m) => m.t === 'deck')
const scanDev = (id) => [...state.msgs].reverse().find((m) => m.t === 'scan')?.devices.find((d) => d.id === id)
const heistEvSince = (n, st) => state.msgs.slice(n).some((m) => m.t === 'coop' && m.ev === 'heist' && m.st === st)
const CORE = 'ai_core'
// отметка (не проверка): неудачная попытка кибер-этапа штатна — ходок
// возрождается на чекпойнте и идёт снова; провалом считается только финал
const note = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'skip'} — ${name}  [${extra}]`)

// --- мясная дорога (любой класс): space у кассеты
const takeTape = async (attempt) => {
  const tp = tapePos()
  if (!(await gotoPoint([tp.x, tp.y, tp.z], 1.0, 90000))) return false
  const before = state.msgs.length
  await pressAction()
  await until(() => state.msgs.slice(before).some((m) => m.t === 'coop' && m.ev === 'heist' && m.st === 'tape_taken'), 3000)
  const ok = state.msgs.slice(before).some((m) => m.t === 'coop' && m.ev === 'heist' && m.st === 'tape_taken')
  check('кассета с копией весов взята [ДЕЙСТВИЕМ]', ok, `attempt=${attempt}`)
  return ok
}

// --- кибер-дорога (хакер; решение владельца 2026-12-05 «копировать, а
// расшифровывать отдельно наверху»). У ядра тактика «ударил — отошёл»:
// джекнутый не стреляет, зал простреливается волнами — каждый шаг короткий
// сеанс (2–9 с) у t-8, между сеансами ходок отстреливает дроидов. Ядро
// держится между сеансами: при смене владельца щит перезаряжается. Запуск
// cp и сразу jack-out: копирование с хоста переживает выход из сети.
const SPOT = [47.5, -48, 35.2] // у t-8: вне радиуса ЭМИ et-8a, кассета не мешает; джек-ин — 2,0 м
// расшифровка — изнутри северо-восточного убежища (вход — южный проём):
// радио r-street в [63, 0, 10], радиус 14 м; на открытой улице джекнутый
// ходок погибал через ~12 с (улица открыта дроидам с 2026-12-29)
const RADIO = [75, 0, 8] // 12,2 м от r-street, safe-зона убежища
const lostCount = () => state.msgs.filter((m) => m.t === 'coop' && m.ev === 'heist' && m.st === 'lost').length
// отстреляться на месте: ни одной видимой цели (или время вышло); false — погиб
const clearAround = async (ms) => {
  const t0 = now()
  let calm = 0
  for (;;) {
    const p = me()
    if (!p?.alive) { firing = false; stop(); return false }
    if (now() - t0 > ms) { firing = false; return true }
    const target = visibleDroid(p)
    if (target === null) {
      firing = false
      calm += 60
      if (calm > 600) return true
    } else {
      calm = 0
      stop()
      firing = true
      yaw = Math.atan2(target[0] - p.x, target[2] - p.z)
      pitch = Math.atan2(target[1] - (p.y + 1.6), Math.hypot(target[0] - p.x, target[2] - p.z))
    }
    await sleep(60)
  }
}
// jackIn — войти в сеть, стоя в точке (space у терминала/радио)
const jackIn = async () => {
  const n = state.msgs.length
  keys = { w: 0, a: 0, s: 0, d: 0, interact: 1 }
  await sleep(150)
  keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
  const ok = await until(() => state.msgs.slice(n).some((m) => m.t === 'jackin'), 4000)
  if (!ok) console.log('finale: джек-ин не удался', JSON.stringify(state.msgs.slice(n).find((m) => m.t === 'denied') ?? null), `pos=${[me().x, me().y, me().z].map((v) => +v.toFixed(1))}`)
  return ok
}
// прогон программы: true — условие наступило (не отказ и не смерть)
const run = async (msg, done, ms = 15000) => {
  const n = state.msgs.length
  ws.send(JSON.stringify(msg))
  return until(() => !me().alive || state.msgs.slice(n).some((m) => m.t === 'denied') || done(), ms)
}
const jackOut = async () => {
  if (me().alive) ws.send(JSON.stringify({ t: 'jackout' }))
  await sleep(200)
}
const cyberHeist = async () => {
  const id = state.welcome.id
  const t = prop('t-8')
  // допуск 0,4 м: радиус джек-ина 2,0 м, точка в 0,9 м от терминала
  if (!(await gotoPoint([SPOT[0], t.pos[1], SPOT[2]], 0.4, 90000))) return false
  // сеанс: зачистить → войти → шаг → выйти. false — погиб или не завершён
  const session = async (name, body, clearMs = 8000) => {
    if (!(await clearAround(clearMs))) return false
    if (!(await jackIn())) return false
    const ok = await body()
    await jackOut()
    console.log(`finale: сеанс «${name}» — ${ok ? 'ок' : me().alive ? 'не завершён' : 'погиб в сети'}`)
    return ok
  }
  const vulned = (dev) => scanDev(dev)?.vulned === true
  const mine = (dev) => scanDev(dev)?.owner === id
  // 1. туман войны: portscan до ядра (по завершении уходит событие scan)
  if (!(await session('portscan', async () => {
    for (let i = 0; i < 5 && !scanDev(CORE) && me().alive; i++) {
      const n = state.msgs.length
      ws.send(JSON.stringify({ t: 'run', prog: 'portscan' }))
      await until(() => !me().alive || state.msgs.slice(n).some((m) => m.t === 'scan' || m.t === 'denied'), 20000)
    }
    return me().alive
  }))) return false
  note('кибер: portscan у t-8 раскрыл ядро ai_core', !!scanDev(CORE), `deaths=${state.deaths}`)
  // 2. ядро: щит ×3 (мгновенные отказы) → vulnscan → trojan; antivirus ИИ
  //    отбивает первый trojan и стирает метку — в том же сеансе повторяем
  if (!(await session('взлом ядра', async () => {
    for (let i = 0; i < 12 && !mine(CORE) && me().alive; i++) {
      if (!vulned(CORE)) await run({ t: 'run', prog: 'vulnscan', dev: CORE }, () => vulned(CORE) || !me().alive)
      if (!me().alive) break
      await run({ t: 'run', prog: 'trojan', dev: CORE }, () => mine(CORE) || !me().alive)
    }
    return mine(CORE)
  }, 10000))) return false
  note('кибер: ядро захвачено сквозь щит и antivirus ИИ (trojan)', mine(CORE), `deaths=${state.deaths}`)
  // 3. запуск копирования и сразу jack-out: cp с хоста переживает выход из
  //    сети (джоба на ядре, §18.11) — ходок отстреливается, пока идёт 18 с
  const nCp = state.msgs.length
  if (!(await session('запуск cp weights', async () => {
    const n = state.msgs.length
    ws.send(JSON.stringify({ t: 'run', prog: 'cp', dev: CORE, dst: 'deck', data: 'weights' }))
    return await until(() => !me().alive || state.msgs.slice(n).some((m) => m.t === 'denied') || (lastDeck()?.progs ?? []).some((p) => p.prog === 'cp'), 3000) && me().alive
  }))) return false
  for (let i = 0; i < 40 && !heistEvSince(nCp, 'copied') && me().alive; i++) {
    if (!(await clearAround(1000))) break
  }
  if (!me().alive || !heistEvSince(nCp, 'copied')) {
    console.log(`finale: копирование не дошло — ${me().alive ? 'отменено' : 'погиб'}: ${JSON.stringify(state.msgs.slice(nCp).filter((m) => m.t === 'denied').slice(-1))}`)
    return false
  }
  note('кибер: cp weights ядро → дека (событие copied)', true, `deaths=${state.deaths}`)
  return me().alive
}
// второй этап наверху: расшифровка на деке по радио из убежища (безопасная
// зона — дроиды не стреляют, погоня не заходит), 90 с
const decryptUpstairs = async (n0) => {
  // по улице — явными точками: кратчайший путь по сетке идёт через здание к
  // закрытой северной двери (код неизвестен), ходок застревал в створке
  if (!(await exitViaWest())) return false
  if (!(await gotoPoint([14, 0, 14], 1.0, 60000))) return false // северо-запад улицы
  if (!(await gotoPoint([40, 0, 14], 1.5, 60000))) return false // северная улица
  if (!(await gotoPoint([76, 0, 14], 1.0, 60000))) return false // у южного проёма убежища
  if (!(await gotoPoint(RADIO, 0.5, 120000))) return false
  if (!(await jackIn())) return false
  const n = state.msgs.length
  ws.send(JSON.stringify({ t: 'run', prog: 'decrypt', dev: 'deck', data: 'weights' }))
  const ok = await until(() => heistEvSince(n, 'decrypted') || !me().alive || heistEvSince(n0, 'lost'), 120000)
  await jackOut()
  check('кибер: decrypt weights на деке наверху, в безопасной зоне у радио', ok && heistEvSince(n, 'decrypted'), `deaths=${state.deaths} pos=${[me().x, me().y, me().z].map((v) => +v.toFixed(1))}`)
  return ok && me().alive
}

// из холла 0-го этажа на улицу — через западную дверь entry-w, открытую
// архивом (§18.3); точка — сразу за створкой. Прежде оба финала выходили
// через южную entry-s: её код команде неизвестен, и ходок с кассетой
// упирался в створку изнутри до таймаута (три провала — останов)
// Сначала — из кабины лифта в холл (калитка кабины с юга: цель сразу на
// запад загоняла ходока в западную стенку кабины), затем — за створку.
const exitViaWest = async () => (await gotoPoint([40, 0, 41.5], 1.0, 60000)) && gotoPoint([13, 0, 30], 1.0, 60000)

let extracted = false
const deathsBeforeFinale = state.deaths
let mark = -1 // lostCount в момент, когда веса оказались на деке
const deckHas = () => mark >= 0 && lostCount() === mark // веса на деке и не стёрты
let decDone = false
for (let attempt = 0; attempt < (FINALE === 'cyber' ? 8 : 4) && !extracted; attempt++) {
  const b2 = state.msgs.length
  // груз внизу, бот наверху (погиб с ним и возродился на чекпойнте): спуск на
  // лифте — кнопка на платформе, экспресс до −8
  const cargoBelow = FINALE === 'tape' ? tapePos().y < -40 : !deckHas()
  if (me().y > -1 && cargoBelow) {
    // точка на платформе: у тумбы кнопки (38.75; 37.45) корпус не даёт встать
    // ближе — стоим в паре метров, кнопка слушает в радиусе 2 м
    if (!(await gotoPoint([40, 0, 38.2], 1.2, 30000))) continue
    await pressAction()
    if (!(await until(() => Math.abs(me().y + 48) < 0.5, 25000))) continue
    await gotoPoint([42.4, -48, 40.5], 1.0, 15000) // выйти из кабины
  }
  // груз наверху, бот на −8 (возродился на чекпойнте): экспресс наверх
  if (me().y < -40 && !cargoBelow) {
    if (!(await rideLiftTo0())) continue
    await gotoPoint([40, 0, 41.5], 1.0, 15000) // выйти из кабины
  }
  if (FINALE === 'cyber') {
    if (!deckHas()) {
      if (!(await cyberHeist())) continue
      mark = lostCount()
      decDone = false
      // наверх (лифт); смерть по дороге = lost
      if (!(await rideLiftTo0())) continue
      await gotoPoint([40, 0, 41.5], 1.0, 15000) // выйти из кабины
      if (!deckHas()) continue
    }
    if (!decDone) {
      if (!(await decryptUpstairs(b2))) continue
      decDone = true
    }
  } else {
    if (!(await takeTape(attempt))) continue
    // с грузом — на лифте, как игрок; пешком через восемь этажей под погоней
    // бот не выносит
    if (!(await rideLiftTo0())) continue
  }
  // погиб по дороге: кассета внизу / веса стёрты — за ними снова. Для
  // кассеты смотрим ПОСЛЕДНЕЕ событие: «упала, но потом поднята» — не потеря
  // (проверка «ронялась хоть раз» после любого «уронил — поднял» навсегда
  // считала груз потерянным, и носитель не шёл в зону).
  const heistSt = state.msgs.slice(b2).filter((m) => m.t === 'coop' && m.ev === 'heist' && (m.st === 'tape_taken' || m.st === 'tape_dropped')).map((m) => m.st)
  const lost = FINALE === 'tape'
    ? heistSt.at(-1) === 'tape_dropped'
    : !deckHas()
  // поле safe в строке игрока — флаг «несёт кассету»: для кассеты он обязателен
  const safeNow = me()?.safe
  if (lost || (FINALE === 'tape' && safeNow !== true)) {
    console.log(`finale: груз потерян — lost=${lost} safe=${safeNow} heist=[${state.msgs.slice(b2).filter((m) => m.t === 'coop' && m.ev === 'heist').map((m) => m.st).join(',')}] pos=${[me()?.x, me()?.y, me()?.z].map((v) => v === undefined ? '?' : +v.toFixed(1))}]`)
    continue
  }
  console.log(`finale: с весами, в зону (${FINALE}) pos=${[me().x, me().y, me().z].map((v) => +v.toFixed(1))}`)
  // зона эвакуации — северо-западный угол улицы (§18.11): идём только по
  // улице, с явными точками — иначе маршрут срезает через здание к закрытым
  // входам s/n. Из здания (вышли из лифта в холл 0-го) — через западную
  // дверь; от радио на восточной улице — вдоль северной улицы
  const b = map.building
  if (Math.abs(me().y) < 1 && b[0] < me().x && me().x < b[2] && b[1] < me().z && me().z < b[3]) {
    if (!(await exitViaWest())) continue
  }
  const street = me().x > b[2] ? [[40, 0, 14], [14, 0, 14], [8, 0, 8]] : me().z > b[3] ? [[14, 0, 67.5], [14, 0, 30], [8, 0, 16], [8, 0, 8]] : [[8, 0, 16], [8, 0, 8]]
  let arrived = true
  for (const wp of street) {
    if (!(await gotoPoint(wp, wp[0] === 8 && wp[2] === 8 ? 2.0 : 1.5, 200000))) { arrived = false; break }
  }
  if (!arrived) continue
  await until(() => state.msgs.slice(b2).some((m) => m.t === 'coop' && m.ev === 'heist' && m.st === 'channel'), 3000)
  check('канал эвакуации открылся в зоне', state.msgs.slice(b2).some((m) => m.t === 'coop' && m.ev === 'heist' && m.st === 'channel'))
  extracted = await until(() => state.msgs.slice(b2).some((m) => m.t === 'matchend' && m.reason === 'weights'), 15000)
}
console.log(`finale: класс=${CLS} дорога=${FINALE} смертей за финал=${state.deaths - deathsBeforeFinale}`)
check('веса вынесены: matchend winner:0 reason:"weights"', extracted, `deaths=${state.deaths} класс=${CLS} дорога=${FINALE}`)

if (mate) {
  check('кооп вдвоём: волна под двух игроков (2+ дроида) приходила', state.msgs.some((m) => m.t === 'coop' && m.ev === 'wave' && m.left >= 2))
  check('кооп вдвоём: напарник дошёл до −8', mate.minY < -47, `minY=${mate.minY} смертей напарника=${mate.deaths}`)
}
check('счёт: [дроиды, потери]', Array.isArray(state.snap.scores) && state.snap.coop.kills === state.snap.scores[0] && state.snap.coop.losses === state.snap.scores[1], `scores=${JSON.stringify(state.snap.scores)}`)

stop()
firing = false
clearInterval(pump)
ws.close()
if (mate) mate.ws.close()
const mateNote = mate ? `, напарник ${MATE_CLS}: смертей ${mate.deaths}` : ', соло'
console.log(failures === 0 ? `\nE2E КООП: ВСЁ ПРОЙДЕНО — ${CLS}/${FINALE} (смертей: ${state.deaths}${mateNote})` : `\nE2E КООП: ПРОВАЛОВ — ${failures} ${CLS}/${FINALE} (смертей: ${state.deaths}${mateNote})`)
process.exit(failures === 0 ? 0 : 1)
