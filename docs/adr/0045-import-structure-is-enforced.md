# ADR 45: Import structure is a tree of directories, enforced by a tool

Status: accepted (the rules and the first cleanup are in; the tree is being built, see Consequences)

## Context

`docs/map/index.md` drew the layers (`src` below `harness` and `providers`, those below `app`, that below `cli` and `ui`) and said dependencies point down. Nothing checked it, and a review of the import graph on 2027-01-01 found:

- No cycle of run-time imports, but 75 cycles made of type imports, which joined the CLI (25 files), the harness (18) and five pairs into large components.
- `providers/` and `harness/` imported each other (34 imports from the adapters into the harness), against the documented rule that adapters do not know the transcript. What they used was 12 files and 2,400 lines of pure types and functions over the entries: the contract, with no home of its own.
- Every module's public surface was every file in it: outside code imported 48 of the harness's 86 files.

## Decision

- **The code is a tree.** Each system and subsystem is a directory; an `index.ts` in it defines what the rest of the code may import from it, and nothing else in it is imported from outside. Files inside a subsystem import their siblings directly, never through their own index. Where two files really do need each other, the cycle stays inside one subsystem, and only there.
- **The transcript model is a top-level system.** The types and pure functions over entries that adapters need (entries, agent setup, definitions, context building, rendering, attachments, media specs) move out of `harness/` into `transcript/`, a layer beneath both `harness/` and `providers/`. This removes the `providers` ↔ `harness` cycle by giving the contract a place, and the layering rule becomes checkable.
- **The rules are enforced by `dependency-cruiser`** (`pnpm deps`, in CI and the commit gates; `.dependency-cruiser.mjs`): the layers of `docs/map/index.md` as forbidden dependencies, no cycle of value imports, no cycle at all, no import that does not resolve. Violations that exist when a rule is added are recorded in `.dependency-cruiser-known-violations.json`, which may only shrink (`pnpm deps:baseline` rewrites it). Imports only through an index are added as each index is made.
- **TypeScript project references (`composite`) follow, one system at a time,** starting with a spike on `src/`. They forbid a cycle between systems at the compiler and give each system its own incremental build. They do not restrict which files of a referenced project are imported, so the index rule stays with the tool.
- **Tests, tools and benchmarks are outside the rules** and may import any file.

## Why

- A layering nobody checks drifts, and a cycle is cheaper to refuse than to untangle later.
- A narrow seam at every level is what lets a subsystem be read, changed or replaced without reading its neighbours, and an index file is the smallest way to say what the seam is.
- The tool can tell a type import from a value import, so a type cycle (a tie between files) and a value cycle (a load-order bug) are two rules of different weight.

## Consequences

- `typescript` is at least 7.1, the first 7.x `dependency-cruiser` reads; `dependency-cruiser` is a dev dependency (`docs/map/dependencies.md`).
- Done on 2027-01-01 and 2027-01-02: the CLI, the small pair cycles and the harness cycle are broken (only `cli/engine.ts`, `registry.ts` and `turn.ts` still refer to each other, by type), dead exports are gone, the rules are in, and the transcript model is its own top-level layer (`transcript/`: entries, setup, definitions, context building, the renderer, attachments, media specs; 12 files). The baseline holds 3 known violations: the CLI trio's type cycle and one `app` import of `ui`.
- To do, in order: an `index.ts` for each top-level system, then project references, then the subsystem directories inside `harness/` and the split of `conversation.ts`.
- `docs/map/index.md` becomes the description of the tree once the directories exist.
