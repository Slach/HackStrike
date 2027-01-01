// Hacker view (M2, GDD §12.6): full-screen DOM overlay in CRT-terminal
// style, visible between "jackin" and "jackout"/death. Tiled WM of panels:
// F1 = deck, F2+ = controlled devices; plain T new tab, W close, H/V split
// (up to 2×2), F1..F9 switch (modifier variants are reserved by the browser
// and never reach the page — GDD §12.1/§12.6). The server stays the single
// source of truth — this UI only renders deck/scan/snap data and sends
// run/ctrl intents.
//
// Rendering split: render() rebuilds the structure (rare — tab/pane/scan
// changes); deck samples (2 Hz) and door states update existing nodes in
// place, so a pending button click is never swallowed by a re-render.

import { IS_TOUCH } from './mobile'
import { osName } from './platform'
import { gameMode } from './net'
import { displayName } from './players'
import { t } from './i18n'
import { uiEvent } from './analytics'
import type {
  CamSeen,
  ClientMessage,
  DataItem,
  DeckProg,
  LogEntry,
  CyberKind,
  PropKind,
  RadarWho,
  RunProg,
  ScanDevice,
  ServerMessage,
  SnapProp,
} from './net'

type JackinMsg = Extract<ServerMessage, { t: 'jackin' }>
type DeckMsg = Extract<ServerMessage, { t: 'deck' }>
type ScanMsg = Extract<ServerMessage, { t: 'scan' }>
type DeniedMsg = Extract<ServerMessage, { t: 'denied' }>
type CamMsg = Extract<ServerMessage, { t: 'cam' }>
type RadarMsg = Extract<ServerMessage, { t: 'radar' }>

// Подсказка джек-аута по ОС (ГДД §5.4, §11 2026-11-21): на windows тройка —
// Secure Attention Sequence и до страницы не доходит, там CTRL+ALT+⌫ («kill X»).
// ОС за сессию не меняется — выбираем один раз при загрузке модуля.
const EXIT_HINT = {
  windows: t('hv.exitHint.windows'),
  macos: t('hv.exitHint.macos'),
  linux: t('hv.exitHint.linux'),
  other: t('hv.exitHint.other'),
  // ключи обязаны покрывать OsName целиком — иначе noImplicitAny уронит сборку
}[osName()]

export interface HackViewDeps {
  send: (msg: ClientMessage) => void
  teamOf: (playerId: number) => number | null
  /** Имя игрока по id (для журнала событий watcher'а, §13.1 №1); null — неизвестен. */
  nameOf: (playerId: number) => string | null
  /** Джек-аут по тапу на touch (ГДД §15.2): на телефоне Ctrl/Cmd+ALT+DEL
   *  физически недоступен, кнопка ВЫХОД в шапке дека — его touch-эквивалент. */
  jackout: () => void
  /** §13.7 живой вид камеры: таб камеры показывает реальный кадр. attach —
   *  рендерить камеру camId в canvas панели; detach — панель закрыта; pose —
   *  точка рендера для проекции тегов целей; openFullscreen — тап по кадру на
   *  touch (джек-аут + meatview крупно, ГДД §13.7 mobile). */
  camLive?: {
    attach: (canvas: HTMLCanvasElement, camId: string) => void
    detach: () => void
    pose: (camId: string) => { id: string; x: number; y: number; z: number; yaw: number; pitch: number; fov: number } | null
    openFullscreen: (camId: string) => void
    /** M6: drag по живому кадру доворачивает камеру (camrot на сервере). */
    rotate: (camId: string, dxPx: number, dyPx: number) => void
    /** M6: тогл автопатруля. */
    patrol: (camId: string, on: boolean) => void
    /** M6: оптический зум монитора (колесо/пинч/кнопки). */
    zoom: (camId: string, mult: number) => void
    zoomSet: (camId: string, z: number) => void
    zoomOf: (camId: string) => number
  }
}

const DENIED_TEXT: Readonly<Record<string, string>> = {
  ram_full: t('hv.denied.ramFull'),
  not_vulned: t('hv.denied.notVulned'),
  not_owner: t('hv.denied.notOwner'),
  enemy_team: t('hv.denied.enemyTeam'),
  not_jacked: t('hv.denied.notJacked'),
  no_los: t('hv.denied.noLos'),
  too_far: t('hv.denied.tooFar'),
  bad_target: t('hv.denied.badTarget'),
  // §16.7: запертую дверь по сети не открыть — нужен код с клавиатуры.
  locked: t('hv.denied.locked'),
  antivirus: t('hv.denied.antivirus'),
  // §13.5 (плейтест M4): скан упёрся в чужой фильтр — скан не отменён,
  // но за хостом из dev ничего нового не открыто.
  firewall_scan: t('hv.denied.firewallScan'),
  // §16.4: decrypt требует нейромодуля — терминалы/свитчи/двери не умеют.
  npu: t('hv.denied.npu'),
  // плейтест «не смешивать»: dup = уже скопировано (cp/mv), decrypted =
  // уже расшифровано (decrypt), in_progress = расшифровка уже летит
  dup: t('hv.denied.dup'),
  decrypted: t('hv.denied.decrypted'),
  in_progress: t('hv.denied.inProgress'),
  // Кооп (ГДД §18)
  no_target: t('hv.denied.noTarget'),
  cooldown: t('hv.denied.cooldown'),
  disabled: t('hv.denied.disabled'),
  held: t('hv.denied.held'),
  busy: t('hv.denied.busy'),
}

// Только сетевые устройства: fire (M4 §14.6.1) — не девайс, в деку не попадает
// (его контроллер — клапан), поэтому в словаре подписи fire нет (тип CyberKind
// это и сторожит).
const KIND_LABEL: Readonly<Record<CyberKind, string>> = {
  terminal: t('hv.kind.terminal'),
  radio: t('hv.kind.radio'),
  switch: 'SWITCH',
  door: t('hv.kind.door'),
  camera: t('hv.kind.camera'),
  cable: t('hv.kind.cable'),
  gas: t('hv.kind.gas'),
  valve: t('hv.kind.valve'),
  breaker: t('hv.kind.breaker'), // кооп §18.4: питание шахты лифта
  turret: t('hv.kind.turret'), // кооп §18.8: ловушки-контроллеры
  crusher: t('hv.kind.crusher'),
  trapdoor: t('hv.kind.trapdoor'),
  mine: t('hv.kind.mine'),
  laser: t('hv.kind.laser'),
  zap: t('hv.kind.zap'),
  flood: t('hv.kind.flood'),
  drain: t('hv.kind.drain'),
  emptrap: t('hv.kind.emptrap'),
  compactor: t('hv.kind.compactor'),
  srv: t('hv.kind.srv'),
  keypad: t('hv.kind.keypad'),
  safe: 'NETSAFE',
  emp: t('hv.kind.emp'), // кооп §18.6
}

/** §18.8: типы ловушек-контроллеров (кибер-устройства с фазой и ctrl). */
type TrapKind = 'crusher' | 'trapdoor' | 'compactor' | 'mine' | 'turret' | 'zap' | 'laser' | 'emptrap' | 'flood'
const isTrapKind = (k: string): k is TrapKind =>
  k === 'crusher' || k === 'trapdoor' || k === 'compactor' || k === 'mine' || k === 'turret' ||
  k === 'zap' || k === 'laser' || k === 'emptrap' || k === 'flood'

const PROG_LABEL: Readonly<Record<string, string>> = {
  portscan: 'PORTSCAN',
  vulnscan: 'VULNSCAN',
  trojan: 'TROJAN',
  watcher: 'WATCHER',
  firewall: 'FIREWALL',
  antivirus: 'ANTIVIRUS',
  cp: 'CP',
  mv: 'MV',
  rm: 'RM',
  decrypt: 'DECRYPT',
  rootkit: 'ROOTKIT', // кооп §18.7
}

/** Скан-программы — у них живая карточка с % (deck.pct), не тост-«ЗАПУЩЕНО». */
const SCAN_PROGS: ReadonlySet<string> = new Set(['portscan', 'vulnscan', 'trojan', 'watcher', 'firewall', 'antivirus', 'rootkit'])

/** Проги дока деки/таба: на тапе без цифр-хоткеев (§15.27), desktop с ними.
 *  Общий для `buildDeckPane` и дока таба устройства (§15.31). */
const DOCK_PROGS: readonly (readonly [string, string, RunProg])[] = IS_TOUCH
  ? [
      ['', 'PORTSCAN', 'portscan'],
      ['', 'VULNSCAN', 'vulnscan'],
      ['', 'TROJAN', 'trojan'],
      ['', 'WATCHER', 'watcher'],
      ['', 'FIREWALL', 'firewall'],
      ['', 'ANTIVIRUS', 'antivirus'],
    ]
  : [
      ['1', 'PORTSCAN', 'portscan'],
      ['2', 'VULNSCAN', 'vulnscan'],
      ['3', 'TROJAN', 'trojan'],
      ['4', 'WATCHER', 'watcher'],
      ['5', 'FIREWALL', 'firewall'],
      ['6', 'ANTIVIRUS', 'antivirus'],
    ]
const DOCK_PROGS_COOP: readonly [string, string, RunProg] = IS_TOUCH ? ['', 'ROOTKIT', 'rootkit'] : ['8', 'ROOTKIT', 'rootkit']

/** Kind'ы устройств, для которых rootkit с dev = радиус ЭТОГО излучателя
 *  (§18.7, ред. 2026-12-22): остальные табы глотают кнопку как «общий»
 *  rootkit от точки джек-ина, сервер dev не получает. */
const ROOTKIT_DEV_KINDS: ReadonlySet<string> = new Set(['emp', 'emptrap'])

/** Толщина кабеля по пропускной способности (единицы карты, до множителя
 *  NETMAP_S): 10 Мбит/с → 0.85, 40 → 1.6. Было 1 + mbps/10 (до 5 при радиусе
 *  узла 7) — «провода слишком толстые, мешают восприятию» (owner
 *  2026-12-26); пропорция сохранена, всё стало тоньше. */
function netmapBwWidth(mbps: number): number {
  return 0.6 + mbps / 40
}

/** На сколько активный канал (svg-link-hi) шире обычного: было ×1.7 —
 *  40 Мбит/с давало 8.5 единицы поверх узла r=7. */
const NETMAP_HI_ADD = 0.8

/** Радиусы ореолов узла неткарты (единицы карты, узел r=7): каждое
 *  состояние — свой радиус, различимы без цвета (owner 2026-12-26). */
/** Масштаб всех радиусов узла неткарты: 0.7 с 2026-12-26 (owner: «круги
 *  слишком большие — базовый радиус на −30%, остальные пропорционально»). */
const NM_K = 0.7
const NM_R = { vulned: 10.5, watched: 13, antivirused: 15.5, owned: 18, firewalled: 20.5, outer: 23.5 } as const
/** Отступ подписи узла: за внешним кольцом firewall. */
const NM_LABEL_R = 21 * NM_K

interface NmStroke {
  el: SVGElement
  w: number
  dash: number[]
}

/** Снять с элементов карты базовую обводку (skipHi — мимо активных
 *  каналов: их слой перерисовывается, обводки учитываются в drawNetmapHi).: толщина (px) и шаг пунктира
 *  (единицы карты) — из computed style, поэтому классы CSS остаются
 *  единственным источником внешнего вида. */
function nmStrokes(root: Element, skipHi = false): NmStroke[] {
  const out: NmStroke[] = []
  for (const el of root.querySelectorAll('*')) {
    if (!(el instanceof SVGElement)) continue
    if (skipHi && el.classList.contains('svg-link-hi')) continue
    const cs = getComputedStyle(el)
    if (cs.stroke === 'none' || cs.strokeWidth === '0px') continue
    const w = parseFloat(cs.strokeWidth)
    if (!Number.isFinite(w)) continue
    const dash = cs.strokeDasharray === 'none' ? [] : cs.strokeDasharray.split(/[ ,]+/).filter((v) => v !== '').map((v) => parseFloat(v))
    out.push({ el, w, dash })
  }
  return out
}

/** Экранно-постоянная обводка: в единицах карты всё делится на зум. */
function nmApplyStroke(st: NmStroke, z: number): void {
  st.el.style.strokeWidth = `${st.w / z}px`
  if (st.dash.length > 0) st.el.style.strokeDasharray = st.dash.map((v) => v / z).join(' ')
}

/** Ореол вокруг цифры кнопки дока — ТОТ ЖЕ кружок, каким неткарта помечает
 *  цель после применения программы (§13.3, ред. 2026-12-26): класс SVG
 *  неткарты (цвет и пунктир совпадают один в один) либо [класс, stroke]. */
type Halo = string | readonly [string, string]
const DOCK_RING_K = 0.65 / NM_K // кольца дока своего размера не меняют

/** Радиус кольца на кнопке = радиус ореола цели × DOCK_RING_K: соотношение размеров
 *  как на неткарте (watcher уже antivirus, тот уже firewall). */
const DOCK_R: Readonly<Record<string, number>> = {
  portscan: NM_R.vulned,
  vulnscan: NM_R.vulned,
  trojan: NM_R.owned,
  watcher: NM_R.watched,
  firewall: NM_R.firewalled,
  antivirus: NM_R.antivirused,
  data: NM_R.vulned,
  rootkit: NM_R.watched,
}
const DOCK_KEY_HALF = Math.ceil(DOCK_R.firewall * DOCK_RING_K + 2.5) // 32px: firewall целиком, «ANTIVIRUS → TARGET?» в одну строку
const DOCK_HALO: Readonly<Record<string, Halo>> = {
  portscan: 'svg-scan', // узел проявился на карте — серый кружок
  vulnscan: 'svg-vulned',
  trojan: 'svg-owned-ring',
  watcher: 'svg-watched',
  firewall: 'svg-fw-own',
  antivirus: 'svg-antivirused',
  data: 'svg-data',
  rootkit: 'svg-rootkit',
}

/** Программы слэш-палитры (ГДД §13.3) — порядок = порядок ряда хоткеев 1..6
 *  (в коопе + 8 ROOTKIT). Функция, не константа: режим выбирается на
 *  join-экране уже после загрузки модуля (§18.1) — константа навсегда
 *  оставалась по ссылке при загрузке, и в коопе не было ROOTKIT. */
function paletteProgs(): readonly RunProg[] {
  return gameMode() === 'coop'
    ? ['portscan', 'vulnscan', 'trojan', 'watcher', 'firewall', 'antivirus', 'rootkit']
    : ['portscan', 'vulnscan', 'trojan', 'watcher', 'firewall', 'antivirus']
}

/** Шелл-команда данных (§19.2): `data [host] ls|cp|rm …` — клиентский
 *  парсер поверх wire-программ cp/rm; ls рендерится в палитре. */
const DATA_CMD = 'data'
type DataSub = 'ls' | 'cp' | 'mv' | 'rm' | 'decrypt'
const DATA_SUBS: readonly DataSub[] = ['ls', 'cp', 'mv', 'rm', 'decrypt']

/** Короткие алиасы kind для фильтра палитры: /term, /cam (ГДД §13.3). */
const KIND_ALIAS: Readonly<Record<string, PropKind>> = {
  term: 'terminal',
  radio: 'radio',
  switch: 'switch',
  door: 'door',
  cam: 'camera',
  gas: 'gas', // M4 §14.2: фильтр палитры по kind и по-русски
  газ: 'gas',
  valve: 'valve', // M4 §14.6.1: водяной клапан
  breaker: 'breaker', // кооп §18.4: рубильник питания шахты
  рубильник: 'breaker',
  клапан: 'valve',
}

/** Кандидат слэш-палитры: устройство, программа, item данных (§19.2),
 *  подкоманда data, сама команда data или decrypt (§16.4). */
interface PalCand {
  kind: 'dev' | 'prog' | 'item' | 'sub' | 'datacmd' | 'decryptcmd'
  /** Что вставляется в токен при автодополнении. */
  text: string
  dev?: string
  prog?: RunProg
  data?: string // item: имя данных
  label: string
  hint: string
  /** §15.28: владение для цветовой подсветки hint'а (зелёный/жёлтый/красный);
   *  undefined — hint показывает не владельца (программа, MEM, «в табах»). */
  owner?: number | null
}

const HISTORY_MAX = 60 // 30 с истории при 2 Гц deck-сообщений
const SPARK_W = 176
const SPARK_H = 34
const MAX_PANES = 4
/** Экранирование литерала для RegExp (id устройств: «entry-s», «sw-8»…). */
function reEscape(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Строк лога в DOM: полная история с скроллом, старейшие за этим порогом уходят. */
const LOG_CAP = 300

/** Длительность анимации отказа на неткарте (два импульса). */
const DENY_PULSE_MS = 1100

type LogKind = 'info' | 'ok' | 'warn' | 'deny'

/** Метка типа строки в строке статуса на тапе. */
const LOG_KIND_LABEL: Readonly<Record<LogKind, string>> = {
  info: '·',
  ok: '✓',
  warn: '!',
  deny: '✗',
}

interface Tab {
  key: string // 'deck' | `dev:${id}`
  dev: string | null
}

interface Pane {
  tabKey: string
}

interface SparkRef {
  canvas: HTMLCanvasElement
  value: HTMLElement
  key: 'cpu' | 'npu' | 'ram' | 'net'
}

function byId(id: string): HTMLElement {
  const e = document.getElementById(id)
  if (e === null) throw new Error(`hackview: missing #${id}`)
  return e
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls !== undefined && cls !== '') e.className = cls
  return e
}

function txt<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text: string): HTMLElementTagNameMap[K] {
  const e = el(tag, cls)
  e.textContent = text
  return e
}

/** d-строка ортогональной трассы между двумя точками неткарты (ревью
 *  владельца: связи «должны идти ортогонально»): совпал X или Y — прямая;
 *  иначе стояк — вертикаль до средней высоты, поперёк, вертикаль к цели.
 *  Все вершины целые: полпикселя на 1×/2× DPR размывает штрихи пунктира. */
export function orthoPathD(pa: { x: number; y: number }, pb: { x: number; y: number }): string {
  const ax = Math.round(pa.x)
  const ay = Math.round(pa.y)
  const bx = Math.round(pb.x)
  const by = Math.round(pb.y)
  if (ax === bx || ay === by) return `M ${ax} ${ay} L ${bx} ${by}`
  const mid = Math.round((ay + by) / 2)
  return `M ${ax} ${ay} L ${ax} ${mid} L ${bx} ${mid} L ${bx} ${by}`
}

/** Прямоугольник неткарты: x0..x1 / y0..y1 (px координат viewBox). */
export interface NmRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** Площадь пересечения двух прямоугольников (0 — не пересекаются). */
export function nmOverlap(a: NmRect, b: NmRect): number {
  return Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
}

export const NM_SLOT_BELOW = 0
export const NM_SLOT_RIGHT = 1
export const NM_SLOT_LEFT = 2
export const NM_SLOT_ABOVE = 3

/** Прямоугольник подписи в слоте относительно центра узла (cx, cy): текст
 *  с anchor middle, w/h — плашка. Слоты: под узлом, справа, слева, над узлом. */
export function nmLabelRect(cx: number, cy: number, w: number, h: number, slot: number, s: number): NmRect {
  // отступ от центра — за внешним кольцом firewall (NM_LABEL_R)
  const r = NM_LABEL_R * s
  if (slot === NM_SLOT_RIGHT) return { x0: cx + r, x1: cx + r + w, y0: cy - h / 2, y1: cy + h / 2 }
  if (slot === NM_SLOT_LEFT) return { x0: cx - r - w, x1: cx - r, y0: cy - h / 2, y1: cy + h / 2 }
  if (slot === NM_SLOT_ABOVE) return { x0: cx - w / 2, x1: cx + w / 2, y0: cy - r - h, y1: cy - r }
  return { x0: cx - w / 2, x1: cx + w / 2, y0: cy + r, y1: cy + r + h }
}

/** Подпись узла: из четырёх слотов берётся тот, что меньше всего наезжает
 *  на кружки узлов и уже расставленные подписи (плейтест owner 2026-12-19:
 *  «текст и объекты все пересекаются»). Выход за границы полосы этажа —
 *  большой штраф. Возвращает прямоугольник плашки и слот. */
export function nmPlaceLabel(
  cx: number,
  cy: number,
  w: number,
  h: number,
  obstacles: readonly NmRect[],
  bounds: NmRect,
  s = 1,
): { rect: NmRect; slot: number } {
  let best = nmLabelRect(cx, cy, w, h, NM_SLOT_BELOW, s)
  let bestSlot = NM_SLOT_BELOW
  let bestScore = Number.POSITIVE_INFINITY
  for (const slot of [NM_SLOT_BELOW, NM_SLOT_RIGHT, NM_SLOT_LEFT, NM_SLOT_ABOVE]) {
    const r = nmLabelRect(cx, cy, w, h, slot, s)
    // клампим слот внутрь полосы по вертикали (у края — подпись прилипает к границе)
    const dyLo = bounds.y0 - r.y0
    const dyHi = r.y1 - bounds.y1
    if (dyLo > 0) r.y0 += dyLo, r.y1 += dyLo
    if (dyHi > 0) r.y0 -= dyHi, r.y1 -= dyHi
    const outX = Math.max(0, bounds.x0 - r.x0) + Math.max(0, r.x1 - bounds.x1)
    let score = outX * 50
    for (const o of obstacles) score += nmOverlap(r, o) * 4
    if (score < bestScore) bestScore = score, best = r, bestSlot = slot
  }
  return { rect: best, slot: bestSlot }
}

function svgEl(name: string): SVGElement {
  return document.createElementNS('http://www.w3.org/2000/svg', name)
}

/** Спарклайн: линия с заливкой, правый край = свежий срез. */
function drawSpark(canvas: HTMLCanvasElement, samples: readonly number[]): void {
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.round(SPARK_W * dpr)
  canvas.height = Math.round(SPARK_H * dpr)
  const ctx = canvas.getContext('2d')
  if (ctx === null) return
  ctx.scale(dpr, dpr)
  ctx.fillStyle = 'rgba(55,255,155,0.05)'
  ctx.fillRect(0, 0, SPARK_W, SPARK_H)
  if (samples.length > 1) {
    const step = SPARK_W / (HISTORY_MAX - 1)
    const x0 = SPARK_W - (samples.length - 1) * step
    ctx.beginPath()
    for (let i = 0; i < samples.length; i++) {
      const v = Math.max(0, Math.min(1, samples[i]))
      const x = x0 + i * step
      const y = SPARK_H - 2 - v * (SPARK_H - 4)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.strokeStyle = '#37ff9b'
    ctx.lineWidth = 1.2
    ctx.stroke()
    ctx.lineTo(SPARK_W, SPARK_H)
    ctx.lineTo(x0, SPARK_H)
    ctx.closePath()
    ctx.fillStyle = 'rgba(55,255,155,0.1)'
    ctx.fill()
  }
  ctx.strokeStyle = 'rgba(55,255,155,0.25)'
  ctx.lineWidth = 1
  ctx.strokeRect(0.5, 0.5, SPARK_W - 1, SPARK_H - 1)
}

/** Пропускная способность канала между двумя устройствами (Мбит/с, §16.3):
 *  запись ищется в списке соседей любой из сторон; нет канала или 0 — 20. */
function netmapMbps(a: ScanDevice, b: ScanDevice): number {
  const e = a.net?.find((n) => n.id === b.id) ?? b.net?.find((n) => n.id === a.id)
  return e !== undefined && e.mbps > 0 ? e.mbps : 20
}

function keyIndex(code: string, prefix: 'Digit' | 'F'): number | null {
  if (!code.startsWith(prefix)) return null
  const n = Number(code.slice(prefix.length))
  return Number.isInteger(n) && n >= 1 && n <= 9 ? n - 1 : null
}

/** Раскладка не EN-US → латинская буква по физкоду (плейтест M5, desktop).
 *  Строки палитры — латинские токены (id/программы), а клавиатурный ввод из
 *  русской раскладки даёт кириллицу («саш1» вместо «cam1»), которая не матчит
 *  ничего — тестирование превращалось в жонглирование раскладками. e.code
 *  надёжен во всех раскладках (тот же принцип, что у '/' — §13.3), поэтому
 *  для Key[A-Z] берём букву из кода. Возвращает символ для вставки или null
 *  (null = раскладка уже латинская / не буква → дефолтный ввод браузера). */
function latinForKey(e: KeyboardEvent): string | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return null
  if (!/^Key[A-Z]$/.test(e.code)) return null
  if (/^[a-zA-Z]$/.test(e.key)) return null // EN-US и другие латинские раскладки не трогаем
  return e.shiftKey ? e.code.slice(3) : e.code.slice(3).toLowerCase()
}

function gridClass(panes: number, dir: 'h' | 'v'): string {
  if (panes <= 1) return 'g1'
  if (panes === 2) return dir === 'h' ? 'g2h' : 'g2v'
  return 'g4'
}

export class HackView {
  /** Базовый viewBox SVG-карты сети (плейтест M3: 480×360 — больше воздуха
   *  между узлами, было 340×250). Зум/пан считаются от него. */
  private static readonly NETMAP_W = 480
  private static readonly NETMAP_H = 360
  /** §15.29: ландшафт тача — широкая низкая карта (band'ы этажей рядом по
   *  горизонтали вместо двух горизонтальных полос, сжимающих узлы в кашу). */
  private static readonly NETMAP_W_LAND = 780
  private static readonly NETMAP_H_LAND = 180
  /** Карта на тапе (§15.7): базовый зум > 1 — на 390px-высоте телефона
   *  фиксированная геометрия viewBox (узлы r=7, подписи 8px) давала ~5 css
   *  px; отталкиваемся от 1.5×, pinch по-прежнему разматывает до 0.6 (вся
   *  карта) и зумит до 5. Десктоп: 1, побайтно прежнее. */
  private static readonly NETMAP_ZOOM0 = IS_TOUCH ? 1.5 : 1
  /** Масштаб геометрии узлов на карте (r, подписи, ореолы) — тоже только
   *  для тача: крупные цели тапа + разборчивые подписи. */
  private static readonly NETMAP_S = IS_TOUCH ? 1.45 : 1

  private readonly root: HTMLElement
  private readonly main: HTMLElement
  /** Лог деки (§13.9, ред. 2026-12-26): все текстовые сообщения деки —
   *  строками с историей и скроллом вместо тающих баблов. Один узел: на
   *  десктопе — колонка справа от пейнов (кнопка «на всю ширину» накрывает
   *  поле пейнов, кнопки слева не трогает), на тапе — строка статуса над
   *  пейнами, по тапу раскрывается на весь экран. Карточки операций
   *  (cp/mv/rm, DECRYPT, живой vulnscan) живут в шапке лога. */
  private log: HTMLDivElement
  private logBody: HTMLDivElement
  private logOpen = false
  private logWide = false
  /** Игрок закрыл лог сам: новые события его не распахивают, только кнопка. */
  private logManual = false
  private logOpenBtn!: HTMLButtonElement
  private logline: HTMLElement | null = null
  /** §15.45 (ревебр owner «кнопки в cyberspace слишком здоровые, netmap
   *  вообще не видно; давай не только уменьшением отступов»): на тач док —
   *  оверлей поверх карты, по умолчанию свёрнут. Открывается сам при выборе
   *  цели (тап по узлу неткарты) и на табе устройства; сворачивается после
   *  запуска, при пане карты и тапом по ручке. */
  private dockOpen = false
  /** Ручное решение владельца ручкой: true — открыт, false — свёрнут, null —
   *  «док открыт, пока выбрана цель» (серия действий по одной цели без
   *  повторных тапов по узлу — ревебр owner). Сбрасывается тапом по узлу. */
  private dockManual: boolean | null = null
  /** Кольцо программ вокруг выбранного узла (тап, прототип в worktree
   *  ring-menu): один тап по узлу — запуск программой вторым тапом,
   *  док при этом остаётся как есть (серия действий). */
  private ring: HTMLElement | null = null
  private ringOpen = false
  /** Кольцо программ вокруг узла (§15.51): по умолчанию включено на таче,
   *  настройки гасят — тогда тап по узлу как прежде (док, без центрирования). */
  private ringMenuOn = true

  /** Настройка из модалки на join (main при deploy, как invertY). */
  setRingMenuOn(on: boolean): void {
    this.ringMenuOn = on
    if (!on) this.hideRing()
  }
  /** Таб, для которого док открывался автоматически: смена активного таба
   *  на устройство открывает док один раз, пока владелец его не свернул. */
  private dockTabKey: string | null = null
  /** Нижняя полоса (тап): ручка дока с целью · чипы операций · кнопка ЛОГ. */
  private bar: HTMLElement | null = null
  private barOps: HTMLElement | null = null
  private barRaf = 0
  /** Строк лога, пришедших с момента последнего открытия лога (бейдж ЛОГ). */
  private logUnseen = 0
  private logLast: { row: HTMLElement; text: string; n: HTMLElement } | null = null
  private logLastKind: LogKind = 'info'
  private readonly toasts: HTMLElement
  private raf: number | null = null
  private pendingJobs: (() => void)[] = []
  private _active = false

  private myId: number | null = null
  private host = ''
  private hostKind: CyberKind | null = null
  private netMbps = 0
  private matchScores: readonly [number, number] = [0, 0]
  private matchTimeLeftSec = 0
  private scoreRefs: { score0: HTMLElement; score1: HTMLElement; timer: HTMLElement } | null = null
  private deckRam = 4
  private progs: readonly DeckProg[] = []
  private deckData: readonly DataItem[] = [] // §16.1: инвентарь MEM деки
  /** Анимированные cp-тосты (§19.2, плейтест «давай анимацию»): живая полоса
   *  трансфера из deck-сообщения 2 Гц; missed — тики без процесса (финиш). */
  private cpToasts: {
    key: string
    prog: 'cp' | 'mv'
    dev: string
    dst: string
    data: string
    mb: number
    wrap: HTMLElement
    fill: HTMLElement
    status: HTMLElement
    missed: number
    seen: boolean // карточка видела реальный прогресс (иначе — отказ на старте)
  }[] = []
  /** Карточки сканов (плейтест M5: «бабл ушёл, а portscan идёт»): живой %
   *  любой скан-программы из deck-сообщения 2 Гц (поле pct), финиш — как у
   *  cp: «ГОТОВО ✓», не видевшая прогресса карточка — отказ на старте. */
  private scanCards: {
    prog: string
    dev: string // "" у portscan без цели
    wrap: HTMLElement
    fill: HTMLElement
    status: HTMLElement
    missed: number
    seen: boolean // карточка видела реальный прогресс (иначе — отказ на старте)
  }[] = []
  /** DECRYPT-карточки (§16.4, плейтест «другую анимацию, со %»): голубой
   *  NPU-бар, крупный процент, бегущая hex-строка. Прогресс из двух каналов:
   *  job 1 Гц (SRV-джобы, всей команде) и deck-сообщение 2 Гц (джоба деки);
   *  CSS transition сглаживает низкую частоту. timer — hex-скрэмбл-интервал. */
  private jobCards: {
    key: string
    dev: string
    data: string
    wrap: HTMLElement
    fill: HTMLElement
    pct: HTMLElement
    scr: HTMLElement
    seen: boolean // карточка видела реальный прогресс (иначе — отказ на старте)
    missed: number // дековые: тики deck-сообщения без процесса (финиш)
    timer: number
  }[] = []
  private deckMemUsed = 0
  private deckMemCap = 0
  private deckDataBox: HTMLElement | null = null // живой список в табе ДЕКА
  private deckMemLine: HTMLElement | null = null
  private readonly hist = {
    cpu: [] as number[],
    npu: [] as number[],
    ram: [] as number[],
    net: [] as number[],
  }
  /** Обнаруженные устройства живут между джек-инами (туман войны — свои знания). */
  private devices = new Map<string, ScanDevice>()
  /** open-состояния дверей, газовых и водяных клапанов из снапа (общий механизм). */
  private readonly valveOpen = new Map<string, boolean>()
  private target: string | null = null
  private vulned = new Map<string, true>()
  /** Устройства с моим watcher-триггером (M3 §13.1) — для ореола на карте. */
  private watched = new Map<string, true>()
  /** Устройства с firewall и его хозяин (M3 §13.5) — ореол/бейдж + тост. */
  private firewalled = new Map<string, number>()
  /** Устройства с чьим-то antivirus (M3 §13.6) — ореол + тост об установке. */
  private antivirused = new Map<string, true>()
  /** Ленты камер (M3 §13.7): последний «кадр» по каждой МОЕЙ камере; живёт
   *  между перестройками DOM и обновляется на месте (клики не срываются). */
  private readonly camFeeds = new Map<string, readonly CamSeen[]>()
  /** Рапорт камеры (плейтест M3): время первого кадра по камере — «T+мм:сс»
   *  uptime ленты; предыдущий кадр — направление движения целей (Δ между
   *  кадрами 2 Гц); последний контакт — пустой стейт «N с назад». */
  private readonly camFirstFrame = new Map<string, number>()
  private readonly camPrevFrame = new Map<string, ReadonlyMap<number, CamSeen>>()
  private readonly camLastContact = new Map<string, { name: string; at: number }>()
  /** Радар-срезы watcher'а (M3 §13.1 №3): последний срез по каждому МОЕМУ
   *  watched-устройству; живёт между перестройками DOM, обновление на месте. */
  private readonly radarFeeds = new Map<string, readonly RadarWho[]>()
  private tabs: Tab[] = [{ key: 'deck', dev: null }]
  private panes: Pane[] = [{ tabKey: 'deck' }]
  private activePane = 0
  private splitDir: 'h' | 'v' = 'h'
  /** Мышиное меню «+ ТАБ» (клик по чипу); клавиатурный T — палитра, §12.6. */
  private menuOpen = false
  /** Режим палитры: 'run' = '/' программы, 'tab' = 'T' открыть таб (§12.6). */
  private paletteMode: 'run' | 'tab' = 'run'
  /** Палитра-дерево на тапе (§15.7): выбранный второй уровень (устройство)
   *  или null — ряд устройств. */
  private paletteDev: string | null = null
  /** §19.2 ls-листинг в палитре («терминал»): host ('deck'|devId), чьи
   *  данные показаны в списке кандидатов; null — обычные кандидаты.
   *  Сбрасывается ручным вводом (input-событие) и закрытием палитры. */
  private paletteLs: string | null = null
  /** §15.25: активный префикс-чип touch-палитры (CAM/SRV/S/…), null — сетка
   *  чипов. Только когда групп много: плоский список из 25+ устройств на
   *  телефоне — «пипец здоровый, искать неудобно скролом» (ревебр owner). */
  private paletteGroup: string | null = null
  /** Touch-дерево §19.2: уровень items хоста ('deck'|devId) / уровень
   *  приёмника cp (выбранный item). null — обычные уровни дерева. */
  private paletteDataHost: string | null = null
  private paletteDataItem: { host: string; key: string; prog: 'cp' | 'mv' } | null = null

  // Слэш-палитра (§13.3): командная строка запуска программ с клавиатуры.
  // input === null на тапе: дерево кнопок без поля ввода и без системной
  // клавиатуры — она съедала до 90% экрана (ревебр owner, §15.7).
  private palette: { wrap: HTMLElement; input: HTMLInputElement | null; list: HTMLElement } | null = null
  private paletteCands: readonly PalCand[] = []
  private paletteSel = -1
  /** Токен, который дополняет Tab: 0 = устройство, 1 = программа, у data
   *  (§19.2) — дальше по грамматике (хост → подкоманда → ключ → приёмник). */
  private paletteTok = 0
  private readonly cmdHistory: string[] = []
  private histIdx = 0

  // Refs для точечных обновлений без перестройки DOM (клики не срываются).
  private sparkRefs: SparkRef[] = []
  private progLists: HTMLElement[] = []
  private netmapBoxes: HTMLElement[] = []
  /** Табы управляемых устройств (двери + газ/вода клапаны): точечное обновление
   *  статуса/кнопки без перестройки DOM. kind нужен для подписи статуса. */
  private doorRefs: { dev: string; kind: 'door' | 'gas' | 'valve' | 'emp' | 'bridge' | 'breaker' | 'drain' | 'crusher' | 'trapdoor' | 'compactor' | 'mine' | 'turret' | 'zap' | 'laser' | 'emptrap' | 'flood'; status: HTMLElement; btn: HTMLButtonElement; bridge?: { id: string; yIn: number } }[] = []
  /** Кооп (§18.6/§18.2): перезарядка ЭМИ и высота мостов из snap.props;
   *  bridges — какие switch управляют мостами (данные карты); levelNames —
   *  подписи ярусов неткарты снизу вверх (B10…B1), step — шаг этажа. */
  private readonly empCd = new Map<string, number>()
  /** §18.8: фазы ловушек из snap.props (id → st) — кольца warn/strike на
   *  узлах неткарты: в кибер-режиме видно, ГДЕ ловушка активируется. */
  private readonly trapPhases = new Map<string, string>()
  /** §18.8: обесточена ли ловушка (off из снапа) — статус в табе устройства. */
  private readonly trapOff = new Map<string, boolean>()
  private readonly bridgeY = new Map<string, number>()
  private bridges = new Map<string, { id: string; yIn: number }>()
  private levelNames: string[] | null = null
  /** §18.15: контур здания — сеть вне него идёт на ярус «Улица». */
  private building: [number, number, number, number] | null = null
  private levelBase = 1
  private levelStep = 7
  /** §13.7 (ревебр): стадия кадра — canvas + полоса статуса + слой тегов
   *  целей + плашка «СЕКТОР ЧИСТ»; теги проектируются в updateCamFeeds по
   *  позе camLive (pose) — hackview не знает про Babylon. */
  private camRefs: {
    dev: string
    list: HTMLElement
    time: HTMLElement
    count: HTMLElement
    stage: HTMLElement
    live: HTMLCanvasElement
    tags: HTMLElement
    empty: HTMLElement
    /** §13.7 M6: компас-метка направления конуса + кнопка автопатруля. */
    compass: HTMLElement
    patrolBtn: HTMLButtonElement
  }[] = []
  /** §13.7: canvas живого кадра в табе камеры (одна панель за раз). */
  private camLiveCanvas: HTMLCanvasElement | null = null
  /** §13.7 M6: серверная ориентация/патруль камер из snap.props — компас. */
  private readonly camPose = new Map<string, { yaw: number; patrol: boolean }>()
  private radarRefs: { dev: string; list: HTMLElement; count: HTMLElement }[] = []

  constructor(private deps: HackViewDeps) {
    this.root = byId('hackview')
    this.root.classList.add('hidden')
    this.main = el('div', 'hv-main')
    this.toasts = el('div', 'hv-toasts')
    this.root.append(this.main, this.toasts)
    this.log = el('div', 'hv-log')
    const logHead = el('div', 'hv-log-head')
    logHead.append(txt('span', 'hv-log-title', t('hv.log.title')))
    const wide = el('button', 'hv-log-btn')
    wide.textContent = '⟷'
    wide.title = t('hv.log.wide')
    wide.addEventListener('click', () => {
      this.logWide = !this.logWide
      this.log.classList.toggle('wide', this.logWide)
      wide.title = t(this.logWide ? 'hv.log.narrow' : 'hv.log.wide')
    })
    const close = el('button', 'hv-log-btn')
    // §15.45: на тачe лог на весь экран — мелкого «×» не найти (ревебр owner
    // «непонятно, как из log выйти»): крупная подписанная кнопка
    close.textContent = IS_TOUCH ? `× ${t('hv.log.close')}` : '×'
    close.title = t('hv.log.close')
    close.addEventListener('click', () => {
      this.logManual = true
      this.logHide()
    })
    this.logOpenBtn = el('button', 'hv-log-open hidden')
    this.logOpenBtn.textContent = t('hv.log.title')
    this.logOpenBtn.title = t('hv.log.open')
    this.logOpenBtn.addEventListener('click', () => {
      this.logManual = false
      this.logShow()
    })
    logHead.append(wide, close)
    this.logBody = el('div', 'hv-log-body')
    if (!IS_TOUCH) {
      // карточки операций — в шапке лога, а не баблом поверх карты
      this.logBody.append(this.toasts)
    }
    this.log.append(logHead, this.logBody)
    if (!IS_TOUCH) this.log.classList.add('hidden') // на тапе лог — оверлей, классом не рулим
    window.addEventListener('keydown', this.onKeyDown)
    // §15.29: раскрой карты привязан к ориентации (landscape — широкие
    // колонки-полосы) — при повороте экрана карта перестраивается сама,
    // без ожидания следующего скана.
    if (IS_TOUCH) {
      const mq = matchMedia('(orientation: landscape) and (min-width: 600px)')
      mq.addEventListener('change', () => {
        if (this._active) this.schedule(() => this.updateNetmaps())
      })
    }
  }

  get active(): boolean {
    return this._active
  }

  /** Палитра открыта: ESC/Backspace принадлежат ей (закрытие), не джек-ауту. */
  get isPaletteOpen(): boolean {
    return this.palette !== null
  }

  setMyId(id: number | null): void {
    this.myId = id
    this.updateScoreRefs()
  }

  /** Счёт/таймер матча из снапа (как topbar в meat-режиме), но в шапке деки.
   *  Значения хранятся и для render(), DOM обновляется точечно — снап приходит
   *  30 Гц, перестраивать деку ради цифр нельзя. */
  setScores(scores: readonly [number, number], timeLeftSec: number): void {
    this.matchScores = scores
    this.matchTimeLeftSec = Math.max(0, timeLeftSec)
    this.updateScoreRefs()
  }

  private updateScoreRefs(): void {
    if (this.scoreRefs === null) return
    this.scoreRefs.score0.textContent = String(this.matchScores[0])
    this.scoreRefs.score1.textContent = String(this.matchScores[1])
    const m = Math.floor(this.matchTimeLeftSec / 60)
    const s = Math.floor(this.matchTimeLeftSec % 60)
    this.scoreRefs.timer.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    const myTeam = this.myId !== null ? this.deps.teamOf(this.myId) : null
    this.scoreRefs.score0.classList.toggle('mine', myTeam === 0)
    this.scoreRefs.score1.classList.toggle('mine', myTeam === 1)
  }

  activate(msg: JackinMsg, hostKind: CyberKind | null): void {
    window.addEventListener('pointerdown', this.unlockHeal, true)
    window.addEventListener('pointermove', this.unlockHeal, true)
    this._active = true
    this.host = msg.host
    this.hostKind = hostKind
    this.netMbps = msg.deck.net
    this.deckRam = msg.deck.ram > 0 ? msg.deck.ram : 4
    this.progs = []
    // cp-тосты прошлой сессии деки мертвы вместе с ней (transfers отменены
    // сервером при джек-ауте) — не оставляем висеть
    this.cpToasts = []
    // DECRYPT-карточки тоже: дековые джобы отменены джек-аутом, SRV живёт,
    // но её карточка пересоздастся из job при новом джек-ине. Интервалы —
    // остановить (утечка setInterval, §16.4). Контейнер — под ноль:
    // никаких зомби-карточек прошлой сессии.
    this.clearDeckOverlays()
    this.logManual = false
    // Дедупликаторы тостов-«находок» живут в синглтоне страницы и переживали
    // смерть/реконнект: повторный vulnscan той же цели приходил как «не новое»
    // и тост «УЯЗВИМОСТЬ НАЙДЕНА» глох — выглядело «vulnscan не находит»
    // (баг-репорт владельца 2026-11-15; сервер флаг ставит «навсегда», §12.4).
    // Каждая сессия деки заново анонсирует стоящие флаги после portscan.
    this.vulned = new Map()
    this.watched = new Map()
    this.firewalled = new Map()
    this.antivirused = new Map()
    this.hist.cpu.length = 0
    this.hist.npu.length = 0
    this.hist.ram.length = 0
    this.hist.net.length = 0
    this.target = null
    this.tabs = [{ key: 'deck', dev: null }]
    this.panes = [{ tabKey: 'deck' }]
    this.activePane = 0
    this.menuOpen = false
    this.root.classList.remove('hidden')
    this.render()
  }

  /** Смерть всех одноразовых оверлеев деки: карточки джобов (интервалы
   *  hex-скрэмбла — остановить, §16.4), тосты и строки лога. Общее у джек-ина
   *  (зомби-карточки прошлой сессии) и джек-аута (DECRYPT-карточка «51%»
   *  висела на экране навсегда). */
  private clearDeckOverlays(): void {
    for (const r of this.jobCards) window.clearInterval(r.timer)
    this.jobCards = []
    this.cpToasts = []
    this.scanCards = []
    this.toasts.replaceChildren()
    this.logBody.querySelectorAll<HTMLElement>('.hv-log-row').forEach((n) => n.remove())
    this.logLast = null
    this.logWide = false
    this.log.classList.remove('wide')
    this.logHide()
  }

  /** Самочинение курсора: в деке указатель принадлежит WM-панелям; если
   *  браузер всё ещё держит pointer-lock, курсор мёртв и панели не кликаются
   *  (баг owner 2026-12-20 «мышка больше не работает» при открытой деке).
   *  Любой клик/движение внутри деки отпускает захват. */
  private unlockHeal = (): void => {
    if (document.pointerLockElement) document.exitPointerLock()
  }

  deactivate(): void {
    if (!this._active) return
    this._active = false
    window.removeEventListener('pointerdown', this.unlockHeal, true)
    window.removeEventListener('pointermove', this.unlockHeal, true)
    // §13.7: живой кадр камеры живёт только в открытой деке.
    if (this.camLiveCanvas !== null) {
      this.deps.camLive?.detach()
      this.camLiveCanvas = null
    }
    this.menuOpen = false
    this.closePalette()
    this.netmapZoom = HackView.NETMAP_ZOOM0 // зум/пан карты не переживает сессию деки
    this.netmapCenter = { x: HackView.NETMAP_W / 2, y: HackView.NETMAP_H / 2 }
    this.netmapLand = false // §15.29: следующая сессия пересинхронизирует раскрой
    // §15.26: jack-out посреди жеста — залипшие указатели/холд въелись бы в
    // следующий render() деки (гейт §15.26 увидел бы «жест идёт» вечно).
    this.netmapPointers.clear()
    this.pinchDist = 0
    this.netmapPanLast = null
    this.netmapDragged = false
    this.netmapRenderHeld = false
    this.watchSecOpen.clear() // §15.32: аккордеоны — defaults на следующий джек-ин
    this.pendingJobs = []
    if (this.raf !== null) {
      window.cancelAnimationFrame(this.raf)
      this.raf = null
    }
    this.root.classList.add('hidden')
    this.main.replaceChildren()
    // Тосты деки умирают с декой (плейтест: после смерти на экране навсегда
    // висела DECRYPT-карточка «51%» — массивы чистились, DOM нет). Интервалы
    // hex-скрэмбла DECRYPT-карточек — тоже.
    this.clearDeckOverlays()
    this.sparkRefs = []
    this.progLists = []
    this.netmapBoxes = []
    this.doorRefs = []
    this.camRefs = []
    this.radarRefs = []
  }

  onDeck(msg: DeckMsg): void {
    // §20.6: загрузка устройств приходит с deck (2 Гц), не со scan: занятые
    // помечаем, остальные гасим — кольца на карте пересобираются
    for (const d of this.devices.values()) d.load = msg.load?.get(d.id)
    this.updateLoadRings()
    this.push('cpu', msg.cpuLoad)
    this.push('npu', msg.npuLoad)
    this.push('ram', msg.ramUsed)
    this.push('net', msg.netLoad)
    this.progs = msg.progs
    this.deckData = msg.data ?? []
    this.deckMemUsed = msg.memUsed ?? this.deckMemUsed
    this.deckMemCap = msg.mem ?? this.deckMemCap
    this.updateCpToasts()
    this.schedule(() => this.updateDeckData())
    // подсветка каналов активных операций (path в progs) — 2 Гц с deck-тиком.
    // §15.26: только hi-слой, без rebuild каркаса — карта не вырывает палец
    // посреди пана/пинча.
    this.schedule(() => this.refreshNetmapHi())
  }

  onScan(msg: ScanMsg): void {
    const next = new Map<string, ScanDevice>()
    for (const d of msg.devices) next.set(d.id, d)
    // vulnscan завершился: сервер присылает vulned:true — хакер должен это
    // увидеть (иначе «нажал 2 и ничего не произошло»).
    for (const d of msg.devices) {
      if (d.vulned && !this.vulned.has(d.id)) {
        this.toast(t('hv.vulnFound', { id: d.id.toUpperCase() }), 'ok', d.id)
      }
    }
    this.vulned = new Map([...next].filter(([, d]) => d.vulned === true).map(([id]) => [id, true] as const))
    // Обратная связь watcher'а (§13.1): установка видна на карте и тостом.
    for (const d of msg.devices) {
      if (d.watched === true && !this.watched.has(d.id)) {
        this.toast(t('hv.watcherActive', { id: d.id.toUpperCase() }), 'ok', d.id)
      }
    }
    this.watched = new Map([...next].filter(([, d]) => d.watched === true).map(([id]) => [id, true] as const))
    // Обратная связь firewall (§13.5): фильтр наблюдаем из сети; тост — на
    // новое появление или смену хозяина (чей — видно в подписи бейджа).
    for (const d of msg.devices) {
      const by = d.firewalled === true ? d.firewalledBy ?? 0 : 0
      if (by !== 0 && this.firewalled.get(d.id) !== by) {
        this.toast(`FIREWALL: ${d.id.toUpperCase()} (${this.fwLabel(by)})`, 'warn', d.id)
      }
    }
    this.firewalled = new Map(
      [...next]
        .filter(([, d]) => d.firewalled === true && d.firewalledBy !== undefined)
        .map(([id, d]) => [id, d.firewalledBy as number] as const),
    )
    // Обратная связь antivirus (§13.6): резидентный процесс видим всем
    // скавшим; износ (oreol исчез) — атакующий видит, что путь открыт.
    for (const d of msg.devices) {
      if (d.antivirused === true && !this.antivirused.has(d.id)) {
        this.toast(`ANTIVIRUS: ${d.id.toUpperCase()}`, 'warn', d.id)
      }
    }
    this.antivirused = new Map([...next].filter(([, d]) => d.antivirused === true).map(([id]) => [id, true] as const))
    // Таб на устройство при появлении владения (ГДД §12.6).
    for (const d of msg.devices) {
      if (d.owner !== null && d.owner === this.myId && !this.tabs.some((t) => t.dev === d.id)) {
        this.tabs.push({ key: `dev:${d.id}`, dev: d.id })
        if (this._active) {
          this.toast(t('hv.captured', { id: d.id.toUpperCase(), kind: KIND_LABEL[d.kind], n: this.tabs.length - 1 }), 'ok')
        }
      }
    }
    // §13.7: камеру у меня отобрали — лента гаснет (иначе висел бы старый кадр).
    for (const [id, d] of next) {
      if (d.kind === 'camera' && d.owner !== this.myId) {
        this.camFeeds.delete(id)
        this.camFirstFrame.delete(id)
        this.camPrevFrame.delete(id)
        this.camLastContact.delete(id)
      }
      // §13.1: watcher'а на устройстве больше нет (у меня) — радар-срез гаснет;
      // журнал живёт на устройстве, данные приходят прямо в scan.devices[].log.
      if (d.watched !== true) this.radarFeeds.delete(id)
    }
    this.tabs = this.tabs.filter((t) => t.dev === null || next.has(t.dev))
    for (const p of this.panes) {
      if (!this.tabs.some((t) => t.key === p.tabKey)) p.tabKey = 'deck'
    }
    if (this.target !== null && !next.has(this.target)) this.target = null
    this.devices = next
    // Открытая палитра-дерево (touch) — список устройств устарел со сканом.
    if (this.palette !== null && this.palette.input === null) {
      if (this.paletteDev !== null && !next.has(this.paletteDev)) this.paletteDev = null
      // §15.25: группа пропала со сканом (устройства рас-сканированы) — на чипы
      if (this.paletteGroup !== null && ![...next.keys()].some((id) => this.devGroup(id) === this.paletteGroup))
        this.paletteGroup = null
      this.updatePalette()
    }
    this.schedule(() => this.render())
  }

  onDenied(msg: DeniedMsg): void {
    if (!this._active) return
    this.netmapDeny(msg.dev ?? this.target)
    // cp_cancel (§19.2): у активного cp/mv-тоста своя судьба — полоса
    // краснеет и мигает («ой-ой отказ»), общий тост не нужен (дубль).
    if (msg.reason === 'cp_cancel') {
      this.failCpToasts(msg.dev ?? '')
      return
    }
    // Отказ decrypt (§16.4): красим ТУ ЖЕ DECRYPT-карточку (плейтест «два
    // прогрессбара» — вторую не плодим); нет карточки — готовая красная.
    if (msg.prog === 'decrypt') {
      const r = this.jobCards.find((x) => x.data === msg.data)
      if (r !== undefined) {
        this.jobCardFinish(r, false)
      } else {
        this.denyCard('decrypt', msg.data ?? '', msg.reason)
      }
      return
    }
    // Отказ data-операции (denied несёт prog/data, §19.2): красим ТУ ЖЕ
    // оптимистичную карточку красным мигающим баром (плейтест: «два
    // прогрессбара» — вторую не плодим); карточки нет (rm или рассинхрон) —
    // создаём готовую красную.
    if (msg.prog === 'cp' || msg.prog === 'mv' || msg.prog === 'rm') {
      const base = DENIED_TEXT[msg.reason] ?? t('hv.denied.generic', { reason: msg.reason })
      const r =
        msg.prog === 'rm'
          ? undefined
          : this.cpToasts.find((x) => x.prog === msg.prog && x.data === msg.data)
      if (r !== undefined) {
        this.cpToasts = this.cpToasts.filter((x) => x !== r)
        this.failCard(r, base)
      } else {
        this.denyCard(msg.prog, msg.data ?? '', msg.reason)
      }
      return
    }
    const base = DENIED_TEXT[msg.reason] ?? t('hv.denied.generic', { reason: msg.reason })
    // Запертая дверь (§16.7): подсказка ДЕЙСТВИЯ — код с клавиатуры у двери,
    // а не общий «НУЖЕН TROJAN» (баг owner 2026-12-20 «взломал дверь, она
    // не открывается — не понимаю, что делать»). Отбитый antivirus (§13.6,
    // ред. 2026-12-22: denied с dev) — тот же вид: хост в скобках, без
    // «НУЖЕН TROJAN» (там trojan и не нужен — установка отбита).
    if (msg.reason === 'locked' || msg.reason === 'antivirus' || msg.reason === 'busy') {
      // имя хоста в тексте — само станет кнопкой (logText)
      this.toast(msg.dev !== undefined ? `${base} (${msg.dev.toUpperCase()})` : base, 'deny')
      return
    }
    // firewall_scan несёт хост с фильтром (§13.5) — показываем, ГДЕ упёрся
    // и что с этим делать (плейтест M4: тост без действия бесполезен).
    this.toast(
      msg.dev !== undefined
        ? t('hv.denied.firewallAction', { base, dev: msg.dev.toUpperCase() })
        : base,
      // хост с фильтром назван в тексте — кнопка из него
      'deny',
    )
  }

  /** Кольцо загрузки на узлах карты (§20.6): тонкое, вплотную к кружку узла;
   *  < 50 % — приглушённое, < 100 % — жёлтое, 100 % — красное (trojan на
   *  хост не ставится, §20.4). Пересобирается на каждом deck: карты
   *  перестраиваются редко, а снимок загрузки живёт полсекунды. */
  private updateLoadRings(): void {
    for (const old of this.root.querySelectorAll('circle.svg-load')) old.remove()
    for (const [id, d] of this.devices) {
      const load = d.load
      if (load === undefined) continue
      const peak = Math.max(load[0], load[1])
      if (peak <= 0) continue
      const cls = peak >= 1 ? 'svg-load svg-load-full' : peak > 0.5 ? 'svg-load svg-load-high' : 'svg-load'
      const nodes = this.root.querySelectorAll<SVGCircleElement>(`circle.svg-node[data-dev="${CSS.escape(id)}"]`)
      for (const c of nodes) {
        const ring = svgEl('circle') as SVGCircleElement
        ring.setAttribute('cx', c.getAttribute('cx') ?? '')
        ring.setAttribute('cy', c.getAttribute('cy') ?? '')
        ring.setAttribute('r', String((Number(c.getAttribute('r')) || 7) * 1.3))
        ring.setAttribute('class', cls)
        c.after(ring)
      }
    }
  }

  /** Карточка отказа data-операции: бар полный красный, мигает (§19.2). */
  private denyCard(prog: 'cp' | 'mv' | 'rm' | 'decrypt', key: string, reason: string): void {
    const wrap = el('div', 'hv-toast hv-cptoast fail')
    const row = el('div', 'cprow')
    row.append(
      txt('span', 'cptitle', `${prog.toUpperCase()} ${key.toUpperCase()} ✗`),
      txt('span', 'cpdst', t('hv.denied.short')),
    )
    const bar = el('div', 'cpbar')
    const fill = el('div', 'cpbar-fill')
    fill.style.width = '100%'
    bar.append(fill)
    const base = DENIED_TEXT[reason] ?? t('hv.denied.generic', { reason })
    const status = txt('div', 'cpstatus', base)
    wrap.append(row, bar, status)
    this.pushCards(wrap)
    this.fadeCard(wrap, 2600)
  }

  /** Сработал watcher (M3 §13.2): чужой джек-ин в устройство с моим триггером. */
  onAlert(text: string): void {
    if (!this._active) return
    this.toast(text, 'warn')
  }

  /** Событие режима для лога деки (§18.10: действия FIREBIRD — «мои
   *  watcher + ИИ», owner 2026-12-26); приходит только при открытой деке. */
  logCoop(text: string, dev?: string): void {
    this.toast(text, 'warn', dev)
  }

  /** Лента камеры (M3 §13.7): «кадр» 2 Гц по моей камере. Храним даже вне
   *  hackview — открыв таб, хакер видит последний кадр сразу. */
  onCam(msg: CamMsg): void {
    this.camFeeds.set(msg.dev, msg.seen)
    const now = performance.now()
    if (!this.camFirstFrame.has(msg.dev)) this.camFirstFrame.set(msg.dev, now)
    // контакт есть → обновляем «последний контакт» (кадр атомарен, время одно)
    if (msg.seen.length > 0) {
      const prev = this.camLastContact.get(msg.dev)
      const keep = prev !== undefined && msg.seen.some((s) => s.name === prev.name) ? prev.name : msg.seen[msg.seen.length - 1].name
      this.camLastContact.set(msg.dev, { name: keep, at: now })
    }
    this.schedule(() => this.updateCamFeeds())
  }

  /** Радар-срез watcher'а (M3 §13.1 №3): 1 Гц по моему watched-устройству.
   *  Храним даже вне hackview — открыв таб, хакер видит срез сразу. */
  onRadar(msg: RadarMsg): void {
    this.radarFeeds.set(msg.dev, msg.who)
    this.schedule(() => this.updateRadar())
  }

  /** Кооп (§18.2): мосты карты (switch → мост) и этажи для ярусов неткарты
   *  (снизу вверх: B10…B1); floors === null — арена. */
  setCoopMap(bridges: Map<string, { id: string; yIn: number }>, floors: readonly { y: number; name: string }[] | null, building: [number, number, number, number] | null = null): void {
    this.bridges = bridges
    this.building = floors !== null ? building : null
    if (floors !== null && floors.length > 1) {
      // /api/map отдаёт floors сверху вниз (floors[0] — подъезд, наибольший y),
      // а levelOf() ожидает base=нижний этаж и положительный шаг — иначе
      // формула зеркалит стек и устройства попадают на чужие ярусы.
      this.levelBase = Math.min(floors[0].y, floors[floors.length - 1].y)
      this.levelStep = Math.abs(floors[1].y - floors[0].y)
      // Имена — по возрастанию y (не «перевернуть как пришло»: порядок
      // массива от парсера менялся, и 0-й этаж получал имя «−7»).
      this.levelNames = [...floors].sort((a, b) => a.y - b.y).map((f) => f.name)
    } else {
      this.levelNames = null
    }
  }

  /** Состояние дверей/газовых клапанов из snap.props (без перестройки DOM). */
  updateProps(props: readonly SnapProp[]): void {
    let changed = false
    let camChanged = false
    for (const p of props) {
      // Кооп: ЭМИ-перезарядка и положение мостов (§18.6, §18.2)
      if (p.kind === 'emp') {
        const cd = p.cd ?? 0
        if ((this.empCd.get(p.id) ?? 0) !== cd) {
          this.empCd.set(p.id, cd)
          changed = true
        }
      } else if (p.kind === 'bridge' && p.y !== undefined && Math.abs((this.bridgeY.get(p.id) ?? -999) - p.y) > 0.05) {
        this.bridgeY.set(p.id, p.y)
        changed = true
      } else if (p.st !== undefined || (p.kind !== undefined && isTrapKind(p.kind) && p.off !== undefined)) {
        if (p.kind !== undefined && isTrapKind(p.kind)) this.trapOff.set(p.id, p.off === 1)
        if ((this.trapPhases.get(p.id) ?? '') !== (p.st ?? '')) {
        // §18.8: фаза ловушки — кольцо на её узле неткарты (запрос owner
        // 2026-12-20: «нихрена не видел, где именно ловушка активируется»
        // в кибер-режиме).
          this.trapPhases.set(p.id, p.st ?? '')
          changed = true
        }
      }
    }
    for (const p of props) {
      // газ (M4 §14.2) и водяной клапан (§14.6.1) — то же поле open,
      // тот же механизм таб-панели, что у двери
      if ((p.kind !== 'door' && p.kind !== 'gas' && p.kind !== 'valve' && p.kind !== 'breaker' && p.kind !== 'drain') || p.open === undefined) continue
      if (this.valveOpen.get(p.id) !== p.open) {
        this.valveOpen.set(p.id, p.open)
        changed = true
      }
    }
    // §13.7 M6: ориентация/патруль камер — компас и кнопка в табе
    // (updateCamFeeds читает; структура не меняется — точечный апдейт).
    for (const p of props) {
      if (p.kind !== 'camera' || p.yaw === undefined) continue
      const prev = this.camPose.get(p.id)
      if (prev === undefined || prev.yaw !== p.yaw || prev.patrol !== (p.patrol === true)) {
        this.camPose.set(p.id, { yaw: p.yaw, patrol: p.patrol === true })
        camChanged = true
      }
    }
    if (changed) this.schedule(() => this.updateDoorStates())
    // Поза камеры (патруль/чужой доворот) меняется КАЖДЫЙ снапшот — полный
    // rebuild ленты на этой частоте ронял FPS (плейтест: «автопатруль —
    // низкий фреймрейт»). Компас/кнопка — точечное обновление одного CSS-свойства;
    // сама лента живёт своим темпом 2 Гц (onCam).
    if (camChanged) this.schedule(() => this.updateCamPose())
  }

  /** §13.7 M6: только компас и кнопка патруля — без пересборки ленты. */
  private updateCamPose(): void {
    for (const ref of this.camRefs) {
      const pose = this.camPose.get(ref.dev)
      if (pose === undefined) continue
      const deg = ((pose.yaw * 180) / Math.PI + 360) % 360
      ref.compass.style.setProperty('--cam-dir', `${Math.round((deg / 360) * 100)}%`)
      const on = pose.patrol
      if (ref.patrolBtn.classList.contains('on') !== on) {
        ref.patrolBtn.classList.toggle('on', on)
        ref.patrolBtn.textContent = on ? t('hv.cam.patrolOn') : t('hv.cam.patrolOff')
      }
    }
  }

  // ── раскладка WM ────────────────────────────────────────────────────────

  private schedule(job: () => void): void {
    if (!this._active) return
    this.pendingJobs.push(job)
    if (this.raf !== null) return
    this.raf = window.requestAnimationFrame(() => {
      this.raf = null
      const jobs = this.pendingJobs
      this.pendingJobs = []
      for (const j of jobs) j()
    })
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this._active) return
    // Автоповтор не исполняем: удержание plain W закрывало бы табы один за
    // другим, удержание Space — спамил бы TOGGLE двери, Enter в палитре —
    // перезапускал программы. Редактирование текста в палитре не страдает:
    // там повтор — дефолт браузера, а не наш обработчик.
    if (e.repeat) return
    const mod = e.ctrlKey || e.metaKey
    // CTRL/CMD+ALT+DEL перехватывает main.ts (шлёт jackout) — здесь только
    // не отдаём комбинацию браузеру повторно.
    if (e.altKey && mod && e.code === 'Delete') {
      e.preventDefault()
      return
    }
    // Палитра открыта — дека-хоткеи заблокированы, кроме её навигации
    // (ГДД §13.3); CTRL/CMD+ALT+DEL выше уже отдан main.ts.
    if (this.palette !== null) {
      this.onPaletteKey(e)
      return
    }
    // Мышино меню «+ ТАБ» (клик по чипу) закрывается Escape — палитра для T
    // теперь основной клавиатурный путь, но жест для мыши остаётся.
    if (e.code === 'Escape' && this.menuOpen) {
      e.preventDefault()
      this.menuOpen = false
      this.schedule(() => this.render())
      return
    }
    // WM-хоткеи — PLAIN T/W/H/V (ГДД §12.1/§12.6, плейтест M3): Cmd/Ctrl+T/W
    // резервирует браузер (новая вкладка / закрытие вкладки), до страницы не
    // доходят — поэтому модификаторный вариант был мёртв физически. Plain W/H/V
    // не конфликтуют с FPS-управлением: в деке controls.frozen, при джек-ауте
    // клавиши сбрасываются (resetKeys). Пробел/цифры палитры — ниже.
    if (!mod && !e.altKey) {
      // T — палитра в режиме «таб»: фильтр устройства + Enter = открыть таб
      // (плейтест M3: «надо можно было T CAM2», как / в режиме программ).
      if (e.code === 'KeyT') {
        e.preventDefault()
        this.openPalette('tab')
        return
      }
      // W — в сплите снимает ПАНЕЛЬ (окно), а не таб: иначе при сплитах
      // «закрыть» не закрывал ничего (панель деки refuse'ила) — плейтест M3.
      if (e.code === 'KeyW') {
        e.preventDefault()
        if (this.panes.length > 1) this.removePane(this.activePane)
        else this.closeActiveTab()
        return
      }
      if (e.code === 'KeyH') {
        e.preventDefault()
        this.split('h')
        return
      }
      if (e.code === 'KeyV') {
        e.preventDefault()
        this.split('v')
        return
      }
    }
    // Ctrl/Cmd+любое (кроме тройки, отобранной выше) — территория браузера:
    // не перехватываем и не исполняем (как раньше: мода не доходит до F/Space/
    // программ ниже).
    if (mod) return
    // Переключение табов — F1..F9. Цифры с Ctrl/Cmd тоже зарезервированы
    // браузером (переключение вкладок), plain-цифры = программы деки ниже.
    const f = keyIndex(e.code, 'F')
    if (f !== null) {
      e.preventDefault() // F1 иначе открывает помощь браузера
      if (f < this.tabs.length) {
        this.panes[this.activePane].tabKey = this.tabs[f].key
        this.schedule(() => this.render())
      }
      return
    }
    // ПРОБЕЛЬ на табе двери-владения = TOGGLE (плейтест M3) — как кнопка,
    // но с клавиатуры. Сервер валидирует ctrl, это только UX. Газ (M4 §14.2)
    // — то же правило: взвод клапана пробелом на своём табе газа.
    if (e.code === 'Space') {
      // ПРОБЕЛ = TOGGLE на табе двери-владения — ВЕЗДЕ, даже когда фокус на
      // кнопке (фикс плейтеста: после Enter на линке фокус оставался на чипе
      // S1, и пробел «не работал» до клика мышью). preventDefault гасит
      // нативную активацию сфокусированной кнопки — двойного тоггла нет.
      const pane0 = this.panes[this.activePane]
      const tab0 = this.tabs.find((t) => t.key === pane0?.tabKey)
      const dev0 = tab0?.dev !== null && tab0?.dev !== undefined ? this.devices.get(tab0.dev) : undefined
      // ЭМИ (§18.6) — импульс командой: как кнопка «ИМПУЛЬС», валидирует сервер
      // (доступен союзникам владельца; отказ покажет denied-тост).
      if (dev0 !== undefined && dev0.kind === 'emp') {
        e.preventDefault()
        this.deps.send({ t: 'ctrl', dev: dev0.id, action: 'toggle' })
        return
      }
      // Switch моста (§18.2) — «убрать/выдвинуть» пробелом, как кнопка панели;
      // не-владельцу — та же подсказка, что в панели.
      if (dev0 !== undefined && dev0.kind === 'switch' && this.bridges.has(dev0.id)) {
        e.preventDefault()
        if (dev0.owner === this.myId) {
          this.deps.send({ t: 'ctrl', dev: dev0.id, action: 'toggle' })
        } else {
          this.toast(t('hv.bridgeNeedTrojan'))
        }
        return
      }
      // Ловушки и слив (§18.8) — те же контроллеры с TOGGLE: пробел должен
      // работать на их табах так же, как кнопка в панели (плейтест 2026-12-20).
      if (dev0 !== undefined && (dev0.kind === 'door' || dev0.kind === 'gas' || dev0.kind === 'valve' || dev0.kind === 'breaker' || isTrapKind(dev0.kind) || dev0.kind === 'drain')) {
        e.preventDefault()
        if (dev0.owner === this.myId) {
          this.deps.send({ t: 'ctrl', dev: dev0.id, action: 'toggle' })
        } else {
          // Не-владелец: молчаливый пробел выглядел как «клавиша мертва»
          // (плейтест M4) — явно говорим, почему и что делать.
          this.toast(t('hv.notOwnerNeedTrojan', { dev: dev0.id.toUpperCase() }))
        }
      }
      return
    }
    // Палитра программ — из ЛЮБОГО таба, не только деки: после сплита/H/V
    // активная панель могла уехать на устройство, и `/` молчал (плейтест M3).
    // e.code — физическая клавиша: слэш работает в любой раскладке (в русской
    // e.key = '.', а code всё равно 'Slash'). Firefox иначе открывает quick-find.
    if (e.code === 'Slash' && !e.altKey) {
      e.preventDefault()
      this.openPalette('run')
      return
    }
    // Хоткеи программ — из ЛЮБОГО таба (плейтест M4: S/V/D/G/T/R/CAM тоже,
    // не только дека; ГДД §12.6). Цель — устройство АКТИВНОГО таба: «смотрю
    // на D1 — цифры работают на D1», а не на последнюю цель с карты (фикс
    // плейтеста: софт уходил на S1, с которого открыли таб). На деке цель —
    // выбранная на карте сети, как раньше.
    const tabDev = this.activeTabDev()
    if (e.code === 'Digit1') {
      e.preventDefault()
      this.runProgAt('portscan', tabDev)
    } else if (e.code === 'Digit2') {
      e.preventDefault()
      this.runProgAt('vulnscan', tabDev)
    } else if (e.code === 'Digit3') {
      e.preventDefault()
      this.runProgAt('trojan', tabDev)
    } else if (e.code === 'Digit4') {
      e.preventDefault()
      this.runProgAt('watcher', tabDev)
    } else if (e.code === 'Digit5') {
      e.preventDefault()
      this.runProgAt('firewall', tabDev)
    } else if (e.code === 'Digit6') {
      e.preventDefault()
      this.runProgAt('antivirus', tabDev)
    } else if (e.code === 'Digit8' && gameMode() === 'coop') {
      e.preventDefault()
      this.runProgAt('rootkit', tabDev)
    } else if (e.code === 'Digit7') {
      e.preventDefault()
      this.dataEntry()
    }
  }

  private split(dir: 'h' | 'v'): void {
    if (this.panes.length >= MAX_PANES) {
      this.toast(t('hv.maxPanes'))
      return
    }
    if (this.panes.length === 1) this.splitDir = dir
    const shown = new Set(this.panes.map((p) => p.tabKey))
    // Плейтест 2026-11-20: сплит от таба камеры брал деку («везде деку
    // пытаются запихнуть») — новый пан берёт СКРЫТЫЙ таб того же типа,
    // иначе любой скрытый, иначе дублирует активный (как раньше)
    const kindOf = (t: Tab): string =>
      t.dev === null ? 'deck' : this.devices.get(t.dev)?.kind ?? 'other'
    const activeKey = this.panes[this.activePane]?.tabKey ?? this.tabs[0].key
    const kind = kindOf(this.tabs.find((t) => t.key === activeKey) ?? this.tabs[0])
    const tab =
      this.tabs.find((t) => !shown.has(t.key) && kindOf(t) === kind) ??
      this.tabs.find((t) => !shown.has(t.key)) ??
      this.tabs[0]
    this.panes.push({ tabKey: tab.key })
    this.activePane = this.panes.length - 1
    this.schedule(() => this.render())
  }

  private removePane(i: number): void {
    if (this.panes.length <= 1) return
    this.panes.splice(i, 1)
    this.activePane = Math.min(this.activePane, this.panes.length - 1)
    this.schedule(() => this.render())
  }

  private closeActiveTab(): void {
    const pane = this.panes[this.activePane]
    const tab = this.tabs.find((t) => t.key === pane.tabKey)
    if (tab === undefined || tab.dev === null) {
      this.toast(t('hv.deckNotClosable'))
      return
    }
    this.tabs = this.tabs.filter((t) => t !== tab)
    for (const p of this.panes) {
      if (p.tabKey === tab.key) p.tabKey = 'deck'
    }
    this.schedule(() => this.render())
  }

  private ensureTab(dev: string): void {
    let tab = this.tabs.find((t) => t.dev === dev)
    if (tab === undefined) {
      tab = { key: `dev:${dev}`, dev }
      this.tabs.push(tab)
    }
    this.panes[this.activePane].tabKey = tab.key
  }

  private activatePane(i: number): void {
    if (this.activePane === i || this.panes[i] === undefined) return
    this.activePane = i
    // только классы, без перестройки — клик по кнопке панели не сорвётся
    this.main.querySelectorAll('.hv-pane').forEach((n, idx) => n.classList.toggle('active', idx === i))
  }

  private runProg(prog: RunProg): void {
    this.runProgAt(prog, null)
  }

  /** Запуск программы; dev — до-поленная цель слэш-палитры (null = this.target).
   *  Гейты и протокол те же, что у кнопок/хоткеев деки (§13.3). */
  private runProgAt(prog: RunProg, dev: string | null): void {
    uiEvent('ui_run_program', { prog, target: dev ?? '' }) // §19.2: UI-событие кибердека
    // rootkit (§18.7): цель выбирает сервер. dev уходит в протоколе только
    // для устройств-излучателей (emp/emptrap): rootkit перепрошивает дроида,
    // оглушённого ЭТОМ излучателем; иначе rootkit общий, от точки джек-ина.
    let rkDev: string | null = null
    if (prog === 'rootkit') {
      const cand = dev ?? this.target
      if (cand !== null && ROOTKIT_DEV_KINDS.has(this.devices.get(cand)?.kind ?? '')) rkDev = cand
    }
    const needDev = prog !== 'portscan' && prog !== 'rootkit' // rootkit цель выбирает сервер (§18.7)
    const target = dev ?? this.target
    if (needDev && target === null) {
      this.toast(t('hv.pickTarget'))
      return
    }
    if (dev !== null) this.target = dev
    this.deps.send(
      prog === 'rootkit'
        ? rkDev !== null
          ? { t: 'run', prog, dev: rkDev }
          : { t: 'run', prog }
        : needDev && target !== null
          ? { t: 'run', prog, dev: target }
          : { t: 'run', prog },
    )
    // цель могла смениться (палитра «dev prog», кнопки деки) — перерисовка
    // ИНАЧЕ: netmap-кольцо и табы показывают СТАРУЮ цель, пока не придёт
    // новое событие (баг owner 2026-12-20 «uplink vulnscan — цель старая»).
    this.schedule(() => this.render())
    // Сканы живут своей карточкой с % (плейтест: «бабл ушёл, а portscan
    // идёт») — тост-«ЗАПУЩЕНО» у них только дубль.
    if (SCAN_PROGS.has(prog)) {
      this.scanCardStart(prog, needDev && target !== null ? target : '')
      return
    }
    const progLabel = PROG_LABEL[prog] ?? prog
    this.toast(
      needDev && target !== null
        ? t('hv.startedTarget', { prog: progLabel, dev: target.toUpperCase() })
        : t('hv.started', { prog: progLabel }),
      'ok',
      target ?? undefined,
    )
  }

  /** Карточка скана: полоса с % (deck 2 Гц, поле pct) и ETA — portscan
   *  без цели это «ПОИСК СЕТИ», у целевых сканов цель в заголовке. */
  private scanCardStart(prog: string, dev: string): void {
    const wrap = el('div', 'hv-toast hv-cptoast scan')
    const row = el('div', 'cprow')
    row.append(
      txt('span', 'cptitle', `${PROG_LABEL[prog as RunProg] ?? prog.toUpperCase()}${dev === '' ? '' : ` · ${dev.toUpperCase()}`}`),
      txt(
        'span',
        'cpdst',
        dev === ''
          ? t('hv.scan.searchNet')
          : prog === 'vulnscan' || prog === 'portscan'
            ? t('hv.scan.scanning')
            : t('hv.scan.installing'),
      ),
    )
    const bar = el('div', 'cpbar')
    const fill = el('div', 'cpbar-fill')
    fill.style.width = '0%'
    bar.append(fill)
    const status = txt('div', 'cpstatus', '0%')
    wrap.append(row, bar, status)
    this.pushCards(wrap)
    this.scanCards.push({ prog, dev, wrap, fill, status, missed: 0, seen: false })
    this.capToasts() // §15.30
  }

  /** 2 Гц: прогресс скан-карточек из deck-сообщения; два тика без процесса —
   *  финиш (как у cp-тостов: видевшая прогресс — «ГОТОВО ✓», не видевшая —
   *  отказ сервера на старте). */
  private updateScanCards(): void {
    for (const r of [...this.scanCards]) {
      const p = this.progs.find((q) => q.prog === r.prog && (q.dev ?? '') === r.dev)
      if (p !== undefined) {
        r.seen = true
        r.missed = 0
        r.fill.style.width = `${Math.round(p.pct * 100)}%`
        const eta = Math.ceil(p.etaMs / 1000)
        r.status.textContent = t('hv.scan.status', { pct: Math.round(p.pct * 100), eta })
        continue
      }
      r.missed += 1
      if (r.missed < 2) continue
      this.scanCards = this.scanCards.filter((x) => x !== r)
      if (r.seen) {
        r.wrap.classList.add('ok')
        r.fill.style.width = '100%'
        r.status.textContent = t('hv.done')
        this.fadeCard(r.wrap, 1300)
      } else {
        r.wrap.classList.add('fail')
        r.fill.style.width = '100%'
        r.status.textContent = t('hv.failedAtStart')
        this.fadeCard(r.wrap, 2200)
      }
    }
  }

  // ── команда данных `data` (§19.2) ───────────────────────────────────────

  /** Устройство АКТИВНОГО таба (дека → null). */
  private activeTabDev(): string | null {
    const pane = this.panes[this.activePane]
    return pane !== undefined ? (this.tabs.find((t) => t.key === pane.tabKey)?.dev ?? null) : null
  }

  /** Контекст данных (§19.2, плейтест: «жму data ls — а оно на деке, хотя
   *  T1 затроянен»): устройство активного таба → выбранная на карте цель →
   *  дека. Как у остального софта: цель — то, на что жал. */
  private dataCtxHost(): string {
    const dev = this.activeTabDev()
    if (dev !== null) return dev
    if (this.target !== null) return this.target
    return 'deck'
  }

  /** Токен — адресуемый хост data: 'deck' (алиас localhost, §19.2) или
   *  устройство (префикс, уникальный). */
  private dataHostAt(q: string): string | null {
    if (q === 'deck' || q === 'localhost') return 'deck'
    if (q === '') return null
    const m = [...this.devices.values()].filter((d) => this.devMatch(d, q))
    return m.length === 1 ? m[0].id : (m.find((d) => d.id === q)?.id ?? null)
  }

  /** Видимые items хоста: дека всегда, устройство — только своё (data
   *  шлётся сервером лишь владельцу, §16.9). */
  private dataHostItems(host: string): readonly DataItem[] {
    if (host === 'deck') return this.deckData
    const d = this.devices.get(host)
    return d !== undefined && d.owner === this.myId ? (d.data ?? []) : []
  }

  private dataHostLabel(host: string): string {
    if (host === 'deck') return t('hv.deck')
    const d = this.devices.get(host)
    return `${host.toUpperCase()} ${d !== undefined ? KIND_LABEL[d.kind] : ''}`.trim()
  }

  private dataHostMem(host: string): string {
    if (host === 'deck') return this.deckMemUsed > 0 || this.deckMemCap > 0 ? t('hv.memUsedCap', { used: this.deckMemUsed, cap: this.deckMemCap }) : ''
    const d = this.devices.get(host)
    return d !== undefined && d.mem !== undefined ? t('hv.memUsedCap', { used: d.mem - (d.memFree ?? 0), cap: d.mem }) : ''
  }

  /** Подпись item'а данных: имя, объём, замок шифрования и код (общий формат
   *  ls-строк, палитры и инвентаря деки). */
  private itemLabel(it: DataItem, upper = false): string {
    return t('hv.itemLabel', {
      name: upper ? it.n.toUpperCase() : it.n,
      mb: it.mb,
      lock: it.enc ? ' 🔒' : '',
      code: it.code !== undefined ? t('hv.codeSuffix', { code: it.code }) : '',
    })
  }

  /** Все свои источники данных (для резолвции ключа без префикса): дека +
   *  захваченные хосты с items. */
  private dataSources(): { host: string; items: readonly DataItem[] }[] {
    const out: { host: string; items: readonly DataItem[] }[] = []
    for (const d of this.devices.values()) {
      if (d.owner === null || d.owner !== this.myId || d.data === undefined || d.data.length === 0) continue
      out.push({ host: d.id, items: d.data })
    }
    if (this.deckData.length > 0) out.push({ host: 'deck', items: this.deckData })
    return out
  }

  /** Кнопка 7 DATA / хоткей 7 (§19.2): desktop — палитра сразу с листингом
   *  активного таба, touch — дерево на уровне ДАННЫЕ (или корень). */
  private dataEntry(): void {
    this.openPalette('run')
    if (IS_TOUCH) {
      const host = this.dataCtxHost()
      if (this.dataHostItems(host).length > 0) this.paletteDataHost = host
      this.updatePalette()
      return
    }
    const pal = this.palette
    if (pal !== null && pal.input !== null) {
      const host = this.dataCtxHost()
      pal.input.value = host === 'deck' ? 'data ls' : `data ${host} ls`
      this.execDataLs(host, pal.input.value)
    }
  }

  /** Резолвция источника: явный хост → активный таб → дека → единственный
   *  свой хост; неоднозначно — null + тост-подсказка (§19.2). */
  private resolveDataSrc(name: string, host: string | null): { host: string; key: string } | null {
    const find = (items: readonly DataItem[]): DataItem | undefined => items.find((it) => it.n === name)
    if (host !== null) {
      const it = find(this.dataHostItems(host))
      if (it === undefined) {
        this.toast(
          host === 'deck'
            ? t('hv.data.notOnDeck', { name: name.toUpperCase() })
            : t('hv.data.notOnHost', { name: name.toUpperCase(), host: host.toUpperCase() }),
          'warn',
          host === 'deck' ? undefined : host,
        )
        return null
      }
      return { host, key: it.n }
    }
    const active = this.dataCtxHost()
    const srcs = this.dataSources()
    const hits = srcs.filter((s) => find(s.items) !== undefined)
    const pick = this.pickDataSrc(hits, active)
    if (pick !== undefined) return { host: pick.host, key: name }
    if (hits.length === 1) return { host: hits[0].host, key: name }
    if (hits.length > 1) {
      this.toast(t('hv.data.multiHost', { name: name.toUpperCase() }))
      return null
    }
    this.toast(t('hv.data.noneHint'))
    return null
  }

  /** ls: листинг прямо в палитре (§19.2 «терминал») — палитра не закрывается.
   *  Явный хост — переключение цели (плейтест: «data ls t1 — по сути это
   *  переключение цели»): дальше софт 1–6 жал на тот же хост. */
  private execDataLs(host: string, raw: string): void {
    const pal = this.palette
    if (pal === null) return
    if (host !== 'deck') this.target = host
    if (pal.input !== null && pal.input.value.trim() !== raw) pal.input.value = raw
    this.pushCmdHistory(raw)
    this.paletteLs = host
    this.paletteSel = -1
    this.updatePalette()
  }

  /** Запуск `data …` (§19.2): [host] sub key [dst] после токена data;
   *  prefixHost — хост из обратного порядка «t1 data …». */
  private runDataCmd(args: string[], prefixHost: string | null): void {
    const pal = this.palette
    if (pal === null || pal.input === null) return
    const a = args.map((t) => t.toLowerCase())
    const { host: h0, i } = this.dataCmdHead(a, prefixHost)
    let host = h0
    const sub = this.dataSubAt(a[i])
    if (sub === undefined) {
      // `data [host]` без подкоманды = ls (кнопка 7 даёт ровно это)
      if (a.length - i === 0) {
        this.execDataLs(host ?? this.dataCtxHost(), pal.input.value.trim())
        return
      }
      this.toast(t('hv.data.subHint'))
      return
    }
    const keyTok = a[i + 1]
    if (sub === 'ls') {
      // data ls [host] — хост может стоять и ПОСЛЕ подкоманды (плейтест:
      // «data ls localhost» молча валился в контекст активного таба)
      const rest = a.slice(i + 1)
      if (rest.length > 0) {
        const dh = this.dataHostAt(rest[0])
        if (dh === null) {
          this.toast(t('hv.data.noHost'))
          return
        }
        host = dh
      }
      this.execDataLs(host ?? this.dataCtxHost(), pal.input.value.trim())
      return
    }
    if (keyTok === undefined) {
      // fast-path: на источнике ровно один item — старт сразу (как кнопка)
      const h = host ?? this.dataCtxHost()
      const items = this.dataHostItems(h)
      if ((sub === 'cp' || sub === 'mv') && h === 'deck') {
        this.toast(t('hv.data.needDst'))
        return
      }
      if (items.length === 1) {
        this.sendData(sub, h, items[0].n, 'deck')
        this.pushHistoryClose(pal.input.value.trim())
      } else {
        this.toast(items.length === 0 ? t('hv.data.specifyKeyNoItems') : t('hv.data.specifyKey'))
      }
      return
    }
    const at = keyTok.indexOf('@')
    const name = at >= 0 ? keyTok.slice(0, at) : keyTok
    const src = this.resolveDataSrc(name, at >= 0 ? this.dataHostAt(keyTok.slice(at + 1)) : host)
    if (src === null) return
    if (sub === 'rm' || sub === 'decrypt') {
      // rm и decrypt — одноаргументные: приёмника нет (§19.2/§16.4)
      this.sendData(sub, src.host, src.key, null)
      this.pushHistoryClose(pal.input.value.trim())
      return
    }
    let dst = 'deck'
    if (a[i + 2] !== undefined) {
      const dh = this.dataHostAt(a[i + 2])
      if (dh === null) {
        this.toast(t('hv.data.noDst'))
        return
      }
      dst = dh
    }
    if (dst === src.host) {
      this.toast(t('hv.data.sameHost'))
      return
    }
    this.sendData(sub === 'mv' ? 'mv' : 'cp', src.host, src.key, dst)
    this.pushHistoryClose(pal.input.value.trim())
  }

  /** Отправка cp/mv/rm + тост (короткий путь для палитры, дерева и кнопок).
   *  cp/mv — анимированный тост-прогресс (§19.2), живёт до финиша/отмены. */
  private sendData(sub: 'cp' | 'mv' | 'rm' | 'decrypt', src: string, key: string, dst: string | null): void {
    if (sub === 'rm') {
      this.deps.send({ t: 'run', prog: 'rm', dev: src, data: key })
      this.toast(
        src === 'deck'
          ? t('hv.data.rmDeck', { key: key.toUpperCase() })
          : t('hv.data.rmHost', { key: key.toUpperCase(), host: src.toUpperCase() }),
        'ok',
        src === 'deck' ? undefined : src,
      )
      return
    }
    if (sub === 'decrypt') {
      // §16.4: джоба decrypt — тот же «хост данных»; тост внутри sendDecrypt
      this.sendDecrypt(src, key)
      return
    }
    const realDst = dst ?? 'deck'
    this.deps.send({ t: 'run', prog: sub, dev: src, dst: realDst, data: key })
    this.cpToastStart(sub, src, realDst, key, this.dataHostItems(src).find((it) => it.n === key)?.mb ?? 0)
  }

  /** Анимированный cp-тост: полоса с бегущими полосками, объём/скорость
   *  обновляются из deck-сообщения (updateCpToasts), финиш — «ГОТОВО ✓»
   *  (зелёный), отмена (denied cp_cancel) — «ПРЕРВАНО» (красный). */
  private cpToastStart(prog: 'cp' | 'mv', src: string, dst: string, key: string, mb: number): void {
    const wrap = el('div', 'hv-toast hv-cptoast')
    const row = el('div', 'cprow')
    row.append(
      txt(
        'span',
        'cptitle',
        src === 'deck'
          ? t('hv.cp.titleDeck', { prog: prog.toUpperCase(), key: key.toUpperCase() })
          : t('hv.cp.titleHost', { prog: prog.toUpperCase(), key: key.toUpperCase(), host: src.toUpperCase() }),
      ),
      txt('span', 'cpdst', dst === 'deck' ? t('hv.cp.dstDeck') : t('hv.cp.dstHost', { host: dst.toUpperCase() })),
    )
    const bar = el('div', 'cpbar')
    const fill = el('div', 'cpbar-fill')
    bar.append(fill)
    const status = txt('div', 'cpstatus', mb > 0 ? t('hv.mb', { mb }) : t('hv.transfer'))
    wrap.append(row, bar, status)
    this.pushCards(wrap)
    this.cpToasts.push({ key: `${prog}:${src}>${dst}/${key}`, prog, dev: src, dst, data: key, mb, wrap, fill, status, missed: 0, seen: false })
    this.capToasts() // §15.30
  }

  /** 2 Гц: прогресс активных cp/mv-тостов из deck-сообщения. Два тика без
   *  процесса: карточка, видевшая прогресс — завершена (зелёная «ГОТОВО ✓»);
   *  ни разу не видевшая — сервер отказал на старте: ТА ЖЕ карточка краснеет
   *  и мигает (плейтест: «два прогрессбара — зеленый 100% и красный ниже» —
   *  отказ обязан красить существующую карточку, а не плодить вторую). */
  private updateCpToasts(): void {
    for (const r of [...this.cpToasts]) {
      const p = this.progs.find(
        (q) => q.prog === r.prog && q.dev === r.dev && q.dst === r.dst && q.data === r.data,
      )
      if (p !== undefined) {
        r.seen = true
        r.missed = 0
        const left = p.mbLeft ?? r.mb
        const mbps = p.mbps ?? 0
        const done = r.mb > 0 ? Math.min(1, (r.mb - left) / r.mb) : 0.15
        r.fill.style.width = `${Math.round(done * 100)}%`
        r.status.textContent = t('hv.cp.progress', { left, mbps: Math.round(mbps) })
        continue
      }
      r.missed += 1
      if (r.missed < 2) continue
      this.cpToasts = this.cpToasts.filter((x) => x !== r)
      if (r.seen) {
        r.wrap.classList.add('ok')
        r.fill.style.width = '100%'
        r.status.textContent = t('hv.done')
        this.fadeCard(r.wrap, 1300)
      } else {
        this.failCard(r, t('hv.notStartedByServer'))
      }
    }
    // DECRYPT-карточки (дека): прогресс из deck-сообщения — ВНЕ цикла по
    // cp-тостам: внутри цикла вызывался только пока существуют cp-тосты,
    // и дековый decrypt без cp висел на 0% (плейтест).
    this.updateJobCards()
    // Скан-карточки — тот же принцип (вне цикла, каждый deck-тик).
    this.updateScanCards()
  }

  /** Покраснить карточку отказа: красный мигающий бар + причина (§19.2). */
  private failCard(r: (typeof this.cpToasts)[number], text: string): void {
    r.wrap.classList.add('fail')
    r.fill.style.width = '100%'
    r.status.textContent = t('hv.failWith', { text })
    this.fadeCard(r.wrap, 2200)
  }

  private fadeCard(wrap: HTMLElement, ms: number): void {
    // §15.45: на тап карточка не показывается (попапы с карты убраны) — её
    // финиш живёт в чипе полосы до тапа: узел остаётся с меткой done
    if (IS_TOUCH) {
      wrap.dataset.done = '1'
      this.pruneDoneCards()
      return
    }
    window.setTimeout(() => {
      wrap.classList.add('fade')
      window.setTimeout(() => wrap.remove(), 500)
    }, ms)
  }

  /** denied cp_cancel (§19.2): активные cp-тосты источника — красным. */
  private failCpToasts(dev: string): void {
    for (const r of [...this.cpToasts]) {
      if (r.dev !== dev) continue
      r.wrap.classList.add('fail')
      r.fill.style.width = '100%'
      r.status.textContent = t('hv.progressLost')
      this.cpToasts = this.cpToasts.filter((x) => x !== r)
      this.fadeCard(r.wrap, 2200)
    }
  }

  /** Отправка decrypt (§16.4): джоба на хосте, где лежат данные. Карточка
   *  создаётся сразу (плеер видит, что стартовало); прогресс придёт из
   *  deck-сообщения (дека, 2 Гц) или job 1 Гц (SRV, команде). */
  private sendDecrypt(src: string, key: string): void {
    this.deps.send({ t: 'run', prog: 'decrypt', dev: src, data: key })
    this.jobCardStart(`decrypt:${src}/${key}`, src, key)
  }

  /** DECRYPT-карточка: голубой NPU-бар с плавным ходом (CSS transition
   *  сглаживает 1 Гц job / 2 Гц deck), крупный процент и бегущая hex-строка —
   *  визуально «расшифровка», а не полоска трансфера (плейтест: «скучно»). */
  private jobCardStart(key: string, dev: string, data: string): (typeof this.jobCards)[number] {
    const wrap = el('div', 'hv-toast hv-cptoast dec')
    const row = el('div', 'cprow')
    row.append(
      txt('span', 'cptitle', `DECRYPT ${data.toUpperCase()}`),
      txt('span', 'cpdst', dev === 'deck' ? t('hv.decrypt.npuDeck') : t('hv.decrypt.npuHost', { dev: dev.toUpperCase() })),
    )
    const bar = el('div', 'cpbar')
    const fill = el('div', 'cpbar-fill')
    fill.style.width = '0%'
    bar.append(fill)
    const meta = el('div', 'decmeta')
    const pct = txt('span', 'decpct', '0%')
    const scr = txt('span', 'decscr', '')
    meta.append(pct, scr)
    wrap.append(row, bar, meta)
    this.pushCards(wrap)
    const rec: (typeof this.jobCards)[number] = {
      key, dev, data, wrap, fill, pct, scr, seen: false, missed: 0, timer: 0,
    }
    // hex-скрэмбл: «работа NPU» — интервал гасится только с карточкой
    const HEX = '0123456789abcdef'
    rec.timer = window.setInterval(() => {
      let s = ''
      for (let i = 0; i < 16; i++) s += HEX[Math.floor(Math.random() * 16)]
      rec.scr.textContent = s
    }, 70)
    this.jobCards.push(rec)
    this.capToasts() // §15.30
    return rec
  }

  private jobCardProgress(rec: (typeof this.jobCards)[number], p: number): void {
    rec.seen = true
    rec.missed = 0
    const v = Math.min(1, Math.max(0, p))
    rec.fill.style.width = `${Math.round(v * 100)}%`
    rec.pct.textContent = `${Math.round(v * 100)}%`
  }

  private jobCardFinish(rec: (typeof this.jobCards)[number], ok: boolean): void {
    window.clearInterval(rec.timer)
    rec.wrap.classList.add(ok ? 'ok' : 'fail')
    rec.fill.style.width = '100%'
    if (ok) {
      rec.pct.textContent = '100%'
      rec.scr.textContent = t('hv.decrypt.finished')
    } else {
      rec.scr.textContent = t('hv.decrypt.failed')
    }
    this.jobCards = this.jobCards.filter((x) => x !== rec)
    this.fadeCard(rec.wrap, ok ? 1600 : 2400)
  }

  /** job 1 Гц (§16.9): прогресс SRV-decrypt — та же DECRYPT-карточка.
   *  Приходит КОМАНДЕ (и после джек-аута/смерти запустившего); prog=1 —
   *  «ГОТОВО ✓» (код уже у команды — codes/HUD). */
  onJob(msg: { dev: string; data: string; prog: number }): void {
    if (!this._active) return
    const key = `decrypt:${msg.dev}/${msg.data}`
    let r = this.jobCards.find((x) => x.key === key)
    if (r === undefined) r = this.jobCardStart(key, msg.dev, msg.data)
    if (msg.prog >= 1) {
      this.jobCardFinish(r, true)
      return
    }
    this.jobCardProgress(r, msg.prog)
  }

  /** Дековые DECRYPT-джобы: МБ-прогресс из deck-сообщения 2 Гц; два тика
   *  без процесса — джоба кончилась (финиш/отказ на старте — как у cp). */
  private updateJobCards(): void {
    for (const r of [...this.jobCards]) {
      if (r.dev !== 'deck') continue // SRV-джобы идут через job 1 Гц
      const mb = this.deckData.find((it) => it.n === r.data)?.mb ?? 0
      const p = this.progs.find((q) => q.prog === 'decrypt' && q.data === r.data)
      if (p !== undefined && mb > 0 && p.mbLeft !== undefined) {
        this.jobCardProgress(r, 1 - p.mbLeft / mb)
        continue
      }
      r.missed += 1
      if (r.missed < 2) continue
      this.jobCardFinish(r, r.seen)
    }
  }

  private pushHistoryClose(raw: string): void {
    this.pushCmdHistory(raw)
    this.closePalette()
  }

  /** §15.30 (ревебр owner: «баблы справа загораживают палитру команд»):
   *  на тапе не более трёх job-карточек одновременно — старшая гаснет
   *  (display:none, логика доживает в фоне до финиша), освободив угол. */
  private capToasts(): void {
    if (!IS_TOUCH) return
    const vis = [...this.toasts.children].filter((c) => (c as HTMLElement).style.display !== 'none')
    for (let i = 0; i < vis.length - 3; i++) (vis[i] as HTMLElement).style.display = 'none'
  }

  /** §15.45: завершённые карточки (чипы «до тапа») не копятся бесконечно —
   *  старейшие сверх 12 убираются. */
  private pruneDoneCards(): void {
    const done = [...this.toasts.children].filter((c) => (c as HTMLElement).dataset.done === '1')
    for (let i = 0; i < done.length - 12; i++) done[i].remove()
  }

  /** §15.45: полоса — живое зеркало карточек операций (this.toasts): чип =
   *  заголовок + статус, прогресс — заливка фоном. Идущие — в порядке запуска, затем
   *  завершённые (новые раньше), всего 4, остаток — «+N» (тап открывает лог).
   *  Тап по идущему — лог, по завершённому — убрать. Любое изменение карточек
   *  (2 Гц прогресс, классы ok/fail) приходит через MutationObserver. */
  private scheduleBarSync(): void {
    if (this.barRaf !== 0) return
    this.barRaf = window.requestAnimationFrame(() => {
      this.barRaf = 0
      this.barSync()
    })
  }

  private barSync(): void {
    const ops = this.barOps
    if (ops === null) return
    const cards = [...this.toasts.children].filter((c) => c.classList.contains('hv-toast'))
    const running = cards.filter((c) => (c as HTMLElement).dataset.done !== '1')
    const done = cards.filter((c) => (c as HTMLElement).dataset.done === '1').reverse()
    const MAX = 4
    const rest = running.length + done.length - MAX
    const shown = rest > 0 ? [...running, ...done].slice(0, MAX) : [...running, ...done]
    ops.replaceChildren(...shown.map((c) => this.opChip(c as HTMLElement)))
    if (rest > 0) {
      const more = el('button', 'hv-op hv-op-more')
      more.textContent = `+${rest}`
      more.addEventListener('click', () => this.openLog())
      ops.append(more)
    }
    // цвет кнопки ЛОГ — тип последней строки; бейдж — непрочитанное
    const log = this.bar?.querySelector<HTMLElement>('.hv-bar-log')
    if (log !== null && log !== undefined) {
      log.className = `hv-bar-log ${this.logLastKind}`
      log.querySelector('.hv-bar-badge')?.replaceChildren(document.createTextNode(this.logUnseen > 99 ? '99' : String(this.logUnseen)))
      log.querySelector('.hv-bar-badge')?.classList.toggle('hidden', this.logUnseen === 0)
    }
  }

  private opChip(card: HTMLElement): HTMLButtonElement {
    const state = card.classList.contains('fail') ? 'fail' : card.dataset.done === '1' ? 'ok' : 'run'
    const chip = el('button', `hv-op ${state}`)
    const title = card.querySelector('.cptitle')?.textContent ?? ''
    const pct = card.querySelector<HTMLElement>('.cpbar-fill')?.style.width || '0%'
    // прогресс — градиентная полоса ФОНОМ чипа, закрашивает его постепенно
    // (ревебр owner: кольцо-«зелёный кружочек» не нужно)
    chip.style.setProperty('--p', /^\d+%$/.test(pct) ? pct : '0%')
    const label = card.classList.contains('dec') ? (card.querySelector('.decpct')?.textContent ?? '') : (card.querySelector('.cpstatus')?.textContent ?? '')
    chip.append(txt('span', 'hv-op-name', title), txt('span', 'hv-op-st', state === 'run' ? label : ''))
    chip.addEventListener('click', () => {
      if (card.dataset.done === '1') card.remove()
      else this.openLog()
    })
    return chip
  }

  private openLog(): void {
    this.logUnseen = 0
    this.log.classList.add('open')
    this.logBody.scrollTop = this.logBody.scrollHeight
    this.scheduleBarSync()
  }

  /** §15.45: нижняя полоса дека — ручка «ДЕК · цель», чипы операций и
   *  явная кнопка ЛОГ (прежде строка «ПОКА ПУСТО» открывала лог, но кнопкой
   *  не выглядела). */
  private buildBar(): HTMLElement {
    const bar = el('div', 'hv-bar')
    const dock = el('button', 'hv-bar-dock')
    dock.addEventListener('click', () => {
      this.dockManual = !this.dockOpen
      this.schedule(() => this.render())
    })
    const ops = el('div', 'hv-bar-ops')
    const log = el('button', 'hv-bar-log')
    log.append(document.createTextNode(`≡ ${t('hv.log.title')}`), txt('span', 'hv-bar-badge hidden', ''))
    log.addEventListener('click', () => this.openLog())
    bar.append(dock, ops, log)
    this.bar = bar
    this.barOps = ops
    this.renderBarDock(dock)
    // карточки меняются вне render(): прогресс 2 Гц, классы ok/fail, remove
    new MutationObserver(() => this.scheduleBarSync()).observe(this.toasts, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
    this.scheduleBarSync()
    return bar
  }

  private renderBarDock(dock: HTMLElement): void {
    dock.textContent = `${this.dockOpen ? '▲' : '▼'} ${t('hv.barDeck')} · ${
      this.target !== null ? this.target.toUpperCase() : t('hv.barNoTarget')
    }`
    dock.classList.toggle('open', this.dockOpen)
  }

  /** Текстовое сообщение деки — строка лога (§13.9). dev — устройство, к
   *  которому относится сообщение: получает кнопку-имя, даже если в тексте
   *  оно не названо. */
  /** Отказ на карте сети (owner 2026-12-26: «человек должен визуально
   *  видеть, что vulnscan не удался»): вокруг узла цели дважды расходится и
   *  гаснет красное кольцо. Кольцо живёт в реестрах зума (экранно-постоянная
   *  толщина), после анимации снимается. */
  private netmapDeny(dev: string | null): void {
    if (dev === null) return
    for (const box of this.netmapBoxes) {
      const svg = box.firstElementChild
      if (!(svg instanceof SVGElement)) continue
      const node = svg.querySelector<SVGCircleElement>(`circle.svg-node[data-dev="${dev}"]`)
      const parts = this.netmapZoomParts.get(svg)
      if (node === null || parts === undefined) continue
      const cx = Number(node.getAttribute('cx'))
      const cy = Number(node.getAttribute('cy'))
      const ring = svgEl('circle')
      ring.setAttribute('cx', String(cx))
      ring.setAttribute('cy', String(cy))
      ring.setAttribute('r', String(NM_R.outer * NM_K * HackView.NETMAP_S))
      ring.setAttribute('class', 'svg-deny')
      ring.style.transformOrigin = `${cx}px ${cy}px`
      svg.append(ring)
      // экранно-постоянные размеры при зуме — как у всех обводок карты
      parts.circles.push({ el: ring, r: NM_R.outer * NM_K * HackView.NETMAP_S })
      const st: NmStroke = { el: ring, w: 3, dash: [] }
      parts.strokes.push(st)
      nmApplyStroke(st, this.netmapZoom)
      ring.setAttribute('r', String((NM_R.outer * NM_K * HackView.NETMAP_S) / this.netmapZoom))
      window.setTimeout(() => {
        ring.remove()
        parts.circles = parts.circles.filter((c) => c.el !== ring)
        parts.strokes = parts.strokes.filter((x) => x !== st)
      }, DENY_PULSE_MS)
    }
  }

  private toast(text: string, kind: LogKind = 'info', dev?: string): void {
    this.logMsg(kind, text, dev)
  }

  private logMsg(kind: LogKind, text: string, dev?: string): void {
    if (!this._active) return
    // подряд одна и та же строка — счётчик, а не десяток дублей (перебор
    // кода, спам watcher'а)
    if (this.logLast !== null && this.logLast.text === text && this.logLast.row.dataset.kind === kind) {
      const n = Number(this.logLast.n.dataset.n ?? '1') + 1
      this.logLast.n.dataset.n = String(n)
      this.logLast.n.textContent = `×${n}`
    } else {
      const row = el('div', `hv-log-row ${kind}`)
      row.dataset.kind = kind
      row.append(this.logText(text, dev))
      const n = txt('span', 'hv-log-n', '')
      n.dataset.n = '1'
      row.append(n)
      this.logBody.append(row)
      this.logLast = { row, text, n }
      // история ограничена: старейшие уходят, скролл — по последним 300
      const rows = this.logBody.querySelectorAll<HTMLElement>('.hv-log-row')
      if (rows.length > LOG_CAP) for (let i = 0; i < rows.length - LOG_CAP; i++) rows[i].remove()
      // узел назван в тексте — кнопка уже есть; иначе добавляем в конец строки
      if (dev !== undefined && !this.logHasDev(row, dev)) row.append(txt('span', 'hv-log-sep', '·'), this.logDev(dev))
    }
    this.logBody.scrollTop = this.logBody.scrollHeight
    this.loglineUpdate(kind, text)
    this.logShow()
  }

  /** Текст строки с кнопками-именами узлов: каждое известное по скану
   *  устройство в тексте — кнопка (выбор целью + закладка). */
  private logText(text: string, extraDev?: string): DocumentFragment {
    const frag = document.createDocumentFragment()
    const ids = [...this.devices.keys()]
    if (extraDev !== undefined && !ids.includes(extraDev)) ids.push(extraDev)
    if (ids.length === 0) {
      frag.append(text)
      return frag
    }
    const re = new RegExp(
      `(?<![A-Za-z0-9_-])(?:${[...ids].sort((x, y) => y.length - x.length).map(reEscape).join('|')})(?![A-Za-z0-9_-])`,
      'gi', // gi: matchAll требует глобальный флаг
    )
    let last = 0
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0
      if (at > last) frag.append(text.slice(last, at))
      const id = this.devices.has(m[0]) ? m[0] : m[0].toLowerCase()
      if (this.devices.has(id) || id === extraDev) frag.append(this.logDev(id))
      else frag.append(m[0])
      last = at + m[0].length
    }
    if (last < text.length) frag.append(text.slice(last))
    return frag
  }

  private logHasDev(row: HTMLElement, dev: string): boolean {
    return [...row.querySelectorAll<HTMLElement>('.hv-log-dev')].some((b) => b.dataset.dev === dev)
  }

  /** Имя узла в логе — кнопка (owner 2026-12-26): выбор целью и переход на
   *  закладку устройства (нет закладки — открывается). */
  private logDev(dev: string): HTMLButtonElement {
    const b = el('button', 'hv-log-dev')
    b.textContent = dev.toUpperCase()
    b.dataset.dev = dev
    b.title = t('hv.log.pick')
    b.addEventListener('click', () => {
      if (!this.devices.has(dev)) return
      this.target = dev
      const shown = this.panes.findIndex((p) => this.tabs.find((tb) => tb.key === p.tabKey)?.dev === dev)
      if (shown >= 0) this.activePane = shown
      else this.ensureTab(dev)
      if (IS_TOUCH) this.logHide() // оверлей лога закрыть, деку — показать
      this.schedule(() => this.render())
    })
    return b
  }

  /** Десктоп: лог свёрнут до первого события и раскрыт, пока игрок его не
   *  закроет (owner 2026-12-26: «сворачен до события»). */
  private logShow(): void {
    if (IS_TOUCH || this.logOpen || this.logManual) return
    this.logOpen = true
    this.log.classList.remove('hidden')
    this.logOpenBtn.classList.add('hidden')
  }

  private logHide(): void {
    if (IS_TOUCH) {
      this.log.classList.remove('open')
      return
    }
    this.logOpen = false
    this.log.classList.add('hidden')
    this.logOpenBtn.classList.remove('hidden')
  }

  /** Тап: строка статуса над пейнами — последняя строка лога; отказ
   *  остаётся до следующего сообщения. Тап по строке — лог на весь экран. */
  private loglineUpdate(kind: LogKind, text: string): void {
    if (IS_TOUCH) {
      // §15.45: строка лога на тапе — кнопка ЛОГ в полосе (цвет + бейдж)
      this.logLastKind = kind
      if (!this.log.classList.contains('open')) this.logUnseen += 1
      this.scheduleBarSync()
      return
    }
    if (this.logline === null) return
    this.logline.className = `hv-logline ${kind}`
    this.logline.replaceChildren(txt('span', 'hv-logline-kind', LOG_KIND_LABEL[kind]), document.createTextNode(text))
  }

  private buildLogBox(): HTMLElement {
    if (!IS_TOUCH) return this.log
    // оверлей лога — тот же узел, живёт поверх деки
    this.root.append(this.log)
    // полоса — один узел на все перерисовки (render() перестраивает main):
    // пересоздание плодило бы MutationObserver'ы и роняло бейдж/чипы
    if (this.bar === null) this.bar = this.buildBar()
    return this.bar
  }

  /** Карточка операции добавлена: на десктопе карточки живут в логе —
   *  закрытый лог их прятал бы. */
  private pushCards(...nodes: (HTMLElement | SVGElement)[]): void {
    this.toasts.append(...nodes)
    if (this._active) this.logShow()
  }

  // ── слэш-палитра (ГДД §13.3) ────────────────────────────────────────────

  private onPaletteKey(e: KeyboardEvent): void {
    const pal = this.palette
    if (pal === null) return
    if (pal.input === null) {
      // Дерево на тапе (§15.7): клавиатуры нет, только ESC/× закрывают.
      if (e.key === 'Escape') {
        e.preventDefault()
        this.closePalette()
      }
      return
    }
    if (e.ctrlKey || e.metaKey) {
      // Блокируем дека-комбинации (T/W/H/V/Digit), остальные браузерные
      // шорткаты (копипаст и т.п.) не трогаем.
      if (e.altKey) return // CTRL/CMD+ALT+DEL уже обработан выше
      if (['KeyT', 'KeyW', 'KeyH', 'KeyV'].includes(e.code) || keyIndex(e.code, 'Digit') !== null) {
        e.preventDefault()
      }
      return
    }
    if (keyIndex(e.code, 'F') !== null) {
      e.preventDefault() // F-табы заблокированы, F1 не открывает помощь
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      this.closePalette()
      return
    }
    // Стрелки — ТОЛЬКО подсветка кандидата (плейтест M5: «вниз сразу
    // выбирает первый объект, когда их три»); ввод не трогаем — дописывание
    // токена осталось за Tab, запуск подсвеченного — Enter.
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      this.paletteMove(1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (pal.input.value.trim() === '') this.recallHistory()
      else this.paletteMove(-1)
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      this.paletteCycle(1)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      this.paletteRun()
    }
    // Раскладка не латинская → клавиши Key[A-Z] вводим латиницей по физкоду
    // (плейтест M5, desktop): тестировать палитру с русской раскладкой было
    // нельзя, вводился мусор вместо токенов — см. latinForKey().
    const ch = latinForKey(e)
    if (ch !== null) {
      e.preventDefault()
      const v = pal.input.value
      const s = pal.input.selectionStart ?? v.length
      const en = pal.input.selectionEnd ?? s
      pal.input.value = v.slice(0, s) + ch + v.slice(en)
      const pos = s + ch.length
      pal.input.setSelectionRange(pos, pos)
      this.paletteSel = -1
      this.updatePalette()
      return
    }
    // Остальное — обычный ввод в строку фильтра (input-событие обновит список).
  }

  /** seedDev (тап-палитра из таба, §15.17): дерево сразу на уровне программ
   *  этого устройства — «внутри таба» есть чем запустить софт, аналог
   *  десктопной «/<dev> <prog>». */
  private openPalette(mode: 'run' | 'tab', seedDev: string | null = null): void {
    if (this.palette !== null) return
    // §15.45 (ред., ревебр owner «когда выбрал "данные", плашка с кнопками
    // должна скрываться»): любая палитра (ПАЛИТРА, ДАННЫЕ) встаёт на место
    // дока — цель остаётся, узел или ручка вернут кнопки
    if (IS_TOUCH && this.dockOpen) {
      this.dockManual = false
      this.schedule(() => this.render())
    }
    this.paletteMode = mode
    this.paletteDev = mode === 'run' ? seedDev : null
    this.paletteLs = null
    this.paletteDataHost = null
    this.paletteDataItem = null
    const wrap = el('div', 'hv-palette')
    const list = el('div', 'hv-pal-list')
    if (IS_TOUCH) {
      // Режебр owner (§15.7): системную клавиатуру iOS/Android веб уменьшить
      // не может, а она съедала до 90% экрана — поэтому на тапе поля ввода
      // нет вовсе: дерево кнопок «устройство → программа». Клавиатура не
      // вызывается, потому что фокусить нечему.
      // §15.34 (ревебр owner: «кнопка закрыть гигантская… справа вверху её
      // оставь… крестик мелкий»): крестик — маленький в верхнем углу bubble
      // (тап-зона добрана ::after), строка-футер «× ЗАКРЫТЬ» убрана вовсе.
      const x = el('button', 'hv-pal-x')
      x.textContent = '×'
      x.setAttribute('aria-label', t('hv.closeAria'))
      x.addEventListener('click', () => this.closePalette())
      wrap.append(x, list)
      this.root.append(wrap)
      this.palette = { wrap, input: null, list }
      this.updatePalette()
      return
    }
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'hv-pal-input'
    input.autocomplete = 'off'
    input.spellcheck = false
    // Enter на экранной клавиатуре = «Поиск» (запуск), не перевод строки (§15.2)
    input.enterKeyHint = 'search'
    input.placeholder = mode === 'tab' ? t('hv.pal.tabPlaceholder') : t('hv.pal.runPlaceholder')
    input.addEventListener('input', () => {
      this.paletteSel = -1
      this.paletteLs = null // ручной ввод покидает ls-листинг (§19.2)
      this.updatePalette()
    })
    const hint = el('div', 'hv-pal-hint')
    hint.textContent = mode === 'tab' ? t('hv.pal.tabHint') : t('hv.pal.runHint')
    wrap.append(input, list, hint)
    this.root.append(wrap)
    this.palette = { wrap, input, list }
    this.paletteSel = -1
    this.histIdx = 0
    this.updatePalette()
    input.focus()
  }

  /** Префикс-группа id для чипов touch-палитры (§15.25): ведущая буквенная
   *  часть id в верхнем регистре — cam1→CAM, srv2→SRV, s1→S, t3→T, d4→D,
   *  k3o→K. Цифросодержащие id без букв (не бывает в этой карте) — «ПРОЧИЕ». */
  private devGroup(id: string): string {
    const m = /^([a-z]+)/i.exec(id)
    // «ПРОЧИЕ» — внутренний id группы (ключ сравнения), подпись переводит groupLabel.
    return m !== null ? m[1].toUpperCase() : 'ПРОЧИЕ'
  }

  /** Подпись группы-чипа: внутренний id группы как есть, «прочие» — переводом
   *  (логика сравнения остаётся на стабильном id из devGroup). */
  private groupLabel(g: string): string {
    return g === 'ПРОЧИЕ' ? t('hv.group.other') : g
  }

  /** Уровень устройств палитры-дерева (touch, §15.7): PORTSCAN по всей сети
   *  + устройство → следующий уровень (или сразу таб в режиме 'tab').
   *  §15.25: когда групп ≥2, верхний уровень — чипы префиксов (CAM/SRV/S/…),
   *  а не плоский список из 25+ кнопок. */
  private paletteTreeDevs(pal: NonNullable<HackView['palette']>): void {
    const { list } = pal
    const all = [...this.devices.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
    // §15.34 (ревебр owner: «portscan если я уже выбрал конкретный объект не
    // надо всегда вверх пихать»): цель выбрана — глобальная разведка не
    // первое, что нужно: кнопка уезжает в конец списка.
    const portAtEnd = this.target !== null
    const mkPortscan = (): HTMLElement => {
      const b = el('button', 'hv-pal-cand hv-pal-dev')
      b.append(
        txt('span', 'hv-pal-name', t('hv.tree.portscanAll')),
        txt('span', 'hv-pal-hintc', t('hv.recon')),
      )
      b.addEventListener('click', () => this.paletteTreeRun('portscan', null))
      return b
    }
    if (this.paletteMode === 'run' && !portAtEnd) list.append(mkPortscan())
    if (this.paletteMode === 'run') {
      // §19.2: данные деки — уровень items прямо из корня
      if (this.deckData.length > 0) {
        const d = el('button', 'hv-pal-cand hv-pal-dev')
        d.append(
          txt('span', 'hv-pal-name', t('hv.tree.deckData', { n: this.deckData.length })),
          txt('span', 'hv-pal-hintc', t('hv.memUsedCap', { used: this.deckMemUsed, cap: this.deckMemCap })),
        )
        d.addEventListener('click', () => {
          this.paletteDataHost = 'deck'
          this.updatePalette()
        })
        list.append(d)
      }
    }
    if (all.length === 0) {
      list.append(txt('div', 'hv-dim', t('hv.tree.netEmpty')))
      if (this.paletteMode === 'run' && portAtEnd) list.append(mkPortscan())
      return
    }
    // §15.25: карта групп → чипы. Порядок чипов = алфавит по префиксу.
    const groups = new Map<string, ScanDevice[]>()
    for (const d of all) {
      const g = this.devGroup(d.id)
      const arr = groups.get(g)
      if (arr === undefined) groups.set(g, [d])
      else arr.push(d)
    }
    const keys = [...groups.keys()].sort()
    if (keys.length >= 2 && this.paletteGroup === null) {
      const row = el('div', 'hv-pal-chips')
      for (const g of keys) {
        const c = el('button', 'hv-pal-chip')
        c.append(txt('span', 'hv-pal-chipn', this.groupLabel(g)), txt('span', 'hv-pal-chipc', String(groups.get(g)!.length)))
        c.addEventListener('click', () => {
          this.paletteGroup = g
          this.updatePalette()
        })
        row.append(c)
      }
      list.append(row)
      list.append(txt('div', 'hv-pal-more', t('hv.tree.groupChip')))
      if (this.paletteMode === 'run' && portAtEnd) list.append(mkPortscan())
      return
    }
    if (keys.length >= 2 && this.paletteGroup !== null && groups.has(this.paletteGroup)) {
      const back = el('button', 'hv-pal-cand hv-pal-back')
      back.append(txt('span', 'hv-pal-name', t('hv.tree.allGroups')), txt('span', 'hv-pal-hintc', t('hv.tree.devCount', { n: all.length })))
      back.addEventListener('click', () => {
        this.paletteGroup = null
        this.updatePalette()
      })
      list.append(back)
    }
    const shown =
      keys.length >= 2 && this.paletteGroup !== null && groups.has(this.paletteGroup)
        ? groups.get(this.paletteGroup)!
        : all
    for (const d of shown) {
      const b = el('button', 'hv-pal-cand hv-pal-dev')
      const name = txt('span', 'hv-pal-name', `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`)
      b.append(name)
      // §15.28: hint окрашен bucket'ом владения, кроме «УЖЕ В ТАБАХ» (это
      // статус таба, не владение) — там прежняя тусклая подпись.
      const tabbed = this.paletteMode === 'tab' && this.tabs.some((t) => t.dev === d.id)
      const hintSpan = txt('span', 'hv-pal-hintc', this.paletteMode === 'tab' ? this.tabHint(d) : this.ownerLabel(d.owner))
      if (!tabbed) hintSpan.classList.add(this.palOwnerCls(d.owner))
      b.append(hintSpan)
      b.addEventListener('click', () => {
        if (this.paletteMode === 'tab') {
          this.ensureTab(d.id)
          this.closePalette()
          this.toast(t('hv.tabOpened', { dev: d.id.toUpperCase() }))
          this.schedule(() => this.render())
          return
        }
        this.paletteDev = d.id
        this.updatePalette()
      })
      list.append(b)
    }
    if (this.paletteMode === 'run' && portAtEnd) list.append(mkPortscan()) // §15.34
  }

  /** Уровень программ палитры-дерева (touch, §15.7): назад + шесть программ
   *  с подсказкой готовности (та же логика, что у второго токена строки). */
  private paletteTreeProgs(pal: NonNullable<HackView['palette']>, dev: string): void {
    const { list } = pal
    this.paletteTreeBack(list, t('hv.devices'), () => {
      this.paletteDev = null
      this.updatePalette()
    })
    const d = this.devices.get(dev)
    // §19.2: свои данные на устройстве — уровень items (CP → приёмник / RM)
    const items = this.dataHostItems(dev)
    if (items.length > 0) {
      const dr = el('button', 'hv-pal-cand hv-pal-data')
      dr.append(
        txt('span', 'hv-pal-name', t('hv.tree.dataN', { n: items.length })),
        txt('span', 'hv-pal-hintc', 'LS / CP / RM'),
      )
      dr.addEventListener('click', () => {
        this.paletteDataHost = dev
        this.updatePalette()
      })
      list.append(dr)
    }
    for (const p of paletteProgs()) {
      const b = el('button', 'hv-pal-cand')
      b.append(txt('span', 'hv-pal-name', PROG_LABEL[p]), txt('span', 'hv-pal-hintc', this.paletteProgHint(p, d)))
      b.addEventListener('click', () => this.paletteTreeRun(p, dev))
      list.append(b)
    }
  }

  /** Подсказка готовности программы — тот же смысл, что у второго токена. */
  private paletteProgHint(p: RunProg, d: ScanDevice | undefined): string {
    if (p === 'portscan') return t('hv.recon')
    if (d === undefined) return '—'
    if (p === 'trojan' && !d.vulned) return t('hv.needVulnscan')
    return t('hv.ready')
  }

  private paletteTreeRun(prog: RunProg, dev: string | null): void {
    this.closePalette()
    this.runProgAt(prog, dev)
  }

  /** Кнопка «назад» уровня дерева палитры: подсказка справа — куда ведёт. */
  private paletteTreeBack(list: HTMLElement, hint: string, onBack: () => void): void {
    const back = el('button', 'hv-pal-cand hv-pal-back')
    back.append(txt('span', 'hv-pal-name', t('hv.back')), txt('span', 'hv-pal-hintc', hint))
    back.addEventListener('click', onBack)
    list.append(back)
  }

  /** Шапка ls-листинга: подпись хоста + занятая память (если известна). */
  private dataLsHead(host: string): HTMLElement {
    const mem = this.dataHostMem(host)
    return txt('div', 'hv-pal-lshead', `${this.dataHostLabel(host)}${mem !== '' ? ` · MEM ${mem}` : ''}`)
  }

  /** Уровень items дерева (touch, §19.2): назад + шапка MEM + строки данных
   *  с кнопками CP (→ приёмник) и 🗑 RM (сразу). */
  private paletteTreeItems(pal: NonNullable<HackView['palette']>, host: string): void {
    const { list } = pal
    this.paletteTreeBack(list, host === 'deck' ? t('hv.root') : t('hv.programs'), () => {
      this.paletteDataHost = null
      this.updatePalette()
    })
    list.append(this.dataLsHead(host))
    const items = this.dataHostItems(host)
    if (items.length === 0) {
      list.append(txt('div', 'hv-dim', t('hv.noData')))
      return
    }
    for (const it of items) {
      const row = el('div', 'hv-pal-cand hv-pal-item')
      row.append(
        txt('span', 'hv-pal-name', this.itemLabel(it)),
      )
      const cp = el('button', 'dev-link')
      cp.textContent = 'CP'
      cp.title = t('hv.copyTitle')
      cp.addEventListener('click', (e) => {
        e.stopPropagation()
        this.paletteDataItem = { host, key: it.n, prog: 'cp' }
        this.updatePalette()
      })
      const mv = el('button', 'dev-link')
      mv.textContent = 'MV'
      mv.title = t('hv.moveTitle')
      mv.addEventListener('click', (e) => {
        e.stopPropagation()
        this.paletteDataItem = { host, key: it.n, prog: 'mv' }
        this.updatePalette()
      })
      const rm = el('button', 'dev-link')
      rm.textContent = '🗑'
      rm.addEventListener('click', (e) => {
        e.stopPropagation()
        this.closePalette()
        this.sendData('rm', host, it.n, null)
      })
      if (it.enc) {
        // §16.4: decrypt прямо из ls-строки (джоба на хосте данных)
        const dc = el('button', 'dev-link')
        dc.textContent = '🔓'
        dc.title = `data decrypt ${it.n} (NPU)`
        dc.addEventListener('click', (e) => {
          e.stopPropagation()
          this.closePalette()
          this.sendDecrypt(host, it.n)
        })
        row.append(dc)
      }
      row.append(cp, mv, rm)
      list.append(row)
    }
  }

  /** Уровень приёмника cp дерева (touch, §19.2): назад + ДЕКА + свои хосты. */
  private paletteTreeDst(pal: NonNullable<HackView['palette']>): void {
    const item = this.paletteDataItem
    if (item === null) return
    const { list } = pal
    this.paletteTreeBack(list, t('hv.data'), () => {
      this.paletteDataItem = null
      this.updatePalette()
    })
    list.append(txt('div', 'hv-pal-lshead', `${item.prog.toUpperCase()} ${item.key.toUpperCase()} → ?`))
    if (item.host !== 'deck') {
      const deck = el('button', 'hv-pal-cand hv-pal-dev')
      deck.append(txt('span', 'hv-pal-name', t('hv.deck')), txt('span', 'hv-pal-hintc', t('hv.exfiltration')))
      deck.addEventListener('click', () => {
        this.closePalette()
        this.sendData(item.prog, item.host, item.key, 'deck')
      })
      list.append(deck)
    }
    const owned = [...this.devices.values()]
      .filter((d) => d.owner === this.myId && d.id !== item.host)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
    for (const d of owned) {
      const b = el('button', 'hv-pal-cand hv-pal-dev')
      b.append(
        txt('span', 'hv-pal-name', `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`),
        (() => {
          // §15.28: приёмник cp всегда «свой» — MEM-строка не владелец, не красим
          const s = txt('span', 'hv-pal-hintc', d.mem !== undefined ? t('hv.memUsedCap', { used: d.mem - (d.memFree ?? 0), cap: d.mem }) : this.ownerLabel(d.owner))
          if (d.mem === undefined) s.classList.add(this.palOwnerCls(d.owner))
          return s
        })(),
      )
      b.addEventListener('click', () => {
        this.closePalette()
        this.sendData(item.prog, item.host, item.key, d.id)
      })
      list.append(b)
    }
    if (item.host === 'deck' && owned.length === 0) {
      list.append(txt('div', 'hv-dim', t('hv.tree.noOwnHosts')))
    }
  }

  private closePalette(): void {
    if (this.palette === null) return
    // Touch: снять фокус, иначе экранная клавиатура останется висеть (§15.2).
    // В дереве (§15.7) фокуса нет вовсе — input === null.
    this.palette.input?.blur()
    this.palette.wrap.remove()
    this.palette = null
    this.paletteCands = []
    this.paletteSel = -1
    this.paletteLs = null
    this.paletteGroup = null
    this.paletteDataHost = null
    this.paletteDataItem = null
  }

  /** Устройство подходит под токен: совпадение по НАЧАЛУ строки в id/kind
   *  (с алиасами term/cam); пустой токен подходит всем (§13.3). Префикс, а
   *  не подстрока — иначе «d1 t» даёт portscan раньше trojan. */
  private devMatch(d: ScanDevice, q: string): boolean {
    if (q === '') return true
    const alias = KIND_ALIAS[q]
    return d.id.startsWith(q) || d.kind.startsWith(q) || (alias !== undefined && d.kind === alias)
  }

  /** Кандидаты-подкоманды data (§19.2). */
  private dataSubCands(q: string, subs: readonly DataSub[] = DATA_SUBS): PalCand[] {
    const hints: Record<DataSub, string> = {
      ls: t('hv.sub.ls'),
      cp: t('hv.sub.cp'),
      mv: t('hv.sub.mv'),
      rm: t('hv.sub.rm'),
      decrypt: t('hv.sub.decrypt'),
    }
    return subs
      .filter((s) => s.startsWith(q) || q === '')
      .map((s) => ({ kind: 'sub' as const, text: s, label: s.toUpperCase(), hint: hints[s] }))
  }

  /** Кандидаты-хосты data (§19.2): дека + устройства; dst-режим — только
   *  свои (приёмник cp должен быть под контролем). */
  private dataHostCands(q: string, ownedOnly: boolean): PalCand[] {
    const out: PalCand[] = []
    if (q === '' || 'deck'.startsWith(q)) {
      out.push({
        kind: 'dev',
        text: 'deck',
        dev: 'deck',
        label: t('hv.deck'),
        hint: t('hv.memUsedCap', { used: this.deckMemUsed, cap: this.deckMemCap }),
      })
    }
    // Алиас localhost (плейтест): в списке — только когда его явно пишут,
    // чтобы не дублировать ДЕКУ на пустом запросе.
    if (q !== '' && 'localhost'.startsWith(q)) {
      out.push({
        kind: 'dev',
        text: 'localhost',
        dev: 'deck',
        label: t('hv.localhostDeck'),
        hint: t('hv.memUsedCap', { used: this.deckMemUsed, cap: this.deckMemCap }),
      })
    }
    const devs = [...this.devices.values()]
      .filter((d) => this.devMatch(d, q) && (!ownedOnly || d.owner === this.myId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
    for (const d of devs) {
      out.push({
        kind: 'dev',
        text: d.id,
        dev: d.id,
        label: `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`,
        hint: ownedOnly && d.mem !== undefined ? t('hv.memUsedCap', { used: d.mem - (d.memFree ?? 0), cap: d.mem }) : this.ownerLabel(d.owner),
        // §15.28: MEM-подсказка приёмника cp — не владение, не красим
        owner: ownedOnly && d.mem !== undefined ? undefined : d.owner,
      })
    }
    return out
  }

  /** Кандидаты-ключи (§19.2): свои источники; если один ключ лежит на
   *  нескольких хостах — токен name@host (уточнение источника). */
  /** Имя item'а для вставки в строку: при дубликатах имени на разных хостах —
   *  с суффиксом @host (однозначный выбор, решение владельца 2026-11-20:
   *  «ENTER на 06_19 — не подставилось?» → выбор обязан быть однозначным).
   *  runDataCmd/reverse-форма разбирают key@host так же. */
  private itemText(name: string, host: string): string {
    let n = 0
    for (const s of this.dataSources()) for (const it of s.items) if (it.n === name) n++
    return n > 1 ? `${name}@${host}` : name
  }

  private dataKeyCands(q: string, host: string | null): PalCand[] {
    const out: PalCand[] = []
    const seen = new Set<string>()
    const srcs = host !== null ? [{ host, items: this.dataHostItems(host) }] : this.dataSources()
    for (const s of srcs) {
      for (const it of s.items) {
        const text = this.itemText(it.n, s.host)
        if (seen.has(text)) continue
        if (q !== '' && !it.n.toLowerCase().startsWith(q) && !text.toLowerCase().startsWith(q)) continue
        seen.add(text)
        out.push({
          kind: 'item',
          text,
          dev: s.host,
          data: it.n,
          label: this.itemLabel(it, true),
          hint: s.host === 'deck' ? t('hv.atDeck') : `@${s.host.toUpperCase()}`,
        })
      }
    }
    return out.sort((a, b) => (a.text < b.text ? -1 : 1))
  }

  /** Тихая резолвция источника (для фильтров/подсказок, без тостов). */
  private dataSrcOf(nameTok: string, host: string | null): string | null {
    const at = nameTok.indexOf('@')
    const name = at >= 0 ? nameTok.slice(0, at) : nameTok
    const h = at >= 0 ? this.dataHostAt(nameTok.slice(at + 1)) : host
    if (h !== null) return this.dataHostItems(h).some((it) => it.n === name) ? h : null
    const active = this.dataCtxHost()
    const srcs = this.dataSources().filter((s) => s.items.some((it) => it.n === name))
    const pick = this.pickDataSrc(srcs, active)
    if (pick !== undefined) return pick.host
    return srcs.length === 1 ? srcs[0].host : null
  }

  /** Из источников с искомым ключом — активный таб, иначе дека. */
  private pickDataSrc(
    hits: readonly { host: string; items: readonly DataItem[] }[],
    active: string,
  ): { host: string; items: readonly DataItem[] } | undefined {
    return hits.find((s) => s.host === active) ?? hits.find((s) => s.host === 'deck')
  }

  /** Хост и позиция подкоманды в токенах после `data` (или после него в
   *  обратном порядке «t1 data …»): ведущий токен — хост, если он
   *  адресуется и префиксного хоста нет. */
  private dataCmdHead(a: readonly string[], prefixHost: string | null): { host: string | null; i: number } {
    let host = prefixHost
    let i = 0
    if (host === null && a.length > 0) {
      const h = this.dataHostAt(a[0])
      if (h !== null) {
        host = h
        i = 1
      }
    }
    return { host, i }
  }

  /** Токен — подкоманда data (иначе undefined). */
  private dataSubAt(tok: string | undefined): DataSub | undefined {
    return tok !== undefined && (DATA_SUBS as readonly string[]).includes(tok) ? (tok as DataSub) : undefined
  }

  /** Сырая команда в историю (без повтора подряд и пустых) + сброс
   *  навигации по истории. */
  private pushCmdHistory(raw: string): void {
    if (this.cmdHistory[this.cmdHistory.length - 1] !== raw && raw !== '') {
      this.cmdHistory.push(raw)
      if (this.cmdHistory.length > 20) this.cmdHistory.shift()
    }
    this.histIdx = 0
  }

  /** Кандидаты аргументов `data …` (§19.2): [host] sub key [dst]. prev —
   *  уже введённые токены после 'data', q — дописываемый; prefixHost — хост
   *  из порядка «t1 data …». */
  private dataCands(prev: string[], q: string, prefixHost: string | null): PalCand[] {
    const { host, i } = this.dataCmdHead(prev, prefixHost)
    const sub = this.dataSubAt(prev[i])
    if (sub === undefined) {
      if (host !== null) return this.dataSubCands(q)
      return [...this.dataHostCands(q, false), ...this.dataSubCands(q)]
    }
    if (sub === 'ls') return this.dataHostCands(q, false) // data ls [host]
    const keyTok = prev[i + 1]
    if (keyTok === undefined) return this.dataKeyCands(q, host)
    if (sub === 'rm' || sub === 'decrypt') return []
    // Приёмник уже указан — подставлять нечего (плейтест M5: был выбран
    // localhost, а Enter ещё раз вставил deck — дубль приёмника).
    if (prev[i + 2] !== undefined) return []
    const src = this.dataSrcOf(keyTok, host)
    return this.dataHostCands(q, true).filter((c) => c.dev !== src)
  }

  /** ls-листинг прямо в палитре (§19.2 «терминал», решение владельца):
   *  шапка хоста/MEM + строки-кандидаты; Enter на строке — заготовка cp. */
  private paletteLsRender(pal: NonNullable<HackView['palette']>): void {
    const host = this.paletteLs
    if (host === null) return
    const d = host === 'deck' ? undefined : this.devices.get(host)
    const owner = host === 'deck' || d?.owner === this.myId
    const items = this.dataHostItems(host)
    this.paletteCands = items.map((it) => ({
      kind: 'item' as const,
      text: it.n,
      dev: host,
      data: it.n,
      label: this.itemLabel(it),
      hint: 'CP/MV/RM' + (it.enc ? '/🔓' : ''),
    }))
    if (this.paletteSel >= items.length) this.paletteSel = items.length - 1
    pal.list.replaceChildren()
    pal.list.append(this.dataLsHead(host))
    if (!owner) {
      // Доступ — это ошибка, а не подсказка: красным (плейтест: «надо красным
      // показать, что для данных нужен trojan на цели»)
      pal.list.append(txt('div', 'hv-pal-red', t('hv.accessDenied')))
      return
    }
    if (items.length === 0) {
      pal.list.append(txt('div', 'hv-dim', t('hv.noData')))
      return
    }
    this.paletteCands.forEach((c, i) => {
      const row = el('div', 'hv-pal-cand' + (i === this.paletteSel ? ' sel' : ''))
      row.append(txt('span', 'hv-pal-name', c.label), txt('span', 'hv-pal-hintc', c.hint))
      // Клик/тап по строке = Enter (и на desktop: листинг — мышевый UX тоже)
      row.addEventListener('click', () => {
        this.paletteSel = i
        this.paletteRun()
      })
      pal.list.append(row)
    })
    pal.list.append(txt('div', 'hv-pal-more', IS_TOUCH ? t('hv.lsTapHint') : t('hv.lsKeyHint')))
  }

  /** Устройства, подходящие под дописываемый префикс, по id. */
  private matchingDevs(q: string): ScanDevice[] {
    return [...this.devices.values()]
      .filter((d) => this.devMatch(d, q))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
  }

  /** Кандидат DECRYPT, если `q` — его префикс (в т.ч. пустой). */
  private decryptCands(q: string): PalCand[] {
    return q === '' || 'decrypt'.startsWith(q)
      ? [{ kind: 'decryptcmd', text: 'decrypt', label: 'DECRYPT', hint: t('hv.decryptHint') }]
      : []
  }

  /** Items хоста как кандидаты reverse-формы (item первым токеном, §19.2). */
  private revItemCands(items: readonly DataItem[], host: string): PalCand[] {
    return items.map((it) => ({
      kind: 'item' as const,
      text: this.itemText(it.n, host),
      dev: host,
      data: it.n,
      label: this.itemLabel(it, true),
      hint: host === 'deck' ? t('hv.atDeck') : `@${host.toUpperCase()}`,
    }))
  }

  /** Первый токен — программа (или data) и НЕ устройство: порядок
   *  «prog dev» (плейтест M4). */
  private isProgFirstTok(tok: string): boolean {
    return (
      tok !== '' &&
      (paletteProgs().some((p) => p.startsWith(tok)) || DATA_CMD.startsWith(tok)) &&
      ![...this.devices.values()].some((d) => this.devMatch(d, tok))
    )
  }

  /** Дописать выбор кандидата в строку палитры: дополняемый токен
   *  paletteTok заменяется текстом (+ пробел — следующий Tab дополнит
   *  следующий токен). */
  private palPutTok(input: HTMLInputElement, text: string): void {
    const tokens = input.value.trim().split(/\s+/).filter((t) => t !== '')
    const parts = tokens.slice(0, Math.min(this.paletteTok, tokens.length))
    parts.push(text)
    input.value = `${parts.join(' ')} `
  }

  private updatePalette(): void {
    const pal = this.palette
    if (pal === null) return
    if (pal.input === null) {
      // Дерево на тапе (§15.7/§19.2): устройства → программы | ДАННЫЕ →
      // items (CP/RM) → приёмник cp.
      pal.list.replaceChildren()
      if (this.paletteDataItem !== null) {
        this.paletteTreeDst(pal)
        return
      }
      if (this.paletteDataHost !== null) {
        this.paletteTreeItems(pal, this.paletteDataHost)
        return
      }
      if (this.paletteDev === null) this.paletteTreeDevs(pal)
      else this.paletteTreeProgs(pal, this.paletteDev)
      return
    }
    // ls-листинг (§19.2): ручной ввод уже сбросил paletteLs (input-событие)
    if (this.paletteLs !== null) {
      this.paletteLsRender(pal)
      return
    }
    const tokens = pal.input.value.trim().split(/\s+/).filter((t) => t !== '')
    const trailing = /\s$/.test(pal.input.value)
    const dq = (tokens[0] ?? '').toLowerCase()
    const pq = (tokens[1] ?? '').toLowerCase()
    // Дописываемый токен: хвостовой пробел = следующий токен, иначе текущий
    // (обобщение «cam1␣» из §13.3 на грамматику data из 4 токенов).
    this.paletteTok = trailing ? tokens.length : Math.max(tokens.length - 1, 0)
    let cands: PalCand[] = []
    // Режим «таб» (T): только устройства, второго токена нет (§12.6).
    const isTabMode = this.paletteMode === 'tab'
    // Обратный порядок токенов (плейтест M4): первый токен совпадает с
    // программой (теперь и data, §19.2) и НЕ совпадает ни с устройством.
    const progFirst = !isTabMode && this.isProgFirstTok(dq)
    // Подкоманда данных первым токеном («/cp», «/decrypt» на объекте):
    // forward-форма `cp <ключ> [приёмник]` — грамматика как у хвоста
    // `data …` (владелец 2026-11-20 «cp это команда же»: выбор ключа больше
    // НЕ переписывает строку в reverse-форму, команда остаётся первой).
    const subFirst =
      !isTabMode && dq !== '' && !progFirst &&
      (DATA_SUBS as readonly string[]).some((s) => s.startsWith(dq)) &&
      !paletteProgs().some((p) => p === dq) &&
      ![...this.devices.values()].some((d) => this.devMatch(d, dq))
    // reverse-форма (§19.2): первый токен — item активного таба
    // («door_key cp t2» из открытого таба с данными).
    const activeHost = this.dataCtxHost()
    const revItems = isTabMode
      ? []
      : this.dataHostItems(activeHost).filter((it) => dq === '' || it.n.toLowerCase().startsWith(dq))
    const revMode =
      !isTabMode && dq !== '' && !progFirst && revItems.length > 0 &&
      ![...this.devices.values()].some((d) => this.devMatch(d, dq))
    // Команда данных: 'data …' или '[host] data …' (обратный порядок).
    const hostPrefix = pq === DATA_CMD && dq !== DATA_CMD ? this.dataHostAt(dq) : null
    const dataMode = !isTabMode && (dq === DATA_CMD || (pq === DATA_CMD && hostPrefix !== null))
    if (isTabMode || (!progFirst && !dataMode && !revMode && !subFirst && this.paletteTok === 0)) {
      // Первый токен (порядок «dev prog» / режим таба): устройства, потом
      // программы + DATA, в хвосте — items активного таба (reverse §19.2).
      const devs = this.matchingDevs(dq)
      for (const d of devs) {
        cands.push({
          kind: 'dev',
          text: d.id,
          dev: d.id,
          label: `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`,
          hint: isTabMode ? this.tabHint(d) : this.ownerLabel(d.owner),
          // §15.28: «УЖЕ В ТАБАХ» — статус таба, не владение → owner undefined
          owner: isTabMode && this.tabs.some((t) => t.dev === d.id) ? undefined : d.owner,
        })
      }
      if (!isTabMode) {
        for (const p of paletteProgs()) {
          if (p.startsWith(dq)) cands.push({ kind: 'prog', text: p, prog: p, label: PROG_LABEL[p], hint: t('hv.program') })
        }
        if (dq === '' || DATA_CMD.startsWith(dq)) {
          cands.push({ kind: 'datacmd', text: DATA_CMD, label: 'DATA', hint: t('hv.dataHint') })
        }
        cands.push(...this.decryptCands(dq))
        cands.push(...this.revItemCands(revItems, activeHost))
      }
    } else if (progFirst && this.paletteTok === 0) {
      // Первый токен (порядок «prog dev»): программы + DATA; Enter уже сейчас
      // выполнит на текущей цели — говорим об этом в подсказке.
      for (const p of paletteProgs()) {
        if (!p.startsWith(dq)) continue
        const hint =
          this.target !== null
            ? t('hv.enterTarget', { target: this.target.toUpperCase() })
            : p === 'portscan'
              ? t('hv.enterAllNet')
              : t('hv.enterNoTarget')
        cands.push({ kind: 'prog', text: p, prog: p, label: PROG_LABEL[p], hint })
      }
      if (DATA_CMD.startsWith(dq)) {
        cands.push({ kind: 'datacmd', text: DATA_CMD, label: 'DATA', hint: t('hv.enterListing') })
      }
      if ('decrypt'.startsWith(dq)) {
        cands.push({ kind: 'decryptcmd', text: 'decrypt', label: 'DECRYPT', hint: t('hv.decryptHint') })
      }
    } else if (dataMode) {
      // Аргументы data (§19.2): [host] sub key [dst]. Последний токен 'data'
      // без хвостового пробела — уже завершённая команда, а не запрос.
      const start = dq === DATA_CMD ? 1 : 2
      const prev = tokens.slice(start, tokens.length - (trailing ? 0 : 1)).map((t) => t.toLowerCase())
      const q0 = trailing ? '' : (tokens[tokens.length - 1] ?? '').toLowerCase()
      const q = q0 === DATA_CMD ? '' : q0
      cands.push(...this.dataCands(prev, q, hostPrefix))
    } else if (revMode) {
      // reverse: item выбран → подкоманда → приёмник
      if (this.paletteTok === 0) {
        // «de…» — и item, и команда decrypt: item-префикс не должен
        // вытеснять команду из списка.
        cands.push(...this.decryptCands(dq), ...this.revItemCands(revItems, activeHost))
      } else if (this.paletteTok === 1) {
        cands.push(...this.dataSubCands(pq, ['cp', 'mv', 'rm', 'decrypt']))
      } else {
        // Приёмник указан точно («door_key cp deck») → универсальный guard
        // ниже снимет кандидата и Enter исполнит (плейтест-регреба deck deck…,
        // раньше здесь был локальный dstDone-костыль d0406c3).
        const qq = (tokens[2] ?? '').toLowerCase()
        const src = this.dataSrcOf(dq, null)
        if (tokens[1]?.toLowerCase() !== 'decrypt') {
          cands.push(...this.dataHostCands(qq, true).filter((c) => c.dev !== src))
        }
      }
    } else if (subFirst) {
      // Forward-форма `cp <ключ> [приёмник]` (владелец 2026-11-20 «cp это
      // команда же»): команда остаётся первой, выбор ключа НЕ переписывает
      // строку в reverse. Грамматика и кандидаты — как хвост `data …`
      // (dataCands: ключ → приёмник → готово). Плейтест M5 («rm сам по себе
      // не префикс имён») и плейтест 2026-11-20 («decrypt — только doorkey,
      // хотя door_key уже на деке»): ключи — со всех своих источников.
      const subExact = (DATA_SUBS as readonly string[]).includes(dq)
      if (!subExact) {
        cands.push(...this.dataSubCands(dq)) // «c» → CP: точим саму команду
      } else if (this.paletteTok === 0 && dq !== 'ls') {
        // Точная подкоманда без хвостового пробела: сразу ключи — Enter
        // допишет их ПОСЛЕ команды (paletteRun subFirstMode)
        for (const c of this.dataKeyCands('', null)) {
          cands.push({ ...c, hint: `${dq.toUpperCase()} · ${c.hint}` })
        }
      } else {
        const prev = tokens.slice(0, tokens.length - (trailing ? 0 : 1)).map((t) => t.toLowerCase())
        const qk = trailing ? '' : (tokens[tokens.length - 1] ?? '').toLowerCase()
        cands.push(...this.dataCands(prev, qk, null))
      }
    } else if (progFirst) {
      // Второй токен (порядок «prog dev»): список целей с владельцем.
      const devs = this.matchingDevs(pq)
      for (const d of devs) {
        cands.push({
          kind: 'dev',
          text: d.id,
          dev: d.id,
          label: `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`,
          hint: this.ownerLabel(d.owner),
          owner: d.owner, // §15.28
        })
      }
    } else {
      // Второй токен (порядок «dev prog»): ВСЕ программы для выбранного
      // устройства (+ DATA = листинг его данных), с подсказкой готовности.
      const dev = [...this.devices.values()].find((d) => this.devMatch(d, dq))
      for (const p of paletteProgs()) {
        if (!p.startsWith(pq)) continue
        let hint = t('hv.ready')
        if (p === 'portscan') hint = t('hv.noTargetShort')
        else if (p === 'trojan' && dev !== undefined && !dev.vulned) hint = t('hv.needVulnscan')
        cands.push({ kind: 'prog', text: p, prog: p, label: PROG_LABEL[p], hint })
      }
      if (pq === '' || DATA_CMD.startsWith(pq)) {
        const n = dev !== undefined ? this.dataHostItems(dev.id).length : this.deckData.length
        cands.push({ kind: 'datacmd', text: DATA_CMD, dev: dev?.id, label: 'DATA', hint: n > 0 ? t('hv.tree.dataN', { n }) : t('hv.dataHint') })
      }
    }
    // Плейтест 2026-11-20 («vulnscan cam2 cam2 cam2 cam2…», тот же класс, что
    // «door_key cp deck deck…» и чиненный в 3bd91dd для data-формы): токен уже
    // набран ТОЧНО — он не кандидат, иначе правило «единственный кандидат —
    // вставить» дописывает его по кругу вместо Enter = исполнение. Guard —
    // позиции ЗА первым токеном (paletteTok >= 1): там точное совпадение =
    // аргумент завершён (кейсы «rm dk», «cp dk doorkey» — тот же класс, что
    // «vulnscan cam2 cam2…», вскрыт юнит-тестом). Первый токен не трогаем:
    // там Enter по кандидату = принять дополнение (кейсы «cam → cam2 ␣», «cp → ключ»).
    const lastTok = (tokens[tokens.length - 1] ?? '').toLowerCase()
    const hadCands = cands.length
    if (lastTok !== '' && this.paletteTok >= 1) cands = cands.filter((c) => c.text !== lastTok)
    const complete = lastTok !== '' && hadCands > 0 && cands.length === 0
    // §13.3/§19.2: порядок списка = порядок хоткеев: 7 DATA выше 8 ROOTKIT
    // (owner 2026-12-20: «почему rootkit выше data, хотя под цифрой 8» —
    // список шёл порядком программ, а DATA Shell-команда дописывалась в
    // хвост, хотя её хоткей 7).
    const di = cands.findIndex((c) => c.kind === 'datacmd')
    const si = cands.findIndex((c) => c.kind === 'prog' && c.prog === 'rootkit')
    if (di !== -1 && si !== -1 && di > si) {
      const [dc] = cands.splice(di, 1)
      cands.splice(si, 0, dc)
    }
    this.paletteCands = cands
    if (this.paletteSel >= cands.length) this.paletteSel = cands.length - 1
    pal.list.replaceChildren()
    const MAX_SHOWN = 8
    cands.slice(0, MAX_SHOWN).forEach((c, i) => {
      const row = el('div', 'hv-pal-cand' + (i === this.paletteSel ? ' sel' : ''))
      row.append(txt('span', 'hv-pal-name', c.label))
      const hintEl = txt('span', 'hv-pal-hintc', c.hint)
      if (c.owner !== undefined) hintEl.classList.add(this.palOwnerCls(c.owner)) // §15.28
      row.append(hintEl)
      if (IS_TOUCH) {
        // Тап по кандидату = тот же Enter (ГДД §15.2): выделение ставим на него
        // и запускаем — на телефоне Tab/↑↓ недоступны.
        row.addEventListener('click', () => {
          this.paletteSel = i
          this.paletteRun()
        })
      }
      pal.list.append(row)
    })
    if (cands.length === 0) {
      pal.list.append(
        txt(
          'div',
          'hv-dim',
          complete
            ? t('hv.cmdReady')
            : dataMode
              ? t('hv.noDataNeedTrojan')
              : t('hv.noCandidates'),
        ),
      )
    } else if (cands.length > MAX_SHOWN) {
      pal.list.append(txt('div', 'hv-pal-more', `+${cands.length - MAX_SHOWN} …`))
    }
  }

  /** Tab/↑↓: цикл по кандидатам; первый выбор дописывает токен в строку.
   *  В ls-листинге (§19.2) двигаем только выделение — строку не трогаем. */
  /** Стрелки: двигаем ТОЛЬКО подсветку по списку кандидатов (строку ввода
   *  не трогаем — в отличие от Tab-цикла, плейтест M5 «вниз сразу выбирает
   *  первый объект»). Enter по подсвеченному — paletteRun. */
  private paletteMove(dir: 1 | -1): void {
    if (this.palette === null || this.palette.input === null || this.paletteCands.length === 0) return
    const len = this.paletteCands.length
    this.paletteSel = this.paletteSel < 0 ? (dir > 0 ? 0 : len - 1) : (this.paletteSel + dir + len) % len
    this.updatePalette()
  }

  private paletteCycle(dir: 1 | -1): void {
    const pal = this.palette
    if (pal === null || pal.input === null || this.paletteCands.length === 0) return
    const len = this.paletteCands.length
    this.paletteSel = this.paletteSel < 0 ? 0 : (this.paletteSel + dir + len) % len
    const c = this.paletteCands[this.paletteSel]
    if (this.paletteMode === 'tab') {
      pal.input.value = c.text // без хвостового пробела: второго токена нет
    } else if (this.paletteLs !== null) {
      // ls: строка остаётся «data <host> ls», Esc/Enter работают как раньше
      this.updatePalette()
      return
    }
    this.palPutTok(pal.input, c.text)
    pal.input.setSelectionRange(pal.input.value.length, pal.input.value.length)
    // Программная правка строки не бросает input-событие, поэтому выделение
    // не сбрасывается — updatePalette просто перерисует список с ним.
    this.updatePalette()
  }

  private recallHistory(): void {
    const pal = this.palette
    // История команд — только про запуск программ; в режиме «таб» там чужие
    // строки («portscan»), они только собьют с толку.
    if (pal === null || pal.input === null || this.paletteMode === 'tab' || this.cmdHistory.length === 0) return
    const i = Math.min(this.histIdx, this.cmdHistory.length - 1)
    pal.input.value = this.cmdHistory[this.cmdHistory.length - 1 - i]
    this.histIdx = i + 1
    this.paletteSel = -1
    this.updatePalette()
  }

  /** Подсказка кандидата в режиме «таб» (T): владелец или «УЖЕ В ТАБАХ». */
  private tabHint(d: ScanDevice): string {
    return this.tabs.some((t) => t.dev === d.id) ? t('hv.alreadyTabbed') : this.ownerLabel(d.owner)
  }

  /** Enter: запуск программы с до-поленной целью; кандидат-устройство без
   *  программы — выбор цели, палитра остаётся (§13.3). В режиме «таб» —
   *  открыть таб на устройство (§12.6). Команда данных `data` (§19.2) и
   *  reverse-форма item-первым-токеном перехватываются до программ. */
  private paletteRun(): void {
    const pal = this.palette
    if (pal === null || pal.input === null) return // на тапе — дерево (§15.7)
    // ls-листинг (§19.2): Enter на строке — заготовка cp, пустой выбор — ничего
    if (this.paletteLs !== null) {
      const selLs =
        this.paletteSel >= 0 && this.paletteSel < this.paletteCands.length
          ? this.paletteCands[this.paletteSel]
          : undefined
      if (selLs !== undefined && selLs.kind === 'item' && selLs.data !== undefined) {
        const host = this.paletteLs
        this.paletteLs = null
        pal.input.value = host === 'deck' ? `data cp ${selLs.data} ` : `data ${host} cp ${selLs.data} `
        this.paletteSel = -1
        this.updatePalette()
      }
      return
    }
    const raw = pal.input.value.trim()
    const tokens = raw.split(/\s+/).filter((t) => t !== '')
    let sel =
      this.paletteSel >= 0 && this.paletteSel < this.paletteCands.length
        ? this.paletteCands[this.paletteSel]
        : undefined
    // Единственный кандидат — Enter его и вставляет (плейтест M5): без этого
    // при одном варианте Enter запускал сырой ввод и терял токен.
    if (sel === undefined && this.paletteCands.length === 1) sel = this.paletteCands[0]
    if (this.paletteMode === 'tab') {
      let devT: string | null =
        sel !== undefined && sel.kind === 'dev' && sel.dev !== undefined ? sel.dev : null
      if (devT === null && tokens.length > 0) {
        const m = [...this.devices.values()].filter((d) => this.devMatch(d, tokens[0].toLowerCase()))
        devT = m.length === 1 ? m[0].id : (m.find((d) => d.id === tokens[0].toLowerCase())?.id ?? null)
      }
      if (devT === null) {
        this.toast(tokens.length === 0 ? t('hv.specifyDev') : t('hv.noSuchDev'))
        return
      }
      this.ensureTab(devT)
      this.closePalette()
      this.toast(t('hv.tabOpened', { dev: devT.toUpperCase() }))
      this.schedule(() => this.render())
      return
    }
    const t0 = (tokens[0] ?? '').toLowerCase()
    const t1 = (tokens[1] ?? '').toLowerCase()
    // Enter по подсвеченному кандидату — ВСТАВИТЬ токен в строку (как Tab),
    // не запускать (плейтест M5: «Enter на ключе — а оно сразу „укажи
    // приёмник“»; вторая реплика: «нажал Enter на 06_19 — не подставилось» —
    // хвостовой пробел в строке ошибочно считался «дописывать нечего»).
    // Вставка работает и с пробелом: ключ — это СЛЕДУЮЩИЙ токен.
    if (sel !== undefined && ['dev', 'item', 'sub', 'datacmd'].includes(sel.kind)) {
      // Подкоманда первым токеном («/cp» + ключ): forward-форма `cp <ключ> `
      // — ключ дописывается ПОСЛЕ команды (владелец 2026-11-20 «cp это
      // команда же»: канонизация в reverse `<key> cp` убрана).
      const t0s = (tokens[0] ?? '').toLowerCase()
      const subFirstMode =
        sel.kind === 'item' &&
        (DATA_SUBS as readonly string[]).includes(t0s) &&
        !paletteProgs().some((p) => p === t0s) &&
        ![...this.devices.values()].some((d) => this.devMatch(d, t0s))
      if (subFirstMode) {
        pal.input.value = `${t0s} ${sel.text} `
        this.paletteSel = -1
        this.updatePalette()
        return
      }
      this.palPutTok(pal.input, sel.text)
      this.paletteSel = -1
      this.updatePalette()
      return
    }
    const finalTokens = tokens
    // Команда данных (§19.2): 'data …' / '[host] data …'
    if (t0 === DATA_CMD) {
      this.runDataCmd(finalTokens.slice(1), null)
      return
    }
    // §16.4: 'decrypt <key>[@host]' — джоба на хосте, где лежат данные
    // (контекст-подсказка как у data: key@host или [key host]).
    if (t0 === 'decrypt') {
      const keyTok = (finalTokens[1] ?? '').toLowerCase()
      if (keyTok === '') {
        this.toast(t('hv.specifyKey'))
        return
      }
      const at = keyTok.indexOf('@')
      const name = at >= 0 ? keyTok.slice(0, at) : keyTok
      const hint =
        at >= 0
          ? this.dataHostAt(keyTok.slice(at + 1))
          : finalTokens[2] !== undefined
            ? this.dataHostAt(finalTokens[2].toLowerCase())
            : null
      const src = this.resolveDataSrc(name, hint)
      if (src !== null) {
        this.sendDecrypt(src.host, src.key)
        this.pushHistoryClose(raw)
      }
      return
    }
    // Forward-форма подкоманды (§19.2, владелец 2026-11-20 «cp это команда
    // же»): `ls|cp|mv|rm <ключ> [приёмник]` — грамматика хвоста `data …`,
    // разбор тот же runDataCmd. Гвард — токен ТОЧНО подкоманда (не «d…»,
    // чтобы `deck cp` не съел reverse/dev-порядки) и не устройство.
    if ((DATA_SUBS as readonly string[]).includes(t0) && ![...this.devices.values()].some((d) => this.devMatch(d, t0))) {
      this.runDataCmd(finalTokens, null)
      return
    }
    if (sel !== undefined && sel.kind === 'decryptcmd') {
      pal.input.value = 'decrypt '
      this.paletteSel = -1
      this.updatePalette()
      return
    }
    if (t1 === DATA_CMD) {
      const host = this.dataHostAt(t0)
      if (host !== null) {
        this.runDataCmd(finalTokens.slice(2), host)
        return
      }
    }
    // reverse-форма (§19.2/§16.4): item активного таба + cp/rm/decrypt.
    // Гвард — точное имя item, иначе «cam1 cp» даст тост про данные до тоста
    // про программу.
    // reverse-форма (§19.2/§16.4): item активного таба + cp/rm/decrypt.
    // Ключ может быть с суффиксом @host (однозначный выбор дубликата).
    const revKeyTok = (finalTokens[0] ?? '').toLowerCase()
    const revAt = revKeyTok.indexOf('@')
    const revName = revAt >= 0 ? revKeyTok.slice(0, revAt) : revKeyTok
    const revHost = revAt >= 0 ? this.dataHostAt(revKeyTok.slice(revAt + 1)) : null
    if ((t1 === 'cp' || t1 === 'mv' || t1 === 'rm' || t1 === 'decrypt') && this.dataHostItems(this.dataCtxHost()).some((it) => it.n === revName)) {
      const src = this.resolveDataSrc(revName, revHost)
      if (src !== null) {
        if (t1 === 'rm' || t1 === 'decrypt') {
          this.sendData(t1, src.host, src.key, null)
          this.pushHistoryClose(raw)
          return
        }
        let dst = 'deck'
        if (finalTokens.length > 2) {
          const dh = this.dataHostAt((finalTokens[2] ?? '').toLowerCase())
          if (dh === null) {
            this.toast(t('hv.data.noDst'))
            return
          }
          dst = dh
        }
        if (dst === src.host) {
          this.toast(t('hv.data.sameHost'))
          return
        }
        this.sendData(t1 as 'cp' | 'mv', src.host, src.key, dst)
        this.pushHistoryClose(raw)
        return
      }
    }
    // Кандидат-item первого токена (reverse без подкоманды) — дописываем и
    // ждём cp/rm; кандидат-datacmd — листинг цели.
    if (sel !== undefined && sel.kind === 'item' && this.paletteTok === 0) {
      pal.input.value = `${sel.text} `
      this.paletteSel = -1
      this.updatePalette()
      return
    }
    if (sel === undefined && tokens.length === 1 && !/\s$/.test(pal.input.value)) {
      // «/door⏎» без выбора — единственный вхождение-префикс item таба
      const host = this.dataCtxHost()
      const hit = this.dataHostItems(host).find((it) => it.n.toLowerCase().startsWith(t0))
      if (
        hit !== undefined &&
        t0 !== '' &&
        ![...this.devices.values()].some((d) => this.devMatch(d, t0))
      ) {
        pal.input.value = `${hit.n} `
        this.paletteSel = -1
        this.updatePalette()
        return
      }
    }
    if (sel !== undefined && sel.kind === 'datacmd') {
      this.execDataLs(sel.dev ?? this.dataCtxHost(), raw)
      return
    }
    // Порядок токенов — тот же детектор, что в updatePalette: первый токен,
    // совпадающий с программой и не с устройством, — это «prog dev».
    const progFirst = this.isProgFirstTok(t0)
    // Цель: выделенный кандидат-устройство; иначе — токен цели своего
    // порядка (второй в «prog dev», первый в «dev prog»).
    let dev: string | null = null
    if (sel !== undefined && sel.kind === 'dev' && sel.dev !== undefined) {
      dev = sel.dev
    } else if (tokens.length > 0) {
      const dq = progFirst ? (tokens[1] ?? '').toLowerCase() : t0
      if (dq !== '') {
        const m = [...this.devices.values()].filter((d) => this.devMatch(d, dq))
        dev = m.length === 1 ? m[0].id : (m.find((d) => d.id === dq)?.id ?? null)
      }
    }
    // Программа: выделенный кандидат-программа, иначе фильтр по токену
    // программы своего порядка (первый в «prog dev»).
    let pq = progFirst ? t0 : (tokens[1] ?? (tokens[0] ?? ''))
    if (sel !== undefined && sel.kind === 'prog' && sel.prog !== undefined) pq = sel.prog
    const progs = paletteProgs().filter((p) => p.startsWith(pq.toLowerCase()))
    const prog = progs.find((p) => p === pq.toLowerCase()) ?? progs[0]
    if (prog === undefined) {
      // Программы нет, но устройство есть: цель выбрана — палитру закрываем
      // и переключаемся на панель деки, дальше программы доступны хоткеями
      // 1–6 (плейтест M3: «/cam1 + Enter → жми 1 2 3…»).
      if (dev !== null && tokens.length <= 1) {
        this.target = dev
        this.panes[this.activePane].tabKey = 'deck'
        this.closePalette()
        this.toast(
          t('hv.targetSet', {
            dev: dev.toUpperCase(),
            how: IS_TOUCH ? t('hv.targetHowTouch') : t('hv.targetHowKeys'),
          }),
          'ok',
          dev,
        )
        this.schedule(() => this.render())
        return
      }
      this.toast(t('hv.noSuchProg'))
      return
    }
    this.pushHistoryClose(raw)
    this.runProgAt(prog, dev)
  }
  private push(key: 'cpu' | 'npu' | 'ram' | 'net', v: number): void {
    const a = this.hist[key]
    a.push(Math.max(0, v))
    if (a.length > HISTORY_MAX) a.shift()
  }

  // ── отрисовка ───────────────────────────────────────────────────────────

  private tabTitle(tab: Tab): string {
    return tab.dev === null ? t('hv.deck') : this.dataHostLabel(tab.dev)
  }

  private ownerLabel(owner: number | null): string {
    if (owner === null) return t('hv.owner.neutral')
    if (owner === this.myId) return t('hv.owner.you')
    // Ник вместо «ИГРОК #171» (плейтест M4: в чужом узле надо видеть, ЧЕЙ он).
    // ИИ-защитник (без тела, вне снапшота) — FIREBIRD, не player_2^40+1.
    return displayName(owner, this.deps.nameOf(owner)).toUpperCase()
  }

  /** Окрашенный спан владельца: чужая команда — красным (ownerColor). */
  private ownerSpan(owner: number | null): HTMLElement {
    const s = txt('span', 'owner-name', this.ownerLabel(owner))
    s.style.color = this.ownerColor(owner)
    return s
  }

  private ownerColor(owner: number | null): string {
    if (owner === null) return '#7d8f85' // нейтральный серый
    if (owner === this.myId) return '#ffffff'
    return this.deps.teamOf(owner) === this.deps.teamOf(this.myId ?? -1) ? '#ffffff' : '#ff4d5e'
  }

  /** §15.28 (ревебр owner): владение в палитре — цветом подписи-хеша:
   *  зелёный «ВЫ»/союзник, жёлтый нейтрально, красный враг. Три bucket'а —
   *  в палитре надо за тап/глаз понять «можно ли трогать», детали чьё-то
   *  имя несут текстом. */
  private palOwnerCls(owner: number | null): string {
    if (owner === null) return 'pal-neut'
    if (owner === this.myId) return 'pal-you'
    return this.deps.teamOf(owner) === this.deps.teamOf(this.myId ?? -1) ? 'pal-you' : 'pal-enemy'
  }

  /** Firewall чей (§13.5): свой / союзный / чужой — подпись бейджа. */
  private fwLabel(by: number): string {
    if (by === this.myId) return t('hv.fw.own')
    const myTeam = this.myId !== null ? this.deps.teamOf(this.myId) : null
    if (myTeam !== null && this.deps.teamOf(by) === myTeam) return t('hv.fw.ally')
    return t('hv.fw.enemy', { name: displayName(by, this.deps.nameOf(by)).toUpperCase() })
  }

  /** Цвет бейджа/ореола firewall (§13.5): свой/союзный голубой, чужой красный. */
  private fwColor(by: number): string {
    if (by === this.myId) return '#5fd7ff'
    const myTeam = this.myId !== null ? this.deps.teamOf(this.myId) : null
    return myTeam !== null && this.deps.teamOf(by) === myTeam ? '#5fd7ff' : '#ff4d5e'
  }

  private render(): void {
    if (!this._active) return
    if (IS_TOUCH) {
      // §15.45: таб устройства открылся — док раскрывается сам (запуск
      //  программ на этом устройстве); повторные перерисовки его не трогают
      const at = this.panes[this.activePane]
      const tab = this.tabs.find((x) => x.key === at.tabKey)
      if (tab !== undefined && tab.dev !== null && tab.key !== this.dockTabKey) this.dockManual = true
      this.dockTabKey = tab?.key ?? null
      this.dockOpen = this.dockManual ?? (this.target !== null)
      this.root.classList.toggle('dock-open', this.dockOpen)
    }
    // §13.7: живой кадр камеры привязан к canvas прошлой панели — панель
    // пересобирается, старая стоит detached: отцепляем, таб камеры заново
    // сделает attach (attachPanel/detachPanel в camview).
    if (this.camLiveCanvas !== null) {
      this.deps.camLive?.detach()
      this.camLiveCanvas = null
    }
    // render() перестраивает DOM целиком — фокус с клавиатуры (линки ходятся
    // табом/стрелками, плейтест M4) восстанавливаем по data-link чипу.
    const refocusLink =
      document.activeElement instanceof HTMLElement ? document.activeElement.dataset.link : undefined
    // §15.26: structural render во время пана/пинча карты откладывается до
    // конца жеста — карта под пальцем не пересобирается (скан, табы, цели).
    if ((this.netmapPointers.size > 0 || this.pinchDist > 0) && !this.netmapRenderHeld) {
      this.netmapRenderHeld = true
      return
    }
    this.sparkRefs = []
    this.progLists = []
    this.netmapBoxes = []
    this.scoreRefs = null
    this.netmapHi.clear()
    this.doorRefs = []
    this.camRefs = []
    this.radarRefs = []
    const main = this.main
    main.replaceChildren()

    const head = el('div', 'hv-head')
    const hostLabel =
      this.host !== '' ? ` // ${KIND_LABEL[this.hostKind ?? 'terminal']} ${this.host.toUpperCase()}` : ''
    head.append(txt('span', 'hv-title', 'HACKDECK'))
    head.append(txt('span', 'hv-host', hostLabel))
    head.append(txt('span', 'hv-net', t('hv.netMbit', { mbps: this.netMbps })))
    // Счёт и таймер матча по центру шапки — как topbar в meat-режиме.
    const score = el('div', 'hv-score')
    const score0 = el('span', 'hv-score-num')
    const score1 = el('span', 'hv-score-num')
    const scoreTimer = el('span', 'hv-score-timer')
    score.append(score0, txt('span', 'hv-score-sep', ':'), score1, scoreTimer)
    head.append(score)
    this.scoreRefs = { score0, score1, timer: scoreTimer }
    this.updateScoreRefs()
    if (IS_TOUCH) {
      // Джек-аут тапом: Ctrl/Cmd+ALT+DEL на телефоне недоступен (ГДД §15.2).
      const exit = el('button', 'hv-btn hv-exit-btn')
      exit.textContent = t('hv.exit')
      exit.addEventListener('click', () => this.deps.jackout())
      head.append(exit)
    } else {
      head.append(txt('span', 'hv-exit', EXIT_HINT))
    }
    main.append(head)

    const bar = el('div', 'hv-tabs')
    this.tabs.forEach((tab, i) => {
      const chip = el('button', 'hv-chip')
      if (this.panes.some((p) => p.tabKey === tab.key)) chip.classList.add('on')
      chip.textContent = i === 0 ? t('hv.tabDeck') : `F${i + 1} ${this.tabTitle(tab)}`
      chip.addEventListener('click', () => {
        // §15.17 (тап): повторный тап по АКТИВНОМУ табу устройства открывает
        // палитру действий, уже сидящую на этом устройстве, — на тапе из
        // открытого таба нечем было запустить софт (десктоп для этого жмёт
        // «/<dev> <prog>», tree-палитра §15.7 требовала тыкать дерево заново).
        const isActive = this.panes[this.activePane].tabKey === tab.key
        if (IS_TOUCH && isActive && tab.dev !== null && tab.dev !== undefined) {
          this.openPalette('run', tab.dev)
          return
        }
        this.panes[this.activePane].tabKey = tab.key
        this.schedule(() => this.render())
      })
      bar.append(chip)
    })
    const plus = el('button', 'hv-chip hv-plus')
    plus.textContent = t('hv.newTab')
    plus.addEventListener('click', () => {
      this.menuOpen = !this.menuOpen
      this.schedule(() => this.render())
    })
    bar.append(plus)
    main.append(bar)

    const grid = el('div', `hv-grid ${gridClass(this.panes.length, this.splitDir)}`)
    this.panes.forEach((pane, i) => grid.append(this.buildPane(pane, i)))
    // §13.9: пейны + лог (десктоп — колонка справа, тап — строка над пейнами)
    const cols = el('div', 'hv-cols')
    if (IS_TOUCH) cols.append(this.buildLogBox())
    cols.append(grid)
    if (!IS_TOUCH) cols.append(this.log, this.logOpenBtn)
    main.append(cols)

    const foot = el('div', 'hv-foot')
    // Хоткей-строка — клавиатурная; на touch она бессмысленна, подсказываем
    // тап-жесты (ГДД §15.2).
    foot.textContent = IS_TOUCH ? t('hv.footTouch') : t('hv.footDesktop')
    main.append(foot)

    if (this.menuOpen) main.append(this.buildMenu())

    this.updateDeckData()
    this.updateDoorStates()
    this.updateNetmaps()
    this.updateCamFeeds()
    this.updateRadar()
    if (refocusLink !== undefined) {
      main.querySelector<HTMLElement>(`[data-link="${refocusLink}"]`)?.focus()
    }
    const dockBtn = this.bar?.querySelector<HTMLElement>('.hv-bar-dock')
    if (dockBtn !== null && dockBtn !== undefined) this.renderBarDock(dockBtn)
    this.scheduleBarSync()
    // render перестроила неткарту — кольцо перевешиваем на новый узел
    if (IS_TOUCH && this.ringMenuOn && this.ringOpen && this.target !== null) {
      const dev = this.target
      const c = this.root.querySelector<SVGCircleElement>(`circle.svg-node[data-dev="${dev}"]`)
      if (c !== null) this.showRing(dev, c)
      else this.hideRing()
    }

  }

  private buildPane(pane: Pane, index: number): HTMLElement {
    const tab = this.tabs.find((t) => t.key === pane.tabKey) ?? this.tabs[0]
    const box = el('div', 'hv-pane' + (index === this.activePane ? ' active' : ''))
    box.addEventListener('mousedown', () => this.activatePane(index))
    // §13.7 (плейтест 2026-11-20 «CAM2 слишком много раз, достаточно одного
    // в табе»): id камеры не дублируется в шапке панели и на полосе кадра —
    // ярлык таба единственный; на сплите остаётся полоса только с × закрытия
    const camTab =
      tab.dev !== null && this.devices.get(tab.dev)?.kind === 'camera' && this.panes.length === 1
    const head = el('div', 'pane-head' + (camTab ? ' cam-only' : ''))
    head.append(txt('span', 'pane-title', this.tabTitle(tab)))
    if (this.panes.length > 1) {
      if (camTab) head.classList.add('has-x')
      const x = el('button', 'pane-x')
      x.textContent = '×'
      x.addEventListener('click', (e) => {
        e.stopPropagation()
        this.removePane(index)
      })
      head.append(x)
    }
    const body = el('div', 'pane-body')
    if (tab.dev === null) this.buildDeckPane(body)
    else this.buildDevicePane(body, tab.dev)
    box.append(head, body)
    return box
  }

  /** Кольцо программ вокруг узла (тап): иконки по окружности, тап по
   *  иконке — запуск на эту цель. Показывается поверх неткарты, док при
   *  этом остаётся открытым (серия действий). */
  /** Кольцо программ вокруг узла (тап): иконки по окружности, тап по
   *  иконке — запуск на эту цель. Позиционирование — в следующем кадре,
   *  когда раскладка (открытый док) уже устоялась. */
  private showRing(dev: string, node: SVGCircleElement): void {
    if (!IS_TOUCH || !this.ringMenuOn) return
    this.hideRing()
    this.ringOpen = true
    // Кольцо — быстрый путь вместо дока: пока оно открыто, док свёрнут
    // (owner: «не дублировать внизу две линии кнопок»). После запуска
    // программы док возвращается.
    if (this.dockManual !== false) {
      this.dockManual = false
      this.schedule(() => this.render())
    }
    const ring = el('div', 'hv-ring')
    const progs: Array<[string, string, string, () => void]> = []
    for (const [key, name, prog] of DOCK_PROGS) {
      progs.push([key, name.slice(0, 2), prog, () => this.runProgAt(prog, dev)])
    }
    progs.push(['', 'DT', 'data', () => this.dataEntry()]) // owner: DT, не DATA — как остальные двухбуквенные
    if (gameMode() === 'coop') {
      progs.push(['', 'RK', 'rootkit', () => this.runProgAt('rootkit', dev)])
    }
    const n = progs.length
    progs.forEach(([key, label, prog, fn], i) => {
      const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n
      const b = el('button', 'hv-ring-btn')
      b.dataset.key = key
      b.dataset.ang = String(ang)
      b.append(txt('span', 'hv-ring-label', label), this.ringLegend(prog))
      b.addEventListener('click', (e) => {
        e.stopPropagation()
        this.hideRing()
        this.dockManual = null // док возвращается: серия действий по цели
        this.schedule(() => this.render())
        fn()
      })
      ring.append(b)
    })
    const box = node.closest('.hv-netmap')
    if (box === null) {
      this.hideRing()
      return
    }
    box.append(ring)
    this.ring = ring
    requestAnimationFrame(() => {
      if (this.ring !== ring || !node.isConnected) return
      const br = box.getBoundingClientRect()
      const nr = node.getBoundingClientRect()
      const R = 54
      const dock = this.root.querySelector<HTMLElement>('.hv-run')
      const limitBottom = dock !== null && dock.offsetParent !== null ? dock.getBoundingClientRect().top - br.top : br.height
      const cx = Math.min(Math.max(nr.left - br.left + nr.width / 2, R + 20), Math.max(R + 20, br.width - R - 20))
      const cy = Math.min(Math.max(nr.top - br.top + nr.height / 2, R + 20), Math.max(R + 20, limitBottom - R - 20))
      for (const btn of ring.querySelectorAll<HTMLElement>('.hv-ring-btn')) {
        const ang = parseFloat(btn.dataset.ang ?? '0')
        btn.style.left = `${cx + Math.cos(ang) * R}px`
        btn.style.top = `${cy + Math.sin(ang) * R}px`
      }
    })
  }

  /** Легенда-ореол на кружочке кольца (owner: «легенда должна быть на
   *  кружочке»): тот же ореол, что на плитке дока (DOCK_HALO/DOCK_R), в
   *  миниатюре в левом верхнем углу кнопки. */
  private ringLegend(prog: string): SVGElement {
    // owner 2026-12-29: кружок с легендой — сама граница кнопки, а не
    // отдельный ореол внутри: радиус 18 — край 40px-кнопки, стиль ореола
    // программы (цвет/пунктир) идёт по ободу
    const s = svgEl('svg')
    s.setAttribute('width', '40')
    s.setAttribute('height', '40')
    s.setAttribute('viewBox', '-20 -20 40 40')
    s.classList.add('hv-ring-legend')
    s.append(this.haloCircle(prog))
    return s
  }

  /** Кружок-ореол программы: класс из DOCK_HALO, для пары — свой цвет
   *  обводки (атрибут stroke). */
  private haloCircle(prog: string): SVGElement {
    const halo = DOCK_HALO[prog] ?? 'svg-scan'
    const c = svgEl('circle')
    c.classList.add(typeof halo === 'string' ? halo : halo[0])
    if (typeof halo !== 'string') c.setAttribute('stroke', halo[1])
    return c
  }

  private hideRing(): void {
    this.ring?.remove()
    this.ring = null
    this.ringOpen = false
  }

  /** Ряд кнопок запуска (§15.31 — вынесен из buildDeckPane, общий с табом
   *  устройства на тапе). На тапе — плитки без цифр-хоткеев, бейдж цели
   *  `·S2`; desktop — «1 PORTSCAN → ЦЕЛЬ?» (§13.3). `dev` — таб устройства:
   *  программы запускаются на ЭТО устройство (контекст вместо глобальной
   *  цели), палитра сразу на уровне программ, суффикс цели не нужен. */
  private buildRunDock(dev: string | null = null): HTMLElement {
    const run = el('div', 'hv-run' + (dev !== null ? ' pane-run' : ''))
    for (const [key, name, prog] of DOCK_PROGS) {
      run.append(this.dockBtn(key, name + (dev !== null ? '' : this.targetSuffix()), prog, () => (dev !== null ? this.runProgAt(prog, dev) : this.runProg(prog))))
    }
    run.append(this.dockBtn(IS_TOUCH ? '' : '7', IS_TOUCH ? t('hv.data') : 'DATA', 'data', () => this.dataEntry()))
    if (gameMode() === 'coop') {
      // Кооп §18.7: цель подбирает сервер — суффикс цели не нужен; на табе
      // emp/emptrap уходит dev (радиус устройства), остальное — общий
      const [key, name] = DOCK_PROGS_COOP
      run.append(this.dockBtn(key, name, 'rootkit', () => (dev !== null ? this.runProgAt('rootkit', dev) : this.runProg('rootkit'))))
    }
    // §19.2: одна кнопка данных — палитра с листингом активного таба
    // [ / ] — тап-эквивалент клавиши '/' (ГДД §15.2): на мобильнике хоткея нет.
    const slash = el('button', 'hv-btn hv-btn-slash')
    slash.textContent = IS_TOUCH ? t('hv.palette') : t('hv.slashBtn')
    slash.addEventListener('click', () => {
      if (IS_TOUCH) {
        // §15.45: палитра встаёт на место дока (openPalette не перерисовывает
        // деку — класс dock-open снимаем явным render); цель остаётся —
        // следующий тап по узлу или ручка вернут док
        this.dockManual = false
        this.schedule(() => this.render())
      }
      this.openPalette('run', dev)
    })
    run.append(slash)
    return run
  }

  private buildDeckPane(body: HTMLElement): void {
    // Графики — одной горизонтальной строкой НАД контентом (плейтест M3:
    // в узкой левой колонке канвасы наезжали на карту сети).
    const sparks = el('div', 'hv-sparks')
    sparks.append(this.buildSpark('cpu', 'CPU'))
    sparks.append(this.buildSpark('npu', 'NPU'))
    sparks.append(this.buildSpark('ram', 'RAM'))
    sparks.append(this.buildSpark('net', 'NET'))

    // Список процессов (общий для колоночной и доковой версий).
    const progsBox = el('div', 'hv-progs')
    this.progLists.push(progsBox)

    // §16.1: MEM деки — занято/ёмкость + инвентарь данных (живой список)
    const memBox = el('div', 'hv-progs')
    memBox.append(txt('div', 'hv-dim deck-memlabel', t('hv.deckMem')))
    const memLine = txt('div', 'prog-name', t('hv.memUsedCap', { used: 0, cap: 0 }))
    memBox.append(memLine)
    const inv = el('div', 'hv-progs')
    memBox.append(inv)
    this.deckDataBox = inv
    this.deckMemLine = memLine

    const run = this.buildRunDock()

    const right = el('div', 'deck-right')
    const netmapBox = el('div', 'hv-netmap')
    this.netmapBoxes.push(netmapBox)
    right.append(netmapBox)
    // §15.26: на тапе подсказка называет все три жеста — пан и щипок раньше
    // были невидимы для пользователя, «карту смотреть невозможно».
    // §15.27: короче — в портретном доке обязана влезать в одну строку.
    right.append(
      txt(
        'div',
        'netmap-hint',
        IS_TOUCH ? t('hv.netmapHintTouch') : t('hv.netmapHintDesktop'),
      ),
    )

    if (IS_TOUCH) {
      // §15.27 (ревебр owner: «layout под мобилой практически неюзабельный,
      // кнопки слишком узкие по высоте»): док снизу вместо колонок. Карта —
      // главный блок на всю ширину; под ней строка статуса (MEM+процессы) и
      // грид кнопок-плиток 44px. В ландшафте ≥600px CSS-grid ставит статус
      // в одну строку со спарками (правый угол), освобождая карте строку.
      const status = el('div', 'deck-status')
      status.append(memBox, progsBox)
      const wrap = el('div', 'deck-wrap')
      wrap.append(sparks, right, status, run)
      body.append(wrap)
      return
    }

    const cols = el('div', 'deck-cols')
    const wrap = el('div', 'deck-wrap')
    wrap.append(sparks, cols)
    body.append(wrap)
    const left = el('div', 'deck-left')
    left.append(progsBox, memBox, run)
    cols.append(left, right)
  }

  /** Кнопка дока (§13.3, ред. 2026-12-26): вокруг цифры-хоткея нарисован
   *  ореол — тот же кружок, каким неткарта помечает ЦЕЛЬ после применения
   *  программы. Отдельной легенды с фразами нет: длинные строки в колонку
   *  деки не влезали (owner 2026-12-26). На тапе цифры нет — ореол один. */
  private dockBtn(key: string, name: string, prog: string, onClick: () => void): HTMLButtonElement {
    const b = el('button', 'hv-btn')
    const k = el('span', 'hv-key')
    const half = DOCK_KEY_HALF
    const s = svgEl('svg')
    const c = this.haloCircle(prog)
    // коробочка ОДИНАКОВАЯ на все кнопки — по самому большому кольцу
    // (firewall): иначе цифры стоят лесенкой (owner 2026-12-26)
    s.setAttribute('width', String(half * 2))
    s.setAttribute('height', String(half * 2))
    s.setAttribute('class', 'hv-key-halo')
    // Радиус зависит от программы (DOCK_R), центр — в середине коробочки.
    const R = (DOCK_R[prog] ?? NM_R.vulned) * DOCK_RING_K
    c.setAttribute('cx', String(half))
    c.setAttribute('cy', String(half))
    c.setAttribute('r', String(R))
    s.append(c)
    // px обязателен: значение без единиц браузер отбрасывает, коробочка
    // оставалась 22px и кружок большего радиуса уезжал от цифры
    k.style.width = k.style.height = `${half * 2}px`
    k.append(s, txt('span', 'hv-key-num', key))
    b.append(k, txt('span', 'hv-btn-name', name))
    b.addEventListener('click', () => {
      onClick()
      // §15.45 (ред.): запуск док НЕ сворачивает — по выбранной цели идёт
      // серия действий (скан → троян → cp); свёрнут, когда цели нет
      if (IS_TOUCH) this.schedule(() => this.render())
    })
    return b
  }

  private targetSuffix(): string {
    // §15.27: на тапе — короткий бейдж цели (ширина плитки), без «ЦЕЛЬ?».
    // §15.45: цель — один раз в ручке полосы; в названиях плиток бейжа нет
    // (9–10 плиток должны лечь в 5 колонок двумя рядами)
    if (IS_TOUCH) return ''
    return this.target !== null ? ` → ${this.target.toUpperCase()}` : t('hv.targetQuestion')
  }

  private buildSpark(key: SparkRef['key'], label: string): HTMLElement {
    const wrap = el('div', 'spark')
    const top = el('div', 'spark-top')
    top.append(txt('span', 'spark-label', label))
    const value = txt('span', 'spark-value', '—')
    top.append(value)
    const canvas = el('canvas')
    canvas.className = 'spark-cv'
    wrap.append(top, canvas)
    this.sparkRefs.push({ canvas, value, key })
    return wrap
  }

  /** Каркас панели управляемого устройства (§14.2): обёртка + строка статуса. */
  private doorPaneHead(): { wrap: HTMLElement; status: HTMLElement } {
    const wrap = el('div', 'door-ui')
    const status = el('div', 'door-status')
    wrap.append(status)
    return { wrap, status }
  }

  /** Строка «ВЛАДЕЛЕЦ: …» в панели устройства. */
  private ownerRow(owner: number | null): HTMLElement {
    const row = el('div', 'door-owner')
    row.append(t('hv.ownerPrefix'), this.ownerSpan(owner))
    return row
  }

  /** Кнопка устройства, шлющая ctrl toggle (сервер валидирует). */
  private ctrlBtn(dev: string, label: string, disabled = false): HTMLButtonElement {
    const btn = el('button', 'hv-btn door-toggle')
    btn.textContent = label
    btn.disabled = disabled
    btn.addEventListener('click', () => this.deps.send({ t: 'ctrl', dev, action: 'toggle' }))
    return btn
  }

  /** [ПРОБЕЛ] — подсказка клавиатуры; на touch кнопка тапается (§15.2). */
  private toggleLbl(owner: number | null): string {
    return owner === this.myId && !IS_TOUCH ? t('hv.toggleSpace') : 'TOGGLE'
  }

  /** ROOTKIT рядом с TOGGLE (§18.7, ред. 2026-12-22): перепрошивка
   *  дроида, оглушённого ЭТИМ устройством («а-ля switch», owner). */
  private rootkitBtn(dev: string): HTMLButtonElement {
    const rk = el('button', 'hv-btn door-toggle')
    rk.textContent = 'ROOTKIT'
    rk.addEventListener('click', () => this.runProgAt('rootkit', dev))
    return rk
  }

  /** Панель TOGGLE-устройства (дверь/газ/клапан/выключатель, ловушка):
   *  каркас + владелец + кнопка [ПРОБЕЛ]/TOGGLE, активная только у своего
   *  (ctrl валидирует сервер, это только UX). */
  private doorTogglePane(d: ScanDevice, dev: string): { wrap: HTMLElement; status: HTMLElement; btn: HTMLButtonElement } {
    const { wrap, status } = this.doorPaneHead()
    wrap.append(this.ownerRow(d.owner))
    const btn = this.ctrlBtn(dev, this.toggleLbl(d.owner), d.owner !== this.myId)
    wrap.append(btn)
    return { wrap, status, btn }
  }

  /** Панель устройства собрана: в DOM, затем панель наблюдения и (на тапе)
   *  док запуска (§15.31/§15.33). */
  private devPaneDone(body: HTMLElement, wrap: HTMLElement, dev: string, d: ScanDevice): void {
    body.append(wrap)
    this.appendWatchPanel(body, dev, d)
    if (IS_TOUCH) this.attachPaneDock(body, dev)
  }

  private buildDevicePane(body: HTMLElement, dev: string): void {
    const d = this.devices.get(dev)
    if (d === undefined) {
      body.append(txt('div', 'hv-dim', t('hv.devGone', { dev: dev.toUpperCase() })))
      return
    }
    // Газ (M4 §14.2) и водяной клапан (§14.6.1) — те же управляемые устройства,
    // что дверь: общий UX-панель (статус + TOGGLE + подсказка про trojan),
    // подпись статуса выбирается в updateDoorStates по kind.
    // Кооп §18.6: ЭМИ-излучатель — кнопка импульса (доступна команде
    // владельца: режим командный, сервер валидирует).
    if (d.kind === 'emp') {
      const { wrap, status } = this.doorPaneHead()
      wrap.append(this.ownerRow(d.owner))
      const btn = this.ctrlBtn(dev, t('hv.empPulse'))
      wrap.append(btn, this.rootkitBtn(dev))
      if (d.owner === 0) {
        wrap.append(txt('div', 'hv-dim', t('hv.needTrojan')))
      } else {
        wrap.append(txt('div', 'hv-dim', t('hv.empHelp')))
      }
      wrap.append(txt('div', 'hv-dim', t('hv.rootkitHelp')))
      this.doorRefs.push({ dev, kind: 'emp', status, btn })
      this.devPaneDone(body, wrap, dev, d)
      return
    }
    // Кооп §18.2: switch, управляющий выдвижным мостом (сама платформа —
    // физика, не сеть), — кнопка «убрать/выдвинуть» у владельца switch.
    const bridgeCtl = this.bridges.get(dev)
    if (d.kind === 'switch' && bridgeCtl !== undefined) {
      const { wrap, status } = this.doorPaneHead()
      const btn = this.ctrlBtn(dev, t('hv.bridgeToggle'), d.owner !== this.myId)
      wrap.append(btn)
      if (d.owner !== this.myId) {
        wrap.append(txt('div', 'hv-dim', t('hv.bridgeNeedTrojan')))
      }
      this.doorRefs.push({ dev, kind: 'bridge', status, btn, bridge: bridgeCtl })
      this.devPaneDone(body, wrap, dev, d)
      return
    }
    // Кооп §18.8: контроллер ловушки — TOGGLE = обездвижить/включить (сервер:
    // ctrl на trapKinds); срабатывание автономное (зона/датчик/джек-ин),
    // поэтому в панели подсказка, а не «триггер».
    if (isTrapKind(d.kind) || d.kind === 'drain') {
      const { wrap, status, btn } = this.doorTogglePane(d, dev)
      // §18.7 (ред. 2026-12-22): на табе ЭМИ-ловушки — ROOTKIT оглушённых
      // дроида в радиусе ловушки (остальным ловушкам кнопка не нужна:
      // они не оглушают)
      if (ROOTKIT_DEV_KINDS.has(d.kind)) {
        wrap.append(this.rootkitBtn(dev))
      }
      if (d.owner !== this.myId) {
        wrap.append(txt('div', 'hv-dim', t('hv.needTrojan')))
      }
      wrap.append(txt('div', 'hv-dim', d.kind === 'drain' ? t('hv.drainHelp') : t('hv.trapHelp')))
      if (ROOTKIT_DEV_KINDS.has(d.kind)) wrap.append(txt('div', 'hv-dim', t('hv.rootkitHelp')))
      this.doorRefs.push({ dev, kind: d.kind, status, btn })
      this.devPaneDone(body, wrap, dev, d)
      return
    }
    if (d.kind === 'door' || d.kind === 'gas' || d.kind === 'valve' || d.kind === 'breaker') {
      const { wrap, status, btn } = this.doorTogglePane(d, dev)
      if (d.owner !== this.myId) {
        wrap.append(txt('div', 'hv-dim', t('hv.needTrojan')))
      }
      this.doorRefs.push({ dev, kind: d.kind, status, btn })
      this.devPaneDone(body, wrap, dev, d)
      return
    }
    if (d.kind === 'camera') {
      // §13.7 (ревебр владельца 2026-11-20): кадр-герой. Живой 16:9 canvas —
      // главный элемент таба: полоса статуса (id/захвачена/T+/цели) лежит НА
      // верхней грани кадра, цели — ТЕГАМИ поверх кадра (проекция по позе
      // camCam), лента-профили — подпись снизу, watch-секции — аккордеонами.
      // На touch стадия sticky к верху pane-body — кадр не уезжает при
      // скролле, тап по нему = meatview крупно (openFullscreen).
      const wrap = el('div', 'cam-ui')
      if (d.owner === this.myId) {
        const stage = el('div', 'cam-stage')
        const live = document.createElement('canvas')
        live.className = 'cam-live'
        live.width = 640
        live.height = 360
        const bar = el('div', 'cam-hud')
        const rec = txt('span', 'cam-rec', '● REC')
        bar.append(rec)
        const tags = el('div', 'cam-tags')
        const empty = txt('div', 'cam-scanline', t('hv.sectorClear'))
        stage.append(live, bar, tags, empty)
        wrap.append(stage)
        let time: HTMLElement
        let count: HTMLElement
        bar.append(txt('span', 'cam-report-status', t('hv.cam.captured')))
        const owner = el('span', 'cam-owner-chip')
        owner.append(t('hv.ownerPrefix'), this.ownerSpan(d.owner))
        bar.append(owner)
        time = txt('span', 'cam-report-time', 'T+00:00')
        count = txt('span', 'cam-report-count', t('hv.targetsCount', { n: 0 }))
        bar.append(time, count)
        if (this.deps.camLive !== undefined) {
          this.deps.camLive.attach(live, dev)
          this.camLiveCanvas = live
        }
        if (IS_TOUCH) {
          // тап по кадру — джек-аут + тот же вид fullscreen из meatview (§13.7)
          stage.classList.add('tap')
          stage.addEventListener('click', () => this.deps.camLive?.openFullscreen(dev))
        }
        // §13.7 M6: управление камерой под кадром — drag по кадру доворачивает
        // (camrot), кнопка-тогл автопатруля, полоса-компас с меткой конуса.
        const ctl = el('div', 'cam-ctl')
        const patrolBtn = el('button', 'cam-patrol')
        patrolBtn.type = 'button'
        const pose0 = this.camPose.get(dev)
        const on0 = pose0?.patrol === true
        patrolBtn.classList.toggle('on', on0)
        patrolBtn.textContent = on0 ? t('hv.cam.patrolOn') : t('hv.cam.patrolOff')
        patrolBtn.addEventListener('click', () => {
          const on = !patrolBtn.classList.contains('on')
          patrolBtn.classList.toggle('on', on)
          patrolBtn.textContent = on ? t('hv.cam.patrolOn') : t('hv.cam.patrolOff')
          this.deps.camLive?.patrol(dev, on)
        })
        const compass = el('div', 'cam-compass')
        compass.append(txt('span', 'cam-compass-mark', '▾'))
        const hint = txt('span', 'cam-ctl-hint', IS_TOUCH ? t('hv.cam.ctlHintTouch') : t('hv.cam.ctlHintDesktop'))
        const zout = el('button', 'cam-zoom')
        zout.type = 'button'
        zout.textContent = '−'
        zout.addEventListener('click', () => this.deps.camLive?.zoom(dev, 1 / 1.3))
        const zin = el('button', 'cam-zoom')
        zin.type = 'button'
        zin.textContent = '+'
        zin.addEventListener('click', () => this.deps.camLive?.zoom(dev, 1.3))
        ctl.append(patrolBtn, compass, zout, zin, hint)
        wrap.append(ctl)
        // drag по живому кадру = доворот камеры (мышью и пальцем). Слушатели
        // на STAGE, не на canvas: оверлеи кадра (hud-полоса, теги, «СЕКТОР
        // ЧИСТ») лежат поверх — плейтест «drag по CAM2 не работает».
        let dragId: number | null = null
        let dragX = 0
        let dragY = 0
        let dragged = false
        let pinchUsed = false
        stage.addEventListener('pointerdown', (e) => {
          dragId = e.pointerId
          dragX = e.clientX
          dragY = e.clientY
          dragged = false
          stage.setPointerCapture(dragId)
          e.preventDefault()
        })
        stage.addEventListener('pointermove', (e) => {
          if (dragId !== e.pointerId) return
          const dx = e.clientX - dragX
          const dy = e.clientY - dragY
          if (dragged || Math.hypot(dx, dy) > 6) {
            dragged = true
            this.deps.camLive?.rotate(dev, dx, dy)
          }
          dragX = e.clientX
          dragY = e.clientY
          e.preventDefault()
        })
        const dragEnd = (e: PointerEvent): void => {
          if (dragId !== e.pointerId) return
          dragId = null
          pts.delete(e.pointerId)
        }
        stage.addEventListener('pointerup', dragEnd)
        stage.addEventListener('pointercancel', dragEnd)
        // §13.7 M6: зум — колесо/тачпад-скролл/пинч двумя пальцами (кламп 1..3)
        stage.addEventListener('wheel', (e) => {
          e.preventDefault()
          this.deps.camLive?.zoom(dev, e.deltaY < 0 ? 1.15 : 1 / 1.15)
        }, { passive: false })
        const pts = new Map<number, { x: number; y: number }>()
        let pinchDist = 0
        let pinchZoom = 1
        const pinchDistOf = (): number => {
          const p = [...pts.values()]
          return p.length === 2 ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) : 0
        }
        stage.addEventListener('pointerdown', (e) => {
          pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
          if (pts.size === 2) {
            pinchDist = pinchDistOf()
            pinchZoom = this.deps.camLive?.zoomOf?.(dev) ?? 1
          }
        })
        stage.addEventListener('pointermove', (e) => {
          const pt = pts.get(e.pointerId)
          if (pt !== undefined) {
            pt.x = e.clientX
            pt.y = e.clientY
          }
          if (pts.size === 2 && pinchDist > 0) {
            const d = pinchDistOf()
            if (d > 0) {
              pinchUsed = true
              dragged = true // пинч не тап и не доворот
              const z = Math.max(1, Math.min(3, pinchZoom * (d / pinchDist)))
              this.deps.camLive?.zoomSet?.(dev, z)
            }
          }
        }, { passive: true })
        // тап по кадру на touch = fullscreen (§13.7), но ПОСЛЕ drag'а это
        // уже не тап — не выпрыгиваем из деки на ровном месте
        stage.addEventListener('click', (e) => {
          if (dragged || pinchUsed) {
            e.stopPropagation()
            dragged = false
            pinchUsed = false
          }
        }, true)
        const report = el('div', 'cam-report')
        const list = el('div', 'cam-feed')
        report.append(list)
        wrap.append(report)
        this.camRefs.push({ dev, list, time, count, stage, live, tags, empty, compass, patrolBtn })
      } else {
        const camOwn = el('div', 'cam-owner')
        camOwn.append(t('hv.ownerPrefix'), this.ownerSpan(d.owner), t('hv.cam.radius'))
        wrap.append(camOwn)
        wrap.append(txt('div', 'hv-dim', t('hv.needTrojan')))
      }
      this.devPaneDone(body, wrap, dev, d)
      return
    }
    const info = el('div', 'dev-info')
    const row = (k: string, v: string): void => {
      const r = el('div', 'dev-row')
      r.append(txt('span', 'dev-k', k), txt('span', 'dev-v', v))
      info.append(r)
    }
    row('ID', d.id.toUpperCase())
    row(t('hv.rowType'), KIND_LABEL[d.kind])
    // ШИНА (M5 §16.3, итерация 1.5 — плейтест: bw должен быть виден в табах):
    // backplane свитча — суммарная шина транзита, её делят все трансферы.
    if (d.bp !== undefined) row(t('hv.rowBus'), t('hv.busMbps', { mbps: Math.round(d.bp) }))
    // MEM (M5 §16.1): ёмкость и свободно (резервации cp учтены сервером).
    if (d.mem !== undefined) {
      // MEM (M5 §16.1): занято/ёмкость — как в шапке ls и на деке (плейтест:
      // «4/64» в формате свободно/всего читалось как «почти пусто», хотя
      // door_key 60 МБ уже лежал там)
      row('MEM', t('hv.memUsedCap', { used: d.mem - (d.memFree ?? 0), cap: d.mem }))
    }
    // Данные (§16.9): листинг — только владельцу (сервер не шлёт чужим);
    // рядом кнопки RSYNC → ДЕКА и RM (chaff-игра §19.2).
    if (d.data !== undefined && d.data.length > 0) {
      const dr = el('div', 'dev-row')
      dr.append(txt('span', 'dev-k', t('hv.data')))
      const dv = el('span', 'dev-v')
      for (const it of d.data) {
        const line = el('div', 'dev-data-row')
        line.append(txt('span', 'dev-data-name', this.itemLabel(it)))
        if (it.enc) {
          // §16.4: decrypt на хосте (SRV NPU ×3 — 6 МБ/с; без NPU сервер
          // ответит denied npu «НУЖЕН NPU»)
          const dc = el('button', 'dev-link')
          dc.textContent = '🔓'
          dc.title = t('hv.decryptTitleHost', { name: it.n })
          dc.addEventListener('click', (e) => {
            e.stopPropagation()
            this.sendDecrypt(d.id, it.n)
          })
          line.append(dc)
        }
        const rs = el('button', 'dev-link')
        rs.textContent = t('hv.toDeck')
        rs.addEventListener('click', (e) => {
          e.stopPropagation()
          this.sendData('cp', d.id, it.n, 'deck')
        })
        line.append(rs)
        const rm = el('button', 'dev-link')
        rm.textContent = '🗑 RM'
        rm.addEventListener('click', (e) => {
          e.stopPropagation()
          this.sendData('rm', d.id, it.n, null)
        })
        line.append(rm)
        dv.append(line)
      }
      dr.append(dv)
      info.append(dr)
    }
    // Владелец узла, открытого по связи из SWITCH и т.п.: ник + цвет команды.
    const ownRow = el('div', 'dev-row')
    const ownVal = this.ownerSpan(d.owner)
    ownVal.classList.add('dev-v') // сетка строки как у остальных dev-row
    ownRow.append(txt('span', 'dev-k', t('hv.ownerShort')), ownVal)
    info.append(ownRow)
    // СВЯЗИ — кликабельные чипы (тап и клик, desktop тоже, ГДД §15.7):
    // тап по связи открывает таб устройства. Не-просканированные ссылки
    // остаются тусклым текстом — открыть нечего.
    {
      const r = el('div', 'dev-row')
      r.append(txt('span', 'dev-k', t('hv.links')))
      const v = el('span', 'dev-v dev-links')
      if (d.links.length === 0) v.append(txt('span', 'dev-links-none', '—'))
      for (const l of d.links) {
        if (!this.devices.has(l)) {
          v.append(txt('span', 'dev-links-none', l.toUpperCase()))
          continue
        }
        const chip = el('button', 'dev-link')
        const mbps = d.net?.find((n) => n.id === l)?.mbps
        chip.textContent = mbps !== undefined ? `${l.toUpperCase()} · ${Math.round(mbps)}` : l.toUpperCase()
        chip.title = mbps !== undefined ? t('hv.channelMbps', { mbps: Math.round(mbps) }) : ''
        chip.dataset.link = l // для восстановления фокуса после render()
        chip.addEventListener('click', (e) => {
          e.stopPropagation()
          this.ensureTab(l)
          this.toast(t('hv.tabOpened', { dev: l.toUpperCase() }))
          this.schedule(() => this.render())
        })
        v.append(chip)
      }
      // Клавиатура по линкам (плейтест M4): Tab фокусирует чип (нативно),
      // стрелки ходят между чипами, Enter/Space открывают (нативный клик по
      // button — Space до сюда доходит, т.к. onFocusButton в onKeyDown).
      v.addEventListener('keydown', (e) => {
        const chips = [...v.querySelectorAll<HTMLButtonElement>('button.dev-link')]
        const i = chips.indexOf(document.activeElement as HTMLButtonElement)
        if (i === -1) return
        const step =
          e.key === 'ArrowRight' || e.key === 'ArrowDown'
            ? 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
              ? -1
              : e.key === 'Home'
                ? -i
                : e.key === 'End'
                  ? chips.length - 1 - i
                  : 0
        if (step === 0) return
        e.preventDefault()
        chips[(i + step + chips.length) % chips.length]?.focus()
      })
      r.append(v)
      info.append(r)
    }
    info.append(txt('div', 'hv-dim', t('hv.noControllers')))
    // §15.31 (ревебр owner: «и чё, как тут мне теперь сделать vulnscan,
    // portscan?»): на тапе в табе устройства контент не лезет без дока —
    // ряд кнопок пристыкован к табам (door/cam/generic). ЦЕЛЬ = это
    // устройство (контекст, не глобальный this.target), палитра открывается
    // сразу на уровне его программ.
    this.devPaneDone(body, info, dev, d)
  }

  /** §15.33 (ревебр owner: «надо вертикальный скролл более явно показывать»):
   *  sticky-футер таба = пилюля «⌄ ПРОКРУТИТЬ» над доком (один sticky-блок —
   *  не привязываемся к высоте дока, landscape 2 ряда/44 px vs portrait).
   *  Тап по пилюле скроллит таб вниз; на дне (и когда скролла нет) гаснет. */
  private attachPaneDock(body: HTMLElement, dev: string): void {
    const foot = el('div', 'pane-foot')
    const cue = el('button', 'pane-cue')
    cue.textContent = t('hv.scrollCue')
    cue.addEventListener('click', () => body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' }))
    const update = (): void => {
      cue.classList.toggle('cue-hidden', body.scrollHeight - body.clientHeight - body.scrollTop < 8)
    }
    body.addEventListener('scroll', update, { passive: true })
    foot.append(cue, this.buildRunDock(dev))
    body.append(foot)
    update()
  }

  /** Панель «ПРОЦЕССЫ» (§13.1, ред. 2026-11-17 — бывш. «РАДАР СЕГМЕНТА»):
   *  секция «СОФТ» (что на устройстве запущено и кем — только владельцу,
   *  §9.2 soft), «СЕТЬ» (радар-срез 1 Гц, сервер шлёт только живому хозяину
   *  watcher'а) и журнал событий. На watched-устройстве добавляется к любому
   *  контенту таба — устройство остаётся устройством (дверь управляется,
   *  лента камеры идёт). */
  /** §15.32: открытость watch-секций (dev:key → open) переживает render()
   *  (scan-тик 2 Гц перестраивает таба; открытое держим открытым). */
  private watchSecOpen = new Map<string, boolean>()

  /** §15.32 (ревебр owner: «старое должно помещаться — журналы раскрывать
   *  тапом»): секция СОФТ/СЕТЬ/ЛОГ на тапе — <details>-аккордеон, строка
   *  заголовка тапается; desktop — прежний div. head НЕ вешается на sec
   *  здесь — вызывающий делает sec.append(head, list), summary обязан быть
   *  первым ребёнком details (маркер ▸ только тогда). */
  private watchSection(
    cls: 'watch-radar' | 'watch-log',
    title: string,
    extra: HTMLElement | null,
    key: string,
    dflt: boolean,
  ): { sec: HTMLElement; head: HTMLElement } {
    if (!IS_TOUCH) {
      return {
        sec: el('div', cls),
        head: el('div', cls === 'watch-log' ? 'watch-log-title' : 'watch-radar-head'),
      }
    }
    const det = el('details', `${cls} watch-sec`)
    det.open = this.watchSecOpen.get(key) ?? dflt
    det.addEventListener('toggle', () => {
      this.watchSecOpen.set(key, det.open)
    })
    const head = el('summary', cls === 'watch-log' ? 'watch-log-title' : 'watch-radar-head')
    head.append(txt('span', 'watch-sec-txt', title))
    if (extra !== null) head.append(extra)
    return { sec: det, head }
  }

  private appendWatchPanel(body: HTMLElement, dev: string, d: ScanDevice): void {
    if (d.watched !== true) return
    const wrap = el('div', 'watch-ui')
    const watchOwn = el('div', 'watch-owner')
    watchOwn.append(t('hv.ownerPrefix'), this.ownerSpan(d.owner), t('hv.watcherActiveSuffix'))
    wrap.append(watchOwn)
    // §15.32 (ревебр owner: «надо чтобы старое помещалось на экран — журналы
    // через тап раскрывать»): на тапе секции-«пожиратели» — аккордеоны
    // <details>; состояние пережитий render в watchSecOpen (scan-тик зовёт
    // render, open-атрибут из разметки всё бы раскрыл заново). Desktop —
    // прежние div'ы.
    const mkTitleSpan = (t: string): HTMLElement => txt('span', 'watch-radar-title', t)
    const softW = this.watchSection('watch-radar', t('hv.watch.soft'), null, `${dev}:soft`, true)
    const soft = softW.sec
    const shead = softW.head
    if (!IS_TOUCH) shead.append(mkTitleSpan(t('hv.watch.soft')))
    const slist = el('div', 'watch-radar-list')
    if (d.soft !== undefined && d.soft.length > 0) {
      for (const s of d.soft) {
        const row = el('div', 'watch-radar-row')
        row.append(txt('span', 'radar-prog', s.p.toUpperCase()))
        const own = txt('span', 'radar-host', this.ownerLabel(s.o))
        own.style.color = this.ownerColor(s.o)
        row.append(own)
        slist.append(row)
      }
    } else {
      slist.append(txt('div', 'hv-dim', t('hv.watch.noSoft')))
    }
    soft.append(shead, slist)
    wrap.append(soft)
    const rcount = txt('span', 'watch-radar-count', t('hv.watch.inNet', { n: 0 }))
    const radarW = this.watchSection('watch-radar', t('hv.watch.net'), rcount, `${dev}:net`, false)
    const radar = radarW.sec
    const rhead = radarW.head
    if (!IS_TOUCH) {
      rhead.append(mkTitleSpan(t('hv.watch.net')))
      rhead.append(rcount)
    }
    const rlist = el('div', 'watch-radar-list')
    radar.append(rhead, rlist)
    wrap.append(radar)
    this.radarRefs.push({ dev, list: rlist, count: rcount })
    wrap.append(this.logPanel(d))
    body.append(wrap)
  }

  private buildMenu(): HTMLElement {
    const wrap = el('div', 'hv-menu-wrap')
    wrap.addEventListener('mousedown', () => {
      this.menuOpen = false
      this.schedule(() => this.render())
    })
    const menu = el('div', 'hv-menu')
    menu.addEventListener('mousedown', (e) => e.stopPropagation())
    menu.append(txt('div', 'menu-title', t('hv.menuTitle')))
    const devs = [...this.devices.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
    if (devs.length === 0) {
      menu.append(txt('div', 'hv-dim', t('hv.menuNoData')))
    }
    for (const d of devs) {
      const b = el('button', 'menu-dev')
      b.addEventListener('click', () => {
        this.menuOpen = false
        this.ensureTab(d.id)
        this.schedule(() => this.render())
      })
      b.append(txt('span', 'dev-id', `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`))
      const own = txt('span', 'dev-own', this.ownerLabel(d.owner))
      own.style.color = this.ownerColor(d.owner)
      b.append(own)
      menu.append(b)
    }
    wrap.append(menu)
    return wrap
  }

  // ── точечные обновления ─────────────────────────────────────────────────

  private updateDeckData(): void {
    const last = (a: readonly number[]): number => (a.length > 0 ? a[a.length - 1] : 0)
    for (const r of this.sparkRefs) {
      const samples =
        r.key === 'ram'
          ? this.hist.ram.map((v) => (this.deckRam > 0 ? v / this.deckRam : 0))
          : this.hist[r.key]
      drawSpark(r.canvas, samples)
      r.value.textContent =
        r.key === 'ram' ? `${last(this.hist.ram)}/${this.deckRam}` : `${Math.round(last(this.hist[r.key]) * 100)}%`
    }
    for (const list of this.progLists) this.fillProgs(list)
    // §16.1: MEM деки + инвентарь (точечно, 2 Гц)
    if (this.deckMemLine !== null) {
      this.deckMemLine.textContent = t('hv.memUsedCap', { used: this.deckMemUsed, cap: this.deckMemCap })
    }
    if (this.deckDataBox !== null) {
      this.deckDataBox.replaceChildren()
      if (this.deckData.length === 0) {
        this.deckDataBox.append(txt('div', 'hv-dim', t('hv.deckNoData')))
      }
      for (const it of this.deckData) {
        const row = el('div', 'hv-prog')
        row.append(txt('span', 'prog-name', this.itemLabel(it)))
        if (it.enc) {
          // §16.4: decrypt на деке (NPU ×1, 2 МБ/с) — джоба в списке процессов
          const dc = el('button', 'dev-link')
          dc.textContent = '🔓'
          dc.title = t('hv.decryptTitleDeck', { name: it.n })
          dc.addEventListener('click', () => {
            this.sendDecrypt('deck', it.n)
          })
          row.append(dc)
        }
        const rm = el('button', 'dev-link')
        rm.textContent = '🗑'
        rm.title = `data deck rm ${it.n}`
        rm.addEventListener('click', () => {
          this.sendData('rm', 'deck', it.n, null)
        })
        row.append(rm)
        this.deckDataBox.append(row)
      }
    }
  }

  private fillProgs(list: HTMLElement): void {
    list.replaceChildren()
    // Пустой список — просто пусто: процесс запущенный виден, а заглушка
    // «ПРОЦЕССОВ НЕТ — КНОПКИ/КЛАВИШИ 1–6» только шумела (ревебр owner §15.8;
    // подсказок достаточно — ряд кнопок, футер, палитра).
    for (const p of this.progs) {
      const row = el('div', 'hv-prog')
      const name = `${PROG_LABEL[p.prog] ?? p.prog}${p.dev !== null ? ` → ${p.dev.toUpperCase()}` : ''}`
      row.append(txt('span', 'prog-name', `#${p.id} ${name}`))
      if ((p.prog === 'cp' || p.prog === 'mv' || p.prog === 'decrypt') && p.data !== undefined) {
        // §16.9: остаток МБ и скорость трансфера (decrypt — NPU-доля)
        row.append(
          txt('span', 'prog-eta', t('hv.progTransfer', { data: p.data, left: p.mbLeft ?? '?', mbps: p.mbps ?? '?' })),
        )
      } else {
        row.append(txt('span', 'prog-eta', t('hv.progEta', { s: (p.etaMs / 1000).toFixed(1) })))
      }
      list.append(row)
    }
  }

  private updateDoorStates(): void {
    for (const ref of this.doorRefs) {
      if (ref.kind === 'emp') {
        const cd = this.empCd.get(ref.dev) ?? 0
        ref.status.textContent = cd > 0 ? t('hv.empCooldown', { s: cd }) : t('hv.empReady')
        ref.status.classList.toggle('open', cd <= 0)
        ref.status.classList.toggle('closed', cd > 0)
        if (ref.btn !== null) ref.btn.disabled = cd > 0
        continue
      }
      if (ref.kind === 'drain') {
        const open = this.valveOpen.get(ref.dev) === true
        ref.status.textContent = open ? t('hv.drainOpen') : t('hv.drainClosed')
        ref.status.classList.toggle('open', open)
        ref.status.classList.toggle('closed', !open)
        continue
      }
      if (isTrapKind(ref.kind)) {
        const off = this.trapOff.get(ref.dev) === true
        const ph = this.trapPhases.get(ref.dev) ?? ''
        ref.status.textContent =
          off ? t('hv.trapDisarmed') : ph === 'warn' ? t('hv.trapWarn') : ph === 'strike' || ph === 'hold' ? t('hv.trapStrike') : t('hv.trapArmed')
        ref.status.classList.toggle('open', !off && ph === '')
        ref.status.classList.toggle('closed', off || ph === 'warn' || ph === 'strike')
        continue
      }
      if (ref.kind === 'bridge' && ref.bridge !== undefined) {
        const y = this.bridgeY.get(ref.bridge.id)
        const out = y !== undefined && y > ref.bridge.yIn + 0.05
        ref.status.textContent = out ? t('hv.bridgeOut') : t('hv.bridgeIn')
        ref.status.classList.toggle('open', !out)
        ref.status.classList.toggle('closed', out)
        continue
      }
      const open = this.valveOpen.get(ref.dev) ?? false
      // газ (M4 §14.2) / вода (§14.6.1): та же панель, свои подписи статуса
      ref.status.textContent =
        ref.kind === 'gas'
          ? (open ? t('hv.gasOpen') : t('hv.gasClosed'))
          : ref.kind === 'valve'
            ? (open ? t('hv.waterOn') : t('hv.waterClosed'))
            : ref.kind === 'breaker'
              ? (open ? t('hv.powerOn') : t('hv.powerOff'))
              : open
                ? t('hv.doorOpen')
                : t('hv.doorClosed')
      ref.status.classList.toggle('open', open)
      ref.status.classList.toggle('closed', !open)
      // Обрыв кабеля отрезает и управление (контр-хакинг §6): узел без связей
      // = сеть отсечена, тоггл недоступен.
      const dev = this.devices.get(ref.dev)
      const severed = dev !== undefined && dev.links.length === 0
      if (ref.btn !== null) {
        ref.btn.disabled = severed
        ref.btn.title = severed ? t('hv.netSevered') : ''
      }
      ref.status.classList.toggle('severed', severed)
    }
  }

  /** Точечное обновление лент камер (§13.7): без перестройки DOM. Кадр —
   *  «рапорт»: шапка (uptime ленты, счётчик целей) + профиль каждой цели —
   *  дистанция от объектива, азимут и направление движения вычисляются из
   *  данных кадра + позиции камеры из scan (протокол не расширяется). */
  private updateCamFeeds(): void {
    const now = performance.now()
    for (const ref of this.camRefs) {
      const seen = this.camFeeds.get(ref.dev)
      const cam = this.devices.get(ref.dev)
      // uptime ленты T+мм:сс — от первого кадра (владение могло случиться
      // вне деки; это uptime наблюдения, а не владения — честное число)
      const t0 = this.camFirstFrame.get(ref.dev)
      if (t0 !== undefined) {
        const sec = Math.max(0, Math.floor((now - t0) / 1000))
        ref.time.textContent = `T+${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
      }
      ref.count.textContent = t('hv.targetsCount', { n: seen?.length ?? 0 })
      ref.list.replaceChildren()
      ref.tags.replaceChildren()
      // «СЕКТОР ЧИСТ» — ОДИН стейт поверх кадра (плейтест 2026-11-20: был
      // дубль — оверлей на кадре + заголовок в ленте снизу). До первого
      // кадра оверлей скрыт (звать сектор чистым рано), лента — телеметрия.
      ref.empty.classList.toggle('hidden', seen !== undefined && seen.length === 0)
      if (seen === undefined) {
        ref.list.append(txt('div', 'cam-empty', t('hv.cam.waitingFrame')))
        continue
      }
      if (seen.length === 0) {
        const last = this.camLastContact.get(ref.dev)
        const lastText =
          last !== undefined
            ? t('hv.cam.lastContact', {
                name: last.name.toUpperCase(),
                s: Math.max(1, Math.round((now - last.at) / 1000)),
              })
            : t('hv.cam.noContact')
        ref.list.append(txt('div', 'cam-empty-sub', t('hv.cam.frameWith', { last: lastText })))
        continue
      }
      this.renderCamTags(ref, seen)
      const prev = this.camPrevFrame.get(ref.dev)
      for (const s of seen) {
        ref.list.append(this.buildCamRow(s, cam, prev?.get(s.id)))
      }
    }
    // кадр обработан → он же теперь «предыдущий» для дельт движения
    for (const [dev, seen] of this.camFeeds) {
      const m = new Map<number, CamSeen>()
      for (const s of seen) m.set(s.id, s)
      this.camPrevFrame.set(dev, m)
    }
  }

  /** Теги целей поверх живого кадра (§13.7 ревебр «кадр-герой»): мировые
   *  точки CamSeen проектируются в пиксели canvas по позе camLive.pose() —
   *  та же точка рендера, что ставит camview.apply(), поэтому тег сидит на
   *  фигуре. Вне кадра/позы другой камеры — тег не рисуем (лента внизу всё
   *  равно полная). */
  private renderCamTags(ref: HackView['camRefs'][number], seen: readonly CamSeen[]): void {
    const pose = this.deps.camLive?.pose(ref.dev)
    if (pose === null || pose === undefined) return
    const cy = Math.cos(pose.yaw)
    const sy = Math.sin(pose.yaw)
    for (const s of seen) {
      // центр корпуса игрока = ноги + 0.9 м (та же точка, что в строке-профиле)
      const dx = s.x - pose.x
      const dy = s.y + 0.9 - pose.y
      const dz = s.z - pose.z
      // в пространство камеры: fwd = (sin yaw·cos pitch, sin pitch, cos yaw·cos pitch)
      const cp = Math.cos(pose.pitch)
      const sp = Math.sin(pose.pitch)
      const f = dx * sy * cp + dy * sp + dz * cy * cp
      if (f < 0.3) continue // за спиной объектива
      const right = dx * cy - dz * sy
      const up = -dx * sy * sp + dy * cp - dz * cy * sp
      const tanH = Math.tan(pose.fov / 2)
      const aspect = ref.live.width / ref.live.height
      const u = 0.5 + right / (f * tanH * aspect)
      const v = 0.5 - up / (f * tanH)
      if (u < -0.06 || u > 1.06 || v < -0.1 || v > 1.1) continue
      const tag = el('div', 'cam-tag')
      tag.style.left = `${Math.min(98, Math.max(2, u * 100))}%`
      tag.style.top = `${Math.min(92, Math.max(4, v * 100))}%`
      tag.style.borderColor = s.team === 1 ? '#ff4d5e' : '#ffffff'
      tag.textContent = t('hv.cam.tag', { name: s.name, d: Math.hypot(dx, dy, dz).toFixed(0) })
      ref.tags.append(tag)
    }
  }

  /** Строка-«профиль» цели: имя цветом команды, класс, дистанция до
   *  объектива (3D, как радиус 12 м на сервере), азимут от камеры и сектор
   *  движения (Δ между кадрами; стоит на месте — «·»). */
  private buildCamRow(s: CamSeen, cam: ScanDevice | undefined, prev: CamSeen | undefined): HTMLElement {
    const row = el('div', 'cam-row')
    const name = txt('span', 'cam-name', s.name)
    name.style.color = s.team === 1 ? '#ff4d5e' : '#ffffff'
    row.append(name)
    row.append(txt('span', 'cam-cls', s.cls.toUpperCase()))
    if (cam !== undefined) {
      // центр корпуса игрока = ноги + 0.9 м (та же точка, куда смотрит LOS)
      const dx = s.x - cam.x
      const dy = s.y + 0.9 - cam.y
      const dz = s.z - cam.z
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
      row.append(txt('span', 'cam-metric', t('hv.cam.distM', { d: dist.toFixed(1) })))
      const az = (Math.atan2(dx, -dz) * 180) / Math.PI
      row.append(
        txt('span', 'cam-metric', t('hv.cam.azimuth', { deg: String(Math.round((az + 360) % 360)).padStart(3, '0') })),
      )
    } else {
      row.append(txt('span', 'cam-metric', '—'))
    }
    row.append(txt('span', 'cam-move', this.moveSector(s, prev)))
    return row
  }

  /** Сектор направления движения из Δ двух кадров (2 Гц); север = −Z. */
  private moveSector(s: CamSeen, prev: CamSeen | undefined): string {
    if (prev === undefined) return '·'
    const dx = s.x - prev.x
    const dz = s.z - prev.z
    if (dx * dx + dz * dz < 0.09) return '·' // < 0.3 м между кадрами — стоит
    const a = Math.atan2(dx, -dz) // −π..π, 0 = север
    const i = Math.round(a / (Math.PI / 4))
    return ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'][(i + 8) % 8]
  }

  /** Текст события журнала/радар-строки по ev (§13.1 №1/№2). */
  private evText(ev: string, prog?: string): string {
    switch (ev) {
      case 'install':
        return t('hv.ev.install', { prog: (prog ?? '').toUpperCase() })
      case 'owner':
        return t('hv.ownerShort')
      case 'scanhit':
        return t('hv.ev.scanhit')
      case 'trapfire':
        // §13.1 №5: ловушка сработала и задела тело; prog = kind (§18.8)
        return t('hv.ev.trapfire', { kind: (prog ?? '').toUpperCase() })
      default:
        return t('hv.ev.jackin') // старые записи без ev трактуются как jackin (§13.2)
    }
  }

  /** Имя из журнала: своё — «Я» (журнал — история устройства, свои события
   *  тоже пишутся); ник, а меты ещё нет — детерминированный player_N. */
  private logWhoName(who: number): string {
    if (who === this.myId) return t('hv.ownerMe')
    return displayName(who, this.deps.nameOf(who))
  }

  /** Блок «ЛОГ СОБЫТИЙ» (§13.1 №1): последние сверху; данные — из
   *  scan.devices[].log, обновляются вместе с перестройкой таба на scan. */
  private logPanel(d: ScanDevice): HTMLElement {
    // §15.32: на тапе — аккордеон «ЛОГ СОБЫТИЙ» (свёрнут: журнал это «старое»,
    // на экран должен влезать док+инфо). Счётчик событий — прямо в summary,
    // чтобы по числу было видно есть ли что читать. Desktop — байтово прежний.
    const entries: readonly LogEntry[] = d.log ?? []
    let box: HTMLElement
    if (IS_TOUCH) {
      const cnt = txt('span', 'watch-log-count', String(entries.length))
      const secW = this.watchSection('watch-log', t('hv.watch.log'), cnt, `${d.id}:log`, false)
      box = secW.sec
      box.append(secW.head)
    } else {
      box = el('div', 'watch-log')
      box.append(txt('div', 'watch-log-title', t('hv.watch.log')))
    }
    const list = el('div', 'watch-log-list')
    if (entries.length === 0) {
      list.append(txt('div', 'watch-empty', t('hv.watch.logEmpty')))
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      const row = el('div', 'watch-log-row')
      row.append(txt('span', 'watch-log-tick', `T${e.tick}`))
      row.append(txt('span', 'watch-log-ev', this.evText(e.ev, e.prog)))
      const name = txt('span', 'watch-log-who', this.logWhoName(e.who))
      name.style.color = this.deps.teamOf(e.who) === 1 ? '#ff4d5e' : '#ffffff'
      row.append(name)
      list.append(row)
    }
    box.append(list)
    return box
  }

  /** Точечное обновление радар-срезов (§13.1 №3, 1 Гц): без перестройки DOM.
   *  Пустой срез — осмысленный стейт «СЕГМЕНТ ЧИСТ»; до первого среза —
   *  «ОЖИДАНИЕ СРЕЗА» (сервер шлёт 1 Гц, пауза до секунды). */
  private updateRadar(): void {
    for (const ref of this.radarRefs) {
      const who = this.radarFeeds.get(ref.dev)
      ref.count.textContent = t('hv.watch.inNet', { n: who?.length ?? 0 })
      ref.list.replaceChildren()
      if (who === undefined) {
        ref.list.append(txt('div', 'watch-empty', t('hv.watch.waitingSlice')))
        continue
      }
      if (who.length === 0) {
        ref.list.append(txt('div', 'watch-empty', t('hv.watch.segmentClear')))
        continue
      }
      for (const w of who) {
        const row = el('div', 'watch-radar-row')
        const name = txt('span', 'watch-radar-name', w.name)
        name.style.color = w.team === 1 ? '#ff4d5e' : '#ffffff'
        row.append(name)
        row.append(txt('span', 'watch-radar-cls', w.cls.toUpperCase()))
        row.append(txt('span', 'watch-radar-host', t('hv.watch.host', { host: w.host.toUpperCase() })))
        ref.list.append(row)
      }
    }
  }

  /** Полный rebuild карт — из render() (скан/табы/цели) и по смене ориентации
   *  (§15.29). Старые hi-записи отсоединённых svg сбрасываем здесь. */
  private updateNetmaps(): void {
    this.netmapHi.clear()
    this.netmapZoomParts.clear()
    for (const box of this.netmapBoxes) {
      box.replaceChildren()
      const svg = this.buildNetmapSvg()
      box.append(svg)
      // §18.15: обводки и пунктиры — как радиусы, экранно-константные.
      // Замер — только ПОДКЛЮЧЁННОЙ карты: с отсоединённого svg браузер
      // отдаёт пустые computed-стили
      const parts = this.netmapZoomParts.get(svg)
      if (parts !== undefined) {
        parts.strokes = nmStrokes(svg, true)
        this.applyZoomScale(svg)
      }
    }
  }

  /** Перерисовать содержимое hi-групп без затрагивания svg-каркаса:
   *  viewBox, listeners и pointer capture жестов остаются нетронутыми. */
  private refreshNetmapHi(): void {
    for (const box of this.netmapBoxes) {
      const svg = box.firstElementChild
      if (!(svg instanceof SVGElement)) continue
      const layer = this.netmapHi.get(svg)
      if (layer === undefined || !svg.isConnected) continue
      this.drawNetmapHi(layer.g, layer.pos)
    }
  }

  /** Слой каналов активных операций (плейтест M5): маршрут widest-path из
   *  deck-сообщения 2 Гц поверх обычных связей. Отдельная <g> — чтобы тик
   *  перекладывал только её (§15.26). */
  private drawNetmapHi(gEl: SVGElement, pos: Map<string, { x: number; y: number }>): void {
    gEl.replaceChildren()
    const hiSeen = new Set<string>()
    for (const pr of this.progs) {
      if (pr.path === undefined) continue
      for (let i = 0; i + 1 < pr.path.length; i++) {
        const a = this.devices.get(pr.path[i])
        const b = this.devices.get(pr.path[i + 1])
        if (a === undefined || b === undefined) continue
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
        if (hiSeen.has(key)) continue
        hiSeen.add(key)
        const pa = pos.get(a.id)
        const pb = pos.get(b.id)
        if (pa === undefined || pb === undefined) continue
        const l = svgEl('path')
        l.setAttribute('d', orthoPathD(pa, pb))
        l.setAttribute('fill', 'none')
        l.setAttribute('class', 'svg-link svg-link-hi')
        l.style.strokeWidth = String(Math.round((this.netmapBwWidth(netmapMbps(a, b)) + NETMAP_HI_ADD) * 100) / 100)
        gEl.append(l)
      }
    }
    // §18.15: у активного канала та же экранная толщина на любом зуме. Слой
    // перерисовывается каждые полсекунды — его обводки живут отдельно от
    // strokes карты и заменяются целиком при каждой перерисовке
    const parts = this.netmapZoomParts.get(gEl.ownerSVGElement as SVGElement)
    if (parts === undefined) return
    parts.hiStrokes = nmStrokes(gEl)
    for (const st of parts.hiStrokes) nmApplyStroke(st, this.netmapZoom)
  }

  private netmapBwWidth(mbps: number): number {
    return netmapBwWidth(mbps) * HackView.NETMAP_S
  }

  /** SVG-карта сети: узлы = discovered устройства, цвет = владелец, клик = цель.
   *  Зум (плейтест M3): колесо мыши и pinch-жест — масштаб к точке курсора,
   *  двойной клик — сброс. Состояние общее для карты деки, живёт до деактивации. */
  private netmapZoom = HackView.NETMAP_ZOOM0
  private netmapCenter: { x: number; y: number } = {
    x: HackView.NETMAP_W / 2,
    y: HackView.NETMAP_H / 2,
  }
  /** §15.29: раскрой карты прошрой сборки (landscape-полосы?) — при смене
   *  ориентации базовые зум/центр сбрасываются, 1.5-зум 780-полосы не live. */
  private netmapLand = false
  private pinchDist = 0
  /** §15.26: hi-слой каждой живой карты (svg → группа + позиции узлов) —
   *  deck-тик обновляет только её, не трогая каркас. */
  private netmapHi = new Map<SVGElement, { g: SVGElement; pos: Map<string, { x: number; y: number }> }>()
  /** §18.15: элементы постоянного эконранного размера — при зуме viewBox
   *  кружки и подписи делят размеры на зум (иначе гигантский текст). */
  private netmapZoomParts = new Map<
    SVGElement,
    {
      circles: { el: SVGElement; r: number }[]
      labels: { el: SVGElement; rect: SVGElement; cx: number; cy: number; fs: number; w: number; h: number; slot: number; prio: number; always: boolean; id: string }[]
      nodes: { id: string; cx: number; cy: number }[]
      texts: { el: SVGElement; fs: number }[]
      plates: { el: SVGElement; w: number; h: number }[]
      titles: { x: number; y: number; w: number; h: number }[]
      strokes: NmStroke[]
      hiStrokes: NmStroke[]
    }
  >()
  /** §15.26: structural render отложен на время активного пана/пинча. */
  private netmapRenderHeld = false
  // Пан (плейтест M3): активные указатели + порог drag→click.
  private netmapPointers = new Set<number>()
  private netmapPanLast: { x: number; y: number } | null = null
  private netmapDragged = false
  private netmapSuppressClick = false

  /** §15.26: жест на карте закончен (все указатели отпущены) — досрочиваем
   *  отложенный structural render, если он копился под пальцем. */
  private netmapGestureEnd(): void {
    if (this.netmapRenderHeld && this.netmapPointers.size === 0 && this.pinchDist === 0) {
      this.netmapRenderHeld = false
      this.schedule(() => this.render())
    }
  }

  /** §15.29: базовые размеры карты читаются из dataset текущего svg — они
   *  различаются для landscape-полос и ordinary, а зум-состояние переживает
   *  перестройку (в т.ч. поворот экрана). */
  private netmapSvgDims(svg: SVGElement): { w: number; h: number } {
    return {
      w: Number(svg.dataset.w ?? HackView.NETMAP_W),
      h: Number(svg.dataset.h ?? HackView.NETMAP_H),
    }
  }

  private applyNetmapZoom(svg: SVGElement): void {
    const { w: BW, h: BH } = this.netmapSvgDims(svg)
    const vw = BW / this.netmapZoom
    const vh = BH / this.netmapZoom
    // Мягкий clamp центра: видимая область не уходит за базовый прямоугольник
    // карты — пан/зум не вывозят карту в бесконечность. При zoom < 1 (обзор
    // шире базы) центр фиксируется в центре базы.
    const cx = vw >= BW ? BW / 2 : Math.min(BW - vw / 2, Math.max(vw / 2, this.netmapCenter.x))
    const cy = vh >= BH ? BH / 2 : Math.min(BH - vh / 2, Math.max(vh / 2, this.netmapCenter.y))
    this.netmapCenter.x = cx
    this.netmapCenter.y = cy
    svg.setAttribute('viewBox', `${cx - vw / 2} ${cy - vh / 2} ${vw} ${vh}`)
    this.applyZoomScale(svg)
  }

  /** §18.15: зум не раздувает кружки и подписи — размеры делятся на зум,
   *  на экране они остаются константными (запрос owner 2026-12-20). */
  private applyZoomScale(svg: SVGElement): void {
    const parts = this.netmapZoomParts.get(svg)
    if (parts === undefined) return
    const z = this.netmapZoom
    for (const c of parts.circles) c.el.setAttribute('r', String(c.r / z))
    // толщина обводки и шаг пунктира — в единицах карты; без деления на зум
    // ореолы состояний и кабели толстели при приближении, «легенда на узлах
    // масштабировалась неравномерно» (owner 2026-12-26, §18.15)
    for (const st of parts.strokes) nmApplyStroke(st, z)
    for (const st of parts.hiStrokes) nmApplyStroke(st, z)
    for (const l of parts.labels) {
      const fs = l.fs / z
      const rect = nmLabelRect(l.cx, l.cy, l.w / z, l.h / z, l.slot, HackView.NETMAP_S / z)
      l.rect.setAttribute('x', String(rect.x0))
      l.rect.setAttribute('y', String(rect.y0))
      l.rect.setAttribute('width', String(rect.x1 - rect.x0))
      l.rect.setAttribute('height', String(rect.y1 - rect.y0))
      l.el.setAttribute('x', String((rect.x0 + rect.x1) / 2))
      l.el.setAttribute('y', String(rect.y0 + fs))
      l.el.style.fontSize = `${fs}px`
    }
    for (const t of parts.texts) t.el.setAttribute('font-size', String(t.fs / z))
    // Плашки (заголовки полос): экранно-константный размер, якорь — верхний
    // левый угол полосы (see buildNetmap).
    for (const p of parts.plates) {
      p.el.setAttribute('width', String(p.w / z))
      p.el.setAttribute('height', String(p.h / z))
    }
    // «Кто влез — того и подпись» (решение owner 2026-12-20): подписи по
    // приоритету; перекрывает уже видимую — прячется. При зуме размеры в
    // единицах карты делятся на зум, поэтому при приближении скрытые
    // подписи проявляются сами — пересчёт здесь, на каждом изменении зума.
    // Безусловно видны ТОЛЬКО цель и хост («куда воткнута дека»): захваченные
    // устройства (prio 0) раньше обходили проверку насовсем — на набитых
    // полосах их подписи наезжали друг на друга пачкой (баг owner 2026-12-20
    // «неткарта перегружена»); теперь они делят общий порядок коллизий.
    const shown: NmRect[] = []
    const nodeR = NM_R.outer * NM_K * HackView.NETMAP_S / z
    for (const l of [...parts.labels].sort((a, b) => a.prio - b.prio)) {
      const rect = nmLabelRect(l.cx, l.cy, l.w / z, l.h / z, l.slot, HackView.NETMAP_S / z)
      const blocked =
        shown.some((v) => nmOverlap(rect, v) > 0) ||
        parts.titles.some((ti) => nmOverlap(rect, { x0: ti.x, x1: ti.x + ti.w / z, y0: ti.y, y1: ti.y + ti.h / z }) > 0) ||
        parts.nodes.some((n) => {
          if (n.id === l.id) return false
          const box: NmRect = { x0: n.cx - nodeR, x1: n.cx + nodeR, y0: n.cy - nodeR, y1: n.cy + nodeR }
          return nmOverlap(rect, box) > 0
        })
      const show = l.always || !blocked
      l.el.style.display = show ? '' : 'none'
      l.rect.style.display = show ? '' : 'none'
      if (show) shown.push(rect)
    }
  }

  private netmapZoomAt(svg: SVGElement, clientX: number, clientY: number, factor: number): void {
    // Точка курсора в координатах viewBox должна остаться на месте.
    const rect = svg.getBoundingClientRect()
    const vb = (svg as SVGSVGElement).viewBox.baseVal
    const vx = vb.x + ((clientX - rect.left) / rect.width) * vb.width
    const vy = vb.y + ((clientY - rect.top) / rect.height) * vb.height
    const z = Math.min(5, Math.max(0.6, this.netmapZoom * factor))
    const k = this.netmapZoom / z
    this.netmapCenter.x = vx - (vx - this.netmapCenter.x) * k
    this.netmapCenter.y = vy - (vy - this.netmapCenter.y) * k
    this.netmapZoom = z
    this.applyNetmapZoom(svg)
  }

  private netmapResetZoom(svg: SVGElement): void {
    this.netmapZoom = this.netmapBase() // тап-дабл: к базе ТЕКУЩЕЙ ориентации (§15.29)
    const d = this.netmapSvgDims(svg)
    this.netmapCenter = { x: d.w / 2, y: d.h / 2 }
    this.applyNetmapZoom(svg)
  }

  private attachNetmapZoom(svg: SVGElement): void {
    svg.addEventListener('wheel', (e) => {
      e.preventDefault()
      this.netmapZoomAt(svg, e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15)
    }, { passive: false })
    svg.addEventListener('dblclick', (e) => {
      e.preventDefault()
      this.netmapResetZoom(svg)
    })
    // Пан зажатой ЛКМ / одним пальцем. Слушатели — на window (курсор может
    // выйти за svg посреди drag), снимаются при pointerup или когда svg уже
    // перестроен (карта перерисовывается на каждом обновлении скана).
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      this.netmapSuppressClick = false
      this.netmapPointers.add(e.pointerId)
      if (this.netmapPointers.size > 1) {
        this.netmapPanLast = null // второй палец = pinch, не пан
        return
      }
      this.netmapPanLast = { x: e.clientX, y: e.clientY }
      this.netmapDragged = false
    })
    const onMove = (e: PointerEvent): void => {
      if (!this.netmapPointers.has(e.pointerId) || this.netmapPointers.size > 1 || this.netmapPanLast === null) return
      const dx = e.clientX - this.netmapPanLast.x
      const dy = e.clientY - this.netmapPanLast.y
      // Порог 4 px: меньше — это клик по узлу (выбор цели), не drag.
      if (!this.netmapDragged) {
        if (Math.hypot(dx, dy) < 4) return
        this.netmapDragged = true
        svg.classList.add('netmap-dragging')
      }
      const rect = svg.getBoundingClientRect()
      const vb = (svg as SVGSVGElement).viewBox.baseVal
      this.netmapCenter.x -= (dx * vb.width) / rect.width
      this.netmapCenter.y -= (dy * vb.height) / rect.height
      this.netmapPanLast = { x: e.clientX, y: e.clientY }
      this.applyNetmapZoom(svg)
    }
    const onUp = (e: PointerEvent): void => {
      if (!this.netmapPointers.delete(e.pointerId)) return
      if (this.netmapDragged) {
        // Реальный drag состоялся — гасим следующий за ним click по узлу.
        this.netmapSuppressClick = true
        svg.classList.remove('netmap-dragging')
        // §15.45 (ред.): пан карты док не сворачивает — цель выбрана, серия
        // действий продолжается
      }
      this.netmapDragged = false
      this.netmapPanLast = null
      this.netmapGestureEnd()
    }
    const detach = (): void => {
      window.removeEventListener('pointermove', onMoveGuarded)
      window.removeEventListener('pointerup', onUpGuarded)
      window.removeEventListener('pointercancel', onUpGuarded)
      // svg перестроен посреди жеста — сбрасываем состояние пана, чтобы
      // «залипший» suppressClick не съел следующий клик по узлу.
      this.netmapPointers.clear()
      this.netmapPanLast = null
      this.netmapDragged = false
      this.pinchDist = 0 // §15.26: и пинч — иначе гейт render'а залип бы намертво
      this.netmapGestureEnd()
    }
    const onMoveGuarded = (e: PointerEvent): void => {
      if (!svg.isConnected) {
        detach()
        return
      }
      onMove(e)
    }
    const onUpGuarded = (e: PointerEvent): void => {
      if (!svg.isConnected) {
        detach()
        return
      }
      onUp(e)
    }
    window.addEventListener('pointermove', onMoveGuarded)
    window.addEventListener('pointerup', onUpGuarded)
    window.addEventListener('pointercancel', onUpGuarded)
    // Pinch: масштаб по отношению расстояний между пальцами.
    svg.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        e.preventDefault()
        const [a, b] = [e.touches[0], e.touches[1]]
        this.pinchDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
      }
    }, { passive: false })
    svg.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && this.pinchDist > 0) {
        e.preventDefault()
        const [a, b] = [e.touches[0], e.touches[1]]
        const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
        const cx = (a.clientX + b.clientX) / 2
        const cy = (a.clientY + b.clientY) / 2
        this.netmapZoomAt(svg, cx, cy, dist / this.pinchDist)
        this.pinchDist = dist
      }
    }, { passive: false })
    svg.addEventListener('touchend', (e) => {
      this.pinchDist = 0
      this.netmapGestureEnd()
      // §15.26: с двумя пальцами пан вставал на паузу; вернулся к одному —
      // возобновляем от точки оставшегося, без «мертвого» перемещения.
      if (e.touches.length === 1 && this.netmapPointers.size === 1) {
        const t = e.touches[0]
        this.netmapPanLast = { x: t.clientX, y: t.clientY }
        this.netmapDragged = false
      }
    })
    // §15.26: system-отмена тача (входящий вызов, palm rejection) — pointerup
    // не придёт; без сброса пинч залип бы навсегда заблокировал render.
    svg.addEventListener('touchcancel', () => {
      this.pinchDist = 0
      this.netmapGestureEnd()
    })
    this.applyNetmapZoom(svg)
  }

  /** §15.29: landscape тача — широкая низкая карта, полосы этажей рядом по
   *  горизонтали (на 124px-ленте две горизонтальные полосы превращали сеть в
   *  нечитаемую кашу). Возвращает базовые W/H и признак сайд-полос. */
  private netmapDims(): { w: number; h: number; side: boolean } {
    const land = IS_TOUCH && matchMedia('(orientation: landscape) and (min-width: 600px)').matches
    if (land) return { w: HackView.NETMAP_W_LAND, h: HackView.NETMAP_H_LAND, side: true }
    return { w: HackView.NETMAP_W, h: HackView.NETMAP_H, side: false }
  }

  /** Базовый зум: landscape тача — 1 (вся широкая карта целиком), иначе §15.6. */
  private netmapBase(): number {
    return this.netmapDims().side ? 1 : HackView.NETMAP_ZOOM0
  }

  private buildNetmapSvg(): SVGElement {
    const dim = this.netmapDims()
    const W = dim.w
    const H = dim.h
    const PAD = 40
    const svg = svgEl('svg')
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
    svg.dataset.w = String(W)
    svg.dataset.h = String(H)
    svg.classList.add('netmap-svg')
    // §15.45 (ред., ревебр owner «почему по пустому месту netmap плашка с
    // кнопками не скрывается»): тап по пустому месту карты сворачивает док
    // (ручное «закрыто» до следующего тапа по узлу); цель остаётся в ручке.
    // Клик после реального пана гасится — как и клик по узлу.
    svg.addEventListener('click', (e) => {
      if (!IS_TOUCH) return
      if ((e.target as Element).closest('[data-dev]') !== null) return
      if (this.netmapSuppressClick) {
        this.netmapSuppressClick = false
        return
      }
      if (this.dockOpen) {
        this.dockManual = false
        this.hideRing()
        this.schedule(() => this.render())
      }
    })
    // §15.29: сменилась ориентация/режим карты между перестройками (поворот
    // экрана) — базовые зум и центр не переживают смену раскроя.
    if (this.netmapLand !== dim.side) {
      this.netmapLand = dim.side
      this.netmapZoom = this.netmapBase()
      this.netmapCenter = { x: W / 2, y: H / 2 }
    }
    this.attachNetmapZoom(svg)
    const parts = { circles: [] as { el: SVGElement; r: number }[], labels: [] as { el: SVGElement; rect: SVGElement; cx: number; cy: number; fs: number; w: number; h: number; slot: number; prio: number; always: boolean; id: string }[], nodes: [] as { id: string; cx: number; cy: number }[], texts: [] as { el: SVGElement; fs: number }[], plates: [] as { el: SVGElement; w: number; h: number }[], titles: [] as { x: number; y: number; w: number; h: number }[], strokes: [] as NmStroke[], hiStrokes: [] as NmStroke[] }
    this.netmapZoomParts.set(svg, parts)
    // кружок постоянного экранного размера: r базовый, при зуме r/z
    const circ = (cx: number, cy: number, r: number, cls: string): SVGCircleElement => {
      const c = svgEl('circle') as SVGCircleElement
      c.setAttribute('cx', String(cx))
      c.setAttribute('cy', String(cy))
      c.setAttribute('r', String(r))
      if (cls !== '') c.classList.add(cls)
      parts.circles.push({ el: c, r })
      return c
    }

    const nodes = [...this.devices.values()]
    const S = HackView.NETMAP_S
    // Препятствия для раскладки подписей: кружки узлов, границы полосы и уже
    // поставленные подписи (подписи ставятся по ходу рисования).
    const placed: NmRect[] = []
    // Прямоуголки заголовков полос «ЭN» — препятствия для слотов подписей.
    const titleRects: NmRect[] = []
    // Полупрозрачная тёмная плашка под подпись узла, чтобы текст не перебивал
    // соседние узлы/подписи (плейтест M3).
    const plate = (rect: NmRect): SVGElement => {
      const r = svgEl('rect')
      r.setAttribute('x', String(rect.x0))
      r.setAttribute('y', String(rect.y0))
      r.setAttribute('width', String(rect.x1 - rect.x0))
      r.setAttribute('height', String(rect.y1 - rect.y0))
      r.setAttribute('rx', '2')
      r.classList.add('svg-label-plate')
      svg.append(r)
      return r
    }
    // Подпись без явно заданной плашки — по центру (x, baseline y).
    // С плашкой (узлы) — позицию подбирает nmPlaceLabel: слот, где подпись
    // не наезжает на кружки узлов и соседние подписи.
    const label = (x: number, y: number, text: string, cls: string, plateSpec?: { rect: NmRect; fs: number }): void => {
      if (plateSpec !== undefined) {
        const fs = plateSpec.fs
        const { rect } = plateSpec
        x = (rect.x0 + rect.x1) / 2
        y = rect.y0 + fs
        plate(rect)
      }
      const t = svgEl('text')
      t.setAttribute('x', String(x))
      t.setAttribute('y', String(y))
      t.setAttribute('text-anchor', 'middle')
      // multi-token классы ('a b') через split: у SVG-элементов classList.add
      // с пробелом бросает InvalidCharacterError и убивает всю карту.
      for (const c of cls.split(' ')) if (c !== '') t.classList.add(c)
      // CSS-класс держит базовый 8px; presentation-атрибут его не перебивает,
      // поэтому тач-увеличение (§15.7) — inline-стилем.
      if (S !== 1) t.style.fontSize = `${8 * S}px`
      t.textContent = text
      svg.append(t)
    }
    // Подпись узла с плашкой: слот выбран nmPlaceLabel'ом, геометрия —
    // nmLabelRect; при зуме пересчитывается applyZoomScale (константный
    // экраный размер).
    const nodeLabel = (cx: number, cy: number, text: string, cls: string, fs: number, slot: number, prio: number, always: boolean, id: string, wf = 0.62): void => {
      const w = text.length * fs * wf + 5
      const h = fs + 3
      const rect = nmLabelRect(cx, cy, w, h, slot, S)
      const r = plate(rect)
      const t = svgEl('text')
      t.setAttribute('text-anchor', 'middle')
      for (const c of cls.split(' ')) if (c !== '') t.classList.add(c)
      t.style.fontSize = `${fs}px`
      t.setAttribute('x', String((rect.x0 + rect.x1) / 2))
      t.setAttribute('y', String(rect.y0 + fs))
      t.textContent = text
      svg.append(t)
      parts.labels.push({ el: t, rect: r, cx, cy, fs, w, h, slot, prio, always, id })
      placed.push(rect)
    }

    // Связи — ортогональные трассы (ревью владельца по коопу «кабели…
    // должны сгибаться под прямым углом»; неткарта — та же aesthetics):
    // диагоналей нет — стояк идёт вверх/вниз до средней высоты, поперёк,
    // затем к цели; совпадающие X/Y — прямая.
    const link = (pa: { x: number; y: number }, pb: { x: number; y: number }, cls: string, width?: number): void => {
      const l = svgEl('path')
      l.setAttribute('d', orthoPathD(pa, pb))
      l.setAttribute('fill', 'none')
      // setAttribute, не classList.add: у SVG-элементов classList.add с
      // multi-token строкой ('a b') бросает InvalidCharacterError и рендер
      // карты умирает целиком.
      l.setAttribute('class', cls)
      // через style, не setAttribute: presentation-атрибут перебивается
      // CSS-правилами .svg-link/.svg-riser (плейтест M5: толщины «не работали»)
      if (width !== undefined) l.style.strokeWidth = String(Math.round(width * 100) / 100)
      svg.append(l)
    }

    if (nodes.length === 0) {
      label(W / 2, H / 2, t('hv.netmap.fog'), 'svg-dim')
      return svg
    }

    // Проекция мировые XZ→экран. Multi-floor (M4 §13.3.1, ред. плейтеста:
    // ярусы НЕ должны пересекаться — никакой ISO-накидки поверх плана):
    // каждый ярус получает свою горизонтальную полосу и свой fit по своему
    // bbox — полосы не пересекаются по построению, а стояк между этажами —
    // мост между ними (голубой пунктир). M5-ревизия 1.5 (плейтест): ЯРУСОВ
    // ДВА — порог один y<4 → Э1, остальное Э2. Прежний порог y<11 создавал
    // фантомный «Э3»: настенный клапан v3 (подвес y=14.1 под крышей отсека)
    // уезжал на несуществующий этаж. Одноэтажная сеть = одна полоса.
    // Кооп (§18.2): этажи «Firebird.ai» идут шагом levelStep от levelBase — ярус
    // = этаж; арена: прежние два яруса (порог y<4).
    // Возвращает ИНДЕКС ЭТАЖА (в levelNames, снизу вверх), а не порядковый
    // номер раскрытой полосы: иначе при частичном скане полоса 0-го этажа
    // подписывалась именем нижнего раскрытого (плейтест owner 2026-12-19:
    // «прямая связь на −7» — это был 0-й этаж под чужой подписью).
    const levelOf = (y: number): number =>
      this.levelNames !== null
        ? Math.min(this.levelNames.length - 1, Math.max(0, Math.round((y - this.levelBase) / this.levelStep)))
        : y < 4
          ? 0
          : 1
    // Ярус устройства = этаж по высоте. Сеть ВНЕ контура здания (уличное
    // радио, дека рядом с ним) остаётся на полосе своего этажа в мировых
    // координатах — улица «вокруг» 0-го (решение владельца 2026-12-19: не
    // отдельной полосой), контур здания на полосе — пунктиром (ниже).
    const levelOfDev = (d: { x: number; y: number; z: number }): number => levelOf(d.y)
    // снаружи ли контура: подпись узла помечается «УЛИЦА»
    const isStreet = (d: { x: number; z: number }): boolean => {
      const b = this.building
      // допуск 1,5 м: двери и замки стоят на стенах — чуть за контуром, но не на улице
      const m = 1.5
      return this.levelNames !== null && b !== undefined && b !== null && (d.x < b[0] - m || d.x > b[2] + m || d.z < b[1] - m || d.z > b[3] + m)
    }
    const levels = [...new Set(nodes.map((d) => levelOfDev(d)))].sort((a, b) => a - b)
    const shelfIdx = new Map<number, number>() // levelOf → индекс снизу (0=низ)
    levels.forEach((lv, i) => shelfIdx.set(lv, i))
    // §15.29 side: полосы — ВЕРТИКАЛЬНЫЕ колонки рядом по ширине. Одна
    // широкая полоса на весь canvas, когда ярус один (частичный скан).
    const SIDE_GAP = 18
    const BAND_GAP_V = 16
    const bandW = dim.side ? (W - 16 - SIDE_GAP * (levels.length - 1)) / levels.length : W
    // side: вертикальный extent колонки (bandTop=10..H-8); полосы: прежний расчёт
    const bandH = dim.side ? H - 18 : (H - 20 - 28 - BAND_GAP_V * (levels.length - 1)) / levels.length
    const fits = new Map<number, { k: number; kx: number; ox: number; oz: number; bandTop: number; bandLeft: number }>()
    for (const lv of levels) {
      const s = shelfIdx.get(lv) ?? 0
      let bx0: number, innerTop: number, innerBottom: number, bandTop: number
      if (dim.side) {
        bx0 = 8 + s * (bandW + SIDE_GAP)
        bandTop = 10
        innerTop = 28 // строка «ЭN» сверху колонки
        innerBottom = H - 8
      } else {
        const bandBottom = H - 20 - s * (bandH + BAND_GAP_V)
        bandTop = bandBottom - bandH
        bx0 = 0
        innerTop = bandTop + 18 // строка «ЭN» сверху полосы
        innerBottom = bandBottom - 6
      }
      let lx0 = Number.POSITIVE_INFINITY
      let lx1 = Number.NEGATIVE_INFINITY
      let lz0 = Number.POSITIVE_INFINITY
      let lz1 = Number.NEGATIVE_INFINITY
      for (const d of nodes) {
        if (levelOfDev(d) !== lv) continue
        lx0 = Math.min(lx0, d.x)
        lx1 = Math.max(lx1, d.x)
        lz0 = Math.min(lz0, d.z)
        lz1 = Math.max(lz1, d.z)
      }
      const sx = Math.max(lx1 - lx0, 1)
      const sz = Math.max(lz1 - lz0, 1)
      const usable = dim.side ? bandW - 20 : W - PAD * 2 - 30
      const k = Math.min(usable / sx, (innerBottom - innerTop) / sz)
      // Кооп: полоса широкая и низкая, а сеть — квадрат в плане, поэтому при
      // равномерном fit всё сидит столбиком по центру (плейтест owner
      // 2026-12-19 «перегружена»). X растягиваем до ширины полосы, но не
      // более чем в 2.6× против Z — план остаётся узнаваемым.
      const kx = this.levelNames !== null && !dim.side ? Math.min(usable / sx, k * 2.6) : k
      fits.set(lv, {
        k,
        kx,
        ox: (dim.side ? bx0 + 10 + (bandW - 20 - sx * k) / 2 : PAD + 14 + (W - PAD * 2 - 30 - sx * kx) / 2) - lx0 * kx,
        oz: innerTop + (innerBottom - innerTop - sz * k) / 2 - lz0 * k,
        bandTop,
        bandLeft: bx0,
      })
    }
    const screenFor = (d: ScanDevice): { x: number; y: number } => {
      const f = fits.get(levelOfDev(d))
      if (f === undefined) return { x: W / 2, y: H / 2 }
      return { x: f.ox + d.x * f.kx, y: f.oz + d.z * f.k }
    }

    // Declutter: мировые координаты дают наложения (в m1 cam1/d1 и cam2/d2
    // проектируются в ~16 px друг от друга). Раздвижение пар ближе MIN_DIST
    // до сходимости + кламп ВНУТРИ СВОЕЙ ПОЛОСЫ яруса (плейтест M4: узлы не
    // должны пересекать границы этажей).
    const pos = new Map<string, { x: number; y: number }>()
    for (const d of nodes) pos.set(d.id, screenFor(d))

    // Дека участвует в declutter наравне с устройствами (плейтест M4: иначе
    // жёсткое смещение «40 px влево от хоста» попадает в кучу раздвинутых
    // нод, и маркер «куда подключился» не виден среди узлов). Дека —
    // псевдо-узел DECK_ID: старт рядом с хостом, дальше общая раздвижка.
    const DECK_ID = '__deck'
    const hostDev = this.devices.get(this.host)
    const hostLevel = hostDev !== undefined ? levelOfDev(hostDev) : null
    const hostPos = hostDev !== undefined ? pos.get(hostDev.id) : undefined
    // Кооп: дека больше не отдельный узел — хост помечается подписью «: ДЕКА»
    // и кольцом (решение владельца 2026-12-20). Псевдо-узел с общей раздвижкой
    // остался только на раскладке арены.
    const deckAsNode = this.levelNames === null
    if (deckAsNode && hostPos !== undefined && hostLevel !== null) {
      const hf = fits.get(hostLevel)
      const bandTop = hf?.bandTop ?? 10
      const dirY = bandTop + bandH / 2 - hostPos.y >= 0 ? 1 : -1
      // §15.29 side: дека клампится в СВОЮ колонку, не в общий canvas
      const bxL = (hf?.bandLeft ?? 0) + (dim.side ? 14 : 20)
      const bxR = (hf?.bandLeft ?? 0) + bandW - (dim.side ? 14 : 20)
      const deckX = Math.max(bxL, Math.min(bxR, hostPos.x - 40))
      const deckY = Math.max(
        bandTop + 10,
        Math.min(bandTop + bandH - 6, hostPos.y + dirY * (Math.abs(hostPos.x - deckX) < 12 ? 36 : 18)),
      )
      pos.set(DECK_ID, { x: deckX, y: deckY })
    }

    // Кооп: дека НЕ участвует в раздвижке — иначе поток узлов уносит её от
    // точки входа (баг-репорт owner 2026-12-19: «дека и r-street в разных
    // местах»); её крепим к хосту после того, как узлы встали (ниже). Арена —
    // прежняя схема, декой в общей раздвижке.
    const deckInDeclutter = this.levelNames === null
    const bodies =
      hostPos !== undefined && deckInDeclutter
        ? [...nodes.map((d) => ({ id: d.id, lv: levelOfDev(d) })), { id: DECK_ID, lv: hostLevel as number }]
        : nodes.map((d) => ({ id: d.id, lv: levelOfDev(d) }))
    // MIN_DIST 34 и 24 прохода (M5-ревизия 1.5, плейтест: подпись R1
    // перекрывалась CAM1) + добивка после клампа ниже.
    // Кооп: узлов на полосе много, полоса широкая и низкая → разводим
    // шире (подпись ~55 px) и преимущественно по горизонтали (вертикальный
    // зазор считается с весом VF — узлы идут рядами, а не кучей в центре).
    // Арена: прежние 34 px без анизотропии (раскладка выверена плейтестами).
    const MIN_DIST = (this.levelNames !== null ? 54 : 34) * S
    const VF = this.levelNames !== null ? 1.7 : 1
    const separate = (a: { x: number; y: number }, b: { x: number; y: number }): number => {
      let dx = b.x - a.x
      let dy = (b.y - a.y) * VF
      const d = Math.hypot(dx, dy)
      if (d >= MIN_DIST) return 0
      if (d < 0.01) {
        dx = 0
        dy = 1 // полный сдвиг: два узла в одной точке
      } else {
        dx /= d
        dy /= d
      }
      const push = (MIN_DIST - d) / 2 + 0.5
      a.x -= dx * push
      a.y -= (dy * push) / VF
      b.x += dx * push
      b.y += (dy * push) / VF
      return push
    }
    for (let pass = 0; pass < 24; pass++) {
      let maxPush = 0
      for (let i = 0; i < bodies.length; i++) {
        for (let j = i + 1; j < bodies.length; j++) {
          const a = pos.get(bodies[i].id)
          const b = pos.get(bodies[j].id)
          if (a === undefined || b === undefined) continue
          maxPush = Math.max(maxPush, separate(a, b))
        }
      }
      if (maxPush < 0.5) break
    }
    // Кламп строго внутри своей полосы: узел никогда не покидает этаж.
    // §15.29 side: по X — внутри своей колонки, а не всего canvas.
    for (const b of bodies) {
      const p = pos.get(b.id)
      const f = fits.get(b.lv)
      if (p === undefined || f === undefined) continue
      p.x = dim.side
        ? Math.max(f.bandLeft + 14, Math.min(f.bandLeft + bandW - 14, p.x))
        : Math.max(14, Math.min(W - 14, p.x))
      // ниже строки «ЭN» полосы (baseline bandTop+12): кламп bandTop+10
      // сажал кружки и подписи ПОВЕРХ заголовка (баг owner 2026-12-20).
      p.y = Math.max(f.bandTop + 16, Math.min(f.bandTop + bandH - 6, p.y))
    }
    // Добивка после клампа (M5-ревизия 1.5, плейтест: R1 перекрывалась
    // CAM1 у границы полосы): клампа могла свести раздвинутые узлы обратно,
    // у границы прижимает к стенке, а не к соседу — повторная раздвижка
    // с вертикальным смещением пары.
    for (let pass = 0; pass < 8; pass++) {
      let moved = false
      for (let i = 0; i < bodies.length; i++) {
        for (let j = i + 1; j < bodies.length; j++) {
          const a = pos.get(bodies[i].id)
          const b = pos.get(bodies[j].id)
          if (a === undefined || b === undefined || bodies[i].lv !== bodies[j].lv) continue
          const d = Math.hypot(b.x - a.x, b.y - a.y)
          if (d >= MIN_DIST) continue
          // вертикальная разведёнка: у полосы чаще некуда идти по X
          const dy = (a.y <= b.y ? -1 : 1) * (MIN_DIST - Math.max(d, 2)) / 2
          a.y = Math.max(a.y + dy, 0)
          b.y = Math.max(b.y - dy, 0)
          moved = true
        }
      }
      if (!moved) break
    }
    // и финальный кламп (без повторной раздвижки — хотя бы не за краем)
    for (const b of bodies) {
      const p = pos.get(b.id)
      const f = fits.get(b.lv)
      if (p === undefined || f === undefined) continue
      p.y = Math.max(f.bandTop + 16, Math.min(f.bandTop + bandH - 6, p.y))
    }

    // Полосы этажей: подложка на всю ширину + подпись. Рисуем до связей —
    // фон. Стояк c9 виден поверх полос и читается как «вертикаль сквозь
    // перекрытия».
    for (const lv of levels) {
      const f = fits.get(lv)
      if (f === undefined) continue
      const r = svgEl('rect')
      // §15.29 side: подложка — своя колонка, а не вся ширина
      r.setAttribute('x', String(dim.side ? f.bandLeft : 8))
      r.setAttribute('y', String(f.bandTop))
      r.setAttribute('width', String(dim.side ? bandW : W - 16))
      r.setAttribute('height', String(bandH))
      r.setAttribute('rx', '8')
      r.setAttribute('fill', 'rgba(55,255,155,0.03)')
      r.setAttribute('stroke', 'rgba(55,255,155,0.28)')
      r.setAttribute('stroke-dasharray', '3 5')
      svg.append(r)
      const tx = svgEl('text')
      const txX = dim.side ? f.bandLeft + 10 : 18
      tx.setAttribute('x', String(txX))
      tx.setAttribute('y', String(f.bandTop + 12))
      tx.setAttribute('fill', '#4fae8b')
      tx.setAttribute('font-size', String(Math.round(9 * S)))
      const levelName = this.levelNames !== null ? (this.levelNames[lv] ?? `B${lv + 1}`) : t('hv.netmap.level', { n: lv + 1 })
      // Плашка под заголовком полосы: кружки, прижатые к верху полосы, не
      // перебивают имя этажа (баг owner 2026-12-20 «неткарта перегружена»).
      const tp = svgEl('rect')
      tp.setAttribute('x', String(txX - 3))
      tp.setAttribute('y', String(f.bandTop + 2))
      tp.setAttribute('width', String(levelName.length * 9 * 0.62 + 6))
      tp.setAttribute('height', String(12 * S))
      tp.setAttribute('rx', '2')
      tp.classList.add('svg-label-plate')
      svg.append(tp)
      parts.plates.push({ el: tp, w: levelName.length * 9 * 0.62 + 6, h: 12 * S })
      // Заголовок полосы — препятствие для подписей узлов: слот «над» узла у
      // верхнего края полосы ИНАЧЕ садился на имя этажа (баг owner 2026-12-20).
      const titleRect: NmRect = { x0: txX - 3, y0: f.bandTop + 2, x1: txX - 3 + levelName.length * 9 * 0.62 + 6, y1: f.bandTop + 2 + 12 * S }
      titleRects.push(titleRect)
      parts.titles.push({ x: titleRect.x0, y: titleRect.y0, w: titleRect.x1 - titleRect.x0, h: titleRect.y1 - titleRect.y0 })
      tx.textContent = levelName
      svg.append(tx)
      parts.texts.push({ el: tx, fs: 9 * S })
    }

    // связи (дедуп по паре); координаты — после declutter. Связь между
    // полками (стояк c9 s2→s3) — отдельный голубой пунктир: читается как
    // «сквозь перекрытие», а не как соседство на плане (§13.3.1).
    // M5-ревизия 1.5 (плейтест): ТОЛЩИНА линии = bw канала (§16.3) —
    // магистраль 40 заметно жирнее ветки 10 и радио-пунктира 5.
    const bwWidth = (mbps: number): number => netmapBwWidth(mbps) * S
    const seen = new Set<string>()
    const drawLink = (a: ScanDevice, b: ScanDevice): void => {
      const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
      if (seen.has(key)) return
      seen.add(key)
      const pa = pos.get(a.id)
      const pb = pos.get(b.id)
      if (pa === undefined || pb === undefined) return
      const w = bwWidth(netmapMbps(a, b))
      if (levelOfDev(a) !== levelOfDev(b)) {
        link(pa, pb, 'svg-link svg-riser', w)
        return
      }
      const wireless = a.kind === 'radio' || b.kind === 'radio'
      link(pa, pb, wireless ? 'svg-link svg-wireless' : 'svg-link', w)
    }
    for (const d of nodes) {
      for (const l of d.links) {
        const o = this.devices.get(l)
        if (o !== undefined) drawLink(d, o)
      }
    }

    // Каналы активных операций (плейтест M5: «подсветить путь, по которому
    // идёт операция»): маршрут widest-path из deck-сообщения 2 Гц (прислал
    // сервер, зафиксирован на старте §16.3). Рисуем ПОВЕРХ обычных связей —
    // тот же цвет, ярче и толще; несколько операций — каждая свой слой.
    // Маршрут начинается с точки входа (deck→host не рисуем — это не канал).
    // §15.26: слой живёт отдельно (drawNetmapHi) — deck-тик не rebuild-ит
    // каркас карты и не рвёт жест пальца. Группа на месте прежнего блока —
    // z-порядок прежний: поверх связей, под дека-линком и узлами.
    const hiLayer = svgEl('g')
    svg.append(hiLayer)
    this.drawNetmapHi(hiLayer, pos)
    this.netmapHi.set(svg, { g: hiLayer, pos })

    const nmNodeBoxes = (p: Map<string, { x: number; y: number }>, ns: readonly ScanDevice[], sc: number): NmRect[] =>
      ns.map((n) => {
        const q = p.get(n.id)
        const cx = q?.x ?? 0
        const cy = q?.y ?? 0
        return { x0: cx - NM_R.outer * NM_K * sc, x1: cx + NM_R.outer * NM_K * sc, y0: cy - NM_R.outer * NM_K * sc, y1: cy + NM_R.outer * NM_K * sc }
      })
    const boundsOf = (lv: number): NmRect => {
      const f = fits.get(lv)
      const left = (f?.bandLeft ?? 0) + (dim.side ? 14 : 14)
      return {
        x0: left,
        x1: (f?.bandLeft ?? 0) + bandW - 14,
        y0: (f?.bandTop ?? 0) + 8,
        y1: (f?.bandTop ?? 0) + bandH - 4,
      }
    }

    // Узел деки — только арена (прежняя раскладка M4). В коопе дека — метка
    // на узле-хосте: подпись «: ДЕКА» и кольцо в цикле устройств ниже.
    if (deckAsNode) {
      const deckPos = hostDev !== undefined ? pos.get(DECK_ID) : undefined
      const hostPosFinal = hostDev !== undefined ? pos.get(hostDev.id) : undefined
      const deckBox: NmRect =
        deckPos !== undefined
          ? { x0: deckPos.x - 12, x1: deckPos.x + 12, y0: deckPos.y - 12, y1: deckPos.y + 12 }
          : { x0: 0, x1: 0, y0: 0, y1: 0 }
      if (deckPos !== undefined && hostPosFinal !== undefined && hostDev !== undefined) {
        link(deckPos, hostPosFinal, 'svg-link svg-link-deck')
        const halo = circ(deckPos.x, deckPos.y, 10 * NM_K * S, '')
        halo.setAttribute('fill', 'none')
        halo.setAttribute('stroke', 'rgba(55,255,155,0.45)')
        halo.setAttribute('stroke-width', '1')
        halo.setAttribute('stroke-dasharray', '2 3')
        svg.append(halo)
        svg.append(circ(deckPos.x, deckPos.y, 6 * NM_K * S, 'svg-deck'))
        const deckFs = 9 * S
        const deckText = t('hv.netmap.deckNode', { id: hostDev.id.toUpperCase() })
        const dw = deckText.length * deckFs * 0.68 + 6
        const dh = deckFs + 3
        const below = nmLabelRect(deckPos.x, deckPos.y, dw, dh, NM_SLOT_BELOW, S)
        const nodesBoxes = nmNodeBoxes(pos, nodes, S)
        const deckSlot =
          nmOverlap(below, boundsOf(hostLevel as number)) === 0 && nodesBoxes.every((o) => nmOverlap(below, o) === 0)
            ? NM_SLOT_BELOW
            : nmPlaceLabel(deckPos.x, deckPos.y, dw, dh, [...nodesBoxes, deckBox], boundsOf(hostLevel as number), S).slot
        nodeLabel(deckPos.x, deckPos.y, deckText, 'svg-label-deck', deckFs, deckSlot, 0, true, 'deck', 0.68)
      }
    }

    // устройства

    // устройства; выбранная цель рисуется ПОСЛЕДНЕЙ — её подпись поверх
    // чужих (запрос owner 2026-12-20 «подпись должна выходить на первый план»)
    const order = [...nodes].sort((a, b) => (a.id === this.target ? 1 : 0) - (b.id === this.target ? 1 : 0))
    for (const d of order) {
      const p = pos.get(d.id)
      if (p === undefined) continue
      const cx = p.x
      const cy = p.y
      if (d.id === this.target) {
        svg.append(circ(cx, cy, 4.5 * NM_K * S, 'svg-sel')) // цель — пунктир ВНУТРИ диска узла: не конкурирует с кольцами состояний
      }
      // Статусы M3 (vulned/watched/antivirused) — ОДИН пунктирный ореол на
      // узел (приоритет watched > antivirused > vulned): стек из четырёх
      // концентрических кружков с owned/trap/FW делал плотную полосу
      // нечитаемой (баг owner 2026-12-20 «неткарта перегружена»). Какие
      // именно статусы — в tooltip узла.
      // Ред. 2026-12-26 (owner: «firewall и watcher одним радиусом?
      // watcher + antivirus?»): каждое состояние — СВОЙ радиус, кольца
      // вложены и рисуются все присутствующие — раньше на узле показывался
      // только один ореол и все три были r=10 (различие лишь цветом).
      if (d.vulned === true) svg.append(circ(cx, cy, NM_R.vulned * NM_K * S, 'svg-vulned'))
      if (d.watched === true) svg.append(circ(cx, cy, NM_R.watched * NM_K * S, 'svg-watched'))
      if (d.antivirused === true) svg.append(circ(cx, cy, NM_R.antivirused * NM_K * S, 'svg-antivirused'))
      // §18.8: фаза ловушки: warn — янтарное пунктирное кольцо, удар — красное.
      const tph = this.trapPhases.get(d.id)
      if (tph === 'warn' || tph === 'strike' || tph === 'hold') {
        const tr = circ(cx, cy, NM_R.outer * NM_K * S, tph === 'warn' ? 'svg-trap-warn' : 'svg-trap-strike')
        svg.append(tr)
      }
      // Firewall на устройстве (§13.5): пунктирный ореол (бейдж «FW» над
      // узлом убран 2026-12-26 — owner: «бессмысленна, убери») —
      // цвет по firewalledBy (свой/союзный голубой, чужой маджента), чей —
      // в tooltip. Рёбра за чужим фильтром не рисуются: устройства за ним
      // выпадают из скана (сегмент визуально отсечён).
      if (d.firewalled === true) {
        const by = d.firewalledBy ?? 0
        const fw = circ(cx, cy, NM_R.firewalled * NM_K * S, 'svg-firewalled')
        fw.setAttribute('stroke', this.fwColor(by))
        svg.append(fw)
      }
      // (Antivirus — в общем ореоле статусов выше, §13.6: чей — не важно.)
      // Захваченное устройство: жирное кольцо цвета команды владельца —
      // «это уже моё/ихнее» видно с первого взгляда (плейтест M2).
      if (d.owner !== null) {
        const own = circ(cx, cy, NM_R.owned * NM_K * S, 'svg-owned')
        own.setAttribute('stroke', this.ownerColor(d.owner))
        own.setAttribute('stroke-width', String((d.owner === this.myId ? 3 : 2) * S))
        own.setAttribute('fill', 'none')
        svg.append(own)
      }
      const c = circ(cx, cy, 7 * NM_K * S, 'svg-node')
      c.setAttribute('fill', this.ownerColor(d.owner))
      c.addEventListener('click', () => {
        // После реального drag (≥4 px) клик по узлу гасится — это был пан.
        if (this.netmapSuppressClick) {
          this.netmapSuppressClick = false
          return
        }
        // §15.45 (ред.): тап по узлу выбирает цель и держит док открытым;
        // повторный тап по ТОМУ ЖЕ узлу при ОТКРЫТОМ доке снимает цель и
        // сворачивает его. При свёрнутом доке (закрыт пустым местом карты
        // или палитрой) тап по любому узлу, в т.ч. той же цели, — открывает
        if (IS_TOUCH && this.target === d.id && this.dockOpen) {
          this.target = null
          this.dockManual = null
          this.hideRing()
          this.schedule(() => this.render())
          return
        }
        this.target = d.id
        if (IS_TOUCH && this.ringMenuOn) {
          this.dockManual = null
          // owner 2026-12-29: карта смещается, чтобы узел был в центре,
          // и вокруг него — кольцо программ (перевешивается в render)
          this.netmapCenter = { x: cx, y: cy }
          this.hideRing()
          this.ringOpen = true
        }
        this.schedule(() => this.render())
      })
      c.dataset.dev = d.id // для анимации отказа (netmapDeny)
      svg.append(c)
      const title = svgEl('title')
      let tip = `${d.id.toUpperCase()} ${KIND_LABEL[d.kind]}`
      if (d.watched === true) tip += ' · WATCHER'
      if (d.antivirused === true) tip += ' · ANTIVIRUS'
      if (d.vulned === true) tip += ' · EXPLOIT'
      if (d.firewalled === true) tip += ` · FIREWALL: ${this.fwLabel(d.firewalledBy ?? 0)}`
      title.textContent = tip
      c.append(title)
      // Хост (куда воткнута дека) — белое кольцо и подпись «: ДЕКА»: отдельного
      // узла нет, поэтому метка не уплывает от точки входа (запрос owner
      // 2026-12-20 «после portscan всё развалилось»).
      const isHost = this.levelNames !== null && d.id === this.host
      if (isHost) {
        svg.append(circ(cx, cy, 9 * NM_K * S, 'svg-host'))
      }
      const fs = 8 * S
      const text =
        (isHost ? `${d.id.toUpperCase()}${t('hv.netmap.deckSuffix')}` : d.id.toUpperCase()) +
        (isStreet(d) ? ` · ${t('hv.netmap.streetTag')}` : '')
      const w = text.length * fs * 0.62 + 5
      const { slot } = nmPlaceLabel(cx, cy, w, fs + 3, [...nmNodeBoxes(pos, nodes, S), ...placed, ...titleRects], boundsOf(levelOfDev(d)), S)
      // приоритет подписи: 0 — всегда видна (хост/цель), 1 — магистраль
      // (terminal/switch/radio), 2 — остальное прячется при перекрывании
      // Приоритет подписи (§18.15): 0 — хост/цель/своё устройство (всегда
      // видна); 1 — магистраль И ловушки (owner 2026-12-20 «где блять
      // ловушки»: подписи ловушек с приоритетом 2 скрывались первыми на
      // набитых полосах); 2 — остальное (двери/камеры прячутся при тесноте).
      const isTrap = isTrapKind(d.kind)
      const prio =isHost || d.id === this.target || d.owner !== null ? 0 : d.kind === 'terminal' || d.kind === 'switch' || d.kind === 'radio' || isTrap ? 1 : 2
      // Безусловная видимость подписи — только цели и хосту; захваченные
      // устройства (prio 0) проходят общий контроль коллизий (§18.15).
      nodeLabel(cx, cy, text, isHost ? 'svg-label svg-label-host' : 'svg-label', fs, slot, prio, d.id === this.target || isHost, d.id)
    }
    for (const d of nodes) {
      const q = pos.get(d.id)
      if (q !== undefined) parts.nodes.push({ id: d.id, cx: q.x, cy: q.y })
    }
    this.applyZoomScale(svg)
    return svg
  }
}
