// DOM-overlay HUD (no Babylon GUI): join screen, vitals, topbar, killfeed,
// crosshair, respawn overlay, match-end overlay, minimap shell, debug corner.
// Cyberpunk terminal look: monospace, dark panels, cyan/magenta accents.

import { CLASSES } from './classes'
import type { AuthState } from './auth'
import { gameMode } from './net'
import type { Cls, Difficulty, GameMode, NetStats, RoomPrefs, ServerMessage, SnapPlayer } from './net'
import { DIFFICULTIES } from './net'
import { IS_TOUCH, IS_IOS_PLATFORM, IS_MOBILE_PLATFORM, isStandalonePWA } from './mobile'
import { applyDom, getLang, setLang, t, type MsgKey } from './i18n'
import { BIND_ACTIONS, bindLabel, resetBinds, setBind, type BindAction } from './keybinds'
import { uiEvent } from './analytics'
import QRCode from 'qrcode'

const TEAM_END_LABEL = ['WHITEHAT', 'BLACKHAT'] as const // team 0 = WhiteHat (белая, §2)
/** Лор извлечения (итерация 7, формулировка владельца): ЧТО мы вынесли. */
export const EXTRACT_LORE = t('hud.extractLore')

/** beforeinstallprompt (Android Chrome, §15.37): до нативного типа DOM его нет. */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

/** Печать протокола extract-победы (ревизия 2, плейтест «проще — печать
 *  протокола»): строки телетайпом, слева, без перспектив. Лор прежний.
 *  Ревизия 3 (плейтест 2026-11-26 «в титрах ОЧЕНЬ КРИВО текст без переносов
 *  и отступов после знаков препинания»): строки рендерятся block'ами (§ CSS),
 *  поэтому в источнике одна строка = одна строка экрана; разделитель вместо
 *  «====» — пустая строка с классом cl-hr (CSS-линия во всю ширину листа,
 *  символьная полоска не попадала в ширину и лезла в заголовок). */
const CRAWL_LINES: readonly { text: string; cls?: string }[] = [
  { text: t('crawl.1'), cls: 'cl-head' },
  { text: t('crawl.2'), cls: 'cl-head' },
  { text: '', cls: 'cl-hr' },
  { text: t('crawl.4'), cls: 'cl-title' },
  { text: t('crawl.5') },
  { text: '' },
  { text: t('crawl.6') },
  { text: t('crawl.7') },
  { text: t('crawl.8') },
  { text: '' },
  { text: t('crawl.9') },
  { text: t('crawl.10') },
  { text: '' },
  { text: t('crawl.11') },
  { text: t('crawl.12') },
  { text: t('crawl.13') },
  { text: t('crawl.14'), cls: 'cl-dim' },
  { text: '' },
  { text: t('crawl.15') },
  { text: t('crawl.16') },
  { text: '' },
  { text: t('crawl.17'), cls: 'cl-head' },
]
const KILLFEED_ROWS = 5
const KILLFEED_FADE_MS = 4000
const END_RESTART_MS = 30000

/** Текст приглашения (§15.5): три лозунга владельца — каркас текста
 *  (заголовок → разворот → финал), между ними — только реальные механики.
 *  Один «скопировать» даёт готовое сообщение для мессенджера. */
// Логические абзацы по одной строке: перенос по ширине — дело композитора
// картинки (wrapWords) и мессенджера при вставке, а не источника (плейтест
// invite 2026-11-20 «текст слева некрасивый, расставь переносы»).
function inviteText(url: string): string {
  return [
    t('hud.invite.title'),
    '',
    t('hud.invite.mode'),
    '',
    t('hud.invite.hacker'),
    t('hud.invite.deck'),
    '',
    t('hud.invite.kill'),
    '',
    t('hud.invite.classes'),
    t('hud.invite.life'),
    '',
    t('hud.invite.noinstall'),
    `▸ ${url}`,
  ].join('\n')
}

/** Web Share Level 2 умеет отправлять файлы (QR-картинку) вместе с текстом —
 *  на практике это touch-устройства; на десктопе шит бесполезен, там буфер. */
function canShareFiles(): boolean {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false
  const probe = new File([''], 'probe.png', { type: 'image/png' })
  try {
    return navigator.canShare({ files: [probe] })
  } catch {
    return false
  }
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error('hud: canvas toBlob failed'))
      else resolve(blob)
    }, 'image/png')
  })
}

/** Дождаться декодирования img (§15.38: перед window.print() — иначе в PDF
 *  пустые прямоугольники). dataURL декодируется мгновенно, но decode()
 *  гарантирует; отсутствие API (старые браузеры) — просто резолвимся. */
function waitImg(img: HTMLImageElement): Promise<void> {
  if (img.complete) return Promise.resolve()
  if (typeof img.decode !== 'function') return Promise.resolve()
  return img.decode().catch(() => undefined)
}

/** Скрин для печати — чёрно-белая инверсия + аншарп (§15.38, ревебр owner:
 *  «то что белым должно быть чёрным… и сильно больше шарп»): игра тёмная —
 *  на белой бумаге она была бы чёрным пятном, поэтому люма (BT.601)
 *  инвертируется: тёмный фон → белая бумага, светлые линии → чёрные линии.
 *  Шарп — 3×3-свёртка с k=2 (центр 9, соседи −2), один проход по моно-каналу.
 *  Пиксельный цикл, а не ctx.filter — Safari долго не поддерживал canvas
 *  filter, зато dataURL честно обработан в любом браузере. */
function toPrintShot(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement('canvas')
  out.width = src.width
  out.height = src.height
  const ctx = out.getContext('2d')
  if (ctx === null) return src
  ctx.drawImage(src, 0, 0)
  const data = ctx.getImageData(0, 0, out.width, out.height)
  const px = data.data
  const w = out.width
  const h = out.height
  // люма + инверсия в моно-канал: тёмное становится светлым
  const mono = new Float32Array(w * h)
  for (let i = 0, p = 0; i < mono.length; i++, p += 4) {
    mono[i] = 255 - (0.299 * px[p]! + 0.587 * px[p + 1]! + 0.114 * px[p + 2]!)
  }
  // аншарп: s = (1+4k)·x − k·(соседи), k=2 → маска [0,−2,0;−2,9,−2;0,−2,0]
  const K = 2
  const sharp = new Float32Array(mono.length)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const l = x > 0 ? mono[i - 1]! : mono[i]!
      const r = x < w - 1 ? mono[i + 1]! : mono[i]!
      const u = y > 0 ? mono[i - w]! : mono[i]!
      const d = y < h - 1 ? mono[i + w]! : mono[i]!
      const v = (1 + 4 * K) * mono[i]! - K * (l + r + u + d)
      sharp[i] = v < 0 ? 0 : v > 255 ? 255 : v
    }
  }
  for (let i = 0, p = 0; i < sharp.length; i++, p += 4) {
    const v = Math.round(sharp[i]!)
    px[p] = v
    px[p + 1] = v
    px[p + 2] = v
    px[p + 3] = 255
  }
  ctx.putImageData(data, 0, 0)
  return out
}

function selectInviteUrl(el: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(el)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

/** Живой netmap-SVG → канвас: сериализуем клон с инжектом минимального
 *  стиля (в DOM текст узлов красится CSS-классами, которых в файле нет).
 *  Не получилось (шрифт/сериализация) — вернём null, заставка соберётся
 *  с процедурной картой. */
async function svgToCanvas(svg: SVGSVGElement): Promise<HTMLCanvasElement | null> {
  try {
    const clone = svg.cloneNode(true) as SVGSVGElement
    const vb = svg.viewBox.baseVal
    const W = vb.width || 480
    const H = vb.height || 360
    clone.setAttribute('width', String(W))
    clone.setAttribute('height', String(H))
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    const st = document.createElementNS('http://www.w3.org/2000/svg', 'style')
    st.textContent =
      'text{font-family:ui-monospace,Menlo,monospace}.svg-label-plate{fill:rgba(0,24,12,0.7)}'
    clone.prepend(st)
    const url =
      'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone))
    const img = new Image()
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('hud: svg raster failed'))
      img.src = url
    })
    const c = document.createElement('canvas')
    c.width = W
    c.height = H
    const ctx = c.getContext('2d')
    if (ctx === null) return null
    ctx.fillStyle = '#041008'
    ctx.fillRect(0, 0, W, H)
    ctx.drawImage(img, 0, 0)
    return c
  } catch {
    return null
  }
}

/** Процедурная «карта сети»: тёмный фон, сетка, цепочка узлов в цветах
 *  владельцев. Масштаб узлов/сетки привязан к размеру холста — на большой
 *  заставке узлы крупные, а не точечки. Fallback, когда дека ещё ни разу
 *  не открывалась и живого netmap-SVG не существует (join-экран). */
function proceduralNetmap(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')
  if (ctx === null) throw new Error('hud: 2d context unavailable')
  ctx.fillStyle = '#041008'
  ctx.fillRect(0, 0, w, h)
  const grid = Math.max(40, Math.round(w / 20))
  ctx.strokeStyle = 'rgba(55, 255, 155, 0.08)'
  for (let x = 0; x < w; x += grid) {
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, h)
    ctx.stroke()
  }
  for (let y = 0; y < h; y += grid) {
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(w, y)
    ctx.stroke()
  }
  const colors = ['#37ff9b', '#f2f2f2', '#37d6ff']
  let seed = 42
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const count = Math.max(10, Math.round((w * h) / 40000))
  const radius = Math.max(9, Math.round(w / 70))
  const pts = Array.from({ length: count }, () => ({
    x: radius * 3 + rnd() * (w - radius * 6),
    y: radius * 2 + rnd() * (h - radius * 4),
  }))
  ctx.strokeStyle = 'rgba(55, 255, 155, 0.45)'
  ctx.lineWidth = Math.max(2, radius / 4)
  for (let i = 1; i < pts.length; i++) {
    ctx.beginPath()
    ctx.moveTo(pts[i - 1].x, pts[i - 1].y)
    ctx.lineTo(pts[i].x, pts[i].y)
    ctx.stroke()
  }
  pts.forEach((p, i) => {
    ctx.fillStyle = colors[i % colors.length]
    ctx.beginPath()
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = 'rgba(55, 255, 155, 0.8)'
    ctx.lineWidth = 2
    ctx.stroke()
  })
  ctx.lineWidth = 1
  return c
}

function drawCover(ctx: CanvasRenderingContext2D, img: CanvasImageSource, w: number, h: number): void {
  const iw = 'width' in img ? Number(img.width) : 0
  const ih = 'height' in img ? Number(img.height) : 0
  if (iw <= 0 || ih <= 0) return
  const s = Math.max(w / iw, h / ih)
  ctx.drawImage(img, (w - iw * s) / 2, (h - ih * s) / 2, iw * s, ih * s)
}

const INVITE_GREEN = '#00ff9c'
const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace'

/** Заставка приглашения (генерится один раз, §15.5): крупный процедурный
 *  нетмап на весь холст как задник, поверх — скриншот meatview (если есть)
 *  и вставка hackview в рамке, титул и лозунг по центру. Ничего не дублируем:
 *  если скриншота нет — задник остаётся единственным фоном. */
function composeSplash(
  meat: HTMLCanvasElement | null,
  hack: HTMLCanvasElement | null,
  url: string,
): HTMLCanvasElement {
  const W = 960
  const H = 540
  const c = document.createElement('canvas')
  c.width = W
  c.height = H
  const ctx = c.getContext('2d')
  if (ctx === null) throw new Error('hud: 2d context unavailable')
  // Задник — процедурный нетмап на весь холст (узлы крупные, см. выше)
  drawCover(ctx, proceduralNetmap(W, H), W, H)
  // Скриншот meatview поверх — с затемнением, чтобы задник проступал
  if (meat !== null) {
    ctx.globalAlpha = 0.85
    drawCover(ctx, meat, W, H)
    ctx.globalAlpha = 1
  }
  // Вставка hackview (живой netmap) в рамке, справа снизу — сверху место
  // под титульный блок
  if (hack !== null) {
    const pw = Math.round(W * 0.38)
    const ph = Math.round((hack.height * pw) / hack.width)
    const px = W - pw - 28
    const py = H - ph - 28
    ctx.save()
    ctx.strokeStyle = 'rgba(55, 255, 155, 0.6)'
    ctx.lineWidth = 2
    ctx.shadowColor = 'rgba(55, 255, 155, 0.4)'
    ctx.shadowBlur = 12
    ctx.strokeRect(px - 1, py - 1, pw + 2, ph + 2)
    ctx.restore()
    ctx.drawImage(hack, 0, 0, hack.width, hack.height, px, py, pw, ph)
  }
  ctx.fillStyle = 'rgba(2, 10, 6, 0.45)'
  ctx.fillRect(0, 0, W, H)
  // Титульный блок — сверху, а не по центру
  ctx.textAlign = 'center'
  ctx.shadowColor = 'rgba(55, 255, 155, 0.8)'
  ctx.shadowBlur = 28
  ctx.fillStyle = INVITE_GREEN
  ctx.font = `bold 72px ${MONO_FONT}`
  ctx.fillText('HACKSTRIKE', W / 2, 118)
  ctx.font = `bold 24px ${MONO_FONT}`
  ctx.fillText(t('hud.splash.tagline'), W / 2, 172)
  ctx.shadowBlur = 0
  ctx.fillStyle = 'rgba(190, 255, 225, 0.9)'
  ctx.font = `bold 18px ${MONO_FONT}`
  ctx.fillText(url, W / 2, 214)
  return c
}

/** Десктопная версия: заставка + текст приглашения зелёным одной картинкой.
 *  Telegram Desktop при вставке берёт из буфера что-то одно, поэтому текст
 *  запекаем в саму картинку. */
/** Перенос по пробелам (никаких «ост-авляет»): режет длинный абзац на строки
 *  ≤ max символов; последняя строка абзаца не должна быть обрывком — если на
 *  неё остаётся мало места, последний пул слов переезжает вниз целиком, и
 *  последние две строки выравниваются по равной длине. */
function wrapWords(text: string, max: number): string[] {
  const words = text.split(' ')
  const lines: string[] = []
  let line = ''
  for (const w of words) {
    if (line === '') line = w
    else if (line.length + 1 + w.length <= max) line += ' ' + w
    else {
      lines.push(line)
      line = w
    }
  }
  if (line !== '') lines.push(line)
  // баланс последней строки: 20-символьный хвост после 60-символьной строки
  // выглядит обрубком — отдаём ему последнее слово (или два), если влезает
  if (lines.length >= 2) {
    const last = lines[lines.length - 1]
    const prev = lines[lines.length - 2]
    const prevWords = prev.split(' ')
    if (prevWords.length >= 2 && prev.length > last.length + 12) {
      const moved = prevWords[prevWords.length - 1]
      if (last.length + 1 + moved.length <= max) {
        lines[lines.length - 2] = prevWords.slice(0, -1).join(' ')
        lines[lines.length - 1] = moved + ' ' + last
      }
    }
  }
  return lines
}

function composeSplashText(splash: HTMLCanvasElement, url: string): HTMLCanvasElement {
  const wrap = 56
  const lines: string[] = []
  for (const raw of inviteText(url).split('\n')) {
    if (raw === '') lines.push(' ')
    else lines.push(...wrapWords(raw, wrap))
  }
  const W = 1000
  const pad = 32
  const lh = 30
  const top = Math.round((splash.height * W) / splash.width)
  const c = document.createElement('canvas')
  c.width = W
  c.height = top + pad + lines.length * lh + pad
  const ctx = c.getContext('2d')
  if (ctx === null) throw new Error('hud: 2d context unavailable')
  ctx.fillStyle = '#041008'
  ctx.fillRect(0, 0, W, c.height)
  ctx.drawImage(splash, 0, 0, W, top)
  ctx.font = `bold 19px ${MONO_FONT}`
  ctx.fillStyle = INVITE_GREEN
  ctx.textAlign = 'center'
  lines.forEach((line, i) => ctx.fillText(line, W / 2, top + pad + lh * (i + 1) - 8))
  return c
}

/** Подписи действий в строках клавиш (§15.53). */
const DIFF_LABEL_KEYS: Record<Difficulty, MsgKey> = { easy: 'set.diffEasy', normal: 'set.diffNormal', hard: 'set.diffHard' }

const BIND_LABEL_KEYS: Record<BindAction, MsgKey> = {
  fwd: 'set.bind.fwd',
  back: 'set.bind.back',
  left: 'set.bind.left',
  right: 'set.bind.right',
  interact: 'set.bind.interact',
  cybermap: 'set.bind.cybermap',
  cams: 'set.bind.cams',
  menu: 'set.bind.menu',
}

function byId<T extends HTMLElement>(id: string): T {
  const e = document.getElementById(id)
  if (e === null) throw new Error(`hud: missing #${id}`)
  return e as T
}

function buildCards(container: HTMLElement, initial: Cls, onPick: (cls: Cls) => void): void {
  CLASSES.forEach((def, i) => {
    const card = document.createElement('div')
    card.className = 'card' + (def.key === initial ? ' selected' : '')
    card.dataset.cls = def.key // предвыбор на death-оверлее (§15.5)
    // Хоткей выбора (десктоп): цифра 1..4 в углу, клик обрабатывает keydown
    const key = document.createElement('div')
    key.className = 'card-key'
    key.textContent = String(i + 1)
    const name = document.createElement('div')
    name.className = 'card-name'
    name.textContent = def.label
    const weapon = document.createElement('div')
    weapon.className = 'card-weapon'
    weapon.textContent = def.weapon
    const stats = document.createElement('div')
    stats.className = 'card-stats'
    for (const s of [
      `HP ${def.hp}`,
      t('hud.card.speed', { v: def.speed.toFixed(1) }),
      t('hud.card.damage', { v: def.damage }),
      def.rate,
    ]) {
      const span = document.createElement('span')
      span.textContent = s
      stats.append(span)
    }
    const note = document.createElement('div')
    note.className = 'card-note'
    note.textContent = def.note
    card.append(key, name, weapon, stats, note)
    card.addEventListener('click', () => {
      container.querySelectorAll('.card').forEach((c) => c.classList.remove('selected'))
      card.classList.add('selected')
      onPick(def.key)
    })
    container.append(card)
  })
}

export class Hud {
  onJoin: (name: string, cls: Cls, team: number) => void = () => {}
  onRespawn: (cls: Cls) => void = () => {}
  /** Меню паузы (§15.5): «вернуться в бой» — клик по кнопке или фону окна. */
  onResume: () => void = () => {}
  /** Пользовательский масштаб чувствительности взгляда (§15.5); main вешает
   *  на controls.sensScale. Вызывается при инициализации и на каждый input. */
  onSensScale: (k: number) => void = () => {}
  /** Вход через Google (§15.52): OAuth-поток на сервере, HUD только кнопки. */
  onGoogleLogin: () => void = () => {}
  onGoogleLogout: () => void = () => {}
  /** §15.53: назначение клавиш изменилось — main пересаживает controls.setBinds. */
  onBindsChange: () => void = () => {}
  /** §15.53: игрок сменил «Поведение» в настройках — main шлёт cfg (на всю комнату). */
  onRoomPrefs: (prefs: RoomPrefs) => void = () => {}
  /** §15.53: мой ответ на чужое голосование (1 = за, 0 = против) — main шлёт vote. */
  onVotePick: (pick: 0 | 1) => void = () => {}

  /** Значение комнаты (истина сервера) — к нему возвращаем контролы, если голосование провалилось. */
  private roomFF = true
  private roomDiff: Difficulty = 'normal'
  private voteLeft = 0
  private voteTimer: ReturnType<typeof setInterval> | null = null
  /** Действие, ждущее нажатия клавиши (null — записи нет). */
  private bindCapture: BindAction | null = null
  private diffSel: Difficulty = 'normal'
  private joinCls: Cls = 'assault'
  /** Последнее состояние входа с сервера; null — ещё не спросили / старый сервер. */
  private authState: AuthState | null = null
  /** Меню паузы: карточки классов залочены — живой класс не меняется. */
  private joinCardsLocked = false
  private crawlTimer = 0
  private joinTeam = -1 // -1 = авто-баланс; выбор хранится в localStorage
  private deathCls: Cls = 'assault'
  private mapReady = false
  /** Экран загрузки жив до первого «карта построена» (§15.5). */
  private loadVisible = true
  // Invite-заставка (§15.5): собирается один раз при первом открытии модалки
  private splash: HTMLCanvasElement | null = null
  private splashText: HTMLCanvasElement | null = null
  private splashPromise: Promise<void> | null = null
  private respawnAtMs = 0
  private deathActive = false
  private deathReady = false
  private endActive = false
  private endUntilMs = 0
  private onEndDone: (() => void) | null = null
  /** Нативный Android-промис установки (beforeinstallprompt, §15.37).
   *  iOS событие не шлёт — там только ручные шаги со скриншотами. */
  private deferredInstall: InstallPromptEvent | null = null
  /** Карусель лайтбокса §15.37: слайды = шаги видимой платформенной секции. */
  private pwaSlides: HTMLImageElement[] = []
  private pwaSlideIdx = 0

  private readonly el = {
    join: byId('joinScreen'),
    name: byId<HTMLInputElement>('nameInput'),
    langPicker: byId('langPicker'),
    langBtn: byId<HTMLButtonElement>('langBtn'),
    langMenu: byId('langMenu'),
    langCurrent: byId('langCurrent'),
    auth: byId('joinAuth'),
    authGoogle: byId<HTMLButtonElement>('authGoogleBtn'),
    authAccount: byId('authAccount'),
    authAvatar: byId<HTMLImageElement>('authAvatar'),
    authEmail: byId('authEmail'),
    authLogout: byId<HTMLButtonElement>('authLogoutBtn'),
    authNote: byId('authNote'),
    invertY: byId<HTMLInputElement>('invertY'),
    ringMenu: byId<HTMLInputElement>('ringMenu'),
    lookSens: byId<HTMLInputElement>('lookSens'),
    lookSensVal: byId('lookSensVal'),
    ctlScale: byId<HTMLInputElement>('ctlScale'),
    ctlScaleVal: byId('ctlScaleVal'),
    tapScale: byId<HTMLInputElement>('tapScale'),
    tapScaleVal: byId('tapScaleVal'),
    settingsBtn: byId('settingsBtn'),
    settings: byId('joinSettings'),
    settingsClose: byId('settingsClose'),
    setTabs: byId('setTabs'),
    pageControls: byId('setPageControls'),
    pageBehavior: byId('setPageBehavior'),
    bindRows: byId('bindRows'),
    bindReset: byId<HTMLButtonElement>('bindReset'),
    ff: byId<HTMLInputElement>('friendlyFire'),
    diffSeg: byId('diffSeg'),
    diffArenaNote: byId('diffArenaNote'),
    voteBar: byId('voteBar'),
    voteText: byId('voteText'),
    voteBtns: byId('voteBtns'),
    voteYes: byId<HTMLButtonElement>('voteYes'),
    voteNo: byId<HTMLButtonElement>('voteNo'),
    pwa: byId('joinPwa'),
    pwaIos: byId('pwaIos'),
    pwaAndroid: byId('pwaAndroid'),
    pwaShareBtn: byId<HTMLButtonElement>('pwaShareBtn'),
    pwaInstallBtn: byId<HTMLButtonElement>('pwaInstallBtn'),
    pwaClose: byId('pwaClose'),
    pwaBanner: byId<HTMLButtonElement>('pwaBanner'),
    pwaLightbox: byId('pwaLightbox'),
    pwaLightboxImg: byId<HTMLImageElement>('pwaLightboxImg'),
    pwaLbPrev: byId<HTMLButtonElement>('pwaLbPrev'),
    pwaLbNext: byId<HTMLButtonElement>('pwaLbNext'),
    pwaLbCount: byId('pwaLbCount'),
    deploy: byId<HTMLButtonElement>('deployBtn'),
    resume: byId<HTMLButtonElement>('resumeBtn'),
    joinStatus: byId('joinStatus'),
    joinCards: byId('joinCards'),
    loading: byId('loadingScreen'),
    loadFill: byId('loadFill'),
    loadStatus: byId('loadStatus'),
    inviteBtn: byId('inviteBtn'),
    invite: byId('joinInvite'),
    inviteQr: byId<HTMLCanvasElement>('inviteQr'),
    inviteGallery: byId('inviteGallery'),
    invSlideQr: byId('invSlideQr'),
    inviteShotImg: byId<HTMLImageElement>('inviteShotImg'),
    invitePrint: byId<HTMLButtonElement>('invitePrint'),
    ipsQr: byId<HTMLImageElement>('ipsQr'),
    ipsShot: byId<HTMLImageElement>('ipsShot'),
    ipsUrl: byId('ipsUrl'),
    ipsDesc: byId('ipsDesc'),
    inviteUrl: byId('inviteUrl'),
    inviteCopy: byId<HTMLButtonElement>('inviteCopy'),
    inviteShare: byId<HTMLButtonElement>('inviteShare'),
    inviteQrCopy: byId<HTMLButtonElement>('inviteQrCopy'),
    inviteClose: byId('inviteClose'),
    death: byId('deathOverlay'),
    deathTitle: byId('deathTitle'),
    deathCount: byId('deathCount'),
    deathCards: byId('deathCards'),
    respawn: byId<HTMLButtonElement>('respawnBtn'),
    end: byId('endOverlay'),
    endTitle: byId('endTitle'),
    endScore: byId('endScore'),
    endCount: byId('endCount'),
    crawl: byId('crawl'),
    crawlText: byId('crawlText'),
    hpFill: byId('hpfill'),
    hpNum: byId('hpNum'),
    clsLabel: byId('clsLabel'),
    score0: byId('score0'),
    score1: byId('score1'),
    timer: byId('timer'),
    propLabel: byId('propLabel'),
    weaponTag: byId('weaponTag'),
    roster0: byId('roster0'),
    roster1: byId('roster1'),
    teamSeg: byId('teamSeg'),
    killfeed: byId('killfeed'),
    crosshair: byId('crosshair'),
    scope: byId('scope'),
    hitmarker: byId('hitmarker'),
    dmg: byId('dmg'),
    status: byId('status'),
    tick: byId('tick'),
    players: byId('players'),
    rtt: byId('rtt'),
    snaps: byId('snaps'),
    jackinHint: byId('jackinHint'),
    hudWarn: byId('hudWarn'),
    hudCode: byId('hudCode'),
    endReason: byId('endReason'),
    hudNav: byId('hudNav'),
    hudCarry: byId('hudCarry'),
    hudChannel: byId('hudChannel'),
    hudChannelTitle: byId('hudChannelTitle'),
    hudChannelFill: byId('hudChannelFill'),
    hudChannelPct: byId('hudChannelPct'),
    endTable: byId('endTable'),
  }

  /** Vertical mouse inversion, persisted across sessions (client-side only). */
  get invertYOn(): boolean {
    return this.el.invertY.checked
  }
  /** Кольцо программ вокруг узла неткарты (§15.51, только тач): по умолчанию
   *  включено, выключение возвращает док как прежде. */
  get ringMenuOn(): boolean {
    return this.el.ringMenu.checked
  }

  /** Множитель чувствительности взгляда (0.3..4.0, слайдер §15.5). */
  get lookScale(): number {
    return Math.min(4, Math.max(0.3, Number(this.el.lookSens.value) / 100))
  }

  /** §15.21: load и apply РАЗДЕЛЕНЫ. Реგრессия f6ae181: reapplySens делал и
   *  то и то, а вешался на input — перетянутое значение мгновенно откатывалось
   *  к сохранённому (snap-back, «слайдеры не двигаются»). Load (reapply*) —
   *  только на загрузке после wiring и на deploy; input вешает apply*. */
  private applySens(): void {
    localStorage.setItem('hs.lookSens', this.el.lookSens.value)
    this.el.lookSensVal.textContent = `${this.lookScale.toFixed(1)}×`
    this.onSensScale(this.lookScale)
  }

  reapplySens(): void {
    const saved = Number(localStorage.getItem('hs.lookSens'))
    if (Number.isFinite(saved) && saved >= 30 && saved <= 400) {
      this.el.lookSens.value = String(saved)
    }
    this.applySens()
  }

  /** Множитель размера мобильных контролов (0.75..1.5, слайдер §15.16):
   *  стик/прицел/ДЕЙСТВИЕ масштабятся через CSS --ctl на :root; зона тапа
   *  растет вместе с картинкой (хит-тест стика — getBoundingClientRect). */
  get ctlScaleK(): number {
    return Math.min(1.5, Math.max(0.75, Number(this.el.ctlScale.value) / 100))
  }

  /** §15.21: те же load/apply, что у сенсы (та же snap-back-ловушка). */
  private applyCtl(): void {
    localStorage.setItem('hs.ctlScale', this.el.ctlScale.value)
    const k = this.ctlScaleK
    this.el.ctlScaleVal.textContent = `${k.toFixed(2).replace(/0$/, '')}×`
    document.documentElement.style.setProperty('--ctl', String(k))
  }

  reapplyCtl(): void {
    const saved = Number(localStorage.getItem('hs.ctlScale'))
    if (Number.isFinite(saved) && saved >= 75 && saved <= 150) {
      this.el.ctlScale.value = String(saved)
    }
    this.applyCtl()
  }

  /** Множитель зоны тапа (1.0..1.8, §15.18): хит-тест контролов шире самой
   *  картинки (::after-рамка в CSS), картинка не меняется. */
  get tapScaleK(): number {
    return Math.min(1.8, Math.max(1, Number(this.el.tapScale.value) / 100))
  }

  /** §15.21: тач-слой для range — Safari не поддерживает drag бегунка пальцем
   *  родным жестом; ставим значение по X-позиции указателя и шлём input.
   *  Десктоп не затронут (вызываемся только под IS_TOUCH). */
  private enableTouchDrag(r: HTMLInputElement): void {
    const setFromPointer = (clientX: number): void => {
      const b = r.getBoundingClientRect()
      const frac = Math.min(1, Math.max(0, (clientX - b.left) / b.width))
      const min = Number(r.min), max = Number(r.max), step = Number(r.step) || 1
      const raw = min + frac * (max - min)
      const stepped = Math.round(raw / step) * step
      r.value = String(Math.min(max, Math.max(min, stepped)))
      r.dispatchEvent(new Event('input', { bubbles: true }))
    }
    r.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      try {
        r.setPointerCapture(e.pointerId)
      } catch {
        /* синтетический указатель без активного pointerId — просто ставим */
      }
      setFromPointer(e.clientX)
    })
    r.addEventListener('pointermove', (e) => {
      if (!r.hasPointerCapture(e.pointerId)) return
      e.preventDefault()
      setFromPointer(e.clientX)
    })
  }

  private applyTap(): void {
    localStorage.setItem('hs.tapScale', this.el.tapScale.value)
    const k = this.tapScaleK
    this.el.tapScaleVal.textContent = `${k.toFixed(1)}×`
    document.documentElement.style.setProperty('--tap', String(k))
  }

  reapplyTap(): void {
    const saved = Number(localStorage.getItem('hs.tapScale'))
    if (Number.isFinite(saved) && saved >= 100 && saved <= 180) {
      this.el.tapScale.value = String(saved)
    }
    this.applyTap()
  }

  constructor() {
    // Меню паузы (§15.5) — то же join-окно, но живой игрок класс сменить не
    // может (сервер применяет cls только на респауне); карточки блокируем,
    // чтобы «тыкаю, а ничего не меняется» не вводило в заблуждение.
    buildCards(this.el.joinCards, this.joinCls, (c) => {
      if (this.joinCardsLocked) return
      this.joinCls = c
    })
    buildCards(this.el.deathCards, this.deathCls, (c) => (this.deathCls = c))
    this.el.invertY.checked = localStorage.getItem('hs.invertY') === '1'
    this.el.ringMenu.checked = localStorage.getItem('hs.ringMenu') !== '0'
    // §15.53: закладки настроек; выбранная переживает перезагрузку
    this.setTab(localStorage.getItem('hs.settingsTab') === 'behavior' ? 'behavior' : 'controls', false)
    this.el.setTabs.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
      b.addEventListener('click', () => this.setTab(b.dataset.tab === 'behavior' ? 'behavior' : 'controls', true))
    })
    // Клавиши: строка «действие · клавиша»; клик — ждём следующую клавишу
    this.renderBinds()
    window.addEventListener('keydown', this.onBindKey, { capture: true })
    this.el.bindReset.addEventListener('click', () => {
      resetBinds()
      this.bindCapture = null
      this.renderBinds()
      this.onBindsChange()
      applyDom() // подсказки «[SPACE]» — статическая разметка
      uiEvent('ui_settings_change', { setting: 'keybind', value: 'reset' }) // §19.5
    })
    // Поведение: общие настройки комнаты; пока комната не ответила — предпочтение
    this.el.ff.checked = localStorage.getItem('hs.ff') !== '0'
    this.setDiff(this.savedDiff(), false)
    this.el.ff.addEventListener('change', () => {
      localStorage.setItem('hs.ff', this.el.ff.checked ? '1' : '0')
      uiEvent('ui_settings_change', { setting: 'friendlyFire', value: this.el.ff.checked ? 1 : 0 }) // §19.5
      this.onRoomPrefs(this.roomPrefs())
    })
    this.el.diffSeg.querySelectorAll<HTMLButtonElement>('[data-diff]').forEach((b) => {
      b.addEventListener('click', () => this.setDiff(b.dataset.diff as Difficulty, true))
    })
    // §15.53: голосование за «Поведение» — ответы на чужое предложение
    this.el.voteYes.addEventListener('click', () => this.onVotePick(1))
    this.el.voteNo.addEventListener('click', () => this.onVotePick(0))
    this.reapplySens()
    this.el.lookSens.addEventListener('input', () => {
      this.applySens()
      uiEvent('ui_settings_change', { setting: 'lookSens', value: this.el.lookSens.value }) // §19.5
    })
    this.reapplyCtl()
    this.el.ctlScale.addEventListener('input', () => {
      this.applyCtl()
      uiEvent('ui_settings_change', { setting: 'ctlScale', value: this.el.ctlScale.value }) // §19.5
    })
    this.reapplyTap()
    this.el.tapScale.addEventListener('input', () => {
      this.applyTap()
      uiEvent('ui_settings_change', { setting: 'tapScale', value: this.el.tapScale.value }) // §19.5
    })
    // §15.21: iOS Safari не тянет бегунок range пальцем (только тап по треку)
    // — touch-слой на Pointer Events. touch-action:none на body.touch (§15.18)
    // отдаёт жест слайдеру, pointermove льётся непрерывно.
    if (IS_TOUCH) {
      for (const r of [this.el.lookSens, this.el.ctlScale, this.el.tapScale]) this.enableTouchDrag(r)
    }
    // Единый экран настроек (§15.5): кнопка под ДЕПЛОЕМ → модалка; клик по
    // затемнению и ESC закрывают. Одна механика на desktop и touch.
    this.el.settingsBtn.addEventListener('click', () => {
      uiEvent('ui_settings_open') // §19.5
      this.bindCapture = null
      this.renderBinds()
      this.el.settings.classList.remove('hidden')
    })
    // §15.22: кнопка «ПРИМЕНИТЬ» — честный смысл: прогоняет apply* (идемпотентно,
    // значения и так live на input) и закрывает панель.
    this.el.settingsClose.addEventListener('click', () => {
      this.applySens()
      this.applyCtl()
      this.applyTap()
      this.el.settings.classList.add('hidden')
    })
    this.el.settings.addEventListener('click', (e) => {
      if (e.target === this.el.settings) this.el.settings.classList.add('hidden')
    })
    // Язык интерфейса: выпадающий список справа сверху на join-экране
    // (решение владельца 2026-12-31). Выбор переживает перезагрузку
    // (localStorage), по умолчанию — подсказка User-Agent (i18n/detectLang).
    const syncLang = (): void => {
      const cur = getLang()
      this.el.langCurrent.textContent = cur === 'ru' ? 'RU' : 'EN'
      this.el.langMenu.querySelectorAll<HTMLElement>('[data-lang]').forEach((b) => {
        const on = b.dataset.lang === cur
        b.classList.toggle('on', on)
        b.setAttribute('aria-selected', on ? 'true' : 'false')
      })
    }
    const closeLang = (): void => {
      this.el.langMenu.classList.add('hidden')
      this.el.langBtn.setAttribute('aria-expanded', 'false')
    }
    syncLang()
    this.el.langBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const willOpen = this.el.langMenu.classList.contains('hidden')
      this.el.langMenu.classList.toggle('hidden', !willOpen)
      this.el.langBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false')
    })
    this.el.langMenu.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-lang]')
      if (!btn) return
      const next = btn.dataset.lang === 'en' ? 'en' : 'ru'
      if (next === getLang()) {
        closeLang()
        return
      }
      // Многие строки захватываются при инициализации модулей (классы, лор,
      // тексты приглашения) — перезагрузка гарантирует, что весь UI выйдет
      // на новом языке. Набранный ник не теряем.
      const name = this.el.name.value.trim()
      if (name !== '') localStorage.setItem('hs.name', name)
      setLang(next)
      location.reload()
    })
    document.addEventListener('click', (e) => {
      if (this.el.langMenu.classList.contains('hidden')) return
      if (e.target instanceof Node && this.el.langPicker.contains(e.target)) return
      closeLang()
    })
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeLang()
    })
    // Установка PWA (§15.37): авто-открытие делает showJoin (вне паузы боя);
    // плашка #pwaBanner — путь вернуть после закрытия. Закрытие как у
    // настроек: кнопка, клик по затемнению, ESC.
    this.el.pwaClose.addEventListener('click', () => this.el.pwa.classList.add('hidden'))
    this.el.pwaBanner.addEventListener('click', () => this.openPwaModal())
    this.el.pwa.addEventListener('click', (e) => {
      if (e.target === this.el.pwa) this.el.pwa.classList.add('hidden')
    })
    // Тап по шагу (вся карточка — крупнее зона тапа) разворачивает скрин в
    // карусели лайтбокса (§15.37 ревебр owner: в портрете миниатюра
    // нечитаема). Слайды — шаги видимой платформенной секции; тап по
    // развёрнутому закрывает. Клик не доходит до backdrop-закрытия модалки —
    // e.target внутри лайтбокса, не сам #joinPwa.
    for (const step of this.el.pwa.querySelectorAll('.pwaStep')) {
      const img = step.querySelector('img')
      if (!img) continue
      step.addEventListener('click', () => {
        const idx = [...this.el.pwa.querySelectorAll('.pwaSection:not(.hidden) .pwaStep img')].indexOf(img)
        this.pwaOpenLightbox(idx)
      })
    }
    // Карусель: свайп ←/→ (порог 48px; вертикальный жест не листает), кнопки
    // по краям, стрелки клавиатуры. Свайп click не генерирует — закрытие и
    // навигация не путаются; тап (без смещения) доходит до click-закрытия.
    let lbX = 0
    let lbY = 0
    this.el.pwaLightbox.addEventListener('touchstart', (e) => {
      lbX = e.touches[0]?.clientX ?? 0
      lbY = e.touches[0]?.clientY ?? 0
    }, { passive: true })
    this.el.pwaLightbox.addEventListener('touchend', (e) => {
      const t = e.changedTouches[0]
      if (!t) return
      const dx = t.clientX - lbX
      const dy = t.clientY - lbY
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy)) this.pwaSlide(dx < 0 ? 1 : -1)
    }, { passive: true })
    this.el.pwaLbPrev.addEventListener('click', () => this.pwaSlide(-1))
    this.el.pwaLbNext.addEventListener('click', () => this.pwaSlide(1))
    this.el.pwaLightbox.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.pwaLbNav')) return // листание не закрывает
      this.el.pwaLightbox.classList.add('hidden')
    })
    // §15.37: navigator.share открывает системный шит «Поделиться» одним
    // тапом — требует user-activation, поэтому живёт только в обработчике;
    // отмена пользователя (AbortError) и отказ браузера — молча.
    this.el.pwaShareBtn.addEventListener('click', () => {
      uiEvent('ui_share', { kind: 'pwa', method: 'webshare' }) // §19.5
      void navigator.share({ title: 'HACKSTRIKE', url: location.origin + '/' }).catch(() => undefined)
    })
    // Android Chrome шлёт beforeinstallprompt (с манифестом §15.37) — даём
    // нативный диалог вместо ручных шагов; iOS события не шлёт, там кнопка
    // остаётся скрытой и путь только через скриншоты.
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault()
      this.deferredInstall = e as InstallPromptEvent
      if (!this.el.pwa.classList.contains('hidden')) this.el.pwaInstallBtn.classList.remove('hidden')
    })
    this.el.pwaInstallBtn.addEventListener('click', () => {
      uiEvent('ui_pwa_install') // §19.5: установка PWA
      const p = this.deferredInstall
      if (!p) return
      void p.prompt()
        .then(() => p.userChoice)
        .then((choice) => {
          if (choice.outcome === 'accepted') this.pwaDone()
        })
        .catch(() => undefined) // отказ браузера без жеста/вне валидности
    })
    window.addEventListener('appinstalled', () => this.pwaDone())
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.el.settings.classList.add('hidden')
        this.el.invite.classList.add('hidden')
        this.el.pwa.classList.add('hidden')
        this.el.pwaLightbox.classList.add('hidden')
      }
      // карусель лайтбокса §15.37: стрелки листают, пока лайтбокс открыт
      if (!this.el.pwaLightbox.classList.contains('hidden')) {
        if (e.key === 'ArrowLeft') this.pwaSlide(-1)
        if (e.key === 'ArrowRight') this.pwaSlide(1)
      }
      // скип полёт-титров любой клавишей
      if (!this.el.crawl.classList.contains('hidden')) this.hideCrawl()
      // Хоткеи команд A/W/B (десктоп, по e.code — любая раскладка): кликаем
      // сегмент команды на join. Из поля ника — не перехватываем.
      if (!this.el.join.classList.contains('hidden') && !e.repeat) {
        const teamByCode: Record<string, string> = { KeyA: '-1', KeyW: '0', KeyB: '1' }
        const team = teamByCode[e.code]
        if (
          team !== undefined &&
          !(e.target instanceof HTMLElement && e.target.closest('input') !== null)
        ) {
          this.el.teamSeg.querySelector<HTMLButtonElement>(`[data-team="${team}"]`)?.click()
          return
        }
      }
      // Хоткеи классов 1..4 (десктоп): кликаем карточку на видимом наборе —
      // join до деплоя, death-оверлей после гибели. Порядок = CLASSES.
      const idx = ['1', '2', '3', '4'].indexOf(e.key)
      if (idx === -1) return
      const cont =
        !this.el.join.classList.contains('hidden') ? this.el.joinCards : this.el.deathCards
      if (cont.classList.contains('hidden')) return
      cont.querySelectorAll<HTMLElement>('.card')[idx]?.click()
    })
    this.el.crawl.addEventListener('click', () => this.hideCrawl())
    // Enter в join-окне = ДЕПЛОЙ (в том числе прямо из поля ника). В меню
    // паузы деплой скрыт — Enter там ничего не делает.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.repeat) return
      if (this.el.join.classList.contains('hidden')) return
      if (this.el.deploy.classList.contains('hidden')) return
      if (!this.el.deploy.disabled) this.deploy()
    })
    // Приглашение (§15.5): QR + ссылка на текущий origin. URL считаем на
    // момент открытия — стенд может переехать между открытиями (zrok и т.п.).
    this.el.inviteBtn.addEventListener('click', () => {
      const url = `${window.location.origin}${window.location.pathname}`
      this.el.inviteUrl.textContent = url
      QRCode.toCanvas(this.el.inviteQr, url, { width: 180, margin: 1 }).catch((err) => {
        console.warn('hud: qr render failed', err)
      })
      // Мобила = тач + Web Share Level 2 с файлами: там свайп-галерея
      // QR ↔ заставка и «поделиться». Десктопный Chrome тоже умеет share —
      // поэтому тач-проверка обязательна, иначе на десктопе лезет не тот UI.
      // §15.38: галерея теперь на обеих платформах (десктоп — два слайда
      // рядом), bake-заставка убрана — URL и так под ней.
      const mobile = navigator.maxTouchPoints > 0 && canShareFiles()
      this.el.inviteShare.classList.toggle('hidden', !mobile)
      this.el.inviteQrCopy.classList.toggle('hidden', mobile)
      this.el.invite.classList.remove('hidden')
      void this.ensureSplash()
    })
    this.el.inviteShare.addEventListener('click', () => {
      uiEvent('ui_share', { kind: 'invite', method: 'webshare' }) // §19.5
      const url = this.el.inviteUrl.textContent
      this.ensureSplash()
        .then(() => {
          if (this.splash === null) throw new Error('hud: splash not ready')
          return canvasToBlob(this.splash)
        })
        .then((blob) => {
          const file = new File([blob], 'hackstrike-invite.png', { type: 'image/png' })
          return navigator.share({ files: [file], text: inviteText(url), title: 'HACKSTRIKE' })
        })
        .catch((err) => console.warn('hud: share failed', err))
    })
    this.el.inviteQrCopy.addEventListener('click', () => {
      uiEvent('ui_share', { kind: 'invite_qr', method: 'clipboard' }) // §19.5
      const done = (): void => {
        this.el.inviteQrCopy.textContent = t('hud.copy.copied')
        window.setTimeout(() => {
          this.el.inviteQrCopy.textContent = t('hud.copy.image')
        }, 1500)
      }
      this.ensureSplash()
        .then(() => {
          if (this.splashText === null) throw new Error('hud: splash not ready')
          return canvasToBlob(this.splashText)
        })
        .then((blob) => navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]))
        .then(done)
        .catch(() => {
          // Fallback на http/старых браузерах: картинку в буфер не положить —
          // просто выделяем ссылку, чтобы юзер скопировал её вручную.
          selectInviteUrl(this.el.inviteUrl)
        })
    })
    // §15.38: «РАСПЕЧАТАТЬ» — печатный лист #invitePrintSheet (единственный
    // видимый в @media print): QR рендерим в 720px-канвас (180px-миниатюра
    // на бумаге — мыло), скрин и URL крупно. dataURL-картинки ждут decode(),
    // иначе window.print() захватывает ещё не декодированные img — в PDF
    // пустые прямоугольники. window.print() даёт и «Сохранить как PDF».
    this.el.invitePrint.addEventListener('click', () => {
      const url = this.el.inviteUrl.textContent
      this.ensureSplash()
        .then(() => {
          if (this.splash === null) throw new Error('hud: splash not ready')
          if (url === '') throw new Error('hud: invite url empty')
          const qr = document.createElement('canvas')
          return QRCode.toCanvas(qr, url, { width: 720, margin: 2 }).then(() => qr.toDataURL('image/png'))
        })
        .then((qrData) => {
          this.el.ipsQr.src = qrData
          // §15.38 (ревебр owner): на печать скрин идёт чёрно-белой инверсией
          // с аншарпом — тёмный фон игры на белой бумаге
          this.el.ipsShot.src =
            this.splash !== null ? toPrintShot(this.splash).toDataURL('image/png') : ''
          this.el.ipsUrl.textContent = url
          // описание — из .inviteRules join-модалки (единый источник текста),
          // whitespace исходника схлопываем в одну строку на абзац
          const rules = document.querySelector('#joinInvite .inviteRules')
          this.el.ipsDesc.textContent =
            rules !== null ? rules.textContent?.replace(/\s+/g, ' ').trim() ?? '' : ''
          return Promise.all([waitImg(this.el.ipsQr), waitImg(this.el.ipsShot)])
        })
        .then(() => window.print())
        .catch((err) => console.warn('hud: print failed', err))
    })
    this.el.inviteClose.addEventListener('click', () => this.el.invite.classList.add('hidden'))
    this.el.invite.addEventListener('click', (e) => {
      if (e.target === this.el.invite) this.el.invite.classList.add('hidden')
    })
    this.el.inviteCopy.addEventListener('click', () => {
      const done = (): void => {
        this.el.inviteCopy.textContent = t('hud.copy.copied')
        window.setTimeout(() => {
          this.el.inviteCopy.textContent = t('hud.copy.text')
        }, 1500)
      }
      const url = this.el.inviteUrl.textContent
      navigator.clipboard
        .writeText(inviteText(url))
        .then(done)
        .catch(() => {
          // Fallback (clipboard API запрещён на http-стендах): выделение —
          // копирование вручную через контекстное меню.
          selectInviteUrl(this.el.inviteUrl)
        })
    })
    for (const btn of this.el.teamSeg.querySelectorAll<HTMLButtonElement>('.segBtn')) {
      if (Number(btn.dataset.team) === Number(localStorage.getItem('hs.team'))) {
        this.joinTeam = Number(btn.dataset.team)
      }
      btn.addEventListener('click', () => {
        this.joinTeam = Number(btn.dataset.team)
        localStorage.setItem('hs.team', String(this.joinTeam))
        for (const b of this.el.teamSeg.querySelectorAll('.segBtn')) b.classList.toggle('on', b === btn)
      })
    }
    this.el.teamSeg
      .querySelectorAll('.segBtn')
      .forEach((b) => b.classList.toggle('on', Number((b as HTMLButtonElement).dataset.team) === this.joinTeam))
    // Режим комнаты (ГДД §18.1, ревью владельца: «нафига mode=coop — просто
    // надо выбирать режим на join экране»): переключение — колбэк в main
    // (пересоздаёт сокет, пересобирает мир); ссылка обновляется следом.
    const modeSeg = document.getElementById('modeSeg')
    if (modeSeg !== null) {
      modeSeg.querySelectorAll<HTMLButtonElement>('.segBtn').forEach((b) => {
        b.addEventListener('click', () => {
          const next = b.dataset.mode === 'coop' ? 'coop' : 'arena'
          // сравнение с ТЕКУЩИМ режимом, а не со ссылкой при загрузке: иначе
          // после выбора «СПУСК» назад на арену вернуться было нельзя
          if (next === gameMode()) return
          modeSeg.querySelectorAll('.segBtn').forEach((x) => x.classList.toggle('on', x === b))
          this.onModePick?.(next)
        })
      })
      this.setModeUi(gameMode())
    }
    this.el.invertY.addEventListener('change', () => {
      localStorage.setItem('hs.invertY', this.el.invertY.checked ? '1' : '0')
      uiEvent('ui_settings_change', { setting: 'invertY', value: this.el.invertY.checked ? 1 : 0 }) // §19.5
    })
    this.el.ringMenu.addEventListener('change', () => {
      localStorage.setItem('hs.ringMenu', this.el.ringMenu.checked ? '1' : '0')
      uiEvent('ui_settings_change', { setting: 'ringMenu', value: this.el.ringMenu.checked ? 1 : 0 }) // §19.5
    })
    this.el.name.addEventListener('input', () => this.refreshDeploy())
    this.el.name.addEventListener('blur', () => {
      const v = this.el.name.value.trim()
      if (v !== '') uiEvent('ui_settings_change', { setting: 'name', value: v }) // §19.5: ник меняют финально, не на каждый символ
    })
    this.el.name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.deploy()
    })
    this.el.deploy.addEventListener('click', () => this.deploy())
    this.el.resume.addEventListener('click', () => this.onResume())
    this.el.authGoogle.addEventListener('click', () => this.onGoogleLogin())
    this.el.authLogout.addEventListener('click', () => this.onGoogleLogout())
    // Тап по фону join-окна = «вернуться в бой» (main решает, в меню ли мы)
    this.el.join.addEventListener('click', (e) => {
      if (e.target === this.el.join) this.onResume()
    })
    // На touch [SPACE]-подсказка в лейбле — шум: кнопка и так тапается (§15.5)
    if (IS_TOUCH) this.el.respawn.textContent = t('hud.respawn')
    this.el.respawn.addEventListener('click', () => this.respawnNow())
    // SPACE = respawn hotkey, but only once the countdown is over (and only
    // while the death overlay is up — in-game Space stays the interact key).
    document.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && this.deathActive && this.deathReady && !this.el.respawn.disabled) {
        e.preventDefault()
        this.respawnNow()
      }
    })
  }

  private respawnNow(): void {
    this.el.respawn.disabled = true // wait for the server to confirm
    this.onRespawn(this.deathCls)
  }

  private deploy(): void {
    uiEvent('ui_deploy', { cls: this.joinCls, team: this.joinTeam }) // §19.5: вход в бой
    this.reapplySens() // гарантии нет, что wiring уже отработал — применяем на входе (§15.5)
    const name = this.el.name.value.trim() || 'hack'
    localStorage.setItem('hs.name', name) // не генерировать заново при каждом заходе
    this.onJoin(name, this.joinCls, this.joinTeam)
  }

  private refreshDeploy(): void {
    // При AUTH_REQUIRED=1 без входа сервер всё равно не пустит /ws (401) —
    // не даём нажимать ДЕПЛОЙ впустую, пока состояние входа уже известно.
    const authBlocked = this.authState !== null && this.authState.required && !this.authState.authenticated
    this.el.deploy.disabled = !this.mapReady || authBlocked || this.el.name.value.trim().length === 0
  }

  /** Состояние входа через Google (§15.52): сервер не настроен — кнопка
   *  видна, но неактивна с подсказкой; вошёл — email + ВЫЙТИ; надо войти, а
   *  входа нет — подсказка. */
  setAuth(state: AuthState): void {
    this.authState = state
    this.el.auth.classList.remove('hidden')
    this.el.authGoogle.disabled = !state.configured
    this.el.authGoogle.classList.toggle('hidden', state.authenticated)
    this.el.authAccount.classList.toggle('hidden', !state.authenticated)
    this.el.authEmail.textContent = state.authenticated ? state.email : ''
    this.el.authEmail.title = state.authenticated ? state.email : ''
    // Вошедший пользователь видит свой Google-аватар; если picture нет или
    // картинка не загрузилась — цветная иконка Google рядом с email.
    this.el.authAvatar.onerror = null
    if (state.authenticated && state.picture !== '') {
      this.el.authAvatar.onerror = () => {
        this.el.authAvatar.onerror = null
        this.el.authAvatar.src = '/assets/google.svg'
      }
      this.el.authAvatar.src = state.picture
    } else {
      this.el.authAvatar.src = '/assets/google.svg'
    }
    if (!state.configured) {
      this.el.authNote.textContent = t('auth.notConfigured')
      this.el.authNote.classList.remove('err')
      this.el.authNote.classList.remove('hidden')
    } else if (state.required && !state.authenticated) {
      this.el.authNote.textContent = t('auth.required')
      this.el.authNote.classList.remove('err')
      this.el.authNote.classList.remove('hidden')
    } else {
      this.el.authNote.classList.add('hidden')
    }
    this.refreshDeploy()
  }

  /** Ошибка OAuth-возврата (?auth=error) — показываем до следующего входа. */
  setAuthError(text: string): void {
    if (this.authState === null || !this.authState.configured) return
    this.el.authNote.textContent = text
    this.el.authNote.classList.add('err')
    this.el.authNote.classList.remove('hidden')
  }

  /** §15.37: показать модалку установки с платформенной секцией шагов —
   *  либо iOS, либо Android (детект в mobile.ts, считается при загрузке).
   *  Дебаг: ?pwahint=1 — обе секции, ?pwahint=ios / ?pwahint=and — по одной
   *  (детект платформы всё равно прав, потому секция — константа загрузки). */
  private openPwaModal(): void {
    const hint = new URLSearchParams(location.search).get('pwahint')
    const forced = hint !== null
    const showIos = forced ? hint === '' || hint === '1' || hint === 'ios' : IS_IOS_PLATFORM
    const showAndroid = forced ? hint === '' || hint === '1' || hint === 'and' : !IS_IOS_PLATFORM
    this.el.pwaIos.classList.toggle('hidden', !showIos)
    this.el.pwaAndroid.classList.toggle('hidden', !showAndroid)
    this.el.pwaShareBtn.classList.toggle('hidden', !('share' in navigator))
    this.el.pwaInstallBtn.classList.toggle('hidden', this.deferredInstall === null)
    this.el.pwa.classList.remove('hidden')
  }

  /** Авто-модалка при каждом открытии лобби (решение владельца 2026-11-21);
   *  пауза боя зовёт showJoin(false) — модалкой бой не рвём. */
  private maybePwaModal(): void {
    if (new URLSearchParams(location.search).has('pwahint')) return this.openPwaModal()
    if (IS_MOBILE_PLATFORM && !isStandalonePWA()) this.openPwaModal()
  }

  /** Плашка-возврат в лобби: только мобильный вне standalone. */
  private syncPwaBanner(): void {
    this.el.pwaBanner.classList.toggle('hidden', !(IS_MOBILE_PLATFORM && !isStandalonePWA()))
  }

  /** Установлено (нативно или шагами): в standalone больше не напоминаем. */
  private pwaDone(): void {
    this.deferredInstall = null
    this.el.pwa.classList.add('hidden')
    this.el.pwaBanner.classList.add('hidden')
  }

  /** Карусель лайтбокса (§15.37): слайды — шаги видимой платформенной
   *  секции (?pwahint=1 показывает обе — карусель склеит их в один список). */
  private pwaOpenLightbox(idx: number): void {
    this.pwaSlides = [
      ...this.el.pwa.querySelectorAll('.pwaSection:not(.hidden) .pwaStep img'),
    ] as HTMLImageElement[]
    this.pwaSlideIdx = Math.max(0, Math.min(idx, this.pwaSlides.length - 1))
    this.pwaSyncLightbox()
    this.el.pwaLightbox.classList.remove('hidden')
  }

  private pwaSlide(delta: number): void {
    this.pwaSlideIdx = Math.max(0, Math.min(this.pwaSlideIdx + delta, this.pwaSlides.length - 1))
    this.pwaSyncLightbox()
  }

  private pwaSyncLightbox(): void {
    const img = this.pwaSlides[this.pwaSlideIdx]
    if (!img) return
    this.el.pwaLightboxImg.src = img.src
    this.el.pwaLightboxImg.alt = img.alt
    this.el.pwaLbCount.textContent = `${this.pwaSlideIdx + 1} / ${this.pwaSlides.length}`
    this.el.pwaLbPrev.disabled = this.pwaSlideIdx === 0
    this.el.pwaLbNext.disabled = this.pwaSlideIdx >= this.pwaSlides.length - 1
  }

  showJoin(withPwaHint = true): void {
    this.el.join.classList.remove('hidden')
    if (this.el.name.value === '') {
      // Saved name first (persisted on deploy); fresh hack_XXX only once.
      const saved = localStorage.getItem('hs.name')
      this.el.name.value = saved && saved.trim() ? saved : `hack_${Math.floor(100 + Math.random() * 900)}`
    }
    this.refreshDeploy()
    this.syncPwaBanner()
    if (withPwaHint) this.maybePwaModal()
  }

  hideJoin(): void {
    this.el.join.classList.add('hidden')
  }

  /** Меню паузы (§15.5): то же join-окно в середине матча. ДЕПЛОЙ скрыт —
   *  повторный джойн из меню не нужен; вместо него «ВЕРНУТЬСЯ В БОЙ».
   *  PWA-модалку не всплываем (§15.37) — пауза боя не для рекламы установки. */
  showMenu(): void {
    this.showJoin(false)
    this.el.deploy.classList.add('hidden')
    this.el.resume.classList.remove('hidden')
    this.joinCardsLocked = true
    this.el.joinCards.classList.add('locked')
    document.getElementById('modeSeg')?.classList.add('locked') // в паузе комнату не меняют
  }

  hideMenu(): void {
    this.el.deploy.classList.remove('hidden')
    this.el.resume.classList.add('hidden')
    this.joinCardsLocked = false
    this.el.joinCards.classList.remove('locked')
    document.getElementById('modeSeg')?.classList.remove('locked')
    this.hideJoin()
  }

  /** Выбор режима на join-экране: main пересобирает мир под карту режима. */
  onModePick: ((mode: GameMode) => void) | null = null

  setModeUi(mode: GameMode): void {
    const coop = mode === 'coop'
    document.querySelectorAll('#modeSeg .segBtn').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.mode === mode))
    // §15.53: сложность балансирует только «СПУСК» — в арене сегмент погашен
    this.el.diffSeg.classList.toggle('disabled', !coop)
    this.el.diffArenaNote.classList.toggle('hidden', coop)
    this.el.teamSeg.classList.toggle('hidden', coop) // в коопе команда одна
    document.getElementById('coopBlurb')?.classList.toggle('hidden', !coop)
    document.getElementById('coopTag')?.classList.toggle('hidden', !coop)
    document.getElementById('arenaTag')?.classList.toggle('hidden', coop)
  }

  /** §15.53: предпочтения «Поведения» — уходят в кадре join (применит их
   *  сервер только первому в комнате). */
  roomPrefs(): RoomPrefs {
    return { ff: this.el.ff.checked, diff: this.diffSel }
  }

  /** §15.53: «Поведение» комнаты из welcome/cfg — истина сервера: приводим
   *  галочку/сегмент и своё предпочтение, чтобы F5 не развалил картину. */
  roomCfg(ff: boolean, diff: Difficulty): void {
    this.roomFF = ff
    this.roomDiff = diff
    this.el.ff.checked = ff
    localStorage.setItem('hs.ff', ff ? '1' : '0')
    this.setDiff(diff, false)
  }

  /** §15.53: ход голосования. mine — предложение моё: жду голосов вместо
   *  кнопок; при отказе/истечении контролы возвращаются к значению комнаты. */
  vote(v: Extract<ServerMessage, { t: 'vote' }>, mine: boolean): void {
    if (v.st === 'open') {
      this.setVoting(true)
      this.el.voteBtns.classList.toggle('hidden', mine)
      this.el.voteBar.classList.remove('hidden')
      this.voteLeft = Math.max(0, Math.floor(v.left ?? 30))
      this.paintVote(v, mine)
      if (this.voteTimer === null) {
        this.voteTimer = setInterval(() => {
          this.voteLeft = Math.max(0, this.voteLeft - 1)
          if (this.voteTimer !== null && this.voteLeft > 0 && this.lastVote !== null) this.paintVote(this.lastVote, this.lastMine)
        }, 1000)
      }
      return
    }
    this.setVoting(false)
    if (this.voteTimer !== null) clearInterval(this.voteTimer)
    this.voteTimer = null
    this.el.voteBtns.classList.add('hidden')
    if (v.st === 'passed') {
      // cfg придёт следом и приведёт контролы; плашку просто прячем
      this.el.voteBar.classList.add('hidden')
      return
    }
    // отказ/истечение: у предложившего — откат к комнате и причина на плашке
    this.el.ff.checked = this.roomFF
    localStorage.setItem('hs.ff', this.roomFF ? '1' : '0')
    this.setDiff(this.roomDiff, false)
    if (!mine) {
      this.el.voteBar.classList.add('hidden')
      return
    }
    this.el.voteText.textContent = t(v.st === 'rejected' ? 'vote.rejected' : 'vote.expired')
    setTimeout(() => {
      if (this.voteTimer === null) this.el.voteBar.classList.add('hidden') // новое голосование не открылось
    }, 2600)
  }

  private lastVote: Extract<ServerMessage, { t: 'vote' }> | null = null
  private lastMine = false

  private paintVote(v: Extract<ServerMessage, { t: 'vote' }>, mine: boolean): void {
    this.lastVote = v
    this.lastMine = mine
    const changed = this.voteSummary(v)
    this.el.voteText.textContent = mine
      ? `${changed}\n${t('vote.wait', { yes: v.yes, need: v.need, left: this.voteLeft })}`
      : `${t('vote.title', { name: v.name })}\n${changed}`
  }

  /** Что предлагается изменить — только отличающиеся от комнаты пункты. */
  private voteSummary(v: Extract<ServerMessage, { t: 'vote' }>): string {
    const parts: string[] = []
    if ((v.ff === 1) !== this.roomFF) parts.push(t(v.ff === 1 ? 'vote.ff.on' : 'vote.ff.off'))
    if (v.diff !== this.roomDiff) parts.push(t('vote.diff', { v: t(DIFF_LABEL_KEYS[v.diff]) }))
    return parts.join(' · ')
  }

  private setVoting(on: boolean): void {
    this.el.pageBehavior.classList.toggle('voting', on)
  }

  private setTab(tab: 'controls' | 'behavior', save: boolean): void {
    if (save) localStorage.setItem('hs.settingsTab', tab)
    this.el.setTabs.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => {
      const on = b.dataset.tab === tab
      b.classList.toggle('on', on)
      b.setAttribute('aria-selected', on ? 'true' : 'false')
    })
    this.el.pageControls.classList.toggle('hidden', tab !== 'controls')
    this.el.pageBehavior.classList.toggle('hidden', tab !== 'behavior')
  }

  private savedDiff(): Difficulty {
    const v = localStorage.getItem('hs.diff')
    return v !== null && (DIFFICULTIES as readonly string[]).includes(v) ? (v as Difficulty) : 'normal'
  }

  private setDiff(diff: Difficulty, byUser: boolean): void {
    this.diffSel = diff
    localStorage.setItem('hs.diff', diff)
    this.el.diffSeg.querySelectorAll<HTMLElement>('[data-diff]').forEach((b) => {
      const on = b.dataset.diff === diff
      b.classList.toggle('on', on)
      b.setAttribute('aria-selected', on ? 'true' : 'false')
    })
    if (byUser) {
      uiEvent('ui_settings_change', { setting: 'difficulty', value: diff }) // §19.5
      this.onRoomPrefs(this.roomPrefs())
    }
  }

  private renderBinds(): void {
    this.el.bindRows.replaceChildren()
    for (const action of BIND_ACTIONS) {
      const label = document.createElement('span')
      label.className = 'setLabel'
      label.textContent = t(BIND_LABEL_KEYS[action])
      const key = document.createElement('button')
      key.type = 'button'
      key.className = 'bindKey'
      key.dataset.action = action
      const capturing = this.bindCapture === action
      key.classList.toggle('capture', capturing)
      key.textContent = capturing ? t('set.keys.press') : bindLabel(action)
      key.addEventListener('click', () => {
        this.bindCapture = action
        this.renderBinds()
      })
      this.el.bindRows.append(label, key)
    }
  }

  /** Запись клавиши: capture-фаза, событие не доходит до игры и деки. */
  private readonly onBindKey = (e: KeyboardEvent): void => {
    if (this.bindCapture === null) return
    e.preventDefault()
    e.stopPropagation()
    const action = this.bindCapture
    this.bindCapture = null
    if (e.code !== 'Escape') {
      if (setBind(action, e.code)) {
        this.onBindsChange()
        applyDom() // подсказки «[SPACE]» — статическая разметка
        uiEvent('ui_settings_change', { setting: 'keybind', value: `${action}:${e.code}` }) // §19.5
      }
    }
    this.renderBinds()
  }

  joinVisible(): boolean {
    return !this.el.join.classList.contains('hidden')
  }

  /** Игрок мёртв — death-оверлей показан; меню паузы поверх него не открываем. */
  deathVisible(): boolean {
    return !this.el.death.classList.contains('hidden')
  }

  /** Стадия загрузки (§15.5): pct 0..100, пока экран не погашен — иначе noop. */
  /** Заставка приглашения: один раз на сессию. Скриншоты meatview
   *  (renderCanvas, preserveDrawingBuffer) и hackview (живой netmap-SVG,
   *  если дека уже открывалась — иначе процедурная карта). */
  private ensureSplash(): Promise<void> {
    if (this.splashPromise !== null) return this.splashPromise
    this.splashPromise = (async () => {
      const url = this.el.inviteUrl.textContent || `${window.location.origin}/`
      const meat = document.getElementById('renderCanvas') as HTMLCanvasElement | null
      const svg = document.querySelector('.netmap-svg') as SVGSVGElement | null
      const hack = svg !== null ? await svgToCanvas(svg) : null
      this.splash = composeSplash(meat, hack, url)
      this.splashText = composeSplashText(this.splash, url)
      this.el.inviteShotImg.src = this.splash.toDataURL('image/png')
    })()
    return this.splashPromise
  }

  setLoading(pct: number, text: string): void {
    if (!this.loadVisible) return
    this.el.loadFill.style.width = `${Math.max(0, Math.min(100, pct))}%`
    this.el.loadStatus.textContent = text
  }

  /** Карта построена, мир готов — гасим загрузку, join уже собран под ней. */
  hideLoading(): void {
    if (!this.loadVisible) return
    this.loadVisible = false
    this.el.loadFill.style.width = '100%'
    this.el.loadStatus.textContent = t('hud.ready')
    window.setTimeout(() => this.el.loading.classList.add('gone'), 250)
  }

  setMapStatus(text: string | null): void {
    this.el.joinStatus.textContent = text ?? ''
    this.mapReady = text === null
    // Пока виден экран загрузки, статусы карты дублируем в его прогресс:
    // пользователь смотрит именно туда (§15.5).
    if (this.loadVisible) this.setLoading(text === null ? 80 : 60, text ?? t('hud.mapLoading'))
    this.refreshDeploy()
  }

  setVitals(hp: number, maxHp: number, clsLabel: string): void {
    const pct = Math.max(0, Math.min(100, (hp / Math.max(1, maxHp)) * 100))
    this.el.hpFill.style.width = `${pct}%`
    this.el.hpFill.classList.toggle('low', hp <= 30)
    this.el.hpNum.textContent = String(Math.max(0, Math.round(hp)))
    this.el.clsLabel.textContent = clsLabel
  }

  setScores(scores: readonly [number, number], timeLeftSec: number): void {
    this.el.score0.textContent = String(scores[0])
    this.el.score1.textContent = String(scores[1])
    const m = Math.floor(timeLeftSec / 60)
    const s = Math.floor(timeLeftSec % 60)
    this.el.timer.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }

  crosshairLocked(on: boolean): void {
    this.el.crosshair.classList.toggle('locked', on)
  }

  private hintText: string | null = null
  private hintProgress = -1
  private hintError = false
  private warnTimer: ReturnType<typeof setTimeout> | undefined = undefined

  /** «SPACE — ДЖЕК-ИН» над прицелом, когда хакер у терминала/радио (M2). */
  jackinHint(text: string | null, progress = -1, error = false): void {
    if (this.hintText === text && progress === this.hintProgress && error === this.hintError) return // called every frame — dedupe
    this.hintText = text
    this.hintProgress = progress
    this.hintError = error
    if (text === null) {
      this.el.jackinHint.classList.add('hidden')
    } else {
      this.el.jackinHint.textContent = text
      this.el.jackinHint.classList.remove('hidden')
      // §12.1 «дорогой вход»: фон подсказки — полоска прогресса канала
      // (заливка слева направо через CSS-var --jp, 0..1; <0 = без полоски).
      if (progress >= 0) {
        this.el.jackinHint.style.setProperty('--jp', String(Math.min(1, Math.max(0, progress))))
        this.el.jackinHint.classList.add('hv-channel')
      } else {
        this.el.jackinHint.style.removeProperty('--jp')
        this.el.jackinHint.classList.remove('hv-channel')
      }
      // не-хакер у устройства нажал «действие» — тултип мигает красным
      this.el.jackinHint.classList.toggle('hv-error', error)
    }
  }

  /** Предупреждение сервера вне деки (denied enemy_team и т.п., §12.5):
   *  красная плашка под jackinHint, гаснет сама. Повтор — рестарт таймера. */
  warn(text: string): void {
    const el = this.el.hudWarn
    if (el === null) return
    el.textContent = text
    el.classList.remove('hidden')
    if (this.warnTimer !== undefined) clearTimeout(this.warnTimer)
    this.warnTimer = setTimeout(() => el.classList.add('hidden'), 3000)
  }

  /** Канал «вскрываем сейф» (§16.6, плейтест «нужна анимация с процентами»):
   *  янтарный бар для своей команды, красный — враг вскрывает. null — скрыть. */
  setChannel(mine: boolean, text: string, prog: number): void {
    const el = this.el.hudChannel
    if (el === null) return
    el.classList.remove('hidden')
    el.classList.toggle('enemy', !mine)
    this.el.hudChannelTitle.textContent = text
    this.el.hudChannelFill.style.width = `${Math.round(Math.min(1, Math.max(0, prog)) * 100)}%`
    this.el.hudChannelPct.textContent = `${Math.round(prog * 100)}%`
  }

  hideChannel(): void {
    this.el.hudChannel?.classList.add('hidden')
  }

  /** Ноша PHYSAFE (§16.6): постоянная янтарная плашка, пока safe=true. */
  setCarry(on: boolean): void {
    const el = this.el.hudCarry
    if (el === null) return
    el.classList.toggle('hidden', !on)
    if (on) el.textContent = t('hud.carry')
  }

  /** Пул edge-индикаторов (§15.14, плейтест «треугольники по краям экрана
   *  с подписями»): маленький цветной треугольник + подпись id на краю
   *  экрана — направление на объект ВНЕ поля зрения. Пересоздания DOM нет:
   *  пул переиспользуется, лишние скрываются. */
  setNav(items: readonly { label: string; color: string; left: number; top: number; deg: number }[]): void {
    const box = this.el.hudNav
    if (box === null) return
    for (let i = 0; i < items.length; i++) {
      let el = this.navPool[i]
      if (el === undefined) {
        el = document.createElement('div')
        el.className = 'nav-ind'
        const tri = document.createElement('div')
        tri.className = 'nav-tri'
        const lab = document.createElement('div')
        lab.className = 'nav-label'
        el.append(tri, lab)
        box.append(el)
        this.navPool.push(el)
      }
      const it = items[i]
      el.classList.remove('hidden')
      el.style.left = `${it.left}px`
      el.style.top = `${it.top}px`
      const tri = el.firstElementChild as HTMLElement
      tri.style.borderBottomColor = it.color
      tri.style.transform = `rotate(${it.deg}deg)`
      ;(el.lastElementChild as HTMLElement).textContent = it.label
    }
    for (let i = items.length; i < this.navPool.length; i++) this.navPool[i].classList.add('hidden')
  }
  private navPool: HTMLElement[] = []

  /** Коды, узнанные командой (§16.4/§16.6/§16.9 codes → HUD «КОД D3: 4731
   *  · СЕЙФ: 8241»): постоянная строка — команда знает код до конца матча.
   *  Оба null — скрыть (новый матч: коды перегенерированы). */
  setCodes(door: string | null, safe: string | null): void {
    const el = this.el.hudCode
    if (el === null) return
    const parts: string[] = []
    // пустая строка — «код устарел» (codes door="" после ротации §16.5):
    // не «КОД D3: », а пропуск, плашка гаснет если и safe пуст (§15.43)
    if (door) parts.push(t('hud.codeDoor', { code: door }))
    if (safe) parts.push(t('hud.codeSafe', { code: safe }))
    if (parts.length === 0) {
      el.classList.add('hidden')
      return
    }
    el.textContent = parts.join('  ·  ')
    el.classList.remove('hidden')
  }

  /** Текущее оружие (хакер: пистолет) — рядом с HP. */
  setWeapon(text: string | null): void {
    const el = this.el.weaponTag
    if (el === null) return
    el.textContent = text ?? ''
  }

  /** Метка пропса под прицелом («SWITCH S1», «ДВЕРЬ D1 — ЗАКРЫТА»). */
  propLabel(text: string | null): void {
    this.el.propLabel.textContent = text ?? ''
  }

  /** Sniper scope overlay (auto-zoom engaged). */
  scope(on: boolean): void {
    this.el.scope.classList.toggle('hidden', !on)
  }

  /** Own team's frags get a solid team-identity chip (WhiteHat/BlackHat). */
  setTeam(team: number): void {
    this.el.score0.classList.toggle('mine', team === 0)
    this.el.score1.classList.toggle('mine', team === 1)
  }

  private rosterSig = ''

  /** Team rosters under each score: t0/t1 класс на каждом имени (WhiteHat —
   *  белое, BlackHat — чёрное на белой плашке); свой ник — жирным. */
  setRoster(all: readonly SnapPlayer[], myId: number | null): void {
    // Кооп (§18.3): дроиды — не участники ростера
    const players = all.filter((p) => p.droid === undefined)
    // класс в сигнатуре: смена класса должна перерисовать ростер
    const sig = players.map((p) => `${p.team}:${p.name}:${p.cls}:${p.alive ? 1 : 0}`).join('|')
    if (sig === this.rosterSig) return
    this.rosterSig = sig
    const clsLabel = (k: string): string => CLASSES.find((c) => c.key === k)?.label ?? k
    const cols = [this.el.roster0, this.el.roster1]
    for (const col of cols) col.textContent = ''
    for (const team of [0, 1] as const) {
      for (const p of players) {
        if (p.team !== team) continue
        const s = document.createElement('span')
        s.classList.add(`t${team}`)
        if (p.id === myId) {
          s.className = 'me'
          s.textContent = `▸ ${p.name} · ${clsLabel(p.cls)}`
        } else {
          s.textContent = `${p.name} · ${clsLabel(p.cls)}`
          if (!p.alive) s.classList.add('dead')
        }
        cols[team].append(s)
      }
    }
  }

  /** White X burst around the crosshair: my shot landed (from shot events). */
  hitmarker(): void {
    this.el.hitmarker.classList.remove('on')
    void this.el.hitmarker.offsetWidth // restart the CSS animation
    this.el.hitmarker.classList.add('on')
  }

  /** Red vignette: the local player just lost HP (hp dropped in a snapshot). */
  damageFlash(): void {
    this.el.dmg.classList.remove('on')
    void this.el.dmg.offsetWidth
    this.el.dmg.classList.add('on')
  }

  private regenTimer: ReturnType<typeof setTimeout> | undefined = undefined

  /** Реген HP (кооп §18.1): пока сервер прибавляет здоровье (+8 HP/с спустя
   *  6 с без урона), блок полоски жизни мигает. Вызывается на каждый прирост
   *  HP в снапшоте; класс снимается через полсекунды после последнего. */
  regenPulse(): void {
    this.el.hpFill.classList.add('regen')
    this.el.hpNum.classList.add('regen')
    clearTimeout(this.regenTimer)
    this.regenTimer = setTimeout(() => {
      this.el.hpFill.classList.remove('regen')
      this.el.hpNum.classList.remove('regen')
    }, 600)
  }

  killfeed(killer: string, killerTeam: number, victim: string, victimTeam: number): void {
    this.pushKillfeedRow('kf', `t${killerTeam}`, killer, victim, victimTeam)
  }

  /** Смерть от ловушки/среды (M4 §14.2): «ЛОВУШКА» вместо имени — убийства
   *  нет (FF ON, счёт не двигается), строка ядовито-зелёная, жертва — своим. */
  killfeedEnv(victim: string, victimTeam: number): void {
    this.pushKillfeedRow('kf env', 'env', t('hud.killfeed.trap'), victim, victimTeam, '#7dff50')
  }

  private pushKillfeedRow(
    rowCls: string,
    killerCls: string,
    killer: string,
    victim: string,
    victimTeam: number,
    killerColor?: string,
  ): void {
    const row = document.createElement('div')
    row.className = rowCls
    const k = document.createElement('span')
    k.className = killerCls
    if (killerColor !== undefined) {
      // inline: таблица стилей живёт в index.html (вне src/), а газ без
      // акцентного цвета сливался бы с обычным киллфидом
      k.style.color = killerColor
      k.style.textShadow = '0 0 8px rgba(125, 255, 80, 0.6)'
    }
    k.textContent = killer
    const arrow = document.createElement('span')
    arrow.className = 'arrow'
    arrow.textContent = ' ▸ '
    const v = document.createElement('span')
    v.className = `t${victimTeam}`
    v.textContent = victim
    row.append(k, arrow, v)
    this.pushKillfeed(row)
  }

  /** Сработал watcher (M3 §13.3): янтарная строка в киллфиде — хакер не в деке. */
  alert(text: string): void {
    const row = document.createElement('div')
    row.className = 'kf watcher'
    row.textContent = text
    this.pushKillfeed(row)
  }

  /** Строка в топ киллфида с отсечкой хвоста и поздним fade-удалением. */
  private pushKillfeed(row: HTMLDivElement): void {
    this.el.killfeed.prepend(row)
    while (this.el.killfeed.children.length > KILLFEED_ROWS) {
      this.el.killfeed.lastElementChild?.remove()
    }
    window.setTimeout(() => {
      row.classList.add('fade')
      window.setTimeout(() => row.remove(), 700)
    }, KILLFEED_FADE_MS)
  }

  showDeath(killer: string, respawnAtMs: number, lastCls: Cls): void {
    // На touch карточки смерти листать некогда (и непонятно, что они решают):
    // предвыбираем текущий класс, иначе молча возрождаешься assault'ом и
    // джек-ин «пропадает» (§15.5). Десктопное поведение не меняем.
    if (IS_TOUCH) {
      this.deathCls = lastCls
      for (const c of this.el.deathCards.querySelectorAll<HTMLElement>('.card')) {
        c.classList.toggle('selected', c.dataset.cls === lastCls)
      }
    }
    this.deathActive = true
    this.deathReady = false
    this.respawnAtMs = respawnAtMs
    this.el.deathTitle.textContent = t('hud.death', { killer })
    this.el.deathCount.textContent = '5'
    this.el.deathCards.classList.add('hidden')
    this.el.respawn.classList.add('hidden')
    this.el.respawn.disabled = false
    this.el.death.classList.remove('hidden')
  }

  hideDeath(): void {
    if (!this.deathActive) return
    this.deathActive = false
    this.el.death.classList.add('hidden')
  }

  showEnd(
    winner: number,
    scores: readonly [number, number],
    onDone: () => void,
    reason?: string | null,
    players?: readonly { n: string; t: number; f: number }[],
  ): void {
    this.endActive = true
    this.onEndDone = onDone
    this.endUntilMs = Date.now() + END_RESTART_MS
    // плейтест: «Результат: Победа <команда> \ ничья» — явно, словом
    // Кооп (§18.8): одна команда — итог спуска, а не «победа WhiteHat»
    this.el.endTitle.textContent =
      gameMode() === 'coop'
        ? winner === 0
          ? t('hud.end.coopWin')
          : t('hud.end.coopFail')
        : winner === 0 || winner === 1
          ? t('hud.end.win', { team: TEAM_END_LABEL[winner] })
          : t('hud.end.draw')
    // ЧТО извлекли (extract) — лорная строка под счётом
    this.el.endReason.textContent = reason ?? ''
    this.el.endReason.classList.toggle('hidden', !reason)
    // таблица фрагов по игрокам (плейтест: «раскрывается с таблицей»)
    const rows = (players ?? []).map((p, i) => {
      const row = document.createElement('div')
      row.className = `end-row t${p.t}`
      row.style.animationDelay = `${0.15 + i * 0.08}s`
      row.append(
        Object.assign(document.createElement('span'), { textContent: `${i + 1}. ${p.n}` }),
        Object.assign(document.createElement('span'), { textContent: String(p.f) }),
      )
      return row
    })
    this.el.endTable.replaceChildren(...rows)
    this.el.endTable.classList.toggle('hidden', rows.length === 0)
    this.el.endTitle.className =
      winner === 0 || winner === 1 ? `end-title t${winner}` : 'end-title'
    this.el.endScore.innerHTML = `<span class="t0">${scores[0]}</span> : <span class="t1">${scores[1]}</span>`
    this.el.endCount.textContent = String(END_RESTART_MS / 1000)
    this.el.end.classList.remove('hidden')
  }

  hideEnd(): void {
    if (!this.endActive) return
    this.endActive = false
    this.el.end.classList.add('hidden')
    this.hideCrawl() // рестарт не ждёт титров
    const done = this.onEndDone
    this.onEndDone = null
    done?.()
  }

  /** Печать протокола extract-победы: строки телетайпом (интервал ~0.8 с),
   *  лист прижат к низу — новые строки выезжают снизу, старые уходят вверх.
   *  Скип — любая клавиша/клик (или рестарт). */
  showCrawl(): void {
    if (!this.el.crawl.classList.contains('hidden')) return
    this.el.crawlText.replaceChildren()
    this.el.crawl.classList.remove('hidden')
    const cursor = document.createElement('span')
    cursor.className = 'cl-cursor'
    this.el.crawlText.append(cursor)
    let i = 0
    const step = (): void => {
      if (i >= CRAWL_LINES.length) return
      const l = CRAWL_LINES[i++]
      const row = document.createElement('span')
      // cl-row: каждая запись источника — отдельная строка экрана (плейтест
      // 2026-11-26: inline-склеивание давало «001КОНТЕЙНЕР» и «строк,каждая»)
      row.className = 'cl-row' + (l.cls !== undefined ? ' ' + l.cls : '')
      row.textContent = l.text === '' && l.cls === undefined ? ' ' : l.text
      cursor.remove()
      row.append(cursor) // курсор ВНУТРИ ряда: ряды block — иначе уехал бы на строку ниже
      this.el.crawlText.append(row)
    }
    step() // первая строка — сразу, экран не пустой
    window.clearInterval(this.crawlTimer)
    this.crawlTimer = window.setInterval(step, 800)
    // допечатка ~17 с + прочитать хвост; рестарт гасит принудительно
    window.setTimeout(() => window.clearInterval(this.crawlTimer), CRAWL_LINES.length * 800 + 400)
  }

  hideCrawl(): void {
    window.clearInterval(this.crawlTimer)
    window.clearTimeout(this.crawlTimer)
    this.el.crawl.classList.add('hidden')
  }

  stats(s: NetStats): void {
    const label = { connecting: 'CONNECTING…', open: 'ONLINE', closed: 'OFFLINE' }[s.status]
    this.el.status.textContent = label
    this.el.status.className = `status-${s.status}`
    this.el.tick.textContent = s.tick > 0 ? String(s.tick) : '—'
    this.el.players.textContent = s.players > 0 ? String(s.players) : '—'
    this.el.rtt.textContent = s.rttMs !== null ? `${s.rttMs} ms` : '—'
    this.el.snaps.textContent = s.snapsPerSec > 0 ? String(s.snapsPerSec) : '—'
  }

  /** Per-frame countdowns (death timer on the server clock, end timer local). */
  tick(serverNowMs: number): void {
    if (this.deathActive && !this.deathReady) {
      const remain = Math.max(0, this.respawnAtMs - serverNowMs)
      if (remain > 0) {
        this.el.deathCount.textContent = String(Math.ceil(remain / 1000))
      } else {
        this.deathReady = true
        this.el.deathCount.textContent = t('hud.readyShort')
        this.el.deathCards.classList.remove('hidden')
        this.el.respawn.classList.remove('hidden')
      }
    }
    if (this.endActive) {
      const remain = Math.max(0, this.endUntilMs - Date.now())
      this.el.endCount.textContent = String(Math.ceil(remain / 1000))
      // CRT-рестарт (плейтест «выключение экрана белый шум сжимается в
      // точку… а потом бац»): за ~0.9 с до конца отрисовываем выключение —
      // «бац» попадает ровно на старт нового матча
      if (remain <= 900 && this.onCrtOff !== null) {
        const cb = this.onCrtOff
        this.onCrtOff = null // один раз
        cb()
      }
      if (remain <= 0) this.hideEnd()
    }
  }

  /** CRT-выключение перед рестартом (§16.6 end-анимация), ставит main.ts. */
  // tsuka-ignore[field-leak]: колбэк подключается main.ts один раз при старте; меняет его только сам Hud (сброс после срабатывания)
  onCrtOff: (() => void) | null = null
}
