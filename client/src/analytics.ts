// Клиентская отправка UI-событий кибердека (ГДД §19.2): POST /api/events
// батчами. Авторизация — cookie сессии Google (credentials: 'same-origin'),
// session_id/player_id сервер ставит сам: клиент не может подставить чужие.
// Никакой критичности: ошибки сети молча глотаются, буфер ограничен.

// Каталог UI-событий (ГДД §19.5): единственный источник имён на клиенте.
// Серверный двойник — eventCatalog в server/events.go; тест
// TestEventCatalogConsistency (server/events_test.go) следит, чтобы оба
// совпадали. Новая фича = запись в ОБОИХ каталогах в том же коммите.
export const UI_EVENTS = [
  'ui_run_program',
  'ui_lang_switch',
  'ui_app_open',
  'ui_share',
  'ui_settings_open',
  'ui_settings_change',
  'ui_deploy',
  'ui_pwa_install',
] as const

export type UIEventName = (typeof UI_EVENTS)[number]

export interface UIEvent {
  n: UIEventName // неизвестное имя не скомпилируется — против «забыли каталог»
  p: Record<string, string | number | boolean>
}

const FLUSH_SIZE = 10 // событий в батче или…
const FLUSH_EVERY_MS = 5000 // …раз в 5 секунд
const BUFFER_MAX = 100 // переполнился — старые события теряются (аналитика не критична)

let buffer: UIEvent[] = []
let timer: ReturnType<typeof setTimeout> | null = null

// player_id — снежинка по алгоритму Snowflake (ГДД §19.6): 41 бит времени от
// эпохи 2025-01-01 | 10 бит случайного экземпляра | 12 бит случайной секвенции.
// Генерится один раз, живёт в localStorage — стабильный distinct_id браузера
// независимо от Google-входа; email авторизованного игрока уезжает отдельным
// свойством. Чисто random не годится: нет времени и «хвост» не сортируется.
const SNOWFLAKE_EPOCH_MS = 1735689600000 // 2025-01-01T00:00:00Z

export function snowflakeId(): string {
  const ts = BigInt(Date.now() - SNOWFLAKE_EPOCH_MS) & ((1n << 41n) - 1n)
  const rnd = crypto.getRandomValues(new Uint16Array(2))
  const inst = BigInt(rnd[0]) & ((1n << 10n) - 1n) // экземпляр
  const seq = BigInt(rnd[1]) & ((1n << 12n) - 1n) // секвенция
  return ((ts << 22n) | (inst << 12n) | seq).toString()
}

function playerId(): string {
  try {
    let id = localStorage.getItem('hs.pid')
    if (id === null) {
      id = snowflakeId()
      localStorage.setItem('hs.pid', id)
    }
    return id
  } catch {
    return '' // приватный режим — без pid, server оставит player_id пустым
  }
}

function flush(): void {
  if (buffer.length === 0 || timer === null) return
  const batch = buffer
  buffer = []
  timer = null
  fetch('/api/events', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pid: playerId(), host: location.host, events: batch }),
  }).catch(() => {
    // сеть пропала — не ретраим: потерянные UI-события не стоят очередей
  })
}

// initAnalytics — «первичное открытие» (ГДД §19.6): каждое открытие страницы =
// ui_app_open с UTM-метками из URL и признаком первого запуска. Вызывается
// один раз из main.ts.
export function initAnalytics(): void {
  try {
    const first = localStorage.getItem('hs.opened') === null
    if (first) localStorage.setItem('hs.opened', '1')
    const q = new URLSearchParams(location.search)
    const props: Record<string, string | number | boolean> = {
      first,
      ref: document.referrer.slice(0, 200),
      path: location.pathname,
    }
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
      const v = q.get(key)
      if (v !== null) props[key] = v.slice(0, 100)
    }
    uiEvent('ui_app_open', props)
  } catch {
    /* localStorage недоступен — открытие без меток */
  }
}

// uiEvent — собрать событие и отправить, когда наберётся батч (или по таймеру).
export function uiEvent(name: UIEventName, props: Record<string, string | number | boolean> = {}): void {
  buffer.push({ n: name, p: props })
  if (buffer.length > BUFFER_MAX) buffer = buffer.slice(-BUFFER_MAX)
  if (timer === null) timer = setTimeout(flush, FLUSH_EVERY_MS)
  if (buffer.length >= FLUSH_SIZE) flush()
}
