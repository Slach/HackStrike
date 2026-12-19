// Ловушки коопа (ГДД §18.8): корпуса ловушек и их жизнь по снапшоту.
// Модуль PropsView (props.ts) строит меши из /api/map и двигает их по
// snap.props: фаза st (idle|warn|strike|hold|recover) — телеграф в warn
// (предупреждающая пульсация), удар — по типу. Babylon — точечные импорты.

import { Mesh } from '@babylonjs/core/Meshes/mesh'
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder'
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial'
import { Color3 } from '@babylonjs/core/Maths/math.color'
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

/** Что рисует каждый тип: тело, подсветка-телеграф, подвижные части. */
interface TrapView {
  body: Mesh[]
  warn: Mesh // телеграф: горит в фазе warn
  slab?: Mesh // дробитель — плита
  panel?: Mesh // люк — панель пола
  walls?: [Mesh, Mesh] // компактор — стенки
  water?: Mesh // затопление — объём воды
  led?: Mesh // турель/лазер/ЭМИ — индикатор
}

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
      warn: mk('warn', TRAP_COLOR.warn, 0.9),
      strike: mk('strike', TRAP_COLOR.strike, 1.0),
      idle: mk('idle', TRAP_COLOR.idle, 0.35),
      water: mk('water', [0.1, 0.45, 0.8], 0.25),
    }
    this.mats.water.alpha = 0.45
  }

  private box(name: string, w: number, h: number, d: number, mat: StandardMaterial): Mesh {
    const m = MeshBuilder.CreateBox(name, { width: w, height: h, depth: d }, this.scene)
    m.material = mat
    m.isPickable = false
    return m
  }

  /** Корпуса всех ловушек карты (одна строка на тип). */
  build(p: TrapProp): void {
    const [x, y, z] = p.pos
    const [w, h, d] = p.size
    const v: TrapView = { body: [], warn: this.box(`trap.${p.id}.warn`, w + 0.1, 0.06, d + 0.1, this.mats.warn) }
    v.warn.position.set(x, this.floorY(y) + 0.03, z)
    v.warn.setEnabled(false)
    switch (p.kind) {
      case 'crusher': {
        // плита в поднятом положении (pos — центр поднятой плиты); рельсы по бокам
        v.slab = this.box(`trap.${p.id}.slab`, w, h, d, this.mats.body)
        v.slab.position.set(x, y, z)
        for (const dx of [-w / 2 - 0.1, w / 2 + 0.1]) {
          const rail = this.box(`trap.${p.id}.rail`, 0.12, 3.2, 0.12, this.mats.body)
          rail.position.set(x + dx, y + 0.6, z)
          v.body.push(rail)
        }
        break
      }
      case 'trapdoor': {
        v.panel = this.box(`trap.${p.id}.panel`, w, 0.2, d, this.mats.body)
        v.panel.position.set(x, y - 0.1, z)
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
        v.body.push(m)
        break
      }
      case 'turret': {
        const base = this.box(`trap.${p.id}.base`, 0.5, 0.5, 0.5, this.mats.body)
        base.position.set(x, y, z)
        const barrel = this.box(`trap.${p.id}.barrel`, 0.12, 0.12, 0.7, this.mats.body)
        barrel.position.set(x + Math.sin(p.yaw) * 0.45, y, z + Math.cos(p.yaw) * 0.45)
        v.led = this.box(`trap.${p.id}.led`, 0.14, 0.14, 0.14, this.mats.idle)
        v.led.position.set(x, y + 0.36, z)
        v.body.push(base, barrel)
        break
      }
      case 'zap': {
        // полоса на полу (или пар — объём); в strike светится
        const strip = this.box(`trap.${p.id}.strip`, w, 0.05, d, this.mats.idle)
        strip.position.set(x, this.floorY(y) + 0.03, z)
        v.led = strip
        break
      }
      case 'laser': {
        // луч — тонкая светящаяся нить; гаснет, когда сработал или разбит
        v.led = this.box(`trap.${p.id}.beam`, w, 0.05, d, this.mats.strike)
        v.led.position.set(x, y, z)
        break
      }
      case 'emptrap': {
        const cab = this.box(`trap.${p.id}.cab`, w, h, d, this.mats.body)
        cab.position.set(x, y, z)
        v.led = this.box(`trap.${p.id}.coil`, 0.3, 0.3, 0.3, this.mats.idle)
        v.led.position.set(x, y + h / 2 + 0.2, z)
        v.body.push(cab)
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

  /** Снапшот: фазы, положения, вода. */
  update(p: { id: string; st?: string; dead?: boolean; y?: number; gap?: number; level?: number; target?: number }): void {
    const v = this.views.get(p.id)
    if (v === undefined) return
    const warn = p.st === 'warn'
    v.warn.setEnabled(warn && p.dead !== true)
    const strike = p.st === 'strike' || p.st === 'hold'
    if (v.slab !== undefined && p.y !== undefined) v.slab.position.y = p.y - 0.5
    if (v.panel !== undefined) v.panel.setEnabled(p.st !== 'strike' && p.dead !== true)
    if (v.walls !== undefined && p.gap !== undefined) this.setCompactorGap(v, this.byId.get(p.id)!, p.gap)
    if (v.water !== undefined) {
      // уровень воды из снапа: объём растёт от пола камеры
      const level = p.level ?? 0
      v.water.setEnabled(level > 0.01)
      if (level > 0.01) {
        v.water.scaling.y = Math.max(0.01, level)
        const prop = this.byId.get(p.id)
        if (prop !== undefined) v.water.position.y = prop.pos[1] - prop.size[1] / 2 + level / 2
      }
    }
    if (v.led !== undefined) {
      v.led.material = p.dead === true ? this.mats.body : strike ? this.mats.strike : this.mats.idle
    }
    void v.body
  }

  dispose(): void {
    for (const v of this.views.values()) {
      v.warn.dispose()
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
