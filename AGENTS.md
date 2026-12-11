# Repository instructions

These instructions apply throughout this repository. Follow more specific
instructions in nested `AGENTS.md` files when working in their directories.

## General engineering standards

- Write modern, idiomatic, maintainable code. Prefer clear names, small cohesive
  functions, explicit data flow, and simple designs over unnecessary abstractions.
- Prefer the latest stable language features and standard-library APIs supported
  by the project's toolchains and deployment targets. Check actual support before
  using newer APIs; do not assume a compiler implements an entire standard.
- Prefer standard libraries and existing dependencies over adding packages.
  Avoid deprecated APIs, experimental features, and custom implementations of
  functionality already available in a suitable maintained library.
- Respect the versions declared in manifests and lockfiles. When an upgrade is
  needed, make it deliberate, verify compatibility, and update the related build
  configuration and documentation. Do not silently upgrade unrelated dependencies.
- Preserve existing behavior, public interfaces, file formats, and platform
  compatibility unless the task calls for changing them.
- Optimize algorithms, data layout, allocation, I/O, and rendering where it matters.
  Measure significant performance changes with representative workloads; keep
  optimizations understandable and verify they preserve correctness.
- Handle errors explicitly, validate external input at boundaries, and clean up
  resources reliably. Never log credentials or sensitive payloads.
- Keep changes focused. Preserve unrelated user edits and avoid mass formatting.
- Run checks relevant to changed code. Add meaningful regression tests for fixes
  and tests for new behavior; do not add tests that merely repeat implementation.
- Continue routine implementation and verification without asking for confirmation.
  Ask only when a material ambiguity, missing authorization, or enforced permission
  boundary prevents progress. These instructions do not override tool permissions.

## Repository layout

- `web/`: shared React and TypeScript application used by browser and desktop hosts.
- `backend/`: Python and FastAPI SQL API, connection management, and serialization.
- `backend/app/plugins/`: shared connector interfaces and plugin loading.
- `backend/plugins/`: database-specific connector implementations.
- `backend/tests/`: Python unit, API, and opt-in live database tests.
- `hosts/`: platform-specific desktop hosts. Preserve the existing languages and
  webview integrations; C++ guidance applies wherever C++ is present or introduced.
- `scripts/build.ps1` and `scripts/start-dev.ps1`: documented build and development
  entry points. Check actual scripts and manifests before choosing commands.

## C++

- Use modern C++ and the newest stable standard supported across the required
  compilers and standard libraries. Declare the standard explicitly in the build;
  avoid draft-standard flags and compiler extensions unless the project needs them.
- Prefer the standard library: containers, algorithms, ranges, `std::span`,
  `std::string_view`, `std::optional`, `std::variant`, `std::expected`, `std::chrono`,
  `std::filesystem`, and formatting facilities where supported and appropriate.
- Use RAII and value semantics. Prefer the Rule of Zero and automatic storage;
  use `std::unique_ptr` for exclusive ownership and `std::shared_ptr` only for
  genuine shared ownership. Avoid owning raw pointers and manual `new`/`delete`.
- Make ownership and lifetimes explicit. Treat references, spans, and string views
  as non-owning; never return dangling views or capture objects beyond their lifetime.
- Use const correctness, scoped enums, strong types, `constexpr`, and `[[nodiscard]]`
  where they communicate real guarantees. Use concepts for meaningful constraints.
- Prefer composition and focused interfaces. Avoid macros where language features
  suffice, C-style casts, unnecessary inheritance, and clever template machinery.
- Follow the component's error-handling policy. Preserve exception safety and use
  `noexcept` only when correct. Check bounds, conversions, overflow, and input sizes.
- Use scoped locks and structured thread ownership, such as `std::jthread` where
  supported. Avoid detached threads and unsynchronized shared mutable state.
- Enable the project's compiler warnings and static analysis. For relevant native
  changes, use available sanitizers and exercise supported target builds.

## Python

- Write idiomatic Python following PEP 8 and the surrounding code's conventions.
  Keep functions cohesive, imports explicit, and public interfaces documented.
  Prefer straightforward iteration and comprehensions over clever expressions.
- Preserve the documented Python 3.10+ minimum until an explicit upgrade updates
  runtime requirements, tooling, and documentation together. Check syntax and API
  availability against that minimum, not just the locally installed interpreter.
  For example, `asyncio.TaskGroup` and `asyncio.timeout` require Python 3.11+;
  `type` aliases and type-parameter syntax require Python 3.12+.
- Annotate new and changed function parameters and return values. Prefer built-in
  generics (`list[str]`), union syntax (`str | None`), and `collections.abc` types
  for abstract inputs. Use concrete return types where practical. Keep `Any`,
  casts, and type-checker suppressions narrow and justified; hints do not validate
  runtime input.
- Use dataclasses for internal records and the existing Pydantic models for API
  validation where appropriate. Use protocols for useful structural interfaces;
  preserve the existing connector contracts. Avoid mutable default arguments,
  shared mutable class attributes, and unnecessary inheritance or metaclasses.
- Prefer `pathlib`, context managers, `tempfile`, and standard-library utilities.
  Specify text encodings explicitly, normally UTF-8. Use timezone-aware datetimes
  for instants and monotonic clocks for elapsed time; preserve timestamp precision
  and existing wire formats.
- Catch specific exceptions where recovery or translation is possible. Preserve
  causes with `raise ... from error`; keep broad catches at deliberate isolation
  boundaries. Do not silently swallow failures or use assertions to validate
  external input. Keep client errors useful without exposing credentials or internals.
- Manage files, cursors, connections, locks, and tasks with explicit ownership and
  reliable cleanup on success, failure, and cancellation. Prefer context managers
  or `try`/`finally`; avoid relying on garbage collection for resource release.
- Keep FastAPI handlers thin and business logic independently testable. Validate
  requests at the boundary, preserve response contracts, and use application
  lifespan hooks for resources. Avoid introducing import-time I/O or hidden mutable
  global state; pass dependencies explicitly.
- Keep blocking database and filesystem work off the async event loop. Use the
  existing thread-pool integration or synchronous FastAPI handlers as appropriate;
  directly calling a synchronous helper inside `async def` does not offload it.
  Respect each driver's connection and cursor thread-safety requirements.
- Give concurrent work an owner, bounded concurrency, timeouts, and a shutdown
  path. Propagate cancellation after cleanup. Prefer structured task groups when
  the supported runtime permits them. Cancelling an await does not necessarily
  stop a worker thread or database query; use driver-supported timeouts/cancellation.
  Protect shared state explicitly rather than relying on the GIL.
- For application-generated SQL, bind values with driver parameters and compose
  identifiers using connector-supported quoting or allowlists. Preserve the SQL
  notebook's intended user-submitted SQL behavior and existing execution policies.
  Make transaction/autocommit behavior explicit, preserve engine-specific semantics,
  and bound result retrieval and serialization to avoid unbounded memory use.
- Treat imported files, plugin configuration, and subprocess arguments as external
  input. Avoid `eval`, `exec`, and untrusted pickle data. Prefer subprocess argument
  lists without a shell, check exit status, and use timeouts where appropriate.
  Use module loggers and parameterized logging; redact secrets and sensitive data.
- Use an isolated virtual environment and its interpreter for installs and checks
  (`python -m pip`, `python -m unittest`). Preserve `backend/requirements.txt` and
  `backend/requirements-dev.txt` as the current dependency sources. For new Python
  packages, prefer `pyproject.toml` metadata and tool configuration; do not migrate
  this project or add competing dependency managers as incidental cleanup.
- Use configured formatters, linters, and type checkers when present. Do not assume
  Ruff, mypy, Pyright, or pytest is installed. Adopt tooling deliberately with
  version-compatible configuration and documented validation commands.
- Extend the existing `unittest` and FastAPI test coverage for changed behavior,
  including invalid inputs, error paths, resource cleanup, and connector differences.
  Keep tests deterministic and isolated from real credentials and services; use
  temporary directories and mock external boundaries. Keep live database tests
  explicitly opt-in. Measure performance changes with representative workloads.

References: [PEP 8](https://peps.python.org/pep-0008/),
[typing guidance](https://typing.python.org/en/latest/reference/best_practices.html),
[Python packaging](https://packaging.python.org/en/latest/guides/writing-pyproject-toml/),
[asyncio tasks and cancellation](https://docs.python.org/3/library/asyncio-task.html),
[FastAPI concurrency](https://fastapi.tiangolo.com/async/), and
[subprocess handling](https://docs.python.org/3/library/subprocess.html).

## React and TypeScript

- Use modern functional components, hooks, and strict TypeScript. Prefer explicit
  domain types and discriminated unions; avoid `any`, unsafe assertions, and
  duplicated state that can be derived from existing data.
- Prefer `useReducer` and typed action-based reducers for related state transitions,
  complex interactions, editor workflows, and undo/redo. Keep reducers pure and
  immutable, make actions describe intent, and handle action types exhaustively.
  Keep `useState` for simple independent local values.
- Use React Actions and `useActionState` where supported and appropriate for async
  submissions, pending state, and errors. Keep side effects out of reducers and
  render functions; Actions do not require introducing a server-rendering framework.
- Optimize rendering proactively through local state, focused components, narrow
  subscriptions, stable keys, structural sharing, and avoiding broad context updates.
- Use `React.memo`, `useMemo`, and `useCallback` where they prevent meaningful repeated
  work or stabilize identities consumed by memoized components and hooks. Profile
  expensive views and interactions; do not blanket-memoize trivial expressions.
- Keep memoization dependencies complete and correct. Never rely on memoization for
  correctness or hide stale closures by suppressing hook dependency lint rules.
  If React Compiler is enabled, account for its optimizations before adding manual ones.
- Prefer derived values and event handlers over effects that synchronize React state.
  Use effects for external systems, with proper cleanup and cancellation; guard
  against stale async results and make effects safe under Strict Mode.
- For large lists and editor canvases, consider virtualization, incremental updates,
  batching, and workers for expensive computation. Use transitions or deferred values
  for non-urgent updates when they improve responsiveness; they do not reduce CPU work.
- Preserve accessibility: semantic HTML, labels, keyboard support, focus handling,
  and understandable loading, empty, and error states.
- Keep browser and native-host behavior consistent. Preserve the desktop bridge,
  Python API integration, settings persistence, and cleanup of subscriptions.
- Test user-visible behavior and reducer transitions. Use existing component tests
  and end-to-end coverage for important workflows; verify performance claims with
  React profiling or browser performance tools.

## Validation commands

Run commands from the indicated directory and choose checks relevant to the change.
Check package scripts before invoking them; not every frontend has the same scripts.

- Repository root: `pwsh ./scripts/build.ps1 -Target React` builds the frontend;
  `-Target Native` builds the current platform's host using the existing bundle;
  the default target builds both. Use supported platforms and installed prerequisites.
- `web/`: `npm run typecheck`, `npm test`, and `npm run build`. There are currently
  no `lint` or `test:e2e` scripts; do not invoke nonexistent commands.
- Python setup from the repository root, when needed: `python -m venv backend/.venv`,
  then `backend/.venv/Scripts/python -m pip install -r backend/requirements-dev.txt`
  on Windows; use `backend/.venv/bin/python` on macOS/Linux.
- `backend/`: `.venv/Scripts/python -m unittest discover -s tests -v` on Windows,
  or `.venv/bin/python -m unittest discover -s tests -v` on macOS/Linux. Use the
  established environment rather than recreating it for every check.
- Live database tests require the configured test database and explicit
  `SQL_LIVE_TEST=1` or `QUESTDB_LIVE_TEST=1` opt-in. Follow `README.md` for their
  connection settings; report skipped integration coverage separately.
- For C++, use the component's actual build system and test targets; inspect them
  before choosing commands. Do not introduce a new build system just to run checks.
- Report checks performed, failures, and any checks that could not run. Documentation
  or instruction-only changes do not require application builds or test suites.
