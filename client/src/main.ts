// HackStrike client — M1 FPS core.
//
// main.ts is glue only: net.ts feeds parsed messages in, the frame loop
// interpolates snapshots ~100 ms in the past (no client prediction, GDD §9.1)
// and drives camera / remote players / auto-fire / HUD / minimap. The server
// is the single source of truth for positions, HP, damage and score.

import { Engine } from '@babylonjs/core/Engines/engine'
import { Vector3 } from '@babylonjs/core/Maths/math.vector'
import type { FreeCamera } from '@babylonjs/core/Cameras/freeCamera'

import { GAME_MODE, GameSocket } from './net'
import type { Cls, CoopSnap, GameMode, ServerMessage, SnapPlayer } from './net'
import { startUpdateWatch } from './updatewatch'
import { createScene } from './scene'
import { fetchMap, MapWorld } from './map'
import {
  EYE_HEIGHT,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  PlayerViews,
  SnapshotBuffer,
} from './players'
import { Controls } from './controls'
import { AutoFire, Effects, Scope, type TargetBox } from './combat'
import { EXTRACT_LORE, Hud } from './hud'
import { Minimap } from './minimap'
import type { MiniCyberDev, MiniMark } from './minimap'
import { PropsView } from './props'
import { CamView } from './camview'
import { HackView } from './hackview'
import { CoopUI, relayRayT } from './coop'
import { CLASS_BY_KEY } from './classes'
import { IS_TOUCH, TouchOverlay, startKeyboardTracker, enterLandscapeFullscreen, exitLandscapeFullscreen, preventPageZoom } from './mobile'
import { setDiag, maybeInstallFromUrl, setDiagSender } from './inputdiag'

// 66 мс (было 100; ×1.5 ревебр owner 2026-11-17, ГДД §15.13): тап-движение
// на мобиле. Серверная lag-compensation синхронизирована — rewindTicks=3.
const RENDER_DELAY_MS = 66
const INPUT_INTERVAL_MS = 1000 / 30
const KILLFEED_ATTRIBUTION_MS = 3000
const SNIPER_FOV_COS = Math.cos((25 * Math.PI) / 180) // конус «в поле зрения» для авто-зума
const SNIPER_ZOOM_RANGE = 35 // дальше — зум не включается (м)

type SnapMsg = Extract<ServerMessage, { t: 'snap' }>
type ShotMsg = Extract<ServerMessage, { t: 'shot' }>
type DeathMsg = Extract<ServerMessage, { t: 'death' }>
type EnvKillMsg = Extract<ServerMessage, { t: 'envkill' }>
type EndMsg = Extract<ServerMessage, { t: 'matchend' }>
type JackinMsg = Extract<ServerMessage, { t: 'jackin' }>

const canvas = document.getElementById('renderCanvas') as HTMLCanvasElement
// preserveDrawingBuffer — чтобы canvas можно было снимать в картинку
// (скриншот meatview для invite-заставки, §15.5).
const engine = new Engine(canvas, true, { preserveDrawingBuffer: true })
const { scene, camera } = createScene(engine)
// §13.7 живой вид камер: вторая камера в той же сцене — V подменяет картинку.
const camView = new CamView(scene)

const hud = new Hud()
const controls = new Controls(canvas)
// ?inputdiag=1 — счётчики клавиш/мыши/pointer-lock на экране (ГДД §15.40):
// удалённая диагностика «мышь и WASD одновременно» на чужих машинах.
// Второй вход — серверный флаг по нику (welcome.diag / {"t":"diag"} ниже).
maybeInstallFromUrl()

// Touch-оверлей meatview (ГДД §15.1) — только при детекте пальца: крестина
// движения слева, круг прицела справа, ДЕЙСТВИЕ=Space. --kb для деки (§15.2).
let touch: TouchOverlay | null = null
// FPS-чип вместо debug-панели на тапе (ГДД §15.9): #debug скрыт CSS, а лёгкая
// телеметрия кадра остаётся. Пишется раз в секунду — дешевле каждого кадра.
const fpsChip = IS_TOUCH ? document.getElementById('fpsChip') : null
let lastFpsAt = 0
if (IS_TOUCH) {
  document.body.classList.add('touch')
  startKeyboardTracker()
  touch = new TouchOverlay(controls)
  touch.onCam = () => camToggle() // §13.7: КАМЕРЫ = V (открыть/следующая)
}
// §15.37: браузерный pinch/двойной тап страницы глушим всегда (на Chrome no-op)
preventPageZoom()
const views = new PlayerViews(scene)
const buffer = new SnapshotBuffer()
const autofire = new AutoFire()
const scope = new Scope(camera.fov, camera)
const effects = new Effects(scene)

let world: MapWorld | null = null
let minimap: Minimap | null = null
let propsView: PropsView | null = null
// §12.1 «дорогой вход»: последний jackprog (2 Гц); at — штамп свежести,
// протухает без апдейта (сервер молчит при отмене канала).
let jackChannel: { dev: string; s: number; at: number } | null = null
// Не-хакер жмёт «действие» у устройства: красная вспышка тултипа до этого штампа
let jackErrorUntil = 0
let prevInteractUi = 0
// §16.7: клавиатура d3 — оверлей ввода кода (space у запертой двери).
let codePad: { dev: string; kp: string; wrap: HTMLElement; status: HTMLElement; timer: HTMLElement; showResult: (ok: boolean, match?: number, open?: boolean) => void } | null = null
// закрытие пада извне (джек-ин/смерть/конец матча): локальная close()
// внутри openCodePad регистрируется сюда — конфликт клавиатуры (§16.7:
// пад держит window-capture keydown и глотает цифры/Enter/Esc деки)
let codePadClose: (() => void) | null = null
function closeCodePad(): void {
  codePadClose?.()
}
let keyLeftMs = -1 // §16.5: последний keyLeft из снапшота
let teamDoorCode: string | null = null // §16.4: код d3, узнанный командой (codes)
let teamSafeCode: string | null = null // §16.6: код сейфа, узнанный командой (codes)

/** Цвет edge-индикаторов по типу объекта (§15.14) — палитра миникарты. */
const NAV_COLOR: Readonly<Record<string, string>> = {
  terminal: '#37ff9b',
  radio: '#ff4dd2',
  switch: '#ffd237',
  door: '#eafff3',
  camera: '#78e6ff',
  gas: '#a8ff60',
  valve: '#5fd7ff',
  keypad: '#ff9f43',
  srv: '#e6f5ff',
  safe: '#5fb4ff',
  physafe: '#ffc837',
  liftbtn: '#f0f4f8',
  base: '#ffffff',
}
let lastSnapAt = 0 // performance.now() последнего снапшота (для локального отсчёта таймеров)

/** §16.7: клавиатура d3 — пад из 10 кнопок (как настоящий кодовый замок).
 *  Под pointer-lock фокус полю ввода не отдашь, поэтому ввод слушает window:
 *  цифры/Backspace/Enter/Esc, пока пад открыт; кнопки кликаются и тапаются.
 *  Ответ сервера `code` рисует ОК/НЕВЕРНО + «N/4 цифр на месте» — подсказка:
 *  N цифр из 4 стоят на СВОИХ местах (Fallout-style). */
function openCodePad(dev: string, kp: string): void {
  if (codePad !== null) return
  const wrap = document.createElement('div')
  wrap.className = 'codepad'
  const title = document.createElement('div')
  title.className = 'codepad-title'
  // двухстрочная шапка (плейтест: «таймера не видно»):
  //   ЗАМОК D3
  //   ДО СМЕНЫ КОДА 01:59
  title.textContent = dev === 'physafe' ? 'СЕЙФ // ВВОД КОДА' : `ЗАМОК ${dev.toUpperCase()}`
  const timer = document.createElement('div')
  timer.className = 'codepad-timer'
  title.append(timer)
  const x = document.createElement('button')
  x.className = 'codepad-x'
  x.textContent = '×'
  x.addEventListener('click', () => close())
  const disp = document.createElement('div')
  disp.className = 'codepad-display'
  const status = document.createElement('div')
  status.className = 'codepad-status'
  status.textContent = 'ЦИФРЫ ИЛИ КЛИК · ENTER — ВВОД · ESC — ЗАКРЫТЬ'
  const grid = document.createElement('div')
  grid.className = 'codepad-grid'
  let digits = ''
  const draw = (): void => {
    const t = digits.padEnd(4, '·')
    disp.textContent = `${t[0]} ${t[1]} ${t[2]} ${t[3]}`
  }
  const close = (): void => {
    window.removeEventListener('keydown', onKey, true)
    wrap.remove()
    codePad = null
    codePadClose = null
    // вернуть пиксельный захват мыши — пад был модальным окном над игрой
    canvas.requestPointerLock?.()
  }
  // под pointer-lock Esc выходит из захвата и до страницы не доходит —
  // отпускаем lock на время пада, чтобы Esc/×/клики работали честно
  document.exitPointerLock?.()
  const submit = (): void => {
    if (digits.length !== 4) {
      status.textContent = 'НУЖНО 4 ЦИФРЫ'
      status.className = 'codepad-status bad'
      return
    }
    sock.send({ t: 'enter', dev: kp, code: digits } as never)
    digits = ''
    draw()
    status.textContent = 'ПРОВЕРКА…'
    status.className = 'codepad-status'
    // сторожевой таймаут: ответ потерялся — не вешаем панель навсегда
    window.setTimeout(() => {
      if (codePad !== null && codePad.dev === dev && status.textContent === 'ПРОВЕРКА…') {
        status.textContent = 'НЕТ ОТВЕТА — ПОВТОРИ'
        status.className = 'codepad-status bad'
      }
    }, 4000)
  }
  const press = (k: string): void => {
    if (k === 'ВЗЯТЬ') {
      // §16.6: PAD-кнопка взятия (space занят открытием пада, когда команда
      // знает код сейфа); сервер меряет дистанцию сам
      sock.send({ t: 'takesafe' })
      close()
      return
    }
    if (k === 'C') {
      digits = ''
      draw()
      status.textContent = 'СБРОС'
      status.className = 'codepad-status'
      return
    }
    if (k === '⌫') {
      digits = digits.slice(0, -1)
      draw()
      return
    }
    if (k === 'ОТКРЫТЬ') {
      submit()
      return
    }
    if (digits.length >= 4) return
    digits += k
    draw()
    if (digits.length === 4) submit() // как у настоящего замка: 4-я цифра = ввод
  }
  const onKey = (e: KeyboardEvent): void => {
    if (codePad === null) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    const k = /^\d$/.test(e.key) ? e.key : e.key === 'Backspace' ? '⌫' : e.key === 'Enter' ? 'ОТКРЫТЬ' : e.key === 'Delete' ? 'C' : null
    if (k === null) return
    e.preventDefault()
    e.stopPropagation() // цифры не уходят в хоткеи деки/игру
    if (digits.length === 5) digits = digits.slice(0, 4) // защита от гонки submit
    press(k)
  }
  for (const k of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫', 'ОТКРЫТЬ']) {
    const b = document.createElement('button')
    b.className = 'codepad-key' + (k === 'ОТКРЫТЬ' ? ' ok' : k === 'C' || k === '⌫' ? ' clr' : '')
    b.textContent = k
    b.addEventListener('click', () => press(k))
    grid.append(b)
  }
  if (dev === 'physafe') {
    // §16.6: у сейфа обе стратегии в одном паде — ввод кода (вскрытие на
    // месте) или забрать и нести на базу
    const take = document.createElement('button')
    take.className = 'codepad-key wide'
    take.textContent = 'ВЗЯТЬ'
    take.addEventListener('click', () => press('ВЗЯТЬ'))
    grid.append(take)
  }
  const head = document.createElement('div')
  head.className = 'codepad-head'
  head.append(title, x)
  wrap.append(head, disp, grid, status)
  document.body.append(wrap)
  draw()
  window.addEventListener('keydown', onKey, true)
  codePadClose = close
  codePad = {
    dev,
    kp,
    wrap,
    status,
    timer,
    showResult: (ok, match, open) => {
      if (ok) {
        if (dev === 'physafe') {
          // §16.6: верный код сейфа — канал «вскрываем 3 с» стартовал
          status.textContent = 'ПРАВИЛЬНО — ВСКРЫВАЕМ, СТОЙ НА МЕСТЕ'
          status.className = 'codepad-status ok'
        } else {
          // §16.7 (плейтест): код-ТОГГЛ — повторный ввод ЗАКРЫВАЕТ и запирает
          // дверь. «ОТКРЫТО» только когда створка реально открылась, иначе
          // «ПРАВИЛЬНО» (сервер шлёт итоговое open; старый сервер — без поля).
          status.textContent = open === false ? 'ПРАВИЛЬНО — ДВЕРЬ ЗАКРЫТА И ЗАПЕРТА' : 'ОТКРЫТО ✓'
        }
        status.className = 'codepad-status ok'
        window.setTimeout(() => {
          if (codePad !== null && codePad.dev === dev) close()
        }, 900)
      } else {
        status.textContent = `НЕВЕРНО — ${match ?? 0}/4 ЦИФР НА МЕСТЕ`
        status.className = 'codepad-status bad'
        digits = ''
        draw()
      }
    },
  }
}

let myId: number | null = null
let myTeam = -1
let myCls: Cls = 'assault'
let playing = false // welcome received (join accepted)
let matchOver = false
let lastTimeLeft = Number.POSITIVE_INFINITY

let latestMeta = new Map<number, SnapPlayer>()
// §17.2 vision: враги под союзными камерами — точка живёт 3 с после кадра.
const camSpotted = new Map<number, { x: number; z: number; at: number }>()
// §17.1 пеленг: шеврон на стрелка, живёт 1.5 с; бледнеет с дистанцией.
const shotReports: { x: number; z: number; yaw: number; at: number; d: number }[] = []
/** Устройства, раскрытые МОИМ portscan'ом (M3 §13.8: кибер-слой миникарты;
 *  персистентны между джек-инами, как devices в hackview — ГДД §12.1). */
let scanDevs = new Map<string, MiniCyberDev>()
let cyberMapOn = true // кибер-слой миникарты: по умолчанию ВКЛ у хакера (§13.8)
const prevAlive = new Map<number, boolean>()
const lastHits = new Map<number, { by: number; at: number }>()
const debugShots: ShotMsg[] = [] // ring buffer behind window.__hs for e2e probes
let lastMyHp = -1
/** Смерть от среды (M4 §14.3): envkill(broadcast) рисует киллфид «ЛОВУШКА» и
 *  ставит штамп на жертву — последующий alive→dead переход снапа того же id
 *  молча подавляется (иначе дубль/`???`). */
const envKillAt = new Map<number, number>()

let myWasAlive = false // кооп: момент (ре)спауна — повернуть лицом к цели
let latestCoop: CoopSnap | null = null // кооп: последний срез режима (§18.10) — цель HUD-указателя

function resetSession(): void {
  closeCodePad() // обрыв сокета (не F5-перезагрузка): пад не должен выжить
  coopUI.closeAll() // кооп: интро/диалог/пятнашки не переживают обрыв
  playing = false
  myId = null
  envKillAt.clear()
  lastMyHp = -1
  buffer.clear()
  views.clear()
  latestMeta = new Map()
  latestCoop = null
  scanDevs = new Map()
  prevAlive.clear()
  lastHits.clear()
  matchOver = false
  myWasAlive = false
  hud.setWeapon(null)
  autofire.reset()
  scope.reset()
  hackviewOff(false)
  hackview.setMyId(null)
  hud.hideEnd()
  hud.hideDeath()
  hud.crosshairLocked(false)
  hud.scope(false)
  hud.jackinHint(null)
  // Бар канала «вскрываем сейф» и плашка ноши — message-driven, без обрыва
  // сокета они не скрываются: после реконнекта висели над новым раундом
  // (плейтест 2026-11-29).
  hud.hideChannel()
  hud.setCarry(false)
  exitLandscapeFullscreen() // возврат в лобби — снимаем принудительный ландшафт/fullscreen (§15.4)
}

function handleShot(msg: ShotMsg): void {
  const to = new Vector3(...msg.to)
  if (msg.by === myId) {
    // Own tracer starts at the bottom of the screen (muzzle), not at the eye.
    const fwd = camera.getDirection(Vector3.Forward())
    const right = camera.getDirection(Vector3.Right())
    const muzzle = camera.position
      .add(fwd.scale(0.45))
      .add(right.scale(0.16))
      .add(new Vector3(0, -0.22, 0))
    effects.tracer(muzzle, to, myTeam, true)
  } else {
    const shooter = latestMeta.get(msg.by)
    effects.tracer(new Vector3(...msg.from), to, shooter?.team ?? 0, false)
  }
  if (msg.relay !== undefined && msg.by === myId) {
    // §18.5: попадание в реле — тот же фидбек, что по игроку
    effects.flash(to, 0)
    hud.hitmarker()
  }
  if (msg.hit > 0) {
    const victim = latestMeta.get(msg.hit)
    effects.flash(to, victim?.team ?? 0)
    if (msg.by === myId) hud.hitmarker()
    lastHits.set(msg.hit, { by: msg.by, at: performance.now() })
    if (lastHits.size > 64) {
      const oldest = lastHits.keys().next().value
      if (typeof oldest === 'number') lastHits.delete(oldest)
    }
  }
}

function handleSnap(snap: SnapMsg): void {
  buffer.push(snap)
  latestMeta = new Map(snap.players.map((p): [number, SnapPlayer] => [p.id, p]))
  // M2: живое состояние пропсов (двери/кабели) — всем, толерантно к пустому списку
  if (snap.props.length > 0) {
    propsView?.updateFromSnap(snap.props)
    hackview.updateProps(snap.props)
  }
  // §13.7: LED камерам нужен контекст «свой/чужой» — он живёт в ростере.
  propsView?.setOwnerState(
    myId !== null
      ? (owner) => (owner === myId || latestMeta.get(owner)?.team === myTeam ? 'own' : 'foe')
      : null,
  )
  // Живой вид камер: доступны камеры, захваченные СОЮЗНИКОМ (или мной).
  if (propsView !== null) {
    camView.setCameras(
      propsView.cameraViews(),
      (owner) => owner !== null && myId !== null && (owner === myId || latestMeta.get(owner)?.team === myTeam),
    )
    // §15.35 (ревебр owner): кнопка КАМЕРЫ на тапе светится только когда есть
    // на что смотреть — владение приходит снапшотами, синк на каждый snap.
    touch?.setCamVisible(camView.hasCameras())
  }
  hud.setRoster(snap.players, myId)
  const me = myId !== null ? latestMeta.get(myId) : undefined
  // Самоисцеление десинка (плейтест M2-2): сервер считает нас джекнутыми, а
  // дека не показана — ESC в таком состоянии мёртв (гейт hackview.active),
  // игрок навечно стоял бы у терминала. Шлём jackout сами.
  if (me !== undefined && me.jacked && !hackview.active) {
    console.warn('[hs] desync: server jacked, deck closed — auto jackout')
    sock.sendJackout()
  }
  if (me !== undefined) {
    if (lastMyHp > me.hp) hud.damageFlash()
    lastMyHp = me.hp
  }
  if (me !== undefined) {
    if (me.cls !== myCls) myCls = me.cls // сервер скорректировал класс
    hud.setWeapon(myCls === 'hacker' ? 'ПИСТОЛЕТ' : null)
  }
  if (snap.coop !== undefined) {
    latestCoop = snap.coop
    // Кооп (§18.10): HUD этажа; канал извлечения весов у ядра (§18.8)
    const fname = world?.floors?.find((f) => f.n === snap.coop?.floor)?.name ?? ''
    coopUI.setSnap(snap.coop, fname)
    if (snap.coop.extract > 0) {
      coopChannelOn = true
      hud.setChannel(true, `ИЗВЛЕЧЕНИЕ ВЕСОВ · ${Math.round(snap.coop.extract * 100)}%`, snap.coop.extract)
    } else if (coopChannelOn) {
      coopChannelOn = false
      hud.hideChannel()
    }
  }
  // Кооп (§18.2): на спауне — лицом к цели. Карман прибытия — тупик у
  // стены: чётный этаж (вход, −2, …) — шлюз на юге → взгляд на юг (yaw 0),
  // нечётный — на север (yaw π).
  if (GAME_MODE === 'coop' && me !== undefined && me.alive && !myWasAlive) {
    const f = 10 - Math.floor((me.y - 1) / 5 + 0.001)
    controls.yaw = f % 2 === 0 ? 0 : Math.PI
  }
  myWasAlive = me !== undefined && me.alive
  hud.setCarry(me?.safe === true) // §16.6: ноша PHYSAFE — постоянная плашка
  hud.setVitals(me !== undefined ? me.hp : 0, CLASS_BY_KEY[myCls].hp, CLASS_BY_KEY[myCls].label)
  hud.setScores(snap.scores, snap.timeLeft / 1000) // hud expects seconds, wire has ms
  if (snap.keyLeft !== undefined) keyLeftMs = snap.keyLeft
  lastSnapAt = performance.now()

  // Killfeed from observed alive→dead transitions, attributed to the most
  // recent shot with a hit (raw shot spam at 8-12 shots/s would flood it).
  for (const p of snap.players) {
    const prev = prevAlive.get(p.id)
    if (prev === true && !p.alive) {
      const env = envKillAt.get(p.id)
      if (env !== undefined && performance.now() - env <= KILLFEED_ATTRIBUTION_MS) {
        envKillAt.delete(p.id) // киллфид «ЛОВУШКА» уже выведен по envkill
      } else {
        const hit = lastHits.get(p.id)
        const fresh = hit !== undefined && performance.now() - hit.at <= KILLFEED_ATTRIBUTION_MS
        const killerId = fresh ? hit.by : -1
        const killer = killerId >= 0 ? latestMeta.get(killerId)?.name ?? `player_${killerId}` : '???'
        const killerTeam = killerId >= 0 ? latestMeta.get(killerId)?.team ?? 0 : 0
        hud.killfeed(killer, killerTeam, p.name, p.team)
      }
    }
    prevAlive.set(p.id, p.alive)
  }
  for (const id of [...prevAlive.keys()]) {
    if (!latestMeta.has(id)) prevAlive.delete(id)
  }
  const now = performance.now()
  for (const [id, at] of envKillAt) if (now - at > KILLFEED_ATTRIBUTION_MS) envKillAt.delete(id)

  // Respawn confirmed by the server → drop the death overlay.
  if (me?.alive === true) hud.hideDeath()

  // Timer jumped up → the server restarted the match while the end overlay
  // was showing its 10s countdown.
  if (matchOver && snap.timeLeft > lastTimeLeft + 1) hud.hideEnd()
  lastTimeLeft = snap.timeLeft
}

function handleEnvKill(msg: EnvKillMsg): void {
  // §14.3: broadcast убийства средой. Владелец (trojan) ≠ жертва → обычная
  // строка «ВЛАДЕЛЕЦ ▸ жертва» (сервер уже начислил +1); без владельца →
  // «ЛОВУШКА». Штамп подавляет переходной дубль в handleSnap; оверлей жертве
  // рисует приватный death by:0 (там всегда «ЛОВУШКА» — владелец мог умереть).
  envKillAt.set(msg.victim, performance.now())
  const v = latestMeta.get(msg.victim)
  if (!v) return
  const o = msg.owner > 0 && msg.owner !== msg.victim ? latestMeta.get(msg.owner) : undefined
  if (o) hud.killfeed(o.name, o.team, v.name, v.team)
  else hud.killfeedEnv(v.name, v.team)
}

function handleDeath(msg: DeathMsg): void {
  // by=0 — среда/ловушка (M4 §14.3): убийства нет в счётчике, имя стрелявшего
  // не подставляем (киллфид рисует envkill). Отсутствующее by (parse → -1) —
  // старое поведение '???'.
  if (msg.by === 0) {
    hud.showDeath('ЛОВУШКА', msg.respawnAt, myCls)
  } else {
    const killer = msg.by >= 0 ? latestMeta.get(msg.by)?.name ?? `player_${msg.by}` : '???'
    hud.showDeath(killer, msg.respawnAt, myCls)
  }
  autofire.reset()
  closeCodePad() // мёртвый код не вводит
  coopUI.closeAll() // кооп: мёртвый не говорит с копией ИИ
  hackviewOff(false) // сервер джек-аутит сам; оверлей гасим сразу (ГДД §12.1)
  touch?.reset() // мёртвое тело не должно «бежать» через удержанную крестину (§15.1)
}

// CRT-рестарт матча (плейтест «выключение экрана белый шум в телевизоре
// сжимается в точку… а потом бац… и новый экран»): шум → строка → точка →
// «бац» (вспышка) → включение. Тайминг: старта нового матча ждём ~0.9 с.
let crtBusy = false
function playCrtRestart(): void {
  if (crtBusy) return
  crtBusy = true
  const crt = document.getElementById('crt')
  const noise = document.getElementById('crtNoise')
  const flash = document.getElementById('crtFlash')
  if (crt === null || noise === null || flash === null) {
    crtBusy = false
    return
  }
  // текстура шума генерится один раз за сессию
  if (noise.style.backgroundImage === '') {
    const nc = document.createElement('canvas')
    nc.width = 160
    nc.height = 160
    const nctx = nc.getContext('2d')
    if (nctx !== null) {
      const img = nctx.createImageData(160, 160)
      for (let i = 0; i < img.data.length; i += 4) {
        const v = (Math.random() * 255) | 0
        img.data[i] = v
        img.data[i + 1] = v
        img.data[i + 2] = v
        img.data[i + 3] = 255
      }
      nctx.putImageData(img, 0, 0)
      noise.style.backgroundImage = `url(${nc.toDataURL()})`
    }
  }
  crt.classList.add('on')
  noise.classList.add('on') // белый шум
  document.body.classList.add('crt-collapse') // картинка → строка
  window.setTimeout(() => {
    document.body.classList.remove('crt-collapse')
    document.body.classList.add('crt-dot') // строка → точка
  }, 300)
  window.setTimeout(() => {
    document.body.classList.remove('crt-dot')
    noise.classList.remove('on') // темнота
  }, 620)
  // «БАЦ» — новый матч уже стартовал: вспышка + включение экрана
  window.setTimeout(() => {
    document.body.classList.add('crt-on')
    flash.classList.add('on')
    window.setTimeout(() => flash.classList.remove('on'), 120)
    window.setTimeout(() => {
      document.body.classList.remove('crt-on')
      crt.classList.remove('on')
      crtBusy = false
    }, 340)
  }, 900)
}

function handleEnd(msg: EndMsg): void {
  matchOver = true
  hud.onCrtOff = playCrtRestart // конец отсчёта → CRT-выключение → бац
  closeCodePad()
  coopUI.closeAll()
  hackviewOff(false)
  hud.setNav([])
  hud.hideChannel()
  // reason: extract — лор ЧТО извлекли; time/frags — почему матч кончился
  // (плейтест: конец по таймеру посреди decrypt выглядел «выбросило из
  // коннекта»; напомнить, что матч-специфичный лут стёрт)
  let reason: string | null = null
  if (msg.reason === 'weights') reason = `ВЕСА ИЗВЛЕЧЕНЫ · ДРОИДОВ УНИЧТОЖЕНО: ${msg.scores[0]} · ПОТЕРИ: ${msg.scores[1]}`
  else if (msg.reason === 'time' && GAME_MODE === 'coop') reason = `ВЕСА ОСТАЛИСЬ В ГЛУБИНЕ · ДРОИДОВ УНИЧТОЖЕНО: ${msg.scores[0]} · ПОТЕРИ: ${msg.scores[1]}`
  else if (msg.reason === 'extract') reason = EXTRACT_LORE
  else if (msg.reason === 'time') reason = 'ВРЕМЯ МАТЧА ВЫШЛО · МАТЧ-СПЕЦИФИЧНЫЙ ЛУТ (КЛЮЧИ) СТЁРТ'
  else if (msg.reason === 'frags') reason = 'ЛИМИТ ФРАГОВ · МАТЧ-СПЕЦИФИЧНЫЙ ЛУТ (КЛЮЧИ) СТЁРТ'
  hud.showEnd(msg.winner, msg.scores, () => {
    matchOver = false
    hud.hideCrawl()
  }, reason, msg.players)
  // extract-победа: печать протокола «что мы вынесли» поверх end-панели —
  // даём панели раскрыться (таблица фрагов со stagger), потом телетайп
  if (msg.reason === 'extract') window.setTimeout(() => hud.showCrawl(), 1800)
}

// Кооп «СПУСК» (ГДД §18): оверлеи режима. Модальность — центральный гейт:
// открыты интро/диалог/пятнашки → тело стоит (нулевой input), автоогонь и
// pointer-lock выключены; закрыты → курсор возвращается в игру.
const coopUI = new CoopUI({ send: (m) => sock.send(m) })
let coopChannelOn = false
coopUI.onChangeModal = () => {
  if (coopUI.modal) {
    controls.resetKeys()
    touch?.reset()
    if (document.pointerLockElement !== null) document.exitPointerLock()
    if (playing) sock.sendInput(controls.keys, controls.yaw, controls.pitch) // отпустить удержанные клавиши на сервере
  } else if (playing && !menuOpen && !hackview.active) {
    controls.requestLock()
  }
}

const sock = new GameSocket({
  onStats: (s) => hud.stats(s),
  onMessage: (msg) => {
    switch (msg.t) {
      case 'welcome':
        myId = msg.id
        myTeam = msg.team
        if (msg.diag) setDiag(true) // §15.40: держатель стенда включил диагностику по нику
        playing = true
        buffer.clear()
        views.clear()
        hackview.setMyId(msg.id)
        hud.setTeam(msg.team)
        hud.hideJoin()
        coopUI.setVisible(msg.mode === 'coop')
        if (msg.mode === 'coop') {
          // Кооп (§18.1): панель этажа; нарратив — один раз за сессию
          if (sessionStorage.getItem('hs.coopIntro') !== '1') {
            sessionStorage.setItem('hs.coopIntro', '1')
            coopUI.showIntro()
          }
        }
        break
      case 'coop': // §18.10: событие режима
        coopUI.handleEvent(msg)
        break
      case 'dlg': // §18.9: узел диалога с копией ИИ
        coopUI.onDialog(msg)
        break
      case 'puzzle': // §18.9: доска пятнашек
        coopUI.onPuzzle(msg)
        break
      case 'diag': // §15.40: держатель стенда щёлкнул диагностикой по моему нику
        setDiag(msg.on === 1)
        break
      case 'team':
        myTeam = msg.team
        hud.setTeam(msg.team)
        break
      case 'snap':
        handleSnap(msg)
        break
      case 'shot':
        debugShots.push(msg)
        if (debugShots.length > 20) debugShots.shift()
        handleShot(msg)
        break
      case 'death':
        handleDeath(msg)
        break
      case 'envkill':
        handleEnvKill(msg)
        break
      case 'matchend':
        handleEnd(msg)
        teamDoorCode = null // новый матч — коды перегенерированы (§16.4/§16.6)
        teamSafeCode = null
        hud.setCodes(null, null)
        break
      case 'job':
        // §16.9 job: прогресс SRV-decrypt команде (1 Гц, в т.ч. после
        // джек-аута/смерти запустившего) — карточка прогресса в hackview.
        hackview.onJob(msg)
        break
      case 'slow':
        // §16.6: backoff на сейфе — явное «ждать или идти ногами» (плейтест:
        // «надо показывать в ответе чтобы чувак запомнил что надо ждать»)
        {
          const text = `BACKOFF ×${msg.mult} — ${msg.prog.toUpperCase()} ${msg.eta} С · ЖДИ ИЛИ JACK-ИН В ${msg.dev.toUpperCase()}`
          if (hackview.active) hackview.onAlert(text)
          else hud.warn(text)
        }
        break
      case 'extract':
        // §16.9 extract (итерация 7): события PHYSAFE — общий телеграф.
        switch (msg.stage) {
          case 'taken':
            hud.warn(`СЕЙФ ВЗЯТ — КОМАНДА ${msg.team === 0 ? 'WHITEHAT' : 'BLACKHAT'}`)
            hud.hideChannel()
            break
          case 'channel': {
            // плейтест «нужна анимация с процентами»: постоянный бар с %
            // (1 Гц от сервера, сглаживается CSS transition)
            const mine = msg.team === myTeam
            hud.setChannel(mine, mine ? 'ВСКРЫВАЕМ СЕЙФ — СТОЙ НА МЕСТЕ' : 'ВРАГ ВСКРЫВАЕТ СЕЙФ!', msg.prog ?? 0)
            break
          }
          case 'broken':
            hud.warn('КАНАЛ ПРЕРВАН — ПРОГРЕСС ПОТЕРЯН')
            hud.hideChannel()
            break
          case 'win':
            hud.hideChannel()
            break // следом matchend reason=extract
        }
        break
      case 'codes': {
        // §16.9 codes: коды, узнанные командой через decrypt (door_key и
        // safe_key), — навсегда в рамках матча. HUD «КОД D3 · СЕЙФ».
        if (msg.door !== undefined) teamDoorCode = msg.door
        if (msg.safe !== undefined) teamSafeCode = msg.safe
        hud.setCodes(teamDoorCode, teamSafeCode)
        break
      }
      case 'jackin':
        hackviewOn(msg)
        jackChannel = null // канал установлен — подсказку прогресса гасим
        break
      case 'jackprog':
        // §12.1 «дорогой вход»: прогресс установки канала (2 Гц).
        jackChannel = { dev: msg.dev, s: msg.s, at: performance.now() }
        break
      case 'deck':
        hackview.onDeck(msg)
        break
      case 'scan':
        hackview.onScan(msg)
        // Кибер-миникарта (§13.8): те же знания, что у деки; scan — полный
        // срез, заменяем карту целиком (как this.devices в hackview).
        scanDevs = new Map(
          msg.devices.map((d): [string, MiniCyberDev] => [
            d.id,
            {
              id: d.id,
              x: d.x,
              z: d.z,
              kind: d.kind === 'cable' ? 'switch' : d.kind,
              owner: d.owner,
              links: d.links,
              vulned: d.vulned,
              watched: d.watched,
              firewalled: d.firewalled,
              firewalledBy: d.firewalledBy,
              antivirused: d.antivirused,
            },
          ]),
        )
        break
      case 'code': {
        // §16.7: итог ввода кода на клавиатуре d3; match=-1 — анти-флуд.
        if (codePad !== null && (msg.dev === codePad.kp || msg.dev === codePad.dev)) {
          if (msg.held === true) {
            // Кооп §18.9: шлюз B2 держит архивная копия — панель говорит, куда идти
            codePad.status.textContent = 'ЗАМОК ДЕРЖИТ АРХИВНАЯ КОПИЯ — ГОВОРИТЕ С НЕЙ (ТЕРМИНАЛ-АРХИВ)'
            codePad.status.className = 'codepad-status bad'
            break
          }
          if (msg.match === -1) {
            codePad.status.textContent = 'СЛИШКОМ ЧАСТО — ПОДОЖДИ 2 С'
            codePad.status.className = 'codepad-status bad'
          } else {
            codePad.showResult(msg.ok, msg.match, msg.open)
          }
        }
        break
      }
      case 'denied':
        // §16.7: отказ ввода кода (too_far и пр.) — в пад, а не в никуда.
        if (codePad !== null && msg.prog === 'enter') {
          codePad.status.textContent = msg.reason === 'too_far' ? 'СЛИШКОМ ДАЛЕКО ОТ КЛАВИАТУРЫ' : `ОТКАЗ: ${msg.reason}`
          codePad.status.className = 'codepad-status bad'
          break
        }
        // §16.6: space у PHYSAFE вне радиуса взятия — «ПОДОЙДИ БЛИЖЕ» на HUD
        // (в мире, hackview молчит)
        if (msg.prog === 'physafe' && msg.reason === 'too_far') {
          hud.warn('ПОДОЙДИ БЛИЖЕ К СЕЙФУ')
          break
        }
        // enemy_team (§12.5, ред. 2026-11-17) приходит ДО джек-ина — деки ещё
        // нет, hackview.onDenied молчит; предупреждение — на HUD.
        if (msg.reason === 'enemy_team') {
          const dev = msg.dev !== undefined ? ` (${msg.dev.toUpperCase()})` : ''
          hud.warn(`УСТРОЙСТВО ЗАХВАЧЕНО ДРУГОЙ КОМАНДОЙ${dev}`)
        }
        hackview.onDenied(msg)
        break
      case 'alert': {
        // Сработал триггер (M3 §13.2): watcher — чужой вход/установка/смена
        // владельца (§13.1); firewall — чужой portscan упёрся в мой фильтр
        // (§13.5); antivirus — отбита попытка trojan (§13.6). relay — дубль
        // союзнику хозяина watcher'а (§13.1 №4): понятная строка, не «W ▸».
        // В деке-WM — тост, иначе — HUD.
        const whoName = latestMeta.get(msg.who)?.name ?? `player_${msg.who}`
        const dev = msg.dev.toUpperCase()
        let text: string
        if (msg.relay === true) {
          const evText =
            msg.ev === 'install'
              ? `УСТАНОВКА ${(msg.prog ?? '').toUpperCase()}`
              : msg.ev === 'owner'
                ? 'СМЕНА ВЛАДЕЛЬЦА'
                : 'ДЖЕК-ИН'
          text = `WATCHER: ${dev} ← ${whoName} · ${evText}`
        } else if (msg.src === 'firewall') {
          text = `F ▸ ${dev} ← ${whoName}`
        } else if (msg.src === 'antivirus') {
          text = `A ▸ ${dev} ← ${whoName}`
        } else {
          // Хозяин watcher'а: хакерская строка с контекстом события.
          text = `W ▸ ${dev} ← ${whoName}`
          if (msg.ev === 'install') text += ` ▸ УСТАНОВКА ${(msg.prog ?? '').toUpperCase()}`
          else if (msg.ev === 'owner') text += ` ▸ ВЛАДЕЛЕЦ`
        }
        if (hackview.active) hackview.onAlert(text)
        else hud.alert(text)
        break
      }
      case 'cam':
        // Лента камеры (M3 §13.7 → §17.2): всей команде владельца —
        // hackview рисует ленту в табе, миникарте оставляем врагов кадра.
        hackview.onCam(msg)
        for (const s2 of msg.seen) {
          if (s2.team !== myTeam) camSpotted.set(s2.id, { x: s2.x, z: s2.z, at: performance.now() })
        }
        break
      case 'report':
        // M6 §17.1: пеленг выстрела союзника — метка-шеврон на миникарте.
        // dir задан ОТ меня К стрелку на момент выстрела: точка = моя
        // позиция + вектор dir·d.
        if (myId !== null) {
          const me0 = latestMeta.get(myId)
          if (me0 !== undefined) {
            shotReports.push({
              x: me0.x + Math.sin(msg.dir) * msg.d,
              z: me0.z + Math.cos(msg.dir) * msg.d,
              yaw: msg.dir,
              at: performance.now(),
              d: msg.d,
            })
          }
        }
        break
      case 'radar':
        // Радар-срез watcher'а (M3 §13.1 №3): только мой — сервер фильтрует;
        // храним и вне hackview (открыв таб устройства, вижу срез сразу).
        hackview.onRadar(msg)
        break
      case 'pong':
        break // RTT is tracked inside the socket
      default:
        break
    }
  },
  onClose: resetSession,
})
sock.start() // connect + stats window; without this join has no socket to ride on
// §15.40: секундные кадры диагностики летят на сервер (копит до выгрузки
// /api/diagdump) — скриншоты тестеру не нужны.
setDiagSender((m) => sock.send(m))

// Hacker view (M2, ГДД §12.6). Джек-ин делает сервер по interact-клавишу;
// выход — CTRL/CMD+ALT+DEL (перехват ниже) или смерть (сервер сам джек-аутит).
const hackview = new HackView({
  send: (m) => sock.send(m),
  teamOf: (playerId) => latestMeta.get(playerId)?.team ?? null,
  // Имя по id для журнала событий watcher'а (§13.1 №1): те же метаданные
  // снапа, что и для whoName в роутинге alert.
  nameOf: (playerId) => latestMeta.get(playerId)?.name ?? null,
  // Тап-джек-аут на touch (ГДД §15.2): кнопка ВЫХОД в шапке дека.
  jackout: () => {
    sock.sendJackout()
    hackviewOff(true)
  },
  // §13.7: живой кадр камеры в табе деки — рендерим camCam и блитим в canvas
  // панели (рендер-канвас с preserveDrawingBuffer, §15.5). pose — поза точки
  // рендера для проекции тегов целей; openFullscreen — тап по кадру на touch:
  // джек-аут + meatview-вид этой камеры крупно.
  camLive: {
    attach: (cv, camId) => camView.attachPanel(cv, camId),
    detach: () => camView.detachPanel(),
    pose: (camId) => camView.poseOf(camId),
    openFullscreen: (camId) => {
      sock.sendJackout()
      hackviewOff(true)
      camView.openFor(camId)
    },
    rotate: (camId, dx, dy) => camView.rotateDev(camId, dx, dy),
    patrol: (camId, on) => sock.sendCampatrol(camId, on),
    zoom: (camId, mult) => camView.zoomBy(camId, mult),
    zoomSet: (camId, z) => camView.zoomSet(camId, z),
    zoomOf: (camId) => camView.zoomOf(camId),
  },
})
// §13.7 M6: довороты камеры уходят на сервер (local-echo в camview).
camView.sendCamrot = (dev, yaw, pitch) => sock.sendCamrot(dev, yaw, pitch)

function hackviewOn(msg: JackinMsg): void {
  // §16.7 (плейтест: конфликт PIN-пада и деки): пад держит window-capture
  // keydown и глотает цифры/Enter/Esc деки — при джек-ине закрываем его.
  closeCodePad()
  coopUI.closeAll() // кооп: диалог у архива закрывается джек-ином
  camView.close() // §13.7: вид камер — meatview-режим, дека его вытесняет
  hackview.activate(msg, propsView?.hostKind(msg.host) ?? null)
  document.body.classList.add('hackmode') // прячет FPS-HUD (CSS)
  controls.frozen = true // взгляд и клавиши не меняют состояние тела
  controls.resetKeys()
  touch?.reset() // крестина/прицел скрыты CSS — не оставляем «удержание» (§15.1)
  // Курсор нужен для кликов по WM (карта сети, кнопки); upon jackout
  // pointer lock запрашивается снова из keydown-жеста.
  if (document.pointerLockElement !== null) document.exitPointerLock()
}

function hackviewOff(relock: boolean): void {
  if (!hackview.active) return
  hackview.deactivate()
  document.body.classList.remove('hackmode')
  controls.frozen = false
  controls.resetKeys()
  touch?.reset()
  if (relock && playing) controls.requestLock()
}

// Джек-аут из деки — ТОЛЬКО тройка Ctrl/Cmd+Alt+Del (фишка: специально
// неудобно, «системный» жест, решение владельца 2026-11-15). ESC/Backspace
// принадлежат деке (палитра, меню). На mac клавиша «Delete» физически =
// Backspace (e.code 'Backspace'), forward-Delete только с Fn — принимаем оба
// кода, иначе тройка Cmd+Alt+Delete на mac-ноутбуке не работает (плейтест M3).
// На Windows Ctrl+Alt+Del — Secure Attention Sequence: ядро перехватывает её
// до страницы, потому на win рабочий путь Ctrl+Alt+⌫ («kill X», ГДД §5.4 /
// §11 2026-11-21) — сюда попадает тем же code 'Backspace'; подсказка в деке
// выбирается по ОС.
window.addEventListener(
  'keydown',
  (e) => {
    if (!hackview.active) return
    const del = e.code === 'Delete' || e.code === 'Backspace'
    if (del && e.altKey && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      sock.sendJackout()
      hackviewOff(true)
    }
  },
  { capture: true },
)

// Кибер-слой миникарты (M3 §13.8): тогл клавишей C, только хакер. Слой
// знания (scanDevs) копится у любого игрока, но рисуется лишь хакеру.
window.addEventListener('keydown', (e) => {
  if (e.code !== 'KeyC' || e.repeat) return
  if (e.target instanceof HTMLElement && e.target.closest('button, input, .card, .chk, .segBtn') !== null) return
  if (playing && myCls === 'hacker') cyberMapOn = !cyberMapOn
})

// §13.7 живой вид камер: V — открыть/следующая, Esc — вернуться в meatview.
// Хоткей только при игре и не в hackview (там V — буква палитры).
let camHintUntil = 0
/** 2 Гц pump живых панелей (§13.7): время последнего блита. Первый pump
 *  случается сразу (at=0), новый таб камеры — чистый кадр ≤500 мс. */
let camPumpAt = 0
const camPumpYaw = new Map<string, number>() // yaw последнего блита (детект движения)
function camToggle(): void {
  if (menuOpen) return // пауза — не территория камеры
  if (!camView.hasCameras()) {
    // камер союзников нет — короткая подсказка вместо тихого no-op
    camHintUntil = performance.now() + 1500
    syncCamOverlay()
    return
  }
  camView.toggle()
}
window.addEventListener('keydown', (e) => {
  if (e.code !== 'KeyV' || e.repeat || !playing || hackview.active) return
  if (e.target instanceof HTMLElement && e.target.closest('button, input, .card, .chk, .segBtn') !== null) return
  camToggle()
})
// Esc: под pointer-lock до страницы не доходит — поэтому ещё и потеря lock
// (exiting the capture) закрывает вид, как и on-screen ×.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !camView.active) return
  camView.close()
})
// Под pointer-lock Esc выходит из захвата и до страницы не доходит —
// потеря lock (или уход в деку/смерть) тоже закрывает вид камеры.
document.addEventListener('pointerlockchange', () => {
  if (camView.active && document.pointerLockElement === null && !IS_TOUCH) camView.close()
})

// §13.7 M6: зум в V-виде — колесо мыши и тачпад-жесты (pinch тачпада тоже
// wheel, часто с ctrlKey). Кламп 1..3 внутри camview.
window.addEventListener('wheel', (e) => {
  if (!camView.active) return
  e.preventDefault()
  camView.zoomBy((camView.currentId ?? ''), e.deltaY < 0 ? 1.15 : 1 / 1.15)
}, { passive: false })

// §15.36 (ревебр owner «в режиме камеры надо увеличивать картинку на жест
// zoom, а не только кнопки + и −»): pinch двумя пальцами по кадру в
// V-fullscreen — ГДД §13.7 M6 обещал этот жест, но живой он был только на
// тачпаде (wheel+ctrlKey). Абсолютная формула как в пинче деки (hackview):
// z = z₀·d/d₀, кламп 1..3 внутри camview; база пинча обнуляется при любом
// <2 пальцев, в т.ч. touchcancel. Касания идут поверх canvas (touch-action:
// none), браузерный pinch-zoom страницы глушит user-scalable=no.
let camPinchBase = 0
let camPinchZoom0 = 1
const camPinchDist = (t: TouchList): number =>
  Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY)
window.addEventListener(
  'touchstart',
  (e) => {
    if (camView.active && e.touches.length === 2) {
      const d = camPinchDist(e.touches)
      camPinchBase = d > 16 ? d : 0 // слишком близко — стартовый мусор, не пинчуем
      camPinchZoom0 = camView.zoomOf(camView.currentId ?? '')
    } else camPinchBase = 0
  },
  { passive: true },
)
window.addEventListener(
  'touchmove',
  (e) => {
    if (!camView.active || camPinchBase === 0 || e.touches.length !== 2) return
    e.preventDefault()
    camView.zoomSet(camView.currentId ?? '', (camPinchZoom0 * camPinchDist(e.touches)) / camPinchBase)
  },
  { passive: false },
)
const camPinchEnd = (e: TouchEvent): void => {
  if (e.touches.length < 2) camPinchBase = 0
}
window.addEventListener('touchend', camPinchEnd, { passive: true })
window.addEventListener('touchcancel', camPinchEnd, { passive: true })

// §13.7 REC: какие камеры Я сейчас смотрю (V-fullscreen + панели деки) —
// heartbeat на сервер (LED пульсирует у всех клиентов через snap.props rec).
const camWatching = new Set<string>()
let camBeatAt = 0
function camSyncWatching(): void {
  const now = performance.now()
  const ids = new Set<string>()
  if (camView.active && camView.currentId !== null) ids.add(camView.currentId)
  for (const id of camView.visiblePanels.keys()) ids.add(id)
  for (const id of ids) {
    if (!camWatching.has(id)) {
      camWatching.add(id)
      sock.sendCamview(id, true)
    }
  }
  for (const id of [...camWatching]) {
    if (!ids.has(id)) {
      camWatching.delete(id)
      sock.sendCamview(id, false)
    }
  }
  // beat 1 Гц: сервер гасит зрителя через 2 с без пинга (смерть/выход)
  if (ids.size > 0 && now - camBeatAt >= 1000) {
    camBeatAt = now
    for (const id of ids) sock.sendCamview(id, true)
  }
}

// Рамка вида камеры в meatview: подпись CAMx · цикл · выход. DOM, не Babylon
// GUI (инвариант 7). Тап по рамке — следующая камера, × — закрыть.
let camHud: { box: HTMLElement; label: HTMLElement } | null = null
function syncCamOverlay(): void {
  const hinting = performance.now() < camHintUntil
  if (!camView.active && !hinting) {
    if (camHud !== null) {
      camHud.box.remove()
      camHud = null
    }
    return
  }
  if (camHud === null) {
    const box = document.createElement('div')
    box.className = 'camhud'
    const label = document.createElement('div')
    label.className = 'camhud-label'
    const hint = document.createElement('div')
    hint.className = 'camhud-hint'
    hint.textContent = IS_TOUCH
      ? 'ПИНЧ — ЗУМ · КРУГ — ПОВОРОТ · СТИК — ВЫЙТИ' // §15.36
      : 'МЫШЬ — ПОВОРОТ · ←→ — КАМЕРА · ESC — ВЫЙТИ'
    const x = document.createElement('button')
    x.className = 'camhud-x'
    x.textContent = '×'
    x.addEventListener('click', (e) => {
      e.stopPropagation()
      camView.close()
    })
    // §13.7 M6: ● REC — «камера пишется» (смотрящий видит on-air; мигание
    // LED на корпусе — для остальных, из своего вида корпус вырезан)
    const rec = document.createElement('span')
    rec.className = 'camhud-rec'
    rec.textContent = '● REC'
    // §15.35: явные классы zin/zout (nth-of-type не матчился — первый button
    // в рамке это ×, и − оставалась без right, вставая поверх текста hint)
    const zin = document.createElement('button')
    zin.className = 'camhud-zoom zin'
    zin.textContent = '+'
    zin.addEventListener('click', (e) => { e.stopPropagation(); camView.zoomBy((camView.currentId ?? ''), 1.3) })
    const zout = document.createElement('button')
    zout.className = 'camhud-zoom zout'
    zout.textContent = '−'
    zout.addEventListener('click', (e) => { e.stopPropagation(); camView.zoomBy((camView.currentId ?? ''), 1 / 1.3) })
    box.append(x, rec, label, zin, zout, hint)
    // тап по рамке (кроме ×) — следующая камера; поворот — движением мыши
    box.addEventListener('click', () => camView.next())
    document.body.append(box)
    camHud = { box, label }
  }
  // textContent каждый кадр = грязный layout; пишем только по факту смены
  const want = camView.active
    ? `КАМЕРА ${(camView.currentId ?? '').toUpperCase()}`
    : 'НЕТ КАМЕР СОЮЗНИКОВ'
  if (camHud.label.textContent !== want) camHud.label.textContent = want
  camHud.box.classList.toggle('hint', !camView.active)
}

// §13.7 (плейтест 2026-11-20 «угол камер — ничего не видно, давай вращение
// по mlook но медленно»): под V мышь/тач-круг крутят САМУ КАМЕРУ (camview
// rotate с 15% чувствительности — можно направь и в стену), тело не вертится;
// ←/→ — цикл по камерам. Без V — false, look обычным путём.
controls.lookOverride = (dx, dy) => {
  if (!camView.active) return false
  // §15.36: два пальца в пинче — дельта не в поворот (иначе второй палец
  // на круге прицела крутил бы камеру во время зума)
  if (camPinchBase === 0) camView.rotate(dx, dy)
  return true
}
window.addEventListener('keydown', (e) => {
  if (!camView.active || e.repeat) return
  if (e.code === 'ArrowRight') {
    e.preventDefault()
    camView.next()
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault()
    camView.prev()
  }
})

hud.onSensScale = (k) => {
  controls.sensScale = Math.max(0.3, Math.min(4, k))
}
hud.reapplySens() // конструктор Hud отработал до этой строки — применяем заново (§15.5)
hud.onJoin = (name, cls, team) => {
  myCls = cls
  controls.invertY = hud.invertYOn // settings checkbox on the join screen
  sock.join(name, cls, team, uiMode) // mode выбирает комнату на сервере (§18.1)
  // The deploy click is a user gesture: grab the mouse right away, no extra
  // "click to lock" step.
  controls.requestLock()
  // Touch: тот же жест разворачивает на весь экран и принудит ландшафт (§15.4)
  if (IS_TOUCH) enterLandscapeFullscreen()
}
hud.onRespawn = (cls) => {
  myCls = cls
  sock.sendRespawn(cls)
  controls.requestLock()
}

// Relock on any input after the lock was lost (Esc, tab switch). Chrome
// rejects immediate relock for ~1.2s after an Esc exit; the request is
// silently dropped and the next mousedown/keydown picks it up.
// NB: never grab the pointer from UI controls (respawn button, class cards):
// engaging pointer-lock mid-gesture makes Chrome swallow the button's click
// event, so the respawn overlay would never close on mouse click.
// NB: tc-* (стик/прицел/ДЕЙСТВИЕ) — тоже UI: короткий тап по ним не должен
// открывать меню паузы, иначе «палец лёг и оторвался» замораживает игрока
// frozen-меню посреди движения (баг-фикс 2026-11-17, ГДД §15.12).
// NB: #topbar — UI с §15.15: он ОТКРЫВАЕТ меню своим click-обработчиком;
// в isUiTarget он стоит, чтобы tryRelock не тянул pointer-lock в тот же
// mousedown (гонка requestPointerLock↔exitPointerLock на десктопе).
const isUiTarget = (e: Event): boolean =>
  e.target instanceof HTMLElement &&
  e.target.closest('button, input, .card, .chk, .segBtn, .tc-pad, .tc-look, .tc-act, #topbar') !== null
const tryRelock = (e: Event) => {
  // Меню паузы открыто — курсор нужен для выбора команды/класса; никакой
  // перекламки указателя (иначе любой keydown в меню возвращает mlook).
  if (menuOpen) return
  if (coopUI.modal) return // кооп: интро/диалог/пятнашки — курсор свободен
  if (isUiTarget(e)) return
  // В hacker view курсор нужен для кликов по WM — не захватываем его обратно.
  if (playing && !hackview.active && !controls.locked) controls.requestLock()
}
document.addEventListener('mousedown', tryRelock)
document.addEventListener('keydown', tryRelock)

// Меню паузы (§15.5, ред. §15.15): ОТКРЫТИЕ — только тап/клик по табло счёта
// (#topbar, верх-центр) или «~» на десктопе. Тап/клик по экрану больше не
// открывает: с аналоговым стиком (§15.11) коротких касаний слишком много,
// экран «ВЕРНУТЬСЯ В БОЙ» всплывал от мискликов (ревебр owner). Закрытие —
// «~», кнопка «ВЕРНУТЬСЯ В БОЙ» или тап по фону открытого меню. Стрельбе не
// мешает: она авто (AutoFire), mousedown свободен. Пока меню открыто —
// controls.frozen (тело не бегает).
let menuOpen = false
function gameMenu(open: boolean): void {
  if (open === menuOpen) return
  menuOpen = open
  if (open) {
    hud.showMenu()
    controls.resetKeys()
    controls.frozen = true
    if (document.pointerLockElement !== null) document.exitPointerLock()
  } else {
    hud.hideMenu()
    controls.frozen = false
    controls.resetKeys()
    if (playing && !hackview.active) controls.requestLock()
  }
}
hud.onResume = () => {
  if (menuOpen) gameMenu(false)
}
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Backquote' || e.repeat || IS_TOUCH) return
  if (e.target instanceof HTMLElement && e.target.closest('input') !== null) return
  if (!playing) return
  gameMenu(!menuOpen)
})
// Клик по фону открытого меню — закрыть (§15.12: тогл симметричен «~»);
// клики внутри .panel/модалок — их дела. ОТКРЫТИЕ кликом по экрану убрано
// (§15.15): с автоогнём и аналоговым стиком случайный клик/тап открывал
// «ВЕРНУТЬСЯ В БОЙ» слишком часто — теперь меню открывает только тап/клик по
// табло счёта (#topbar) или «~» на десктопе.
document.addEventListener('mousedown', (e) => {
  // Compat-мышь после тача (~300 мс) не в счёт: touchend уже решил, иначе
  // тап-тогл открывал бы меню и сразу сам закрывал (§15.12).
  if (performance.now() - lastTouchAt < 700) return
  // Табло — не «фон»: его тоглит свой click-хендлер ниже, иначе mousedown
  // закрыл бы меню, а click тут же открыл бы заново.
  if (e.target instanceof HTMLElement && e.target.closest('#topbar') !== null) return
  if (menuOpen) {
    if (e.target instanceof HTMLElement && e.target.closest('.panel, .settings') === null) gameMenu(false)
  }
})
// §15.15: табло счёта — кнопка меню (тап на мобиле, клик при разблокированном
// курсоре на десктопе; под pointer lock DOM-кликов нет — там «~»). click, а не
// pointerdown: на iOS тач даёт click сам, синтетический — после touchend, а
// touchend-хендлер ниже по isUiTarget(#topbar) молчит.
document.getElementById('topbar')?.addEventListener('click', () => {
  if (performance.now() - lastTouchAt < 700) return // решит touch-путь/следующий клик
  if (!playing || hud.deathVisible() || hackview.active) return
  gameMenu(!menuOpen)
})
// Тап (короткий, без движения) по игровому экрану на мобиле — то же самое.
// compat-мышь после тача глушим по времени: touchend уже отработал тогл,
// synthetic mousedown не должен тут же закрыть/переоткрыть меню (§15.12).
let lastTouchAt = 0
let tapStart: { x: number; y: number; t: number } | null = null
document.addEventListener(
  'touchstart',
  (e) => {
    lastTouchAt = performance.now()
    if (e.touches.length === 1) {
      const t = e.touches[0]
      tapStart = { x: t.clientX, y: t.clientY, t: performance.now() }
    } else tapStart = null
  },
  { capture: true },
)
document.addEventListener(
  'touchend',
  (e) => {
    if (tapStart === null || e.changedTouches.length !== 1) return
    const t = e.changedTouches[0]
    const moved = Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y)
    const dt = performance.now() - tapStart.t
    tapStart = null
    if (moved > 12 || dt > 350) return // это был look-жест, не тап
    // §15.15: тап по табло счёта — открыть/закрыть меню (единственный жест-
    // вход; экран больше не тапается). Синтетический click после touchend
    // гасится lastTouchAt-гейтом, двойного тогла нет.
    if (e.target instanceof HTMLElement && e.target.closest('#topbar') !== null) {
      if (playing && !hud.deathVisible() && !hackview.active) gameMenu(!menuOpen)
      return
    }
    if (isUiTarget(e)) return
    // Тап по фону открытого меню — закрыть (§15.12); внутри панели — её дела.
    if (menuOpen) {
      if (e.target instanceof HTMLElement && e.target.closest('.panel, .settings') === null) gameMenu(false)
    }
  },
  { capture: true },
)

// Map geometry comes only from the server (GDD invariant: карта — данные).
hud.showJoin()
hud.setMapStatus('ЗАГРУЗКА КАРТЫ…')
// Мир под выбранный на join-экране режим (ГДД §18.1): смена режима —
// dispose старого мира/пропсов и сборка карты другого режима; join уходит
// с mode — сервер маршрутизирует в нужную комнату по первому кадру.
let uiMode: GameMode = GAME_MODE
let worldBuilding = false

async function buildWorldFor(mode: GameMode): Promise<void> {
  if (worldBuilding || playing) return
  worldBuilding = true
  if (playing) return // (страховка: селектор в паузе заблокирован)
  hud.setMapStatus('ЗАГРУЗКА КАРТЫ…')
  if (world !== null) world.dispose()
  if (propsView !== null) propsView.dispose()
  const map = await fetchMap(mode, (attempt: number) => hud.setMapStatus(`КАРТА НЕДОСТУПНА (ПОПЫТКА ${attempt})…`))
  world = MapWorld.build(scene, map)
  propsView = PropsView.build(scene, map) // M2: терминалы/радио/switch/двери/кабели
  // §16.7: space у клавиатуры замка = пад кода (перехват ДО отправки на
  // сервер — иначе тот же space уходил бы в джек-ин). Читает модульную
  // propsView — переживает пересборку мира.
  controls.interactInterceptor = () => {
    // §13.7 (плейтест «SPACE в режиме V нечаянно джек-инит»): под видом
    // камеры ДЕЙСТВИЕ проглатывается целиком.
    if (camView.active) return true
    if (codePad !== null || !playing || hackview.active || propsView === null) return false
    const pv = propsView
    const feetY = camera.position.y - EYE_HEIGHT
    const kp = pv.nearestKeypad(camera.position.x, camera.position.z, feetY)
    if (kp !== null && kp.dist <= 2) {
      openCodePad(kp.door, kp.id)
      return true
    }
    // §16.6: пад — по ПРИЦЕЛУ, как серверный выбор цели (луч из глаз).
    const me = latestMeta.get(myId ?? -1)
    const fwd = camera.getDirection(Vector3.Forward())
    const hit = pv.propAt({ x: camera.position.x, y: camera.position.y, z: camera.position.z }, { x: fwd.x, y: fwd.y, z: fwd.z }, 3)
    if (teamSafeCode !== null && me?.safe !== true && hit !== null && hit.startsWith('PHYSAFE')) {
      openCodePad('physafe', 'physafe')
      return true
    }
    return false
  }
  if (window.__hs) window.__hs.propsView = propsView
  // Кооп (§18.2): мосты карты (switch → мост) и этажи для ярусов неткарты
  const bridges = new Map<string, { id: string; yIn: number }>()
  for (const raw of map.props) {
    if (typeof raw !== 'object' || raw === null) continue
    const r = raw as Record<string, unknown>
    if (r.kind === 'bridge' && typeof r.id === 'string' && typeof r.to === 'string' && Array.isArray(r.pos)) {
      bridges.set(r.to, { id: r.id, yIn: Number(r.pos[1]) })
    }
  }
  hackview.setCoopMap(bridges, world.floors ?? null)
  minimap = new Minimap(document.getElementById('minimap') as HTMLCanvasElement, world)
  hud.setModeUi(mode)
  hud.setMapStatus(null)
  if (!playing) hud.hideLoading() // мир собран — гасим экран загрузки
  worldBuilding = false
}
void buildWorldFor(uiMode)
hud.onModePick = (mode) => {
  if (playing || mode === uiMode) return
  uiMode = mode
  void buildWorldFor(mode)
}

// Pointer lock comes from the join/respawn clicks plus the relock listeners
// above; no dedicated canvas-click path is needed.

// Input stream to the server: ~30/s, latest keys + view angles. Пока хакер
// в деке — тело стоит: ни input, ни fire не отправляем (ГДД §12.1).
// Мгновенный flush при смене контрольного состояния (pointerdown/смена
// сектора/keydown-keyup) — не ждём следующего слота 30 Гц, иначе короткий
// тач-тап двигает тело уже после отпускания пальца (ГДД §15.13). Слот по
// таймеру — fallback keepalive; серверный кламп 60/с (§15.4) не страдает:
// флешей не больше одного на изменение.
let lastInputSentAt = 0
/** §15.36 (ревебр owner «ходить по уровню и при этом смотреть из камеры —
 *  шиза»): любое ДВИЖЕНИЕ мгновенно выбрасывает из V-вида в meatview.
 *  Центральный чокпойнт — этот флош: сюда приходят и WASD-keydown, и смена
 *  сектора стика (§15.13), поэтому правило симметрично десктопу и тачу.
 *  Rising-edge: клавиши, удержанные ДО открытия вида (открыл КАМЕРЫ на ходу)
 *  не выбрасывают — выброс на следующем нажатии после нейтрали. */
let camMoveWas = false
let lastRelayFireAt = 0 // кооп: темп стрельбы по реле (§18.5)
function sendInputNow(): void {
  if (!playing || hackview.active || coopUI.modal) return // кооп: модальный оверлей = тело стоит
  const mv = controls.keys.w + controls.keys.a + controls.keys.s + controls.keys.d > 0
  if (camView.active && mv && !camMoveWas) camView.close()
  camMoveWas = mv
  lastInputSentAt = performance.now()
  // Touch ДЕЙСТВИЕ — edge как у Space: 1 в ближайший тик (сервер видит rising
  // edge interact); controls.keys.interact при этом остаётся 0 (§15.1).
  // §13.7: под видом камеры edge тоже гасится (тот же класс, что Space).
  if (touch !== null)
    controls.keys.interact = camView.active ? 0 : touch.consumeInteract()
  sock.sendInput(controls.keys, controls.yaw, controls.pitch)
}
window.setInterval(() => {
  if (performance.now() - lastInputSentAt >= INPUT_INTERVAL_MS / 2) sendInputNow()
}, INPUT_INTERVAL_MS)
controls.onActivity = sendInputNow
if (touch !== null) touch.onActivity = sendInputNow

engine.runRenderLoop(() => {
  const nowSec = performance.now() / 1000
  const serverNow = buffer.serverNow()
  const states = buffer.playersAt(serverNow - RENDER_DELAY_MS)

  // Own body is never rendered; the camera rides the interpolated snapshot.
  const me = myId !== null ? states.get(myId) : undefined
  if (me !== undefined) camera.position.set(me.x, me.y + EYE_HEIGHT, me.z)
  // Babylon's rotation.x is positive-DOWN; the wire pitch is positive-UP
  // (GDD §9.2) — negate or every shot sent to the server aims mirrored.
  camera.rotation.x = -controls.pitch
  camera.rotation.y = controls.yaw

  // §13.7 живой вид камер: пока открыт, рисуем сцену камерой камеры вместо
  // своей (одна сцена, подмена activeCamera — бесплатно). Управление телом
  // остаётся: это монитор охраны, можно идти и смотреть.
  camView.apply()
  scene.activeCamera = camView.visible ? camView.camera : camera
  syncCamOverlay()
  camSyncWatching()
  // §13.7 REC-мигание: модель «пишущей» камеры (в которую смотрят — fullscreen
  // V или панели деки) пульсирует LED 1 Гц — видно с земли, что её наблюдают.
  propsView?.setViewing(camView.active && camView.currentId ? [camView.currentId] : camView.visiblePanels.keys())
  // §13.7 (плейтест 2026-11-20 «в режиме V вертишь mlook, дезориентация на
  // выходе»): под видом камеры look тела заморожен — мышь крутит не тело
  // (его yaw сохраняется, выход в ту же сторону), а WASD ходит по-прежнему
  // (GDD «монитор охраны»). frozen иерархичен: hackview/menu держат свой
  // флаг сами, камерный снимается только когда они не активны.
  if (camView.active) controls.frozen = true
  else if (!hackview.active && !menuOpen) controls.frozen = false

  views.sync(states, myId)

  // Анимация дверей пропсов: шаг по реальному кадру (клэмп от табов в фоне).
  propsView?.tick(Math.min(0.1, engine.getDeltaTime() / 1000))

  const alive = me?.meta.alive === true
  if (playing && !alive && camView.active) camView.close() // смерть выбивает из камер

  // Подсказка джек-ина: хакер в 2 м от терминала / 8 м от радио (ГДД §12.1).
  // Ховер-метка пропса под прицелом (switch/терминал/радио/дверь).
  if (playing && alive && !hackview.active && propsView !== null) {
    const fwd = camera.getDirection(Vector3.Forward())
    hud.propLabel(
      // §13.7: в V-режиме — «вид камеры», тултип тела не показываем (1/2)
      camView.active
        ? null
        : propsView.propAt({ x: camera.position.x, y: camera.position.y, z: camera.position.z }, { x: fwd.x, y: fwd.y, z: fwd.z }, 24),
    )
  } else {
    hud.propLabel(null)
  }

  // Edge-индикаторы навигации (§15.14, плейтест: «треугольники по краям
  // экрана с подписями… если на объект смотрим — не показывать»): ближайшие
  // объекты ВНЕ поля зрения — маленький цветной треугольник на краю экрана
  // с подписью id (CAM1, V1, D1… NETSAFE). Цвет — по типу объекта.
  // PHYSAFE — всегда (гонка за сейфом); несущему — БАЗА его команды.
  {
    const items: { label: string; color: string; left: number; top: number; deg: number }[] = []
    if (playing && propsView !== null && !hackview.active) {
      const targets = propsView.navTargets()
      const carrying = latestMeta.get(myId ?? -1)?.safe === true
      if (carrying) {
        const b = world?.baseOf(myTeam)
        if (b !== undefined && b !== null) targets.push({ id: 'БАЗА', kind: 'base', x: b.x, y: camera.position.y, z: b.z })
      }
      const fwd = camera.getDirection(Vector3.Forward())
      const right = camera.getDirection(Vector3.Right())
      const up = camera.getDirection(Vector3.Up())
      const tanHalf = Math.tan(camera.fov / 2)
      const aspect = engine.getRenderWidth() / engine.getRenderHeight()
      const W = engine.getRenderWidth()
      const H = engine.getRenderHeight()
      const margin = 30
      const cand: { t: (typeof targets)[number]; r: number; u: number; d2: number }[] = []
      for (const t of targets) {
        // Кооп (§18.2, ревью «мешанина из стрелок»): устройства других
        // этажей — шум (EMP10 с улицы); цели — только текущего этажа
        if (GAME_MODE === 'coop' && latestCoop !== null && Math.abs(t.y - camera.position.y) > 5.5) continue
        const dx = t.x - camera.position.x
        const dy = t.y - camera.position.y
        const dz = t.z - camera.position.z
        const f = dx * fwd.x + dy * fwd.y + dz * fwd.z
        const r = dx * right.x + dy * right.y + dz * right.z
        const u = dx * up.x + dy * up.y + dz * up.z
        // В поле зрения (и перед носом, не за спиной) — не показываем
        if (f > 0.5 && Math.abs(r / f / (tanHalf * aspect)) < 0.98 && Math.abs(u / f / tanHalf) < 0.92) continue
        cand.push({ t, r, u, d2: dx * dx + dy * dy + dz * dz })
      }
      cand.sort((a, b) => a.d2 - b.d2)
      const shown: typeof cand = []
      for (const c of cand) {
        const always = c.t.kind === 'physafe' || c.t.id === 'БАЗА'
        if (shown.length < 6 || always) shown.push(c)
      }
      for (const c of shown.slice(0, 8)) {
        // направление на краю экрана: (rightDot, -upDot) — экранная Y вниз
        const nx = c.r
        const ny = -c.u
        const len = Math.hypot(nx, ny)
        if (len < 1e-6) continue
        const dirX = nx / len
        const dirY = ny / len
        const t = Math.min((W / 2 - margin) / Math.max(Math.abs(dirX), 1e-6), (H / 2 - margin) / Math.max(Math.abs(dirY), 1e-6))
        const deg = (Math.atan2(dirX, -dirY) * 180) / Math.PI
        items.push({
          label: c.t.kind === 'safe' ? 'NETSAFE' : c.t.id.toUpperCase(),
          color: NAV_COLOR[c.t.kind] ?? '#cfeeff',
          left: W / 2 + dirX * t,
          top: H / 2 + dirY * t,
          deg,
        })
      }
    }
    hud.setNav(items)
  }

  // Указатель цели этажа коопа (§18.10, ревью владельца «надо понимать,
  // что делать на уровне»): шлюз не вскрыт → на входе — терминал-архив
  // (копия №7), дальше — шлюз; вскрыт → точка спуска. Цель в поле зрения —
  // маркер над точкой; вне поля — на краю экрана, как edge-индикаторы.
  {
    let goal: { x: number; y: number; z: number; label: string } | null = null
    const coop = latestCoop
    if (GAME_MODE === 'coop' && playing && alive && !hackview.active && !camView.active && coop !== null && world?.floors) {
      const fl = world.floors.find((x) => x.n === coop.floor)
      if (!coop.exit && coop.floor === 1) {
        const a = propsView?.navTargets().find((t) => t.kind === 'archive')
        if (a !== undefined) goal = { x: a.x, y: a.y, z: a.z, label: 'КОПИЯ №7 — ДИАЛОГ' }
      } else if (!coop.exit && fl?.goal !== undefined) {
        goal = { x: fl.goal[0], y: fl.goal[1], z: fl.goal[2], label: 'ШЛЮЗ — ВСКРЫТЬ' }
      } else if (fl?.down !== undefined) {
        goal = { x: fl.down[0], y: fl.down[1], z: fl.down[2], label: 'СПУСК ВНИЗ' }
      }
    }
    coopUI.setGoal(null)
    if (goal !== null && camera !== null) {
      const dx = goal.x - camera.position.x
      const dy = goal.y - camera.position.y
      const dz = goal.z - camera.position.z
      const dist = Math.hypot(dx, dy, dz)
      const text = `${goal.label} · ${Math.round(dist)} М`
      const fwd = camera.getDirection(Vector3.Forward())
      const right = camera.getDirection(Vector3.Right())
      const up = camera.getDirection(Vector3.Up())
      const f = dx * fwd.x + dy * fwd.y + dz * fwd.z
      const r = dx * right.x + dy * right.y + dz * right.z
      const u = dx * up.x + dy * up.y + dz * up.z
      const tanHalf = Math.tan(camera.fov / 2)
      const aspect = engine.getRenderWidth() / engine.getRenderHeight()
      const W = engine.getRenderWidth()
      const H = engine.getRenderHeight()
      const margin = 36
      const inView = f > 0.5 && Math.abs(r / f / (tanHalf * aspect)) < 0.98 && Math.abs(u / f / tanHalf) < 0.92
      let left = 0
      let top = 0
      let deg = 180
      if (inView) {
        // над точкой: маркер по проекции, треугольник остриём вниз
        left = W / 2 + (r / f / (tanHalf * aspect)) * (W / 2)
        top = H / 2 - (u / f / tanHalf) * (H / 2) - 26
        deg = 180
      } else {
        // край экрана в сторону цели (экранная Y вниз)
        const nx = r
        const ny = -u
        const len = Math.hypot(nx, ny)
        if (len > 1e-6) {
          const dirX = nx / len
          const dirY = ny / len
          const t = Math.min((W / 2 - margin) / Math.max(Math.abs(dirX), 1e-6), (H / 2 - margin) / Math.max(Math.abs(dirY), 1e-6))
          left = W / 2 + dirX * t
          top = H / 2 + dirY * t
          deg = (Math.atan2(dirX, -dirY) * 180) / Math.PI
        }
      }
      coopUI.setGoal({ left, top, deg, text })
    }
  }

  let hint: string | null = null
  let hintError = false
  if (playing && alive && !matchOver && !hackview.active && !camView.active && propsView !== null && me !== undefined) {
    // Цель подсказки — с учётом взгляда (§15.12): вне радиуса подсказываем ту
    // точку, в которую смотрим, а не ту, что осталась за спиной.
    const hf = camera.getDirection(Vector3.Forward())
    const near = propsView.nearestJackPoint(me.x, me.z, { x: hf.x, y: hf.y, z: hf.z }, me.y)
    // Не-хакер жмёт «действие» у устройства — тултип мигает красным, чтобы
    // было видно, в чём косяк (плейтест 2026-11-17). Edge по interact покрывает
    // и SPACE, и мобильную кнопку (обе идут через controls.keys.interact).
      const it = controls.keys.interact
    // §16.7: space у клавиатуры замка перехвачен ДО отправки (interceptor,
    // см. ниже) — здесь только подсказка; у двери — обычный джек-ин.
    const kp = propsView.nearestKeypad(me.x, me.z, me.y)
    if (it === 1 && prevInteractUi === 0 && myCls !== 'hacker' && near !== null && near.dist <= 2) {
      jackErrorUntil = performance.now() + 1200
    }
    prevInteractUi = it
    const kpHint = kp !== null && kp.dist <= 2 ? kp : null
    if (kpHint !== null) {
      hint = `${IS_TOUCH ? 'ДЕЙСТВИЕ' : 'SPACE'} — КЛАВИАТУРА // ЗАМОК ${kpHint.door.toUpperCase()}`
    } else if (near !== null) {
      const label = near.label
      if (myCls !== 'hacker') {
        // «Только хакер» — вплотную (2 м), издалека подсказка не нужна
        // (плейтест M2-2), чтобы не засорять HUD чужим классом.
        if (near.dist <= 2) hint = `ДЖЕК-ИН // ${label} — ТОЛЬКО ХАКЕР`
      } else if (near.dist <= near.range) {
        hint = near.label.startsWith('ЗАМОК ')
          ? `${IS_TOUCH ? 'ДЕЙСТВИЕ' : 'SPACE'} — КЛАВИАТУРА // ${label}`
          : `${IS_TOUCH ? 'ДЕЙСТВИЕ' : 'SPACE'} — ДЖЕК-ИН // ${label}`
      } else {
        hint = `${label} — ${Math.round(near.dist)} м (РАДИУС ${Math.round(near.range)} М)`
      }
    }
  }
  if (performance.now() < jackErrorUntil && hint !== null) {
    hintError = true
  }
  // §12.1 «дорогой вход»: свежий jackprog перекрывает подсказку прогрессом
  // канала (фон строки — полоска 0..1); 1.5 с без апдейта = канал сорван,
  // показываем обычную подсказку.
  let channelProgress = -1
  if (jackChannel !== null) {
    if (performance.now() - jackChannel.at < 1500) {
      hint = `УСТАНОВКА КАНАЛА // ${jackChannel.dev.toUpperCase()} — ${Math.max(0, jackChannel.s).toFixed(1)} С`
      channelProgress = 1 - Math.max(0, jackChannel.s) / 6 // §12.1: канал 6 с
    } else {
      jackChannel = null
    }
  }
  hud.jackinHint(hint, channelProgress, hintError)
  // §16.5: таймер «до смены кода» в паде — из последнего keyLeft снапшота,
  // локально вычитаем прошедшее, чтобы он шёл секундами без 30 Гц пересылки.
  if (codePad !== null && keyLeftMs >= 0 && lastSnapAt > 0) {
    const msAge = performance.now() - lastSnapAt
    const left = Math.max(0, keyLeftMs - msAge)
    const mm = Math.floor(left / 60000)
    const ss = Math.floor((left % 60000) / 1000)
    codePad.timer.textContent = `ДО СМЕНЫ КОДА ${mm}:${String(ss).padStart(2, '0')}`
    codePad.timer.classList.toggle('soon', left < 20000)
  }

  let fired = false
  // Авто-зум снайпера: враг в конусе ~25°, ближе 20 м и в прямой видимости
  // (за стеной или через полкарты зум не включается).
  let enemyInFov = false
  if (playing && alive && myCls === 'sniper' && world !== null) {
    const fwd = camera.getDirection(Vector3.Forward())
    for (const p of states.values()) {
      if (p.id === myId || !p.meta.alive || p.meta.team === myTeam) continue
      const dx = p.x - camera.position.x
      const dy = p.y + 0.9 - camera.position.y
      const dz = p.z - camera.position.z
      const d = Math.hypot(dx, dy, dz)
      if (d > SNIPER_ZOOM_RANGE) continue
      if (d >= 1e-6) {
        if ((dx * fwd.x + dy * fwd.y + dz * fwd.z) / d <= SNIPER_FOV_COS) continue
        if (world.rayHit(camera.position.x, camera.position.y, camera.position.z, dx / d, dy / d, dz / d, d - 0.1) !== null) continue
      }
      enemyInFov = true
      break
    }
  }
  scope.update(performance.now(), myCls, enemyInFov)
  hud.scope(scope.engaged)

  // Снайпер стреляет только в зуме, зум — сразу при появлении врага в прямой
  // видимости; выстрел — после 0.1 с удержания (ГДД §3.3). В hacker view
  // автоогонь отключён (тело беззащитно стоит у терминала).
  if (
    playing &&
    alive &&
    !matchOver &&
    !hackview.active &&
    !coopUI.modal && // кооп: модальный оверлей — автоогонь выключен
    !camView.active && // §13.7: из камеры не стреляем — тело стреляет из своего места
    (controls.locked || touch?.aiming === true) && // touch-гейт вместо pointer lock (§15.1)
    world !== null &&
    (myCls !== 'sniper' || scope.armed)
  ) {
    const enemies: TargetBox[] = []
    for (const p of states.values()) {
      if (p.id === myId || !p.meta.alive || p.meta.team === myTeam) continue
      enemies.push({
        min: [p.x - PLAYER_HALF_WIDTH, p.y, p.z - PLAYER_HALF_WIDTH],
        max: [p.x + PLAYER_HALF_WIDTH, p.y + PLAYER_HEIGHT, p.z + PLAYER_HALF_WIDTH],
      })
    }
    const dir = camera.getDirection(Vector3.Forward())
    // Закрытые двери — блокаторы автоогня: не цеплять врагов за ними.
    const doorBlockers = propsView?.closedDoorBoxes().map((b) => ({ min: b.min, max: b.max })) ?? []
    fired = autofire.update(nowSec, myCls, camera.position, dir, enemies, world, doorBlockers)
    if (fired) sock.sendFire(controls.yaw, controls.pitch)
    // Кооп §18.5 (ревью владельца «навожусь и нихрена не расстреливается»):
    // автоогонь ловит только игроков — по реле бьём прицелом: прицел на
    // ящике и LOS до него чист → fire с темпом оружия класса.
    if (
      !fired &&
      GAME_MODE === 'coop' &&
      propsView !== null &&
      world !== null
    ) {
      const relT = relayRayT(camera.position.x, camera.position.y, camera.position.z, dir.x, dir.y, dir.z, propsView.relayBoxes(), 30)
      if (relT !== null) {
        const wallT = world.rayHit(camera.position.x, camera.position.y, camera.position.z, dir.x, dir.y, dir.z, relT + 0.05)
        if (wallT === null) {
          const iv = CLASS_BY_KEY[myCls].fireInterval
          if (nowSec * 1000 - lastRelayFireAt >= iv) {
            lastRelayFireAt = nowSec * 1000
            sock.sendFire(controls.yaw, controls.pitch)
          }
        }
      }
    }
  } else {
    autofire.lockedOn = false
  }
  hud.crosshairLocked(autofire.lockedOn)
  // §13.7: в виде камеры прицела нет (стрелять из камеры нельзя) — прячем.
  document.body.classList.toggle('camview-on', camView.active)

  effects.update(nowSec)

  if (minimap !== null) {
    const allies: { x: number; z: number }[] = []
    for (const p of states.values()) {
      if (p.id === myId || !p.meta.alive || p.meta.team !== myTeam) continue
      allies.push({ x: p.x, z: p.z })
    }
    const nowMs = performance.now()
    for (const [id, sp] of camSpotted) if (nowMs - sp.at > 3000) camSpotted.delete(id)
    while (shotReports.length > 0 && nowMs - shotReports[0].at > 1500) shotReports.shift()
    const marks: MiniMark[] = []
    for (const sp of camSpotted.values()) marks.push({ x: sp.x, z: sp.z, kind: 'cam', alpha: 1 - (nowMs - sp.at) / 3000 })
    for (const r of shotReports) marks.push({ x: r.x, z: r.z, kind: 'report', alpha: (1 - (nowMs - r.at) / 1500) * (1 - Math.min(1, r.d / 28)), yaw: r.yaw })
    minimap.draw(
      me !== undefined ? { x: me.x, z: me.z, y: me.y, yaw: controls.yaw } : null,
      allies,
      myTeam,
      propsView?.miniProps() ?? [],
      cyberMapOn && myCls === 'hacker' && scanDevs.size > 0
        ? {
            myId,
            ownTeam: myTeam,
            teamOf: (id) => latestMeta.get(id)?.team ?? null,
            devices: [...scanDevs.values()],
          }
        : null,
    )
  }

  hud.tick(serverNow)
  if (fpsChip !== null && nowSec - lastFpsAt >= 1) {
    lastFpsAt = nowSec
    fpsChip.textContent = `${Math.round(engine.getFps())} FPS`
  }
  scene.render()
  // §13.7: живые кадры в панелях камер (сплит: несколько). 2 Гц — совпадает
  // с подписью «КАДР 2 Гц» и дороже per-frame не выглядит: на каждый уникальный
  // кам — доп. scene.render() той же камерой (applyFor меняет позу activeCamera),
  // блит во все canvas этой камеры. После — на следующем кадре activeCamera
  // восстановится вверху цикла (fullscreen-V приоритетнее панелей).
  if (camView.visiblePanels.size > 0 && !camView.active) {
    const t = performance.now()
    // §13.7 M6 (плейтест «автопатруль — медленно и рывками»): статичная
    // камера живёт на 2 Гц («КАДР 2 Гц»), но если yaw движется (патруль
    // сервера / доворот союзника) — 15 Гц, иначе кадр прыгает по полосе.
    let moving = false
    for (const id of camView.visiblePanels.keys()) {
      const pose = camView.poseOf(id)
      const prev = camPumpYaw.get(id)
      if (pose !== null && prev !== undefined && Math.abs(pose.yaw - prev) > 0.01) moving = true
    }
    if (t - camPumpAt >= (moving ? 66 : 500)) {
      camPumpAt = t
      for (const [id, cvs] of camView.visiblePanels) {
        if (!camView.applyFor(id)) continue
        const pose = camView.poseOf(id)
        if (pose !== null) camPumpYaw.set(id, pose.yaw)
        scene.render()
        for (const cv of cvs) {
          const ictx = cv.getContext('2d')
          if (ictx !== null) ictx.drawImage(canvas, 0, 0, cv.width, cv.height)
        }
      }
    }
  }
})

window.addEventListener('resize', () => {
  engine.resize()
})

// E2E/debug hook: browser automation can aim, fire and inspect state without
// reaching into module internals.
declare global {
  interface Window {
    __hs?: {
      controls: Controls
      sock: GameSocket
      camera: FreeCamera
      players: () => Map<number, SnapPlayer>
      shots: () => ShotMsg[]
      hackview: HackView
      camView: CamView
      propsView: PropsView | null
      doorAngle: (id: string) => number | null
      cyberMap: () => { on: boolean; devices: Map<string, MiniCyberDev> } // M3 §13.8
      updateWatch?: boolean
    }
  }
}
window.__hs = {
  controls,
  sock,
  camera,
  players: () => latestMeta,
  shots: () => [...debugShots],
  hackview,
  camView,
  propsView: null, // ставится после загрузки карты
  doorAngle: (id) => propsView?.doorAngle(id) ?? null,
  cyberMap: () => ({ on: cyberMapOn && myCls === 'hacker', devices: scanDevs }),
  updateWatch: true, // auto-reload после пердеплоя (M4)
}

// M4: авто-обновление вкладки после пердеплоя клиента (см. модуль).
startUpdateWatch()
