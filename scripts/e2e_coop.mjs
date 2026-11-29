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
check('GET /api/map?mode=coop → mode=coop, 10 этажей', map.mode === 'coop' && Array.isArray(map.floors) && map.floors.length === 10, `colliders=${map.colliders.length}`)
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
ws.send(JSON.stringify({ t: 'join', name: 'e2e-coop', cls: 'heavy', team: 1 })) // 200 HP: дроиды не роняют проверку
check('welcome несёт mode=coop и одну команду', await until(() => state.welcome !== null, 3000) && state.welcome.mode === 'coop' && state.welcome.team === 0)
check('срез snap.coop в снапшоте (этаж 1)', await until(() => state.snap?.coop?.floor === 1, 3000))
check('матч 60 минут', Math.abs(state.snap.timeLeft - 60 * 60 * 1000) < 20000, `timeLeft=${state.snap.timeLeft} мс`)
check('событие floor при входе', state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === 1))

const me = () => state.snap.players.find((p) => p.id === state.welcome.id)
const droids = () => state.snap.players.filter((p) => p.droid !== undefined)
check('волна дроидов на B1 через ~4 с', await until(() => droids().some((p) => p.alive && p.droid !== undefined), 9000), `дроидов=${droids().length}`)

// ходьба: сервер authoritative — только input. Центр коридора x=25.5.
let keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
let yaw = 0
const pump = setInterval(() => ws.send(JSON.stringify({ t: 'input', seq: 1, keys, yaw, pitch: 0 })), 33)
const walkTo = async (targetZ, dir, ms, targetX = 25.5) => {
  // сначала нужная линия по X (strafe), затем вперёд до целевого Z
  const t0 = Date.now()
  for (;;) {
    const p = me()
    if (!p) { await sleep(50); continue }
    const dx = targetX - p.x
    if (Math.abs(dx) > 0.35 && Math.abs(p.z - targetZ) > 1) {
      yaw = 0
      keys = { w: 0, a: dx < 0 ? 1 : 0, s: 0, d: dx > 0 ? 1 : 0, interact: 0 }
    } else {
      yaw = dir > 0 ? 0 : Math.PI
      const there = dir > 0 ? p.z >= targetZ : p.z <= targetZ
      keys = there ? { w: 0, a: 0, s: 0, d: 0, interact: 0 } : { w: 1, a: 0, s: 0, d: 0, interact: 0 }
      if (there) return true
    }
    if (Date.now() - t0 > ms) return false
    await sleep(50)
  }
}
check('проход B1 ногами: от спавна до клавиатуры шлюза', await walkTo(30.6, +1, 15000), `z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
ws.send(JSON.stringify({ t: 'enter', dev: 'pad0', code: map.props.find((p) => p.id === 'exit0').code }))
check('код шлюза B1 принят, створка открыта', await until(() => state.msgs.some((m) => m.t === 'code' && m.dev === 'pad0' && m.ok === true && m.open === true), 3000))
check('событие exit и snap.coop.exit', await until(() => state.snap?.coop?.exit === true, 3000) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'exit'))

// спуск: за дверью лестница у западной стены тамбура — сойти на неё и вниз
check('спуск по лестнице на B2 (y 46 → 41)', await (async () => {
  const inside = await walkTo(34.4, +1, 5000, 25.5) // через дверь в тамбур
  const toStairs = inside && (await walkTo(34.8, +1, 4000, 22.5)) // шаг влево на верхнюю ступень
  const down = toStairs && (await walkTo(43.5, +1, 9000, 22.5))
  await sleep(600)
  return down && Math.abs(me().y - 41.5) < 0.6
})(), `z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
check('чекпойнт команды сместился на этаж 2', await until(() => state.snap?.coop?.floor === 2, 3000) && state.msgs.some((m) => m.t === 'coop' && m.ev === 'floor' && m.n === 2))
check('волна дроидов на B2', await until(() => droids().some((p) => p.alive && Math.abs(p.y - 41) < 2), 9000), `дроидов=${droids().length}`)

// внизу — шаг в широкий коридор тамбура и по нему прямо через проход в зал
// к терминалу-архиву (архив в клетке (7,7) левее коридора)
check('коридор тамбура и зал B2 до терминала-архива', await walkTo(22.6, -1, 15000, 25.5), `z=${me().z.toFixed(1)} y=${me().y.toFixed(1)}`)
// архив стоит в соседней клетке левее коридора (x 22.5): подойти боком.
// strafe считается от взгляда: при yaw=π клавиша «a» ведёт вправо.
yaw = 0
for (let i = 0; i < 40 && me().x > 24.1; i++) {
  keys = { w: 0, a: 1, s: 0, d: 0, interact: 0 }
  await sleep(60)
}
keys = { w: 0, a: 0, s: 0, d: 0, interact: 0 }
await sleep(100)
console.log(`   у архива: x=${me().x.toFixed(2)} z=${me().z.toFixed(2)} y=${me().y.toFixed(1)} hp=${me().hp} alive=${me().alive}`)
// Space держится несколько кадров (как у реального клиента): сервер видит
// rising edge interact в своём тике
keys = { w: 0, a: 0, s: 0, d: 0, interact: 1 }
await sleep(200)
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
check('честный ответ ведёт к пятнашкам', await until(() => state.msgs.some((m) => m.t === 'dlg' && m.node === 'puzzle') && state.msgs.some((m) => m.t === 'puzzle'), 3000))
const board = state.msgs.filter((m) => m.t === 'puzzle').at(-1)
const blank = board.tiles.indexOf(0)
check('доска перемешана и разрешима по построению', new Set(board.tiles).size === 16 && board.tiles.join() !== Array.from({ length: 16 }, (_, i) => (i + 1) % 16).join())
// легальный ход: тайл над пустой клеткой; нелегальный: сама пустая клетка
const legal = blank >= 4 ? blank - 4 : blank + 4
await sleep(150)
ws.send(JSON.stringify({ t: 'puzzle', move: legal }))
check('легальный ход сдвигает тайл и считает ходы', await until(() => state.msgs.some((m) => m.t === 'puzzle' && m.moves === 1 && m.tiles[blank] !== 0), 3000))
await sleep(150)
ws.send(JSON.stringify({ t: 'puzzle', move: state.msgs.filter((m) => m.t === 'puzzle').at(-1).tiles.indexOf(0) }))
await sleep(400)
check('нелегальный ход не меняет число ходов', state.msgs.filter((m) => m.t === 'puzzle').at(-1).moves === 1)
ws.send(JSON.stringify({ t: 'dlg', close: 1 }))
check('диалог закрывается по команде', await until(() => state.msgs.some((m) => m.t === 'dlg' && m.node === 'close'), 3000))

clearInterval(pump)
ws.close()
console.log(failures === 0 ? '\nE2E КООП: ВСЁ ПРОЙДЕНО' : `\nE2E КООП: ПРОВАЛОВ — ${failures}`)
if (ownServer !== null) ownServer.kill()
process.exit(failures === 0 ? 0 : 1)
