// Class roster — v0 balance numbers from GDD §3.1. The server is the
// authority; these only pace client-side auto-fire intents and paint cards.

import type { Cls } from './net'
import { t } from './i18n'

export interface ClassDef {
  key: Cls
  label: string
  weapon: string
  hp: number
  speed: number
  damage: number
  rate: string // human-readable fire tempo for the class cards
  fireInterval: number // seconds between fire intents (client-side pacing)
  note: string
}

export const CLASSES: readonly ClassDef[] = [
  {
    key: 'sniper',
    label: t('cls.sniper.label'),
    weapon: t('cls.sniper.weapon'),
    hp: 100,
    speed: 5.5,
    damage: 150,
    rate: t('cls.sniper.rate'),
    fireInterval: 1.2,
    note: t('cls.sniper.note'),
  },
  {
    key: 'assault',
    label: t('cls.assault.label'),
    weapon: t('cls.assault.weapon'),
    hp: 125,
    speed: 6.5,
    damage: 10,
    rate: t('cls.assault.rate'),
    fireInterval: 0.125,
    note: t('cls.assault.note'),
  },
  {
    key: 'heavy',
    label: t('cls.heavy.label'),
    weapon: t('cls.heavy.weapon'),
    hp: 200,
    speed: 4.5,
    damage: 7,
    rate: t('cls.heavy.rate'),
    fireInterval: 0.083,
    note: t('cls.heavy.note'),
  },
  {
    key: 'hacker',
    label: t('cls.hacker.label'),
    weapon: t('cls.hacker.weapon'),
    hp: 100,
    speed: 6.0,
    damage: 18,
    rate: t('cls.hacker.rate'),
    fireInterval: 0.33,
    note: t('cls.hacker.note'),
  },
]

export const CLASS_BY_KEY: Record<Cls, ClassDef> = {
  sniper: CLASSES[0],
  assault: CLASSES[1],
  heavy: CLASSES[2],
  hacker: CLASSES[3],
}
