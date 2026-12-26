// M2 cyber props (GDD §12.3 / §12.6): terminals, radio points, switches,
// doors and cables + M4 gas traps (§14.2) + fire pools with water valves
// (§14.6.1, ревизия v1). Geometry is built from the map data (карта — данные),
// live state (door/gas/water-valve open) arrives via snap.props. Collisions
// are server-side — the door swing here is purely cosmetic, and the cables
// are visual only (collisions and cable cuts are server-side). Gas DoT and
// fire damage are server-side too; the client only renders states.

import { Mesh } from '@babylonjs/core/Meshes/mesh'
import type { LinesMesh } from '@babylonjs/core/Meshes/linesMesh'
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder'
import { TransformNode } from '@babylonjs/core/Meshes/transformNode'
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial'
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture'
import { Texture } from '@babylonjs/core/Materials/Textures/texture'
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color'
import { Vector3 } from '@babylonjs/core/Maths/math.vector'
import type { Scene } from '@babylonjs/core/scene'
import { tuple3, type GameMap } from './map'
import type { MiniProp } from './minimap'
import type { CyberKind, PropKind, SnapProp } from './net'
import { TrapViews, type TrapProp } from './traps'
import { t, type MsgKey } from './i18n'

const TERMINAL_RANGE = 2 // м, GDD §12.1
/** Подсказка вне радиуса (§12.1, ред. 2026-12-26): только устройство в узком
 *  конусе взгляда и не дальше HINT_MAX_DIST. */
const HINT_MIN_COS = 0.7
const HINT_MAX_DIST = 15
const DEFAULT_RADIO_RANGE = 8
const DOOR_SWING_S = 0.3 // GDD §12.6: ~0.3 с на открытие
const DOOR_DEFAULT_SIZE: readonly [number, number, number] = [1.6, 2.4, 0.16]
const GAS_DEFAULT_SIZE: readonly [number, number, number] = [8, 3, 8] // фолбэк для газа, приехавшего только из снапа
const GAS_TELEGRAPH_S = 1.5 // ГДД §14.2: жёлтое мигание каркаса перед первым уроном
// Цвета газа по состояниям (ГДД §14.2): тусклый объём, жёлтый телеграф, активный газ.
const GAS_FILL_IDLE = new Color3(55 / 255, 1, 155 / 255) // rgba(55,255,155) — закрытый клапан
const GAS_FILL_ACTIVE = new Color3(120 / 255, 1, 80 / 255) // rgba(120,255,80) — газ идёт
// §18.11: зона эвакуации — зелёная, с весами на руках — тёплая
const EXTRACT_COLOR = new Color3(0.55, 1.0, 0.8)
const EXTRACT_HOT = new Color3(1.0, 0.82, 0.45)
const GAS_FRAME_IDLE = new Color3(55 / 255, 1, 155 / 255)
const GAS_FRAME_TELEGRAPH = new Color3(1, 210 / 255, 55 / 255) // #ffd237 — палитровая жёлтая
const GAS_FRAME_ACTIVE = new Color3(125 / 255, 1, 80 / 255) // #7dff50
// Огонь (M4 §14.6.1, ревизия v1): урон-ландшафт с водяным контроллером.
// Горящая полоса — эмиссивный оранжевый; «кипение» — дешёвая пульсация 0.6 Гц.
// Потушенная (valve open) — тёмная, полупрозрачная, без пульсации.
const FIRE_DEFAULT_SIZE: readonly [number, number, number] = [4, 0.3, 4] // фолбэк по m1: size обязателен на сервере
const FIRE_BASE = new Color3(1, 106 / 255, 46 / 255) // #ff6a2e — базовое свечение, масштабируется пульсацией
const FIRE_PULSE_HZ = 0.6
const FIRE_OUT = new Color3(26 / 255, 35 / 255, 42 / 255) // #1a232a — потушенная полоса

export interface MapProp {
  kind: PropKind
  id: string
  pos: [number, number, number]
  radius: number
  size: [number, number, number]
  axis: 'x' | 'z'
  points: [number, number, number][]
  /** fire → id своего водяного клапана; valve → switch в сети (§14.6.1). */
  to: string | null
  locked: boolean
  /** camera → направление объектива (рад, 0 = +Z; §13.7 живой вид). */
  yaw: number
  /** camera → наклон объектива (рад, + = вверх), 0 по умолчанию. */
  pitch: number
  /** liftbtn (ГДД §18.2, кооп): кнопка стоит на платформе лифта и едет с ней. */
  onPlatform: boolean
  /** turret (§18.11): обесточена — стреляет только за хозяина-игрока (после trojan). */
  sleep: boolean
  /** sign (§18.2): надпись на панели («Firebird.ai», «СПУСК −N»), пусто — без текста. */
  text: string
  /** sign (§18.3): картинка-ассет (логотип на стене) вместо `text`. */
  img: string
  /** door (§18.6): длина кода замка — пад строит столько разрядов (арена — 4). */
  codeLen: number
  /** Ловушки (§18.8): style — вариант («steam», «zap», «auto»). */
  style: string
}

const PROP_KINDS: readonly PropKind[] = ['terminal', 'radio', 'switch', 'door', 'camera', 'cable', 'gas', 'fire', 'valve', 'srv', 'keypad', 'safe', 'physafe', 'lift', 'liftbtn', 'emp', 'relay', 'bridge', 'pit', 'droidport', 'archive', 'core',
  // улица-подъезд (§18.2): вывеска/таблички, рамка-сканер, фонари, машины,
  // контейнеры, разметка — декор с коллайдерами на сервере
  'sign', 'arch', 'lamp', 'car', 'crate', 'stripe',
  // записка (§18.6): физический источник кода — тумба с светящимся планшетом;
  // рубильник (§18.4): сетевой выключатель питания шахты лифта
  'note', 'breaker', 'crusher', 'trapdoor', 'compactor', 'mine', 'turret', 'zap', 'laser', 'emptrap', 'flood', 'drain',
  // финал (§18.11): кассета с копией весов и зона эвакуации на улице
  'tape', 'extract']


/** Tolerant parse of map.props (GDD §12.3); invalid entries are skipped. */
function parseMapProps(raw: readonly unknown[]): MapProp[] {
  const out: MapProp[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const r = item as Record<string, unknown>
    const id = typeof r.id === 'string' && r.id.length > 0 ? r.id : null
    const kind = PROP_KINDS.includes(r.kind as PropKind) ? (r.kind as PropKind) : null
    // У кабеля нет pos — только points; требование pos выбрасывало их всех
    // (плейтест: «не вижу проводов»).
    const pos = tuple3(r.pos) ?? [0, 0, 0]
    if (id === null || kind === null) continue
    out.push({
      kind,
      id,
      pos,
      radius: typeof r.radius === 'number' && r.radius > 0 ? r.radius : DEFAULT_RADIO_RANGE,
      // у газа и огня свои фолбэк-размеры: карта обязана нести size (map_test),
      // но дверь-дефолт дал бы плоский блин вместо камеры и стойку вместо полосы
      size: tuple3(r.size) ?? (kind === 'gas' ? [...GAS_DEFAULT_SIZE] : kind === 'fire' ? [...FIRE_DEFAULT_SIZE] : [...DOOR_DEFAULT_SIZE]),
      axis: r.axis === 'z' ? 'z' : 'x',
      to: typeof r.to === 'string' && r.to.length > 0 ? r.to : null,
      locked: r.locked === true,
      yaw: typeof r.yaw === 'number' && Number.isFinite(r.yaw) ? r.yaw : 0,
      pitch: typeof r.pitch === 'number' && Number.isFinite(r.pitch) ? r.pitch : 0,
      onPlatform: r.onPlatform === true,
      sleep: r.sleep === true,
      text: typeof r.text === 'string' ? r.text : '',
      img: typeof r.img === 'string' && r.img.startsWith('/assets/') ? r.img : '',
      style: typeof r.style === 'string' ? r.style : '',
      codeLen: typeof r.codeLen === 'number' && Number.isInteger(r.codeLen) && r.codeLen >= 1 && r.codeLen <= 8 ? r.codeLen : 4,
      points: Array.isArray(r.points)
        ? r.points.flatMap((p): [number, number, number][] => {
            const t = tuple3(p)
            return t !== null ? [t] : []
          })
        : [],
    })
  }
  return out
}

interface SimpleProp {
  id: string
  x: number
  y: number
  z: number
  radius: number
}

interface DoorView {
  id: string
  pivot: TransformNode
  x: number
  z: number
  axis: 'x' | 'z'
  len: number // длинная сторона полотна (вдоль оси)
  thick: number // толщина полотна (по нормали)
  h: number // высота полотна = ход выезда вверх
  baseY: number // базовый Y центра полотна (закрыто)
  open: boolean
  angle: number // прогресс выезда 0..1
}

interface CableView {
  id: string
  path: Vector3[]
  meshes: Mesh[]
}

/** Слой мешов корпуса камеры: игрок видит (дефолтная маска FreeCamera
 *  0x0FFFFFFF покрывает все слои), живой вид camCam — нет (layerMaskcamView
 *  без этого бита). Без куллинга объектив смотрел на собственную линзу и
 *  стену крепления — «зелёный купол на красном полотне» (плейтест 2026-11-20). */
export const CAM_PROP_LAYER = 1 << 20

/** Камера (M3 §13.7): сенсор наблюдения. LED-индикатор владения перекрашивается
 *  из snap.props.owner — нейтральная/своя/чужая видна издалека. */
interface CameraView {
  id: string
  x: number
  z: number
  fy: number
  led: StandardMaterial
  owner: number | null
  /** Направление объектива — серверное (§13.7 M6: snap yaw/pitch, старт — карта). */
  yaw: number
  pitch: number
  /** patrol — автопатруль включён (§13.7 M6): для LED-мигания/миникарты. */
  patrol: boolean
  /** rec — «камеру смотрят» (§13.7 REC, сервер): LED пульсирует у ВСЕХ. */
  rec: boolean
  lens: Mesh
}

/** Газ (M4 §14.2): ловушка-объём с AABB как у двери. Клиент рисует только
 *  последствия из снапа (invariant 1): закрытый клапан — тусклый каркас,
 *  телеграф — дискретное жёлтое мигание каркаса, активный газ — плотный fill.
 *  Телеграф считаем сами от момента наблюдения flip 0→1 (визуал, точность
 *  долей секунды не нужна — сервер урон тоже не синхронизирует с кадром). */
interface GasView {
  id: string
  x: number
  y: number // центр AABB — из pos пропа
  z: number
  w: number
  h: number
  d: number
  fill: Mesh
  fillMat: StandardMaterial // динамический, как LED камеры: цвет/альфа по состоянию
  frame: LinesMesh
  open: boolean
  armedAt: number // ms производительного времени последнего наблюдаемого 0→1; 0 = не было
}

/** Огонь (M4 §14.6.1, ревизия v1): урон-ландшафт, НЕ устройство — в scan/деке
 *  не появляется. Контроллер — водяной клапан: его snap-состояние open
 *  перекрашивает связанную полосу (to = id клапана из /api/map). */
interface FireView {
  id: string
  x: number
  y: number // центр AABB — из pos пропа (низ полосы стоит на плите)
  z: number
  w: number
  h: number
  d: number
  mat: StandardMaterial // эмиссив/альфа переключаются при смене состояния
  valveId: string | null
  open: boolean // true = вода идёт = полоса потушена
}

/** Водяной клапан (§14.6.1): настенный щиток с вентилем (позиция прижата к
 *  стене в карте), труба-хвост по полу к своей полосе огня. Сеть и
 *  таб-управление — в hackview (CyberKind); здесь только геометрия/ховер. */
interface ValveView {
  id: string
  x: number
  z: number
  y: number
  open: boolean
  /** Труба к полосе строится один раз, когда клапан и полоба оба известны. */
  pipeBuilt: boolean
  pipeMeshes: Mesh[]
}

export class PropsView {
  private readonly terminals = new Map<string, SimpleProp>()
  private readonly radios = new Map<string, SimpleProp>()
  private readonly switches = new Map<string, SimpleProp>()
  /** §16.6: NETSAFE-сейфы — отдельная карта: свой тултип/джек-лейбл
   *  («NETSAFE», не «ТЕРМИНАЛ») и свой глиф на миникарте. */
  private readonly safes = new Map<string, SimpleProp>()
  /** §16.6: PHYSAFE — динамический проп (ездит с носителем), отдельные
   *  меши и позиция; обновляется из snap.props каждый тик. */
  private physafeParts: Mesh[] = []
  private physafePos: { x: number; y: number; z: number; carrier: number } | null = null
  /** §16.12: платформы лифтов — per-lift состояние: меши + лерп-Y
   *  (снапы 20 Гц, платформа движется — без сглаживания дёргается). */
  // offsets — смещение части по Y относительно верха платформы (кооп §18.2:
  // у арены не задано — части стоят на curY, как раньше); liftBtnOf — кнопка,
  // стоящая на платформе этого лифта (её глиф едет вместе с лифтом).
  private lifts = new Map<
    string,
    { parts: Mesh[]; offsets?: number[]; x: number; z: number; half: number; thick: number; curY: number; targetY: number; cap: Mesh }
  >()
  private readonly liftBtnOf = new Map<string, string>()
  private readonly liftBtns = new Map<string, SimpleProp>()
  /** Текущая отрисованная позиция меша — lerp к снап-цели (носитель
   *  движется плавно, снапы 20 Гц — без lerp сейф дёргается). */
  private physafeCur: { x: number; y: number; z: number } | null = null
  private readonly doors = new Map<string, DoorView>()
  /** §16.7: двери с код-замком и клавиатуры (space у клавиатуры → пад). */
  private readonly lockedDoors = new Set<string>()
  private readonly codeDoors = new Map<string, SimpleProp & { door: string }>()
  /** Рубильники питания (§18.4): рычаг и лампа красятся по open из снапа. */
  private readonly breakers = new Map<string, { id: string; x: number; y: number; z: number; open: boolean; lever: Mesh; led: Mesh }>()
  /** door id → длина кода (codeLen из карты, §18.6). */
  private readonly codeLen = new Map<string, number>()
  private readonly cables = new Map<string, CableView>()
  private readonly cameras = new Map<string, CameraView>()
  /** §13.7 REC: setViewing от main (fullscreen/панели), фаза мигания, часы. */
  private camViewing = new Set<string>()
  private recPhase = true
  private recT = 0
  private readonly gases = new Map<string, GasView>()
  private readonly fires = new Map<string, FireView>()
  private readonly valves = new Map<string, ValveView>()
  private readonly mats: Record<string, StandardMaterial>
  private miniCache: MiniProp[] = []
  /** Ловушки коопа (§18.8): корпуса и телеграфы. */
  trapViews: TrapViews | null = null
  private extractFrame: LinesMesh | null = null
  private extractBeacons: StandardMaterial | null = null
  private readonly trapProps = new Map<string, TrapProp>()
  /** §18.8: разбитые ловушки — не цели прицел-огня. */
  private readonly trapDead = new Set<string>()
  /** §18.5: разбитые реле — не цели прицел-огня. */
  private readonly relayDead = new Set<string>()
  /** Кооп (ГДД §18): ЭМИ-излучатели — сетевые устройства; прочие объекты
   *  режима — меши по id + карточка для тултипа; реле гаснет при
   *  уничтожении, мост едет по snap-позиции (как лифт). */
  private readonly empDevs = new Map<string, SimpleProp>()
  private readonly coopParts = new Map<string, Mesh[]>()
  /** §18.11: зона эвакуации — линии и маяки (см. buildExtract). */
  private readonly tapeLeds = new Map<string, Mesh>() // §18.11: индикатор кассеты (горит у носителя)
  private readonly coopInfo = new Map<string, { kind: PropKind; label: string; pos: [number, number, number]; size: [number, number, number] }>()
  private readonly relayLeds = new Map<string, Mesh>()
  private bridges = new Map<string, { parts: Mesh[]; x: number; z: number; curY: number; targetY: number }>()
  /** Владелец камеры — своя команда или чужая (ставит main.ts: знает myId и
   *  ростер; null = неизвестно, LED остаётся нейтральным). */
  private ownerState: ((owner: number) => 'own' | 'foe') | null = null
  /** Коллайдеры стен (kind 'wall') — propAt не показывает пропсы сквозь стены
   *  (плейтест: наводка на клавиатуру за стеной отвечала «ОГОНЬ LV3 — ГОРИТ»). */
  private walls: { min: [number, number, number]; max: [number, number, number] }[] = []

  private constructor(private scene: Scene) {
    const mk = (name: string, diffuse: [number, number, number], emissive: [number, number, number]): StandardMaterial => {
      const m = new StandardMaterial(`mat.prop.${name}`, scene)
      m.diffuseColor = new Color3(...diffuse)
      m.emissiveColor = new Color3(...emissive)
      m.specularColor = Color3.Black()
      return m
    }
    const glow = (name: string, c: [number, number, number]): StandardMaterial => {
      const m = new StandardMaterial(`mat.prop.${name}`, scene)
      m.emissiveColor = new Color3(...c)
      m.disableLighting = true
      return m
    }
    this.mats = {
      body: mk('body', [0.03, 0.05, 0.04], [0.008, 0.02, 0.014]),
      screen: glow('screen', [0.05, 0.8, 0.38]),
      door: mk('door', [0.04, 0.07, 0.055], [0.01, 0.03, 0.02]),
      antenna: glow('antenna', [0.2, 0.9, 0.5]),
      led: glow('led', [0.15, 0.75, 0.42]),
      // Кабели — самосветящийся янтарь (плейтест M2-2: «не видно, как идут
      // провода»): контраст к зелёной неоновой теме, виден и у тёмного пола.
      cable: glow('cable', [0.85, 0.55, 0.1]),
      // Водопроводные трубы — приглушённый синий (ревебр owner): отличим от
      // янтарных сетевых кабелей, не спорит с оранжевым огнём.
      pipe: glow('pipe', [0.16, 0.3, 0.5]),
      sphere: glow('sphere', [0.04, 0.3, 0.16]),
      // Кооп: объекты режима (§18) — красная сигнальная пластика ИИ,
      // янтарный архив, пурпур ЭМИ и обгоревший корпус разбитого реле.
      coopRed: glow('coopRed', [0.9, 0.12, 0.2]),
      coopAmber: glow('coopAmber', [0.95, 0.6, 0.1]),
      coopGreen: glow('coopGreen', [0.2, 0.95, 0.5]), // §18.11: рамка зоны эвакуации
      coopViolet: glow('coopViolet', [0.8, 0.2, 0.9]),
      coopDark: mk('coopDark', [0.02, 0.02, 0.02], [0.004, 0.004, 0.004]),
    }
    this.mats.sphere.alpha = 0.06 // тусклая сфера радиуса радио-точки, видна всем
  }

  static build(scene: Scene, map: GameMap): PropsView {
    const view = new PropsView(scene)
    const props = parseMapProps(map.props)
    const propById = new Map(props.map((p) => [p.id, p]))
    for (const prop of props) {
      switch (prop.kind) {
        case 'terminal':
          view.buildTerminal(prop.id, prop.pos)
          break
        case 'srv':
          view.buildSrv(prop.id, prop.pos)
          break
        case 'safe':
          view.buildSafe(prop.id, prop.pos)
          break
        case 'physafe':
          view.buildPhysafe(prop.id, prop.pos)
          break
        case 'lift':
          // Кооп (§18.2): многоразовые лифты стоят не на 2F арены —
          // строятся одной платформой, без крышки и рельс «Firebird.ai» не нужно.
          if (prop.pos[1] !== 8) view.buildCoopLift(prop.id, prop.pos, prop.size)
          else view.buildLift(prop.id, prop.pos, prop.size ?? [2.7, 0.85, 2.7])
          break
        case 'liftbtn':
          view.buildLiftBtn(prop.id, prop.pos, prop.onPlatform ? prop.to : null)
          break
        case 'keypad':
          view.buildKeypad(prop.id, prop.pos, prop.to, propById.get(prop.to ?? ''))
          break
        case 'radio':
          view.buildRadio(prop.id, prop.pos, prop.radius)
          break
        case 'switch':
          view.buildSwitch(prop.id, prop.pos)
          break
        case 'door':
          view.buildDoor(prop.id, prop.pos, prop.axis, prop.size, prop.locked)
          view.codeLen.set(prop.id, prop.codeLen) // §18.6: шлюзы — 4 цифры, шахта лифта — 6
          break
        case 'cable':
          view.buildCable(prop.id, prop.points)
          break
        case 'camera':
          view.buildCamera(prop.id, prop.pos, prop.yaw, prop.pitch)
          break
        case 'gas':
          view.buildGas(prop.id, prop.pos, prop.size)
          break
        case 'fire':
          view.buildFire(prop.id, prop.pos, prop.size, prop.to)
          break
        case 'valve':
          view.buildValve(prop.id, prop.pos)
          break
        case 'emp':
          view.buildEmp(prop.id, prop.pos)
          break
        case 'relay':
        case 'bridge':
        case 'pit':
        case 'droidport':
        case 'archive':
        case 'core':
        case 'note':
        case 'tape': // §18.11: кассета — стартует на месте, ездит по снапу
          view.buildCoop(prop.id, prop.kind, prop.pos, prop.size)
          break
        case 'extract':
          view.buildExtract(prop.id, prop.pos, prop.size)
          break
        case 'breaker':
          view.buildBreaker(prop.id, prop.pos)
          break
        case 'drain':
          view.buildDrain(prop.id, prop.pos)
          break
        case 'crusher':
        case 'trapdoor':
        case 'compactor':
        case 'mine':
        case 'turret':
        case 'zap':
        case 'laser':
        case 'emptrap':
        case 'flood': {
          // ловушка (§18.8): корпус строит TrapViews, метки — здесь
          const tp: TrapProp = { id: prop.id, kind: prop.kind as TrapProp['kind'], pos: prop.pos, size: prop.size, yaw: prop.yaw, axis: prop.axis, style: prop.style }
          view.trapProps.set(prop.id, tp)
          const labelKeys: Record<string, MsgKey> = {
            crusher: 'prop.trap.crusher', trapdoor: 'prop.trap.trapdoor', compactor: 'prop.trap.compactor', mine: 'prop.trap.mine',
            turret: 'prop.trap.turret', zap: 'prop.trap.zap', laser: 'prop.trap.laser', emptrap: 'prop.trap.emptrap', flood: 'prop.trap.flood',
          }
          // обесточенная турель (sleep) — ресурс хакера: trojan, и она прикрывает от дроидов
          const labelKey = labelKeys[prop.kind]
          const label = prop.kind === 'turret' && prop.sleep
            ? t('prop.turretSleep')
            : labelKey !== undefined ? t(labelKey) : prop.kind.toUpperCase()
          view.coopInfo.set(prop.id, { kind: prop.kind as PropKind, label, pos: prop.pos, size: prop.size })
          break
        }
        case 'sign':
        case 'arch':
        case 'lamp':
        case 'car':
        case 'crate':
        case 'stripe':
          view.buildStreet(prop.id, prop.kind, prop.pos, prop.size, prop.text, prop.img, prop.yaw)
          break
      }
    }
    if (view.trapProps.size > 0) {
      // пол ловушки — верхний этаж не выше её корпуса (зона поражения рамкой
      // на полу, а не на высоте центра — баг-репорт owner 2026-12-19)
      view.trapViews = new TrapViews(scene, (y) => {
        let fy = Number.NEGATIVE_INFINITY
        for (const f of map.floors ?? []) if (f.y <= y + 0.01 && f.y > fy) fy = f.y
        return Number.isFinite(fy) ? fy : y
      })
      for (const tp of view.trapProps.values()) view.trapViews.build(tp)
    }
    view.walls = map.colliders
      .filter((c) => c.kind === 'wall')
      .map((c) => ({ min: c.min, max: c.max }))
    view.rebuildMini()
    return view
  }

  /** Убрать все меши из сцены (пересборка под другой режим): все пропсы
   *  создаются с именем prop.<id>… — снос по префиксу надёжнее перечисления
   *  карт состояния; материалы общие, их не трогаем. */
  dispose(): void {
    for (const m of [...this.scene.meshes]) {
      if (m.name.startsWith('prop.')) m.dispose()
    }
    this.terminals.clear()
    this.radios.clear()
    this.switches.clear()
    this.safes.clear()
    this.lifts.clear()
    this.liftBtns.clear()
    this.codeDoors.clear()
    this.codeLen.clear()
    this.breakers.clear()
    this.cables.clear()
    this.cameras.clear()
    this.gases.clear()
    this.fires.clear()
    this.valves.clear()
    this.empDevs.clear()
    this.coopParts.clear()
    this.tapeLeds.clear()
    this.bridges.clear()
    this.relayLeds.clear()
    this.coopInfo.clear()
    this.liftBtnOf.clear()
    this.physafeParts = []
    this.physafePos = null
    this.miniCache = []
    this.trapViews?.dispose()
    this.trapViews = null
    this.extractFrame = null
    this.extractBeacons = null
    this.trapProps.clear()
    this.trapDead.clear()
    this.relayDead.clear()
  }

  /** Контекст владения для LED камер (main.ts знает myId и ростер). */
  setOwnerState(state: ((owner: number) => 'own' | 'foe') | null): void {
    this.ownerState = state
    for (const c of this.cameras.values()) this.tintCamera(c)
  }

  /** Кооп §18.6: шкаф-ЭМИ — корпус и пурпурная катушка на крыше. */
  private buildEmp(id: string, pos: readonly [number, number, number]): void {
    const parts: Mesh[] = []
    const body = MeshBuilder.CreateBox(`prop.${id}`, { width: 1.0, height: 3.2, depth: 0.8 }, this.scene)
    body.position.set(pos[0], pos[1] + 1.6, pos[2])
    body.material = this.mats.body
    const coil = MeshBuilder.CreateSphere(`prop.${id}.coil`, { diameter: 0.7, segments: 8 }, this.scene)
    coil.position.set(pos[0], pos[1] + 3.4, pos[2])
    coil.material = this.mats.coopViolet
    for (const m of [body, coil]) {
      m.isPickable = false
      parts.push(m)
    }
    this.empDevs.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0 })
    this.coopParts.set(id, parts)
    this.coopInfo.set(id, { kind: 'emp', label: t('prop.emp'), pos: [pos[0], pos[1], pos[2]], size: [1.0, 3.4, 0.8] })
  }

  /** Кооп §18.2: лифт «Firebird.ai» — платформа с янтарным кантом; cap —
   *  невидимая заглушка под структуру лифтов арены. */
  private buildCoopLift(id: string, pos: readonly [number, number, number], size: readonly [number, number, number]): void {
    const half = size[0] / 2
    const parts: Mesh[] = []
    const deck = MeshBuilder.CreateBox(`prop.${id}`, { width: size[0], height: size[1], depth: size[0] }, this.scene)
    deck.position.set(pos[0], pos[1] - size[1] / 2, pos[2])
    deck.material = this.mats.body
    const edge = MeshBuilder.CreateBox(`prop.${id}.edge`, { width: size[0] + 0.04, height: 0.08, depth: size[0] + 0.04 }, this.scene)
    edge.position.set(pos[0], pos[1] - 0.04, pos[2])
    edge.material = this.mats.cable
    const cap = MeshBuilder.CreateBox(`prop.${id}.cap`, { width: 0.01, height: 0.01, depth: 0.01 }, this.scene)
    cap.isVisible = false
    for (const m of [deck, edge, cap]) m.isPickable = false
    parts.push(deck, edge)
    // части лежат НИЖЕ верха платформы: их смещения хранятся отдельно,
    // чтобы при движении (position.y = curY + offset) кабина не «прыгала»
    this.lifts.set(id, {
      parts,
      offsets: [-size[1] / 2, -0.04],
      x: pos[0],
      z: pos[2],
      half,
      thick: size[1],
      curY: pos[1],
      targetY: pos[1],
      cap,
    })
  }

  /** Кооп (§18): физические объекты режима — реле, мост, бездна, порт
   *  дроидов, терминал-архив и ядро. Размеры — из карты (pit/bridge) или
   *  фиксированные (остальные — точечные пропсы). */
  private buildCoop(id: string, kind: PropKind, pos: readonly [number, number, number], size: readonly [number, number, number]): void {
    const parts: Mesh[] = []
    const box = (name: string, w: number, h: number, d: number, y: number, mat: StandardMaterial, dx = 0, dz = 0): Mesh => {
      const m = MeshBuilder.CreateBox(`prop.${id}.${name}`, { width: w, height: h, depth: d }, this.scene)
      m.position.set(pos[0] + dx, y, pos[2] + dz)
      m.material = mat
      m.isPickable = false
      parts.push(m)
      return m
    }
    let label = id.toUpperCase()
    let ext: [number, number, number] = [0.8, 1.2, 0.6]
    if (kind === 'relay') {
      box('body', 0.7, 1.2, 0.5, pos[1], this.mats.body)
      this.relayLeds.set(id, box('led', 0.16, 0.16, 0.08, pos[1] + 0.36, this.mats.coopRed, 0, 0.28))
      // ревью владельца 2026-12-19 «что это вообще значит?»: реле бывает и
      // дверное (east-вход, решётки спуска) — называем оба эффекта
      label = t('prop.relay')
    } else if (kind === 'bridge') {
      box('deck', size[0], size[1], size[2], pos[1] - size[1] / 2, this.mats.body)
      box('edge', size[0] + 0.04, 0.08, size[2] + 0.04, pos[1] - 0.04, this.mats.cable)
      this.bridges.set(id, { parts, x: pos[0], z: pos[2], curY: pos[1], targetY: pos[1] })
      label = t('prop.bridge')
      ext = [size[0], size[1], size[2]]
    } else if (kind === 'pit') {
      box('floor', size[0] - 0.2, 0.06, size[2] - 0.2, pos[1] - size[1] / 2 + 0.03, this.mats.coopRed)
      label = t('prop.abyss')
      ext = [size[0], 0.2, size[2]]
    } else if (kind === 'droidport') {
      box('l', 0.3, 2.8, 0.3, pos[1] + 1.4, this.mats.body, -1.1, 0)
      box('r', 0.3, 2.8, 0.3, pos[1] + 1.4, this.mats.body, 1.1, 0)
      box('top', 2.5, 0.3, 0.3, pos[1] + 2.95, this.mats.coopRed)
      label = t('prop.droidPort')
      ext = [2.5, 3.1, 0.4]
    } else if (kind === 'archive') {
      box('body', 0.55, 1.05, 0.42, pos[1] + 0.525, this.mats.body)
      box('screen', 0.4, 0.3, 0.04, pos[1] + 0.85, this.mats.coopAmber, 0, 0.2)
      label = t('prop.archive')
      ext = [0.55, 1.05, 0.42]
    } else if (kind === 'core') {
      box('body', 1.4, 3.6, 1.4, pos[1] + 1.8, this.mats.body)
      box('ring', 1.5, 0.18, 1.5, pos[1] + 2.4, this.mats.coopRed)
      box('ring2', 1.5, 0.18, 1.5, pos[1] + 1.0, this.mats.coopRed)
      label = t('prop.core')
      ext = [1.4, 3.6, 1.4]
    } else if (kind === 'note') {
      // записка (§18.6): тумба с планшетом; [ДЕЙСТВИЕ] — команда получает код
      box('stand', 0.5, 1.0, 0.4, pos[1] + 0.5, this.mats.body)
      box('pad', 0.46, 0.06, 0.34, pos[1] + 1.03, this.mats.coopAmber)
      label = t('prop.note')
      ext = [0.5, 1.1, 0.4]
    } else if (kind === 'tape') {
      // §18.11: кассета с резервной копией весов — физический предмет
      box('case', 0.6, 0.5, 0.5, pos[1] + 0.25, this.mats.body)
      box('win', 0.4, 0.06, 0.06, pos[1] + 0.3, this.mats.cable, 0, 0.26)
      this.tapeLeds.set(id, box('led', 0.14, 0.14, 0.14, pos[1] + 0.52, this.mats.coopAmber))
      label = t('prop.tape')
      ext = [0.7, 0.7, 0.7]
    }
    this.coopParts.set(id, parts)
    this.coopInfo.set(id, { kind, label, pos: [pos[0], pos[1], pos[2]], size: ext })
  }

  /** §18.11: зона эвакуации на улице. Ревью владельца 2026-12-07 («точки
   *  эвакуации чёрные, без всяких граней»): залитая пластина на чёрном фоне
   *  и была чёрной. Теперь — только линии, как весь мир: сетка пола, двойная
   *  рамка, угловые столбы с маяками и вывеска «ЭВАКУАЦИЯ»-билборд. */
  private buildExtract(id: string, pos: readonly [number, number, number], size: readonly [number, number, number]): void {
    const w = size[0], d = size[2]
    const x0 = pos[0] - w / 2, x1 = pos[0] + w / 2, z0 = pos[2] - d / 2, z1 = pos[2] + d / 2
    const y = pos[1] + 0.06
    const v = (x: number, yy: number, z: number): Vector3 => new Vector3(x, yy, z)
    const parts: Mesh[] = []
    // сетка пола с шагом 1 м — площадка читается как посадочная
    const grid: Vector3[][] = []
    for (let x = Math.ceil(x0); x < x1; x += 1) grid.push([v(x, y, z0), v(x, y, z1)])
    for (let z = Math.ceil(z0); z < z1; z += 1) grid.push([v(x0, y, z), v(x1, y, z)])
    const floor = MeshBuilder.CreateLineSystem(`prop.${id}.grid`, { lines: grid }, this.scene)
    floor.color = EXTRACT_COLOR.clone().scale(0.6)
    floor.alpha = 0.4
    floor.isPickable = false
    parts.push(floor)
    // рамка: внешний периметр, внутренний контур и столбы по углам (3,2 м)
    const h = 3.2, inset = 0.35
    const rect = (ax: number, az: number, bx: number, bz: number, yy: number): Vector3[][] =>
      [[v(ax, yy, az), v(bx, yy, az)], [v(bx, yy, az), v(bx, yy, bz)], [v(bx, yy, bz), v(ax, yy, bz)], [v(ax, yy, bz), v(ax, yy, az)]]
    const lines: Vector3[][] = [
      ...rect(x0, z0, x1, z1, y), ...rect(x0, z0, x1, z1, y + 0.12),
      ...rect(x0 + inset, z0 + inset, x1 - inset, z1 - inset, y),
      ...rect(x0, z0, x1, z1, y + h),
    ]
    for (const [cx, cz] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]] as const) {
      lines.push([v(cx, y, cz), v(cx, y + h, cz)])
    }
    const frame = MeshBuilder.CreateLineSystem(`prop.${id}.frame`, { lines }, this.scene)
    frame.color = EXTRACT_COLOR
    frame.alpha = 1
    frame.isPickable = false
    parts.push(frame)
    // маяки на столбах — яркие точки, видны от здания через всю улицу
    const beaconMat = new StandardMaterial(`prop.${id}.beacon`, this.scene)
    beaconMat.disableLighting = true
    beaconMat.emissiveColor = EXTRACT_COLOR
    beaconMat.diffuseColor = Color3.Black()
    for (const [cx, cz] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]] as const) {
      const b = MeshBuilder.CreateSphere(`prop.${id}.beacon`, { diameter: 0.4, segments: 6 }, this.scene)
      b.position.set(cx, y + h + 0.2, cz)
      b.material = beaconMat
      b.isPickable = false
      parts.push(b)
    }
    // вывеска — билборд над центром площадки: поворачивается за камерой
    // вокруг вертикали, текст читается с любой стороны подхода (баг-репорт
    // владельца 2026-12-18: плоскость на южной кромке читалась только с севера)
    const plane = MeshBuilder.CreatePlane(`prop.${id}.text`, { width: 5, height: 0.95, sideOrientation: Mesh.DOUBLESIDE }, this.scene)
    plane.position.set(pos[0], y + h + 0.8, pos[2])
    plane.billboardMode = Mesh.BILLBOARDMODE_Y
    const tex = new DynamicTexture(`prop.${id}.tex`, { width: 512, height: 96 }, this.scene, false)
    tex.drawText(t('prop.evacTex'), 8, 72, 'bold 60px monospace', '#b8ffd9', '#04120b', true, true)
    const mat = new StandardMaterial(`prop.${id}.texmat`, this.scene)
    mat.diffuseTexture = tex
    mat.emissiveTexture = tex
    mat.disableLighting = true
    plane.material = mat
    plane.isPickable = false
    parts.push(plane)
    this.coopParts.set(id, parts)
    this.extractFrame = frame
    this.extractBeacons = beaconMat
    this.coopInfo.set(id, { kind: 'extract', label: t('prop.evac'), pos: [pos[0], pos[1], pos[2]], size: [w, 0.2, d] })
  }

  /** §18.11: эвакуация возможна (heist.ready — расшифрованные весы в деке
   *  или кассета не дома) — зона эвакуации «горит» (тёплый цвет вместо
   *  зелёного): игрок издалека видит, куда бежать. */
  setExtractHot(hot: boolean): void {
    if (this.extractFrame === null || this.extractBeacons === null) return
    const c = hot ? EXTRACT_HOT : EXTRACT_COLOR
    this.extractFrame.color = c
    this.extractBeacons.emissiveColor = c
  }

  /** Улица-подъезд (§18.2, ревью владельца «улица пустая, вход не
   *  читается»): декоративные пропсы с текстом из данных карты. Чистый
   *  визуал — коллайдеры стоят на сервере; состояние в снапшот не несёт. */
  private buildStreet(
    id: string,
    kind: PropKind,
    pos: readonly [number, number, number],
    size: readonly [number, number, number],
    text: string,
    img = '',
    yaw = 0,
  ): void {
    const box = (name: string, w: number, h: number, d: number, y: number, mat: StandardMaterial, dx = 0, dz = 0): Mesh => {
      const m = MeshBuilder.CreateBox(`prop.${id}.${name}`, { width: w, height: h, depth: d }, this.scene)
      m.position.set(pos[0] + dx, y, pos[2] + dz)
      m.material = mat
      m.isPickable = false
      return m
    }
    // Твёрдые тела — с гранями, как стены карты (§18.11, баг-репорт владельца
    // 2026-12-18 «скрытая стена на углу» у зоны эвакуации): коллайдеры
    // фонаря, машины и контейнера непроходимы, а почти чёрное тело без граней
    // в темноте невидимо.
    const solid = (m: Mesh): Mesh => {
      m.enableEdgesRendering(0.95)
      m.edgesWidth = 2.2
      m.edgesColor = new Color4(0.22, 1.0, 0.6, 0.6)
      return m
    }
    switch (kind) {
      case 'sign': {
        // панель + светящийся текст (DynamicTexture) или логотип (img) —
        // по плоскости на каждой стороне панели, чуть выступая над гранью
        const panel = box('panel', size[0], size[1], size[2], pos[1], this.mats.body)
        panel.rotation.y = yaw // подложка повёрнута вместе с лицом — иначе на стене x-плоскости торчит боком
        const mat = new StandardMaterial(`prop.${id}.texmat`, this.scene)
        mat.disableLighting = true
        let tex: Texture
        if (img !== '') {
          // логотип: файл с прозрачностью поверх тёмной панели; альфа — из
          // самой текстуры (штатный путь Babylon, без ручной отрисовки)
          tex = new Texture(img, this.scene, false)
          tex.hasAlpha = true
          mat.useAlphaFromDiffuseTexture = true
        } else {
          const dyn = new DynamicTexture(`prop.${id}.tex`, { width: 512, height: 96 }, this.scene, false)
          dyn.drawText(text, 8, 72, 'bold 64px monospace', '#37ff9b', '#04120b', true, true)
          tex = dyn
        }
        mat.diffuseTexture = tex
        mat.emissiveTexture = tex
        for (const dir of [1, -1]) {
          const side = MeshBuilder.CreatePlane(`prop.${id}.text${dir > 0 ? '' : '.back'}`, { width: size[0] * 0.92, height: size[1] * 0.8 }, this.scene)
          // лицевой слой плоскости Вавилон смотрит по локальному −z — у
          // базовой ориентации (yaw 0) наружу, на юг; отступ от грани панели
          const off = dir * (size[2] / 2 + 0.02)
          side.position.set(pos[0] + Math.sin(yaw) * off, pos[1], pos[2] + Math.cos(yaw) * off)
          side.rotation.y = yaw + (dir > 0 ? Math.PI : 0)
          side.material = mat
          side.isPickable = false
        }
        panel.isPickable = false
        break
      }
      case 'arch':
        // рамка-сканер: пилоны + светящаяся перекладина над головой
        solid(box('pl', 0.5, 3.6, 0.5, pos[1] + 1.8, this.mats.body, -2.1, 0))
        solid(box('pr', 0.5, 3.6, 0.5, pos[1] + 1.8, this.mats.body, 2.1, 0))
        box('beam', 4.7, 0.35, 0.55, pos[1] + 3.75, this.mats.coopAmber)
        break
      case 'lamp':
        solid(box('pole', 0.3, 4.2, 0.3, pos[1] + 2.1, this.mats.body))
        box('head', 1.1, 0.22, 0.5, pos[1] + 4.3, this.mats.coopAmber, 0, 0.45)
        break
      case 'car':
        solid(box('body', size[0], 0.9, size[2], pos[1] + 0.45, this.mats.body))
        solid(box('cabin', size[0] * 0.55, 0.75, size[2] * 0.8, pos[1] + 1.2, this.mats.body, -size[0] * 0.1, 0))
        box('tail', 0.06, 0.14, size[2] * 0.75, pos[1] + 0.75, this.mats.coopRed, size[0] / 2 - 0.02, 0)
        break
      case 'crate':
        solid(box('body', size[0], 1.5, size[2], pos[1] + 0.75, this.mats.body))
        box('mark', size[0] + 0.05, 0.12, size[2] + 0.05, pos[1] + 1.1, this.mats.coopAmber)
        break
      default:
        // stripe — плоская полоса разметки на полу, без коллизий
        box('line', size[0], 0.04, size[2], pos[1] + 0.02, this.mats.coopAmber)
        break
    }
  }

  private buildTerminal(id: string, pos: readonly [number, number, number]): void {
    const body = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.55, height: 1.05, depth: 0.42 }, this.scene)
    body.position.set(pos[0], pos[1] + 0.525, pos[2])
    body.material = this.mats.body
    body.isPickable = false
    const screen = MeshBuilder.CreatePlane(
      `prop.${id}.screen`,
      { width: 0.46, height: 0.34, sideOrientation: Mesh.DOUBLESIDE },
      this.scene,
    )
    screen.position.set(pos[0], pos[1] + 1.16, pos[2])
    screen.rotation.x = -0.16
    screen.material = this.mats.screen
    screen.isPickable = false
    this.terminals.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0 })
  }

  private buildRadio(id: string, pos: readonly [number, number, number], radius: number): void {
    const mast = MeshBuilder.CreateCylinder(`prop.${id}.mast`, { diameter: 0.12, height: 1.5 }, this.scene)
    mast.position.set(pos[0], pos[1] + 0.75, pos[2])
    mast.material = this.mats.body
    mast.isPickable = false
    const head = MeshBuilder.CreateBox(`prop.${id}.head`, { width: 0.34, height: 0.22, depth: 0.34 }, this.scene)
    head.position.set(pos[0], pos[1] + 1.56, pos[2])
    head.material = this.mats.body
    head.isPickable = false
    const antenna = MeshBuilder.CreateCylinder(`prop.${id}.ant`, { diameter: 0.035, height: 0.9 }, this.scene)
    antenna.position.set(pos[0], pos[1] + 2.1, pos[2])
    antenna.material = this.mats.antenna
    antenna.isPickable = false
    const sphere = MeshBuilder.CreateSphere(`prop.${id}.sphere`, { diameter: radius * 2, segments: 12 }, this.scene)
    sphere.position.set(pos[0], pos[1] + 1, pos[2])
    sphere.material = this.mats.sphere
    sphere.isPickable = false
    this.radios.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius })
  }

  /** SRV (§16.5): серверная стойка — выше и толще терминала. */
  private buildSrv(id: string, pos: readonly [number, number, number]): void {
    const tower = MeshBuilder.CreateBox(`prop.${id}`, { width: 1.2, height: 2.2, depth: 0.8 }, this.scene)
    tower.position.set(pos[0], pos[1] + 1.1, pos[2])
    tower.material = this.mats.body
    tower.isPickable = false
    const led = MeshBuilder.CreateBox(`prop.${id}.led`, { width: 0.9, height: 0.08, depth: 0.6 }, this.scene)
    led.position.set(pos[0], pos[1] + 2.26, pos[2])
    led.material = this.mats.led
    led.isPickable = false
    this.terminals.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0 })
  }

  /** §16.6: NETSAFE — тумба-сейф у s3: корпус + дверца с ручкой. Хранит
   *  safe_key; без щита (защита = дверь-код + лава + дистанция, §16.6). */
  private buildSafe(id: string, pos: readonly [number, number, number]): void {
    const body = MeshBuilder.CreateBox(`prop.${id}`, { width: 1.0, height: 1.1, depth: 1.0 }, this.scene)
    body.position.set(pos[0], pos[1] + 0.55, pos[2])
    body.material = this.mats.body
    body.isPickable = false
    const face = MeshBuilder.CreateBox(`prop.${id}.face`, { width: 0.7, height: 0.7, depth: 0.06 }, this.scene)
    face.position.set(pos[0], pos[1] + 0.55, pos[2] + 0.51)
    face.material = this.mats.pipe // приглушённый синий — отличим от терминала
    face.isPickable = false
    const handle = MeshBuilder.CreateCylinder(`prop.${id}.h`, { diameter: 0.08, height: 0.3 }, this.scene)
    handle.position.set(pos[0] + 0.22, pos[1] + 0.55, pos[2] + 0.55)
    handle.rotation.z = Math.PI / 2
    handle.material = this.mats.led
    handle.isPickable = false
    this.safes.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0 })
  }

  /** §16.6: PHYSAFE — янтарный сейф за код-дверьми (вне сети). Меши
   *  переезжают из snap.props: на земле — на месте, carriedBy — у носителя. */
  private buildPhysafe(id: string, pos: readonly [number, number, number]): void {
    const body = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.9, height: 0.9, depth: 0.9 }, this.scene)
    body.position.set(pos[0], pos[1] + 0.45, pos[2])
    body.material = this.mats.body
    body.isPickable = false
    const face = MeshBuilder.CreateBox(`prop.${id}.face`, { width: 0.6, height: 0.6, depth: 0.06 }, this.scene)
    face.position.set(pos[0], pos[1] + 0.45, pos[2] + 0.47)
    face.material = this.mats.cable // янтарь — гонка за сейфом видна издалека
    face.isPickable = false
    const led = MeshBuilder.CreateBox(`prop.${id}.led`, { width: 0.2, height: 0.05, depth: 0.1 }, this.scene)
    led.position.set(pos[0], pos[1] + 0.95, pos[2])
    led.material = this.mats.cable
    led.isPickable = false
    this.physafeParts = [body, face, led]
    this.physafePos = { x: pos[0], y: pos[1], z: pos[2], carrier: 0 }
    this.physafeCur = { x: pos[0], y: pos[1], z: pos[2] }
  }

  /** §16.12: платформа лифта — едет между этажами по снапу (лерп в tick). */
  private buildLift(id: string, pos: readonly [number, number, number], size: readonly [number, number, number]): void {
    const [w, h, d] = size
    const plat = MeshBuilder.CreateBox(`prop.${id}`, { width: w, height: h, depth: d }, this.scene)
    plat.position.set(pos[0], pos[1] - h / 2, pos[2])
    plat.material = this.mats.body
    plat.isPickable = false
    const edge = MeshBuilder.CreateBox(`prop.${id}.edge`, { width: w, height: 0.05, depth: d }, this.scene)
    edge.position.set(pos[0], pos[1] - 0.02, pos[2])
    edge.material = this.mats.cable // янтарная кромка — видно, где площадка
    edge.isPickable = false
    // крышка проёма 2F: появляется, когда платформа спустилась (плейтест
    // «тупо дыра остаётся… проваливаешься»)
    const cap = MeshBuilder.CreateBox(`prop.${id}.cap`, { width: w, height: h, depth: d }, this.scene)
    cap.position.set(pos[0], 8 - h / 2, pos[2])
    cap.material = this.mats.body
    cap.isVisible = false
    // окаймляющие грани проёма + направляющие шахты (плейтест «потолок
    // вообще бездонный =)… надо потолок визуализировать»): янтарная рама
    // по периметру дыры на НИЖНЕЙ грани плиты 2F (y=7) + 4 стойки-рельса
    // до пола 1F — шахта читается и сверху, и при спуске
    const rimY = 7 - 0.05
    const rimD = d / 2 + 0.12
    const rimMat = this.mats.cable
    const rims: [number, number, number, number, number, number][] = [
      // вдоль X (север/юг грани)
      [pos[0], rimY, pos[2] - rimD, w + 0.24, 0.1, 0.12],
      [pos[0], rimY, pos[2] + rimD, w + 0.24, 0.1, 0.12],
      // вдоль Z (запад/восток грани)
      [pos[0] - rimD, rimY, pos[2], 0.12, 0.1, d + 0.24],
      [pos[0] + rimD, rimY, pos[2], 0.12, 0.1, d + 0.24],
    ]
    for (let i = 0; i < rims.length; i++) {
      const [rx, ry, rz, rw, rh, rd] = rims[i]
      const rim = MeshBuilder.CreateBox(`prop.${id}.rim${i}`, { width: rw, height: rh, depth: rd }, this.scene)
      rim.position.set(rx, ry, rz)
      rim.material = rimMat
      rim.isPickable = false
    }
    // рельсы по углам: от пола 1F до плиты 2F
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const rail = MeshBuilder.CreateBox(`prop.${id}.rail${sx}${sz}`, { width: 0.08, height: 7, depth: 0.08 }, this.scene)
        rail.position.set(pos[0] + sx * rimD, 4.5, pos[2] + sz * rimD)
        rail.material = rimMat
        rail.isPickable = false
      }
    }
    this.lifts.set(id, {
      parts: [plat, edge],
      x: pos[0],
      z: pos[2],
      half: w / 2,
      thick: h,
      curY: pos[1],
      targetY: pos[1],
      cap,
    })
  }

  /** §16.12: кнопка-пьедестал лифта на 2F — физика, space.
   *  Кооп (§18.2, решение владельца): кнопка стоит на платформе — её меши
   *  становятся частями лифта (liftId) и едут вместе с ней. */
  private buildLiftBtn(id: string, pos: readonly [number, number, number], liftId: string | null = null): void {
    const ped = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.34, height: 1.1, depth: 0.34 }, this.scene)
    ped.position.set(pos[0], pos[1] + 0.55, pos[2])
    ped.material = this.mats.body
    ped.isPickable = false
    const lamp = MeshBuilder.CreateBox(`prop.${id}.lamp`, { width: 0.22, height: 0.16, depth: 0.08 }, this.scene)
    lamp.position.set(pos[0], pos[1] + 1.1, pos[2])
    lamp.material = this.mats.cable
    lamp.isPickable = false
    this.liftBtns.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0 })
    const lift = liftId !== null ? this.lifts.get(liftId) : undefined
    if (liftId !== null && lift !== undefined) {
      const base = lift.offsets ?? lift.parts.slice(0, -2).map(() => 0)
      lift.parts.push(ped, lamp)
      lift.offsets = [...base, 0.55, 1.1]
      this.liftBtnOf.set(id, liftId)
    }
  }

  /** §16.7: маленькая клавиатура-пропс у запертой двери — точка space.
   *  Решение владельца: «сама физическая клава пусть будет 10 точек» —
   *  сетка 3×4 цифровых точек (1–9, 0), а не параллелепипед.
   *  Плоскость клавиатуры — на стену: тонкая подложка разворачивается к
   *  комнате по положению (стена z-плоскости или x-плоскости). */
  private buildKeypad(id: string, pos: readonly [number, number, number], to: string | null, door?: MapProp): void {
    if (to === null) return
    // какая ось стены: у двери в данных — по её оси (полотно вдоль x → стена
    // в плоскости z), иначе аренная эвристика «далеко от центра карты»
    // (баг-репорт владельца 2026-12-19: клавиатура GATEB-3 стояла боком)
    const alongZ = door !== undefined ? door.axis === 'x' : Math.abs(pos[2] - 32) > Math.abs(pos[0] - 32)
    // кнопки смотрят ОТ двери — на ту сторону стены, где стоит клавиатура
    // (игрок подходит к замку с этой же стороны); без двери — от центра карты
    const away = (v: number): number => (v === 0 ? 1 : Math.sign(v))
    const cx = pos[0]
    const cy = pos[1] + 1.3
    const cz = pos[2]
    const backing = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.3, height: 0.4, depth: 0.05 }, this.scene)
    backing.position.set(cx, cy, cz)
    if (alongZ) backing.rotation.y = 0
    else backing.rotation.y = Math.PI / 2
    backing.material = this.mats.body
    backing.isPickable = false
    // 10 точек: 3 колонки × 3 ряда + нижняя «0», шаг 0.08/0.09
    const dotR = 0.022
    const cols = [-0.08, 0, 0.08]
    const rows = [0.11, 0.02, -0.07, -0.16]
    const keys: [number, number][] = [
      [cols[0], rows[0]], [cols[1], rows[0]], [cols[2], rows[0]],
      [cols[0], rows[1]], [cols[1], rows[1]], [cols[2], rows[1]],
      [cols[0], rows[2]], [cols[1], rows[2]], [cols[2], rows[2]],
      [cols[1], rows[3]],
    ]
    // Точки — ОТ центра карты (наружу): клавиатуры висят на внешних стенах,
    // кнопки должны смотреть на игрока, идущего к комнате (плейтест:
    // «кнопки в другую сторону разверни, не в центр, а от центра»).
    const off = 0.05
    for (let i = 0; i < keys.length; i++) {
      const dot = MeshBuilder.CreateSphere(`prop.${id}.k${i}`, { diameter: dotR * 2, segments: 6 }, this.scene)
      const [dx, dy] = keys[i]
      if (alongZ) {
        const dz = door !== undefined ? away(cz - door.pos[2]) * off : Math.sign(cz - 32) * off
        dot.position.set(cx + dx, cy + dy, cz + dz)
      } else {
        const ddx = door !== undefined ? away(cx - door.pos[0]) * off : Math.sign(cx - 32) * off
        dot.position.set(cx + ddx, cy + dy, cz + dx)
      }
      dot.material = this.mats.led
      dot.isPickable = false
    }
    this.codeDoors.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0, door: to })
  }

  private buildSwitch(id: string, pos: readonly [number, number, number]): void {
    const cab = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.5, height: 0.85, depth: 0.28 }, this.scene)
    cab.position.set(pos[0], pos[1] + 0.425, pos[2])
    cab.material = this.mats.body
    cab.isPickable = false
    const led = MeshBuilder.CreateBox(`prop.${id}.led`, { width: 0.36, height: 0.05, depth: 0.2 }, this.scene)
    led.position.set(pos[0], pos[1] + 0.88, pos[2])
    led.material = this.mats.led
    led.isPickable = false
    this.switches.set(id, { id, x: pos[0], y: pos[1], z: pos[2], radius: 0 })
  }

  private buildDoor(
    id: string,
    pos: readonly [number, number, number],
    axis: 'x' | 'z',
    size: readonly [number, number, number],
    locked = false,
  ): void {
    if (locked) this.lockedDoors.add(id)
    // size — мировые габариты [X, Y, Z], та же конвенция, что у серверного
    // блокера (server/cyber.go: d.box из pos±size/2). Раньше axis 'z' ветка
    // трактует size[0] как толщину, а size[2] как длину — d5/d6 рисовались
    // повёрнутыми на 90°: полотно лежало поперёк проёма («tooltip ЗАКРЫТА, а
    // дверь стоит не в двери», плейтест 2026-11-21).
    const [sx, h, sz] = size
    const len = axis === 'x' ? sx : sz // длинная сторона полотна — вдоль оси
    const thick = axis === 'x' ? sz : sx
    const pivot = new TransformNode(`prop.${id}.pivot`, this.scene)
    // Вертикальный выезд (решение владельца): полотно уезжает вверх на свою
    // высоту, как вратарская/шлюз. pivot держит базовую позицию центра.
    pivot.position.set(pos[0], pos[1], pos[2])
    const panel = MeshBuilder.CreateBox(`prop.${id}`, { width: sx, height: h, depth: sz }, this.scene)
    panel.parent = pivot
    panel.position.set(0, h / 2, 0)
    panel.material = this.mats.door
    panel.isPickable = false
    panel.enableEdgesRendering(0.95)
    panel.edgesWidth = 2.2
    panel.edgesColor = new Color4(0.22, 1.0, 0.6, 0.7)
    // Сервисный порт двери (§12.1 «дорогой вход», плейтест 2026-11-17:
    // «странно в стенку стоять и смотреть»; ревизия: «на одной двери замок
    // изнутри, на второй снаружи») — щиток с проводами и LED на ОБЕИХ
    // сторонах полотна у пола: замок виден, с какой стороны ни подошёл.
    // Едет с полотном.
    const portOff = len / 2 - 0.25 // у края полотна по его длинной оси
    const ledMat = new StandardMaterial(`mat.prop.${id}.portled`, this.scene)
    ledMat.emissiveColor = new Color3(0.15, 0.7, 0.35)
    ledMat.disableLighting = true
    for (const face of [1, -1]) {
      // face=1 — «передняя» сторона по нормали (z для axis x, x для axis z)
      const px = axis === 'x' ? portOff : (thick / 2 + 0.04) * face
      const pz = axis === 'x' ? (thick / 2 + 0.04) * face : portOff
      const port = MeshBuilder.CreateBox(`prop.${id}.port${face}`, { width: 0.26, height: 0.36, depth: 0.08 }, this.scene)
      port.parent = panel
      port.position.set(px, -h / 2 + 0.5, pz)
      if (axis === 'z') port.rotation.y = Math.PI / 2 // тонкой стороной из полотна
      port.material = this.mats.body
      port.isPickable = false
      for (const wx of [-0.06, 0.06]) {
        const wire = MeshBuilder.CreateCylinder(`prop.${id}.wire${face}`, { diameter: 0.025, height: 0.42 }, this.scene)
        wire.parent = panel
        wire.position.set(
          px + (axis === 'x' ? wx : 0),
          -h / 2 + 0.24,
          pz + (axis === 'x' ? 0 : wx),
        )
        wire.material = this.mats.antenna
        wire.isPickable = false
      }
      const led = MeshBuilder.CreateBox(`prop.${id}.portled${face}`, { width: 0.08, height: 0.05, depth: 0.03 }, this.scene)
      led.parent = panel
      led.position.set(
        px + (axis === 'x' ? 0 : 0.05 * face),
        -h / 2 + 0.72,
        pz + (axis === 'x' ? 0.05 * face : 0),
      )
      led.material = ledMat
      led.isPickable = false
    }
    this.doors.set(id, { id, pivot, x: pos[0], z: pos[2], axis, len, thick, h, baseY: pos[1], open: false, angle: 0 })
  }

  /** Камера наблюдения (§13.7): кронштейн + корпус + линза + LED владения.
   *  Мешы корпуса — на layer CAM_PROP: игрок видит камеру, а её собственный
   *  живой вид — нет (без куллинга объектив смотрел на свою линзу/стену —
   *  «зелёный купол на красном полотне», плейтест 2026-11-20). */
  private buildCamera(id: string, pos: readonly [number, number, number], yaw = 0, pitch = 0): void {
    const body = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.34, height: 0.24, depth: 0.42 }, this.scene)
    body.position.set(pos[0], pos[1], pos[2])
    body.material = this.mats.body
    body.isPickable = false
    const lens = MeshBuilder.CreateCylinder(`prop.${id}.lens`, { diameter: 0.14, height: 0.06 }, this.scene)
    lens.rotation.x = Math.PI / 2
    // Линза — на стороне взгляда: объектив смотрит по yaw (§13.7 живой вид)
    const placeLens = (y: number): void => {
      lens.position.set(pos[0] + Math.sin(y) * 0.24, pos[1], pos[2] + Math.cos(y) * 0.24)
    }
    placeLens(yaw)
    lens.material = this.mats.antenna
    lens.isPickable = false
    // LED — свой материал на камеру: цвет динамический (владение из снапа).
    const led = new StandardMaterial(`mat.prop.${id}.led`, this.scene)
    led.emissiveColor = new Color3(0.3, 0.38, 0.34)
    led.disableLighting = true
    const ledMesh = MeshBuilder.CreateBox(`prop.${id}.led`, { width: 0.1, height: 0.05, depth: 0.1 }, this.scene)
    ledMesh.position.set(pos[0], pos[1] + 0.16, pos[2])
    ledMesh.material = led
    ledMesh.isPickable = false
    body.layerMask = CAM_PROP_LAYER
    lens.layerMask = CAM_PROP_LAYER
    ledMesh.layerMask = CAM_PROP_LAYER
    const cam: CameraView = { id, x: pos[0], z: pos[2], fy: pos[1], led, owner: null, yaw, pitch, patrol: false, rec: false, lens }
    this.cameras.set(id, cam)
    this.tintCamera(cam)
  }

  private tintCamera(cam: CameraView): void {
    this.applyLed(cam)
  }

  /** Базовый цвет LED владения (без REC-мигания). */
  private baseLed(cam: CameraView): Color3 {
    if (cam.owner === null || this.ownerState === null) {
      return new Color3(0.3, 0.38, 0.34) // нейтральная: тускло-серый
    }
    // LED владения: своё — белый (WhiteHat/союзник), чужое — красный
    // (чёрный LED не виден на тёмном корпусе камеры).
    return this.ownerState(cam.owner) === 'own' ? new Color3(1, 1, 1) : new Color3(1.0, 0.3, 0.37)
  }

  /** §13.7 REC-мигание: LED «пишущей» камеры пульсирует 1 Гц затемнением —
   *  видно с земли, что в неё сейчас смотрят (V или таб hackview). */
  private applyLed(cam: CameraView): void {
    const base = this.baseLed(cam)
    // §13.7 REC: пульс по серверному флагу (все клиенты) ИЛИ локальному
    // viewing (мгновенная реакция своего V до прихода снапа).
    if ((this.camViewing.has(cam.id) || cam.rec) && this.recPhase) {
      base.scaleInPlace(0.18)
    }
    cam.led.emissiveColor = base
  }

  /** Камеры, на которые сейчас смотрят (fullscreen-V / панели деки). main
   *  зовёт каждый кадр; мигание тикает в tick(), перекраска — на фазе. */
  setViewing(ids: Iterable<string>): void {
    const next = new Set(ids)
    const changed = next.size !== this.camViewing.size || [...next].some((i) => !this.camViewing.has(i))
    this.camViewing = next
    if (changed) for (const c of this.cameras.values()) this.applyLed(c)
  }

  /** Газ (M4 §14.2): AABB-объём ловушки — полупрозрачный fill + каркас из
   *  рёбер. Материал fill'а динамический (цвет/альфа по состоянию из снапа),
   *  каркас — LinesMesh: у него свой цвет без освещения, телеграф-мигание
   *  дешёвое. Клиент никогда не решает «идёт газ» — только рисует open. */
  private buildGas(id: string, pos: readonly [number, number, number], size: readonly [number, number, number]): void {
    const [w, h, d] = size
    const fillMat = new StandardMaterial(`mat.prop.${id}.gas`, this.scene)
    fillMat.disableLighting = true
    fillMat.emissiveColor = GAS_FILL_IDLE
    fillMat.alpha = 0.06
    fillMat.specularColor = Color3.Black()
    // Объём газа — ПРОНИЦАЕМОЕ облако, не стена (ревью владельца: «прошёл
    // сквозь стену у G2»): низкий бокс заполняет нижнюю треть зоны, а не всю
    // высоту до глаз, чтобы игрок видел, что это туман, а не препятствие.
    const floorY = pos[1] - h / 2
    const fill = MeshBuilder.CreateBox(`prop.${id}`, { width: w, height: h * 0.38, depth: d }, this.scene)
    fill.position.set(pos[0], floorY + h * 0.19, pos[2])
    fill.material = fillMat
    fill.isPickable = false
    // каркас — 12 рёбер коробки; линии рисуем явно, enableEdgesRendering на
    // прозрачном боксе дал бы зет-артефакты поверх самого fill'а
    const hx = w / 2
    const hy = h / 2
    const hz = d / 2
    const v = (sx: number, sy: number, sz: number): Vector3 =>
      new Vector3(pos[0] + sx * hx, pos[1] + sy * hy, pos[2] + sz * hz)
    const corners = [
      v(-1, -1, -1), v(1, -1, -1), v(1, -1, 1), v(-1, -1, 1),
      v(-1, 1, -1), v(1, 1, -1), v(1, 1, 1), v(-1, 1, 1),
    ]
    const edges: [Vector3, Vector3][] = []
    for (const [a, b] of [
      [0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7],
    ] as const) {
      edges.push([corners[a], corners[b]])
    }
    const frame = MeshBuilder.CreateLineSystem(`prop.${id}.frame`, { lines: edges }, this.scene)
    frame.color = GAS_FRAME_IDLE
    frame.alpha = 0.35
    frame.isPickable = false
    const gas: GasView = { id, x: pos[0], y: pos[1], z: pos[2], w, h, d, fill, fillMat, frame, open: false, armedAt: 0 }
    this.gases.set(id, gas)
    this.paintGas(gas, 0)
  }

  /** Состояние → материалы газа. now — производительное время (мс), от него
   *  считаются телеграф и пульсация; дискретное мигание ~4 Гц (ГДД §14.2). */
  private paintGas(g: GasView, now: number): void {
    const telegraph = g.open && g.armedAt > 0 && now - g.armedAt < GAS_TELEGRAPH_S * 1000
    if (!g.open) {
      // закрытый клапан: зона видна ТОЛЬКО каркасом — тонкий контур
      // «здесь будет газ», без заливки, которая читалась стеной
      g.fillMat.emissiveColor = GAS_FILL_IDLE
      g.fillMat.alpha = 0
      g.frame.color = GAS_FRAME_IDLE
      g.frame.alpha = 0.35
    } else if (telegraph) {
      // жёлтое мигание каркаса; fill пока остаётся тусклым — «газ ещё не пошёл»
      g.fillMat.emissiveColor = GAS_FILL_IDLE
      g.fillMat.alpha = 0
      g.frame.color = GAS_FRAME_TELEGRAPH
      g.frame.alpha = Math.floor(now / 125) % 2 === 0 ? 0.95 : 0.15 // ~4 Гц
    } else {
      g.fillMat.emissiveColor = GAS_FILL_ACTIVE
      g.fillMat.alpha = 0.22 + 0.06 * Math.sin(now / 260) // лёгкая пульсация плотности
      g.frame.color = GAS_FRAME_ACTIVE
      g.frame.alpha = 0.85
    }
  }

  /** Огонь (M4 §14.6.1): тонкая горящая полоса на плите. Состояние приходит
   *  через snap-пропс клапана (paintFire) — при билде всегда горит (серверный
   *  default open=false); урон/смерть — на сервере (invariant 1). */
  private buildFire(id: string, pos: readonly [number, number, number], size: readonly [number, number, number], valveId: string | null): void {
    const [w, h, d] = size
    const mat = new StandardMaterial(`mat.prop.${id}.fire`, this.scene)
    mat.disableLighting = true
    mat.emissiveColor = FIRE_BASE.clone() // clone: tick() мутирует цвет на месте, база общая
    mat.diffuseColor = Color3.Black()
    mat.specularColor = Color3.Black()
    mat.alpha = 0.92 // лёгкая прозрачность: пол под полосой читается, край телеграфа виден
    const pool = MeshBuilder.CreateBox(`prop.${id}.fire`, { width: w, height: h, depth: d }, this.scene)
    pool.position.set(pos[0], pos[1], pos[2])
    pool.material = mat
    pool.isPickable = false // ховер-метка — через AABB в propAt, не пикинг меша
    this.fires.set(id, { id, x: pos[0], y: pos[1], z: pos[2], w, h, d, mat, valveId, open: false })
    if (valveId !== null) this.tryValvePipe(valveId) // полоса знает клапан — достраиваем трубу
  }

  /** Состояние клапана → материалы связанной полосы огня: горит — оранжевый
   *  (пульсация в tick()), потушен — тёмный + alpha ~0.35, без пульсации.
   *  Мир — общий телеграф (§14.6.1): burn-состояние видно всем без скана. */
  private paintFire(f: FireView): void {
    if (f.open) {
      f.mat.emissiveColor = FIRE_OUT
      f.mat.alpha = 0.35
    } else {
      f.mat.emissiveColor = FIRE_BASE.clone()
      f.mat.alpha = 0.92
    }
  }

  /** Водяной клапан (§14.6.1, ревебр owner): на потолке при y>5 (карта
   *  задаёт точку подвеса: кабина висит под плитой
   *  y=7 / крышей y=15, маховик снизу) или на стене при низком y (щиток,
   *  маховик сверху). Труба к полосе — отдельным проходом (tryValvePipe):
   *  порядок постройки fire/valve в props не гарантирован.
   *  LED-акцент как у switch'а (сеть та же). */
  /** Рубильник (§18.4): щиток на стене, рычаг и лампа — красная без
   *  питания, зелёная с питанием; [ДЕЙСТВИЕ] включает любой класс. */
  private buildBreaker(id: string, pos: readonly [number, number, number]): void {
    const cab = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.6, height: 1.2, depth: 0.24 }, this.scene)
    cab.position.set(pos[0], pos[1] + 1.2, pos[2])
    cab.material = this.mats.body
    cab.isPickable = false
    const lever = MeshBuilder.CreateBox(`prop.${id}.lever`, { width: 0.12, height: 0.5, depth: 0.12 }, this.scene)
    lever.position.set(pos[0], pos[1] + 1.0, pos[2] + 0.2)
    lever.material = this.mats.coopRed
    lever.isPickable = false
    const led = MeshBuilder.CreateBox(`prop.${id}.led`, { width: 0.2, height: 0.1, depth: 0.06 }, this.scene)
    led.position.set(pos[0], pos[1] + 1.6, pos[2] + 0.15)
    led.material = this.mats.coopRed
    led.isPickable = false
    this.breakers.set(id, { id, x: pos[0], y: pos[1], z: pos[2], open: false, lever, led })
    this.coopInfo.set(id, { kind: 'breaker', label: t('prop.breaker'), pos: [pos[0], pos[1], pos[2]], size: [0.6, 1.2, 0.24] })
  }

  /** §18.8: контроллер слива затопляемой камеры — кабина с вентилем и метка
   *  «[ДЕЙСТВИЕ] ОТКРЫТЬ»: space у слива открывает его любому классу
   *  (запрос owner 2026-12-20). */
  private buildDrain(id: string, pos: readonly [number, number, number]): void {
    const cab = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.4, height: 1, depth: 0.3 }, this.scene)
    cab.position.set(pos[0], pos[1] + 0.5, pos[2])
    cab.material = this.mats.body
    cab.isPickable = false
    const wheel = MeshBuilder.CreateCylinder(`prop.${id}.wheel`, { diameter: 0.36, height: 0.08 }, this.scene)
    wheel.position.set(pos[0], pos[1] + 0.8, pos[2] + 0.2)
    wheel.rotation.x = Math.PI / 2
    wheel.material = this.mats.coopRed
    wheel.isPickable = false
    this.coopInfo.set(id, { kind: 'drain', label: t('prop.drain'), pos: [pos[0], pos[1], pos[2]], size: [0.4, 1, 0.3] })
  }

  private buildValve(id: string, pos: readonly [number, number, number]): void {
    const ceiling = pos[1] > 5 // v1/v2 под плитой (y≈6.1), v3 под крышей (y≈14.1)
    const cab = MeshBuilder.CreateBox(`prop.${id}`, { width: 0.5, height: 0.85, depth: 0.3 }, this.scene)
    cab.position.set(pos[0], pos[1] + 0.425, pos[2])
    cab.material = this.mats.body
    cab.isPickable = false
    const head = MeshBuilder.CreateCylinder(`prop.${id}.head`, { diameter: 0.42, height: 0.08 }, this.scene)
    // на потолке маховик снизу кабины (тянешь вниз), на стене — сверху
    head.position.set(pos[0], ceiling ? pos[1] - 0.2 : pos[1] + 1.05, pos[2])
    head.material = this.mats.led
    head.isPickable = false
    this.valves.set(id, { id, x: pos[0], y: pos[1], z: pos[2], open: false, pipeBuilt: false, pipeMeshes: [] })
    this.tryValvePipe(id)
  }

  /** Труба клапана → полоса (§14.6.1, ревебр owner «вертикально спускаться
   *  по стене, потом по полу»): от потолочного клапана строго вниз вдоль
   *  стены (x,z клапана = прижаты к стене в карте), затем по полу до центра
   *  своей полосы. Приглушённый синий (mats.pipe). Идемпотентна — вызывается
   *  и из buildValve, и из buildFire (кто вторым узнал про обе половины,
   *  тот и построил). */
  private tryValvePipe(id: string): void {
    const v = this.valves.get(id)
    if (v === undefined || v.pipeBuilt) return
    const fire = [...this.fires.values()].find((f) => f.valveId === id)
    if (fire === undefined) return
    const floorY = fire.y - fire.h / 2 // верх плиты, на которой стоит полоса
    // Пол: прямоугольный излом (ревебр owner) — сначала вдоль стены по оси z
    // до z полосы, затем поперёк по x к её центру. Для v3 (z совпадает)
    // средняя точка вырождается — не добавляем её вовсе.
    const pts = [new Vector3(v.x, v.y, v.z), new Vector3(v.x, floorY, v.z)]
    if (Math.abs(v.z - fire.z) > 1e-6) pts.push(new Vector3(v.x, floorY, fire.z))
    pts.push(new Vector3(fire.x, floorY, fire.z))
    const pipe = MeshBuilder.CreateTube(`prop.${id}.pipe`, { path: pts, radius: 0.09 }, this.scene)
    pipe.material = this.mats.pipe
    pipe.isPickable = false
    v.pipeBuilt = true
    v.pipeMeshes = [pipe]
  }

  private buildCable(id: string, points: readonly [number, number, number][]): void {
    if (points.length < 2) return
    const cable: CableView = { id, path: points.map((p) => new Vector3(...p)), meshes: [] }
    this.cables.set(id, cable)
    this.rebuildCable(cable)
  }

  private rebuildCable(cable: CableView): void {
    for (const m of cable.meshes) m.dispose()
    cable.meshes = []
    // Кабель — тонкий янтарный жгут (M2-2: несекционируемый, всегда цел).
    const mesh = MeshBuilder.CreateTube(`prop.${cable.id}`, { path: cable.path, radius: 0.06 }, this.scene)
    mesh.enableEdgesRendering(0.95)
    mesh.edgesWidth = 1.5
    mesh.material = this.mats.cable
    mesh.isPickable = false
    cable.meshes = [mesh]
  }

  /** Live state from snap.props (id → state); unknown ids with positions are
   *  created on the fly so a server-side map update still shows up. */
  updateFromSnap(props: readonly SnapProp[]): void {
    let dirty = false
    for (const p of props) {
      switch (p.kind) {
        case 'door': {
          const door = this.doors.get(p.id)
          if (door !== undefined) {
            if (p.open !== undefined && door.open !== p.open) {
              door.open = p.open
              dirty = true
            }
          } else if (p.x !== undefined && p.y !== undefined && p.z !== undefined) {
            this.buildDoor(p.id, [p.x, p.y, p.z], 'x', [...DOOR_DEFAULT_SIZE])
            dirty = true
          }
          break
        }
        case 'srv':
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          if (this.known(p.id)) break
          this.buildSrv(p.id, [p.x, p.y, p.z])
          dirty = true
          break
        case 'emp':
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          if (!this.known(p.id)) {
            this.buildEmp(p.id, [p.x, p.y, p.z])
            dirty = true
          }
          break
        case 'crusher':
        case 'trapdoor':
        case 'compactor':
        case 'mine':
        case 'turret':
        case 'zap':
        case 'laser':
        case 'emptrap':
        case 'flood':
          // §18.8: фаза ловушки из снапа — плита, стенки, вода, телеграф
          this.trapViews?.update(p)
          if (p.dead === true) this.trapDead.add(p.id)
          else this.trapDead.delete(p.id)
          break
        case 'relay': {
          // Кооп §18.5: разбитое реле гаснет (LED и корпус — обгоревшие)
          const led = this.relayLeds.get(p.id)
          if (p.dead === true) this.relayDead.add(p.id)
          else this.relayDead.delete(p.id)
          if (p.dead === true && led !== undefined && led.material !== this.mats.coopDark) {
            for (const m of this.coopParts.get(p.id) ?? []) m.material = this.mats.coopDark
            const info = this.coopInfo.get(p.id)
            if (info !== undefined) info.label = t('prop.relayDead')
            dirty = true
          }
          break
        }
        case 'bridge': {
          const b = this.bridges.get(p.id)
          if (b !== undefined && p.y !== undefined && Math.abs(b.targetY - p.y) > 0.01) b.targetY = p.y
          break
        }
        case 'terminal':
        case 'radio':
        case 'switch': {
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          if (this.known(p.id)) break
          if (p.kind === 'terminal') this.buildTerminal(p.id, [p.x, p.y, p.z])
          else if (p.kind === 'radio') this.buildRadio(p.id, [p.x, p.y, p.z], p.radius ?? DEFAULT_RADIO_RANGE)
          else this.buildSwitch(p.id, [p.x, p.y, p.z])
          dirty = true
          break
        }
        case 'gas': {
          const gas = this.gases.get(p.id)
          if (gas !== undefined) {
            if (p.open !== undefined && gas.open !== p.open) {
              // телеграф считаем от момента наблюдения flip'а 0→1 (ГДД §14.2,
              // п.4: точность долей секунды не нужна, серверный armAt неsync'ится)
              if (p.open) gas.armedAt = performance.now()
              gas.open = p.open
              dirty = true
            }
          } else if (p.x !== undefined && p.y !== undefined && p.z !== undefined) {
            this.buildGas(p.id, [p.x, p.y, p.z], [...GAS_DEFAULT_SIZE])
            // газ мог приехать уже с открытым клапаном (проп создался позже
            // взвода) — состояние ставим сразу, иначе каркас соврёт до первого flip
            const created = this.gases.get(p.id)
            if (created !== undefined && p.open === true) {
              created.open = true
              created.armedAt = performance.now()
            }
            dirty = true
          }
          break
        }
        case 'camera': {
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          const cam = this.cameras.get(p.id)
          if (cam === undefined) {
            this.buildCamera(p.id, [p.x, p.y, p.z])
            dirty = true
          }
          const owner = p.owner ?? null
          const known = this.cameras.get(p.id)
          if (known !== undefined) {
            if (known.owner !== owner) {
              known.owner = owner
              this.tintCamera(known)
            }
            // §13.7 M6: ориентация — серверное состояние (довороты союзников,
            // автопатруль); линза на меше едет вслед за yaw.
            if (p.yaw !== undefined && p.yaw !== known.yaw) {
              known.yaw = p.yaw
              known.lens.position.set(known.x + Math.sin(known.yaw) * 0.24, known.fy, known.z + Math.cos(known.yaw) * 0.24)
            }
            if (p.pitch !== undefined) known.pitch = p.pitch
            known.patrol = p.patrol === true
            // §13.7 REC: серверный флаг «смотрят» — перекрашиваем LED сразу
            if (known.rec !== (p.rec === true)) {
              known.rec = p.rec === true
              this.applyLed(known)
            }
          }
          break
        }
        case 'breaker': {
          // Рубильник (§18.4): open из снапа — рычаг вверх и лампа зелёная
          const bk = this.breakers.get(p.id)
          if (bk === undefined || p.open === undefined) break
          const open = p.open === true
          if (bk.open !== open) {
            bk.open = open
            bk.lever.position.y = bk.y + (open ? 1.4 : 1.0)
            bk.lever.material = open ? this.mats.coopAmber : this.mats.coopRed
            bk.led.material = open ? this.mats.coopAmber : this.mats.coopRed
            const info = this.coopInfo.get(p.id)
            if (info !== undefined) info.label = open ? t('prop.breakerOn') : t('prop.breaker')
            dirty = true
          }
          break
        }
        case 'drain': {
          // Слив (§18.8): метка меняется по open из снапа — открыт/закрыт.
          const info = this.coopInfo.get(p.id)
          if (info !== undefined && p.open !== undefined) {
            const label = p.open === true ? t('prop.drainOpen') : t('prop.drain')
            if (info.label !== label) {
              info.label = label
              dirty = true
            }
          }
          break
        }
        case 'valve': {
          // Клапан (§14.6.1) — как дверь/газ: open из снапа; смена open
          // перекрашивает полосы огня, привязанные к нему полем to.
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          let valve = this.valves.get(p.id)
          if (valve === undefined) {
            this.buildValve(p.id, [p.x, p.y, p.z])
            valve = this.valves.get(p.id)
            dirty = true
          }
          if (valve !== undefined && p.open !== undefined && valve.open !== p.open) {
            valve.open = p.open
            for (const f of this.fires.values()) {
              if (f.valveId === p.id && f.open !== p.open) {
                f.open = p.open
                this.paintFire(f)
              }
            }
          }
          break
        }
        case 'lift': {
          // §16.12: платформа едет — пишем target-Y, меш догоняет лерпом
          const l = this.lifts.get(p.id)
          if (l !== undefined && p.y !== undefined && Math.abs(l.targetY - p.y) > 0.01) {
            l.targetY = p.y
          }
          // кнопка на платформе: её этаж едет вместе с лифтом (глиф миникарты)
          for (const [bid, liftId] of this.liftBtnOf) {
            const b = this.liftBtns.get(bid)
            if (liftId === p.id && b !== undefined && p.y !== undefined && b.y !== p.y) {
              b.y = p.y
              dirty = true
            }
          }
          break
        }
        case 'tape': {
          // §18.11: кассета — позиция из снапа (на земле или у носителя)
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          const info = this.coopInfo.get(p.id)
          const parts = this.coopParts.get(p.id)
          if (info === undefined || parts === undefined) break
          const dx = p.x - info.pos[0]
          const dy = p.y - info.pos[1]
          const dz = p.z - info.pos[2]
          if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01 && Math.abs(dz) < 0.01) break
          for (const m of parts) m.position.addInPlaceFromFloats(dx, dy, dz)
          info.pos = [p.x, p.y, p.z]
          dirty = true
          break
        }
        case 'physafe': {
          // §16.6: позиция из снапа (на земле или у носителя); перенос меша
          // + глиф миникарты (rebuildMini дёшев, карта маленькая)
          if (p.x === undefined || p.y === undefined || p.z === undefined) break
          const cur = this.physafePos
          const moved =
            cur === null ||
            Math.abs(cur.x - p.x) > 0.01 ||
            Math.abs(cur.y - p.y) > 0.01 ||
            Math.abs(cur.z - p.z) > 0.01 ||
            cur.carrier !== (p.carriedBy ?? 0)
          if (!moved) break
          this.physafePos = { x: p.x, y: p.y, z: p.z, carrier: p.carriedBy ?? 0 }
          dirty = true // глиф миникарты сразу; меши догонят лерпом в tick()
          break
        }
      }
    }
    if (dirty) this.rebuildMini()
  }

  /** Анимация дверей: доворот к целевому углу, ~0.3 с на 90°. */
  /** Пропс под прицелом (ховер-метка): ближайший AABB на луче. */
  propAt(origin: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }, maxDist: number): string | null {
    let best: string | null = null
    let bestT = maxDist
    const boxes: { label: string; min: [number, number, number]; max: [number, number, number] }[] = []
    for (const d of this.doors.values()) {
      // Половинки по мировым осям — из реальных габаритов полотна (как у
      // серверного д.bокса), не захардкоженных 0.15: у d5/d6 наводящийся
      // луч попадал в полотно, а AABB был в другом месте.
      const halfW = (d.axis === 'x' ? d.len : d.thick) / 2
      const halfD = (d.axis === 'z' ? d.len : d.thick) / 2
      boxes.push({ label: t('prop.door', { id: d.id.toUpperCase(), state: d.open ? t('prop.doorOpen') : t('prop.doorClosed') }), min: [d.x - halfW, d.baseY, d.z - halfD], max: [d.x + halfW, d.baseY + d.h, d.z + halfD] })
    }
    // Кооп (§18): объекты режима — тултип по габаритам
    for (const c of this.coopInfo.values()) {
      const [px, py, pz] = c.pos
      boxes.push({ label: c.label, min: [px - c.size[0] / 2, py, pz - c.size[2] / 2], max: [px + c.size[0] / 2, py + c.size[1], pz + c.size[2] / 2] })
    }
    // Терминал/радио/switch: высота от реальной точки пропса (как у камер —
    // плейтест). Жёсткие 1F-высоты (1..2.4) делали t3/s3 2 этажа ненаводимыми:
    // луч ловил плиту лавы lv3, лежащую теперь по всему полу комнаты.
    for (const tm of this.terminals.values()) {
      boxes.push({ label: t('prop.terminal', { id: tm.id.toUpperCase() }), min: [tm.x - 0.6, tm.y, tm.z - 0.6], max: [tm.x + 0.6, tm.y + 1.4, tm.z + 0.6] })
    }
    for (const sf of this.safes.values()) {
      boxes.push({ label: `NETSAFE ${sf.id.toUpperCase()}`, min: [sf.x - 0.6, sf.y, sf.z - 0.6], max: [sf.x + 0.6, sf.y + 1.2, sf.z + 0.6] })
    }
    for (const r of this.radios.values()) {
      boxes.push({ label: t('prop.radio', { id: r.id.toUpperCase() }), min: [r.x - 0.7, r.y, r.z - 0.7], max: [r.x + 0.7, r.y + 2, r.z + 0.7] })
    }
    for (const s of this.switches.values()) {
      boxes.push({ label: `SWITCH ${s.id.toUpperCase()}`, min: [s.x - 0.5, s.y, s.z - 0.5], max: [s.x + 0.5, s.y + 0.9, s.z + 0.5] })
    }
    for (const g of this.gases.values()) {
      boxes.push({ label: t('prop.gas', { id: g.id.toUpperCase(), state: g.open ? t('prop.gasOpen') : t('prop.gasClosed') }), min: [g.x - g.w / 2, g.y - g.h / 2, g.z - g.d / 2], max: [g.x + g.w / 2, g.y + g.h / 2, g.z + g.d / 2] })
    }
    for (const f of this.fires.values()) {
      boxes.push({ label: t('prop.fire', { id: f.id.toUpperCase(), state: f.open ? t('prop.fireOut') : t('prop.fireOn') }), min: [f.x - f.w / 2, f.y - f.h / 2, f.z - f.d / 2], max: [f.x + f.w / 2, f.y + f.h / 2, f.z + f.d / 2] })
    }
    for (const v of this.valves.values()) {
      boxes.push({ label: t('prop.valve', { id: v.id.toUpperCase(), state: v.open ? t('prop.waterOn') : t('prop.waterClosed') }), min: [v.x - 0.5, v.y, v.z - 0.5], max: [v.x + 0.5, v.y + 1.3, v.z + 0.5] })
    }
    for (const c of this.cameras.values()) {
      const state =
        c.owner === null
          ? t('prop.camNeutral')
          : this.ownerState !== null
            ? this.ownerState(c.owner) === 'own'
              ? t('prop.camOwn')
              : t('prop.camEnemy')
            : t('prop.camCaptured')
      // высота — от реальной точки пропса (первый этаж 2.6, второй 9.6):
      // жёсткие 1.8..3.4 делали камеры 2 этажа ненаводимыми (плейтест)
      boxes.push({ label: t('prop.camera', { id: c.id.toUpperCase(), state }), min: [c.x - 0.5, c.fy - 0.8, c.z - 0.5], max: [c.x + 0.5, c.fy + 0.8, c.z + 0.5] })
    }
    // Кабели: наводка показывает id (топология — визуализация, §6).
    for (const c of this.cables.values()) {
      if (c.path.length < 2) continue
      for (let i = 0; i + 1 < c.path.length; i++) {
        const a = c.path[i]
        const b = c.path[i + 1]
        const min: [number, number, number] = [Math.min(a.x, b.x) - 0.25, Math.min(a.y, b.y) - 0.25, Math.min(a.z, b.z) - 0.25]
        const max: [number, number, number] = [Math.max(a.x, b.x) + 0.25, Math.max(a.y, b.y) + 0.25, Math.max(a.z, b.z) + 0.25]
        boxes.push({ label: t('prop.cable', { id: c.id.toUpperCase() }), min, max })
      }
    }
    // §16.12: платформы лифтов (динамические по Y) и кнопки
    for (const l of this.lifts.values()) {
      boxes.push({ label: t('prop.lift'), min: [l.x - l.half, l.curY - 0.2, l.z - l.half], max: [l.x + l.half, l.curY + 0.2, l.z + l.half] })
    }
    for (const b of this.liftBtns.values()) {
      boxes.push({ label: t('prop.liftBtn'), min: [b.x - 0.3, b.y, b.z - 0.3], max: [b.x + 0.3, b.y + 1.3, b.z + 0.3] })
    }
    // PHYSAFE (§16.6): динамический бокс — на земле или у носителя
    if (this.physafePos !== null) {
      const pf = this.physafePos
      boxes.push({ label: t('prop.physafe') + (pf.carrier !== 0 ? t('prop.physafeCarried') : ''), min: [pf.x - 0.5, pf.y, pf.z - 0.5], max: [pf.x + 0.5, pf.y + 1, pf.z + 0.5] })
    }
    // Клавиатуры код-замков (§16.7): иначе наводка на панель ловила бокс
    // огня за стеной — у клавиатур вообще не было AABB в этом списке.
    for (const k of this.codeDoors.values()) {
      boxes.push({
        label: t('prop.keypadLock', { door: k.door.toUpperCase() }),
        min: [k.x - 0.25, k.y + 1.0, k.z - 0.25],
        max: [k.x + 0.25, k.y + 1.6, k.z + 0.25],
      })
    }
    for (const b of boxes) {
      const t = rayBoxAABB(origin, dir, b.min, b.max)
      if (t === null || t >= bestT) continue
      if (this.wallBlocked(origin, dir, t)) continue
      bestT = t
      best = b.label
    }
    return best
  }

  /** Стена между глазом и точкой хита на дистанции tHit? Пропсы висят НА
   *  стенах (клавиатура на поверхности, дверь в проёме), поэтому хит в толще
   *  стены или глаз в ней — эта стена не считается заслоном. */
  private wallBlocked(origin: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }, tHit: number): boolean {
    const hit: [number, number, number] = [origin.x + dir.x * tHit, origin.y + dir.y * tHit, origin.z + dir.z * tHit]
    const inside = (p: readonly number[], w: { min: [number, number, number]; max: [number, number, number] }): boolean =>
      p[0] >= w.min[0] && p[0] <= w.max[0] && p[1] >= w.min[1] && p[1] <= w.max[1] && p[2] >= w.min[2] && p[2] <= w.max[2]
    for (const w of this.walls) {
      if (inside([origin.x, origin.y, origin.z], w) || inside(hit, w)) continue
      const t = rayBoxAABB(origin, dir, w.min, w.max)
      if (t !== null && t > 1e-3 && t < tHit - 1e-3) return true
    }
    return false
  }

  /** AABB закрытых дверей — автоогонь/LOS клиента не видят врагов за ними. */
  closedDoorBoxes(): { min: [number, number, number]; max: [number, number, number] }[] {
    const out: { min: [number, number, number]; max: [number, number, number] }[] = []
    for (const d of this.doors.values()) {
      if (d.open) continue
      // дверь: центр (x, baseY, z), ось x — панель вдоль X; вдоль Z — вдоль Z
      const halfW = (d.axis === 'x' ? d.len : d.thick) / 2
      const halfD = (d.axis === 'z' ? d.len : d.thick) / 2
      out.push({
        min: [d.x - halfW, d.baseY, d.z - halfD],
        max: [d.x + halfW, d.baseY + d.h, d.z + halfD],
      })
    }
    return out
  }

  /** Угол створки двери (для e2e-проверок анимации). */
  doorAngle(id: string): number | null {
    return this.doors.get(id)?.angle ?? null
  }

  tick(dtSec: number): void {
    // §13.7 REC-мигание: фаза 0.5 с on / 0.5 с dim
    this.recT += dtSec
    const phase = this.recT % 1 < 0.5
    if (phase !== this.recPhase) {
      this.recPhase = phase
      for (const c of this.cameras.values())
        if (this.camViewing.has(c.id) || c.rec) this.applyLed(c)
    }
    // §16.12: платформы лифтов — плавный спуск к target-Y; крышка проёма
    // закрывается, как только платформа ушла на 1F (targetY ≈ 1)
    for (const l of this.lifts.values()) {
      const dy = l.targetY - l.curY
      if (Math.abs(dy) >= 0.005) {
        const step = Math.sign(dy) * Math.min(Math.abs(dy), 3.2 * dtSec)
        l.curY += step
        l.parts.forEach((m, i) => {
          m.position.y = l.curY + (l.offsets?.[i] ?? 0)
        })
      }
      l.cap.isVisible = l.targetY <= 1.01
    }
    // Кооп §18.2: мосты едут к snap-позиции тем же сглаживанием
    for (const b of this.bridges.values()) {
      const dy = b.targetY - b.curY
      if (Math.abs(dy) >= 0.005) {
        const step = Math.sign(dy) * Math.min(Math.abs(dy), 3.2 * dtSec)
        b.curY += step
        for (const m of b.parts) m.position.y += step
      }
    }
    // PHYSAFE: меш плавно догоняет снап-цель (носитель ходит, сейф с ним)
    const pf = this.physafePos
    const cur = this.physafeCur
    if (pf !== null && cur !== null && this.physafeParts.length > 0) {
      const dx = pf.x - cur.x
      const dy = pf.y - cur.y
      const dz = pf.z - cur.z
      const dist = Math.hypot(dx, dy, dz)
      if (dist > 0.02) {
        const k = Math.min(1, dist * 10 * dtSec)
        cur.x += dx * k
        cur.y += dy * k
        cur.z += dz * k
        for (const m of this.physafeParts) m.position.addInPlaceFromFloats(dx * k, dy * k, dz * k)
        this.rebuildMini() // глиф миникарты движется вместе с сейфом
      }
    }
    const step = Math.min(1, dtSec / DOOR_SWING_S)
    for (const d of this.doors.values()) {
      const target = d.open ? 1 : 0
      const delta = target - d.angle
      if (Math.abs(delta) <= 1e-4) continue
      d.angle += Math.sign(delta) * Math.min(step, Math.abs(delta))
      // выезд вверх: центр полотна поднимается на высоту двери
      d.pivot.position.y = d.baseY + d.h * d.angle
    }
    // газ: телеграф/пульсация считаются от производительного времени кадра
    if (this.gases.size > 0) {
      const now = performance.now()
      for (const g of this.gases.values()) this.paintGas(g, now)
    }
    // огонь: дешёвое «кипение» — пульсация эмиссива 0.9..1.1 на ~0.6 Гц
    // (ГДД §14.6.1). Только горящие полосы; потушенные стоят тёмными.
    if (this.fires.size > 0) {
      const k = 1 + 0.1 * Math.sin((performance.now() / 1000) * Math.PI * 2 * FIRE_PULSE_HZ)
      for (const f of this.fires.values()) {
        if (f.open) continue
        f.mat.emissiveColor.copyFromFloats(FIRE_BASE.r * k, FIRE_BASE.g * k, FIRE_BASE.b * k)
      }
    }
  }

  /** Цель jack-in-подсказки (GDD §12.1 «дорогой вход», ревебр owner §15.12).
   *  Честные очереди:
   *  1) точка входа в своём радиусе — minby чистой дистанции, как серверный
   *     jackTarget (cyber.go): «SPACE — ДЖЕК-ИН» не врёт о цели;
   *  2) ни одной в радиусе — та, в которую СМОТРИМ (dir по XZ, cos ≥ 0.2
   *     ≈ 78°, за спиной не подсказываем; при равных углах — ближе по d/range):
   *     отвернулся от радио — подсказка тут же про терминал, а не про то, что
   *     осталось за спиной;
   *  3) в конусе взгляда пусто — ближайшая по d/range (прежнее поведение);
   *  4) точек входа на карте нет вовсе — порт прочего устройства в 2 м
   *     (§12.1 «дорогой вход», канал 6 с). */
  /** §16.7: ближайшая клавиатура замка в том же этаже — space у неё
   *  открывает пад кода вместо джек-ина. */
  nearestKeypad(x: number, z: number, playerY: number): { door: string; id: string; dist: number; len: number } | null {
    const eyeY = playerY + 1.6
    let best: { door: string; id: string; dist: number; len: number } | null = null
    for (const k of this.codeDoors.values()) {
      if (Math.abs(k.y + 1.3 - eyeY) > 2.6) continue
      const dist = Math.hypot(k.x - x, k.z - z)
      if (best === null || dist < best.dist) best = { door: k.door, id: k.id, dist, len: this.codeLen.get(k.door) ?? 4 }
    }
    return best
  }

  /** Кооп §18.8: ловушка id — рядом с точкой (тот же этаж по высоте, до
   *  range метров до её объёма). Нет такой — false. */
  trapNear(id: string, x: number, y: number, z: number, range: number): boolean {
    const t = this.trapProps.get(id)
    if (t === undefined || Math.abs(t.pos[1] - y) > 3) return false
    const dx = Math.max(0, Math.abs(x - t.pos[0]) - t.size[0] / 2)
    const dz = Math.max(0, Math.abs(z - t.pos[2]) - t.size[2] / 2)
    return Math.hypot(dx, dz) <= range
  }

  /** Кооп §18.6: ближайшая записка в радиусе взаимодействия (горизонталь
   *  2,6 м — как coopInteractRadius на сервере). */
  nearestNote(x: number, z: number, playerY: number): { id: string; dist: number } | null {
    let best: { id: string; dist: number } | null = null
    for (const [id, info] of this.coopInfo) {
      if (info.kind !== 'note' || Math.abs(info.pos[1] - playerY) > 2) continue
      const dist = Math.hypot(info.pos[0] - x, info.pos[2] - z)
      if (dist <= 2.6 && (best === null || dist < best.dist)) best = { id, dist }
    }
    return best
  }

  /** Длина кода двери (из карты): 4 у арене и шлюзов, 6 у шахты лифта. */
  codeLength(door: string): number {
    return this.codeLen.get(door) ?? 4
  }

  /** Это джек-порт код-замка (клавиатура), а не обычное устройство? */
  isCodeDoor(id: string): boolean {
    for (const d of this.codeDoors.values()) if (d.id === id) return true
    return false
  }

  nearestJackPoint(
    x: number,
    z: number,
    dir: { x: number; y: number; z: number },
    playerY: number,
  ): { id: string; label: string; dist: number; range: number } | null {
    // §12.1, плейтест 2026-11-17 («в комнате только D1/D2, а хинт — D3»):
    // цель — только УСТРОЙСТВА ТОГО ЖЕ ЭТАЖА: центр порта не дальше 2.6 м
    // по вертикали от глаз (взгляд сквозь перекрытие не джекает).
    const eyeY = playerY + 1.6
    const sameFloor = (ty: number): boolean => Math.abs(ty - eyeY) <= 2.6
    type P = { id: string; label: string; dist: number; range: number; dx: number; dz: number; ty: number }
    const pts: P[] = []
    // §16.7: клавиатура запертой двери — физический ввод кода (любой класс).
    for (const dc of this.codeDoors.values()) {
      const ty = dc.y + 1.5
      if (!sameFloor(ty)) continue
      pts.push({ id: dc.id, label: t('prop.lock', { id: dc.id.toUpperCase() }), dist: Math.hypot(dc.x - x, dc.z - z), range: TERMINAL_RANGE, dx: dc.x - x, dz: dc.z - z, ty })
    }
    for (const tm of this.terminals.values()) {
      const ty = tm.y + 1.5
      if (!sameFloor(ty)) continue
      pts.push({ id: tm.id, label: t('prop.terminal', { id: tm.id.toUpperCase() }), dist: Math.hypot(tm.x - x, tm.z - z), range: TERMINAL_RANGE, dx: tm.x - x, dz: tm.z - z, ty })
    }
    for (const sf of this.safes.values()) {
      const ty = sf.y + 1.2
      if (!sameFloor(ty)) continue
      pts.push({ id: sf.id, label: `NETSAFE ${sf.id.toUpperCase()}`, dist: Math.hypot(sf.x - x, sf.z - z), range: TERMINAL_RANGE, dx: sf.x - x, dz: sf.z - z, ty })
    }
    for (const r of this.radios.values()) {
      const range = r.radius ?? DEFAULT_RADIO_RANGE
      const ty = r.y + 1.5
      if (!sameFloor(ty)) continue
      pts.push({ id: r.id, label: t('prop.radio', { id: r.id.toUpperCase() }), dist: Math.hypot(r.x - x, r.z - z), range, dx: r.x - x, dz: r.z - z, ty })
    }
    // (1) в радиусе — выбор как у серверного jackTarget: при конкуренции
    // портов (камера над проёмом двери) побеждает та, НА КОТОРУЮ СМОТРИМ
    // (конус ~25° по 3D-направлению, dir — полный вектор взгляда камеры);
    // вне конуса — ближайшая (плейтест 2026-11-17: «стоял у D1, а хинт/джек
    // был на CAM3 над проёмом»).
    let nearest: P | null = null
    for (const p of pts) {
      if (p.dist <= p.range && (nearest === null || p.dist < nearest.dist)) nearest = p
    }
    // Кандидаты — ВСЕ порты в радиусе (не один ближайший: дверь и камера
    // над проёмом конкурируют на равных, плейтест 2026-11-17: «смотрю на
    // дверь D1, а джек — КАМЕРА CAM3» — камера была чуть ближе и вытеснила
    // дверь из кандидатов целиком).
    const ports = this.devicePortsInRadius(x, z, playerY)
    const cands: { id: string; label: string; dist: number; range: number; dx: number; dz: number; ty: number }[] = [
      ...pts.filter((p) => p.dist <= p.range),
      ...ports,
    ]
    if (cands.length > 0 && (dir.x !== 0 || dir.z !== 0 || dir.y !== 0)) {
      const dl = Math.hypot(dir.x, dir.y, dir.z)
      const ux = dir.x / dl
      const uy = dir.y / dl
      const uz = dir.z / dl
      let aimed: { id: string; label: string; dist: number; range: number } | null = null
      let bestCos = Math.cos((25 * Math.PI) / 180)
      for (const c of cands) {
        const vx = c.dx
        const vy = c.ty - 1.6 // глаза ~1.6 м
        const vz = c.dz
        const vl = Math.hypot(vx, vy, vz)
        if (vl < 0.001) continue
        const cos = (vx * ux + vy * uy + vz * uz) / vl
        if (cos > bestCos) {
          bestCos = cos
          aimed = c
        }
      }
      if (aimed !== null) return aimed
    }
    // вне конуса — ближайший кандидат (в т.ч. порт устройства).
    let candNearest: { id: string; label: string; dist: number; range: number } | null = null
    for (const c of cands) {
      if (candNearest === null || c.dist < candNearest.dist) candNearest = c
    }
    if (candNearest !== null) return candNearest
    if (nearest !== null) return nearest

    if (pts.length > 0) {
      // (3) ни одной в радиусе — подсказка ТОЛЬКО для устройства, на которое
      // смотрим: узкий конус (cos ≥ 0.7, ~45°), не дальше HINT_MAX_DIST (15 м:
      // «ЗАМОК … — 32 м (РАДИУС 2 м)» бесполезна) и не при крутом взгляде
      // вниз/вверх. Раньше: конус 78° по горизонтали и
      // без предела дистанции, а без совпадения — ближайшее устройство этажа
      // на любом расстоянии — при взгляде в пол всплывало «ЗАМОК … — 23 М»
      // (owner 2026-12-26: «тултипы показываются через этаж»). Вне конуса
      // подсказки нет.
      const dl3 = Math.hypot(dir.x, dir.y, dir.z)
      const steep = dl3 > 0.001 && Math.abs(dir.y) / dl3 > 0.6
      if (!steep && (dir.x !== 0 || dir.z !== 0)) {
        const dl = Math.hypot(dir.x, dir.z)
        const ux = dir.x / dl
        const uz = dir.z / dl
        let gaze: P | null = null
        let bestCos = HINT_MIN_COS
        let bestScore = Number.POSITIVE_INFINITY
        for (const p of pts) {
          if (p.dist > HINT_MAX_DIST) continue
          const c = (p.dx * ux + p.dz * uz) / Math.max(p.dist, 0.001)
          if (c < bestCos) continue
          const score = p.dist / p.range
          if (c > bestCos + 1e-9 || (Math.abs(c - bestCos) <= 1e-9 && score < bestScore)) {
            bestCos = Math.max(bestCos, c)
            bestScore = score
            gaze = p
          }
        }
        return gaze
      }
    }
    return null
  }

  /** Ближайший порт устройства в 2 м — «дорогой вход» (§12.1, канал 6 с):
   *  свитч/дверь/камера/клапан/газ. Точки входа не участвуют (их радиусы —
   *  свои). */
  private devicePortsInRadius(x: number, z: number, playerY: number): { id: string; label: string; dist: number; range: number; ty: number; dx: number; dz: number }[] {
    const eyeY = playerY + 1.6
    // ty — примерная высота порта: нужна для конуса взгляда (камера над
    // проёмом двери — те же x/z, но разные ty, §12.1).
    const out: { id: string; label: string; dist: number; range: number; ty: number; dx: number; dz: number }[] = []
    const kinds: [Map<string, { id: string; x: number; z: number }>, MsgKey][] = [
      [this.switches, 'dev.switch'],
      [this.doors, 'dev.door'],
      [this.cameras, 'dev.camera'],
      [this.valves, 'dev.valve'],
      [this.gases, 'dev.gas'],
    ]
    for (const [m, nameKey] of kinds) {
      for (const p of m.values()) {
        const d = Math.hypot(p.x - x, p.z - z)
        if (d <= TERMINAL_RANGE) {
          // высота порта: дверь — середина полотна, клапан/газ — свой y,
          // камера — кронштейн над СВОИМ этажом, остальное — уровнь груди
          let ty = 1.2
          if ('baseY' in p) ty = (p.baseY as number) + 1
          else if ('y' in p) ty = (p.y as number) + 0.6
          else if (nameKey === 'dev.camera') ty = 'fy' in p ? (p.fy as number) + 2.6 : 2.6
          // тот же этаж: центр порта не дальше 2.6 м от глаз (D3 сквозь
          // перекрытие не подсказывается, плейтест 2026-11-17)
          if (Math.abs(ty - eyeY) > 2.6) continue
          out.push({ id: p.id, label: `${t(nameKey)} ${p.id.toUpperCase()}`, dist: d, range: TERMINAL_RANGE, ty, dx: p.x - x, dz: p.z - z })
        }
      }
    }
    return out
  }

  nearestJackIn(x: number, z: number): { id: string; kind: 'terminal' | 'radio' } | null {
    let best: { id: string; kind: 'terminal' | 'radio' } | null = null
    let bestScore = Number.POSITIVE_INFINITY
    for (const t of this.terminals.values()) {
      const d = Math.hypot(t.x - x, t.z - z)
      const score = d / TERMINAL_RANGE
      if (d <= TERMINAL_RANGE && score < bestScore) {
        bestScore = score
        best = { id: t.id, kind: 'terminal' }
      }
    }
    for (const r of this.radios.values()) {
      const d = Math.hypot(r.x - x, r.z - z)
      const score = d / r.radius
      if (d <= r.radius && score < bestScore) {
        bestScore = score
        best = { id: r.id, kind: 'radio' }
      }
    }
    return best
  }

  /** Навигационные точки (§15.14 edge-индикаторы): все сетевые пропсы +
   *  PHYSAFE; y — центр объекта (проекция на экран в main.ts). */
  navTargets(): { id: string; kind: string; x: number; y: number; z: number }[] {
    const out: { id: string; kind: string; x: number; y: number; z: number }[] = []
    for (const t of this.terminals.values()) out.push({ id: t.id, kind: 'terminal', x: t.x, y: t.y + 1, z: t.z })
    for (const r of this.radios.values()) out.push({ id: r.id, kind: 'radio', x: r.x, y: r.y + 1, z: r.z })
    for (const sw of this.switches.values()) out.push({ id: sw.id, kind: 'switch', x: sw.x, y: sw.y + 0.5, z: sw.z })
    for (const d of this.doors.values()) out.push({ id: d.id, kind: 'door', x: d.x, y: d.baseY + d.h / 2, z: d.z })
    for (const c of this.cameras.values()) out.push({ id: c.id, kind: 'camera', x: c.x, y: c.fy, z: c.z })
    for (const g of this.gases.values()) out.push({ id: g.id, kind: 'gas', x: g.x, y: g.y, z: g.z })
    for (const v of this.valves.values()) out.push({ id: v.id, kind: 'valve', x: v.x, y: v.y + 0.5, z: v.z })
    for (const k of this.codeDoors.values()) out.push({ id: k.id, kind: 'keypad', x: k.x, y: k.y + 1.3, z: k.z })
    for (const sf of this.safes.values()) out.push({ id: sf.id, kind: 'safe', x: sf.x, y: sf.y + 0.6, z: sf.z })
    if (this.physafePos !== null) out.push({ id: 'phySafe', kind: 'physafe', x: this.physafePos.x, y: this.physafePos.y + 0.5, z: this.physafePos.z })
    for (const b of this.liftBtns.values()) out.push({ id: b.id, kind: 'liftbtn', x: b.x, y: b.y + 1.1, z: b.z })
    for (const e of this.empDevs.values()) out.push({ id: e.id, kind: 'emp', x: e.x, y: e.y + 1.5, z: e.z })
    // Кооп: архив и ядро — цели маршрута (edge-индикаторы ведут к ним)
    for (const c of this.coopInfo.values()) {
      if (c.kind === 'archive' || c.kind === 'core') out.push({ id: c.kind, kind: c.kind, x: c.pos[0], y: c.pos[1] + 1, z: c.pos[2] })
      else if (c.kind === 'tape') out.push({ id: 'tape', kind: 'physafe', x: c.pos[0], y: c.pos[1] + 0.3, z: c.pos[2] }) // глиф «ценный груз»
    }
    return out
  }

  hostKind(id: string): CyberKind | null {
    if (this.terminals.has(id)) return 'terminal'
    if (this.safes.has(id)) return 'safe'
    if (this.radios.has(id)) return 'radio'
    if (this.switches.has(id)) return 'switch'
    if (this.doors.has(id)) return 'door'
    if (this.valves.has(id)) return 'valve'
    if (this.breakers.has(id)) return 'breaker'
    if (this.empDevs.has(id)) return 'emp'
    return null
  }

  miniProps(): readonly MiniProp[] {
    return this.miniCache
  }

  /** Кооп (§18.5): AABB реле — цели «мясного» расстрела (клиент шлёт fire,
   *  когда прицел на ящике; урон считает сервер). */
  /** Кооп §18.5/§18.8: AABB «мясных» целей прицел-огня — реле и разрушаемые
   *  ловушки (турель, мина, лазер, ЭМИ-ловушка; коробки — как на сервере,
   *  coopRelayHit). Разбитые пропускаются: раньше клиент слал fire по мёртвому
   *  реле, сервер урон игнорировал — пустые выстрелы (баг-репорт owner
   *  2026-12-19). Урон валидирует сервер. */
  relayBoxes(): { min: [number, number, number]; max: [number, number, number] }[] {
    const out: { min: [number, number, number]; max: [number, number, number] }[] = []
    for (const [id, c] of this.coopInfo) {
      if (c.kind !== 'relay') continue
      if (this.relayDead.has(id)) continue
      const [x, y, z] = c.pos
      out.push({ min: [x - 0.35, y - 0.6, z - 0.25], max: [x + 0.35, y + 0.6, z + 0.25] })
    }
    for (const t of this.trapProps.values()) {
      if (this.trapDead.has(t.id)) continue
      const [x, y, z] = t.pos
      if (t.kind === 'turret') out.push({ min: [x - 0.3, y, z - 0.3], max: [x + 0.3, y + 0.5, z + 0.3] })
      else if (t.kind === 'mine') out.push({ min: [x - 0.25, y - 0.1, z - 0.25], max: [x + 0.25, y + 0.1, z + 0.25] })
      else if (t.kind === 'laser' || t.kind === 'emptrap') out.push({ min: [x - 0.3, y - 0.2, z - 0.3], max: [x + 0.3, y + 1.4, z + 0.3] })
    }
    return out
  }

  /** Живой вид камеры (§13.7): позиция/владение/направление всех камер.
   *  Доступно всем — владелец камеры уже публичен в snap.props. */
  cameraViews(): readonly { id: string; x: number; y: number; z: number; yaw: number; pitch: number; patrol: boolean; owner: number | null }[] {
    const out: { id: string; x: number; y: number; z: number; yaw: number; pitch: number; patrol: boolean; owner: number | null }[] = []
    for (const c of this.cameras.values()) out.push({ id: c.id, x: c.x, y: c.fy, z: c.z, yaw: c.yaw, pitch: c.pitch, patrol: c.patrol, owner: c.owner })
    return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
  }

  private known(id: string): boolean {
    return this.terminals.has(id) || this.radios.has(id) || this.switches.has(id) || this.doors.has(id) ||
      this.cameras.has(id) || this.gases.has(id) || this.fires.has(id) || this.valves.has(id) || this.safes.has(id) || this.empDevs.has(id) ||
      (id === 'physafe' && this.physafePos !== null)
  }

  private rebuildMini(): void {
    const out: MiniProp[] = []
    // y — этаж пропса: миникарта коопа показывает один этаж (§18.2)
    for (const t of this.terminals.values()) out.push({ x: t.x, z: t.z, y: t.y, kind: 'terminal' })
    for (const sf of this.safes.values()) out.push({ x: sf.x, z: sf.z, y: sf.y, kind: 'safe' })
    if (this.physafePos !== null) out.push({ x: this.physafePos.x, z: this.physafePos.z, kind: 'physafe' })
    for (const b of this.liftBtns.values()) out.push({ x: b.x, z: b.z, y: b.y, kind: 'liftbtn' })
    for (const r of this.radios.values()) out.push({ x: r.x, z: r.z, y: r.y, kind: 'radio' })
    for (const s of this.switches.values()) out.push({ x: s.x, z: s.z, y: s.y, kind: 'switch' })
    for (const c of this.cameras.values()) out.push({ x: c.x, z: c.z, y: c.fy, kind: 'camera' })
    for (const d of this.doors.values()) {
      out.push({ x: d.x, z: d.z, y: d.baseY, kind: 'door', open: d.open, axis: d.axis, len: d.len })
    }
    for (const g of this.gases.values()) {
      out.push({ x: g.x, z: g.z, y: g.y, kind: 'gas', open: g.open })
    }
    // Огонь — ландшафт-опасность, но его burn-состояние полезно на миникарте
    // (§14.6.1: «burn-состояние пула видно всем»); клапан — обычный девайс.
    for (const f of this.fires.values()) {
      out.push({ x: f.x, z: f.z, kind: 'fire', open: f.open })
    }
    for (const v of this.valves.values()) {
      out.push({ x: v.x, z: v.z, y: v.y, kind: 'valve', open: v.open })
    }
    for (const e of this.empDevs.values()) out.push({ x: e.x, z: e.z, y: e.y, kind: 'emp' })
    for (const b of this.breakers.values()) out.push({ x: b.x, z: b.z, y: b.y, kind: 'breaker', open: b.open })
    for (const c of this.coopInfo.values()) {
      if (c.kind === 'archive' || c.kind === 'core') out.push({ x: c.pos[0], z: c.pos[2], y: c.pos[1], kind: c.kind })
      else if (c.kind === 'tape') out.push({ x: c.pos[0], z: c.pos[2], kind: 'physafe' })
    }
    this.miniCache = out
  }
}


function rayBoxAABB(o: { x: number; y: number; z: number }, d: { x: number; y: number; z: number }, min: readonly [number, number, number], max: readonly [number, number, number]): number | null {
  let tmin = 0
  let tmax = Number.POSITIVE_INFINITY
  const os = [o.x, o.y, o.z]
  const ds = [d.x, d.y, d.z]
  for (let i = 0; i < 3; i++) {
    if (Math.abs(ds[i]) < 1e-12) {
      if (os[i] < min[i] || os[i] > max[i]) return null
      continue
    }
    const inv = 1 / ds[i]
    let t1 = (min[i] - os[i]) * inv
    let t2 = (max[i] - os[i]) * inv
    if (t1 > t2) [t1, t2] = [t2, t1]
    tmin = Math.max(tmin, t1)
    tmax = Math.min(tmax, t2)
    if (tmin > tmax) return null
  }
  return tmin
}
