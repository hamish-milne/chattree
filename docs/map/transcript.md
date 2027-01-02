# `transcript/`: the model of a conversation

**Purpose.** What a conversation *is*, independent of where it is stored and who drives it: the entry types and the format version, the agent setup folded from the entries, the pinned definitions, and the pure functions that turn entries into what a model is shown. Data and functions over it; no Git, no files, no adapters, no tools. Both [`harness/`](harness.md) (which keeps a conversation in Git and runs turns) and [`providers/`](providers.md) (which turn a request into a wire format) build on it, which is why it is a layer of its own (ADR 45).

**Depends on:** `src/` only (the import rules forbid anything else). It is typechecked with no Node types, so it runs wherever JavaScript does. **Used by:** `harness/`, `providers/`, `app/`, `cli/`, `ui/`. It is not `src/`: `src/` is the codec and the Git layer and knows nothing of entries.

| File | Role |
|---|---|
| `entries.ts` | The entry types (TypeBox schemas, strict), the format version, and `EntryReader`, the reader whose state is the version (ADR 9). **Any change to what an entry may hold starts here.** |
| `setup.ts` | The agent's state folded from `agent_setup` entries; `ChangeNotAllowed` and the change classification (ADR 13, 14). |
| `definitions.ts` | Pinned definitions: tools, instructions, skills, MCP stored as name plus hash, with `blob` or `external` storage (ADR 21). |
| `context.ts` | `contextEntries`: which entries a model is shown (fresh-context markers, compactions, trims). The transcript is never rewritten; this is how it is read. |
| `context-builder.ts` | `buildContext`: entries to a provider-neutral `ModelContext` (system, instructions, turns, tools, cache hints). Pure. |
| `renderer.ts` | The text a model reads for entries with no provider equivalent. Renderer ids never change meaning. |
| `trim.ts` | Trimming a long tool result in what the model is shown, by rule. |
| `attachments.ts`, `formats.ts`, `ebml.ts` | Attachments (the host names the type; the harness never guesses) and the formats known by content (`file-type`). A WebM or Matroska file with sound and no picture is read as audio: `ebml.ts` walks its track list for that. |
| `media-spec.ts` | What a sink accepts (`MediaSpec`) and the plan for a file it does not (`planMedia`); the conversion itself is `harness/media/prepare-media.ts`. |
| `ulid.ts` | Sortable ids; history orders entries by id as strings. |

Tests are in `test/transcript/`.
