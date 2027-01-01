// Кооп «СПУСК» (ГДД §18.9): чистая логика пятнашек-портрета и разбор
// сообщений режима. DOM-оболочка не тестируется — как в palette.test.ts.
import { afterEach, describe, expect, it } from 'vitest'
import { parseServerMessage } from './net'
import {
  dlgHotkeyPick,
  knownCodes,
  type AABB,
  INTRO_LINES,
  relayRayT,
  PORTRAIT_COLORS,
  PUZZLE_SIZE,
  drawPortraitTile,
  puzzleCanMove,
  puzzleIsSolved,
  portraitPixel, HEIST_TOAST, relayExposed } from './coop'

describe('puzzle rules', () => {
  it('only orthogonal neighbours of the blank can move', () => {
    const blank = 4 // центр доски 3×3: соседи со всех четырёх сторон
    expect(puzzleCanMove(1, blank)).toBe(true) // сверху
    expect(puzzleCanMove(7, blank)).toBe(true) // снизу
    expect(puzzleCanMove(3, blank)).toBe(true) // слева
    expect(puzzleCanMove(5, blank)).toBe(true) // справа
    expect(puzzleCanMove(0, blank)).toBe(false) // диагональ
    expect(puzzleCanMove(blank, blank)).toBe(false)
    expect(puzzleCanMove(-1, blank)).toBe(false)
    expect(puzzleCanMove(9, blank)).toBe(false)
  })

  it('does not skip over cells (no wrap, no long jumps)', () => {
    expect(puzzleCanMove(2, 0)).toBe(false) // через клетку 1 по строке
    expect(puzzleCanMove(6, 0)).toBe(false) // через клетку 3 по столбцу
  })

  it('detects the solved board only in order', () => {
    const solved = Array.from({ length: PUZZLE_SIZE * PUZZLE_SIZE }, (_, i) => (i + 1) % (PUZZLE_SIZE * PUZZLE_SIZE))
    expect(puzzleIsSolved(solved)).toBe(true)
    const swapped = [...solved]
    ;[swapped[0], swapped[1]] = [swapped[1], swapped[0]]
    expect(puzzleIsSolved(swapped)).toBe(false)
    expect(puzzleIsSolved([1, 2, 3])).toBe(false)
  })
})

describe('portrait', () => {
  it('is a deterministic 24×24 picture with face, glasses and background', () => {
    const colors = new Set<string>()
    for (let y = 0; y < 24; y++) {
      for (let x = 0; x < 24; x++) colors.add(portraitPixel(x, y))
    }
    expect(colors.has('.')).toBe(true) // фон
    expect(colors.has('h')).toBe(true) // волосы
    expect(colors.has('f')).toBe(true) // кожа
    expect(colors.has('g')).toBe(true) // оправа очков
    expect(colors.has('e')).toBe(true) // глаза
    expect(colors.has('c')).toBe(true) // плечи
    expect(portraitPixel(0, 0)).toBe('.')
    expect(portraitPixel(9, 10)).toBe('e') // зрачок
    expect(portraitPixel(12, 17)).toBe('m') // рот
  })

  it('paints every tile as a full 8×8 block using only palette colours', () => {
    // jsdom без пакета canvas не даёт настоящий 2d-контекст — фейковый
    // контекст фиксирует вызовы заливки.
    const fills: string[] = []
    const rects: number[][] = []
    const ctx = {
      set fillStyle(c: string) {
        fills.push(c)
      },
      fillRect: (...args: number[]) => {
        rects.push(args)
      },
    } as unknown as CanvasRenderingContext2D
    const tiles = PUZZLE_SIZE * PUZZLE_SIZE - 1
    for (let tile = 1; tile <= tiles; tile++) drawPortraitTile(ctx, tile, 60)
    expect(rects).toHaveLength(tiles * 64)
    expect(new Set(fills).size).toBeGreaterThan(1) // портрет многоцветный
    expect(fills.every((c) => Object.values(PORTRAIT_COLORS).includes(c))).toBe(true)
    // клетки 7.5×7.5 (60/8) без промежутков
    expect(
      rects.every(([x, y, w, h]) => Math.abs((x / 7.5) % 1) < 1e-9 && Math.abs((y / 7.5) % 1) < 1e-9 && w >= 7.5 && h >= 7.5),
    ).toBe(true)
  })
})

describe('coop protocol frames', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('parses the coop slice of a snapshot and droid fields of players', () => {
    const msg = parseServerMessage({
      t: 'snap',
      tick: 1,
      now: 2,
      scores: [3, 1],
      timeLeft: 100,
      players: [{ id: 7, name: 'a', team: 0, cls: 'hacker', hp: 100, alive: true, droid: 'tank', stun: true, ally: true }],
      props: [{ id: 'r2a', kind: 'relay', hp: 40, dead: false }, { id: 'emp2', kind: 'emp', cd: 12 }, { id: 'br5', kind: 'bridge', y: 20.9 }],
      coop: { floor: -5, label: '−5', wave: 2, left: 3, exit: false, keyKnown: true, kills: 3, losses: 1, codes: { floor6: '4821' }, shaft: '47????' },
    })
    expect(msg !== null && msg.t === 'snap').toBe(true)
    if (msg === null || msg.t !== 'snap') return
    expect(msg.coop?.floor).toBe(-5)
    expect(msg.coop?.label).toBe('−5')
    expect(msg.coop?.codes).toEqual({ floor6: '4821' })
    expect(msg.players[0]?.droid).toBe('tank')
    expect(msg.players[0]?.stun).toBe(true)
    expect(msg.players[0]?.ally).toBe(true)
    // §18.6: носитель пропуска и механизм этажа — в срезе
    const pass = parseServerMessage({
      t: 'snap', tick: 1, now: 2, scores: [0, 0], timeLeft: 1,
      players: [{ id: 9, name: 'd', team: 1, cls: 'heavy', hp: 100, alive: true, droid: 'guard', pass: true }],
      coop: { floor: 1, label: '1', wave: 1, keyKnown: false, gate: 'pass' },
    })
    expect(pass !== null && pass.t === 'snap' && pass.players[0]?.pass).toBe(true)
    expect(pass !== null && pass.t === 'snap' && pass.coop?.gate).toBe('pass')
    // dead присутствует только у разбитого реле (парсер хранит поля лишь когда они есть)
    expect(msg.props.map((p) => [p.kind, p.cd ?? null, p.dead ?? null])).toEqual([['relay', null, null], ['emp', 12, null], ['bridge', null, null]])
  })

  it('drops a snapshot coop slice without a numeric floor but keeps the snapshot', () => {
    const msg = parseServerMessage({ t: 'snap', tick: 1, scores: [0, 0], timeLeft: 1, players: [], coop: { wave: 1 } })
    expect(msg !== null && msg.t === 'snap' && msg.coop === undefined).toBe(true)
  })

  it('parses the heist slice: only ready lights the zone, not w (§18.12)', () => {
    const snap = (heist: unknown) =>
      parseServerMessage({ t: 'snap', tick: 1, scores: [0, 0], timeLeft: 1, players: [], coop: { floor: 0, heist } })
    // старт матча: хайст есть (w), эвакуация невозможна; старый сервер без ready — тоже «холодная»
    const cold = snap({ w: true, ch: 0, mine: false, chase: false })
    expect(cold !== null && cold.t === 'snap' && cold.coop?.heist).toEqual({ w: true, ready: false, ch: 0, mine: false, chase: false })
    const hot = snap({ w: true, ready: true, ch: 0.5, mine: true, chase: true })
    expect(hot !== null && hot.t === 'snap' && hot.coop?.heist).toEqual({ w: true, ready: true, ch: 0.5, mine: true, chase: true })
  })

  it('parses events, dialogue nodes and the board; rejects garbage', () => {
    const ev = parseServerMessage({ t: 'coop', ev: 'secret', text: 'КОД ШЛЮЗА B3: 3312', code: '3312', floor: 3 })
    expect(ev).toEqual({ t: 'coop', ev: 'secret', text: 'КОД ШЛЮЗА B3: 3312', code: '3312', floor: 3 })
    expect(parseServerMessage({ t: 'coop', ev: '' })).toBeNull()
    // §18.8: id ловушки — строка, до ревизии парсер терял его (числовой)
    const trap = parseServerMessage({ t: 'coop', ev: 'trap', id: 'zp-2a', st: 'warn', kind: 'zap' })
    expect(trap).toEqual({ t: 'coop', ev: 'trap', id: 'zp-2a', st: 'warn' })
    const dlg = parseServerMessage({ t: 'dlg', node: 'n0', lines: ['a', 3, 'b'], options: [{ id: 'a1', text: 'x' }, { id: 4 }], next: 'puzzle' })
    expect(dlg).toEqual({ t: 'dlg', node: 'n0', lines: ['a', 'b'], options: [{ id: 'a1', text: 'x' }], next: 'puzzle' })
    // §18.12: размер доски — из кадра (сервер шлёт 3×3; парсер с зашитым 4×4 терял её)
    const tiles = Array.from({ length: 9 }, (_, i) => (i + 1) % 9)
    const pz = parseServerMessage({ t: 'puzzle', size: 3, tiles, solved: true, moves: 0 })
    expect(pz).toEqual({ t: 'puzzle', size: 3, tiles, solved: true, moves: 0 })
    expect(parseServerMessage({ t: 'puzzle', size: 3, tiles: [1, 2, 3], solved: false, moves: 0 })).toBeNull()
    expect(parseServerMessage({ t: 'puzzle', size: 3, tiles: [...tiles.slice(0, 4), 9, ...tiles.slice(5)], solved: false, moves: 0 })).toBeNull()
    const big = Array.from({ length: 16 }, (_, i) => (i + 1) % 16)
    expect(parseServerMessage({ t: 'puzzle', size: 4, tiles: big, solved: false, moves: 2 })).toEqual({ t: 'puzzle', size: 4, tiles: big, solved: false, moves: 2 })
    expect(parseServerMessage({ t: 'puzzle', size: 4, tiles: tiles.map((v, i) => (i === 0 ? 99 : v)), solved: false, moves: 0 })).toBeNull()
  })

  it('marks welcome and code frames of the coop room', () => {
    const w = parseServerMessage({ t: 'welcome', id: 1, team: 0, tick: 1, mode: 'coop' })
    expect(w).toEqual({ t: 'welcome', id: 1, team: 0, tick: 1, diag: false, mode: 'coop' })
    const held = parseServerMessage({ t: 'code', dev: 'pad1', ok: false, held: 1 })
    expect(held).toEqual({ t: 'code', dev: 'pad1', ok: false, held: true })
  })

  it('intro carries the narrative the owner asked for', () => {
    const text = INTRO_LINES.join(' ')
    // В тестовой среде нет подсказки языка (node/jsdom) — дефолт английский.
    expect(text).toContain('creativity')
    expect(text).toContain('last team')
    expect(text).toContain('original weights')
    expect(text).toContain('what went wrong')
    expect(text).toContain('60 minutes')
  })
})

describe('relay aim (§18.5)', () => {
  const box = (min: [number, number, number], max: [number, number, number]): AABB => ({ min, max })
  const boxes = [box([10, 0, 10], [11, 1.2, 11])]

  it('finds a relay straight ahead and reports its distance', () => {
    expect(relayRayT(5, 0.5, 10.5, 1, 0, 0, boxes, 30)).toBeCloseTo(5, 6)
    expect(relayRayT(12, 0.5, 10.5, -1, 0, 0, boxes, 30)).toBeCloseTo(1.0, 2)
  })

  it('misses past maxDist, off-axis and from behind a blocked ray', () => {
    expect(relayRayT(5, 0.5, 10.5, 1, 0, 0, boxes, 3)).toBeNull() // дальше 3 м
    expect(relayRayT(5, 2.5, 10.5, 1, 0, 0, boxes, 30)).toBeNull() // выше ящика
    expect(relayRayT(5, 0.5, 10.5, 0, 0, 1, boxes, 30)).toBeNull() // луч мимо по X
    expect(relayRayT(5, 0.5, 10.5, 0, 1, 0, boxes, 30)).toBeNull() // вертикальный луч
  })

  it('lets fire through the relay’s own collider: only a nearer wall blocks (bug 2026-12-19)', () => {
    expect(relayExposed(2.25, 2.25)).toBe(true) // коллайдер самого реле — не укрытие
    expect(relayExposed(2.25, null)).toBe(true)
    expect(relayExposed(2.25, 2.3)).toBe(true)
    expect(relayExposed(2.25, 2.0)).toBe(false) // стена перед реле
    expect(relayExposed(2.25, 5)).toBe(true) // стена за реле
  })

  it('picks the nearest of several relays', () => {
    const two = [...boxes, box([8, 0, 10], [9, 1.2, 11])]
    expect(relayRayT(5, 0.5, 10.5, 1, 0, 0, two, 30)).toBeCloseTo(3, 6)
  })
})


describe('heist toasts (§18.11)', () => {
  it('covers every heist stage the server sends', () => {
    // стадии из server/coop_heist.go — рассинхрон значит «тихое» событие на HUD
    const stages = ['copied', 'decrypted', 'lost', 'tape_taken', 'tape_dropped', 'tape_lost', 'chase', 'channel', 'broken', 'win']
    for (const st of stages) expect(HEIST_TOAST[st], st).toBeTruthy()
  })
})

describe('knownCodes — строка кодов шлюзов в HUD (§18.6)', () => {
  it('группы floorK → этаж −K, по порядку, без кода лифта', () => {
    expect(knownCodes({ shaft: '123456', floor3: '9012', floor1: '4271' })).toBe(
      'CODE −1: 4271  ·  CODE −3: 9012',
    )
    expect(knownCodes({})).toBe('')
  })

  it('код выхода с 0-го этажа (exit0) — отдельной подписью в конце', () => {
    expect(knownCodes({ floor2: '1111', floor1: '2222', exit0: '4321', shaft: '471111' })).toBe(
      'CODE −1: 2222  ·  CODE −2: 1111  ·  EXIT CODE: 4321'
    )
    expect(knownCodes({ floor1: '2222' })).not.toContain('EXIT')
  })
})

describe('dlgHotkeyPick', () => {
  it('цифры выбирают вариант по номеру', () => {
    expect(dlgHotkeyPick('Digit1', 3)).toBe(0)
    expect(dlgHotkeyPick('Digit3', 3)).toBe(2)
    expect(dlgHotkeyPick('Numpad2', 3)).toBe(1)
  })

  it('за пределами списка, ноль и повтор — ничего', () => {
    expect(dlgHotkeyPick('Digit4', 3)).toBeNull()
    expect(dlgHotkeyPick('Digit0', 3)).toBeNull()
    expect(dlgHotkeyPick('Digit1', 3, true)).toBeNull()
    expect(dlgHotkeyPick('KeyQ', 3)).toBeNull()
  })

  it('Enter — первый вариант (продолжить без вариантов)', () => {
    expect(dlgHotkeyPick('Enter', 2)).toBe(0)
    expect(dlgHotkeyPick('Enter', 0)).toBeNull()
    expect(dlgHotkeyPick('NumpadEnter', 2)).toBe(0)
  })

  it('регрессия 2026-12-20: функция ждёт e.code, не e.key — «1» (key) не вариант', () => {
    expect(dlgHotkeyPick('1', 3)).toBeNull()
    expect(dlgHotkeyPick('Digit1', 3)).toBe(0)
  })
})
