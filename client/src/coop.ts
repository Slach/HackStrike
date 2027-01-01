// Кооп «СПУСК» (ГДД §18): DOM-оверлеи режима — нарратив-интро, диалог с
// архивной копией ИИ, пятнашки-портрет, тосты событий и HUD этажа.
// Логика доски и портрета — чистые функции (тест puzzle.test.ts); Babylon
// не импортируется — модуль живёт в DOM, как HUD и хакер-view.

import type { ClientMessage, CoopSnap, ServerMessage } from './net'
import { t } from './i18n'
import { IS_TOUCH } from './mobile'

export type DlgMsg = Extract<ServerMessage, { t: 'dlg' }>
export type PuzzleMsg = Extract<ServerMessage, { t: 'puzzle' }>
export type CoopEvMsg = Extract<ServerMessage, { t: 'coop' }>

/** Нарратив-интро (§18.1): мир победившего ИИ, последняя команда, веса. */
export const INTRO_LINES: readonly string[] = [
  t('coop.intro.1'),
  t('coop.intro.2'),
  t('coop.intro.3'),
  t('coop.intro.4'),
  t('coop.intro.5'),
  t('coop.intro.6'),
]

// 3×3 (ревью владельца: 4×4 «кривая, неиграбельная, слишком долго»):
// 8 тайлов решаются за ~20–30 ходов; тайл — 8×8 пикселя портрета 24×24.
export const PUZZLE_SIZE = 3

/** Подписи событий хайста (§18.11; st — стадия). */
export const HEIST_TOAST: Readonly<Record<string, string>> = {
  copied: t('coop.heist.copied'),
  decrypted: t('coop.heist.decrypted'),
  lost: t('coop.heist.lost'),
  tape_taken: t('coop.heist.tapeTaken'),
  tape_dropped: t('coop.heist.tapeDropped'),
  tape_lost: t('coop.heist.tapeLost'),
  chase: t('coop.heist.chase'),
  channel: t('coop.heist.channel'),
  broken: t('coop.heist.broken'),
  win: t('coop.heist.win'),
}

/** true, если клетку idx можно сдвинуть в пустую blank (сосед по сетке). */
export function puzzleCanMove(idx: number, blank: number, size = PUZZLE_SIZE): boolean {
  if (idx < 0 || idx >= size * size || idx === blank) return false
  const row = Math.floor(idx / size)
  const col = idx % size
  const brow = Math.floor(blank / size)
  const bcol = blank % size
  return Math.abs(row - brow) + Math.abs(col - bcol) === 1
}

/** Хоткей варианта диалога: «1»…«9» (верхний ряд и Numpad) — вариант с
 *  этим номером, Enter — первый (для реплики без вариантов это «продолжить»).
 *  Номера за пределами списка, повторы и всё прочее — null (не наша клавиша). */
/** Выбор варианта реплики диалога по HOTKEY. Аргумент — `e.code`
 *  (физическая клавиша), НЕ `e.key`: у цифр key — это '1'..'9', и regex
 *  Digit/Numpad по нему не срабатывал вовсе — цифры были мертвы, работал
 *  только Enter (баг owner 2026-12-20). code — раскладка-независим. */
export function dlgHotkeyPick(code: string, count: number, repeat = false): number | null {
  if (repeat || count === 0) return null
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(code)
  if (m !== null) {
    const i = Number(m[1]) - 1
    return i < count ? i : null
  }
  return code === 'Enter' || code === 'NumpadEnter' ? 0 : null
}

/** Можно ли бить по реле: ближайшая стена должна быть СТРОГО ближе коробки
 *  реле. У реле свой коллайдер-«стена» (сквозь корпус не пройти), и проверка
 *  «relT + 0.05» цепляла его же — автострельба по реле не работала вовсе
 *  (баг-репорт владельца 2026-12-19 «навожу прицел — никаких выстрелов»). */
export function relayExposed(relT: number, wallT: number | null): boolean {
  return wallT === null || wallT >= relT - 0.05
}

/** true, если доска собрана (тайл i стоит в клетке i−1, пустая — последняя). */
export function puzzleIsSolved(tiles: readonly number[], size = PUZZLE_SIZE): boolean {
  return tiles.length === size * size && tiles.every((t, i) => t === (i + 1) % tiles.length)
}

/** Портрет создателя — процедурный пиксель-арт 24×24 (кооп §18.9): лицо в
 *  очках, схематично, без ссылок на реальных людей. Символ — цвет. */
export function portraitPixel(x: number, y: number): string {
  if (y >= 21) return x >= 8 && x <= 15 ? 'c' : '.' // плечи
  if (y >= 19) return x >= 10 && x <= 13 ? 'f' : '.' // шея
  const inFace = x >= 6 && x <= 17 && y >= 3 && y <= 19
  if (!inFace) return '.'
  if (y <= 6) return 'h' // волосы
  if (y <= 9 && (x <= 7 || x >= 16)) return 'h' // виски
  const inGlass = y >= 9 && y <= 12 && ((x >= 7 && x <= 11) || (x >= 12 && x <= 16))
  if (inGlass) {
    const rim = y === 9 || y === 12 || x === 7 || x === 11 || x === 12 || x === 16
    if (rim) return 'g'
    return (y === 10 || y === 11) && (x === 9 || x === 14) ? 'e' : 'f'
  }
  if (y === 15 && x >= 11 && x <= 12) return 's' // нос
  if (y === 17 && x >= 9 && x <= 14) return 'm' // рот
  return 'f'
}

export type AABB = { min: [number, number, number]; max: [number, number, number] }

/** Кооп (§18.5, ревью владельца: «навожусь и нихрена не расстреливается»):
 *  параметр t ближайшего реле под лучом (глаза → прицел), null — мимо.
 *  Автоогонь цель-игрок ловит, а ящик — нет: клиент шлёт fire сам, когда
 *  прицел на реле (урон и расстояние до геометрии валидирует сервер). */
export function relayRayT(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  boxes: readonly AABB[],
  maxDist: number,
): number | null {
  let best: number | null = null
  for (const b of boxes) {
    let tmin = 0
    let tmax = Number.POSITIVE_INFINITY
    const o = [ox, oy, oz]
    const d = [dx, dy, dz]
    let miss = false
    for (let i = 0; i < 3; i++) {
      if (Math.abs(d[i]) < 1e-9) {
        if (o[i] < b.min[i] || o[i] > b.max[i]) { miss = true; break }
        continue
      }
      const inv = 1 / d[i]
      let t1 = (b.min[i] - o[i]) * inv
      let t2 = (b.max[i] - o[i]) * inv
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t }
      if (t1 > tmin) tmin = t1
      if (t2 < tmax) tmax = t2
      if (tmin > tmax) { miss = true; break }
    }
    if (miss || tmin > maxDist || tmax < 0) continue
    const t = tmax < 0 ? null : tmin
    if (t !== null && (best === null || t < best)) best = t
  }
  return best
}

export const PORTRAIT_COLORS: Readonly<Record<string, string>> = {
  '.': '#06140c',
  h: '#1b2a22',
  f: '#c9a07a',
  g: '#37ff9b',
  e: '#37ff9b',
  m: '#7a3b3b',
  s: '#a87f5c',
  c: '#16301f',
}

/** Рисует в canvas один тайл портрета (номер 1..15): кусок 6×6 пикселей
 *  общей картинки 24×24, растянутый до size×size. */
export function drawPortraitTile(ctx: CanvasRenderingContext2D, tile: number, size: number, grid = PUZZLE_SIZE): void {
  const tc = (tile - 1) % grid
  const tr = Math.floor((tile - 1) / grid)
  const cell = size * grid / 24 // тайл — 24/grid пикселя общей картинки 24×24
  for (let py = 0; py < 8; py++) {
    for (let px = 0; px < 8; px++) {
      ctx.fillStyle = PORTRAIT_COLORS[portraitPixel(tc * 8 + px, tr * 8 + py)] ?? '#000'
      ctx.fillRect(px * cell, py * cell, cell + 0.5, cell + 0.5)
    }
  }
}

/** Элемент по id — обязателен (разметка в index.html). */
function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (el === null) throw new Error(`coop: #${id} missing`)
  return el as T
}

export class CoopUI {
  /** Открыт модальный оверлей (интро/диалог/пятнашки): ввод и автоогонь гасятся. */
  modal = false
  private tiles: number[] = []
  private moves = 0
  private boardEl: HTMLElement | null = null
  private onChange: (() => void) | null = null

  /** §18.8: ловушка id — рядом с игроком? (main связывает с PropsView) */
  trapNear: ((id: string) => boolean) | null = null

  /** Кнопки текущей реплики в порядке выбора (хоткеи 1…9). */
  private dlgButtons: HTMLButtonElement[] = []

  constructor(private deps: { send: (m: ClientMessage) => void }) {
    this.boardEl = document.getElementById('coopBoard')
    must('coopPuzzleClose').addEventListener('click', () => this.closeDialog())
    must('coopBar').addEventListener('click', () => this.toggleStrip())
    window.addEventListener('resize', () => {
      must('coopBar').classList.toggle('compact', this.compact())
      this.renderObjective()
      this.placeStrip()
    })
    // Esc закрывает беседу и доску (capture — раньше прочих Esc-гейтов игры);
    // цифры 1…9 / Numpad и Enter выбирают вариант ответа (запрос владельца
    // 2026-12-19 «выбор вариантов — hotkeys 1, 2, 3»)
    document.addEventListener(
      'keydown',
      (e) => {
        if (!this.dialogOpen()) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          this.closeDialog()
          return
        }
        if (must('coopDlg').classList.contains('hidden')) return // доска пятнашек
        // Цифры/Enter при открытом диалоге ПОГЛОЩАЮТСЯ даже вне диапазона
        // вариантов: иначе Digit5 улетал бы в программу деки (Digit1..6 =
        // portscan..), пока модалка открыта.
        const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code)
        if (m === null && e.code !== 'Enter' && e.code !== 'NumpadEnter') return
        e.preventDefault()
        e.stopPropagation()
        const pick = dlgHotkeyPick(e.code, this.dlgButtons.length, e.repeat)
        if (pick !== null) this.dlgButtons[pick]?.click()
      },
      true,
    )
    const start = must<HTMLButtonElement>('coopIntroBtn')
    start.addEventListener('click', () => this.closeIntro())
    must('coopIntroText').append(
      ...INTRO_LINES.map((line) => {
        const p = document.createElement('p')
        p.textContent = line
        return p
      }),
    )
    // Enter / Space закрывают интро (capture — раньше гейтов игры)
    document.addEventListener(
      'keydown',
      (e) => {
        if (!this.introOpen()) return
        if (e.code === 'Enter' || e.code === 'Space') {
          e.preventDefault()
          e.stopPropagation()
          this.closeIntro()
        }
      },
      true,
    )
  }

  /** Смену модальности главный цикл гасит ввод/автоогонь (main.ts). */
  set onChangeModal(cb: (() => void) | null) {
    this.onChange = cb
  }

  private introOpen(): boolean {
    return !must('coopIntro').classList.contains('hidden')
  }

  private setModal(on: boolean): void {
    const was = this.modal
    this.modal = on
    if (was !== on) this.onChange?.()
  }

  /** Нарратив перед первым спуском (один раз за сессию — решает main.ts). */
  showIntro(): void {
    must('coopIntro').classList.remove('hidden')
    this.setModal(true)
  }

  private closeIntro(): void {
    must('coopIntro').classList.add('hidden')
    if (!this.dialogOpen()) this.setModal(false)
  }

  private dialogOpen(): boolean {
    return !must('coopDlg').classList.contains('hidden') || !must('coopPuzzle').classList.contains('hidden')
  }

  /** Узел диалога с копией №7: реплики и варианты (или «продолжить»). */
  onDialog(msg: DlgMsg): void {
    const dlg = must('coopDlg')
    const puzzle = must('coopPuzzle')
    if (msg.node === 'close') {
      dlg.classList.add('hidden')
      puzzle.classList.add('hidden')
      this.setModal(false)
      return
    }
    if (msg.node === 'puzzle') {
      // за репликой идёт доска — диалог уступает место пятнашкам
      dlg.classList.add('hidden')
      puzzle.classList.remove('hidden')
      this.setModal(true)
      return
    }
    puzzle.classList.add('hidden')
    dlg.classList.remove('hidden')
    this.setModal(true)
    const lines = must('coopDlgLines')
    lines.replaceChildren()
    msg.lines.forEach((line, i) => {
      const p = document.createElement('p')
      p.textContent = line
      p.style.animationDelay = `${i * 0.25}s`
      lines.append(p)
    })
    const opts = must('coopDlgOpts')
    opts.replaceChildren()
    this.dlgButtons = []
    const button = (id: string, text: string, ghost: boolean): void => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = ghost ? 'coop-opt ghost' : 'coop-opt'
      b.textContent = text
      b.addEventListener('click', () => this.deps.send({ t: 'dlg', pick: id }))
      opts.append(b)
      this.dlgButtons.push(b)
    }
    if (msg.options.length > 0) {
      for (const [i, o] of msg.options.entries()) button(o.id, `${i + 1}. ${o.text}`, false)
    } else if (msg.next !== undefined && msg.next !== '') {
      button('__go', t('coop.continue'), true)
    }
    // конец беседы без продолжения — только закрыть; выход — из любой реплики
    // и с доски (баг-репорт 2026-12-19: «как из него выйти?»)
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'coop-opt ghost'
    close.textContent = t('coop.closeEsc')
    close.addEventListener('click', () => this.closeDialog())
    opts.append(close)
  }

  /** Доска пятнашек: клик по тайлу рядом с пустой клеткой — ход. */
  onPuzzle(msg: PuzzleMsg): void {
    this.size = msg.size
    this.tiles = [...msg.tiles]
    this.moves = msg.moves
    if (!this.dialogOpen()) {
      // состояние пришло без открытого диалога (вошедшему позже) — молча
      this.renderBoard()
      return
    }
    must('coopPuzzle').classList.remove('hidden')
    this.renderBoard()
  }

  /** Размер доски из последнего кадра puzzle (§18.12). */
  private size = PUZZLE_SIZE

  /** Выход из беседы — всегда: и из реплики, и с доски ( Esc или кнопка). */
  private closeDialog(): void {
    this.deps.send({ t: 'dlg', close: 1 })
    must('coopDlg').classList.add('hidden')
    must('coopPuzzle').classList.add('hidden')
    this.setModal(false)
  }

  private referenceDrawn = false

  /** Эталон слева от доски: портрет целиком (что должно получиться). */
  private drawReference(): void {
    if (this.referenceDrawn) return
    this.referenceDrawn = true
    const cv = must<HTMLCanvasElement>('coopPortrait')
    const ctx = cv.getContext('2d')
    if (ctx === null) return
    const n = this.size
    const size = cv.width / n
    ctx.fillStyle = PORTRAIT_COLORS['.'] ?? '#000'
    ctx.fillRect(0, 0, cv.width, cv.height)
    for (let tile = 1; tile < n * n; tile++) {
      ctx.save()
      ctx.translate(((tile - 1) % n) * size, Math.floor((tile - 1) / n) * size)
      drawPortraitTile(ctx, tile, size, n)
      ctx.restore()
    }
  }

  private renderBoard(): void {
    const board = this.boardEl
    const n = this.size
    if (board === null || this.tiles.length !== n * n) return
    this.drawReference()
    board.style.setProperty('--n', String(n)) // сетка CSS — по размеру кадра
    board.replaceChildren()
    const blank = this.tiles.indexOf(0)
    for (let i = 0; i < this.tiles.length; i++) {
      const tile = this.tiles[i]
      const cell = document.createElement('div')
      cell.className = 'coop-cell'
      if (tile === 0) {
        cell.classList.add('blank')
      } else {
        const cv = document.createElement('canvas')
        cv.width = 60
        cv.height = 60
        cv.className = 'coop-tile'
        const ctx = cv.getContext('2d')
        if (ctx !== null) drawPortraitTile(ctx, tile, 60, n)
        if (puzzleCanMove(i, blank, n)) cell.classList.add('can')
        cell.append(cv)
        cell.addEventListener('click', () => this.deps.send({ t: 'puzzle', move: i }))
      }
      board.append(cell)
    }
    const moves = must('coopMoves')
    moves.textContent = t('coop.moves', { n: this.moves })
  }

  /** Событие режима (§18.10): тост; floor приносит имя и цель этажа. */
  handleEvent(ev: CoopEvMsg): void {
    switch (ev.ev) {
      case 'floor':
        // тост «ЭТАЖ N · ИМЯ» убран 2026-12-26 (owner: дублирует заголовок
        // полосы HUD, а на телефоне стоял плашкой по центру экрана)
        if (ev.story !== undefined) this.toast(ev.story, 14000) // реплика копии №7 по радио
        this.setObjective(ev.obj ?? '')
        break
      case 'exit':
        this.toast(ev.label !== undefined ? t('coop.gateOpened', { label: ev.label }) : t('coop.doorOpened'), 5000)
        break
      case 'wave':
        // тост «ВОЛНА n · ДРОИДОВ: m» убран 2026-12-26 (owner: дублирует
        // полосу HUD, а на телефоне лежал плашкой внизу по центру): полоса
        // и так показывает волну и дроидов — она мигнёт
        this.flashStrip()
        break
      case 'emp':
        this.toast(t('coop.empPulse', { hit: ev.hit ?? '' }), 4500)
        break
      case 'secret':
        // код найден (носитель, реле, рубильник) — крупная плашка, дольше
        this.toast(ev.text ?? t('coop.secret'), 20000, ev.code !== undefined)
        break
      case 'relay':
        this.toast(t('coop.relayDestroyed'), 5000)
        break
      case 'pit':
        this.toast(t('coop.abyssDrop'), 4000)
        break
      case 'rootkit':
        this.toast(t('coop.droidReprogrammed'), 5000)
        break
      case 'trap':
        // §18.8: телеграф ловушки (warn) и подсказка «расстреляно» (hit/dead)
        // §18.8: надпись — только о ловушке рядом (событие приходит обо всех)
        const near = ev.id === undefined || (this.trapNear?.(String(ev.id)) ?? true)
        if (ev.st === 'warn' && near) this.toast(t('coop.trapArmed'), 3000)
        else if (ev.st === 'hit') this.toast(t('coop.trapDamaged'), 2500)
        break
      case 'alarm':
        this.toast(t('coop.alarm', { floor: ev.floor ?? '' }), 4500)
        break
      case 'power':
        if (ev.on === true) this.toast(t('coop.shaftPower'), 4000)
        break
      case 'drain':
        if (ev.on === true) this.toast(t('coop.drainOpened'), 4000)
        break
      case 'ai':
        this.toast(ev.text ?? t('coop.firebirdActs'), 5000)
        break
      case 'emptrap':
        this.toast(t('coop.empTrapHit', { hit: ev.hit ?? 0 }), 4500)
        break
      case 'heist': {
        // §18.11 кибер-хайст: обе дороги и погоня
        const text = HEIST_TOAST[ev.st ?? '']
        if (text !== undefined) this.toast(text, 6000)
        break
      }
      default:
        break
    }
  }

  /** Кооп-HUD (§18.10): этаж и имя, дроиды на этаже, волна, счёт. */
  setSnap(c: CoopSnap, floorName: string): void {
    const set = (id: string, text: string): void => {
      must(id).textContent = text
    }
    // тач: одна строка без длинных слов — «0 · ВХОД · В:2 · Д:2 · 2/0 · цель»
    // (owner 2026-12-26: «… — хрень, 20% экрана не видно»)
    const touch = this.compact()
    set('coopFloor', touch ? `${c.label} · ${floorName}` : t('coop.hudFloor', { label: c.label, name: floorName.toUpperCase() }))
    set('coopLeft', c.left > 0 ? t(touch ? 'coop.hudDroidsShort' : 'coop.hudDroids', { n: c.left }) : '')
    // «ВОЛНА: 2/3» — видно, что волны на этаже кончаются (§18.7, ред. 2026-12-31);
    // у ядра total = 0 — без конца
    set('coopWave', c.wave > 0 ? t(touch ? 'coop.hudWaveShort' : 'coop.hudWave', { n: c.total > 0 ? `${c.wave}/${c.total}` : String(c.wave) }) : '')
    set('coopScore', t(touch ? 'coop.hudScoreShort' : 'coop.hudScore', { kills: c.kills, losses: c.losses }))
    set('coopCodes', knownCodes(c.codes))
  }

  /** Цель этажа — строка под именем (из события floor). */
  setObjective(text: string): void {
    this.objFull = text
    this.renderObjective()
  }

  private objFull = ''
  private objShort = true

  /** На таче в строке — суть цели: всё до первого «:», « — » или «,»
   *  («Спуск на −1», «Заберите веса…») — куда именно ведёт, показывает
   *  3D-указатель цели с дистанцией. Полный текст — по тапу. Обрезки
   *  многоточием нет нигде: не влезает — переносится. */
  private renderObjective(): void {
    const touch = this.compact()
    let text = this.objFull
    if (touch && this.objShort) {
      const cuts = [':', ' — ', ','].map((sep) => this.objFull.indexOf(sep)).filter((i) => i > 0)
      if (cuts.length > 0) text = this.objFull.slice(0, Math.min(...cuts))
    }
    must('coopObj').textContent = text
  }

  /** Указатель цели этажа (§18.10): треугольник + подпись с дистанцией.
   *  Позицию/поворот считает main.ts (проекция камеры); null — скрыть. */
  setGoal(ind: { left: number; top: number; deg: number; text: string } | null): void {
    const el = document.getElementById('coopGoal')
    if (el === null) return
    if (ind === null || this.modal) {
      el.classList.add('hidden')
      return
    }
    el.classList.remove('hidden')
    el.style.left = `${ind.left}px`
    el.style.top = `${ind.top}px`
    const tri = document.getElementById('coopGoalTri')
    if (tri !== null) tri.style.transform = `rotate(${ind.deg}deg)`
    const lab = document.getElementById('coopGoalLab')
    if (lab !== null) lab.textContent = ind.text
  }

  /** Полоса коопа (ред. 2026-12-26, owner: панель на телефоне закрывала
   *  40% экрана): этаж/волна/дроиды/счёт одной строкой, цель этажа — одна
   *  строка с обрезкой, коды — своей строкой. Тап по полосе разворачивает
   *  полный текст цели, повторный тап сворачивает. */
  private stripOpen = false

  /** Компактный вид полосы (одна строка, короткие подписи, цель до «:»):
   *  тач ИЛИ узкое окно — десктопный Chrome в мобильной эмуляции не
   *  определяется как тач, но место занимает то же (owner 2026-12-26). */
  private compact(): boolean {
    return IS_TOUCH || window.matchMedia('(max-width: 900px)').matches
  }

  /** Короткая вспышка полосы: состояние в ней изменилось (волна). */
  private flashStrip(): void {
    const bar = must('coopBar')
    bar.classList.remove('flash')
    void bar.offsetWidth // перезапуск анимации
    bar.classList.add('flash')
  }

  private toggleStrip(): void {
    this.stripOpen = !this.stripOpen
    this.objShort = !this.stripOpen
    must('coopBar').classList.toggle('open', this.stripOpen)
    this.renderObjective()
  }

  /** Панель коопа видна только в комнате «СПУСКА» после join. */
  setVisible(on: boolean): void {
    const bar = must('coopBar')
    bar.classList.toggle('hidden', !on)
    bar.classList.toggle('compact', this.compact())
    this.placeStrip()
  }

  /** Полоса — вплотную под табло счёта (без воздушной подушки, owner
   *  2026-12-26: «пустое место под табличкой»): top считается по фактическому
   *  нижнему краю #topbar, а не константой. */
  private placeStrip(): void {
    const bar = must('coopBar')
    const top = document.getElementById('topbar')
    if (bar.classList.contains('hidden') || top === null) return
    bar.style.top = `${Math.round(top.getBoundingClientRect().bottom + 3)}px` // зазор 3px (owner 2026-12-26)
  }

  /** Смерть/джек-ин/конец матча/обрыв: закрыть всё модальное. */
  closeAll(): void {
    must('coopIntro').classList.add('hidden')
    must('coopDlg').classList.add('hidden')
    must('coopPuzzle').classList.add('hidden')
    this.setModal(false)
  }

  private toast(text: string, ms: number, code = false): void {
    const box = must('coopToasts')
    const t = document.createElement('div')
    t.className = code ? 'coop-toast code' : 'coop-toast'
    t.textContent = text
    box.append(t)
    while (box.children.length > 4) box.firstElementChild?.remove()
    window.setTimeout(() => t.remove(), ms)
  }
}

/** §18.6: строка известных команде кодов шлюзов («КОД −1: 4271 · КОД −2: …»).
 *  Группа floorK — шлюзы на этаже −K (носитель на этаже выше даёт код
 *  шлюза вниз); exit0 — код выхода с 0-го этажа (клавиатуры юга и севера
 *  изнутри); код лифта (shaft) не входит — он в HUD с «?» по разрядам. */
export function knownCodes(codes: Record<string, string>): string {
  const out: string[] = []
  const groups = Object.keys(codes)
    .filter((g) => /^floor\d+$/.test(g))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
  for (const g of groups) {
    out.push(t('coop.hudCode', { label: `−${g.slice(5)}`, code: codes[g] ?? '' }))
  }
  if (codes.exit0) out.push(t('coop.hudExitCode', { code: codes.exit0 }))
  return out.join('  ·  ')
}
