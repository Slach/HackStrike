# Reporting a false positive

Each linter's repository has a false positive issue form. Report there only after the user says yes.

## 1. Build a reproduction

1. In a new temporary directory, write the fewest files that still trigger the finding, plus the project file the linter needs (`package.json` and `tsconfig.json`, `Cargo.toml`, `settings.gradle.kts` and `build.gradle.kts`, `pom.xml`, or `go.mod`).
2. Replace the project's names, strings, paths and comments with neutral ones (`Store`, `load`, `src/index.ts`), and drop everything the finding does not depend on. The issue is public: no line of the user's code goes into it unchanged.
3. Run the linter on the reproduction and check that it still reports the same rule for the same reason. If the finding goes away, put back what you cut, one piece at a time, until it returns.

If you cannot reproduce the finding outside the project, say so in the issue and describe the code in words instead of pasting it.

## 2. Write the issue

Title: `<rule>: <what the linter gets wrong>`, for example `overwide-contract: misses null passed through an any cast`.

Body, with these headings in this order, because they match the form's fields:

~~~markdown
### Rule

<rule>

### <tool> version

<output of `<tool> --version`>

### Reproduction

```<typescript|rust|kotlin|java|go>
// <path>
<code>
```

### Finding

```text
<the finding as the linter prints it for the reproduction, in the text format>
```

### Why it is wrong

<which evidence line is false and what the code really does, or what breaks when the fix is applied>
~~~

For korsai, add `### Rust toolchain` after the version when the project pins one. For kotachi, add `### JDK and Kotlin` with the output of `java -version` and the build's Kotlin version. For jakiri, add `### JDK and Gradle` with the output of `java -version` and `./gradlew --version`, or `### JDK and Maven` with `mvn --version` for a Maven build. For gokage, add `### Go version` with the output of `go version`.

Show the user the title and the body, and file it only after they approve this text.

## 3. File it

If `gh auth status` succeeds, write the body to a temporary file and run:

```bash
gh issue create --repo PfauLabs/<tool> --title "<title>" --body-file <file>
```

Give the user the issue URL that it prints.

Without `gh`, or when it is not logged in, give the user the title and the body to paste, and this link, which opens the form with the rule and version filled in (URL-encode the values):

```
https://github.com/PfauLabs/<tool>/issues/new?template=false-positive.yml&title=<title>&rule=<rule>&version=<version>
```

Once the issue exists, add its URL to the suppression's reason, so the comment can go when a fixed release ships.
