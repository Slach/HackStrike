// Top-down minimap (DOM canvas, GDD §4): map walls from /api/map, live
// allies as dots, the local player as a yaw-rotated arrow, cyber props as
// small glyphs (M2: terminal/radio/switch, doors colored by open state).
// Enemies are deliberately never drawn in M1.
// Cyber layer (M3 §13.8): scan-revealed devices with links, ownership and
// M3 status halos over the physical map — hacker only, key C toggles it.

import type { MapWorld, WallRect } from './map'
import { teamCss, teamEdgeCss } from './players'

export interface MiniAlly {
  x: number
  z: number
}

/** Метка «враг замечен» (M6 §17): пеленг выстрела (сектор на стрелка) или
 *  враг под союзной камерой (затухающая точка). alpha — гашение TTL. */
export interface MiniMark {
  x: number
  z: number
  kind: 'report' | 'cam'
  alpha: number
  /** report: направление НА стрелка (рад, конвенция yaw) — рисуем шеврон. */
  yaw?: number
}

export interface MiniSelf {
  x: number
  z: number
  /** Высота — этаж для фильтра слоёв карты (§13.8, плейтест: карта 1 этажа
   *  показывалась на втором). Необязательна: тесты/старые вызовы — 0. */
  y?: number
  yaw: number
}

export type MiniPropKind = 'terminal' | 'radio' | 'switch' | 'door' | 'camera' | 'gas' | 'fire' | 'valve' | 'srv' | 'keypad' | 'safe' | 'physafe' | 'liftbtn' | 'emp' | 'relay' | 'bridge' | 'droidport' | 'archive' | 'core' | 'sign' | 'arch' | 'lamp' | 'car' | 'crate' | 'stripe' | 'breaker' | 'turret' | 'mine' | 'zap' | 'laser' | 'crusher' | 'drain' | 'emptrap' | 'flood' | 'compactor' | 'trapdoor'

export interface MiniProp {
  x: number
  z: number
  kind: MiniPropKind
  open?: boolean // дверь / газ / водяной клапан (§14.6.1); для fire = «потушен»
  axis?: 'x' | 'z' // ориентация двери
  len?: number
  y?: number // кооп: этаж пропса (фильтр по этажу игрока)
}

/** Раскрытое portscan'ом устройство для кибер-слоя (M3 §13.8). */
export interface MiniCyberDev {
  id: string
  x: number
  z: number
  /** Высота (этаж) — фильтр слоя по этажу игрока в коопе (§13.8): этажи
   *  стоят по Y, миникарта сверху — чужие этажи проецировались бы в те же
   *  пиксели и кибер-слой превращался в лабиринт (баг owner 2026-12-20). */
  y?: number
  kind: MiniPropKind
  owner: number | null
  links: readonly string[]
  vulned?: boolean
  watched?: boolean
  firewalled?: boolean
  firewalledBy?: number // хозяин фильтра (§13.5): цвет бейджа свой/союзный/чужой
  antivirused?: boolean
}

/** Кибер-слой миникарты (§13.8): только раскрытое МОИМ portscan'ом. */
export interface MiniCyber {
  myId: number | null
  ownTeam: number
  teamOf: (playerId: number) => number | null
  devices: readonly MiniCyberDev[]
}

// Цвета кибер-слоя — зафиксированы в ГДД §13.8, консистентны с SVG-картой
// сети деки (index.html .svg-*).
const CYBER_WIRE = 'rgba(55,255,155,0.35)' // кабель — сплошная
const CYBER_WIRELESS = 'rgba(255,210,55,0.5)' // радио — пунктир
const CYBER_VISION_FILL = 'rgba(55,255,155,0.08)' // зона видимости своей камеры
const CYBER_VISION_EDGE = 'rgba(55,255,155,0.35)'
const CAM_VISION_RADIUS = 12 // м, ГДД §13.7

export class Minimap {
  private ctx: CanvasRenderingContext2D
  private rects: readonly WallRect[]
  private w = 0 // выставляет fit()
  private h = 0 // выставляет fit()
  private scale = 0 // выставляет fit()
  private offX = 0 // выставляет fit()
  private offY = 0 // выставляет fit()
  private world: MapWorld
  private dpr: number
  private observer: ResizeObserver

  constructor(canvas: HTMLCanvasElement, world: MapWorld) {
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('minimap: no 2d context')
    this.ctx = ctx
    this.world = world
    this.rects = world.wallRects
    this.dpr = 1
    this.fit()
    // размер задаёт CSS (на десктопе — от окна, ГДД §4): холст под него
    // подстраивается с учётом плотности пикселей, иначе растянутая картинка
    // мыльная
    this.observer = new ResizeObserver(() => this.fit())
    this.observer.observe(canvas)
  }

  // fit — backing-холст по текущему CSS-размеру × dpr; координаты рисования
  // остаются в CSS-пикселях (setTransform в draw).
  private fit(): void {
    const canvas = this.ctx.canvas
    const w = canvas.clientWidth || canvas.width
    const h = canvas.clientHeight || w
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, Math.round(w * this.dpr))
    canvas.height = Math.max(1, Math.round(h * this.dpr))
    this.w = w
    this.h = h
    const pad = 6
    const [bx, , bz] = this.world.bounds
    this.scale = Math.min(
      (this.w - pad * 2) / Math.max(bx, 1),
      (this.h - pad * 2) / Math.max(bz, 1),
    )
    this.offX = (this.w - bx * this.scale) / 2
    this.offY = (this.h - bz * this.scale) / 2
  }

  draw(
    me: MiniSelf | null,
    allies: readonly MiniAlly[],
    myTeam: number,
    props: readonly MiniProp[] = [],
    cyber: MiniCyber | null = null,
    marks: readonly MiniMark[] = [],
  ): void {
    // Этаж игрока (плейтест: «миникарта показывает первый этаж хотя я уже
    // ушёл на второй»): слой карты выше STAIR_TOP (1 этаж < 8 < 2 этаж).
    const myY = me?.y ?? 0
    const floorLo = myY >= 7.5 ? 7.5 : -1
    // Кооп (ГДД §18.2): десять этажей — показываем диапазон помещения
    // текущего этажа (floorSpan); арена — прежний порог 7.5.
    const span = this.world.floorSpan(myY)
    const ctx = this.ctx
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.fillStyle = 'rgba(2,10,6,0.92)'
    ctx.fillRect(0, 0, this.w, this.h)
    ctx.lineWidth = 1
    for (const r of this.rects) {
      if (!r.stair && span !== null && (r.y1 <= span.lo || r.y0 >= span.hi)) continue
      if (r.stair ? false : r.y0 >= 7.5 && floorLo < 7.5) continue
      if (r.stair ? false : r.y0 < 7.5 && floorLo >= 7.5) continue
      const x = this.px(r.x0)
      const y = this.pz(r.z0)
      const rw = (r.x1 - r.x0) * this.scale
      const rh = (r.z1 - r.z0) * this.scale
      if (r.stair) {
        ctx.fillStyle = 'rgba(55,255,155,0.06)'
        ctx.fillRect(x, y, rw, rh)
      } else {
        ctx.fillStyle = 'rgba(55,255,155,0.16)'
        ctx.strokeStyle = 'rgba(55,255,155,0.45)'
        ctx.fillRect(x, y, rw, rh)
        ctx.strokeRect(x, y, rw, rh)
      }
    }
    // Кооп (§13.8, баг owner 2026-12-20 «миникарта перегружена»): этажи
    // стоят по Y, а миникарта рисуется сверху — без фильтра устройства всех
    // десяти этажей проецировались бы в одни и те же пиксели (кольца
    // владения, кабели, ореолы и зоны камер в одну кучу). Как пропсы —
    // только диапазон текущего этажа; арена (span=null) без фильтра.
    const cyberDev =
      cyber === null
        ? []
        : cyber.devices.filter((d) => d.y === undefined || (span !== null && d.y >= span.lo - 1.2 && d.y <= span.hi + 1.2))
    if (cyber !== null) this.drawCyberVisionZones(cyber, cyberDev)
    if (cyber !== null) this.drawCyberLinks(cyberDev)
    this.drawProps(props, span)
    if (cyber !== null) this.drawCyberStatus(cyber, cyberDev)
    // Союзники — заливка цветом команды + контрастная обводка (BlackHat —
    // чёрный дот с белой обводкой, иначе не виден на тёмной карте).
    ctx.fillStyle = teamCss(myTeam)
    ctx.strokeStyle = teamEdgeCss(myTeam)
    for (const a of allies) {
      ctx.beginPath()
      ctx.arc(this.px(a.x), this.pz(a.z), 3, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
    }
    // §17: враги замечены — пеленг (шеврон на стрелка) и камерные точки.
    for (const m of marks) {
      const a = Math.max(0, Math.min(1, m.alpha))
      if (a <= 0.02) continue
      const x = this.px(m.x)
      const y = this.pz(m.z)
      if (m.kind === 'report') {
        ctx.save()
        ctx.translate(x, y)
        ctx.rotate(-(m.yaw ?? 0))
        ctx.strokeStyle = `rgba(255, 210, 80, ${0.9 * a})`
        ctx.fillStyle = `rgba(255, 210, 80, ${0.35 * a})`
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(0, -6)
        ctx.lineTo(4.5, 3)
        ctx.lineTo(0, 1)
        ctx.lineTo(-4.5, 3)
        ctx.closePath()
        ctx.fill()
        ctx.stroke()
        ctx.restore()
      } else {
        ctx.strokeStyle = `rgba(255, 96, 120, ${0.85 * a})`
        ctx.fillStyle = `rgba(255, 96, 120, ${0.28 * a})`
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.arc(x, y, 3.5, 0, Math.PI * 2)
        ctx.fill()
        ctx.stroke()
      }
    }
    if (me !== null) {
      ctx.save()
      ctx.translate(this.px(me.x), this.pz(me.z))
      ctx.rotate(Math.PI - me.yaw) // yaw 0 = +Z; minimap is north-up (-Z)
      ctx.fillStyle = '#eafff3'
      ctx.strokeStyle = 'rgba(55,255,155,0.9)'
      ctx.beginPath()
      ctx.moveTo(0, -7)
      ctx.lineTo(-5, 5)
      ctx.lineTo(5, 5)
      ctx.closePath()
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }
  }

  /** Глифы пропсов: T/R/S и дверь линией (цвет = open/closed). */
  private drawProps(props: readonly MiniProp[], span: { lo: number; hi: number } | null): void {
    const ctx = this.ctx
    for (const p of props) {
      // Кооп: пропсы только текущего этажа (десять этажей не накладываются)
      if (span !== null && p.y !== undefined && (p.y < span.lo - 1.2 || p.y > span.hi + 1.2)) continue
      const x = this.px(p.x)
      const y = this.pz(p.z)
      if (p.kind === 'door') {
        const open = p.open === true
        const alongZ = p.axis === 'z'
        const len = Math.max(6, (p.len ?? 1.6) * this.scale)
        ctx.strokeStyle = open ? 'rgba(55,255,155,0.95)' : 'rgba(200,208,204,0.8)'
        ctx.lineWidth = 2.5
        ctx.beginPath()
        if (alongZ) {
          ctx.moveTo(x, y - len / 2)
          ctx.lineTo(x, y + len / 2)
        } else {
          ctx.moveTo(x - len / 2, y)
          ctx.lineTo(x + len / 2, y)
        }
        ctx.stroke()
        continue
      }
      ctx.lineWidth = 1
      if (p.kind === 'terminal') {
        ctx.fillStyle = 'rgba(55,255,155,0.28)'
        ctx.strokeStyle = 'rgba(55,255,155,0.95)'
        ctx.fillRect(x - 3, y - 3, 6, 6)
        ctx.strokeRect(x - 3.5, y - 3.5, 7, 7)
      } else if (p.kind === 'radio') {
        ctx.strokeStyle = 'rgba(255,77,210,0.9)'
        ctx.beginPath()
        ctx.arc(x, y, 4, 0, Math.PI * 2)
        ctx.stroke()
        ctx.fillStyle = 'rgba(255,77,210,0.9)'
        ctx.beginPath()
        ctx.arc(x, y, 1.2, 0, Math.PI * 2)
        ctx.fill()
      } else if (p.kind === 'camera') {
        // камера (M3 §13.7): «глаз» — кольцо с точкой; зона видимости на
        // миникарте — объект M6, сейчас только маркер устройства.
        ctx.strokeStyle = 'rgba(120,230,255,0.9)'
        ctx.beginPath()
        ctx.arc(x, y, 4, 0, Math.PI * 2)
        ctx.stroke()
        ctx.fillStyle = 'rgba(120,230,255,0.9)'
        ctx.beginPath()
        ctx.arc(x, y, 1.4, 0, Math.PI * 2)
        ctx.fill()
      } else if (p.kind === 'gas') {
        // газ (M4 §14.2): ромб с точкой — форма switch'а, цвет состояния:
        // закрытый клапан тусклый, открытый (газ идёт) яркий ядовито-зелёный
        const open = p.open === true
        ctx.strokeStyle = open ? '#7dff50' : '#2b7a4b'
        ctx.beginPath()
        ctx.moveTo(x, y - 4.5)
        ctx.lineTo(x + 4.5, y)
        ctx.lineTo(x, y + 4.5)
        ctx.lineTo(x - 4.5, y)
        ctx.closePath()
        ctx.stroke()
        ctx.fillStyle = open ? '#7dff50' : '#2b7a4b'
        ctx.beginPath()
        ctx.arc(x, y, 1.2, 0, Math.PI * 2)
        ctx.fill()
      } else if (p.kind === 'fire') {
        // огонь (M4 §14.6.1): короткая полоса — оранжевая пока горит,
        // тёмная когда потушена (вода идёт)
        const out = p.open === true
        ctx.strokeStyle = out ? 'rgba(26,35,42,0.9)' : 'rgba(255,106,46,0.95)'
        ctx.lineWidth = 2.5
        ctx.beginPath()
        ctx.moveTo(x - 4, y)
        ctx.lineTo(x + 4, y)
        ctx.stroke()
      } else if (p.kind === 'valve') {
        // водяной клапан (§14.6.1): кольцо с точкой как камера, голубой —
        // «вода»; ярче, когда вода идёт (полосы потушены)
        const open = p.open === true
        const c = open ? 'rgba(95,215,255,0.95)' : 'rgba(95,215,255,0.45)'
        ctx.strokeStyle = c
        ctx.beginPath()
        ctx.arc(x, y, 4, 0, Math.PI * 2)
        ctx.stroke()
        ctx.fillStyle = c
        ctx.beginPath()
        ctx.arc(x, y, 1.4, 0, Math.PI * 2)
        ctx.fill()
      } else if (p.kind === 'breaker') {
        // рубильник (§18.4): квадрат-щиток, жёлтый когда питание включено
        ctx.fillStyle = p.open === true ? 'rgba(255,204,77,0.95)' : 'rgba(120,90,30,0.8)'
        ctx.fillRect(x - 3, y - 3, 6, 6)
      } else if (p.kind === 'srv') {
        // SRV (§16.5): двойной квадрат-стойка, голубовато-белый
        ctx.fillStyle = 'rgba(230,245,255,0.25)'
        ctx.strokeStyle = 'rgba(230,245,255,0.95)'
        ctx.fillRect(x - 4, y - 5, 8, 10)
        ctx.strokeRect(x - 4.5, y - 5.5, 9, 11)
        ctx.strokeRect(x - 2, y - 3, 4, 6)
      } else if (p.kind === 'safe') {
        // NETSAFE (§16.6): квадрат с точкой-замком, приглушённый синий
        ctx.strokeStyle = 'rgba(95,180,255,0.9)'
        ctx.strokeRect(x - 4, y - 4, 8, 8)
        ctx.fillStyle = 'rgba(95,180,255,0.9)'
        ctx.beginPath()
        ctx.arc(x, y, 1.4, 0, Math.PI * 2)
        ctx.fill()
      } else if (p.kind === 'liftbtn') {
        // §16.12: кнопка лифта — белый треугольник вниз (спуск)
        ctx.strokeStyle = 'rgba(240,244,248,0.9)'
        ctx.beginPath()
        ctx.moveTo(x - 3.5, y - 3.5)
        ctx.lineTo(x + 3.5, y - 3.5)
        ctx.lineTo(x, y + 4)
        ctx.closePath()
        ctx.stroke()
      } else if (p.kind === 'physafe') {
        // PHYSAFE (§16.6): янтарный квадрат — гонка за сейф видна всей команде
        ctx.strokeStyle = 'rgba(255,200,55,0.95)'
        ctx.strokeRect(x - 4, y - 4, 8, 8)
        ctx.fillStyle = 'rgba(255,200,55,0.95)'
        ctx.fillRect(x - 1.5, y - 1.5, 3, 3)
      } else if (p.kind === 'core') {
        // Кооп §18.8: ядро — красный ромб с заливкой (цель спуска)
        ctx.strokeStyle = 'rgba(255,77,94,0.95)'
        ctx.fillStyle = 'rgba(255,77,94,0.35)'
        ctx.beginPath()
        ctx.moveTo(x, y - 7)
        ctx.lineTo(x + 7, y)
        ctx.lineTo(x, y + 7)
        ctx.lineTo(x - 7, y)
        ctx.closePath()
        ctx.fill()
        ctx.stroke()
      } else if (p.kind === 'archive') {
        // Кооп §18.9: терминал-архив — янтарный квадрат с точкой
        ctx.strokeStyle = 'rgba(255,170,60,0.95)'
        ctx.strokeRect(x - 4, y - 4, 8, 8)
        ctx.fillStyle = 'rgba(255,170,60,0.95)'
        ctx.fillRect(x - 1.5, y - 1.5, 3, 3)
      } else if (p.kind === 'emp') {
        // Кооп §18.6: ЭМИ-излучатель — ромб в пурпуре
        ctx.strokeStyle = 'rgba(255,120,220,0.95)'
        ctx.beginPath()
        ctx.moveTo(x, y - 5)
        ctx.lineTo(x + 5, y)
        ctx.lineTo(x, y + 5)
        ctx.lineTo(x - 5, y)
        ctx.closePath()
        ctx.stroke()
      } else {
        // switch: ромб
        ctx.strokeStyle = 'rgba(255,210,55,0.9)'
        ctx.beginPath()
        ctx.moveTo(x, y - 4.5)
        ctx.lineTo(x + 4.5, y)
        ctx.lineTo(x, y + 4.5)
        ctx.lineTo(x - 4.5, y)
        ctx.closePath()
        ctx.stroke()
      }
    }
  }

  /** Кибер-слой (§13.8): зоны видимости СВОИХ камер — под контентом. */
  private drawCyberVisionZones(cyber: MiniCyber, devices: readonly MiniCyberDev[]): void {
    const ctx = this.ctx
    for (const d of devices) {
      if (d.kind !== 'camera' || d.owner === null || d.owner !== cyber.myId) continue
      const r = CAM_VISION_RADIUS * this.scale
      ctx.fillStyle = CYBER_VISION_FILL
      ctx.beginPath()
      ctx.arc(this.px(d.x), this.pz(d.z), r, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = CYBER_VISION_EDGE
      ctx.lineWidth = 1
      ctx.stroke()
    }
  }

  /** Связи раскрытых устройств (дедуп по паре): кабель сплошной, радио пунктир. */
  private drawCyberLinks(devices: readonly MiniCyberDev[]): void {
    const ctx = this.ctx
    // byId — только устройства этажа: связи на чужой этаж отсеиваются сами.
    const byId = new Map(devices.map((d): [string, MiniCyberDev] => [d.id, d]))
    const seen = new Set<string>()
    ctx.lineWidth = 1
    for (const d of devices) {
      for (const l of d.links) {
        const o = byId.get(l)
        if (o === undefined) continue
        const key = d.id < o.id ? `${d.id}|${o.id}` : `${o.id}|${d.id}`
        if (seen.has(key)) continue
        seen.add(key)
        const wireless = d.kind === 'radio' || o.kind === 'radio'
        ctx.strokeStyle = wireless ? CYBER_WIRELESS : CYBER_WIRE
        ctx.setLineDash(wireless ? [2, 4] : [])
        ctx.beginPath()
        ctx.moveTo(this.px(d.x), this.pz(d.z))
        ctx.lineTo(this.px(o.x), this.pz(o.z))
        ctx.stroke()
      }
    }
    ctx.setLineDash([])
  }

  /** Владение (кольцо цвета команды) + статусы M3 (ореолы как в деке). */
  private drawCyberStatus(cyber: MiniCyber, devices: readonly MiniCyberDev[]): void {
    const ctx = this.ctx
    for (const d of devices) {
      const x = this.px(d.x)
      const y = this.pz(d.z)
      if (d.owner !== null) {
        ctx.strokeStyle =
          d.owner === cyber.myId || cyber.teamOf(d.owner) === cyber.ownTeam ? '#ffffff' : '#ff4d5e'
        ctx.lineWidth = d.owner === cyber.myId ? 2.5 : 2
        ctx.setLineDash([])
        ctx.beginPath()
        ctx.arc(x, y, 7, 0, Math.PI * 2)
        ctx.stroke()
      }
      const halo = (r: number, color: string, dash: readonly number[]): void => {
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        ctx.setLineDash([...dash])
        ctx.beginPath()
        ctx.arc(x, y, r, 0, Math.PI * 2)
        ctx.stroke()
      }
      if (d.vulned === true) halo(6, '#ffd237', [])
      if (d.watched === true) halo(10, '#ff9f43', [3, 3])
      // firewall (§13.5): ореол + бейдж «FW», цвет по firewalledBy —
      // свой/союзный голубой, чужой маджента.
      if (d.firewalled === true) {
        const by = d.firewalledBy ?? null
        const own =
          by !== null && (by === cyber.myId || (cyber.teamOf(by) !== null && cyber.teamOf(by) === cyber.ownTeam))
        const color = own ? '#5fd7ff' : '#ff4d5e'
        halo(9, color, [2, 4])
        ctx.fillStyle = color
        ctx.font = '6px monospace'
        ctx.textAlign = 'center'
        ctx.fillText('FW', x, y - 13)
      }
      if (d.antivirused === true) halo(11, '#c792ea', [5, 3])
      ctx.setLineDash([])
    }
  }

  private px(x: number): number {
    return this.offX + x * this.scale
  }

  private pz(z: number): number {
    return this.offY + z * this.scale
  }
}
