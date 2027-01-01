// Локализация UI: словари ru/en, t() с подстановкой {param}, выбор языка
// (сохранённый > User-Agent > navigator.language) и разметка статического
// index.html через data-i18n-атрибуты.
import ru from './ru'
import { uiEvent } from '../analytics'
import en from './en'
import { bindLabel } from '../keybinds'

export type Lang = 'ru' | 'en'
export type MsgKey = keyof typeof ru
export type MsgParams = Record<string, string | number>

const STORAGE_KEY = 'hs.lang'
const DICTS: Record<Lang, Record<MsgKey, string>> = { ru, en }

let lang: Lang | null = null

/** Язык по умолчанию: сохранённый выбор, затем подсказка из User-Agent,
 *  затем navigator.language, иначе английский. */
export function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'ru' || saved === 'en') return saved
  } catch {
    /* приватный режим без localStorage */
  }
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  // UA иногда несёт локаль ("ru-RU", "en-US") или слово языка; чаще её там
  // нет — тогда решает navigator.language.
  if (/(?:^|[^a-z])ru(?:[-_;,) ]|$)/i.test(ua)) return 'ru'
  if (/(?:^|[^a-z])en(?:[-_;,) ]|$)/i.test(ua)) return 'en'
  const nav = typeof navigator === 'undefined' ? '' : navigator.language
  if (nav?.toLowerCase().startsWith('ru')) return 'ru'
  return 'en'
}

export function getLang(): Lang {
  if (lang === null) lang = detectLang()
  return lang
}

/* Кнопки, в подписи которых названа клавиша («ЗАКРЫТЬ [ESC]»). На таче
 * (решение owner 2026-12-29) хвост с клавишей отрезается — клавиатуры нет;
 * список явный, прочие строки с квадратными скобками не трогаем. */
const KEY_HINT_KEYS: ReadonlySet<string> = new Set(['coop.introBtn', 'coop.puzzleClose', 'coop.closeEsc'])
let stripKeyHints = false

/** Включает обрезку «[ESC]»/«[ENTER]» в подписях; вызывает main.ts на таче
 *  до первого перевода. */
export function setStripKeyHints(on: boolean): void {
  stripKeyHints = on
}

/** Перевод ключа; неизвестный ключ отдаём как есть (видно в UI при отладке). */
export function t(key: MsgKey, params?: MsgParams): string {
  const dict = DICTS[getLang()]
  let s = dict[key] ?? ru[key] ?? key
  if (stripKeyHints && KEY_HINT_KEYS.has(key)) s = s.replace(/\s*\[[A-Z]+\]\s*$/, '')
  // {act} — текущая клавиша ДЕЙСТВИЯ (назначение клавиш, §15.53): подсказки
  // «[SPACE]» следуют за переводом, вызовы параметр не передают.
  if (!params || !('act' in params)) {
    if (s.includes('{act}')) return s.replace(/\{act\}/g, bindLabel('interact'))
  }
  if (!params) return s
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m))
}

const ATTR_MAP: Array<[string, string]> = [
  ['data-i18n-alt', 'alt'],
  ['data-i18n-title', 'title'],
  ['data-i18n-placeholder', 'placeholder'],
  ['data-i18n-aria-label', 'aria-label'],
]

/** Переводит размеченный статический DOM (index.html): data-i18n меняет
 *  textContent, data-i18n-html — innerHTML (для текста с <b>/<br>),
 *  data-i18n-alt/title/placeholder/aria-label — одноимённые атрибуты. */
export function applyDom(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n as MsgKey)
  })
  root.querySelectorAll<HTMLElement>('[data-i18n-html]').forEach((el) => {
    el.innerHTML = t(el.dataset.i18nHtml as MsgKey)
  })
  for (const [dataAttr, attr] of ATTR_MAP) {
    root.querySelectorAll<HTMLElement>(`[${dataAttr}]`).forEach((el) => {
      el.setAttribute(attr, t(el.getAttribute(dataAttr) as MsgKey))
    })
  }
}

/** Смена языка: сохраняем выбор, переводим статический DOM и оповещаем
 *  динамические поверхности событием hs:langchange. */
export function setLang(next: Lang): void {
  uiEvent('ui_lang_switch', { lang: next }) // §19.2: UI-событие кибердека
  lang = next
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch {
    /* приватный режим */
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next
    applyDom()
    window.dispatchEvent(new CustomEvent<Lang>('hs:langchange', { detail: next }))
  }
}

/** Инициализация на старте: lang документа + перевод статики. */
export function initI18n(): void {
  if (typeof document !== 'undefined') document.documentElement.lang = getLang()
  applyDom()
}
