// Состояние входа через Google (ГДД §15.52): разбор ответа /api/auth/me
// должен быть защитным — битый/старый ответ не роняет join-экран.
import { describe, expect, it } from 'vitest'
import { googleLoginUrl, parseAuthState } from './auth'

describe('Google auth state (§15.52)', () => {
  it('parses a full authenticated response', () => {
    expect(
      parseAuthState({
        configured: true,
        required: true,
        authenticated: true,
        email: 'bloodjazman@gmail.com',
        name: 'Slach',
        picture: 'https://example.test/p.png',
      }),
    ).toEqual({
      configured: true,
      required: true,
      authenticated: true,
      email: 'bloodjazman@gmail.com',
      name: 'Slach',
      picture: 'https://example.test/p.png',
    })
  })

  it('falls back to anonymous on malformed payloads', () => {
    expect(parseAuthState(null)).toEqual({
      configured: false,
      required: false,
      authenticated: false,
      email: '',
      name: '',
      picture: '',
    })
    expect(parseAuthState({ configured: 'yes', authenticated: 1, email: 42 })).toEqual({
      configured: false,
      required: false,
      authenticated: false,
      email: '',
      name: '',
      picture: '',
    })
  })

  it('uses the server-side Google start endpoint', () => {
    expect(googleLoginUrl()).toBe('/api/auth/google/start')
  })
})
