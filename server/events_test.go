package main

// Консистентность каталога событий (ГДД §19.5): тест сканирует Go- и
// TS-исходники на вызовы analyticsEvent("...") и uiEvent("...") и падает,
// если событие emit'ится, но не записано в eventCatalog (events.go). Это
// инструмент «не забыть покрыть фичу евентами»: новая фича без записи в
// каталог не проходит CI. Обратное (каталог без вызова) — warning в лог:
// кандидат на удаление, но не гарантия (event может emit'иться динамически).

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// scanCalls — все литеральные вызовы с именем события в исходниках.
func scanCalls(t *testing.T, root string, goRe, tsRe *regexp.Regexp) map[string][]string {
	t.Helper()
	found := make(map[string][]string)
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "dist", ".agents":
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") && !strings.HasSuffix(name, ".ts") {
			return nil
		}
		if strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, ".test.ts") {
			return nil // тесты сами себя не считают вызовами фичи
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		re := goRe
		if strings.HasSuffix(name, ".ts") {
			re = tsRe
		}
		rel, _ := filepath.Rel(root, path)
		for _, m := range re.FindAllStringSubmatch(string(data), -1) {
			found[m[1]] = append(found[m[1]], fmt.Sprintf("%s: %s", rel, m[0]))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	return found
}

func TestEventCatalogConsistency(t *testing.T) {
	repoRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	// analyticsEvent("name" — Go; uiEvent('name' | uiEvent("name" — TS
	goRe := regexp.MustCompile(`analyticsEvent\("([a-z_]+)"`)
	tsRe := regexp.MustCompile(`uiEvent\(["']([a-z_]+)["']`)
	found := scanCalls(t, repoRoot, goRe, tsRe)

	for name, where := range found {
		def, ok := eventCatalog[name]
		if !ok {
			t.Errorf("событие %q вызывается (%s), но НЕ записано в eventCatalog (server/events.go) — добавь в каталог в том же коммите (ГДД §19.5)",
				name, strings.Join(where, "; "))
			continue
		}
		if strings.HasSuffix(where[0], ".ts") && def.source != "ui" {
			t.Errorf("событие %q emit'ится с клиента, но в каталоге source=%q", name, def.source)
		}
		if strings.HasSuffix(where[0], ".go") && def.source != "game" {
			t.Errorf("событие %q emit'ится с сервера, но в каталоге source=%q", name, def.source)
		}
	}
	for name, def := range eventCatalog {
		// props из каталога идут в отчёт: кто-то должен их видеть, иначе поле мертво
		if _, ok := found[name]; !ok {
			log.Printf("events: %q (%s, props=%v) в каталоге, но литерального вызова не найдено — проверь, не забыл ли ты emit (или удали запись)", name, def.desc, def.props)
		}
	}
}
