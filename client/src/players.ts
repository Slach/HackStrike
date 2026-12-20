// Snapshot buffering, interpolation and remote-player rendering.
// No client prediction (GDD §9.1): everyone, including the local player, is
// rendered from server snapshots interpolated ~100 ms in the past.

import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder'
import { Mesh } from '@babylonjs/core/Meshes/mesh'
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial'
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture'
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color'
import type { Scene } from '@babylonjs/core/scene'
import { CLASS_BY_KEY } from './classes'
import { t } from './i18n'
import type { SnapPlayer, Snapshot } from './net'

/** Дроиды ИИ коопа (ГДД §18.3): габариты и HP — из таблицы баланса, цвет —
 *  «пластика ИИ»: чем тяжелее, тем темнее и крупнее. */
export type DroidKind = NonNullable<SnapPlayer['droid']>

export const DROID_SPEC: Readonly<Record<DroidKind, { hp: number; width: number; height: number; color: [number, number, number] }>> = {
  scout: { hp: 60, width: 0.5, height: 1.3, color: [1.0, 0.45, 0.1] },
  guard: { hp: 125, width: 0.8, height: 1.9, color: [0.95, 0.12, 0.2] },
  tank: { hp: 320, width: 1.2, height: 2.3, color: [0.55, 0.04, 0.32] },
}

/** true, если запись снапшота — дроид (в ростер и таблицу не попадает). */
export function isDroid(p: { droid?: DroidKind }): boolean {
  return p.droid !== undefined
}

export const EYE_HEIGHT = 1.6
export const PLAYER_HALF_WIDTH = 0.35 // client-side aim gate, slightly forgiving

/** ИИ-защитник (§18.10): серверный фикс-ид (coopBotIDBase+1, 2^40+1); без
 *  тела, в снапшот игроков не попадает — мета у клиента отсутствует, и
 *  запасной player_N показывал «PLAYER_1099511627777» (баг owner 2026-12-20).
 *  Каноническое имя — как на сервере (aiName). */
export const AI_DEFENDER_ID = 2 ** 40 + 1
export const AI_DEFENDER_NAME = 'FIREBIRD'

/** Отображаемое имя по id: ИИ-защитник — FIREBIRD, иначе ник из меты или
 *  детерминированный player_N (мета ещё не пришла). */
export function displayName(id: number, metaName: string | null | undefined): string {
  if (id === AI_DEFENDER_ID) return AI_DEFENDER_NAME
  return metaName ?? `player_${id}`
}
export const PLAYER_HEIGHT = 1.8
// Команды — монохром: WhiteHat (0) — белый, BlackHat (1) — чёрный.
// TEAM_CSS — цвет заливки/идентичности; на тёмных фонах чёрный всегда
// paired с белой обводкой (грани бокса, контур дота, плашка неймплейта).
export const TEAM_CSS: readonly [string, string] = ['#ffffff', '#0b0b0b']
export const TEAM_EDGE_CSS: readonly [string, string] = ['#000000', '#ffffff']

const TAU = Math.PI * 2

export function teamCss(team: number): string {
  return team === 1 ? TEAM_CSS[1] : TEAM_CSS[0]
}

export function teamEdgeCss(team: number): string {
  return team === 1 ? TEAM_EDGE_CSS[1] : TEAM_EDGE_CSS[0]
}

export function teamColor3(team: number): Color3 {
  return team === 1 ? new Color3(0.043, 0.043, 0.043) : new Color3(1, 1, 1)
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = (b - a) % TAU
  if (d > Math.PI) d -= TAU
  else if (d < -Math.PI) d += TAU
  return a + d * t
}

export interface InterpPlayer {
  id: number
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  meta: SnapPlayer // freshest known state (team/name/cls/hp/alive)
}

export class SnapshotBuffer {
  private snaps: Snapshot[] = []
  private offsetMs = 0 // server "now" minus client wall clock

  clear(): void {
    this.snaps.length = 0
  }

  push(snap: Snapshot): void {
    const last = this.snaps[this.snaps.length - 1]
    if (last !== undefined && snap.now < last.now) return // out of order
    if (last !== undefined && snap.now === last.now) this.snaps[this.snaps.length - 1] = snap
    else this.snaps.push(snap)
    if (this.snaps.length > 40) this.snaps.shift()
    const sample = snap.now - Date.now()
    this.offsetMs = this.offsetMs === 0 ? sample : this.offsetMs * 0.9 + sample * 0.1
  }

  serverNow(): number {
    return Date.now() + this.offsetMs
  }

  /** Player states interpolated to the given server timestamp. */
  playersAt(timeMs: number): Map<number, InterpPlayer> {
    const out = new Map<number, InterpPlayer>()
    const n = this.snaps.length
    if (n === 0) return out
    let a = this.snaps[0]
    let b = this.snaps[n - 1]
    let t = 1
    if (n >= 2) {
      if (timeMs <= a.now) {
        b = this.snaps[1]
        t = 0
      } else if (timeMs < b.now) {
        for (let i = n - 2; i >= 0; i--) {
          const s = this.snaps[i]
          if (s.now <= timeMs) {
            a = s
            b = this.snaps[i + 1]
            t = (timeMs - s.now) / Math.max(1, b.now - s.now)
            break
          }
        }
      } else {
        a = this.snaps[n - 2]
      }
    }
    for (const p of b.players) {
      const q = a === b ? p : a.players.find((x) => x.id === p.id)
      if (q === undefined) {
        out.set(p.id, { id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, meta: p })
        continue
      }
      out.set(p.id, {
        id: p.id,
        x: q.x + (p.x - q.x) * t,
        y: q.y + (p.y - q.y) * t,
        z: q.z + (p.z - q.z) * t,
        yaw: lerpAngle(q.yaw, p.yaw, t),
        pitch: q.pitch + (p.pitch - q.pitch) * t,
        meta: p,
      })
    }
    return out
  }
}

interface PlayerView {
  body: Mesh
  plate: Mesh
  plateMat: StandardMaterial
  plateTex: DynamicTexture
  lastName: string
  lastTeam: number
  lastHp: number
  droid: DroidKind | null
  lastStun: boolean
  lastPass: boolean | undefined
}

export class PlayerViews {
  private views = new Map<number, PlayerView>()
  private bodyMats: readonly [StandardMaterial, StandardMaterial]
  /** Кооп: материалы дроидов — по типу, союзный (перепрошит) и оглушённый. */
  private droidMats = new Map<DroidKind, StandardMaterial>()
  private allyMat: StandardMaterial
  private stunMat: StandardMaterial

  constructor(private scene: Scene) {
    const make = (name: string, color: Color3): StandardMaterial => {
      const m = new StandardMaterial(name, scene)
      m.diffuseColor = color.scale(0.08)
      m.emissiveColor = color.scale(0.75)
      m.specularColor = Color3.Black()
      return m
    }
    this.bodyMats = [make('mat.team0', teamColor3(0)), make('mat.team1', teamColor3(1))]
    for (const k of ['scout', 'guard', 'tank'] as const) {
      this.droidMats.set(k, make(`mat.droid.${k}`, new Color3(...DROID_SPEC[k].color)))
    }
    this.allyMat = make('mat.droid.ally', new Color3(0.2, 1.0, 0.55))
    this.stunMat = make('mat.droid.stun', new Color3(1.0, 0.82, 0.2))
  }

  clear(): void {
    for (const [id, view] of this.views) this.disposeView(id, view)
  }

  sync(states: Map<number, InterpPlayer>, myId: number | null): void {
    for (const [id, view] of this.views) {
      if (!states.has(id) || id === myId) this.disposeView(id, view)
    }
    for (const p of states.values()) {
      if (p.id === myId) continue // never render the local player's body
      let v = this.views.get(p.id)
      if (v === undefined) v = this.create(p.id, p.meta)
      v.body.position.set(p.x, p.y + PLAYER_HEIGHT / 2, p.z)
      v.body.rotation.y = p.yaw
      v.body.setEnabled(p.meta.alive)
      v.plate.setEnabled(p.meta.alive)
      if (v.droid !== null) {
        // дроид: оглушён — жёлтый, перепрошит — зелёный, иначе свой тип
        v.body.material = p.meta.stun === true ? this.stunMat : p.meta.ally === true ? this.allyMat : (this.droidMats.get(v.droid) ?? this.allyMat)
      } else {
        v.body.material = this.bodyMats[p.meta.team === 1 ? 1 : 0]
      }
      if (v.lastName !== p.meta.name || v.lastTeam !== p.meta.team || v.lastHp !== p.meta.hp || v.lastPass !== p.meta.pass) {
        this.drawPlate(v, p.meta)
      }
    }
  }

  // Name plate: name + HP bar, redrawn only when something changed — hits on
  // a remote player are visible as the bar draining.
  private drawPlate(v: PlayerView, meta: SnapPlayer): void {
    v.lastName = meta.name
    v.lastTeam = meta.team
    v.lastHp = meta.hp
    v.lastPass = meta.pass
    const maxHp = v.droid !== null ? DROID_SPEC[v.droid].hp : CLASS_BY_KEY[meta.cls].hp
    const ctx = v.plateTex.getContext() as unknown as CanvasRenderingContext2D
    ctx.clearRect(0, 0, 256, 64)
    // Плашка неймплейта — инверсная по команде: WhiteHat — белая с чёрным
    // именем, BlackHat — чёрная с белым именем и белой обводкой.
    if (v.droid !== null) {
      // дроид: красная плашка ИИ, у союзного — зелёная кайма «наш»
      ctx.fillStyle = meta.ally === true ? 'rgba(2,30,14,0.9)' : 'rgba(36,4,8,0.9)'
      ctx.fillRect(0, 0, 256, 64)
      ctx.strokeStyle = meta.ally === true ? 'rgba(55,255,155,0.95)' : 'rgba(255,77,94,0.95)'
      ctx.lineWidth = 2
      ctx.strokeRect(1, 1, 254, 62)
    } else if (meta.team === 1) {
      ctx.fillStyle = 'rgba(6,6,6,0.88)'
      ctx.fillRect(0, 0, 256, 64)
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'
      ctx.lineWidth = 2
      ctx.strokeRect(1, 1, 254, 62)
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.9)'
      ctx.fillRect(0, 0, 256, 64)
      ctx.strokeStyle = 'rgba(0,0,0,0.9)'
      ctx.lineWidth = 2
      ctx.strokeRect(1, 1, 254, 62)
    }
    ctx.font = 'bold 30px monospace'
    ctx.textAlign = 'center'
    ctx.fillStyle = v.droid !== null ? (meta.ally === true ? '#bfffd9' : '#ffd9dd') : meta.team === 1 ? '#ffffff' : '#000000'
    // §18.6: носитель пропуска — жёлтая кайма и «◆ ПРОПУСК» вместо имени:
    // видно издалека, кого искать в волне
    if (meta.pass === true) {
      ctx.strokeStyle = 'rgba(255,210,55,0.95)'
      ctx.lineWidth = 4
      ctx.strokeRect(2, 2, 252, 60)
    }
    ctx.fillText(v.droid !== null && meta.stun === true ? `${meta.name} ⚡` : meta.pass === true ? t('droid.pass') : meta.name, 128, 32)
    const frac = Math.max(0, Math.min(1, meta.hp / maxHp))
    ctx.fillStyle = 'rgba(0,0,0,0.6)'
    ctx.fillRect(38, 44, 180, 12)
    ctx.fillStyle = frac > 0.5 ? '#37ff9b' : frac > 0.25 ? '#ffd237' : '#ff4d5e'
    ctx.fillRect(38, 44, 180 * frac, 12)
    ctx.strokeStyle = 'rgba(255,255,255,0.25)'
    ctx.strokeRect(38.5, 44.5, 179, 11)
    v.plateTex.update()
  }

  private create(id: number, meta: SnapPlayer): PlayerView {
    const droid = meta.droid ?? null
    const spec = droid !== null ? DROID_SPEC[droid] : null
    const body = MeshBuilder.CreateBox(
      `p${id}`,
      spec !== null
        ? { width: spec.width, height: spec.height, depth: spec.width }
        : { width: PLAYER_HALF_WIDTH * 2, height: PLAYER_HEIGHT, depth: PLAYER_HALF_WIDTH * 2 },
      this.scene,
    )
    body.material = this.bodyMats[meta.team === 1 ? 1 : 0]
    // Грани бокса — контрастным цветом команды: WhiteHat — белое тело с
    // чёрными рёбрами, BlackHat — чёрное с белыми (иначе чёрный не виден).
    body.enableEdgesRendering()
    body.edgesWidth = 3
    body.edgesColor =
      droid !== null ? new Color4(1, 1, 1, 0.9) : meta.team === 1 ? new Color4(1, 1, 1, 1) : new Color4(0, 0, 0, 1)
    body.isPickable = false

    const plate = MeshBuilder.CreatePlane(`p${id}.plate`, { width: 1.8, height: 0.45 }, this.scene)
    plate.parent = body
    plate.position.y = 1.35 // just above the head
    plate.billboardMode = Mesh.BILLBOARDMODE_ALL
    plate.isPickable = false

    const plateTex = new DynamicTexture(`p${id}.tex`, { width: 256, height: 64 }, this.scene)
    plateTex.hasAlpha = true
    const plateMat = new StandardMaterial(`p${id}.mat`, this.scene)
    plateMat.diffuseTexture = plateTex
    plateMat.specularColor = Color3.Black()
    plateMat.useAlphaFromDiffuseTexture = true
    plate.material = plateMat

    const view: PlayerView = { body, plate, plateMat, plateTex, lastName: '', lastTeam: -1, lastHp: -1, droid, lastStun: false, lastPass: undefined }
    this.views.set(id, view)
    return view
  }

  private disposeView(id: number, view: PlayerView): void {
    view.body.dispose() // disposes the parented plate too
    view.plateMat.dispose()
    view.plateTex.dispose()
    this.views.delete(id)
  }
}
