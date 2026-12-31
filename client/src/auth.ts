// Вход через Google (ГДД §15.52): OAuth-поток и секреты живут на Go-сервере
// (/api/auth/*), браузер только спрашивает состояние и уходит на /start.
// Все ответы разбираются защитно — старый/недоступный сервер не должен ронять UI.

export interface AuthState {
  configured: boolean
  required: boolean
  authenticated: boolean
  email: string
  name: string
  picture: string
}

const ANONYMOUS: AuthState = {
  configured: false,
  required: false,
  authenticated: false,
  email: '',
  name: '',
  picture: '',
}

function asBool(v: unknown): boolean {
  return v === true
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Разбор ответа /api/auth/me: неизвестные/битые поля не роняют UI. */
export function parseAuthState(raw: unknown): AuthState {
  if (typeof raw !== 'object' || raw === null) return { ...ANONYMOUS }
  const r = raw as Record<string, unknown>
  return {
    configured: asBool(r.configured),
    required: asBool(r.required),
    authenticated: asBool(r.authenticated),
    email: asString(r.email),
    name: asString(r.name),
    picture: asString(r.picture),
  }
}

/** OAuth начинается серверным редиректом — клиентский секрет в браузер не идёт. */
export function googleLoginUrl(): string {
  return '/api/auth/google/start'
}

export async function fetchAuthState(): Promise<AuthState> {
  try {
    const resp = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!resp.ok) return { ...ANONYMOUS }
    return parseAuthState(await resp.json())
  } catch {
    return { ...ANONYMOUS }
  }
}

export async function logoutGoogle(): Promise<AuthState> {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
  } catch {
    /* сеть недоступна — следующее /me покажет фактическое состояние */
  }
  return fetchAuthState()
}
