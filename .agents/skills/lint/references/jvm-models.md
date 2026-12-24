# Shared JVM library models (`deslop-jvm-core`)

`kotachi` and `jakiri` share [`deslop-jvm-core`](https://github.com/PfauLabs/deslop-jvm-core), so framework root detection, reflective member/expression references, external resource scanning, and model configuration work the same way in both tools.

Never edit `<tool>.toml` (`kotachi.toml` / `jakiri.toml`) or the `<tool> { }` block in `settings.gradle(.kts)` without asking the user, but suggest these built-in mechanisms when they fit better than repeated inline suppressions — especially when a finding's `legit_if` names an unrecognized custom annotation.

## Built-in packs & meta-annotations

- Both tools ship more than 40 built-in JVM/Kotlin ecosystem packs covering Spring (Core/Web/Data/AI/Retry/Security/Batch), Resilience4j, Kora, Jakarta EE, Micronaut, Quarkus, Hibernate/JPA, Jackson, Gson, Moshi, MapStruct, Bukkit/Paper, JUnit, Mockito, Kotlin stdlib/coroutines/serialization, Koin, Kotest/MockK, Clikt, Ktor, Firebase, Android/Room/Compose, and Gradle. jakiri also has one for GraalVM Native Image.
- Root detection uses a positive allowlist with transitive composed meta-annotation resolution (`meta_annotations = "all"` by default; `"project"` restricts expansion to project-declared annotations, `"off"` disables it).
- Disable individual built-in packs with `disable_models = ["spring", ...]` in `<tool>.toml` or `disableModels` in the Gradle settings block.

## Extending models

Prefer adding project-specific or internal framework annotations in `<tool>.toml` (inline `[models.<section>]` or external TOML files via `[models] files = ["..."]` with glob support, or `<tool> { modelsFiles; disableModels; metaAnnotations }` in `settings.gradle(.kts)`) instead of repeating per-declaration suppressions:

- **`[models.roots]`**
  - `entry_annotations`: marks the annotated type and its framework-facing members live (e.g. RPC/event handlers, scheduled tasks, controllers).
  - `instantiated_annotations`: DI-managed beans (e.g. `@Component`, `@Service`, `@Repository`, `@Singleton`, Koin `@Single`/`@Factory`); keeps the type and constructors live while unused `public` helper methods are still checked.
  - `binding_annotations`: framework-bound fields, accessors, or callbacks that come alive with their enclosing type.
  - `entry_supertypes`: framework base classes/interfaces whose subclasses are instantiated reflectively.
  - `member_ref_attributes`: `"fqcn#attr"` entries whose string values name reflective target members (e.g. Resilience4j `fallbackMethod`, `@Bean(initMethod)`, JUnit `@MethodSource`).
  - `expr_ref_attributes`: `"fqcn#attr"` entries holding SpEL expressions that reference `@bean.member`, `#root.target.*`, or `T(pkg.Type).*`.
- **`[models.reflection]`**
  - `payload_param_annotations`: parameter annotations whose types are read reflectively (exempt from `write-only-state`).
  - `serializer_type_annotations`: serialization markers whose properties are read reflectively without rooting otherwise unused classes.
  - `instantiated_supertypes`: supertypes instantiated by reflection or frameworks.
  - `proxy_type_annotations`: AOP/proxy markers (e.g. `@Transactional`, `@Async`, `@Retryable`, `@PreAuthorize`, `@Validated`) that require proxyable types/methods.
- **`[models.async]`** — `blocking_calls`, `non_blocking_calls`, and `blocking_schedulers` for `blocking-in-async`.
- **`[models.time_in_test]`** — `clocks` and `sleep` for `time-in-test`.

## Shared external scanners & module exclusions

- **External resources & schemas:** both tools scan `META-INF/services/*`, `META-INF/spring.factories`, `META-INF/spring/*.imports`, `plugin.yml`/`paper-plugin.yml`, XML/YAML/properties configs, and GraphQL schemas (`*.graphql`, `*.graphqls`, `*.gql`) so reflective entry points and schema-backed fields stay live.
- **Mixed-JVM bytecode:** compiled sibling `.class` directories (Kotlin/Java/Groovy/Scala) are scanned directly for exact type, method, field, and implementor references so cross-language callers do not cause false positives.
- **Excluding non-production modules:** `exclude` (`:benchmarks`, `:samples`) skips excluded modules cleanly while preserving liveness for shared production code they depend on.
