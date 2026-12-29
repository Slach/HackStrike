# gokage (Go)

## Run

```bash
gokage check <dir> --format json
```

gokage always checks the whole module or `go.work` workspace around `<dir>`, `.` by default. It keeps its cache outside of the project and changes nothing in it.

## What to know

- The project has to compile, tests included. If it does not, gokage exits with `2`, prints the errors of the compiler to stderr and reports no findings: fix the build first. If it says that it was built with an older Go than the project uses, it needs an update, or `go install github.com/PfauLabs/gokage@latest` with the newer Go.
- Nine rules run by default, those of the profiles `slop` and `architecture`. The ten `experimental` ones, such as `silent-error`, are wrong more often. Run them with `--profile all` or `--only <rule>` only when the user asks, and check their evidence with extra care.
- It checks one build configuration, named on stderr, such as `gokage: checked darwin/arm64`. Files behind other build tags or for other systems count as users of a name and get no findings of their own. When they matter, pass the project's `--tags`, or set `GOOS`.
- Tests do not keep production code alive: `unwired-code` reports what only tests use. Delete it together with those tests, unless the finding is about code you have just written and still have to call.
- Exported names that other modules could import are left alone, and a note counts those the project itself never uses. If the user says that nobody imports the module, suggest `public = "none"` under `[api]` in `gokage.toml`. Do not make names exported to end a finding.
- Code that is found by a computed name, through reflection or by a plugin looks unused. Search the project for the name as a string before you delete it.
- Generated files count as users and get no findings.

## Mechanical fixes

```bash
gokage fix <dir>
```

`gokage fix` deletes unused code that `unwired-code` finds, with its comments and the imports only it needed. It builds and vets the result, puts back what the project turned out to need, and counts the findings left; work through those as usual.

It edits many files at once, so run it only when the user asks for the findings to be fixed, not as part of a smaller task. It refuses uncommitted changes: ask the user to commit or stash, or ask before passing `--allow-dirty`. `--dry-run` reports what it would change. Afterwards review the diff with git and run the tests: some of the deleted code may have been waiting for a caller.

## Suppressing

```go
//gokage:ignore <rule> <reason>
```

This is a Go directive, so there is no space after `//` and there are no brackets around the rule. Several rules are separated with commas and no spaces: `//gokage:ignore unwired-code,duplicate-body <reason>`. The comment covers the next line of code, or its own line when it follows code. In a doc comment it covers the whole declaration, body included; put it last, after an empty `//` line. `//gokage:ignore-file <rule> <reason>` covers the whole file.

## Reference

- Config: `gokage.toml` at the root of the module or beside `go.work`, see [docs/configuration.md](https://github.com/PfauLabs/gokage/blob/main/docs/configuration.md). Change it only when the user asks. For library functions that the rules should know, suggest `[models]` before repeated suppressions.
- Rules: https://github.com/PfauLabs/gokage/blob/main/docs/rules.md
