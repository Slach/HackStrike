// Wire protocol per GDD §9.2 (M1) + §12.5 (M2 cyber layer), plus the skeleton
// ping/pong probe. All incoming frames are parsed defensively: the socket may
// briefly talk to an older server (whose "snap" has a different shape, e.g.
// without M2 props) and must not crash — unknown/different frames are dropped
// by the parser.

export type Cls = 'sniper' | 'assault' | 'heavy' | 'hacker'

/** Режим комнаты (ГДД §18): арена или кооп «СПУСК». Выбирается на экране
 *  join и живёт в ссылке (?mode=coop) — приглашение приводит в ту же
 *  комнату; сервер выбирает комнату тем же запросом на /ws и /api/map. */
export type GameMode = 'arena' | 'coop'

export const GAME_MODE: GameMode = new URLSearchParams(location.search).get('mode') === 'coop' ? 'coop' : 'arena'

let liveMode: GameMode = GAME_MODE
/** Текущий режим комнаты (§18.1): ссылка при загрузке, затем выбор на
 *  join-экране (GameSocket.setMode). Все гейты «это кооп?» смотрят сюда:
 *  на GAME_MODE смотреть нельзя — он навсегда равен ссылке при загрузке, и
 *  кооп, выбранный на join-экране, оставался без кооп-логики (ГДД §11, 19.12). */
export function gameMode(): GameMode {
  return liveMode
}

/** Адрес карты текущего режима (коопу сервер отдаёт «Firebird.ai»). */
export function mapUrl(mode: GameMode): string {
  return mode === 'coop' ? '/api/map?mode=coop' : '/api/map'
}

/** URL сокета под режим комнаты (§18.1, §9.2): коопу нужен ?mode=coop —
 *  явная глубокая ссылка; без неё комнату выбирает кадр join. Чужие параметры
 *  страницы в сокет не попадают. */
export function socketUrl(mode: GameMode, href: string): string {
  const u = new URL(href)
  const secure = u.protocol === 'https:'
  return `${secure ? 'wss' : 'ws'}://${u.host}/ws${mode === 'coop' ? '?mode=coop' : ''}`
}

/** Ссылка страницы под режим: выбранное на join-экране живёт в ссылке — F5 и
 *  приглашение приводят в ту же комнату (§18.1); прочие параметры сохраняются. */
export function modeUrl(mode: GameMode, href: string): string {
  const u = new URL(href)
  if (mode === 'coop') u.searchParams.set('mode', 'coop')
  else u.searchParams.delete('mode')
  return u.toString()
}

export interface KeysState {
  w: number
  a: number
  s: number
  d: number
  interact: number
}

export type RunProg = 'portscan' | 'vulnscan' | 'trojan' | 'watcher' | 'firewall' | 'antivirus' | 'cp' | 'mv' | 'rm' | 'decrypt' | 'rootkit' // GDD §12.4, §13.1-13.6, §16.2 (cp=копия, mv=перенос), §16.4 decrypt, §18.7 rootkit

export type ClientMessage =
  | { t: 'join'; name: string; cls: Cls; team: number; mode?: GameMode; ff?: boolean; diff?: Difficulty; host?: string } // team: -1 авто | 0 | 1; mode — комната (§18.1); ff/diff — предпочтения «Поведения» (§15.53), применяются только первому в комнате; host — location.host площадки (§19.2)
  | { t: 'input'; seq: number; keys: KeysState; yaw: number; pitch: number }
  | { t: 'fire'; yaw: number; pitch: number }
  | { t: 'respawn'; cls: Cls }
  | { t: 'ping'; c: number }
  // §15.40: секундный кадр диагностики ввода (только у игрока с diag-флагом;
  // сервер коп → GET /api/diagdump). Поля — кумулятивные счётчики inputdiag.ts.
  | { t: 'diagrec'; kd: number; ku: number; kg: number; mm: number; mp: number; mg: number; lk: number; lg: number; le: number; gh: number; fps: number; held: string; ua: string }
  // M2 (GDD §12.5). Jack-in rides on input.keys.interact — nothing separate.
  | { t: 'jackout' }
  | { t: 'cfg'; ff: 0 | 1; diff: Difficulty } // §15.53: ПРЕДЛОЖИТЬ «Поведение» комнаты (огонь по своим, сложность) — открывает голосование
  | { t: 'vote'; pick: 0 | 1 } // §15.53: ответ на голосование: 1 = за, 0 = против
  | { t: 'run'; prog: RunProg; dev?: string; dst?: string; data?: string } // §16.2/§16.4: cp/mv/rm — dst/data, decrypt — data (джоба на dev)
  | { t: 'enter'; dev: string; code: string } // §16.7: код на клавиатуре d3 / §16.6: у PHYSAFE (dev=physafe)
  | { t: 'takesafe' } // §16.6: кнопка ВЗЯТЬ в паде PHYSAFE (space занят падом)
  | { t: 'ctrl'; dev: string; action: 'toggle' }
  // Кооп (ГДД §18.9): реплика в диалоге с копией ИИ («__go» — продолжить,
  // close=1 — закрыть) и ход в пятнашках (индекс тайла).
  | { t: 'dlg'; pick?: string; close?: number }
  | { t: 'puzzle'; move: number }
  | { t: 'camrot'; dev: string; yaw: number; pitch: number } // §13.7 M6: доворот камеры союзником владельца
  | { t: 'campatrol'; dev: string; on: boolean } // §13.7 M6: автопатруль камеры
  | { t: 'camview'; dev: string; on: boolean } // §13.7 REC: heartbeat смотрящего (on=true 1/с)

// 'fire' — урон-ландшафт (ГДД §14.6.1, ревизия v1): приезжает только из
// /api/map props, никогда из snap.props и из scan (не сетевое устройство).
// 'valve' — водяной клапан: сетевой кибер-контроллер огня (по образцу газа).
// Кооп (ГДД §18): emp — сетевой ЭМИ-излучатель; relay (реле-ловушка),
// bridge (мост), pit (бездна), droidport, archive, core — физика/декор.
export type PropKind = 'terminal' | 'radio' | 'switch' | 'door' | 'camera' | 'cable' | 'gas' | 'fire' | 'valve' | 'srv' | 'keypad' | 'safe' | 'physafe' | 'lift' | 'liftbtn' | 'emp' | 'relay' | 'bridge' | 'pit' | 'droidport' | 'archive' | 'core' | 'sign' | 'arch' | 'lamp' | 'car' | 'crate' | 'stripe' | 'note' | 'breaker'
 | 'crusher' | 'trapdoor' | 'compactor' | 'mine' | 'turret' | 'zap' | 'laser' | 'emptrap' | 'flood' | 'drain' | 'tape' | 'extract'

/** Сетевые устройства — всё, что бывает в scan/деке. Fire вычтен по построению:
 *  он не сканируется и не взламывается (§14.6.1) — управляют огнём через valve. */
export type CyberKind = Exclude<PropKind, 'fire' | 'physafe' | 'lift' | 'liftbtn' | 'relay' | 'bridge' | 'pit' | 'droidport' | 'archive' | 'core' | 'sign' | 'arch' | 'lamp' | 'car' | 'crate' | 'stripe' | 'note' | 'pit' | 'tape' | 'extract'> // fire/physafe/lift и объекты коопа — не сетевые устройства; ловушки — сетевые контроллеры (§18.8) и в scan приносят

/** Live prop state from snap.props (GDD §12.5); fields are only present when
 *  the server sent them, so an absent "open" means "keep the last
 *  known value" on the consumer side. */
export interface SnapProp {
  id: string
  kind: PropKind
  x?: number
  y?: number
  z?: number
  open?: boolean // door / gas valve (M4 §14.3) / water valve (§14.6.1)
  radius?: number // radio
  owner?: number // camera (M3 §13.7): LED-индикатор владения; отсутствует = нейтральная
  carriedBy?: number // physafe (§16.6): кто несёт; pos дублирует носителя
  yaw?: number // camera (§13.7 M6): ориентация объектива, рад
  pitch?: number // camera (§13.7 M6)
  patrol?: boolean // camera (§13.7 M6): автопатруль включён
  rec?: boolean // camera (§13.7 REC): «камеру смотрят» (кто-то в V/деке)
  disabled?: boolean // §18.5: ловушка обезврежена реле
  cd?: number // emp (§18.6): остаток перезарядки, сек
  dead?: boolean // relay (§18.5): уничтожено
  hp?: number // relay (§18.5): остаток HP
  st?: string // ловушки (§18.8): фаза idle|warn|strike|hold|recover
  off?: number // ловушка (§18.12): обесточена — реле/владелец
  gap?: number // компактор: просвет между стенками
  level?: number // затопление: уровень воды, м
  target?: number // турель: id цели (прицел)
}

/** Link bandwidth of a scanned device (M5 §16.9, iter 1.5). */
export interface ScanNetLink {
  id: string // adjacent device id
  mbps: number // link bandwidth, MB/s
}

/** Device discovered by portscan (GDD §12.5 "scan"). */
export interface ScanDevice {
  id: string
  kind: CyberKind // fire здесь быть не может: не сетевое устройство (§14.6.1)
  x: number
  y: number
  z: number
  owner: number | null // playerId of the last hacker to trojan it
  links: string[] // ids of adjacent devices
  net?: ScanNetLink[] // bandwidth of each link, MB/s (M5 §16.9, iter 1.5)
  bp?: number // switch backplane, MB/s (M5 §16.3; omitted for non-switches)
  vulned?: boolean // my vulnscan found an exploit here (omitted when false)
  watched?: boolean // my watcher trigger sits on this device (M3, omitted when false)
  log?: LogEntry[] // watcher event journal (M3 §13.1 №1; only for MY watched devices)
  firewalled?: boolean // someone's firewall sits on this device (M3 §13.5, visible to everyone who scanned it)
  firewalledBy?: number // firewall owner id (M3 §13.5: whose filter — for the own/ally/enemy badge; sent together with firewalled)
  antivirused?: boolean // someone's antivirus sits on this device (M3 §13.6, visible to everyone who scanned it)
  soft?: ScanSoft[] // resident software with owners (§9.2; ONLY to the device owner)
  mem?: number // MEM capacity, MB (§16.1)
  memFree?: number // free MEM including active cp reservations
  data?: DataItem[] // data listing — ONLY to the trojan owner (§16.9)
  load?: [number, number] // [cpu, npu] 0..1 (§20.6): идёт с deck, не со scan — на карте кольцом загрузки
}

/** Одна запись списка процессов устройства (панель «ПРОЦЕССЫ», §13.1). */
export interface ScanSoft {
  p: string // trojan | watcher | firewall | antivirus
  o: number // process owner playerId
}

/** Запись журнала событий watcher'а (M3 §13.1 №1): тик + что + кто + программа. */
export interface LogEntry {
  tick: number
  ev: string // jackin | install | owner | scanhit
  who: number
  prog?: string // для install/owner: какая программа
}

/** Один «кадр» ленты камеры (M3 §13.7): живой игрок в зоне видимости. */
export interface CamSeen {
  id: number
  name: string
  team: number
  cls: string
  x: number
  y: number
  z: number
}

/** Один джекнутый хакер в радар-срезе watcher'а (M3 §13.1 №3): кто + точка входа. */
export interface RadarWho {
  id: number
  name: string
  team: number
  cls: string
  host: string
}

export interface DeckProg {
  id: number
  prog: string
  dev: string | null
  etaMs: number
  pct: number // доля выполнения 0..1 любой программы (сканы без МБ-прогресса)
  path?: string[] // маршрут widest-path (§16.3): подсветка каналов операции на карте
  dst?: string // cp/mv: приёмник ("deck" | hostId)
  data?: string // cp/mv/rm/decrypt: имя item
  mbLeft?: number // cp/mv/decrypt: остаток МБ
  mbps?: number // cp/mv/decrypt: текущая скорость МБ/с
}

/** Один item данных в MEM (§16.1). */
export interface DataItem {
  n: string
  mb: number
  enc: boolean
  code?: string
}

export interface DeckInfo {
  cpu: number
  npu: number
  ram: number // slots
  net: number // Mbps of the jack-in point
}

export type Vec3 = [number, number, number]

export interface SnapPlayer {
  id: number
  name: string
  team: number
  cls: Cls
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  hp: number
  alive: boolean
  safe: boolean
  /** Хакер стоит в деке (M2): тело уязвимо; snap-флаг для самоисцеления десинка. */
  jacked: boolean
  /** Кооп (ГДД §18.3): запись — дроид ИИ; stun — оглушён ЭМИ, ally — перепрошит (team 0). */
  droid?: 'scout' | 'guard' | 'tank'
  stun?: boolean
  ally?: boolean
  /** §18.6: дроид — носитель пропуска шлюза; его смерть отдаёт команде код. */
  pass?: boolean
}

/** Кооп (ГДД §18.12): срез режима в каждом снапшоте. floor — настоящий
 *  номер этажа (1, 0, −1…−8), label — подпись; keyKnown — код шлюза вниз
 *  известен (указатель цели ведёт к выходу, а не к записке); exit — шлюз
 *  вскрыт; wave/left — волны и живые дроиды; kills/losses — счёт; codes —
 *  известные команде коды по группам; shaft — код лифта с «?». */
export interface CoopSnap {
  floor: number
  label: string
  keyKnown: boolean
  /** §18.6: механизм спуска на этаже игрока — pass (носитель в волне), relay, breaker. */
  gate?: 'pass' | 'relay' | 'breaker'
  exit: boolean
  wave: number
  total: number // бюджет волн этажа (§18.7); 0 — без конца
  left: number
  kills: number
  losses: number
  codes: Record<string, string>
  shaft: string
  // §18.11 кибер-хайст: w — на карте есть ядро; ch — прогресс канала
  // эвакуации 0..1; mine — канал открыт моим игроком; chase — погоня идёт
  heist?: CoopHeistSnap
}

export interface CoopHeistSnap {
  w: boolean
  /** §18.12: эвакуация возможна (расшифрованные весы в деке или кассета не
   *  дома) — зона на улице подсвечена тёплым. */
  ready: boolean
  ch: number
  mine: boolean
  chase: boolean
}

export interface Snapshot {
  tick: number
  now: number
  players: SnapPlayer[]
  scores: [number, number]
  timeLeft: number // мс до конца матча
  keyLeft?: number // §16.5: мс до смены кода d3 (ротация door_key)
  // M2. Сервер шлёт дельту (§9.2, 2027-01-01): только пропсы, изменившиеся с
  // прошлого кадра; полный список — первому кадру сокета, при подключении
  // клиента и каждые 2 с. Потребители накладывают записи по id и не ждут
  // полного списка; пустой = ничего не изменилось.
  props: readonly SnapProp[]
  coop?: CoopSnap // кооп: только в комнате «СПУСКА»
}

export interface MatchPlayer {
  n: string // ник
  t: number // команда
  f: number // фраги
}

export type ServerMessage =
  | { t: 'welcome'; id: number; team: number; tick: number; diag: boolean; mode?: 'coop'; ff?: number; diff?: Difficulty } // ff/diff: текущее «Поведение» комнаты (§15.53);
  | { t: 'cfg'; ff: number; diff: Difficulty } // §15.53: комната сменила огонь по своим/сложность — привести настройки
  | { t: 'vote'; st: 'open' | 'passed' | 'rejected' | 'expired'; ff: number; diff: Difficulty; by: number; name: string; yes: number; need: number; left?: number } // §15.53: голосование за «Поведение»; left — секунды до истечения (только open)
  // diag: §15.40 сервер включил диагностику ввода по нику; mode — комната коопа (§18.10)
  | { t: 'diag'; on: number } // §15.40: мгновенное вкл/выкл оверлея онлайн-игроку
  | { t: 'team'; team: number } // server rebalanced me to the other team
  | ({ t: 'snap' } & Snapshot)
  | { t: 'shot'; by: number; hit: number; from: Vec3; to: Vec3; relay?: string } // relay — кооп §18.5: луч попал в реле
  | { t: 'report'; by: number; dir: number; d: number } // M6 §17.1: пеленг выстрела союзника
  | { t: 'death'; by: number; respawnAt: number }
  | { t: 'envkill'; victim: number; owner: number } // M4 (GDD §14.3): broadcast; owner — trojan-владелец ловушки (0 = нейтрали)
  | { t: 'matchend'; winner: number; scores: [number, number]; reason?: string; players?: MatchPlayer[] } // reason=extract|time|frags; players — таблица фрагов (§3.3)
  | { t: 'pong'; c: number; s: number; tick: number }
  // M2 (GDD §12.5)
  | { t: 'jackin'; host: string; deck: DeckInfo }
  | { t: 'jackprog'; dev: string; s: number } // установка канала «дорогого входа», 2 Гц (§12.1)
  | { t: 'deck'; cpuLoad: number; npuLoad: number; ramUsed: number; netLoad: number; memUsed?: number; mem?: number; data?: DataItem[]; progs: DeckProg[]; load?: Map<string, [number, number]> } // ~2 Hz, only while jacked in; load — занятые устройства (§20.6)
  | { t: 'scan'; devices: ScanDevice[] }
  // dev (omitempty, §13.5) — где упёрся скан: firewall_scan
  | { t: 'code'; dev: string; ok: boolean; match?: number; mask?: boolean[]; open?: boolean; held?: boolean; frozen?: number; freeze?: number; wait?: number } // frozen — кооп §18.6: панель заморожена на N с // held — кооп §18.9: замок держит архивная копия // §16.7: итог ввода кода (match — N/4; mask — разряды, угаданные на своих местах, rev 2026-11-30; wait — секунд до следующего ввода при анти-флуде match=-1, рев. 2027-01-01; open — итоговое состояние створки: код-тоггл, повторный ввод ЗАКРЫВАЕТ)
  | { t: 'denied'; reason: string; dev?: string; prog?: string; data?: string } // §16.2: data-операции несут prog/data (красная карточка отказа)
  // M3 (GDD §13.2): trigger fired for me — src tells watcher (enemy jacked
  // into my watched device) from firewall (enemy portscan hit my filter,
  // one alert per scan run) or antivirus (enemy trojan repelled).
  // ev/prog — контекст события watcher'а (§13.1 №2); relay — дубль союзнику (§13.1 №4).
  | { t: 'alert'; dev: string; who: number; src?: string; ev?: string; prog?: string; relay?: boolean }
  // M3 (GDD §13.7): camera feed — 2 Hz, only to the living trojan owner.
  | { t: 'cam'; dev: string; seen: CamSeen[] }
  // M3 (GDD §13.1 №3): radar sweep — 1 Hz, only to the living watcher owner.
  | { t: 'radar'; dev: string; who: RadarWho[] }
  // M5 (GDD §16.9 job): прогресс SRV-decrypt команде запустившего, 1 Гц —
  // в т.ч. после джек-аута/смерти запустившего (джоба живёт на хосте).
  | { t: 'job'; dev: string; data: string; prog: number }
  // M5 (GDD §16.9 codes): код, узнанный командой через decrypt, — навсегда
  // в рамках матча (HUD «КОД D3»). Поля omitempty, по мере узнавания.
  | { t: 'codes'; door?: string; safe?: string }
  // M5 (GDD §16.9 extract, итерация 7): сейф взят / канал «вскрываем» (prog
  // 0..1) / канал прерван / успех (следом matchend reason=extract).
  | { t: 'extract'; team: number; by?: number; stage: 'taken' | 'channel' | 'broken' | 'win'; prog?: number }
  // M5 (§16.6 итерация 5.5): сетевая попытка на сейф замедлена backoff'ом —
  // НЕ отказ, программа пошла, но ×mult дольше. Игрок должен решить: ждать
  // или джек-ин в сам сейф (без пени).
  | { t: 'slow'; dev: string; prog: string; mult: number; eta: number }
  // Кооп (ГДД §18.10): событие режима (floor/exit/wave/emp/secret/relay/pit/
  // rootkit), узел диалога с копией ИИ и доска пятнашек.
  | { t: 'coop'; ev: string; n?: number; label?: string; name?: string; obj?: string; story?: string; floor?: number; left?: number; hit?: number; text?: string; code?: string; gives?: string; part?: number; id?: number | string; dev?: string; by?: string; st?: string; on?: boolean }
  | { t: 'dlg'; node: string; who?: string; lines: string[]; options: { id: string; text: string }[]; next?: string }
  | { t: 'puzzle'; size: number; tiles: number[]; solved: boolean; moves: number }

export interface NetStats {
  status: 'connecting' | 'open' | 'closed'
  clientId: number | null
  tick: number
  players: number
  rttMs: number | null
  snapsPerSec: number
}

interface JoinCreds {
  name: string
  cls: Cls
  team: number
  mode?: GameMode
  ff?: boolean
  diff?: Difficulty
  host?: string // §19.2: location.host площадки, с которой играет клиент
}

/** Сложность коопа (ГДД §18.7) — настройка комнаты. */
export type Difficulty = 'easy' | 'normal' | 'hard'
export const DIFFICULTIES: readonly Difficulty[] = ['easy', 'normal', 'hard']

/** «Поведение» комнаты (ГДД §15.53): огонь по своим и сложность. */
export interface RoomPrefs {
  ff: boolean
  diff: Difficulty
}

function difficulty(v: unknown): Difficulty | null {
  return typeof v === 'string' && (DIFFICULTIES as readonly string[]).includes(v) ? (v as Difficulty) : null
}

export interface GameSocketHandlers {
  onStats: (stats: NetStats) => void
  onMessage: (msg: ServerMessage) => void
  onClose: () => void
}

const CLS_KEYS: readonly Cls[] = ['sniper', 'assault', 'heavy', 'hacker']
// Полный whitelist: map props парсятся через parseMapProps (props.ts);
// fire в snap.props/scan по построению не появляется — parseProp просто
// принимает kind, собственного состояния у него нет (ГДД §14.6.1).
const PROP_KINDS: readonly PropKind[] = ['terminal', 'radio', 'switch', 'door', 'camera', 'cable', 'gas', 'fire', 'valve', 'srv', 'keypad', 'safe', 'physafe', 'lift', 'liftbtn', 'emp', 'relay', 'bridge', 'pit', 'droidport', 'archive', 'core', 'note', 'breaker', 'tape', 'extract', 'crusher', 'trapdoor', 'compactor', 'mine', 'turret', 'zap', 'laser', 'emptrap', 'flood', 'drain']

// num/str — общий толерантный парсер полей протокола (map.props в props.ts).
export function num(v: unknown, dflt: number): number
export function num(v: unknown, dflt: number | null): number | null
export function num(v: unknown, dflt: number | undefined): number | undefined
export function num(v: unknown, dflt: number | null | undefined): number | null | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt
}

export function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** Список DataItem из массива протокола (deck/scan): битые записи выбрасываются. */
function parseDataItems(v: unknown): DataItem[] {
  const data: DataItem[] = []
  if (!Array.isArray(v)) return data
  for (const e of v) {
    if (typeof e !== 'object' || e === null) continue
    const r = e as Record<string, unknown>
    const n = str(r.n)
    const mb = num(r.mb, Number.NaN)
    if (n === null || !Number.isFinite(mb)) continue
    const item: DataItem = { n, mb, enc: r.enc === true }
    const code = str(r.code)
    if (code !== null) item.code = code
    data.push(item)
  }
  return data
}

function vec3(v: unknown): Vec3 | null {
  if (!Array.isArray(v) || v.length !== 3) return null
  const [a, b, c] = v
  if (typeof a !== 'number' || typeof b !== 'number' || typeof c !== 'number') return null
  return [a, b, c]
}

function scorePair(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null
  const a = num(v[0], Number.NaN)
  const b = num(v[1], Number.NaN)
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null
}

function parsePlayer(v: unknown): SnapPlayer | null {
  if (typeof v !== 'object' || v === null) return null
  const p = v as Record<string, unknown>
  const id = num(p.id, Number.NaN)
  if (!Number.isFinite(id)) return null
  // Дроид приходит без cls (постоянный assault — §9.2), поэтому «нет поля»
  // и «мусор» обе падают в assault.
  const cls = CLS_KEYS.includes(p.cls as Cls) ? (p.cls as Cls) : 'assault'
  return {
    id,
    name: typeof p.name === 'string' && p.name.length > 0 ? p.name : `p${id}`,
    team: num(p.team, 0) === 1 ? 1 : 0,
    cls,
    x: num(p.x, 0),
    y: num(p.y, 0),
    z: num(p.z, 0),
    yaw: num(p.yaw, 0),
    pitch: num(p.pitch, 0),
    hp: num(p.hp, 0),
    alive: p.alive !== false,
    safe: p.safe === true,
    jacked: p.jacked === true,
    ...(p.droid === 'scout' || p.droid === 'guard' || p.droid === 'tank' ? { droid: p.droid } : {}),
    ...(p.stun === true ? { stun: true } : {}),
    ...(p.ally === true ? { ally: true } : {}),
    ...(p.pass === true ? { pass: true } : {}),
  }
}

function parseProp(v: unknown): SnapProp | null {
  if (typeof v !== 'object' || v === null) return null
  const p = v as Record<string, unknown>
  const id = str(p.id)
  const kind = PROP_KINDS.includes(p.kind as PropKind) ? (p.kind as PropKind) : null
  if (id === null || kind === null) return null
  const prop: SnapProp = { id, kind }
  const x = num(p.x, Number.NaN)
  const y = num(p.y, Number.NaN)
  const z = num(p.z, Number.NaN)
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    prop.x = x
    prop.y = y
    prop.z = z
  }
  // gas (M4 §14.3) arrives as open:0|1, door as open:true/false — accept both.
  if (typeof p.open === 'boolean') prop.open = p.open
  else if (p.open === 0 || p.open === 1) prop.open = p.open === 1
  const radius = num(p.radius, Number.NaN)
  if (Number.isFinite(radius) && radius > 0) prop.radius = radius
  const owner = num(p.owner, Number.NaN)
  if (Number.isFinite(owner) && owner > 0) prop.owner = owner
  const carriedBy = num(p.carriedBy, 0)
  if (carriedBy > 0) prop.carriedBy = carriedBy
  const yaw = num(p.yaw, Number.NaN)
  if (Number.isFinite(yaw)) prop.yaw = yaw
  const pitch = num(p.pitch, Number.NaN)
  if (Number.isFinite(pitch)) prop.pitch = pitch
  if (p.patrol === true) prop.patrol = true
  if (p.rec === true) prop.rec = true
  if (p.disabled === true) prop.disabled = true
  if (p.dead === true) prop.dead = true
  if (p.off === 1 || p.off === true) prop.off = 1
  const st = str(p.st)
  if (st !== null) prop.st = st // §18.8: фаза ловушки — мир и неткарта рисуют warn/strike
  const gap = num(p.gap, Number.NaN)
  if (Number.isFinite(gap)) prop.gap = gap // компакторы: просвет
  const level = num(p.level, Number.NaN)
  if (Number.isFinite(level)) prop.level = level // затопление: уровень воды
  const target = num(p.target, Number.NaN)
  if (Number.isFinite(target)) prop.target = target // турель: цель
  const cd = num(p.cd, 0)
  if (cd > 0) prop.cd = cd
  const hp = num(p.hp, Number.NaN)
  if (Number.isFinite(hp) && hp > 0) prop.hp = hp
  return prop
}

function parseDevice(v: unknown): ScanDevice | null {
  if (typeof v !== 'object' || v === null) return null
  const p = v as Record<string, unknown>
  const id = str(p.id)
  // Fire не сканируется (§14.6.1): урон-ландшафт отсечён и типом, и здесь —
  // scan-протокол его никогда не несёт; valve — обычное устройство.
  const pk = PROP_KINDS.includes(p.kind as PropKind) ? (p.kind as PropKind) : null
  const kind = pk !== null && pk !== 'fire' && pk !== 'physafe' && pk !== 'lift' && pk !== 'liftbtn' && pk !== 'relay' && pk !== 'bridge' && pk !== 'pit' && pk !== 'droidport' && pk !== 'archive' && pk !== 'core' && pk !== 'sign' && pk !== 'arch' && pk !== 'lamp' && pk !== 'car' && pk !== 'crate' && pk !== 'stripe' && pk !== 'note' && pk !== 'tape' && pk !== 'extract' ? pk : null // fire/physafe/lift и объекты коопа — не сетевые; ловушки (§18.8) — сетевые контроллеры
  if (id === null || kind === null) return null
  const dev: ScanDevice = {
    id,
    kind,
    x: num(p.x, 0),
    y: num(p.y, 0),
    z: num(p.z, 0),
    owner: num(p.owner, null),
    links: Array.isArray(p.links) ? p.links.filter((l): l is string => typeof l === 'string') : [],
    vulned: p.vulned === true,
    watched: p.watched === true,
    firewalled: p.firewalled === true,
    firewalledBy: num(p.firewalledBy, undefined),
    antivirused: p.antivirused === true,
  }
  // bw линков (M5 §16.9, итерация 1.5): парсим защитно, пары без числового
  // mbps выбрасываем.
  if (Array.isArray(p.net)) {
    const net: ScanNetLink[] = []
    for (const e of p.net) {
      if (typeof e !== 'object' || e === null) continue
      const r = e as Record<string, unknown>
      const nid = str(r.id)
      const mbps = num(r.mbps, Number.NaN)
      if (nid === null || !Number.isFinite(mbps) || mbps <= 0) continue
      net.push({ id: nid, mbps })
    }
    if (net.length > 0) dev.net = net
  }
  if (typeof p.bp === 'number' && Number.isFinite(p.bp) && p.bp > 0) dev.bp = p.bp
  // Список процессов (§9.2, панель «ПРОЦЕССЫ»): защитно, только владельцу
  // сервер и так его шлёт; битые записи выбрасываем.
  if (typeof p.mem === 'number' && Number.isFinite(p.mem) && p.mem > 0) dev.mem = p.mem
  if (typeof p.memFree === 'number' && Number.isFinite(p.memFree) && p.memFree >= 0) dev.memFree = p.memFree
  const data = parseDataItems(p.data)
  if (data.length > 0) dev.data = data
  if (Array.isArray(p.soft)) {
    const soft: ScanSoft[] = []
    for (const e of p.soft) {
      if (typeof e !== 'object' || e === null) continue
      const r = e as Record<string, unknown>
      const prog = str(r.p)
      const o = num(r.o, Number.NaN)
      if (prog === null || !Number.isFinite(o)) continue
      soft.push({ p: prog, o })
    }
    if (soft.length > 0) dev.soft = soft
  }
  // Журнал событий watcher'а (§13.1 №1): только у watched-устройств, но парсим
  // защитно — пустой/битый массив просто не даём.
  if (Array.isArray(p.log) && p.log.length > 0) {
    const log: LogEntry[] = []
    for (const e of p.log) {
      if (typeof e !== 'object' || e === null) continue
      const r = e as Record<string, unknown>
      const ev = str(r.ev)
      if (ev === null) continue
      const who = num(r.who, Number.NaN)
      if (!Number.isFinite(who)) continue
      const entry: LogEntry = { tick: Math.max(0, num(r.tick, 0)), ev, who }
      const prog = str(r.prog)
      if (prog !== null) entry.prog = prog
      log.push(entry)
    }
    if (log.length > 0) dev.log = log
  }
  return dev
}

function parseDeckProg(v: unknown): DeckProg | null {
  if (typeof v !== 'object' || v === null) return null
  const p = v as Record<string, unknown>
  const prog = str(p.prog)
  if (prog === null) return null
  const d: DeckProg = {
    id: num(p.id, 0),
    prog,
    dev: str(p.dev),
    etaMs: Math.max(0, num(p.etaMs, 0)),
    pct: Math.min(1, Math.max(0, num(p.pct, 0))),
  }
  if (Array.isArray(p.path)) {
    const ids: string[] = []
    for (const v of p.path) {
      const s = str(v)
      if (s !== null) ids.push(s)
    }
    if (ids.length > 1) d.path = ids
  }
  const dst = str(p.dst)
  if (dst !== null) d.dst = dst
  const data = str(p.data)
  if (data !== null) d.data = data
  const mbLeft = num(p.mbLeft, Number.NaN)
  if (Number.isFinite(mbLeft) && mbLeft >= 0) d.mbLeft = mbLeft
  const mbps = num(p.mbps, Number.NaN)
  if (Number.isFinite(mbps) && mbps > 0) d.mbps = mbps
  return d
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Record<string, unknown>
  switch (m.t) {
    case 'welcome':
      return {
        t: 'welcome',
        id: num(m.id, -1),
        team: num(m.team, 0) === 1 ? 1 : 0,
        tick: num(m.tick, 0),
        diag: m.diag === 1, // §15.40
        ...(m.mode === 'coop' ? { mode: 'coop' as const } : {}),
        ...(typeof m.ff === 'number' ? { ff: m.ff } : {}),
        ...(difficulty(m.diff) !== null ? { diff: difficulty(m.diff) as Difficulty } : {}),
      }
    case 'vote': {
      // §15.53: голосование за «Поведение» комнаты
      const d = difficulty(m.diff)
      if (d === null || typeof m.st !== 'string') return null
      if (m.st !== 'open' && m.st !== 'passed' && m.st !== 'rejected' && m.st !== 'expired') return null
      const left = num(m.left, NaN)
      return {
        t: 'vote',
        st: m.st,
        ff: num(m.ff, 1),
        diff: d,
        by: num(m.by, 0),
        name: typeof m.name === 'string' ? m.name : '?',
        yes: num(m.yes, 0),
        need: num(m.need, 0),
        ...(Number.isFinite(left) ? { left } : {}),
      }
    }
    case 'cfg': // §15.53: «Поведение» комнаты
      if (difficulty(m.diff) === null) return null
      return { t: 'cfg', ff: num(m.ff, 0), diff: m.diff as Difficulty }
    case 'diag': // §15.40: мгновенное вкл/выкл диагностики по нику
      return { t: 'diag', on: num(m.on, 0) }
    case 'team':
      return { t: 'team', team: num(m.team, 0) === 1 ? 1 : 0 }
    case 'snap': {
      // The skeleton server sends "players" as a number — that frame is not
      // an M1 snapshot; ignore it and wait for the real server.
      if (!Array.isArray(m.players)) return null
      const players: SnapPlayer[] = []
      for (const p of m.players) {
        const parsed = parsePlayer(p)
        if (parsed !== null) players.push(parsed)
      }
      const scores = scorePair(m.scores)
      if (scores === null) return null
      // M2 props are optional: pre-M2 snapshots without them stay valid.
      const props: SnapProp[] = []
      if (Array.isArray(m.props)) {
        for (const p of m.props) {
          const parsed = parseProp(p)
          if (parsed !== null) props.push(parsed)
        }
      }
      return {
        t: 'snap',
        tick: num(m.tick, 0),
        now: num(m.now, Date.now()),
        players,
        scores,
        timeLeft: Math.max(0, num(m.timeLeft, 0)),
        keyLeft: typeof m.keyLeft === 'number' ? m.keyLeft : undefined,
        props,
        ...(parseCoopSnap(m.coop) !== null ? { coop: parseCoopSnap(m.coop) as CoopSnap } : {}),
      }
    }
    case 'shot': {
      const from = vec3(m.from)
      const to = vec3(m.to)
      if (from === null || to === null) return null
      const relay = str(m.relay)
      return { t: 'shot', by: num(m.by, -1), hit: num(m.hit, 0), from, to, ...(relay !== null ? { relay } : {}) }
    }
    case 'report': {
      // M6 §17.1: пеленг выстрела союзника (dir — рад от меня к стрелку).
      const dir = num(m.dir, Number.NaN)
      const d = num(m.d, Number.NaN)
      if (!Number.isFinite(dir) || !Number.isFinite(d)) return null
      return { t: 'report', by: num(m.by, -1), dir, d }
    }
    case 'death':
      return { t: 'death', by: num(m.by, -1), respawnAt: num(m.respawnAt, 0) }
    case 'envkill': {
      const victim = num(m.victim, -1)
      if (victim < 0) return null
      return { t: 'envkill', victim, owner: num(m.owner, 0) }
    }
    case 'matchend':
      // Not spelled out in GDD §9.2 yet: accepted minimally, winner -1 = draw.
      return {
        t: 'matchend',
        winner: num(m.winner, -1),
        scores: scorePair(m.scores) ?? [0, 0],
        reason: str(m.reason) ?? undefined,
        players: Array.isArray(m.players)
          ? m.players.filter((r): r is MatchPlayer => {
              if (typeof r !== 'object' || r === null) return false
              const q = r as Record<string, unknown>
              return str(q.n) !== null && typeof q.t === 'number' && typeof q.f === 'number'
            }).map((r) => ({ n: (r as { n: string }).n, t: (r as { t: number }).t, f: (r as { f: number }).f }))
          : undefined,
      }
    case 'extract':
      // §16.9 extract (итерация 7): события PHYSAFE.
      return {
        t: 'extract',
        team: num(m.team, -1),
        by: typeof m.by === 'number' && m.by > 0 ? m.by : undefined,
        stage: m.stage === 'taken' || m.stage === 'channel' || m.stage === 'broken' || m.stage === 'win' ? m.stage : 'channel',
        prog: typeof m.prog === 'number' ? m.prog : undefined,
      }
    case 'pong':
      return { t: 'pong', c: num(m.c, 0), s: num(m.s, 0), tick: num(m.tick, 0) }
    case 'jackin': {
      const host = str(m.host)
      const d = typeof m.deck === 'object' && m.deck !== null ? (m.deck as Record<string, unknown>) : {}
      return {
        t: 'jackin',
        host: host ?? '',
        deck: { cpu: num(d.cpu, 0), npu: num(d.npu, 0), ram: num(d.ram, 0), net: num(d.net, 0) },
      }
    }
    case 'jackprog':
      // §12.1 «дорогой вход»: прогресс установки канала (2 Гц).
      return { t: 'jackprog', dev: str(m.dev) ?? '', s: num(m.s, 0) }
    case 'deck': {
      const progs: DeckProg[] = []
      if (Array.isArray(m.progs)) {
        for (const p of m.progs) {
          const parsed = parseDeckProg(p)
          if (parsed !== null) progs.push(parsed)
        }
      }
      const parsedData = parseDataItems(m.data)
      const data: DataItem[] | undefined = parsedData.length === 0 ? undefined : parsedData
      // §20.6: загрузка устройств — только занятые, [cpu, npu] в долях 0..1
      const load = new Map<string, [number, number]>()
      if (typeof m.load === 'object' && m.load !== null) {
        for (const [id, v] of Object.entries(m.load as Record<string, unknown>)) {
          if (!Array.isArray(v) || v.length !== 2) continue
          const cpu = num(v[0], Number.NaN)
          const npu = num(v[1], Number.NaN)
          if (Number.isFinite(cpu) && Number.isFinite(npu)) load.set(id, [Math.min(1, Math.max(0, cpu)), Math.min(1, Math.max(0, npu))])
        }
      }
      return {
        ...(load.size > 0 ? { load } : {}),
        t: 'deck',
        cpuLoad: num(m.cpuLoad, 0),
        npuLoad: num(m.npuLoad, 0),
        ramUsed: num(m.ramUsed, 0),
        netLoad: num(m.netLoad, 0),
        memUsed: typeof m.memUsed === 'number' ? m.memUsed : undefined,
        mem: typeof m.mem === 'number' ? m.mem : undefined,
        data,
        progs,
      }
    }
    case 'scan': {
      if (!Array.isArray(m.devices)) return null
      const devices: ScanDevice[] = []
      for (const d of m.devices) {
        const parsed = parseDevice(d)
        if (parsed !== null) devices.push(parsed)
      }
      return { t: 'scan', devices }
    }
    case 'code': {
      const dev = str(m.dev)
      if (dev === null) return null
      const match = num(m.match, Number.NaN)
      // §16.7 (rev 2026-11-30): маска разрядов — 4 булевых, позиция = позиция
      // цифры; от сервера приходит только на честный неверный ответ (match>=0)
      let mask: boolean[] | undefined
      if (Array.isArray(m.mask) && m.mask.length === 4 && m.mask.every((b) => typeof b === 'boolean')) {
        mask = m.mask as boolean[]
      }
      return {
        t: 'code',
        dev,
        ok: m.ok === true,
        ...(Number.isFinite(match) ? { match } : {}),
        ...(mask ? { mask } : {}),
        ...(Number.isFinite(num(m.frozen, Number.NaN)) ? { frozen: num(m.frozen, 0) } : {}),
        ...(Number.isFinite(num(m.freeze, Number.NaN)) ? { freeze: num(m.freeze, 0) } : {}),
        // §16.7: остаток окна анти-флуда (сек) — пад тикает 2→1→0
        ...(Number.isFinite(num(m.wait, Number.NaN)) ? { wait: num(m.wait, 0) } : {}),
        // §16.7 (плейтест): итоговое состояние створки — код-ТОГГЛ, повторный
        // ввод ЗАКРЫВАЕТ; без поля (старый сервер) — open undefined.
        ...(typeof m.open === 'boolean' ? { open: m.open } : {}),
        ...(m.held === 1 ? { held: true } : {}),
      }
    }
    case 'job':
      // §16.9 job 1 Гц: прогресс SRV-decrypt команде. Без кейса здесь
      // защитный парсер дропал сообщение — проценты на карточке стояли на 0%
      // (плейтест: «красиво, но проценты не увеличиваются»).
      return {
        t: 'job',
        dev: str(m.dev) ?? '',
        data: str(m.data) ?? '',
        prog: num(m.prog, 0),
      }
    case 'slow':
      // §16.6: backoff — программа стартовала замедленной; инфо, не отказ.
      return {
        t: 'slow',
        dev: str(m.dev) ?? '',
        prog: str(m.prog) ?? '',
        mult: num(m.mult, 1),
        eta: num(m.eta, 0),
      }
    case 'codes':
      // §16.9 codes: код, узнанный командой через decrypt (HUD «КОД D3»).
      return {
        t: 'codes',
        door: str(m.door) ?? undefined,
        safe: str(m.safe) ?? undefined,
      }
    case 'denied': {
      const dev = str(m.dev)
      const prog = str(m.prog)
      const data = str(m.data)
      return {
        t: 'denied',
        reason: str(m.reason) ?? 'unknown',
        ...(dev !== null ? { dev } : {}),
        ...(prog !== null ? { prog } : {}),
        ...(data !== null ? { data } : {}),
      }
    }
    case 'alert': {
      const dev = str(m.dev)
      if (dev === null) return null
      const src = str(m.src)
      const ev = str(m.ev)
      const prog = str(m.prog)
      return {
        t: 'alert',
        dev,
        who: num(m.who, -1),
        src: src === null ? undefined : src,
        ev: ev === null ? undefined : ev,
        prog: prog === null ? undefined : prog,
        relay: m.relay === true ? true : undefined,
      }
    }
    case 'cam': {
      const dev = str(m.dev)
      if (dev === null) return null
      const seen: CamSeen[] = []
      if (Array.isArray(m.seen)) {
        for (const s of m.seen) {
          if (typeof s !== 'object' || s === null) continue
          const r = s as Record<string, unknown>
          const id = num(r.id, Number.NaN)
          if (!Number.isFinite(id)) continue
          seen.push({
            id,
            name: typeof r.name === 'string' && r.name.length > 0 ? r.name : `p${id}`,
            team: num(r.team, 0) === 1 ? 1 : 0,
            cls: str(r.cls) ?? 'assault',
            x: num(r.x, 0),
            y: num(r.y, 0),
            z: num(r.z, 0),
          })
        }
      }
      return { t: 'cam', dev, seen }
    }
    case 'radar': {
      const dev = str(m.dev)
      if (dev === null) return null
      const who: RadarWho[] = []
      if (Array.isArray(m.who)) {
        for (const s of m.who) {
          if (typeof s !== 'object' || s === null) continue
          const r = s as Record<string, unknown>
          const id = num(r.id, Number.NaN)
          if (!Number.isFinite(id)) continue
          who.push({
            id,
            name: typeof r.name === 'string' && r.name.length > 0 ? r.name : `p${id}`,
            team: num(r.team, 0) === 1 ? 1 : 0,
            cls: str(r.cls) ?? 'hacker',
            host: str(r.host) ?? '',
          })
        }
      }
      return { t: 'radar', dev, who }
    }
    case 'coop': {
      const ev = str(m.ev)
      if (ev === null) return null
      return {
        t: 'coop',
        ev,
        ...(Number.isFinite(num(m.n, Number.NaN)) ? { n: num(m.n, 0) } : {}),
        ...(str(m.name) !== null ? { name: str(m.name) as string } : {}),
        ...(str(m.obj) !== null ? { obj: str(m.obj) as string } : {}),
        ...(Number.isFinite(num(m.floor, Number.NaN)) ? { floor: num(m.floor, 0) } : {}),
        ...(Number.isFinite(num(m.left, Number.NaN)) ? { left: num(m.left, 0) } : {}),
        ...(Number.isFinite(num(m.hit, Number.NaN)) ? { hit: num(m.hit, 0) } : {}),
        ...(str(m.text) !== null ? { text: str(m.text) as string } : {}),
        ...(str(m.label) !== null ? { label: str(m.label) as string } : {}),
        ...(str(m.code) !== null ? { code: str(m.code) as string } : {}),
        ...(str(m.gives) !== null ? { gives: str(m.gives) as string } : {}),
        ...(Number.isFinite(num(m.part, Number.NaN)) ? { part: num(m.part, 0) } : {}),
        ...(str(m.dev) !== null ? { dev: str(m.dev) as string } : {}),
        ...(str(m.st) !== null ? { st: str(m.st) as string } : {}),
        ...(m.on === true ? { on: true } : {}),
        ...(str(m.by) !== null ? { by: str(m.by) as string } : {}),
        // §18.8: id ловушки — строка (zp-2a); числовой id (дроид) — как был
        ...(str(m.id) !== null ? { id: str(m.id) as string } : Number.isFinite(num(m.id, Number.NaN)) ? { id: num(m.id, 0) } : {}),
      }
    }
    case 'dlg': {
      const node = str(m.node)
      if (node === null) return null
      const lines = Array.isArray(m.lines) ? m.lines.filter((l): l is string => typeof l === 'string') : []
      const options: { id: string; text: string }[] = []
      if (Array.isArray(m.options)) {
        for (const o of m.options) {
          if (typeof o !== 'object' || o === null) continue
          const r = o as Record<string, unknown>
          if (typeof r.id === 'string' && typeof r.text === 'string') options.push({ id: r.id, text: r.text })
        }
      }
      const next = str(m.next)
      return { t: 'dlg', node, lines, options, ...(next !== null ? { next } : {}) }
    }
    case 'puzzle': {
      // размер — из кадра (§18.12). Раньше здесь было зашито 4×4: доску 3×3
      // сервера парсер молча отбрасывал — «пятнашки не работают» (2026-12-19).
      const size = num(m.size, 0)
      if (!Number.isInteger(size) || size < 2 || size > 4) return null
      if (!Array.isArray(m.tiles) || m.tiles.length !== size * size) return null
      const tiles: number[] = []
      for (const v of m.tiles) {
        const t = num(v, Number.NaN)
        if (!Number.isFinite(t) || !Number.isInteger(t) || t < 0 || t > size * size - 1) return null
          tiles.push(t)
      }
      return { t: 'puzzle', size, tiles, solved: m.solved === true, moves: num(m.moves, 0) }
    }
    default:
      return null
  }
}

/** Кооп (§18.12): срез режима — только с конечным номером этажа (0 и
 *  отрицательные — законные этажи, поэтому порог не «> 0»). */
function parseCoopSnap(v: unknown): CoopSnap | null {
  if (typeof v !== 'object' || v === null) return null
  const c = v as Record<string, unknown>
  const floor = num(c.floor, Number.NaN)
  if (!Number.isFinite(floor)) return null
  const codes: Record<string, string> = {}
  if (typeof c.codes === 'object' && c.codes !== null) {
    for (const [k, v2] of Object.entries(c.codes as Record<string, unknown>)) {
      const code = typeof v2 === 'string' ? v2 : null
      if (code !== null) codes[k] = code
    }
  }
  return {
    floor,
    label: str(c.label) ?? String(floor),
    keyKnown: c.keyKnown === true,
    exit: c.exit === true,
    ...(str(c.gate) === 'pass' || str(c.gate) === 'relay' || str(c.gate) === 'breaker' ? { gate: str(c.gate) as CoopSnap['gate'] } : {}),
    wave: num(c.wave, 0),
    total: num(c.total, 0),
    left: num(c.left, 0),
    kills: num(c.kills, 0),
    losses: num(c.losses, 0),
    codes,
    shaft: str(c.shaft) ?? '',
    ...(parseCoopHeist(c.heist) ?? {}),
  }
}

/** heist-блок среза (§18.11): отсутствует или неполный — блока нет. */
function parseCoopHeist(v: unknown): { heist: CoopHeistSnap } | null {
  if (typeof v !== 'object' || v === null) return null
  const h = v as Record<string, unknown>
  const ch = num(h.ch, Number.NaN)
  if (!Number.isFinite(ch)) return null
  return { heist: { w: h.w === true, ready: h.ready === true, ch, mine: h.mine === true, chase: h.chase === true } }
}

export class GameSocket {
  private ws: WebSocket | null = null
  private reconnectDelayMs = 500
  private reconnectTimer: number | null = null
  private pingTimer: number | null = null
  private statsTimer: number | null = null
  private snapCount = 0
  private inputSeq = 0
  private joinCreds: JoinCreds | null = null
  private stats: NetStats = {
    status: 'connecting',
    clientId: null,
    tick: 0,
    players: 0,
    rttMs: null,
    snapsPerSec: 0,
  }

  constructor(private handlers: GameSocketHandlers) {}

  start(): void {
    // Snapshot-rate window: how many server ticks actually arrive per second.
    this.statsTimer = window.setInterval(() => {
      this.stats.snapsPerSec = this.snapCount
      this.snapCount = 0
      this.emit()
    }, 1000)
    this.connect()
  }

  connect(): void {
    // отложенный реконнект после обрыва сменяет явный connect() (смена режима
    // на join-экране) — иначе открывался бы второй сокет рядом с первым
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // Кооп — вторая комната сервера (ГДД §18.1): тот же эндпоинт, ?mode=coop
    this.ws = new WebSocket(socketUrl(gameMode(), location.href))
    this.ws.onopen = () => {
      this.reconnectDelayMs = 500
      this.stats.status = 'open'
      this.ping() // first RTT sample right away
      this.pingTimer = window.setInterval(() => this.ping(), 5000)
      // After a reconnect this is a brand-new session on the server side:
      // re-send the stored join so play resumes without the join screen.
      if (this.joinCreds !== null) this.send({ t: 'join', ...this.joinCreds })
      this.emit()
    }
    this.ws.onmessage = (ev: MessageEvent) => {
      let raw: unknown
      try {
        raw = JSON.parse(ev.data as string)
      } catch {
        return // malformed frame: ignore, never crash the loop
      }
      const msg = parseServerMessage(raw)
      if (msg === null) return
      this.trackStats(msg)
      this.handlers.onMessage(msg)
      this.emit()
    }
    this.ws.onclose = () => {
      this.stopTimers()
      this.stats.status = 'closed'
      this.stats.snapsPerSec = 0
      this.emit()
      this.handlers.onClose()
      // Backoff and retry: through a flaky tunnel (zrok) this is what keeps
      // the client alive instead of a dead page.
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null
        this.stats.status = 'connecting'
        this.emit()
        this.connect()
      }, this.reconnectDelayMs)
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 8000)
    }
  }

  /** Режим выбран на join-экране (§18.1, §9.2): сокет пересоздаётся под
   *  комнату другого режима — только до join, в игре режим не меняют. Без
   *  этого выбор «СПУСК» без ?mode в ссылке уводил в арену: клиент рисовал
   *  карту «Спуска» поверх симуляции арены (баг-репорт владельца 19.12). */
  setMode(mode: GameMode): void {
    if (mode === gameMode()) return
    liveMode = mode
    if (this.ws === null) return // сокет ещё не открыт: connect() возьмёт новый режим
    const old = this.ws
    old.onopen = old.onmessage = old.onclose = null // штатная смена, не обрыв
    old.close()
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer) // новый сокет заведёт свой
    this.pingTimer = null
    this.connect()
  }

  join(name: string, cls: Cls, team: number, mode?: GameMode, prefs?: RoomPrefs): void {
    const pp = prefs !== undefined ? { ff: prefs.ff, diff: prefs.diff } : {}
    this.joinCreds = { name, cls, team, mode, host: location.host, ...pp }
    this.inputSeq = 0
    this.send({ t: 'join', name, cls, team, ...(mode !== undefined ? { mode } : {}), host: location.host, ...pp })
  }

  /** §15.53: предложить «Поведение» комнаты — сервер открывает голосование. */
  sendCfg(ff: boolean, diff: Difficulty): void {
    this.send({ t: 'cfg', ff: ff ? 1 : 0, diff })
  }

  /** §15.53: ответ на открытое голосование (1 = за, 0 = против). */
  sendVote(pick: 0 | 1): void {
    this.send({ t: 'vote', pick })
  }

  sendInput(keys: KeysState, yaw: number, pitch: number): void {
    this.inputSeq++
    this.send({ t: 'input', seq: this.inputSeq, keys, yaw, pitch })
  }

  sendFire(yaw: number, pitch: number): void {
    this.send({ t: 'fire', yaw, pitch })
  }

  sendRespawn(cls: Cls): void {
    this.send({ t: 'respawn', cls })
  }

  // M2 cyber-layer intents (GDD §12.5); the server re-validates everything.
  sendJackout(): void {
    this.send({ t: 'jackout' })
  }

  sendRun(prog: RunProg, dev?: string): void {
    this.send(dev !== undefined ? { t: 'run', prog, dev } : { t: 'run', prog })
  }

  sendCtrl(dev: string, action: 'toggle'): void {
    this.send({ t: 'ctrl', dev, action })
  }

  // §13.7 M6: доворот/патруль камеры — доступ проверяет сервер.
  sendCamrot(dev: string, yaw: number, pitch: number): void {
    this.send({ t: 'camrot', dev, yaw, pitch })
  }

  sendCampatrol(dev: string, on: boolean): void {
    this.send({ t: 'campatrol', dev, on })
  }

  // §13.7 REC: heartbeat «смотрю в эту камеру» (сервер гасит по таймауту 2 с).
  sendCamview(dev: string, on: boolean): void {
    this.send({ t: 'camview', dev, on })
  }

  private trackStats(msg: ServerMessage): void {
    switch (msg.t) {
      case 'welcome':
        this.stats.clientId = msg.id
        this.stats.tick = msg.tick
        break
      case 'snap':
        this.stats.tick = msg.tick
        this.stats.players = msg.players.length
        this.snapCount++
        break
      case 'pong':
        this.stats.rttMs = Math.round(performance.now() - msg.c)
        break
      default:
        break
    }
  }

  private ping(): void {
    this.send({ t: 'ping', c: performance.now() })
  }

  /** Outgoing frame (public: the hacker view sends run/ctrl intents). */
  send(msg: ClientMessage): void {
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
    }
  }

  private stopTimers(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer)
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer)
    this.pingTimer = null
    this.statsTimer = null
  }

  private emit(): void {
    this.handlers.onStats({ ...this.stats })
  }
}
