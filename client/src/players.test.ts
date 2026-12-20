import { describe, expect, it } from 'vitest'
import { AI_DEFENDER_ID, AI_DEFENDER_NAME, displayName } from './players'

describe('displayName', () => {
  it('ИИ-защитник — FIREBIRD, даже без меты', () => {
    expect(displayName(AI_DEFENDER_ID, null)).toBe(AI_DEFENDER_NAME)
    expect(displayName(AI_DEFENDER_ID, 'кто-угодно')).toBe(AI_DEFENDER_NAME)
  })

  it('человек — ник из меты, иначе player_N', () => {
    expect(displayName(7, 'Вася')).toBe('Вася')
    expect(displayName(7, null)).toBe('player_7')
  })
})
