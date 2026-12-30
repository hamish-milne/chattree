/**
 * What an editor needs between its events and `CompletionService`: the person's edits as they happen go into the edit session of their file (`SessionRegistry`), a suggestion that is
 * shown is kept so that typing it out leaves the rest on screen without another request, and a suggestion that was taken is added to the
 * session as the suggestion's own change (a next edit should not be made from a change the model itself made as if the person had asked
 * for it). Nothing here knows the editor: the VS Code extension (`extensions/vscode/src/completions.ts`) feeds it and shows what it returns.
 */
import { advanceSuggestion, applyEdits, type ContextFile, type SuggestMode, type Suggestion } from "../providers/completion/index.ts";
import type { CompletionService } from "./completions.ts";
import { SessionRegistry } from "./sessions.ts";

/** A file as the editor has it. */
export interface DocState {
  path: string;
  text: string;
  /** The cursor, as an offset into `text`. */
  cursor: number;
}

export interface InlineSessionOptions {
  now?: (() => number) | undefined;
  /** The sessions the edits go into; default: a registry in memory. */
  sessions?: SessionRegistry | undefined;
  repo?: string | undefined;
  /** Other files and notes that go with a request for this file; none by default. */
  files?: ((path: string) => readonly ContextFile[] | undefined) | undefined;
  notes?: ((path: string) => string | undefined) | undefined;
  /**
   * The text of the other files of the session of a file, when the model can be given several (`CompletionService.multiFile`): called with the
   * file and the paths of the session's others, which the editor has open or can read.
   */
  members?: ((path: string, others: readonly string[]) => Promise<readonly ContextFile[]>) | undefined;
}

export interface AskOptions {
  signal?: AbortSignal | undefined;
  /** For `rewrite`: what was asked for, and the part of the text it is about. */
  instruction?: string | undefined;
  selection?: { start: number; end: number } | undefined;
}

export class InlineSession {
  readonly #service: Pick<CompletionService, "suggest"> & Partial<Pick<CompletionService, "multiFile">>;
  readonly #sessions: SessionRegistry;
  readonly #o: InlineSessionOptions;
  /** The last suggestion made for a pause, and the document it was made for. */
  readonly #marked = new Map<string, "revert">();
  #shown: { suggestion: Suggestion; doc: DocState } | undefined;

  constructor(service: Pick<CompletionService, "suggest"> & Partial<Pick<CompletionService, "multiFile">>, o: InlineSessionOptions = {}) {
    this.#service = service;
    this.#o = o;
    this.#sessions = o.sessions ?? new SessionRegistry({ now: o.now });
  }

  get sessions(): SessionRegistry {
    return this.#sessions;
  }

  /** Close the session of a file, which deletes it: the next suggestion for it is made from no recent changes, and what was shown is not shown any longer. */
  async reset(path: string): Promise<void> {
    const s = this.#sessions.sessionOf(path);
    if (s !== undefined) await this.#sessions.close(s);
    this.#shown = undefined;
  }

  readonly #now = (): number => (this.#o.now ?? Date.now)();

  /**
   * A file changed: `before` and `after` are its whole text. Returns who the change is recorded as. A change that is the suggestion on show
   * taken (all of it, or a part: the editor takes a word at a time) is the suggestion's, and what is left of it stays on show; one character
   * of it typed is the person's, and it stays on show too (the editor shrinks the ghost text). Whatever else it is, what was on show is not
   * any longer. `reloaded`: the editor read the file again from disk.
   */
  edited(path: string, before: string, after: string, reloaded = false): "user" | "assistant" | "external" | "revert" {
    const shown = this.#shown;
    this.#shown = undefined;
    const marked = this.#marked.get(path);
    if (marked !== undefined) {
      this.#marked.delete(path);
      this.#sessions.edited(path, before, after, marked);
      return marked;
    }
    let source: "user" | "assistant" = "user";
    if (shown !== undefined && shown.doc.path === path && shown.doc.text === before && shown.suggestion.edits.length > 0) {
      const [only] = shown.suggestion.edits;
      if (applyEdits(before, shown.suggestion.edits) === after) source = "assistant";
      else if (shown.suggestion.edits.length === 1 && only !== undefined && only.start === only.end) {
        const n = after.length - before.length;
        const at = only.start;
        const put = after.slice(at, at + n);
        if (
          n > 0 &&
          after.slice(0, at) === before.slice(0, at) &&
          after.slice(at + n) === before.slice(at) &&
          only.text.startsWith(put) &&
          put.length < only.text.length
        ) {
          if (n > 1) source = "assistant";
          this.#shown = {
            suggestion: { ...shown.suggestion, edits: [{ start: at + n, end: at + n, text: only.text.slice(n) }] },
            doc: { ...shown.doc, text: after, cursor: at + n },
          };
        }
      }
    }
    // Not the person's and not a suggestion taken: if the editor says the file was read again from disk (a thread or a checkout wrote it), it is
    // from outside. A suggestion is checked first, as taking one on a clean file is no reading from disk.
    const recorded = source === "user" && reloaded ? "external" : source;
    this.#sessions.edited(path, before, after, recorded);
    return recorded;
  }

  /**
   * The next change to `path` is the person going back to a point in the session, and is recorded as that (the editor reports it as an edit like
   * any other). `unmark` takes it back if the change was not made.
   */
  mark(path: string): void {
    this.#marked.set(path, "revert");
  }

  unmark(path: string): void {
    this.#marked.delete(path);
  }

  /** A suggestion that was shown was dismissed: the next one is not to be made from a state that includes it. */
  dismissed(): void {
    this.#shown = undefined;
  }

  /**
   * The suggestion for a request; undefined when a newer request replaced it. A pause that continues what the last suggestion showed is
   * answered from it, without the model.
   */
  async suggest(doc: DocState, mode: SuggestMode, o: AskOptions = {}): Promise<Suggestion | undefined> {
    if (mode === "auto" && this.#shown !== undefined && this.#shown.doc.path === doc.path) {
      const kept = advanceSuggestion(this.#shown.suggestion, this.#shown.doc, doc);
      if (kept !== undefined) {
        this.#shown = { suggestion: kept, doc };
        return kept;
      }
    }
    const session = this.#sessions.sessionOf(doc.path);
    // Changes to other files are for a model that can be given them; the session may hold them (it was made for another model).
    const several = this.#service.multiFile?.().ok === true;
    const all = session?.changes(this.#now()) ?? [];
    const changes = several ? all : all.filter((c) => c.path === doc.path);
    const others = several && session !== undefined ? [...session.files].filter((p) => p !== doc.path) : [];
    const members = others.length > 0 ? await this.#o.members?.(doc.path, others) : undefined;
    const files = [...(this.#o.files?.(doc.path) ?? []), ...(members ?? [])];
    const made = await this.#service.suggest({
      mode,
      path: doc.path,
      text: doc.text,
      cursor: doc.cursor,
      repo: this.#o.repo,
      instruction: o.instruction,
      selection: o.selection,
      changes,
      before: session?.before(doc.path),
      files: files.length > 0 ? files : undefined,
      notes: this.#o.notes?.(doc.path),
      signal: o.signal,
    });
    if (made !== undefined) this.#shown = { suggestion: made, doc };
    return made;
  }
}
