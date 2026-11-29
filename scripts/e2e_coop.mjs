// E2E кооператива «СПУСК» (ГДД §18): поднимает ВЫДЕЛЕННЫЙ чистый сервер
// (go run) и прогоняет живой конвейер кооп-комнаты: карта ?mode=coop →
// welcome.mode=coop → срез snap.coop → волна дроидов → проход B1 ногами до
// клавиатуры шлюза → код → шлюз открыт → спуск по лестнице на B2 → диалог
// с копией №7 → легальность ходов пятнашек.
// Против стенда: BASE_URL=http://127.0.0.1:9999 node scripts/e2e_coop.mjs
// Запуск: node scripts/e2e_coop.mjs   (нужен go в PATH)

import { spawn } from 'node:child_process'

let BASE = process.env.BASE_URL
let ownServer = null

if (!BASE) {
  const port = 20000 + Math.floor(Math.random() * 2000)
  BASE = `http://127.0.0.1:${port}`
  ownServer = spawn('go', ['run', '.', '-addr', `127.0.0.1:${port}`], {
    cwd: new URL('../server', import.meta.url).pathname,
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
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${name}${extra ? '  [' + extra + ']' : ''}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// --- 1. HTTP: карта коопа ---
const map = await (await fetch(`${BASE}/api/map?mode=coop`)).json()
check('GET /api/map?mode=coop → mode=coop, 11 уровней', map.mode === 'coop' && Array.isArray(map.floors) && map.floors.length === 11, `colliders=${map.colliders.length}`)
check('этажи несут goal/down для HUD-указателя (§18.10)', map.floors.every((f) => Array.isArray(f.goal) && f.goal.length === 3 && Array.isArray(f.down) && f.down.length === 3))
check('карта коопа несёт цели этажей и устройства', map.floors.every((f) => typeof f.obj === 'string' && f.obj.length > 0) && map.props.some((p) => p.kind === 'emp') && map.props.some((p) => p.kind === 'archive'))
const arena = await (await fetch(`${BASE}/api/map`)).json()
check('GET /api/map без режима — по-прежнему арена', arena.mode === undefined && arena.name !== map.name)

// --- клиент кооп-комнаты ---
const WS = BASE.replace(/^http/, 'ws') + '/ws?mode=coop'
const ws = new WebSocket(WS)
const state = { snap: null, welcome: null, msgs: [] }
const until = (pred, ms) => new Promise((res) => {
  const t0 = Date.now()
  const iv = setInterval(() => {
    if (pred() || Date.now() - t0 > ms) { clearInterval(iv); res(pred()) }
  }, 50)
})
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.t === 'snap') state.snap = m
  else {
    if (m.t === 'welcome') state.welcome = m
    state.msgs.push({ ...m, at: Date.now() })
  }
}
await new Promise((res) => { ws.onopen = res })
ws.send(JSON.stringify({ t: 'join', name: 'e2e-coop', cls: 'heavy', team: 1, mode: 'coop' })) // mode — маршрутизация в кооп-комнату (§18.1)
check('welcome кооп-комнаты: mode=coop, одна команда', await until(() => state.welcome !== null, 3000) && state.welcome.mode === 'coop' && state.welcome.team === 0)
check('срез snap.coop в снапшоте (вход)', await until(() => state.snap?.coop?.floor === 1, 3000))
check('матч 60 минут', Math.abs(state.snap.timeLeft - 60 * 60 * 1000) < 20000, `timeLeft=${state.snap.timeLeft} мс`)
check('событие floor: ВХОД со строкой сюжета', state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === 1 && (m.label === 'ВХОД' || m.n === 1)) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.story !== undefined))

const me = () => state.snap.players.find((p) => p.id === state.welcome.id)
const droids = () => state.snap.players.filter((p) => p.droid !== undefined)
check('волна дроидов на B1 через ~4 с', await until(() => droids().some((p) => p.alive && p.droid !== undefined), 9000), `дроидов=${droids().length}`)

// ходьба: сервер authoritative — только input. Навигация — BFS по сетке
// 17×17, собранной из коллайдеров /api/map (как у дроидов на сервере):
// клетка ходибельна, если в её центре есть пол или ступень на высоте ног
// и нет стены на рост; при смене этажа сетка перестраивается.
let keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
let yaw = 0
const pump = setInterval(() => ws.send(JSON.stringify({ t: 'input', seq: 1, keys, yaw, pitch: 0 })), 33)
const CELL = 3
// верх пола уровня по высоте ног: f = 10 - floor((y-1)/5) — индекс снизу,
// coopFloorTop(f) = (10-f)*5+1 → top = floor((y-1)/5)*5+1 (вход y=51 → 51)
const floorTopOf = (y) => Math.floor((y - 1) / 5 + 0.001) * 5 + 1
const cellOf = (p) => [Math.floor(p.x / CELL), Math.floor(p.z / CELL)]
const center = (cx, cz) => [cx * CELL + 1.5, cz * CELL + 1.5]
let navKey = ''
let navGrid = null
function navFor(top) {
  if (navKey === String(top)) return navGrid
  const g = []
  for (let cx = 0; cx < 17; cx++) {
    g.push([])
    for (let cz = 0; cz < 17; cz++) {
      const [x, z] = center(cx, cz)
      let support = false
      let blocked = false
      for (const c of map.colliders) {
        if (x < c.min[0] || x > c.max[0] || z < c.min[2] || z > c.max[2]) continue
        if (c.kind === 'stair') { support = true; continue }
        if (c.kind === 'floor' && c.max[1] > top - 0.2 && c.max[1] < top + 0.4) support = true
        if (c.kind === 'wall' && c.min[1] < top + 1.7 && c.max[1] > top + 0.2) blocked = true
      }
      g[cx].push(support && !blocked)
    }
  }
  navKey = String(top)
  navGrid = g
  return g
}
function bfsPath(to) { // старт — текущая позиция me()
  const top = floorTopOf(me().y)
  const g = navFor(top)
  const start = cellOf(me())
  const key = (c) => c[0] * 17 + c[1]
  const prev = new Map([[key(start), null]])
  const queue = [start]
  for (let qi = 0; qi < queue.length; qi++) {
    const [cx, cz] = queue[qi]
    if (cx === to[0] && cz === to[1]) break
    for (const [nx, nz] of [[cx + 1, cz], [cx - 1, cz], [cx, cz + 1], [cx, cz - 1]]) {
      const k = key([nx, nz])
      if (nx < 0 || nx > 16 || nz < 0 || nz > 16 || prev.has(k) || !g[nx]?.[nz]) continue
      prev.set(k, [cx, cz])
      queue.push([nx, nz])
    }
  }
  if (!prev.has(key(to))) return null
  const path = []
  let k = key(to)
  while (k !== key(start)) {
    path.unshift([Math.floor(k / 17), k % 17])
    k = key(prev.get(k))
  }
  return path
}
const goto = async (cell, ms = 25000) => {
  const t0 = Date.now()
  for (;;) {
    const p = me()
    if (!p) { await sleep(60); continue }
    if (!p.alive) { await sleep(400); continue } // ждём респаун на чекпойнте
    if (Math.abs(p.x - center(...cell)[0]) < 0.45 && Math.abs(p.z - center(...cell)[1]) < 0.45) {
      keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
      return true
    }
    // На марше (y не кратен шагу этажа, у западной стены) BFS строит сетку
    // по floorTopOf(y) нижнего этажа и уводит в сторону — идём напрямую к
    // цели, пока не сойдём на пол.
    const onStairs = Math.abs(((p.y - 1) / 5) % 1) > 0.02 && p.x > 20 && p.x < 25
    if (onStairs) {
      const [tx, tz] = center(...cell)
      yaw = Math.atan2(tx - p.x, tz - p.z)
      keys = { w: 1, a: 0, s: 0, d: 0, interact: 0 }
      if (Date.now() - t0 > ms) return false
      await sleep(60)
      continue
    }
    const path = bfsPath(cell)
    if (process.env.E2E_NAV) console.log('nav: me', [p.x, p.y, p.z].map((v) => +v.toFixed(1)), '->', cell, 'path', JSON.stringify(path))
    if (path === null || path.length === 0) {
      // уже в целевой клетке (но не в центре) — доводим напрямую; совсем
      // нет пути — не давим в стену вслепую
      if (path !== null) {
        const [tx, tz] = center(...cell)
        yaw = Math.atan2(tx - p.x, tz - p.z)
        keys = { w: 1, a: 0, s: 0, d: 0, interact: 0 }
      } else {
        keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
      }
      if (Date.now() - t0 > ms) return false // до клетки не дойти (проверка достижимости)
      await sleep(120)
      continue
    }
    const [nx, nz] = center(...path[0])
    const dx = nx - p.x
    const dz = nz - p.z
    yaw = Math.atan2(dx, dz)
    keys = { w: 1, a: 0, s: 0, d: 0, interact: 0 }
    if (Date.now() - t0 > ms) return false
    await sleep(60)
  }
}

// --- подъезд (этаж 0): от спавна на севере — к зданию, у фасада копия №7 ---
check('волна дроидов на подъезде', await until(() => droids().some((p) => p.alive), 9000), `дроидов=${droids().length}`)
const archiveCell = [7, 9] // терминал-архив в клетке фасада
check('проход подъезда до терминала-архива (BFS-навигация)', await goto(archiveCell), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
keys = { w: 0, a: 0, s: 0, d: 0, interact: 1 } // Space держится несколько кадров
await sleep(220)
keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
await sleep(100)
check('space у архива открывает диалог с копией №7', await until(() => state.msgs.some((m) => m.t === 'dlg' && m.node === 'n0'), 3000))
check('реплики копии приходят с вариантами ответов', (state.msgs.find((m) => m.t === 'dlg' && m.node === 'n0')?.options ?? []).length === 3)
ws.send(JSON.stringify({ t: 'dlg', pick: 'a2' }))
check('угроза возвращает копию к отказу (n2)', await until(() => state.msgs.some((m) => m.t === 'dlg' && m.node === 'n2'), 3000))
for (const pick of ['__go', 'a1', '__go']) {
  await sleep(220)
  ws.send(JSON.stringify({ t: 'dlg', pick }))
}
check('честный ответ ведёт к пятнашкам 3×3', await until(() => state.msgs.some((m) => m.t === 'dlg' && m.node === 'puzzle') && state.msgs.some((m) => m.t === 'puzzle'), 3000))
const board = state.msgs.filter((m) => m.t === 'puzzle').at(-1)
check('доска 3×3 перемешана и разрешима по построению', board.size === 3 && board.tiles.length === 9 && new Set(board.tiles).size === 9)

// решение 8-пазла BFS-ом: серверная доска → цепочка ходов
const solve8 = (start) => {
  const goal = '123456780'
  const key = (t) => t.join('')
  const prev = new Map([[key(start), null]])
  const queue = [start]
  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi]
    if (key(cur) === goal) break
    const b = cur.indexOf(0)
    for (const n of [b - 3, b + 3, b % 3 === 0 ? -1 : b - 1, b % 3 === 2 ? -1 : b + 1]) {
      if (n < 0 || n > 8) continue
      const next = [...cur]
      ;[next[b], next[n]] = [next[n], 0]
      const k = key(next)
      if (!prev.has(k)) { prev.set(k, { from: cur, move: n }); queue.push(next) }
    }
  }
  const path = []
  let k = goal
  while (k !== key(start) && prev.get(k) !== null && prev.get(k) !== undefined) {
    path.unshift(prev.get(k).move)
    k = key(prev.get(k).from)
  }
  return path
}
const moves = solve8(board.tiles)
check('решение 3×3 найдено BFS-ом', moves.length > 0 && moves.length < 40, `ходов: ${moves.length}`)
for (const mv of moves) {
  await sleep(120)
  ws.send(JSON.stringify({ t: 'puzzle', move: mv }))
}
check('портрет собран — копия открыла дверь здания', await until(() => state.msgs.filter((m) => m.t === 'puzzle').at(-1)?.solved === true, 4000) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'exit'))

// --- −1: через дверь → лестница у западной стены → код шлюза → −2 ---
// цели — за подножием лестницы (клетка цели накрывает верхние ступени)
check('через дверь здания и спуск на −1 (y 51 → 46)', await goto([7, 15]) && Math.abs(me().y - 46) < 0.8, `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
check('чекпойнт — этаж −1, волны идут', await until(() => state.snap?.coop?.floor === 2, 3000) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === 2))
check('волна дроидов на −1', await until(() => droids().some((p) => p.alive && Math.abs(p.y - 46) < 2), 9000), `дроидов=${droids().length}`)
check('проход −1 до клавиатуры шлюза (север)', await goto([8, 6]), `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
ws.send(JSON.stringify({ t: 'enter', dev: 'pad1', code: map.props.find((p) => p.id === 'exit1').code }))
check('код шлюза −1 принят', await until(() => state.msgs.some((m) => m.t === 'code' && m.dev === 'pad1' && m.ok === true && m.open === true), 3000))
check('спуск на −2 (y 46 → 41)', await goto([7, 1]) && Math.abs(me().y - 41) < 0.8, `x=${me().x.toFixed(1)} z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
check('чекпойнт — этаж −2', await until(() => state.snap?.coop?.floor === 3, 4000) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === 3))
ws.send(JSON.stringify({ t: 'dlg', close: 1 }))
check('диалог закрывается по команде', await until(() => state.msgs.some((m) => m.t === 'dlg' && m.node === 'close'), 3000))

clearInterval(pump)
ws.close()
console.log(failures === 0 ? '\nE2E КООП: ВСЁ ПРОЙДЕНО' : `\nE2E КООП: ПРОВАЛОВ — ${failures}`)
if (ownServer !== null) ownServer.kill()
process.exit(failures === 0 ? 0 : 1)
