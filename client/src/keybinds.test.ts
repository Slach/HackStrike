// Юнит-тесты переназначения клавиш (ГДД §15.53): дефолт WASD/Space/C/V/`,
// обмен при конфликте, отказ Esc/F5, битое хранилище → дефолт. Прогон: npm test.

import { beforeEach, describe, expect, it } from 'vitest'
import { BIND_ACTIONS, DEFAULT_BINDS, bindLabel, binds, keyLabel, reloadBinds, resetBinds, setBind } from './keybinds'
import { Controls } from './controls'

describe('keybinds (§15.53)', () => {
  beforeEach(() => {
    localStorage.clear()
    resetBinds()
  })

  it('дефолт — WASD, Space, C, V, `; все действия уникальны', () => {
    expect(binds()).toEqual(DEFAULT_BINDS)
    expect(new Set(Object.values(binds())).size).toBe(BIND_ACTIONS.length)
  })

  it('назначение переживает чтение, конфликт — обмен', () => {
    expect(setBind('fwd', 'KeyI')).toBe(true)
    expect(binds().fwd).toBe('KeyI')
    setBind('interact', 'KeyI') // KeyI занята «вперёд» — меняем местами
    expect(binds().interact).toBe('KeyI')
    expect(binds().fwd).toBe('Space')
    expect(JSON.parse(localStorage.getItem('hs.keys') ?? '{}')).toEqual(binds())
  })

  it('Esc и F5 не назначаются', () => {
    expect(setBind('fwd', 'Escape')).toBe(false)
    expect(setBind('fwd', 'F5')).toBe(false)
    expect(binds().fwd).toBe('KeyW')
  })

  it('битое или неполное хранилище — дефолт', () => {
    localStorage.setItem('hs.keys', '{"fwd":"KeyI"}') // не все действия
    expect(loadBindsAgain()).toEqual(DEFAULT_BINDS)
    localStorage.setItem('hs.keys', 'not json')
    expect(loadBindsAgain()).toEqual(DEFAULT_BINDS)
    localStorage.setItem('hs.keys', JSON.stringify({ ...DEFAULT_BINDS, back: 'KeyW' })) // дубль
    expect(loadBindsAgain()).toEqual(DEFAULT_BINDS)
  })

  it('подписи клавиш', () => {
    expect(keyLabel('KeyW')).toBe('W')
    expect(keyLabel('Space')).toBe('SPACE')
    expect(keyLabel('Backquote')).toBe('`')
    expect(keyLabel('ArrowUp')).toBe('↑')
    setBind('interact', 'KeyE')
    expect(bindLabel('interact')).toBe('E')
  })

  it('Controls читает переназначенные клавиши', () => {
    const ctl = new Controls(document.createElement('canvas'))
    setBind('fwd', 'KeyI')
    setBind('interact', 'KeyE')
    ctl.setBinds(binds())
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyI' }))
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE' }))
    expect(ctl.keys.w).toBe(1)
    expect(ctl.keys.interact).toBe(1)
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyI' }))
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyE' }))
    expect(ctl.keys.w).toBe(0)
    expect(ctl.keys.interact).toBe(0)
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' })) // прежняя — больше не движение
    expect(ctl.keys.w).toBe(0)
    ctl.dispose()
  })
})

// Модуль держит binds в памяти — перечитываем хранилище, чтобы проверить load.
function loadBindsAgain(): unknown {
  reloadBinds()
  return binds()
}
