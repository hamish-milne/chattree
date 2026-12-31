# ADR 44: Edit sessions are a ledger of text, one for each file, kept outside the project

Status: accepted

## Context

A next-edit model is shown what the person has just changed. That history was one list in memory for every file, forgotten by count (8) and by age (ten minutes), and lost at a restart. It could not say who made a change, could not be shown or corrected, and could not take several files.

## Decision

- **An edit session is a ledger and a window.** The ledger holds every change in order (the file before and after, when, who made it, and files joining and leaving as events); the window is the latest few the prompt is made from (eight of the last ten minutes). A session is *active*, *paused* (it keeps what it has and takes no edits) or *closed*, and a closed session is a deleted one.
- **One session for each file**, made at its first edit. A file can be added to another file's session, which moves it, and its earlier history stays behind (by design); the session it left is deleted if it is empty. Opening a file resumes its session; closing all of a session's files pauses it. Adding several files to one session needs a format that is shown changes to several files (`multiFile`).
- **Changes come from the editor's own document-change events**, so they include unsaved edits and what a formatter does. Each is marked `user`, `assistant` (a suggestion taken, whole or a word at a time), `external` (the file was read again from disk while it was open, or differs from the ledger when it opens) or `revert` (going back to a point). The prompt calls an assistant change a suggestion and the others the person's. A rejected suggestion is a prompt signal and has no row.
- **The ledger holds text, not commits.** A thread that changes files needs no special case: the file is read again, and the difference is an `external` change. Git is not the store (a commit per change would touch the person's index and hooks, and the models are shown line changes, not snapshots); tying a session to a start commit would only be for exporting it, and is not built.
- **Persistence** is one JSON-lines file for each session in the editor's per-workspace storage (not in the project), written after a short debounce (the shared append-only writer, `src/jsonl.ts`, which the request journal also uses), restored paused at startup. The ledger keeps 10,000 changes and 20 million characters at most (a change holds the whole text after it), and a file over a million characters is not tracked.
- **A file is its path as the editor writes it** (`asRelativePath`: from its folder, and from the folder's name when several are open), and follows a rename or move made in the editor (`EditSession.rename`, a `rename` line in the file). VS Code has no persistent file id; a move outside the editor looks like one file gone and another made, and is not followed. An untitled file has an in-memory session only.
- **Going back to a point** is one `WorkspaceEdit` of minimal edits over every file of the session, so the editor's undo takes it back, and it is recorded as a new `revert` change, not as a rewind: nothing is lost and the prompt shows it as the person's. The **Edit session** panel shows the ledger as a timeline with a box round the window, chips for the files, and an add list.

## Why

- Text is what a prompt is made of, and it survives anything done to the files: a checkout, an agent, a formatter.
- One session for each file keeps the common case with nothing to manage, and the cross-file case explicit.
- The ledger is append-only and never rewound, so there is nothing to lose by going back.

## Consequences

- A change made to a file while it is closed is seen once, when it opens. Formatter and save-action edits count as the person's (the editor says who made a change only for an undo or a redo). A write that has not settled is lost in a crash (about a second).
- Whether a disk reload is told from typing by the document not being unsaved and the change not being an undo or a redo is a heuristic that has not been tried in a real editor (parking lot).
- The guide describes the panel; `docs/map/providers.md`, `app.md` and `vscode.md` say where the code is.
