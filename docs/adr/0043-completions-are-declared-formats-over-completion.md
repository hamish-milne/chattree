# ADR 43: Completions, next edits and rewrites are declared formats over `/completion`

Status: accepted

## Context

The editor wants three things from a model, each cheap enough to run at a typing pause: **ghost text** at the cursor, a **next edit** (a change somewhere other than the cursor, which the last change calls for), and a **rewrite** of a selection by instruction. The thread's own model, conversation and cache are the wrong tool: there is one request and one answer, no tools and no reasoning, and a budget of a few hundred milliseconds. The models that do this well differ in their prompts: how the sentinels are spelled, whether the suffix comes before the prefix, whether other files have a place, and, for the next-edit models, an entire layout of their own.

## Decision

- **A completion format is a declaration**, like a dialect family (ADR 33) and a sibling of it, not one: `render(request)` makes the prompt and its stop strings and `parse(text)` makes the answer. There are three kinds: *fill-in* (the model writes what goes between a prefix and a suffix), *edit* (Sweep and Zeta: the model rewrites a window of the file and the editor diffs it) and *instruct* (any chat model, asked in a grammar of our own, below). `suggest()` is the one entry point, and the editor and the bench both go through it.
- **Our own prompt, sent to the server's `/completion`, not `/infill`.** Nothing was lost against `/infill` for any model it worked for, and it does not work for Seed-Coder (the server does not know its sentinels) and cost Sweep 1.5B 29 points. A model whose end marker the server does not know as a stop (StarCoder2's `<file_sep>`) needs the server's `--special` switch, which is server-wide for the loaded model: control tokens then appear in every output of it, so it suits a model used for completion and not a chat one. The preset that `localmodels` writes does not set it yet (parking lot).
- **The answer is text we parse, not a tool call.** Small models escape code in JSON strings wrongly, a tool schema costs prompt and latency, and a streamed call cannot be shown early.
- **Filters before anything is shown**: an empty suggestion, one equal to the text already there, one that repeats the lines after the cursor (the usual fill-in failure), a closing bracket the editor already has, and an edit that puts back what the person's last change took out (`withoutReverts`; models do this, up to 28% of answers for one, and a line in the prompt asking them not to did not help).
- **A format declares what it can use** (`files`, `multiFile`, which side the suffix is on, whether it has `/infill`), and the settings say which model is used for what: `completion: { format: ... }` on a model, `{ auto, explicit }` for one format when the person has only paused and another when they asked. The fast model is always on; the smart one is called by a key. The completion model belongs to the user's settings and not to a thread, since a completion is not part of any thread.
- **One next-edit model can do both jobs.** Sweep 7B asked for a completion (the file with a gap, the cursor in it) beat every fill-in model, and Zeta does the same although it has no fill-in format. The first target configuration was Qwen 1.5B for typing and Sweep 7B for next edits and on-demand completions, as two entries naming the same model, so one copy is loaded and the two uses can be tuned apart. Zeta is slower and weaker than Sweep 7B on every row measured.
- **Other files and notes help more than anything else measured, and are in** (the editor does not send them yet; parking lot). Other files raised a 7B model from 25% to 81% of cross-file tasks, and edit models as much. A note (a convention, or "this function is broken, use that one") works best as a comment on the line above the line being completed, which a model that ignores the top of a file cannot miss. Which files and which notes apply is chosen by an ordered list of glob patterns, automatic by default with a manual fallback.
- **What is recorded.** An accepted suggestion is a file change, and a file changed outside the chat is already told to the model (ADR 37), so the thread needs nothing new. A suggestion that was shown and not taken is not in the transcript. Completion requests have their own cost line and are not in a thread's ledger.

### The instruct format

A chat model, shown the project in a fixed layout and answering in one grammar for every job, so a completion, the import it needs, a next edit and "rewrite these lines as I say" differ only in the task:

```
<insert>TEXT</insert>          text at the cursor; empty when nothing goes there
<edit line="N">TEXT</edit>     replace line N or lines "N-M"
<edit after="N">TEXT</edit>    add TEXT after line N (0: the top of the file)
```

The prompt goes from what never changes to what always does: a fixed system message (the grammar, the tasks `complete`, `next_edit`, `rewrite` and three short examples), `<notes>`, the other files as `<file>`, the log of the person's changes as `<changes path source>` (removed lines numbered as they were, added lines as they are), `<current>` (the file as it is now, every line numbered `N|`, the cursor as `<cursor/>`), an optional reminder of the notes, and the `<task>`.

- **A line number in an answer never depends on the model applying a diff in its head**: the window is sent last, re-rendered, numbered as the file is now, and the change log is append-only so the server's prompt cache holds up to its end. A change is logged when it is finished (a pause, or the cursor leaving the line), never per keystroke.
- **One call.** The insert and the edits it needs arrive together; the editor shows the ghost text on `</insert>` and checks the edits as they come, leaving out a bad one without losing the rest. An empty insert is how a model says "nothing at the cursor", so there is no "no suggestion" tag.
- **No prefill, no forcing.** A prefill makes the model answer what the prefill says, not what it would have said (an empty insert ends its turn, `<edit` makes it begin with the changed line and copy the old text). The task tag frames the request with the same data in each: `auto` (the person paused), `complete`, `next_edit` and `rewrite` (commands). A command may spend a small thinking budget first, for a model whose template can think. No hint about renames: that is the editor's job.
- **The window is the whole file if it fits** (24,000 characters by default) and otherwise the import block and the largest window round the cursor, with the lines shown named; an edit may only name lines that were shown. Edits are checked against the file before they are offered: the lines exist, no two meet, an edit does not touch the line the insert is in, an insertion is left out where an edit rewrites its line.
- Changes carry their source (`user`, a suggestion taken, rejected for a short while) so the model can weigh them; whether this helps is not measured.

## Why

- The seam is the test of the design: the formats differ in exactly the ways a declaration has to cover, and a new model family is a new format, not a new code path.
- Measured, not assumed: [the bench log](../completion-bench.md) has the runs behind each decision above.

## Consequences

- A new fill-in model needs its sentinels and stop strings, and may need the server's `--special`; a new edit model is a new layout and parser in code.
- The editor draws a next edit or a rewrite through the proposed inline-edit API. A manifest's `enabledApiProposals` is not enough: the extension has to be named in `enable-proposed-api` in the editor's `argv.json`, and the Marketplace does not accept an extension that asks for the proposal. *chattree: Enable inline edits* makes the change with a confirmation. A build without the proposal (`CHATTREE_PROPOSED_API=0`) shows ghost text at the cursor and its own decoration for the rest. The editor also drops an inline edit that arrives while its suggestion popup has an item selected; the extension does not work around it, and the guide says so.
- Other files, notes and a thread's brief are not yet sent by the editor (parking lot).
