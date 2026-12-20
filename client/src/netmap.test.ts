// Неткарта: ортогональные трассы связей (ревью владельца — «должны идти
// ортогонально, а то мешанина»). orthoPathD — чистая функция, DOM не нужен.
import { describe, expect, it } from 'vitest'
import { orthoPathD } from './hackview'

describe('orthoPathD', () => {
  it('emits a straight segment when x or y matches', () => {
    expect(orthoPathD({ x: 10, y: 20 }, { x: 10, y: 80 })).toBe('M 10 20 L 10 80')
    expect(orthoPathD({ x: 10, y: 20 }, { x: 90, y: 20 })).toBe('M 10 20 L 90 20')
  })

  it('emits a vertical-horizontal-vertical stair for diagonals', () => {
    const d = orthoPathD({ x: 10, y: 20 }, { x: 90, y: 60 })
    expect(d).toBe('M 10 20 L 10 40 L 90 40 L 90 60')
    // ни один сегмент не диагонален
    // точки d-строки: пары (x, y); каждый сегмент — соседние точки
    const nums = d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? []
    for (let i = 0; i + 3 < nums.length; i += 2) {
      const [x0, y0, x1, y1] = [nums[i], nums[i + 1], nums[i + 2], nums[i + 3]]
      if (x0 !== x1 && y0 !== y1) throw new Error(`diagonal segment: ${x0},${y0} -> ${x1},${y1}`)
    }
  })

  it('rounds vertices to integers (crisp dashes on 1x/2x DPR)', () => {
    expect(orthoPathD({ x: 10.4, y: 20.6 }, { x: 90.6, y: 61.4 })).toBe('M 10 21 L 10 41 L 91 41 L 91 61')
  })

  it('is symmetric: reversing the endpoints yields the mirrored stair', () => {
    expect(orthoPathD({ x: 90, y: 60 }, { x: 10, y: 20 })).toBe('M 90 60 L 90 40 L 10 40 L 10 20')
  })
})

// Подписи узлов неткарты: выбор слота без наездов (плейтест owner 2026-12-19).
import { nmOverlap, nmPlaceLabel, NM_SLOT_BELOW } from './hackview'

describe('nmPlaceLabel', () => {
  const bounds = { x0: 0, y0: 0, x1: 400, y1: 200 }
  const box = (cx: number, cy: number) => ({ x0: cx - 14, x1: cx + 14, y0: cy - 14, y1: cy + 14 })

  it('в пустоте — подпись под узлом', () => {
    expect(nmPlaceLabel(200, 100, 50, 11, [box(200, 100)], bounds).slot).toBe(NM_SLOT_BELOW)
  })

  it('сосед снизу — подпись уходит вбок', () => {
    const r = nmPlaceLabel(200, 100, 50, 11, [box(200, 100), box(200, 131)], bounds)
    expect(r.slot).not.toBe(NM_SLOT_BELOW)
    expect(nmOverlap(r.rect, box(200, 131))).toBe(0)
    expect(r.rect.x0).toBeGreaterThanOrEqual(214)
  })

  it('нижний край полосы — не под узлом', () => {
    const r = nmPlaceLabel(200, 180, 50, 11, [box(200, 180)], bounds)
    expect(r.slot).not.toBe(NM_SLOT_BELOW)
    expect(r.rect.y1).toBeLessThanOrEqual(bounds.y1)
    expect(r.rect.y0).toBeGreaterThanOrEqual(bounds.y0)
  })

  it('пересечение площадей', () => {
    expect(nmOverlap({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 5, y0: 5, x1: 15, y1: 15 })).toBe(25)
    expect(nmOverlap({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 11, y0: 0, x1: 15, y1: 10 })).toBe(0)
  })
})

// Парсер scan/snap обязан пропускать ловушки-контроллеры (§18.8): раньше
// PROP_KINDS не содержал их типов и parseProp выбрасывал устройство с
// kind=null — ловушки не доходили ни до неткарты, ни до мира (баг owner
// 2026-12-20 «просканировал sw-1 — ловушек нет»).
import { parseServerMessage } from './net'

describe('parseServerMessage: trap devices', () => {
  it('crusher/trapdoor/mine/laser доходят как устройства', () => {
    const msg = parseServerMessage({
      t: 'scan',
      devices: [
        { id: 'cr-1a', kind: 'crusher', x: 36.5, y: -3, z: 52, owner: null, links: ['sw-1'] },
        { id: 'td-1a', kind: 'trapdoor', x: 56, y: -6, z: 52, owner: null, links: ['sw-1'] },
        { id: 'mn-1a', kind: 'mine', x: 46, y: -5.9, z: 61, owner: null, links: ['sw-1'] },
        { id: 'ls-5g', kind: 'laser', x: 63, y: -29.1, z: 31.8, owner: null, links: ['sw-5'] },
      ],
    })
    expect(msg !== null).toBe(true)
    if (msg !== null && msg.t === 'scan') expect(msg.devices.map((d) => d.id)).toEqual(['cr-1a', 'td-1a', 'mn-1a', 'ls-5g'])
  })

  it('snap.props с фазой ловушки парсится (st доходит)', () => {
    const msg = parseServerMessage({
      t: 'snap',
      players: [],
      scores: [0, 0],
      props: [{ id: 'cr-1a', kind: 'crusher', st: 'warn', x: 1, y: 0, z: 1 }],
    } as never)
    expect(msg !== null).toBe(true)
    if (msg !== null && msg.t === 'snap') expect(msg.props[0].st).toBe('warn')
  })
})
