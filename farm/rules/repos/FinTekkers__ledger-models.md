# FinTekkers/ledger-models — repo rules

The shared protobuf model library every FinTekkers service depends on.

## Tech stack

- Protocol Buffers — golden source definitions in `ledger-models-protos/`
- Language implementations: Java, Python, Rust, JavaScript/TypeScript,
  all generated from the proto files.

## Build & test

- **All languages at once:** `scripts/checks/test.sh` is the check Horizon
  runs (main's copy). Run it before pushing.

- **Compile protos:** `./compile.sh` at the repo root — regenerates code for
  all languages. Requires `protoc` (`brew install protobuf`, verify with
  `protoc --version`).
- **Java:** `cd ledger-models-java && ./gradlew test` (Gradle needs JDK 17;
  on a Mac prefix `JAVA_HOME="/opt/homebrew/opt/openjdk@17"`).
- **Python:** `cd ledger-models-python && python -m pytest` (use a venv).
  Service integration tests are skipped unless
  `FINTEKKERS_INTEGRATION_TESTS=1`; never set it against the live ledger
  (127.0.0.1:8082). `./compile.sh` runs them only with `--integration`.
- **Rust:** `cd ledger-models-rust && cargo test`
- **JavaScript:** `cd ledger-models-javascript && npm test`

## Project structure

- `ledger-models-protos/` — golden source:
  `fintekkers/models/` (position, security, portfolio, price, …),
  `fintekkers/requests/` (request/response messages),
  `fintekkers/services/` (gRPC service definitions).
- `ledger-models-java|python|rust|javascript/` — per-language
  implementations; the JS one publishes as `@fintekkers/ledger-models` on npm.

## Workflow after proto changes

1. Edit proto files in `ledger-models-protos/`.
2. Run `./compile.sh` to regenerate all language bindings.
3. Fix any compilation errors in language-specific code.
4. Run the tests in ALL languages — every implementation must stay in sync.
5. Only then mark the task complete.

## Constraints

- Never make breaking proto changes without explicit PM approval; downstream
  services consume published releases.
- Every new model/field needs an ADR (Architecture Decision Record) in this
  repo explaining the design rationale.
- Ensure backward compatibility or coordinate breaking changes.

## The shared library ("Models first")

Services are told to fix shared behaviour here rather than work around it
(project rules, "Models first"). When an item lands here:

- **Same behaviour in every language.** A fix in one language's wrappers
  or serializers goes into all four unless the item says why not (e.g.
  Python and JS already create a nested Price UUID; Java did not).
- **Null-safe serialization.** Unset UUIDs, decimals and dates in
  `ProtoSerializationUtil` and its counterparts must not throw NPEs or
  `DateTimeException`: return unset, or raise a typed error naming the field.
- **Input errors are typed.** Validation failures (bad or missing fields)
  use a distinct exception from state errors (e.g. no lots to reduce), so
  services can map them to INVALID_ARGUMENT versus FAILED_PRECONDITION.
- **Validation returns field-level violations** that a service can return
  as-is, so services stop copying the rules.
- **Proto comments are the spec** for meaning, units and formulas. Change
  them deliberately and in the same change as the code.

## Releases

Merging is not releasing. Horizon's Deploy step tags the merged commit with
the next patch version (`vX.Y.Z`), which runs the publish workflows
(crates.io, PyPI, npmjs, GitHub Packages, Maven Central). Consumers pick it
up at their next dependency update. They declare a minimum version and
raise it only when their code uses something first released in a newer
version. Don't edit version numbers by hand.

