// Маршрутизация комнат (ГДД §9.2, §18.1). Баг-репорты владельца 2026-12-05 и
// 2026-12-19: «СПУСК», выбранный на join-экране (без ?mode в ссылке), сажал
// игрока в арену — клиент рисовал карту «Спуска» поверх симуляции арены.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GameSocket, gameMode, type GameSocketHandlers, modeUrl, socketUrl } from './net'

class FakeWS {
  static OPEN = 1
  readyState = 0
  onopen: null | (() => void) = null
  onmessage: null | ((ev: unknown) => void) = null
  onclose: null | (() => void) = null
  closed = false
  constructor(
    public url: string,
    public log: FakeWS[],
  ) {
    log.push(this)
  }
  close(): void {
    this.closed = true
  }
  send(): void {}
}

const handlers = (): GameSocketHandlers & { closed: number } => {
  const h = {
    closed: 0,
    onStats: () => undefined,
    onMessage: () => undefined,
    onClose: () => {
      h.closed++
    },
  }
  return h
}

describe('room routing (§9.2)', () => {
  const startMode = gameMode()
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('builds the socket URL from the selected mode, not from page params', () => {
    expect(socketUrl('coop', 'http://127.0.0.1:9999/?pwahint=1')).toBe('ws://127.0.0.1:9999/ws?mode=coop')
    expect(socketUrl('arena', 'https://hack.example/?mode=coop')).toBe('wss://hack.example/ws')
  })

  it('keeps the chosen mode in the page link and preserves other params', () => {
    expect(modeUrl('coop', 'http://127.0.0.1:9999/?pwahint=1')).toBe('http://127.0.0.1:9999/?pwahint=1&mode=coop')
    expect(modeUrl('arena', 'http://127.0.0.1:9999/?mode=coop')).toBe('http://127.0.0.1:9999/')
  })

  it('setMode before the socket exists only records the mode; connect() uses it', () => {
    const made: FakeWS[] = []
    vi.stubGlobal('WebSocket', class extends FakeWS {
      constructor(url: string) {
        super(url, made)
      }
    })
    const sock = new GameSocket(handlers())
    sock.setMode('coop')
    expect(gameMode()).toBe('coop')
    sock.connect()
    expect(made.map((w) => w.url)).toEqual([expect.stringMatching(/\/ws\?mode=coop$/)])
    sock.setMode(startMode)
  })

  it('setMode on the join screen recreates the socket under the new room — not a disconnect', () => {
    const made: FakeWS[] = []
    vi.stubGlobal('WebSocket', class extends FakeWS {
      constructor(url: string) {
        super(url, made)
      }
    })
    const h = handlers()
    const sock = new GameSocket(h)
    sock.setMode('arena')
    sock.connect()
    sock.setMode('coop') // выбор «СПУСК» на join-экране
    expect(made).toHaveLength(2)
    expect(made[0]?.url).not.toContain('mode=coop')
    expect(made[0]?.closed).toBe(true)
    expect(made[0]?.onclose).toBeNull() // автопереподключение и «обрыв связи» не срабатывают
    expect(made[1]?.url).toMatch(/\/ws\?mode=coop$/)
    expect(gameMode()).toBe('coop') // кооп-гейты клиента смотрят сюда
    sock.setMode('arena') // и обратно на арену
    expect(made).toHaveLength(3)
    expect(made[2]?.url).not.toContain('mode=coop')
    expect(h.closed).toBe(0)
    sock.setMode(startMode)
  })

  it('a pending reconnect after a drop is superseded by setMode — no second socket', () => {
    vi.useFakeTimers()
    try {
      const made: FakeWS[] = []
      vi.stubGlobal('WebSocket', class extends FakeWS {
        constructor(url: string) {
          super(url, made)
        }
      })
      const sock = new GameSocket(handlers())
      sock.setMode('arena')
      sock.connect()
      made[0]?.onclose?.() // обрыв связи на join-экране: реконнект отложен на 500 мс
      vi.advanceTimersByTime(100)
      sock.setMode('coop') // игрок тем временем выбрал «СПУСК»
      expect(made).toHaveLength(2) // сокет под кооп открыт сразу
      vi.advanceTimersByTime(2000) // отложенный реконнект не должен открыть третий
      expect(made).toHaveLength(2)
      expect(made[1]?.url).toMatch(/\/ws\?mode=coop$/)
      sock.setMode(startMode)
    } finally {
      vi.useRealTimers()
    }
  })
})
