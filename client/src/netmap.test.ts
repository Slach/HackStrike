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
