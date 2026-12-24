# jakiri (Java)

## Run

If `settings.gradle(.kts)` applies the `io.pfaulabs.jakiri` plugin, run jakiri through Gradle:

```bash
./gradlew jakiriCheck --format=json --output=build/jakiri.json
```

Then read `build/jakiri.json`. Gradle fails the build with `jakiri check failed with exit code 1` when there are `warning` or `error` findings, and `exit code 2` when jakiri cannot run. `info`-severity findings do not fail the build or the CLI exit code, but are still written to the JSON report. Gradle keeps `--profile` and `--dry-run` for itself, so the plugin's options are `--rule-profile` and, for `jakiriFix`, `--preview`; the others are the CLI's, written as `--only=<rules>` or `--ignore-profile=<profiles>`.

Without the plugin, run the command-line tool on a Gradle build:

```bash
jakiri check <build-root> --format json
```

`<build-root>` is the Gradle build root, `.` by default.

### Maven

The command-line tool does not read a `pom.xml`-only build (exit `2`). Run the Maven plugin from the reactor root instead; it needs no change to `pom.xml` and no `mvn install` first:

```bash
mvn io.pfaulabs:jakiri-maven-plugin:<version>:check -Djakiri.format=json -Djakiri.output=target/jakiri.json     # Maven 3.9+
mvn io.pfaulabs:jakiri-maven4-plugin:<version>:check -Djakiri.format=json -Djakiri.output=target/jakiri.json    # Maven 4
```

Use `./mvnw` when the project has it; `mvn --version` tells which Maven it is. `<version>` is the one `pom.xml` names for the plugin, or else the latest jakiri release. If the build generates sources, such as Protobuf, put `generate-test-sources` before the goal.

Then read `target/jakiri.json`. Maven itself exits with `1` either way, so go by its message: `jakiri check failed with findings (exit code 1)` means findings to work through, and `jakiri execution failed (exit code 2)` means jakiri could not run and any report there is from an earlier run. The other options are the CLI's in camel case, such as `-Djakiri.only=<rules>`, `-Djakiri.ignoreProfiles=<profiles>` and `-Djakiri.exclude=<modules>`.

## What to know

- jakiri loads the Gradle model via an ephemeral init script, or the Maven reactor through its Maven plugin, and analyzes Java 8+ builds (up to the host JDK version) using `javac` (`JavacTask` + `Trees` API). It requires JDK 21+ to run. If the code does not compile, it lists the compiler errors and exits with `2`: fix the build first.
- It runs every rule unless the settings choose a profile or rules. The `slop` profile holds the highest-precision rules (including `class-could-be-record` on Java 16+); `architecture` holds structural and visibility rules; `lombok` activates automatically only on modules with Lombok on the annotation processor path; `experimental` holds rules still being tuned, so read their `legit_if` closely.
- `lombok-accessor`, `lombok-standard-methods` and `lombok-builder` report at `info` severity and never fail the exit code on their own. Apply straightforward ones in files you are already changing; do not churn unrelated files or add suppressions just to silence `info` suggestions. Prefer a Java `record` over Lombok `@Value`, and `@RequiredArgsConstructor` over `@AllArgsConstructor`, as the findings suggest.
- In mixed Java + Kotlin/Groovy/Scala builds, `jakiriModel` compiles sibling non-Java sources and scans their `.class` bytecode so cross-language callers do not trigger false positives.
- Annotation-processor generated compilation units (such as MapStruct `*MapperImpl`) are analyzed as generated roots automatically so generated callers keep target methods and getters live; project-declared `@Retention(RUNTIME)` annotations queried reflectively in live code (`isAnnotationPresent`, `getAnnotation`, etc.) are automatically treated as reflective dispatch markers.
- Per-unit analysis facts are cached on disk by source and classpath ABI; if an unusual annotation processor generates code that jakiri skipped, retry with `JAKIRI_FULL_AP=1` (or `JAKIRI_NO_CACHE=1` to bypass the cache). For very large builds, raise the Gradle plugin worker heap via `jakiri { maxHeapSize.set("4g") }` (default `2g`).

## Findings that deletion does not fix

Some rules report code that somebody meant to work. Find out what it was for before you delete it, and ask the user when the code does not say:

- `test-only-code`: production code that only tests call, often a feature nobody wired in. Either call it from where it belongs or delete it together with its tests. Do not keep it by adding another test.
- `unproduced-variant`: a value the code checks for and never creates. The code that should produce it may be missing.
- `unread-property`: a value that is computed and then lost, such as warnings nobody shows.
- `never-assigned-field`: usually a missing assignment or setter, so every read sees the default. Look for a local variable of the same name.
- `lossy-copy`: copy the missing property. If the copy is meant to start without it, suppress with that reason.
- `ineffective-annotation`: the Spring annotation does nothing. Move the method to another bean, or add the missing `@Enable...`. Both change what happens at run time (transactions, threads, scheduled jobs), so tell the user before you do it.
- `test-without-subject`: make the test call the production code it is named after, or delete it.
- `skipped-test`: make the test run (rename the class, fix the method, add `@Nested`) and see whether it passes. If it fails, report that to the user.

`constant-parameter` is usually plain cleanup: remove the parameter and the branch that never runs.

## Mechanical fixes

```bash
./gradlew jakiriFix        # with the plugin
jakiri fix <build-root>    # without it
mvn io.pfaulabs:jakiri-maven-plugin:<version>:fix    # Maven 3.9+, jakiri-maven4-plugin for Maven 4
```

The fix makes the changes jakiri can make by itself: deleting unreachable code and emptied files (`unwired-code`), deleting private write-only fields and their pure write statements (`write-only-state`), removing redundant `@Nullable` annotations (`overwide-contract`), narrowing closed-world `public` visibility (`overwide-visibility`), and deleting unused suppressions. It compiles the result with `javac` in memory, bisects out any change that breaks compilation, and ends with the findings left by rule; work through those as usual.

It edits many files at once, so run it only when the user asks for the findings to be fixed, not as part of a smaller task. It refuses uncommitted changes: ask the user to commit or stash, or ask before passing `--allow-dirty` (`-Djakiri.allowDirty=true` with Maven). `--dry-run` (`--preview` with the Gradle plugin, `-Djakiri.preview=true` with Maven) reports what it would change. Afterwards review the diff with git and run the tests: a build is not proof that behavior stayed the same.

## Configuration & library models

Never edit `jakiri.toml` or the `jakiri { }` block in `settings.gradle(.kts)` without asking the user. For custom/internal framework annotations, disabling built-in packs, or excluding non-production modules (`[models.*]`, `[models] files = [...]`, `disable_models`, `meta_annotations`, `exclude` in `jakiri.toml`, or `jakiri { modelsFiles; disableModels; metaAnnotations; exclude }` in `settings.gradle(.kts)`), see the shared JVM models guide in [jvm-models.md](jvm-models.md).

Java-specific notes: `instantiated_supertypes` keeps matching types `public` in `overwide-visibility`, and `proxy_type_annotations` protects `public` methods on AOP-proxied beans from `overwide-visibility` and `pass-through-layer`.

## Suppressing

```java
// jakiri-ignore[<rule>]: <reason>
```

The comment covers the next line of code (past blank lines, comments and annotations, down to the declaration), or its own line when it follows code. `// jakiri-ignore-file[<rule>]: <reason>` covers the whole file. `@SuppressWarnings("jakiri:<rule>")` does the same as an annotation and needs a `// <reason>` comment above or beside it.

## Reference

- Config: the `jakiri { }` block in `settings.gradle(.kts)` with the Gradle plugin, or `jakiri.toml` at the build root. With Maven, `jakiri.toml` at the reactor root or the plugin's `<configuration>` in `pom.xml`.
- Rules: https://github.com/PfauLabs/jakiri/tree/main/docs/rules
