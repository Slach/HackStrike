---
name: lint
description: Run the Pfau Labs whole-program linters and act on their findings. tsuka checks TypeScript, korsai checks Rust, kotachi checks Kotlin, jakiri checks Java and gokage checks Go, for AI slop such as hollow wrappers, overwide contracts, copy-pasted logic, dead code, leaked state and import cycles. Use after changing TypeScript, Rust, Kotlin, Java or Go code and before saying the work is done, when the user asks to lint for slop or structure, or when output from tsuka, korsai, kotachi, jakiri or gokage shows up.
---

# Deslop Linters

tsuka, korsai, kotachi, jakiri and gokage share one output contract, so the loop below works for all five. Each finding says what is wrong (`evidence`), what to change (`fix`) and when the code is fine as it is (`legit_if`).

## 1. Pick the linter

| The project has | Run | Details |
|---|---|---|
| `tsconfig.json` | tsuka | [references/tsuka.md](references/tsuka.md) |
| `Cargo.toml` | korsai | [references/korsai.md](references/korsai.md) |
| `settings.gradle(.kts)` or `build.gradle(.kts)` with Kotlin | kotachi | [references/kotachi.md](references/kotachi.md) |
| `settings.gradle(.kts)`, `build.gradle(.kts)` or `pom.xml` with Java | jakiri | [references/jakiri.md](references/jakiri.md) |
| `go.mod` or `go.work` | gokage | [references/gokage.md](references/gokage.md) |

A repo with several languages gets one run per linter, each on its own project root. Read the reference file before the first run: it says how to invoke the tool and what is particular to it. If the linter is not installed and the reference file has no way to run it without installing, ask the user whether to install it, then follow this plugin's `setup` skill.

## 2. Run it

```bash
<tool> check <project-root> --format json
```

- Exit `0`: no failing findings (a linter with `info`-severity rules, such as jakiri, can still include `info` suggestions in `findings`). Exit `1`: findings to work through. Exit `2`: the tool could not run. Read stderr, fix the setup as the reference file says, and never treat `2` as clean.

The JSON is one object: `count`, `suppressed`, `baselined`, `findings` and `notes`. Each finding has `rule`, `severity`, `message`, `location` (`file`, `line`, `column`, `end_line`, `end_column`), `evidence`, `fix`, `legit_if`, `suppress` and `docs_url`.

## 3. Work through the findings

Open the code at `location` and read the `evidence`. When the rule is new to you, read its `docs_url`. Then check each `evidence` line against the code yourself: the linter can be wrong. Every finding ends in one of three ways.

**The finding is right, and the code should change.** `legit_if` does not describe this code. Make the change that `fix` names, update the callers and tests it affects, then build and run the tests. A fix keeps behavior: if a test fails, the finding is not what you took it for, so undo the change and look again. If the fix reaches past the task you were given, such as a public API, another module's design or many files, describe it to the user and ask before you make it.

**The finding is right, but the code needs this shape.** `legit_if` describes this code. Keep the code and put the `suppress` comment above the reported line, with a reason that names what makes it legitimate (`// tsuka-ignore[pass-through]: the hook pins the store type for every component`). When you cannot tell whether `legit_if` holds, ask the user.

**The finding is wrong.** An `evidence` line is false, such as a call it says never passes `null` that does, or the `fix` would break code that is correct. Call a finding wrong only when you can point to the line its evidence gets wrong or the test its fix breaks, and put that in the reason. Do not bend correct code to satisfy the linter. Suppress the finding with a reason that says what the linter missed (`// tsuka-ignore[overwide-contract]: false positive, api/legacy.ts passes null through an any cast`), tell the user, and offer to report it (section 6).

### Never game the linter

Close a finding with a real fix, a suppression with a true reason, or a question to the user. Never with a change whose only purpose is to make the finding go away:

- renaming the code, wrapping it in another function, or splitting it so the check no longer matches;
- a fake use: a dummy read, `void x`, `let _ = x`, `_ = x`, or a test that only calls the code so it counts as used;
- a call that passes `null` or a different argument only so a parameter looks needed;
- `export`, `pub`, `public` or a capital first letter in Go on code that is not public API, or an entry point export for it;
- moving code under a path the linter skips (`generated/`, `vendor/`, test directories), or marking it `@generated`;
- looser types (`any`, `unknown`, `Any`, `interface{}`) or casts that hide what the checker sees;
- replacing a check that only a bug can fail (an index, an `unwrap`, a `!!`) with code that skips that case or takes a default: the bug goes quiet instead of away;
- `--only`, `--ignore`, `--profile`, `--ignore-profile` or `--baseline` without the user asking, or an edit to `tsuka.toml`, kotachi's settings (`kotachi.toml`, or the `kotachi { }` block in `settings.gradle(.kts)`), jakiri's settings (`jakiri.toml`, the `jakiri { }` block in `settings.gradle(.kts)`, or the Maven plugin's `<configuration>` and `-Djakiri.*` equivalents of these flags) korsai's settings (`[workspace.metadata.korsai]` or `[package.metadata.korsai]` in any `Cargo.toml`, or `korsai.toml`) or `gokage.toml`;
- a suppression whose reason is made up, vague ("needed", "intentional") or only restates the rule.

If the honest fix is too big for now, say so and leave the finding open.

Then run the linter again. One fix can uncover another finding, for example removing a wrapper can leave the next wrapper in the chain hollow. Repeat until it exits `0` or every remaining finding is one you have raised with the user.

## 4. Notes

Notes never change the exit code, but act on them:

- An unused suppression ("nothing here is reported any more"): delete the comment.
- A suppression without a reason or with an unknown rule is ignored, so its finding is back: give it a real reason or the right rule name, or fix the finding.

## 5. Baselines

A baseline (`--write-baseline`, `--baseline`) hides findings a team accepted when it adopted the linter. Write or update one only when the user asks. Never add new findings to it to get a clean run.

## 6. False positives

When you suppress a finding as wrong, ask the user whether to report it to the linter, listing every false positive from the run in one question. Issues are public, so file nothing without a yes. Then follow [references/false-positive.md](references/false-positive.md): it builds a reproduction that carries none of the project's code, and files the issue with `gh` or hands the user the text and a prefilled link.

## 7. Report

Tell the user what you fixed, what you suppressed and why, which false positives you found and whether they were reported, and which findings are left with the question you have about each.
