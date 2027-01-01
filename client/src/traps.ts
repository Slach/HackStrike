// Ловушки коопа (ГДД §18.8): корпуса ловушек и их жизнь по снапшоту.
// Модуль PropsView (props.ts) строит меши из /api/map и двигает их по
// snap.props: фаза st (idle|warn|strike|hold|recover) — телеграф в warn
// (янтарная пульсация зоны), удар — красная зона. У каждой ловушки — ЗОНА
// поражения рамкой на полу (floorY из карты): в покое тусклая, чтобы было
// видно, где опасно ещё до срабатывания. dead — обгоревший корпус, off —
// обесточена (индикаторы погашены). Babylon — точечные импорты.

import { Mesh } from '@babylonjs/core/Meshes/mesh'
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder'
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial'
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color'
import type { Scene } from '@babylonjs/core/scene'

export interface TrapProp {
  id: string
  kind: 'crusher' | 'trapdoor' | 'compactor' | 'mine' | 'turret' | 'zap' | 'laser' | 'emptrap' | 'flood'
  pos: [number, number, number]
  size: [number, number, number]
  yaw: number
  axis: 'x' | 'z'
  style: string
}

/** Что рисует каждый тип: тело, зона поражения на полу, подвижные части. */
interface TrapView {
  body: Mesh[]
  zone: Mesh[] // рамка (4 бруса) + заливка на полу — материал по фазе
  column?: Mesh // дробитель: столб под плитой — виден в телеграфе и ударе
  beacon?: Mesh // маяк телеграфа для прочих ловушек (виден издалека)
  parts: Mesh[] // всё, что чернеет при dead
  floor: number
  lastDead: boolean
  slab?: Mesh // дробитель — плита
  panel?: Mesh // люк — панель пола
  walls?: [Mesh, Mesh] // компактор — стенки
  water?: Mesh // затопление — объём воды
  led?: Mesh // турель/лазер/ЭМИ — индикатор
}

// Кромки корпусов (§18.8, ред. 2027-01-01, плейтест: «чёрный блок лежащий
// на лестнице… никакой фазы там не видно»): тело ловушки почти чёрное, в
// темноте подвала плита дробителя не читалась — ни форма, ни фаза. Теперь у
// корпусов грани, как у стен (map.ts), а у плиты дробителя кромка — по фазе:
// покой — тускло-янтарная, телеграф — янтарная, удар — красная.
const EDGE_WORLD = new Color4(0.22, 1.0, 0.6, 0.5)
const EDGE_CRUSH_IDLE = new Color4(1.0, 0.62, 0.08, 0.65)
const EDGE_CRUSH_WARN = new Color4(1.0, 0.62, 0.08, 0.95)
const EDGE_CRUSH_STRIKE = new Color4(1.0, 0.16, 0.12, 1.0)
const EDGE_OFF = new Color4(0.25, 0.25, 0.25, 0.35)

const TRAP_COLOR: Record<string, [number, number, number]> = {
  body: [0.03, 0.035, 0.04],
  warn: [1.0, 0.62, 0.08],
  strike: [1.0, 0.16, 0.12],
  idle: [0.2, 0.42, 0.3],
}

export class TrapViews {
  private readonly views = new Map<string, TrapView>()
  private readonly byId = new Map<string, TrapProp>()
  private readonly mats: Record<string, StandardMaterial>

  constructor(private readonly scene: Scene, private readonly floorY: (y: number) => number) {
    const mk = (name: string, c: [number, number, number], glow: number): StandardMaterial => {
      const m = new StandardMaterial(`trap.${name}`, scene)
      m.diffuseColor = new Color3(c[0] * 0.6, c[1] * 0.6, c[2] * 0.6)
      m.emissiveColor = new Color3(c[0] * glow, c[1] * glow, c[2] * glow)
      m.specularColor = Color3.Black()
      return m
    }
    this.mats = {
      body: mk('body', TRAP_COLOR.body, 0.2),
      // дробитель (§18.8, рев. 2027-01-01): плита-пресс видна всегда — в покое
      // янтарная, в телеграфе мигает/дрожит, в ударе красная
      crushIdle: mk('crushIdle', TRAP_COLOR.warn, 0.35),
      warn: mk('warn', TRAP_COLOR.warn, 0.9),
      strike: mk('strike', TRAP_COLOR.strike, 1.0),
      idle: mk('idle', TRAP_COLOR.idle, 0.35),
      water: mk('water', [0.1, 0.45, 0.8], 0.25),
      char: mk('char', [0.02, 0.02, 0.02], 0), // обгоревший корпус разбитой ловушки
    }
    this.mats.water.alpha = 0.45
    // зоны: рамка и заливка — свои материалы (альфа анимируется в update)
    this.mats.zoneIdle = this.zoneMat('zoneIdle', TRAP_COLOR.idle)
    this.mats.zoneWarn = this.zoneMat('zoneWarn', TRAP_COLOR.warn)
    this.mats.zoneStrike = this.zoneMat('zoneStrike', TRAP_COLOR.strike)
    // дробитель: янтарная зона и столб поражения видны и в покое
    this.mats.zoneCrushIdle = this.zoneMat('zoneCrushIdle', TRAP_COLOR.warn)
    this.mats.columnIdle = this.zoneMat('columnIdle', TRAP_COLOR.warn)
  }

  private zoneMat(name: string, c: [number, number, number]): StandardMaterial {
    const m = new StandardMaterial(`trap.${name}`, this.scene)
    m.diffuseColor = Color3.Black()
    m.emissiveColor = new Color3(c[0], c[1], c[2])
    m.specularColor = Color3.Black()
    m.alpha = 0.3
    m.disableLighting = true
    return m
  }

  /** Зона поражения на полу: заливка + рамка (брус 0,08 м) по контуру
   *  w×d с центром (x, z). */
  private zone(x: number, z: number, w: number, d: number, floor: number, id: string): Mesh[] {
    const out: Mesh[] = []
    const bar = 0.08
    const y = floor + 0.025
    const fill = this.box(`trap.${id}.zone`, w, 0.02, d, this.mats.zoneIdle)
    fill.position.set(x, y, z)
    out.push(fill)
    for (const [dx, dz, bw, bd] of [
      [0, -d / 2 + bar / 2, w, bar],
      [0, d / 2 - bar / 2, w, bar],
      [-w / 2 + bar / 2, 0, bar, d],
      [w / 2 - bar / 2, 0, bar, d],
    ]) {
      const b = this.box(`trap.${id}.zbar`, bw, 0.03, bd, this.mats.zoneIdle)
      b.position.set(x + dx, y + 0.01, z + dz)
      out.push(b)
    }
    return out
  }

  private box(name: string, w: number, h: number, d: number, mat: StandardMaterial): Mesh {
    const m = MeshBuilder.CreateBox(name, { width: w, height: h, depth: d }, this.scene)
    m.material = mat
    m.isPickable = false
    this.edges(m, EDGE_WORLD)
    return m
  }

  /** Грани, как у стен мира: без них чёрный корпус в темноте — «скрытая стена». */
  private edges(m: Mesh, c: Color4, width = 2.2): void {
    m.enableEdgesRendering(0.95)
    m.edgesWidth = width
    m.edgesColor = c
  }

  /** Корпуса всех ловушек карты (одна строка на тип). */
  build(p: TrapProp): void {
    const [x, y, z] = p.pos
    const [w, h, d] = p.size
    const floor = this.floorY(y)
    const v: TrapView = { body: [], zone: [], parts: [], floor, lastDead: false }
    if (p.kind !== 'crusher') {
      // маяк телеграфа: вертикальный полупрозрачный столб — ловушку видно
      // издалека и не только глядя вниз на рамку (баг owner 2026-12-20
      // «нихрена никакого янтарного не видел»).
      v.beacon = this.box(`trap.${p.id}.beacon`, Math.max(w, 0.6), 2.2, Math.max(d, 0.6), this.mats.zoneWarn)
      v.beacon.position.set(x, floor + 1.1, z)
      v.beacon.setEnabled(false)
    }
    // след зоны на полу: по умолчанию — габарит ловушки; мина — квадрат
    // радиуса взрыва 2,5 м; тонкий по Z луч — полоса 0,3 м
    let zw = w
    let zd = d
    if (p.kind === 'laser') {
      if (d < 0.3) zd = 0.3
      if (w < 0.3) zw = 0.3
    }
    if (p.kind === 'mine') zw = zd = 5
    v.zone = this.zone(x, z, zw, zd, floor, p.id)
    switch (p.kind) {
      case 'crusher': {
        // плита в поднятом положении (pos — центр поднятой плиты) + станина:
        // четыре стойки по углам от пола, как у настоящего пресса — плита не
        // читалась «косым потолком» (плейтест 2027-01-01 «кривой и косой и
        // непонятный»)
        v.slab = this.box(`trap.${p.id}.slab`, w, h, d, this.mats.crushIdle)
        v.slab.position.set(x, y, z)
        this.edges(v.slab, EDGE_CRUSH_IDLE, 3) // кромка плиты — по фазе (update)
        const top = y + h / 2
        const postH = Math.max(0.5, top + 0.3 - floor)
        for (const sx of [-1, 1]) {
          for (const sz of [-1, 1]) {
            const post = this.box(`trap.${p.id}.post`, 0.1, postH, 0.1, this.mats.body)
            post.position.set(x + sx * (w / 2 + 0.12), floor + postH / 2, z + sz * (d / 2 + 0.12))
            v.body.push(post)
          }
        }
        // столб под плитой — объём, в котором убивает: виден всегда (тускло в
        // покое), в телеграфе пульсирует янтарным, при ударе красный
        v.column = this.box(`trap.${p.id}.column`, w, 1, d, this.mats.columnIdle)
        v.column.position.set(x, floor, z)
        v.parts.push(v.slab, ...v.body)
        break
      }
      case 'trapdoor': {
        v.panel = this.box(`trap.${p.id}.panel`, w, 0.2, d, this.mats.body)
        v.panel.position.set(x, y - 0.1, z)
        v.parts.push(v.panel)
        break
      }
      case 'compactor': {
        const alongX = p.axis === 'x'
        const mkWall = (i: number): Mesh => {
          const m = this.box(`trap.${p.id}.wall${i}`, alongX ? 1 : w, h, alongX ? d : 1, this.mats.body) // 1 по оси: длину задаёт scaling
          v.body.push(m)
          return m
        }
        v.walls = [mkWall(0), mkWall(1)]
        v.parts.push(...v.walls)
        v.walls[0].position.set(x, y, z)
        v.walls[1].position.set(x, y, z)
        this.setCompactorGap(v, p, 0)
        break
      }
      case 'mine': {
        const m = this.box(`trap.${p.id}.mine`, 0.4, 0.12, 0.4, this.mats.body)
        m.position.set(x, this.floorY(y) + 0.06, z)
        v.led = this.box(`trap.${p.id}.led`, 0.1, 0.04, 0.1, this.mats.idle)
        v.led.position.set(x, this.floorY(y) + 0.13, z)
        v.body.push(m, v.led!)
        break
      }
      case 'turret': {
        const base = this.box(`trap.${p.id}.base`, 0.5, 0.5, 0.5, this.mats.body)
        base.position.set(x, y, z)
        const barrel = this.box(`trap.${p.id}.barrel`, 0.12, 0.12, 0.7, this.mats.body)
        barrel.position.set(x + Math.sin(p.yaw) * 0.45, y, z + Math.cos(p.yaw) * 0.45)
        v.led = this.box(`trap.${p.id}.led`, 0.14, 0.14, 0.14, this.mats.idle)
        v.led.position.set(x, y + 0.36, z)
        v.body.push(base, barrel, v.led!)
        break
      }
      case 'zap': {
        // полоса на полу (или пар — объём); в strike светится
        const strip = this.box(`trap.${p.id}.strip`, w, 0.05, d, this.mats.idle)
        strip.position.set(x, this.floorY(y) + 0.03, z)
        v.led = strip
        v.parts.push(strip)
        break
      }
      case 'laser': {
        // луч — тонкая светящаяся нить; гаснет, когда сработал или разбит
        v.led = this.box(`trap.${p.id}.beam`, w, 0.05, d, this.mats.strike)
        v.led.position.set(x, y, z)
        v.parts.push(v.led)
        break
      }
      case 'emptrap': {
        const cab = this.box(`trap.${p.id}.cab`, w, h, d, this.mats.body)
        cab.position.set(x, y, z)
        v.led = this.box(`trap.${p.id}.coil`, 0.3, 0.3, 0.3, this.mats.idle)
        v.led.position.set(x, y + h / 2 + 0.2, z)
        v.body.push(cab, v.led!)
        break
      }
      case 'flood': {
        v.water = this.box(`trap.${p.id}.water`, w, 1, d, this.mats.water)
        v.water.position.set(x, y - h / 2 + 0.5, z)
        v.water.setEnabled(false)
        break
      }
    }
    this.views.set(p.id, v)
    this.byId.set(p.id, p)
  }

  /** Компактор: стенки стоят у краёв зоны (gap = полная ширина) и сходятся
   *  к центру по мере убывания просвета. */
  private setCompactorGap(v: TrapView, p: TrapProp, gap: number): void {
    if (v.walls === undefined) return
    const alongX = p.axis === 'x'
    const full = alongX ? p.size[0] : p.size[2]
    const half = (full - gap) / 2 // насколько каждая стенка зашла внутрь
    const [x, y, z] = p.pos
    const lo = (alongX ? x : z) - full / 2 + half / 2 + 0 // центр стенки у нижнего края
    const hi = (alongX ? x : z) + full / 2 - half / 2
    if (alongX) {
      v.walls[0].position.set(lo, y, z)
      v.walls[1].position.set(hi, y, z)
      v.walls[0].scaling.x = Math.max(0.001, half)
      v.walls[1].scaling.x = Math.max(0.001, half)
    } else {
      v.walls[0].position.set(x, y, lo)
      v.walls[1].position.set(x, y, hi)
      v.walls[0].scaling.z = Math.max(0.001, half)
      v.walls[1].scaling.z = Math.max(0.001, half)
    }
  }

  /** Снапшот (приходит регулярно): фазы, положения, вода; пульсация зоны
   *  считается по местному времени — тик снапшота и есть тик анимации. */
  update(p: { id: string; st?: string; dead?: boolean; off?: number | boolean; y?: number; gap?: number; level?: number; target?: number }): void {
    const v = this.views.get(p.id)
    if (v === undefined) return
    const prop = this.byId.get(p.id)!
    const dead = p.dead === true
    const off = dead || p.off === 1 || p.off === true
    const warn = p.st === 'warn'
    const strike = p.st === 'strike' || p.st === 'hold'
    const pulse = 0.5 + 0.5 * Math.sin((Date.now() / 1000) * Math.PI * 2 * 3) // 3 Гц

    // обгоревший корпус — один раз, при переходе в dead
    if (dead && !v.lastDead) {
      for (const m of v.parts) m.material = this.mats.char
    }
    v.lastDead = dead

    if (v.slab !== undefined && p.y !== undefined) {
      // телеграф — плита дрожит и мигает янтарным/красным (удар летит за 0,25 с);
      // в покое — ровная янтарная плита, при ударе/удержании — красная
      const blink = Math.floor(Date.now() / 140) % 2 === 0
      const jit = warn ? Math.sin(Date.now() / 35) * 0.06 : 0
      v.slab.position.y = p.y - prop.size[1] / 2 + jit
      v.slab.material = off
        ? this.mats.char
        : strike
          ? this.mats.strike
          : warn
            ? blink
              ? this.mats.strike
              : this.mats.warn
            : this.mats.crushIdle
      v.slab.edgesColor = off ? EDGE_OFF : strike ? EDGE_CRUSH_STRIKE : warn ? EDGE_CRUSH_WARN : EDGE_CRUSH_IDLE
    }
    if (v.column !== undefined) {
      const top = p.y !== undefined ? p.y - prop.size[1] : prop.pos[1] - prop.size[1] / 2
      const h = Math.max(0.05, top - v.floor)
      v.column.scaling.y = h
      v.column.position.y = v.floor + h / 2
      // объём удара виден всегда: в покое тусклый янтарный столб, в телеграфе
      // пульсирует, при ударе красный (плейтест: непонятно, куда бьёт)
      v.column.setEnabled(!off)
      v.column.material = warn ? this.mats.zoneWarn : strike ? this.mats.zoneStrike : this.mats.columnIdle
    }
    if (v.panel !== undefined) {
      v.panel.setEnabled(!dead && p.st !== 'strike')
      if (!dead) v.panel.material = warn ? this.mats.warn : this.mats.body
    }
    if (v.walls !== undefined && p.gap !== undefined) this.setCompactorGap(v, prop, p.gap)
    if (v.water !== undefined) {
      // уровень воды из снапа: объём растёт от пола камеры
      const level = p.level ?? 0
      v.water.setEnabled(level > 0.01)
      if (level > 0.01) {
        v.water.scaling.y = Math.max(0.01, level)
        v.water.position.y = prop.pos[1] - prop.size[1] / 2 + level / 2
      }
    }
    if (v.led !== undefined) {
      // индикатор: покой — зелёный, телеграф — янтарный, удар — красный;
      // обесточено (реле/владелец) или разбито — погашен. Лазер в покое —
      // красный луч (излучатель жив), в strike — жёлтая вспышка.
      v.led.material = off ? this.mats.char : prop.kind === 'laser' ? (strike ? this.mats.warn : this.mats.strike) : warn ? this.mats.warn : strike ? this.mats.strike : this.mats.idle
    }
    // зона: покой — тусклая рамка (у дробителя — янтарная заливка целиком:
    // видно, где плита ударит, ещё до входа), телеграф — янтарная пульсация,
    // удар — красная
    const isCrusher = prop.kind === 'crusher'
    const zm = off
      ? this.mats.zoneIdle
      : strike
        ? this.mats.zoneStrike
        : warn
          ? this.mats.zoneWarn
          : isCrusher
            ? this.mats.zoneCrushIdle
            : this.mats.zoneIdle
    const show = !off && (isCrusher || warn || strike)
    for (const m of v.zone) {
      m.material = zm
      // рамка видна всегда (пометка опасного места), заливка — только в цикле
      // (у дробителя — всегда)
      m.setEnabled(m.name.endsWith('.zone') ? show : true)
    }
    this.mats.zoneWarn.alpha = 0.35 + 0.4 * pulse
    if (v.beacon !== undefined) {
      v.beacon.setEnabled(!off && (warn || strike))
      v.beacon.material = strike ? this.mats.zoneStrike : this.mats.zoneWarn
    }
    this.mats.zoneStrike.alpha = 0.42
    this.mats.zoneIdle.alpha = 0.55
    this.mats.zoneCrushIdle.alpha = 0.18 + 0.12 * pulse
    this.mats.columnIdle.alpha = 0.08 + 0.04 * pulse
  }

  dispose(): void {
    for (const v of this.views.values()) {
      for (const m of v.zone) m.dispose()
      v.column?.dispose()
      v.beacon?.dispose()
      for (const m of v.body) m.dispose()
      v.slab?.dispose()
      v.panel?.dispose()
      v.walls?.[0].dispose()
      v.walls?.[1].dispose()
      v.water?.dispose()
      v.led?.dispose()
    }
    this.views.clear()
    this.byId.clear()
    for (const m of Object.values(this.mats)) m.dispose()
  }
}
