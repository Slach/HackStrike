---
name: setup
description: Install or update a Pfau Labs whole-program linter in this project and check that it runs. tsuka for TypeScript, korsai for Rust, kotachi for Kotlin, jakiri for Java, gokage for Go. Use when the user asks to install, add, set up, update or upgrade tsuka, korsai, kotachi, jakiri, gokage or deslop-linters, or invokes this skill, optionally with a linter name.
---

# Set up linters

The user asked for the setup, so install what is missing without asking again. Stop and ask only where a step below says to.

## 1. Pick the linters

If the request names a linter (`tsuka`, `korsai`, `kotachi`, `jakiri` or `gokage`), set up that one. Otherwise set up every linter the project needs:

| The project has | Linter |
|---|---|
| `tsconfig.json` | tsuka |
| `Cargo.toml` | korsai |
| `settings.gradle(.kts)` or `build.gradle(.kts)` with Kotlin | kotachi |
| `settings.gradle(.kts)`, `build.gradle(.kts)` or `pom.xml` with Java | jakiri |
| `go.mod` or `go.work` | gokage |

If none of these files is there, tell the user that these linters cover TypeScript, Rust, Kotlin, Java and Go, and stop.

## 2. Check what is there

For each linter, compare the installed version with the latest release:

| Linter | Installed | Latest |
|---|---|---|
| tsuka | `npx --no -- @pfaulabs/tsuka --version` in the directory with the `package.json`; it fails when tsuka is not installed | `npm view @pfaulabs/tsuka version` |
| korsai, kotachi, jakiri, gokage | `<tool> --version` | `curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/PfauLabs/<tool>/releases/latest`, which ends in `/tag/v<version>` |

For kotachi and jakiri, look in `settings.gradle(.kts)` first: if its `plugins { }` block applies `io.pfaulabs.kotachi` or `io.pfaulabs.jakiri`, that is the install, and the version there is the release it runs. On a Maven build, look for `jakiri-maven-plugin` or `jakiri-maven4-plugin` in the root `pom.xml` in the same way.

- Not installed: install it (step 3).
- Older than the latest release: if the user asked to update, update it (step 4). Otherwise tell the user both versions and ask once, for every linter that is behind, whether to update.
- Up to date: keep it.

A project without a `package.json` runs tsuka through `npx @pfaulabs/tsuka`, which always fetches the latest version, so there is nothing to update.

## 3. Install

### tsuka

Add `@pfaulabs/tsuka` as a dev dependency, so the whole team and CI run the same version. Use the package manager whose lockfile the project has, in the directory with the `package.json` (the workspace root in a monorepo):

| Lockfile | Command |
|---|---|
| `pnpm-lock.yaml` | `pnpm add -D @pfaulabs/tsuka` (`pnpm add -Dw` at a workspace root) |
| `yarn.lock` | `yarn add -D @pfaulabs/tsuka` (Yarn 1 at a workspace root needs `-W`) |
| `bun.lock` or `bun.lockb` | `bun add -d @pfaulabs/tsuka` |
| `package-lock.json`, or no lockfile | `npm install -D @pfaulabs/tsuka` |

The package ships native binaries for macOS, Linux (glibc) and Windows, so nothing else is needed. If the project has no `package.json`, install nothing: `npx @pfaulabs/tsuka` runs it.

### kotachi

kotachi needs JDK 17 or newer: if `java -version` fails or reports an older one, tell the user and skip kotachi.

The Gradle plugin is the better install: the whole team and CI run the version the build names, and nothing else needs installing. It changes the project's `settings.gradle(.kts)`, so ask the user first, once: add the kotachi Gradle plugin to the build, or install the command-line tool on this machine? A build without a settings file gets the command-line tool without asking.

- **Gradle plugin.** Add it to the `plugins { }` block of `settings.gradle.kts`, with the latest version from step 2:

  ```kotlin
  plugins {
      id("io.pfaulabs.kotachi") version "<version>"
  }
  ```

  In `settings.gradle` write `id 'io.pfaulabs.kotachi' version '<version>'`. If there is no `plugins { }` block, add one right after `pluginManagement { }`, or at the top of the file when there is none. If `pluginManagement { repositories { } }` lists repositories without `gradlePluginPortal()`, add it there, since the plugin comes from the Gradle Plugin Portal. The plugin is tested on Gradle 8.14 and newer (`./gradlew --version`): on an older Gradle, tell the user and install the command-line tool instead.
- **Command-line tool.** Install it as korsai is installed, below.

### jakiri

jakiri needs JDK 21 or newer: if `java -version` fails or reports an older JDK, tell the user and skip jakiri.

On a Gradle build, as with kotachi, the Gradle plugin (`io.pfaulabs.jakiri` in `settings.gradle(.kts)`, compatible with Configuration Cache and Isolated Projects) is the preferred install; ask before editing `settings.gradle(.kts)`, or install the command-line tool below (`brew install PfauLabs/tap/jakiri` or `install.sh`).

On a Maven build (`pom.xml` and no Gradle files), use the Maven plugin: `io.pfaulabs:jakiri-maven-plugin` for Maven 3.9 or newer, `io.pfaulabs:jakiri-maven4-plugin` for Maven 4 (`mvn --version`). The command-line tool does not read `pom.xml`. The plugin runs without an install, so ask the user once: add it to the root `pom.xml`, so that `mvn verify` runs it for the whole team and CI, or leave `pom.xml` alone and call the goal by its full name? To add it, put this into `<build><plugins>`, with the latest version from step 2:

```xml
<plugin>
  <groupId>io.pfaulabs</groupId>
  <artifactId>jakiri-maven-plugin</artifactId>
  <version><!-- latest version --></version>
  <executions>
    <execution>
      <goals><goal>check</goal></goals>
    </execution>
  </executions>
</plugin>
```

### korsai, gokage, and kotachi / jakiri without the plugin

- With Homebrew: `brew install PfauLabs/tap/<tool>`, such as `brew install PfauLabs/tap/korsai`.
- gokage without Homebrew: `go install github.com/PfauLabs/gokage@latest`. It goes into `$(go env GOBIN)`, or `$(go env GOPATH)/bin` when that is empty. If that directory is not on the `PATH`, call gokage by its full path for now and tell the user which line to add to their shell profile.
- Without it (macOS and Linux): `curl -LsSf https://github.com/PfauLabs/<korsai|kotachi|jakiri|gokage>/releases/latest/download/install.sh | sh`. The tool ends up in `~/.local/bin`. If that directory is not on the `PATH`, call `~/.local/bin/<tool>` for now and tell the user which line to add to their shell profile.
- With Nix (korsai, tsuka and gokage; the first two are backed by `pfaulabs.cachix.org`): `nix run github:PfauLabs/korsai -- check .` or `nix profile install github:PfauLabs/korsai` (same for the others). On NixOS, prefer Nix over `install.sh`.
- On Windows, in PowerShell: `irm https://github.com/PfauLabs/<korsai|kotachi|jakiri|gokage>/releases/latest/download/install.ps1 | iex`. It installs into `%LOCALAPPDATA%\<tool>` and adds that install to the user `PATH`, which a new terminal picks up.
- If none of the above works because the tool has no release for this platform, tell the user and skip it.

korsai ships prebuilt for macOS (arm64, x64), Linux with glibc 2.28 or newer (x64, arm64), and Windows (x64), and carries its own `rustc`, so the project needs no nightly toolchain. On Alpine (musl) there is no prebuilt korsai: tell the user and skip it. kotachi runs wherever the JDK does, and Android builds need the Android SDK (`ANDROID_HOME`), as Gradle itself does. gokage runs the `go` command, so Go has to be installed, 1.26 or newer to build it with `go install`.

## 4. Update

- tsuka: install `@pfaulabs/tsuka@latest` with the command from the table in step 3, such as `npm install -D @pfaulabs/tsuka@latest`. A `^0.x` range in `package.json` never reaches the next minor version, so `npm update` is not enough.
- kotachi or jakiri as a Gradle plugin: change the version in `settings.gradle(.kts)`. jakiri as a Maven plugin: change it in `pom.xml`.
- korsai, kotachi, jakiri and gokage: if `brew list <tool>` succeeds, run `brew update && brew upgrade PfauLabs/tap/<tool>`. Otherwise run the installer from step 3 again. It replaces its earlier install. If `command -v gokage` is in the directory where `go install` puts it, run `go install github.com/PfauLabs/gokage@latest` instead.

Before you cross a minor version, such as 0.2 to 0.3, read the `Changed` section of the new releases at `https://github.com/PfauLabs/<tool>/releases`. If the project's scripts or CI use a flag or an output field that changed, tell the user what to adjust.

## 5. Check that it runs

Run the linter once on the project root:

```bash
npx @pfaulabs/tsuka check <dir> --format json
korsai check <workspace> --format json
kotachi check <build-root> --format json
./gradlew kotachiCheck                   # kotachi as a Gradle plugin
jakiri check <build-root> --format json
./gradlew jakiriCheck                    # jakiri as a Gradle plugin
mvn io.pfaulabs:jakiri-maven-plugin:<version>:check   # jakiri on Maven 3.9+, jakiri-maven4-plugin on Maven 4
gokage check <module or workspace> --format json
```

- Exit `0` or `1`: the setup works. `1` only means there are findings. Through Gradle, `kotachi found problems` or `jakiri check failed with exit code 1` fail the build the same way and also mean the setup works. Maven says `jakiri check failed with findings (exit code 1)` for findings and `jakiri execution failed (exit code 2)` when jakiri could not run.
- Exit `2`: the tool could not run. Read stderr. For korsai, kotachi, jakiri and gokage this is usually a build that does not compile. The first run of the first three takes about as long as a build. Fix what is in the way if it is part of the setup. If the project itself is broken, tell the user and stop.

Do not fix findings here.

## 6. Report

Tell the user, in a few lines:

- which linters you installed or updated, the versions (from and to, for an update), and where (dev dependency, Gradle plugin, Homebrew, `go install`, `~/.local/bin`);
- how many findings the first run reported, grouped by rule;
- that the `lint` skill of this plugin works through them (`/deslop-linters:lint` in Claude Code);
- if an existing codebase has many findings: a baseline (`--write-baseline <file>`, `--write-baseline=<file>` for `kotachiCheck` and `jakiriCheck`, the `baseline` goal with Maven) accepts the current ones, so that only new findings fail. Write one only if the user says so.
