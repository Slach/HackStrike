package main

// Каталог аналитических событий (ГДД §19.5) — единственный источник имён.
// Новая фича = сначала запись в eventCatalog (в том же коммите), потом вызовы
// analyticsEvent/uiEvent. Инструментарий против «забыли покрыть евентами»:
//  1. сервер: имя вне каталога → warning в лог при каждом emit'е (не молча);
//  2. клиент: uiEvent принимает только UIEventName — TypeScript не скомпилирует
//     неизвестное имя (client/src/analytics.ts);
//  3. TestEventCatalogConsistency: сканирует Go и TS исходники и падает, если
//     событие вызывается, но не задокументировано в каталоге (и наоборот —
//     каталог без вызова = кандидат на удаление, предупреждает только для UI).
//
// Продактивный поток как в PostHog («лить всё») не включаем сознательно:
// события дёшевы, но без каталога они теряют смысл — лучше меньше, но
// задокументированных и ретроспективно анализируемых.

type eventDef struct {
	source string   // game | ui
	desc   string   // что за событие и когда emit'ится
	props  []string // ключи properties (не исчерпывающе — JSON открыт)
}

var eventCatalog = map[string]eventDef{
	"player_join": {
		source: "game",
		desc:   "игрок вошёл в матч (join-кадр, горутина комнаты)",
		props:  []string{"player", "team", "cls", "auth", "ip"},
	},
	"player_kill": {
		source: "game",
		desc:   "убийство игрока игроком (combat.go; фраг/ловушка)",
		props:  []string{"shooter", "shooter_team", "victim", "victim_team", "carry", "floor"},
	},
	"match_end": {
		source: "game",
		desc:   "финал матча (endMatch: frags/time/extract)",
		props:  []string{"winner", "reason", "scores"},
	},
	"ui_run_program": {
		source: "ui",
		desc:   "запуск программы из кибердека (runProgAt)",
		props:  []string{"prog", "target"},
	},
	"ui_lang_switch": {
		source: "ui",
		desc:   "смена языка интерфейса (setLang)",
		props:  []string{"lang"},
	},
	"ui_app_open": {
		source: "ui",
		desc:   "первичное открытие страницы (initAnalytics, каждое открытие; first=первый запуск)",
		props:  []string{"first", "ref", "path", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"},
	},
	"ui_share": {
		source: "ui",
		desc:   "кнопка «поделиться» (PWA-шеринг, инвайт Web Share, копирование QR)",
		props:  []string{"kind", "method"},
	},
	"ui_settings_open": {
		source: "ui",
		desc:   "открытие панели настроек",
		props:  []string{},
	},
	"ui_settings_change": {
		source: "ui",
		desc:   "изменение настройки (сенса/масштабы/invertY/ringMenu/ник)",
		props:  []string{"setting", "value"},
	},
	"player_login": {
		source: "game",
		desc:   "вход через Google OAuth (handleAuthCallback, сервер)",
		props:  []string{"email"},
	},
	"player_watch": {
		source: "game",
		desc:   "подключение наблюдателя (watch-кадр, room.go)",
		props:  []string{"ip"},
	},
	"player_death": {
		source: "game",
		desc:   "смерть от окружения/ловушек (envDamage; прямые киллы — в player_kill)",
		props:  []string{"victim", "cause", "floor"},
	},
	"coop_floor": {
		source: "game",
		desc:   "кооп: команда впервые достигла этажа (coopDescend; прогресс спуска)",
		props:  []string{"floor", "name", "elapsed"},
	},
	"coop_alarm": {
		source: "game",
		desc:   "кооп: тревога на этаже — лазер или ИИ-защитник (coopAlarm)",
		props:  []string{"floor", "by", "rush"},
	},
	"coop_breaker": {
		source: "game",
		desc:   "кооп: рубильник шлюза — включён / уже включён / не достали (too_far)",
		props:  []string{"player", "breaker", "result", "floor"},
	},
	"pad_denied": {
		source: "game",
		desc:   "кооп: отказ пада кода (too_far — ушли от клавиатуры, power, заморожена)",
		props:  []string{"player", "reason", "device", "floor"},
	},
	"hack_denied": {
		source: "game",
		desc:   "кибер-слой: отказ программы (denied); reason — причина, prog — программа, target — устройство или данные",
		props:  []string{"player", "reason", "prog", "target"},
	},
	"player_door_unlocked": {
		source: "game",
		desc:   "дверь открыта кодом (cyber.go; грубый прогресс)",
		props:  []string{"player", "device", "open"},
	},
	"ui_deploy": {
		source: "ui",
		desc:   "кнопка ДЕПЛОЙ — вход в бой с выбранным классом",
		props:  []string{"cls", "team"},
	},
	"ui_pwa_install": {
		source: "ui",
		desc:   "установка PWA через нативный диалог (pwaInstallBtn)",
		props:  []string{},
	},
	"player_logout": {
		source: "game",
		desc:   "выход из Google-сессии (handleAuthLogout, сервер)",
		props:  []string{},
	},
}

// catalogKnown — имя есть в каталоге. Публично только для тестов и warning'а.
func catalogKnown(name string) bool {
	_, ok := eventCatalog[name]
	return ok
}
