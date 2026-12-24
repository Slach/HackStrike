# tsuka (TypeScript)

## Run

```bash
npx @pfaulabs/tsuka check <dir> --format json
```

`<dir>` is the directory with the `tsconfig.json` to check, `.` by default. This runs the version in the project's devDependencies, and without one downloads it. Always write the scope: `npx tsuka` in a project without the dev dependency downloads and runs an unrelated npm package named `tsuka`.

## What to know

- tsuka reads the whole program through the TypeScript checker. It reads `package.json` entry points (`exports`, `main`, `module`, `types`, workspace packages) and treats what they export as public API, so findings are about code only the project itself uses. When a finding is about something callers outside the project use, its `legit_if` says to export it from an entry point. Do that only if it really is public API.
- Tests count as callers: a value that a test passes differently is a seam, and tsuka stays silent about it. Only `time-in-test` reports test code. Files that `tsconfig.json` leaves out but that import the project, such as tests in an excluded directory or scripts, count as callers too, but nothing in them is reported.
- Generated files (`@generated`, `@ts-nocheck`, `vendor/`, `generated/`) and support files (stories, fixtures, mocks, examples) are not checked.
- A monorepo without a root `tsconfig.json` gets one run per package directory that has one. Do not run it on the root: tsuka does not fail there, but reads every TypeScript file below as one strict bundler project and ignores the packages' own compiler options.
- All rules run by default. Each finding names its `profile`: `slop` rules are the most precise, `architecture` rules can be disputed on idiomatic code, and `experimental` rules, which are most of them, are still being tuned, so check their evidence with extra care.

## Mechanical fixes

```bash
npx @pfaulabs/tsuka fix <dir>
```

`tsuka fix` makes the changes tsuka can make by itself; findings with `"fixable": true` have one. It narrows types and removes the null checks that become dead (`overwide-contract`), and deletes write-only state (`write-only-state`), unused interface members (`unused-contract-member`), unused defaults (`invariant-argument`), some wrappers (`pass-through`) and unused suppressions. It keeps only the changes that introduce no TypeScript errors, and counts the findings left; work through those as usual.

It edits many files at once, so run it only when the user asks for the findings to be fixed, not as part of a smaller task. It refuses uncommitted changes: ask the user to commit or stash, or ask before passing `--allow-dirty`. `--dry-run` reports what it would change. Afterwards review the diff with git and run the tests: a type check is not proof that behavior stayed the same.

## Suppressing

```ts
// tsuka-ignore[<rule>]: <reason>
```

The comment covers the next line of code (past blank lines, comments and decorators), or its own line when it follows code. `// tsuka-ignore-file[<rule>]: <reason>` covers the whole file. One comment can name several rules: `tsuka-ignore[pass-through, semantic-clone]`.

## Reference

- Config: `tsuka.toml` in the project directory, with `profile`, `only`, `ignore`, `exclude_paths` and `enabled` under `[rules.<rule>]`. Change it only when the user asks.
- Rules: https://github.com/PfauLabs/tsuka/tree/main/docs/rules
