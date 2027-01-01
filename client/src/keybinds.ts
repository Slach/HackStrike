// Назначение клавиш тела (ГДД §3.2, §15.53): 8 действий — движение, ДЕЙСТВИЕ,
// кибер-карта, камеры, меню. Клиентское: на сервер всё так же уходит
// keys{w,a,s,d,interact}. Клавиши деки (T/W/H/V, цифры, F1…, `/`) не
// перевязываются — дека это мини-ОС с текстовым вводом. Хранение — JSON
// «действие → KeyboardEvent.code» в localStorage['hs.keys'].

export type BindAction = 'fwd' | 'back' | 'left' | 'right' | 'interact' | 'cybermap' | 'cams' | 'menu'
export type Binds = Record<BindAction, string>

/** Порядок строк в настройках. */
export const BIND_ACTIONS: readonly BindAction[] = ['fwd', 'back', 'left', 'right', 'interact', 'cybermap', 'cams', 'menu']

export const DEFAULT_BINDS: Readonly<Binds> = {
  fwd: 'KeyW',
  back: 'KeyS',
  left: 'KeyA',
  right: 'KeyD',
  interact: 'Space',
  cybermap: 'KeyC',
  cams: 'KeyV',
  menu: 'Backquote',
}

const STORAGE_KEY = 'hs.keys'

/** Клавиши, которые нельзя назначить: Esc отменяет запись в UI, F5 — браузер. */
export const UNBINDABLE: ReadonlySet<string> = new Set(['Escape', 'F5'])

let current: Binds = loadBinds()

export function binds(): Binds {
  return current
}

/** Перечитать из хранилища (вне браузера при импорте его могло не быть). */
export function reloadBinds(): void {
  current = loadBinds()
}

export function bindCode(action: BindAction): string {
  return current[action]
}

/** Человекоческая подпись кода: KeyW → W, Digit1 → 1, Space → SPACE. */
export function keyLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  if (code.startsWith('Numpad')) return `NUM${code.slice(6)}`
  const named: Record<string, string> = {
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backslash: '\\',
  }
  const name = named[code]
  if (name !== undefined) return name
  return code.toUpperCase()
}

export function bindLabel(action: BindAction): string {
  return keyLabel(current[action])
}

function loadBinds(): Binds {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (validBinds(raw)) return raw as Binds
  } catch {
    /* битый JSON — дефолт */
  }
  return { ...DEFAULT_BINDS }
}

/** Всё действие→код, без пустых и повторов; иначе брак целиком. */
function validBinds(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const o = raw as Record<string, unknown>
  const seen = new Set<string>()
  for (const a of BIND_ACTIONS) {
    const code = o[a]
    if (typeof code !== 'string' || code === '' || seen.has(code)) return false
    seen.add(code)
  }
  return true
}

function save(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
  } catch {
    /* localStorage недоступен — живём с дефолтом до перезагрузки */
  }
}

/** Назначить клавишу действию. Клавиша, занятая другим действием, меняется
 *  с ним местами — набор остаётся полным. false — код не назначается. */
export function setBind(action: BindAction, code: string): boolean {
  if (code === '' || UNBINDABLE.has(code)) return false
  const other = BIND_ACTIONS.find((a) => a !== action && current[a] === code)
  const prev = current[action]
  current = { ...current, [action]: code }
  if (other !== undefined) current[other] = prev
  save()
  return true
}

export function resetBinds(): Binds {
  current = { ...DEFAULT_BINDS }
  save()
  return current
}
