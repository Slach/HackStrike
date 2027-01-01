// HackStrike client — M1 FPS core.
//
// main.ts is glue only: net.ts feeds parsed messages in, the frame loop
// interpolates snapshots ~100 ms in the past (no client prediction, GDD §9.1)
// and drives camera / remote players / auto-fire / HUD / minimap. The server
// is the single source of truth for positions, HP, damage and score.

import { Engine } from '@babylonjs/core/Engines/engine'
import { Vector3 } from '@babylonjs/core/Maths/math.vector'
import type { FreeCamera } from '@babylonjs/core/Cameras/freeCamera'

import { gameMode, GameSocket, modeUrl } from './net'
import type { Cls, CoopSnap, GameMode, ServerMessage, SnapPlayer } from './net'
import { bindCode, bindLabel, binds } from './keybinds'
import { startUpdateWatch } from './updatewatch'
import { initAnalytics } from './analytics'
import { createScene } from './scene'
import { fetchMap, MapWorld } from './map'
import {
  EYE_HEIGHT,
  PLAYER_HALF_WIDTH,
  AI_DEFENDER_ID,
  AI_DEFENDER_NAME,
  displayName,
  PLAYER_HEIGHT,
  PlayerViews,
  SnapshotBuffer,
} from './players'
import { Controls } from './controls'
import { AutoFire, Effects, Scope, type TargetBox } from './combat'
import { fetchAuthState, googleLoginUrl, logoutGoogle } from './auth'
import { EXTRACT_LORE, Hud } from './hud'
import { Minimap } from './minimap'
import type { MiniCyberDev, MiniMark } from './minimap'
import { PropsView } from './props'
import { CamView } from './camview'
import { HackView } from './hackview'
import { CoopUI, relayRayT, relayExposed } from './coop'
import { CLASS_BY_KEY } from './classes'
import { IS_TOUCH, TouchOverlay, startKeyboardTracker, enterLandscapeFullscreen, exitLandscapeFullscreen, preventPageZoom } from './mobile'
import { setDiag, maybeInstallFromUrl, setDiagSender } from './inputdiag'
import { initI18n, t, setStripKeyHints } from './i18n'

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

// Локализация: lang документа + перевод размеченной статики index.html
// до первого кадра join-экрана.
setStripKeyHints(IS_TOUCH) // на таче «ЗАКРЫТЬ [ESC]» → «ЗАКРЫТЬ»: клавиатуры нет
initI18n()
initAnalytics() // §19.6: первичное открытие + UTM-метки
const hud = new Hud()
const controls = new Controls(canvas)
controls.setBinds(binds()) // назначение клавиш (§15.53)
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
// §16.7/§18.6 (плейтест 2026-12-31): позиции клавиатур — пад сам закрывается,
// когда игрок с ним отошёл (пад живёт без pointer lock; унесённый пад бил
// «слишком далеко от клавиатуры» у другой двери)
const keypadPos = new Map<string, readonly [number, number, number]>()
const PAD_RANGE = 2.5 // м, как на сервере: jackTerminalRadius + 0,5
let codePad: { dev: string; kp: string; kpAt: readonly [number, number, number] | null; min: boolean; expand: () => void; wrap: HTMLElement; status: HTMLElement; timer: HTMLElement; frozenUntil: number; freeze: (sec: number) => void; throttle: (sec: number) => void; showResult: (ok: boolean, match?: number, mask?: boolean[], open?: boolean, freezeSec?: number) => void; minimize: () => void } | null = null
// закрытие пада извне (джек-ин/смерть/конец матча): локальная close()
// внутри openCodePad регистрируется сюда — конфликт клавиатуры (§16.7:
// пад держит window-capture keydown и глотает цифры/Enter/Esc деки)
let codePadClose: (() => void) | null = null
function closeCodePad(): void {
  codePadClose?.()
}
/** §16.7 (owner 2026-12-31): ДЕЙСТВИЕ при открытом паде — свернуть/развернуть,
 *  не джек-ин. Общий путь Space (десктоп) и кнопки ДЕЙСТВИЕ (тач). */
function toggleCodePad(): void {
  const c = codePad
  if (c === null) return
  if (c.min) c.expand()
  else c.minimize()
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
 *  Ответ сервера `code` рисует ОК/НЕВЕРНО + «N/k цифр на месте» — подсказка:
 *  N цифр из k стоят на СВОИХ местах (Fallout-style). k — длина кода замка
 *  из карты (§18.6: арена и шлюзы — 4, шахта лифта — 6). После неверного
 *  кода панель может быть заморожена (freeze, сек): ввод блокируется, в
 *  шапке идёт отсчёт — перебор не ускоряется толпой. */
function openCodePad(dev: string, kp: string, len = 4): void {
  if (codePad !== null) return
  const kpAt = dev === 'physafe' ? null : (keypadPos.get(kp) ?? null)
  const wrap = document.createElement('div')
  wrap.className = 'codepad'
  const title = document.createElement('div')
  title.className = 'codepad-title'
  // двухстрочная шапка (плейтест: «таймера не видно»):
  //   ЗАМОК D3
  //   ДО СМЕНЫ КОДА 01:59
  title.textContent = dev === 'physafe' ? t('pad.titleSafe') : t('pad.titleLock', { dev: dev.toUpperCase() })
  const timer = document.createElement('div')
  timer.className = 'codepad-timer'
  title.append(timer)
  const x = document.createElement('button')
  x.className = 'codepad-x'
  x.textContent = '×'
  x.addEventListener('click', () => close())
  const disp = document.createElement('div')
  disp.className = 'codepad-display'
  // rev 2026-11-30: разряды — отдельные спаны, чтобы маска от сервера
  // подсвечивала угаданные цифры НА ИХ МЕСТАХ (анти-флуд 2 с не трогали)
  const cells = Array.from({ length: len }, () => {
    const c = document.createElement('span')
    c.className = 'codepad-cell'
    disp.append(c)
    return c
  })
  const status = document.createElement('div')
  status.className = 'codepad-status'
  status.textContent = t(IS_TOUCH ? 'pad.hintTouch' : dev === 'physafe' ? 'pad.hintTake' : 'pad.hint')
  const grid = document.createElement('div')
  grid.className = 'codepad-grid'
  // разряды — по местам (просьба владельца 2026-12-19 «сбрасывай только
  // неправильные»): после неверного кода угаданные цифры остаются на своих
  // позициях и заблокированы, остальные стираются — новый ввод заполняет
  // только свободные разряды
  let slots: string[] = Array.from({ length: len }, () => '')
  let locked: boolean[] = Array.from({ length: len }, () => false)
  let triedCode = '' // что ушло на сервер последним submit'ом
  let won = false // код принят — все разряды рисуем зелёными (win), не жёлтыми
  let frozenUntil = 0 // performance.now(), до которого панель заморожена (§18.6)
  let countTimer = 0 // отсчёт разморозки в строке статуса
  let countBase = '' // текст перед отсчётом («НЕВЕРНО — 2/4…»)
  // §16.7 (рев. 2027-01-01): анти-флуд «СЛИШКОМ ЧАСТО» тоже тикает
  // остатком окна (2 → 1 → 0), ввод цифр на это время заблокирован
  let waitUntil = 0 // performance.now(), до которого действует анти-флуд
  let waitTimer = 0 // интервал отсчёта анти-флуда
  let waitGen = 0 // поколение: новый отсчёт/закрытие гасит старый тик
  const filled = (): number => slots.filter((d) => d !== '').length
  const draw = (): void => {
    for (let i = 0; i < len; i++) {
      const c = cells[i]
      c.textContent = slots[i] === '' ? '·' : slots[i]
      // класс пересоздаём каждый draw — анимация «встала на место»
      // переигрывается на каждой новой попытке
      // класс пересоздаём каждый draw — анимация «встала на место»
      // переигрывается на каждой новой попытке; win (зелёный) старше
      // placed (жёлтый): правильный код перекрашивает все разряды
      c.className = 'codepad-cell' + (won ? ' win' : locked[i] ? ' placed' : '')
    }
  }
  const stopCount = (): void => {
    window.clearInterval(countTimer)
    countTimer = 0
  }
  const stopWait = (): void => {
    waitGen++
    window.clearInterval(waitTimer)
    waitTimer = 0
  }
  // видимый отсчёт анти-флуда (§16.7): «СЛИШКОМ ЧАСТО — ПОДОЖДИ 2 С → 1 С»,
  // каждые 250 мс; по нулю отдаём панель и возвращаем подсказку. Остаток окна
  // присылает сервер (`wait`), без поля (старый сервер) считаем от 2 с.
  const startWait = (sec: number): void => {
    stopWait()
    const gen = waitGen
    const until = performance.now() + Math.max(1, sec) * 1000
    waitUntil = until
    const tick = (): void => {
      if (gen !== waitGen || codePad === null || codePad.dev !== dev) return
      const left = Math.ceil((until - performance.now()) / 1000)
      if (left <= 0) {
        window.clearInterval(waitTimer)
        waitTimer = 0
        waitUntil = 0
        status.textContent = t(IS_TOUCH ? 'pad.hintTouch' : dev === 'physafe' ? 'pad.hintTake' : 'pad.hint')
        status.className = 'codepad-status'
        return
      }
      status.textContent = t('pad.tooOften', { s: left })
      status.className = 'codepad-status bad'
    }
    tick()
    waitTimer = window.setInterval(tick, 250)
  }
  // видимый отсчёт до разморозки: «НЕВЕРНО — 2/4 · ПАНЕЛЬ ЗАМОРОЖЕНА · 3 С»,
  // каждую секунду число уменьшается, по нулю — «ПАНЕЛЬ ГОТОВА»
  const startCountdown = (sec: number): void => {
    frozenUntil = performance.now() + sec * 1000
    stopCount()
    const tick = (): void => {
      if (codePad === null || codePad.dev !== dev) {
        stopCount()
        return
      }
      const left = Math.ceil((frozenUntil - performance.now()) / 1000)
      status.className = 'codepad-status bad'
      if (left <= 0) {
        stopCount()
        status.textContent = t('pad.ready')
        status.className = 'codepad-status'
        // §16.7 (плейтест 2026-12-31): заморозка снята — плашку и затемнение
        // ячеек убираем, чип возвращает свою подсказку
        wrap.classList.remove('frozen')
        if (min) restore.textContent = t(IS_TOUCH ? 'pad.minimizedTouch' : 'pad.minimized')
        return
      }
      // подсказка заморозки — крупная плашка в паде (строку в 10 px под
      // клавиатурой не читали: «панель заморожена» для игрока — «не вводится»)
      wrap.classList.add('frozen')
      status.textContent = (countBase === '' ? '' : countBase + ' · ') + t('pad.frozenTimer', { s: left })
      if (min) restore.textContent = t('pad.frozenTimer', { s: left }) // отсчёт виден и в чипе
    }
    tick()
    countTimer = window.setInterval(tick, 250)
  }
  // §16.7 (owner 2026-12-31 «пока вышел из пада — убили»): пад открывается
  // и живёт БЕЗ отпускания pointer lock — прицел и стрельба работают, ввод с
  // клавиатуры. Выход — Space (сворачивает в чип, набор сохраняется) или
  // цифра/ДЕЙСТВИЕ разворачивают обратно. Esc под захватом браузер съедает
  // (ушёл бы только захват) — потому выход не по Esc.
  let min = false
  const restore = document.createElement('span')
  restore.className = 'codepad-restore'
  restore.textContent = t(IS_TOUCH ? 'pad.minimizedTouch' : 'pad.minimized')
  const applyMin = (): void => {
    wrap.classList.toggle('min', min)
  }
  const close = (): void => {
    window.removeEventListener('keydown', onKey, true)
    stopCount()
    stopWait()
    waitUntil = 0
    wrap.remove()
    codePad = null
    codePadClose = null
    // пад закрыт — вернуть захват, если он был отпущен (Esc/потеря фокуса)
    canvas.requestPointerLock?.()
  }
  wrap.addEventListener('click', (e) => {
    // тач: свёрнутый чип разворачивается тапом (Space на таче нет)
    if (min && e.target !== x) {
      min = false
      applyMin()
    }
  })
  const submit = (): void => {
    if (filled() < len) {
      status.textContent = len === 4 ? t('pad.needDigits4') : t('pad.needDigitsN', { n: len })
      status.className = 'codepad-status bad'
      return
    }
    sock.send({ t: 'enter', dev: kp, code: slots.join('') } as never)
    triedCode = slots.join('')
    slots = slots.map((d, i) => (locked[i] ? d : ''))
    draw()
    status.textContent = t('pad.checking')
    status.className = 'codepad-status'
    // сторожевой таймаут: ответ потерялся — не вешаем панель навсегда
    window.setTimeout(() => {
      if (codePad !== null && codePad.dev === dev && status.textContent === t('pad.checking')) {
        status.textContent = t('pad.noAnswer')
        status.className = 'codepad-status bad'
      }
    }, 4000)
  }
  const press = (k: string): void => {
    if (min) {
      // цифра по свёрнутому пада — продолжить ввод
      min = false
      applyMin()
    }
    if (k === 'TAKE') {
      // §16.6: PAD-кнопка взятия (space занят открытием пада, когда команда
      // знает код сейфа); сервер меряет дистанцию сам
      sock.send({ t: 'takesafe' })
      close()
      return
    }
    if (k === 'C') {
      won = false
      slots = Array.from({ length: len }, () => '')
      locked = Array.from({ length: len }, () => false)
      stopCount()
      frozenUntil = 0
      draw()
      status.textContent = t('pad.clear')
      status.className = 'codepad-status'
      return
    }
    if (k === '⌫') {
      for (let i = len - 1; i >= 0; i--) {
        if (slots[i] !== '' && !locked[i]) {
          slots[i] = ''
          break
        }
      }
      draw()
      return
    }
    if (k === 'OK') {
      if (performance.now() < waitUntil) return // анти-флуд ещё идёт (§16.7)
      submit()
      return
    }
    if (performance.now() < frozenUntil) return // панель заморожена (§18.6)
    if (performance.now() < waitUntil) return // анти-флуд: ждём отсчёт (§16.7)
    if (filled() >= len) return
    slots[slots.findIndex((d, i) => d === '' && !locked[i])] = k
    draw()
    if (filled() === len) submit() // как у настоящего замка: последняя цифра = ввод
  }
  const onKey = (e: KeyboardEvent): void => {
    if (codePad === null) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    // Space = свернуть/развернуть (autorepeat игнорируем: удержанная
    // клавиша не должна хлопать падом). Гасим здесь же — до Controls
    // (джек-ин по interact) событие не доходит
    if (e.code === bindCode('interact')) {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) toggleCodePad()
      return
    }
    // на десктопе сетка кнопок скрыта (ввод с клавиатуры): ВЗЯТЬ у сейфа — T
    if (e.key === 't' || e.key === 'T' || e.key === 'е' || e.key === 'Е') {
      e.preventDefault()
      e.stopPropagation()
      press('TAKE')
      return
    }
    const k = /^\d$/.test(e.key) ? e.key : e.key === 'Backspace' ? '⌫' : e.key === 'Enter' ? 'OK' : e.key === 'Delete' ? 'C' : null
    if (k === null) return
    e.preventDefault()
    e.stopPropagation() // цифры не уходят в хоткеи деки/игру
    press(k)
  }
  const keyLabel = (k: string): string => (k === 'OK' ? t('pad.open') : k)
  for (const k of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫', 'OK']) {
    const b = document.createElement('button')
    b.className = 'codepad-key' + (k === 'OK' ? ' ok' : k === 'C' || k === '⌫' ? ' clr' : '')
    b.textContent = keyLabel(k)
    b.addEventListener('click', () => press(k))
    grid.append(b)
  }
  if (dev === 'physafe') {
    // §16.6: у сейфа обе стратегии в одном паде — ввод кода (вскрытие на
    // месте) или забрать и нести на базу
    const take = document.createElement('button')
    take.className = 'codepad-key wide'
    take.textContent = t('pad.take')
    take.addEventListener('click', () => press('TAKE'))
    grid.append(take)
  }
  const head = document.createElement('div')
  head.className = 'codepad-head'
  head.append(title, restore, x)
  wrap.append(head, disp, grid, status)
  document.body.append(wrap)
  draw()
  window.addEventListener('keydown', onKey, true)
  codePadClose = close
  codePad = {
    dev,
    kp,
    kpAt,
    wrap,
    status,
    timer,
    frozenUntil: 0,
    get min() {
      return min // живое состояние: тогл читает его с объекта
    },
    minimize: () => {
      min = true
      applyMin()
    },
    expand: () => {
      min = false
      applyMin()
    },
    freeze: (sec) => {
      // ввод по замороженной панели: продолжаем показывать отсчёт
      stopWait()
      waitUntil = 0
      if (countTimer === 0) {
        countBase = ''
        startCountdown(sec)
      }
    },
    throttle: (sec) => {
      // анти-флуд (§16.7, рев. 2027-01-01): отсчёт остатка окна 2→1→0
      stopCount()
      startWait(sec)
    },
    showResult: (ok, match, mask, open, freezeSec) => {
      stopWait()
      waitUntil = 0
      if (ok) {
        // все разряды вернулись на места и стали зелёными (просьба владельца
        // 2026-12-29: жёлтый — «угадал цифру», зелёный — «код принят»)
        won = true
        locked = Array.from({ length: len }, () => true)
        slots = triedCode.split('')
        draw()
        if (dev === 'physafe') {
          // §16.6: верный код сейфа — канал «вскрываем 3 с» стартовал
          status.textContent = t('pad.correctBreach')
          status.className = 'codepad-status ok'
        } else {
          // §16.7 (плейтест): код-ТОГГЛ — повторный ввод ЗАКРЫВАЕТ и запирает
          // дверь. «ОТКРЫТО» только когда створка реально открылась, иначе
          // «ПРАВИЛЬНО» (сервер шлёт итоговое open; старый сервер — без поля).
          status.textContent = open === false ? t('pad.correctLocked') : t('pad.opened')
        }
        status.className = 'codepad-status ok'
        stopCount()
        window.setTimeout(() => {
          if (codePad !== null && codePad.dev === dev) close()
        }, 900)
      } else {
        won = false
        // угаданные разряды (маска от сервера, rev 2026-11-30) остаются на
        // местах, неверные стираются; старый сервер без маски — всё стёрто
        const m = mask ?? Array.from<boolean>({ length: len }).fill(false)
        locked = m.slice()
        slots = Array.from({ length: len }, (_, i) => (m[i] ? (triedCode[i] ?? '') : ''))
        draw()
        if (freezeSec !== undefined && freezeSec > 0) {
          countBase = t('pad.wrong', { m: match ?? 0, n: len })
          startCountdown(freezeSec)
        } else {
          stopCount()
          status.textContent = t('pad.wrong', { m: match ?? 0, n: len })
          status.className = 'codepad-status bad'
        }
      }
    },
  }
}

let myId: number | null = null
let myTeam = -1
let myCls: Cls = 'assault'
let playing = false // welcome received (join accepted)
let matchOver = false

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
let heistBarShown = false // §18.11: бар канала эвакуации сейчас на экране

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
    if (lastMyHp > me.hp) {
      hud.damageFlash()
      codePad?.minimize() // §16.7: под огнём пад сворачивается, прицел свободен
    } else if (lastMyHp > 0 && me.hp > lastMyHp && me.alive) {
      // §18.1: реген в коопе (+8 HP/с спустя 6 с без урона) — мигаем
      // полоской жизни; respawn с 0 сюда не попадает
      hud.regenPulse()
    }
    lastMyHp = me.hp
    // отошёл от клавиатуры с открытым (в т.ч. свёрнутым) падом — закрываем:
    // иначе набор «не вводится», а сервер отвечает «слишком далеко»
    if (codePad !== null && codePad.kpAt !== null && me.hp > 0) {
      const kpAt = codePad.kpAt
      const dx = me.x - kpAt[0]
      const dz = me.z - kpAt[2]
      if (dx * dx + dz * dz > PAD_RANGE * PAD_RANGE || Math.abs(me.y - kpAt[1]) > 3) {
        closeCodePad()
        hud.warn(t('pad.left'))
      }
    }
  }
  if (me !== undefined) {
    if (me.cls !== myCls) myCls = me.cls // сервер скорректировал класс
    hud.setWeapon(myCls === 'hacker' ? t('cls.hacker.weapon') : null)
  }
  if (snap.coop !== undefined) {
    latestCoop = snap.coop
    // Кооп (§18.12): HUD этажа — подпись и имя из данных карты
    const fname = world?.floors?.find((f) => f.n === snap.coop?.floor)?.name ?? ''
    coopUI.setSnap(snap.coop, fname)
    // §18.11: канал эвакуации — тот же бар, что у вскрытия сейфа (§16.6)
    const h = snap.coop.heist
    // §18.11: эвакуация возможна (heist.ready) — зона на улице меняет цвет;
    // не w: w=true с самого старта, зона «горела» до всяких весов
    propsView?.setExtractHot(h?.ready === true)
    if (h !== undefined && h.ch > 0) {
      heistBarShown = true
      hud.setChannel(h.mine, h.mine ? t('main.evacHold') : t('main.evac'), h.ch)
    } else if (h !== undefined && heistBarShown) {
      // канал кончился (победа или обрыв) — бар убрать
      heistBarShown = false
      hud.hideChannel()
    }
  }
  // Кооп (§18.2): на спауне — лицом к цели. Карман прибытия — тупик у
  // стены: чётный этаж (вход, −2, …) — шлюз на юге → взгляд на юг (yaw 0),
  // нечётный — на север (yaw π).
  if (gameMode() === 'coop' && me !== undefined && me.alive && !myWasAlive) {
    const f = 10 - Math.floor((me.y - 1) / 5 + 0.001)
    controls.setYaw(f % 2 === 0 ? 0 : Math.PI)
  }
  myWasAlive = me !== undefined && me.alive
  hud.setCarry(me?.safe === true) // §16.6: ноша PHYSAFE — постоянная плашка
  hud.setVitals(me !== undefined ? me.hp : 0, CLASS_BY_KEY[myCls].hp, CLASS_BY_KEY[myCls].label)
  hud.setScores(snap.scores, snap.timeLeft / 1000) // hud expects seconds, wire has ms
  hackview.setScores(snap.scores, snap.timeLeft / 1000)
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
        const killer = killerId >= 0 ? displayName(killerId, latestMeta.get(killerId)?.name) : '???'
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

  // Пауза между матчами (30 с, §16.6): сервер отдаёт полный таймер — это
  // НЕ сигнал «матч перезапущен». Раньше этот подскок прятал end-оверлей
  // через кадр после победы, и CRT-рестарт не играл никогда. Оверлей
  // живёт свои 30 с (END_RESTART_MS = matchRestartDelay) и прячется сам.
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
    hud.showDeath(t('hud.killfeed.trap'), msg.respawnAt, myCls)
  } else {
    const killer = msg.by >= 0 ? displayName(msg.by, latestMeta.get(msg.by)?.name) : '???'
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
  if (msg.reason === 'weights')
    reason = t('main.reasonWeights', { kills: msg.scores[0], losses: msg.scores[1] })
  else if (msg.reason === 'time' && gameMode() === 'coop')
    reason = t('main.reasonTimeCoop', { kills: msg.scores[0], losses: msg.scores[1] })
  else if (msg.reason === 'extract') reason = EXTRACT_LORE
  else if (msg.reason === 'time') reason = t('main.reasonTime')
  else if (msg.reason === 'frags') reason = t('main.reasonFrags')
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
// §18.8: надпись «ловушка активируется» — только о ловушке рядом (до 15 м)
coopUI.trapNear = (id) => propsView !== null && propsView.trapNear(id, camera.position.x, camera.position.y - EYE_HEIGHT, camera.position.z, 15)
coopUI.onChangeModal = () => {
  if (coopUI.modal) {
    controls.resetKeys()
    touch?.reset()
    // iOS Safari без Pointer Lock API: pointerLockElement там undefined, а не
    // null — проверка «!== null» звала несуществующий exitPointerLock и обрывала
    // открытие диалога (пустое окно, баг-репорт owner 2026-12-29)
    if (document.pointerLockElement) document.exitPointerLock()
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
        // §15.53: «Поведение» комнаты — как у сервера (вошёл в играющую компанию)
        if (msg.ff !== undefined && msg.diff !== undefined) hud.roomCfg(msg.ff === 1, msg.diff)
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
        // §13.9: действия ИИ — в лог деки, пока дека открыта
        if (msg.ev === 'ai' && hackview.active && msg.text !== undefined) hackview.logCoop(msg.text, msg.dev)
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
      case 'cfg': // §15.53: голосование прошло — комната сменила огонь по своим/сложность
        hud.roomCfg(msg.ff === 1, msg.diff)
        break
      case 'vote': // §15.53: предложение «Поведения» (моё или чужое)
        hud.vote(msg, msg.by === myId)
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
          const text = t('main.backoff', { mult: msg.mult, prog: msg.prog.toUpperCase(), eta: msg.eta, dev: msg.dev.toUpperCase() })
          if (hackview.active) hackview.onAlert(text)
          else hud.warn(text)
        }
        break
      case 'extract':
        // §16.9 extract (итерация 7): события PHYSAFE — общий телеграф.
        switch (msg.stage) {
          case 'taken':
            hud.warn(t('main.safeTaken', { team: msg.team === 0 ? 'WHITEHAT' : 'BLACKHAT' }))
            hud.hideChannel()
            break
          case 'channel': {
            // плейтест «нужна анимация с процентами»: постоянный бар с %
            // (1 Гц от сервера, сглаживается CSS transition)
            const mine = msg.team === myTeam
            hud.setChannel(mine, mine ? t('main.breachHold') : t('main.breachEnemy'), msg.prog ?? 0)
            break
          }
          case 'broken':
            hud.warn(t('main.channelBroken'))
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
              y: d.y, // этаж — фильтр кибер-слоя миникарты (§13.8, баг 2026-12-20)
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
            codePad.status.textContent = t('pad.heldByArchive')
            codePad.status.className = 'codepad-status bad'
            break
          }
          if (msg.frozen !== undefined) {
            // §18.6: панель заморожена после неверного кода — без подсказок
            codePad.freeze(msg.frozen)
            codePad.status.textContent = t('pad.frozenWait', { s: msg.frozen })
          } else if (msg.match === -1) {
            // §16.7: анти-флуд — тикаем «ПОДОЖДИ 2 С → 1 С → 0»; поле wait
            // (остаток окна) шлёт сервер, без него считаем от 2 с
            codePad.throttle(msg.wait ?? 2)
          } else {
            codePad.showResult(msg.ok, msg.match, msg.mask, msg.open, msg.freeze)
          }
        }
        break
      }
      case 'denied':
        // §16.7: отказ ввода кода (too_far и пр.) — в пад, а не в никуда.
        // рубильник шлюза: не достал / уже включён (§18.7; молчание читалось
        // как «рубильник не работает»)
        if (msg.prog === 'breaker') {
          hud.warn(t(msg.reason === 'on' ? 'main.breakerOn' : 'main.breakerCloser'))
          break
        }
        if (msg.prog === 'enter' && msg.reason === 'too_far') {
          hud.warn(t('pad.tooFar')) // пад может быть свёрнут — строку в нём не видно
        }
        if (codePad !== null && msg.prog === 'enter') {
          // «отказ power» ничего не объяснял (ревью владельца 2026-12-19):
          // шлюз обесточен — рубильник на 1-м этаже выключен
          codePad.status.textContent =
            msg.reason === 'too_far' ? t('pad.tooFar')
            : msg.reason === 'power' ? t('pad.noPower')
            : t('pad.denied', { reason: msg.reason })
          codePad.status.className = 'codepad-status bad'
          // «отказ power» игрок не замечал в паде (ревью владельца
          // 2026-12-19: «непонятно, почему не могу пароль ввести») — крупно
          if (msg.reason === 'power') hud.warn(t('pad.noPower'))
          break
        }
        // §16.6: space у PHYSAFE вне радиуса взятия — «ПОДОЙДИ БЛИЖЕ» на HUD
        // (в мире, hackview молчит)
        if (msg.prog === 'physafe' && msg.reason === 'too_far') {
          hud.warn(t('main.safeCloser'))
          break
        }
        // §18.11: носитель кассеты не джек-ится — руки заняты
        if (msg.reason === 'carry') {
          hud.warn(t('main.handsFull'))
          break
        }
        // enemy_team (§12.5, ред. 2026-11-17) приходит ДО джек-ина — деки ещё
        // нет, hackview.onDenied молчит; предупреждение — на HUD.
        if (msg.reason === 'enemy_team') {
          const dev = msg.dev !== undefined ? ` (${msg.dev.toUpperCase()})` : ''
          hud.warn(t('main.devCaptured', { dev }))
        }
        hackview.onDenied(msg)
        break
      case 'alert': {
        // Сработал триггер (M3 §13.2): watcher — чужой вход/установка/смена
        // владельца (§13.1); firewall — чужой portscan упёрся в мой фильтр
        // (§13.5); antivirus — отбита попытка trojan (§13.6). relay — дубль
        // союзнику хозяина watcher'а (§13.1 №4): понятная строка, не «W ▸».
        // В деке-WM — тост, иначе — HUD.
        const whoName = displayName(msg.who, latestMeta.get(msg.who)?.name)
        const dev = msg.dev.toUpperCase()
        let text: string
        if (msg.relay === true) {
          const evText =
            msg.ev === 'install'
              ? t('main.install', { prog: (msg.prog ?? '').toUpperCase() })
              : msg.ev === 'owner'
                ? t('main.ownerChange')
                : msg.ev === 'trapfire'
                  ? t('main.trapfire', { kind: (msg.prog ?? '').toUpperCase() })
                  : t('main.jackin')
          text = t('main.watcher', { dev, who: whoName, ev: evText })
        } else if (msg.src === 'firewall') {
          text = `F ▸ ${dev} ← ${whoName}`
        } else if (msg.src === 'antivirus') {
          // §13.6 (ред. 2026-12-24): ev:"worn" — отбито И изношено (AV снят);
          // who = 0 — заметка с респауна (износ случился, пока хозяин был мёртв).
          text =
            msg.ev === 'worn'
              ? t('main.avWorn', { dev, who: msg.who === 0 ? '' : ` ← ${whoName}` })
              : `A ▸ ${dev} ← ${whoName}`
        } else if (msg.ev === 'trapfire') {
          // §13.1 №5 (ред. 2026-12-22): ловушка сработала и задела тело;
          // who = жертва, prog = kind — «W ▸ CR-1A · ЛОВУШКА CRUSHER · имя»
          text = `W ▸ ${dev} · ${t('main.trapfire', { kind: (msg.prog ?? '').toUpperCase() })} · ${whoName}`
        } else {
          // Хозяин watcher'а: хакерская строка с контекстом события.
          text = `W ▸ ${dev} ← ${whoName}`
          if (msg.ev === 'install') text += t('main.installSuffix', { prog: (msg.prog ?? '').toUpperCase() })
          else if (msg.ev === 'owner') text += t('main.ownerSuffix')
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
  nameOf: (playerId) => (playerId === AI_DEFENDER_ID ? AI_DEFENDER_NAME : latestMeta.get(playerId)?.name ?? null),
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
  controls.setFrozen(true) // взгляд и клавиши не меняют состояние тела
  controls.resetKeys()
  touch?.reset() // крестина/прицел скрыты CSS — не оставляем «удержание» (§15.1)
  // Курсор нужен для кликов по WM (карта сети, кнопки); upon jackout
  // pointer lock запрашивается снова из keydown-жеста.
  if (document.pointerLockElement) document.exitPointerLock()
}

function hackviewOff(relock: boolean): void {
  if (!hackview.active) return
  hackview.deactivate()
  document.body.classList.remove('hackmode')
  controls.setFrozen(false)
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
  if (e.code !== bindCode('cybermap') || e.repeat) return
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
  if (e.code !== bindCode('cams') || e.repeat || !playing || hackview.active) return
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
      ? t('cam.hintTouch') // §15.36
      : t('cam.hintDesktop')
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
    ? t('cam.label', { id: (camView.currentId ?? '').toUpperCase() })
    : t('cam.none')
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
  controls.setSensScale(k)
}
hud.onBindsChange = () => controls.setBinds(binds()) // §15.53
hud.onRoomPrefs = (prefs) => sock.sendCfg(prefs.ff, prefs.diff) // §15.53: предложение — сервер открывает голосование
// ( reconnect/соло — единственный «за» проходит сразу)
hud.onVotePick = (pick) => sock.sendVote(pick)
hud.reapplySens() // конструктор Hud отработал до этой строки — применяем заново (§15.5)
// Вход через Google (§15.52): состояние с /api/auth/me, сам OAuth — редиректом
// на серверный /api/auth/google/start. Секретов в браузере нет.
hud.onGoogleLogin = () => {
  window.location.href = googleLoginUrl()
}
hud.onGoogleLogout = () => {
  void logoutGoogle().then((state) => hud.setAuth(state))
}
{
  const u = new URL(location.href)
  const authResult = u.searchParams.get('auth')
  if (authResult !== null) {
    // ?auth=ok|error — разовый результат возврата из Google, из адресной
    // строки его убираем (F5 не должен показывать старую ошибку).
    u.searchParams.delete('auth')
    history.replaceState(null, '', u.toString())
  }
  void fetchAuthState().then((state) => {
    hud.setAuth(state)
    if (authResult === 'error') hud.setAuthError(t('auth.error'))
  })
}
hud.onJoin = (name, cls, team) => {
  myCls = cls
  controls.setInvertY(hud.invertYOn) // settings checkbox on the join screen
  hackview.setRingMenuOn(hud.ringMenuOn) // кольцо программ (§15.51, тач)
  // mode выбирает комнату на сервере (§18.1); ff/diff — предпочтения «Поведения»:
  // применяются, если я первый в комнате (§15.53)
  sock.join(name, cls, team, gameMode(), hud.roomPrefs())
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
  // Пад кода больше не отпускает захват (§16.7): если он всё же упал
  // (Esc под захватом) — возвращаем тем же правилом, что и всегда
  if (isUiTarget(e)) return
  // В hacker view курсор нужен для кликов по WM — не захватываем его обратно.
  if (playing && !hackview.active && !controls.locked) controls.requestLock()
}
document.addEventListener('mousedown', tryRelock)
document.addEventListener('keydown', tryRelock)

// Возврат захвата мыши (баг-репорт владельца 2026-12-19: «закрыл клавиатуру
// кода по Esc — mlook не работает»). Захват возвращается только по действию
// игрока (клик или клавиша): Esc действием не считается, а Chrome ещё и
// около секунды после Esc не отдаёт захват вовсе. Поэтому запрос из close()
// по Esc отклоняется (или отбрасывается тем же нажатием). Как только игре
// снова нужен прицел — попросим захват ещё раз: обычно прицел возвращается
// сам через полторы секунды; если браузер требует клик — покажем подсказку.
const lockHint = IS_TOUCH ? null : document.getElementById('lockHint')
const needLock = (): boolean =>
  playing && !matchOver && !controls.locked && !hackview.active && !camView.active &&
  !menuOpen && !coopUI.modal && !hud.deathVisible()
let lockWantedAt = 0
let relockTimers: number[] = []
const scheduleRelock = (): void => {
  for (const t of relockTimers) window.clearTimeout(t)
  relockTimers = [1500, 2500, 4000].map((ms) => window.setTimeout(() => {
    if (needLock()) controls.requestLock()
  }, ms))
}
let wasNeeded = false
window.setInterval(() => {
  const need = needLock()
  if (need && !wasNeeded) {
    lockWantedAt = performance.now()
    scheduleRelock()
  }
  wasNeeded = need
  if (lockHint === null) return
  // подсказка — не сразу: даём автозапросу шанс (1,5 с) вернуть прицел
  const show = need && performance.now() - lockWantedAt > 2000
  lockHint.textContent = show ? t('lock.hint') : ''
  lockHint.classList.toggle('hidden', !show)
}, 250)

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
    controls.setFrozen(true)
    if (document.pointerLockElement) document.exitPointerLock()
  } else {
    hud.hideMenu()
    controls.setFrozen(false)
    controls.resetKeys()
    if (playing && !hackview.active) controls.requestLock()
  }
}
hud.onResume = () => {
  if (menuOpen) gameMenu(false)
}
window.addEventListener('keydown', (e) => {
  if (e.code !== bindCode('menu') || e.repeat || IS_TOUCH) return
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
hud.setMapStatus(t('hud.mapLoading'))
// Мир под выбранный на join-экране режим (ГДД §18.1): смена режима —
// dispose старого мира/пропсов и сборка карты другого режима; join уходит
// с mode, сокет открыт под ту же комнату (§9.2).
let worldBuilding = false
let worldQueued: GameMode | null = null // режим, выбранный пока собирался другой
let builtMode: GameMode | null = null // режим собранного мира

async function buildWorldFor(mode: GameMode): Promise<void> {
  if (playing) return // (страховка: селектор в паузе заблокирован)
  if (worldBuilding) {
    // клик по режиму во время сборки не теряем: новейший выбор соберётся следом
    worldQueued = mode
    return
  }
  worldBuilding = true
  // ДЕПЛОЙ недоступен, пока карта ВЫБРАННОГО режима не собрана: иначе join
  // уходит в одну комнату, а на экране — карта другой
  hud.setMapStatus(t('hud.mapLoading'))
  if (world !== null) world.dispose()
  if (propsView !== null) propsView.dispose()
  builtMode = null // мира на экране нет, пока не соберётся новый
  const map = await fetchMap(mode, (attempt: number) => hud.setMapStatus(t('main.mapUnavailable', { attempt })))
  if (playing || mode !== gameMode()) {
    // играем уже (страховка) или выбор успел измениться — эта сборка не нужна
    worldBuilding = false
    drainWorldQueue()
    return
  }
  world = MapWorld.build(scene, map)
  propsView = PropsView.build(scene, map) // M2: терминалы/радио/switch/двери/кабели
  // §16.7: space у клавиатуры замка = пад кода (перехват ДО отправки на
  // сервер — иначе тот же space уходил бы в джек-ин). Читает модульную
  // propsView — переживает пересборку мира.
  controls.interactInterceptor = () => {
    // §13.7 (плейтест «SPACE в режиме V нечаянно джек-инит»): под видом
    // камеры ДЕЙСТВИЕ проглатывается целиком.
    if (camView.active) return true
    if (!playing || hackview.active || propsView === null) return false
    // пад уже открыт: ДЕЙСТВИЕ = свернуть/развернуть, серверу не уходит
    if (codePad !== null) {
      toggleCodePad()
      return true
    }
    const pv = propsView
    const feetY = camera.position.y - EYE_HEIGHT
    const kp = pv.nearestKeypad(camera.position.x, camera.position.z, feetY)
    // Кооп §18.6: записка у клавиатуры (note-entry-s в 0,8 м от pad-entry-s) —
    // открывается то, что ближе; записку читает сервер (interact), поэтому
    // здесь не перехватываем
    const note = gameMode() === 'coop' ? pv.nearestNote(camera.position.x, camera.position.z, feetY) : null
    if (kp !== null && kp.dist <= 2 && (note === null || note.dist >= kp.dist)) {
      openCodePad(kp.door, kp.id, kp.len)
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
    const r = raw as Record<string, unknown>
    if (r.kind === 'bridge' && typeof r.id === 'string' && typeof r.to === 'string' && Array.isArray(r.pos)) {
      bridges.set(r.to, { id: r.id, yIn: Number(r.pos[1]) })
    }
    if (r.kind === 'keypad' && typeof r.id === 'string' && Array.isArray(r.pos) && r.pos.length === 3 && r.pos.every((v): v is number => typeof v === 'number')) {
      keypadPos.set(r.id, r.pos as [number, number, number])
    }
  }
  hackview.setCoopMap(bridges, world.floors?.map((f) => ({ y: f.y, name: `${f.label} ${f.name}` })) ?? null, world.building ?? null)
  minimap = new Minimap(document.getElementById('minimap') as HTMLCanvasElement, world)
  hud.setModeUi(mode)
  hud.setMapStatus(null)
  if (!playing) hud.hideLoading() // мир собран — гасим экран загрузки
  worldBuilding = false
  builtMode = mode
  drainWorldQueue()
}

function drainWorldQueue(): void {
  const next = worldQueued
  worldQueued = null
  if (next === null || next === builtMode) return
  void buildWorldFor(next)
}
void buildWorldFor(gameMode())
hud.onModePick = (mode) => {
  if (playing || mode === gameMode()) return
  // сокет — под комнату выбранного режима (§9.2): по «первому кадру» сервер
  // видел ping и сажал в арену (баг-репорт владельца 19.12)
  sock.setMode(mode)
  // выбранный режим живёт в ссылке: F5 и приглашение приводят в ту же комнату
  history.replaceState(null, '', modeUrl(mode, location.href))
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

/** Расстояние от центра экрана W×H до его края вдоль единичного
 *  направления (dirX, dirY) в экранной плоскости, с отступом margin. */
function edgeLimit(dirX: number, dirY: number, W: number, H: number, margin: number): number {
  return Math.min((W / 2 - margin) / Math.max(Math.abs(dirX), 1e-6), (H / 2 - margin) / Math.max(Math.abs(dirY), 1e-6))
}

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
  if (camView.active) controls.setFrozen(true)
  else if (!hackview.active && !menuOpen) controls.setFrozen(false)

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
        if (b !== undefined && b !== null) targets.push({ id: 'BASE', kind: 'base', x: b.x, y: camera.position.y, z: b.z })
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
        if (gameMode() === 'coop' && latestCoop !== null && Math.abs(t.y - camera.position.y) > 5.5) continue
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
        const always = c.t.kind === 'physafe' || c.t.id === 'BASE'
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
        const lim = edgeLimit(dirX, dirY, W, H, margin)
        const deg = (Math.atan2(dirX, -dirY) * 180) / Math.PI
        items.push({
          label: c.t.kind === 'safe' ? 'NETSAFE' : c.t.id === 'BASE' ? t('nav.base') : c.t.id.toUpperCase(),
          color: NAV_COLOR[c.t.kind] ?? '#cfeeff',
          left: W / 2 + dirX * lim,
          top: H / 2 + dirY * lim,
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
    if (gameMode() === 'coop' && playing && alive && !hackview.active && !camView.active && coop !== null && world?.floors) {
      // (§18.6, ревизия 2026-12-19): код следующего шлюза не известен — к
      // механизму этажа: носитель пропуска (в волне; живой — ведём на него),
      // реле шлюза (расстрелять), рубильник шлюза (включить). На 0-м этаже
      // спуска нет — наверх, на 1-й. Известен или шлюз открыт — к выходу.
      const fl = world.floors.find((x) => x.n === coop.floor)
      if (!coop.keyKnown && !coop.exit && fl?.key !== undefined && fl.n !== 0) {
        const carrier = [...states.values()].find((p) => p.meta.pass === true && p.meta.alive && Math.abs(p.y - fl.y) < 3)
        if (coop.gate === 'pass' && carrier !== undefined) {
          goal = { x: carrier.x, y: carrier.y + 1.6, z: carrier.z, label: t('goal.carrier') }
        } else {
          goal = {
            x: fl.key[0], y: fl.key[1], z: fl.key[2],
            label: coop.gate === 'relay' ? t('goal.gateRelay') : coop.gate === 'breaker' ? t('goal.gateBreaker') : t('goal.carrierWave'),
          }
        }
      } else if (fl?.goal !== undefined) {
        // на 0-м этаже спуска нет: точка — лестница A (наверх на 1-й, вниз
        // через шлюз, когда код известен); «СПУСК ВНИЗ» на пустом полу
        // сбивал (ревью владельца 2026-12-19)
        goal = {
          x: fl.goal[0], y: fl.goal[1], z: fl.goal[2],
          label: fl.n <= -8 ? t('goal.core')
            : fl.n === 0 ? (coop.keyKnown ? t('goal.gate1Stairs') : t('goal.stairsUp'))
            : t('goal.descend'),
        }
      }
    }
    coopUI.setGoal(null)
    if (goal !== null && camera !== null) {
      const dx = goal.x - camera.position.x
      const dy = goal.y - camera.position.y
      const dz = goal.z - camera.position.z
      const dist = Math.hypot(dx, dy, dz)
      const text = t('main.goalDist', { label: goal.label, d: Math.round(dist) })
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
          const t = edgeLimit(dirX, dirY, W, H, margin)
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
    const act = IS_TOUCH ? t('hint.action') : bindLabel('interact')
    if (kpHint !== null) {
      hint = t('hint.keypadLock', { act, door: kpHint.door.toUpperCase() })
    } else if (near !== null) {
      const label = near.label
      if (myCls !== 'hacker') {
        // «Только хакер» — вплотную (2 м), издалека подсказка не нужна
        // (плейтест M2-2), чтобы не засорять HUD чужим классом.
        if (near.dist <= 2) hint = t('hint.jackinHackerOnly', { label })
      } else if (near.dist <= near.range) {
        hint = propsView.isCodeDoor(near.id)
          ? t('hint.keypad', { act, label })
          : t('hint.jackin', { act, label })
      } else {
        hint = t('hint.radius', { label, d: Math.round(near.dist), r: Math.round(near.range) })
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
      hint = t('hint.channel', { dev: jackChannel.dev.toUpperCase(), s: Math.max(0, jackChannel.s).toFixed(1) })
      channelProgress = 1 - Math.max(0, jackChannel.s) / 6 // §12.1: канал 6 с
    } else {
      jackChannel = null
    }
  }
  hud.jackinHint(hint, channelProgress, hintError)
  // §16.5: таймер «до смены кода» в паде — из последнего keyLeft снапшота,
  // локально вычитаем прошедшее, чтобы он шёл секундами без 30 Гц пересылки.
  if (codePad !== null && performance.now() < codePad.frozenUntil) {
    // §18.6: заморозка панели — отсчёт в шапке пада
    codePad.timer.textContent = t('pad.frozenTimer', { s: Math.ceil((codePad.frozenUntil - performance.now()) / 1000) })
    codePad.timer.classList.add('soon')
  } else if (codePad !== null && keyLeftMs >= 0 && lastSnapAt > 0) {
    const msAge = performance.now() - lastSnapAt
    const left = Math.max(0, keyLeftMs - msAge)
    const mm = Math.floor(left / 60000)
    const ss = Math.floor((left % 60000) / 1000)
    codePad.timer.textContent = t('pad.codeRotates', { time: `${mm}:${String(ss).padStart(2, '0')}` })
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
    world !== null
  ) {
    // «Снайпер стреляет только в зуме» (§3.3) — про бой: по реле зума нет
    // (он включается при виде врага), и снайпер не мог расстрелять реле вовсе
    const canShoot = myCls !== 'sniper' || scope.armed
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
    if (canShoot) fired = autofire.update(nowSec, myCls, camera.position, dir, enemies, world, doorBlockers)
    if (fired) sock.sendFire(controls.yaw, controls.pitch)
    // Кооп §18.5 (ревью владельца «навожусь и нихрена не расстреливается»):
    // автоогонь ловит только игроков — по реле бьём прицелом: прицел на
    // ящике и LOS до него чист → fire с темпом оружия класса.
    if (
      !fired &&
      gameMode() === 'coop' &&
      propsView !== null &&
      world !== null
    ) {
      const relT = relayRayT(camera.position.x, camera.position.y, camera.position.z, dir.x, dir.y, dir.z, propsView.relayBoxes(), 30)
      if (relT !== null) {
        const wallT = world.rayHit(camera.position.x, camera.position.y, camera.position.z, dir.x, dir.y, dir.z, relT + 0.05)
        if (relayExposed(relT, wallT)) {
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
      openPad: (dev?: string, kp?: string, len?: number) => unknown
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
  // e2e-проба пада кода (§16.7): открывает и отдаёт сам пад (showResult и др.)
  openPad: (dev = 'd3', kp = 'd3', len = 4) => { openCodePad(dev, kp, len); return codePad },
  cyberMap: () => ({ on: cyberMapOn && myCls === 'hacker', devices: scanDevs }),
  updateWatch: true, // auto-reload после пердеплоя (M4)
}

// M4: авто-обновление вкладки после пердеплоя клиента (см. модуль).
startUpdateWatch()
