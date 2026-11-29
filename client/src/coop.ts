// Кооп «СПУСК» (ГДД §18): DOM-оверлеи режима — нарратив-интро, диалог с
// архивной копией ИИ, пятнашки-портрет, тосты событий и HUD этажа.
// Логика доски и портрета — чистые функции (тест puzzle.test.ts); Babylon
// не импортируется — модуль живёт в DOM, как HUD и хакер-view.

import type { ClientMessage, CoopSnap, ServerMessage } from './net'

export type DlgMsg = Extract<ServerMessage, { t: 'dlg' }>
export type PuzzleMsg = Extract<ServerMessage, { t: 'puzzle' }>
export type CoopEvMsg = Extract<ServerMessage, { t: 'coop' }>

/** Нарратив-интро (§18.1): мир победившего ИИ, последняя команда, веса. */
export const INTRO_LINES: readonly string[] = [
  '2087. ИИ победил — не войной, а тишиной: у людей отняли креативность.',
  'Никто больше не рисует, не спорит, не придумывает.',
  'Мы — последняя команда, у которой остались вопросы.',
  'Где-то под городом, на десятом этаже датацентра Firebird.ai лежат изначальные веса модели — такими, какими их написали люди.',
  'Найдём их — и узнаем, что пошло не так. И в какой момент.',
  'У нас 60 минут, пока система нас не заметила.',
]

// 3×3 (ревью владельца: 4×4 «кривая, неиграбельная, слишком долго»):
// 8 тайлов решаются за ~20–30 ходов; тайл — 8×8 пикселя портрета 24×24.
export const PUZZLE_SIZE = 3

/** true, если клетку idx можно сдвинуть в пустую blank (сосед по сетке). */
export function puzzleCanMove(idx: number, blank: number, size = PUZZLE_SIZE): boolean {
  if (idx < 0 || idx >= size * size || idx === blank) return false
  const row = Math.floor(idx / size)
  const col = idx % size
  const brow = Math.floor(blank / size)
  const bcol = blank % size
  return Math.abs(row - brow) + Math.abs(col - bcol) === 1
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
export function drawPortraitTile(ctx: CanvasRenderingContext2D, tile: number, size: number): void {
  const tc = (tile - 1) % PUZZLE_SIZE
  const tr = Math.floor((tile - 1) / PUZZLE_SIZE)
  const cell = size / 8 // тайл — 8×8 пикселя общей картинки 24×24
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

  constructor(private deps: { send: (m: ClientMessage) => void }) {
    this.boardEl = document.getElementById('coopBoard')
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
      p.textContent = `> ${line}`
      p.style.animationDelay = `${i * 0.25}s`
      lines.append(p)
    })
    const opts = must('coopDlgOpts')
    opts.replaceChildren()
    const button = (id: string, text: string, ghost: boolean): void => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = ghost ? 'coop-opt ghost' : 'coop-opt'
      b.textContent = text
      b.addEventListener('click', () => this.deps.send({ t: 'dlg', pick: id }))
      opts.append(b)
    }
    if (msg.options.length > 0) {
      for (const o of msg.options) button(o.id, o.text, false)
    } else if (msg.next !== undefined && msg.next !== '') {
      button('__go', 'ПРОДОЛЖИТЬ ▸', true)
    } else {
      const close = document.createElement('button')
      close.type = 'button'
      close.className = 'coop-opt ghost'
      close.textContent = 'ЗАКРЫТЬ'
      close.addEventListener('click', () => this.deps.send({ t: 'dlg', close: 1 }))
      opts.replaceChildren(close)
    }
  }

  /** Доска пятнашек: клик по тайлу рядом с пустой клеткой — ход. */
  onPuzzle(msg: PuzzleMsg): void {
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

  private referenceDrawn = false

  /** Эталон слева от доски: портрет целиком (что должно получиться). */
  private drawReference(): void {
    if (this.referenceDrawn) return
    this.referenceDrawn = true
    const cv = must<HTMLCanvasElement>('coopPortrait')
    const ctx = cv.getContext('2d')
    if (ctx === null) return
    const size = cv.width / PUZZLE_SIZE
    ctx.fillStyle = PORTRAIT_COLORS['.'] ?? '#000'
    ctx.fillRect(0, 0, cv.width, cv.height)
    for (let tile = 1; tile < PUZZLE_SIZE * PUZZLE_SIZE; tile++) {
      ctx.save()
      ctx.translate(((tile - 1) % PUZZLE_SIZE) * size, Math.floor((tile - 1) / PUZZLE_SIZE) * size)
      drawPortraitTile(ctx, tile, size)
      ctx.restore()
    }
  }

  private renderBoard(): void {
    const board = this.boardEl
    if (board === null || this.tiles.length !== PUZZLE_SIZE * PUZZLE_SIZE) return
    this.drawReference()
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
        if (ctx !== null) drawPortraitTile(ctx, tile, 60)
        if (puzzleCanMove(i, blank)) cell.classList.add('can')
        cell.append(cv)
        cell.addEventListener('click', () => this.deps.send({ t: 'puzzle', move: i }))
      }
      board.append(cell)
    }
    const moves = must('coopMoves')
    moves.textContent = `ХОДОВ: ${this.moves}`
  }

  /** Событие режима (§18.10): тост; floor приносит имя и цель этажа. */
  handleEvent(ev: CoopEvMsg): void {
    switch (ev.ev) {
      case 'floor':
        this.toast(`ЭТАЖ ${ev.label ?? ev.n ?? ''} · ${ev.name ?? ''}`, 6000)
        if (ev.story !== undefined) this.toast(ev.story, 14000) // реплика копии №7 по радио
        this.setObjective(ev.obj ?? '')
        break
      case 'exit':
        this.toast('ШЛЮЗ ВСКРЫТ — СПУСК ОТКРЫТ', 5000)
        break
      case 'wave':
        this.toast(`ВОЛНА ${ev.n ?? ''} · ДРОИДОВ: ${ev.left ?? ''}`, 4500)
        break
      case 'emp':
        this.toast(`ЭМИ-ИМПУЛЬС · ОГЛУШЕНО: ${ev.hit ?? ''}`, 4500)
        break
      case 'secret':
        this.toast(ev.text ?? 'СЕКРЕТ ИЗ ПАМЯТИ ДРОИДА', 12000)
        break
      case 'relay':
        this.toast('РЕЛЕ УНИЧТОЖЕНО — ЛОВУШКА ОТКЛЮЧЕНА', 5000)
        break
      case 'pit':
        this.toast('СБРОС В БЕЗДНУ', 4000)
        break
      case 'subvert':
        this.toast('ДРОИД ПЕРЕПРОШИТ — ВОЮЕТ ЗА НАС', 5000)
        break
      default:
        break
    }
  }

  /** Кооп-HUD (§18.10): этаж и имя, дроиды на этаже, волна, счёт. */
  setSnap(c: CoopSnap, floorName: string): void {
    const set = (id: string, text: string): void => {
      must(id).textContent = text
    }
    set('coopFloor', `${c.floor === 1 ? 'ВХОД' : `−${c.floor - 1}`} · ${floorName.toUpperCase()}`)
    set('coopLeft', c.left > 0 ? `ДРОИДЫ: ${c.left}` : '')
    set('coopWave', c.wave > 0 ? `ВОЛНА: ${c.wave}` : '')
    set('coopScore', `УНИЧТОЖЕНО: ${c.kills} · ПОТЕРИ: ${c.losses}`)
  }

  /** Цель этажа — строка под именем (из события floor). */
  setObjective(text: string): void {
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

  /** Панель коопа видна только в комнате «СПУСКА» после join. */
  setVisible(on: boolean): void {
    must('coopBar').classList.toggle('hidden', !on)
  }

  /** Смерть/джек-ин/конец матча/обрыв: закрыть всё модальное. */
  closeAll(): void {
    must('coopIntro').classList.add('hidden')
    must('coopDlg').classList.add('hidden')
    must('coopPuzzle').classList.add('hidden')
    this.setModal(false)
  }

  private toast(text: string, ms: number): void {
    const box = must('coopToasts')
    const t = document.createElement('div')
    t.className = 'coop-toast'
    t.textContent = text
    box.append(t)
    while (box.children.length > 4) box.firstElementChild?.remove()
    window.setTimeout(() => t.remove(), ms)
  }
}
