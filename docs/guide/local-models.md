# Local models

chattree can run models on your own machine through llama.cpp's `llama-server`. A background host starts the server, downloads models you name, and keeps the ones you use loaded. It is configured in the user settings file under `local_models`.

## The host

`chattree models start` starts a detached host that outlives your sessions; sessions find it, start it if needed, and never stop it. `chattree models stop` does. The first start offers to install llama.cpp: it shows the release tag, the download URL, the size and the hash, and installs only after you agree (`-y` agrees). Hashes are recorded on first fetch and checked at every start, so a binary that changes under you is noticed. There is no implicit "latest".

| Verb | Does |
|---|---|
| `start`, `restart`, `stop` | Control the host. |
| `status`, `logs` | What is running; the host's log, which starts with the full llama-server command line (absolute paths). |
| `list`, `info <name>` | The models you configured; files, settings and the sampling a model will run with, and where each value came from. |
| `pull [name...]` | Download model files (`--force` fetches again). |
| `rm <name>`, `prune` | Delete a model's files; delete recorded files no configured model uses. |
| `update` | Look for a newer llama.cpp. |

## Configuring models

In the user settings file (`chattree settings edit`), under `local_models`:

```yaml
local_models:
  llama_cpp: { tag: b12110, backend: auto }     # the llama.cpp release to run; `chattree models update` picks the newest
  hf_token_env: HF_TOKEN                        # name of a variable holding a Hugging Face token, for repositories that need one
  server: { port: auto, models_max: 1 }         # how many models stay loaded at once (least recently used is evicted); `args: ["--cache-reuse", "64"]` adds command-line arguments to llama-server itself (a change restarts it)
  defaults: { ctx_size: 16384 }                 # settings for every model
  models:
    qwen:
      hf: "Qwen/Qwen3-8B-GGUF:Q4_K_M"           # a Hugging Face repository and quantisation; or `url:` for a direct file
      ctx_size: 32768
      sampling: { temperature: 0.7, top_p: 0.8 }
      sampling_thinking: { temperature: 1.0, presence_penalty: 1.5 }   # over `sampling`, for a request in thinking mode; `sampling_non_thinking` likewise
```

A model gives exactly one of `hf` (with an optional `file` to name the exact file, and `revision`) or `url`. Optional keys include `sha256` (the file must match), `mmproj` (the projector for a vision model), `aliases`, `description`, `load_on_startup`, `dialect` (below), `tool_convention` (`full`, the default, or `flat` for a model that only copes with flat tool arguments), and the llama-server settings `ctx_size`, `n_gpu_layers`, `flash_attn`, `threads`, `parallel`, `cache_type_k`, `cache_type_v`, `sleep_idle_seconds` (unload after idling), `speculative` (speculative decoding; changes speed, not output), and `options` (any other llama-server option by its long name without dashes). `chattree models info <name>` shows what a model will run with.

`sampling` is what the server uses by default. A model that thinks is usually run hotter than the same model answering at once, and the server cannot tell the modes apart, so `sampling_thinking` and `sampling_non_thinking` (the same keys, laid over `sampling`) are never written to the server's settings: a client that knows its request's mode sends them with it. So far that is the completion bench (`tools/exec-bench.ts`: its `-think` arms use `sampling_thinking`; the other arms use `sampling_non_thinking` if there is one and are otherwise greedy); agent threads still pin `sampling` only.

## Using a model

In the editor's settings, *Providers* has an **Add a provider** button for **Local models**; in a file, add a `local-models` provider to `harness.yml` (`{ $tag: local-models }`). Either way, name a model from your settings. The provider has no address of its own: its models are the ones in the `local_models` section of your settings file, which the editor reads when it starts and again when the file changes. With none there, the provider shows an error, not an empty list. In the history a model is recorded as `name@hash8`, the first eight hex digits of its file's SHA-256, so a changed file under the same name shows up as a model change.

Sampling (temperature, top-p, and so on) comes from your settings, and where you give none, from the model's own metadata. It is copied into the thread's setup when the model is chosen, so the history records what was used.

Local models are free in the ledger (an explicit zero, not unknown).

## Prompt formats

Some models do better when chattree writes the prompt and reads the reply itself instead of using the server's chat template (reasoning between tool calls can decide whether a task succeeds). How chattree talks to a model is the provider's business and the settings', so the model's entry in `local_models` has one key for it, `dialect`, and sessions never see it. Not said, chattree finds the dialect from the model's name (the entry's, then the repository's, then the file's) and uses the server's chat template when it knows none; `chattree models info` says which. `dialect: jinja` asks for the server's own chat template and engine, `dialect: gemma` (or `harmony`, `qwen-xml`, ...) for one of ours, with `dialect_options` for tuning, and `dialect: { template: ./chat.jinja }` for the server's engine with a template file in place of the model's own (a relative path is relative to the settings file). Changing the dialect changes the prompt the server sees, so it is a cache-breaking change. A thread's own `dialect` setting, if it has one, still comes first. See [Dialects](../extending/dialects.md) if you want to write one.

An entry can also say how the model thinks, `thinking: optional | always | never` (can be run either way; thinks whatever it is asked; has no thinking mode). It is reported to clients with the rest of the model's information, so that a client can warn (an autocomplete model has to answer without thinking) or skip: the completion bench does not run the thinking arms of a `never` model, nor the plain arms of an `always` one.

A model used for code completion has a `completion` block, which says how a client that completes code (autocomplete, next edit) talks to it: `format` is one of the completion formats by id, for every request or `{ auto, explicit }` to use one when the person has only paused (`auto`) and another when they asked for something (a completion, a next edit, a rewrite: `explicit`; a side left out takes the other), and `thinking` says whether a completion request lets the model think (not said: no, since thinking has not made a model better at completing code here and makes the wait several times as long). Measured so far (`docs/parking-lot.md`): Gemma 4 does best with its blocks, `instruct`, whatever the request; Qwen3-Coder does far better on edits with calls, `instruct-tools`:

```yaml
gemma4-26b:
  completion: { format: instruct }
qwen3-coder-30b:
  thinking: never
  completion: { format: { auto: instruct, explicit: instruct-tools } }
```

The completion service and the bench read it (`--model NAME` with no format uses it, and the thinking arms of a model with `completion.thinking` off are not run); a completion that thinks is not supported by the service yet.

**Bounding the thinking.** A request can carry the model setting `reasoning_budget` (tokens). On the server's chat template the server keeps it. With a `dialect`, chattree keeps it, because the server cannot count thinking that the prompt itself opened (the prompt ends in `<think>`): the first request is cut at the budget, and if the model is still thinking then, a second request writes the end of the thinking and goes on from there, as one answer (the server's prompt cache makes the second cheap). `max_output_tokens` stays the whole limit, thinking included, so set it to the budget plus the reply you want. It does nothing for a dialect whose model does not think.

## Code completion setups

Four setups came out of the completion bench (`tools/exec-bench.ts`; the results and what they were run on are in `docs/completion-bench.md`). All were measured on one RTX 4070 Ti Super with 16 GB, every layer on the GPU, and each model at the quantisation named below, so the latencies are comparable and a smaller card or a lower quantisation will move them. Fill-in is 63 single-file tasks and next edit is 44 edits (33 renames, 11 call-site changes), scored by whether the code runs and passes its tests.

![Latency against the share of tasks that work: fill-in tasks (left) and next-edit tasks (right), every model with its quantisation](../images/completion-final-2026-12-01.png)

| Setup | For | Fill-in works, median | Next edit works, median |
|---|---|---|---|
| **Sweep 1.5B** (Q8_0) alone | Constrained machines: one small model for both | 78%, 448 ms | 89%, 471 ms |
| **Sweep 7B** (Q8_0) alone | Bigger cards: the same, better | 95%, 503 ms | 91%, 1,101 ms |
| **Qwen2.5-Coder 1.5B + Sweep 7B** (both Q8_0) | Fast typing, and the smart next edit when asked | 86%, 87 ms (Qwen) | 91%, 1,101 ms (Sweep) |
| **Gemma 4 26B-A4B** (Q3_K_M), optionally **with Qwen2.5-Coder 1.5B** | One model for completion, next edit, chat and agent work; Qwen in front for the fastest typing | 85%, 308 ms (86%, 87 ms with Qwen) | 95%, 474 ms |

Sweep is asked for a fill-in as a completion (the file with a gap and the cursor in it), which is why it needs no second model; a Sweep model's own next-edit format is what the "next edit" column measures. Sweep 7B at Q4 for an 8 GB card is expected to work but is not measured yet (`docs/parking-lot.md`). Gemma is not set to think for completions (`completion.thinking` is off unless said): thinking made it slower by about nine times and no better. Each entry below goes under `local_models.models`; the `hf` values are the GGUF repositories you use (the quantisation after the colon is the one measured). `server.models_max` must be at least the number of models kept loaded at once, or the least recently used is unloaded for the next request.

**Sweep 1.5B alone**

```yaml
local_models:
  models:
    sweep:
      hf: "<Sweep next-edit 1.5B GGUF repository>:Q8_0"
      completion: { format: sweep-next-edit-1.5b }
completions: { auto: sweep }
```

**Sweep 7B alone**

```yaml
local_models:
  models:
    sweep:
      hf: "<Sweep next-edit 7B GGUF repository>:Q8_0"
      completion: { format: sweep-next-edit }
completions: { auto: sweep }
```

**Qwen2.5-Coder 1.5B for typing, Sweep 7B for next edit**

```yaml
local_models:
  server: { models_max: 2 }
  models:
    qwen-coder-1.5b:
      hf: "<Qwen2.5-Coder 1.5B base GGUF repository>:Q8_0"
      completion: { format: qwen2.5-coder }
    sweep:
      hf: "<Sweep next-edit 7B GGUF repository>:Q8_0"
      completion: { format: sweep-next-edit }
completions: { auto: qwen-coder-1.5b, explicit: sweep }
```

**Gemma 4 26B-A4B for everything**

```yaml
local_models:
  models:
    gemma4-26b:
      hf: "<Gemma 4 26B-A4B instruct GGUF repository>:Q3_K_M"
      thinking: optional                     # a chat or agent thread may think; a completion does not (below)
      sampling: { temperature: 1.0, top_p: 0.95, top_k: 64 }    # the model card's; the bench ran its completions with these
      completion: { format: instruct }       # blocks, for the pause and for what the person asked for; thinking off (the default)
completions: { auto: gemma4-26b }
```

Add the Qwen entry from the third setup, `server: { models_max: 2 }` and `completions: { auto: qwen-coder-1.5b, explicit: gemma4-26b }` for the Gemma and Qwen pair; Qwen then answers the pause, and Gemma the next edit and the rest. For chat and agent threads Gemma is an ordinary `local-models` provider model (see "Using a model"). `completions` names the model for a pause in typing (`auto`) and the one for what the person asks for (`explicit`, which is `auto` when not said); each model's `completion.format` says how it is asked. The editor's completion service reads them: it finds the model host, waits out the pause, drops a request a newer one replaces, and never lets a completion think. The completion bench reads them too, and the VS Code extension uses the service (see "Code completion in VS Code"). `max_tokens`, `edit_tokens`, `debounce_ms` (default 150) and `timeout_ms` are the service's other settings.

## Code completion in VS Code

With a `completions:` section in the settings file the extension offers ghost text at a pause in typing (the `auto` model) and on **Complete here** (the editor's inline-suggest key; the `explicit` model). A model whose format can say what else must change gives a **next edit** (`Alt+\`, or *chattree: Suggest the next edit*), and **Rewrite** (`Ctrl+Alt+K`, `Cmd+Alt+K` on a Mac) takes an instruction for the selection or the lines at the cursor (an instruct format only: a fill-in or edit format cannot rewrite). An edit at the cursor is ghost text; one anywhere else (and a rewrite, and a next edit) is an inline edit, which the editor draws as the lines it changes, and `Tab` takes it. The extension needs VS Code's proposed inline-edit API for that, which VS Code allows an extension only when it is named in `enable-proposed-api` in its runtime arguments (run *chattree: Enable inline edits* to add it: it shows the exact change first, and VS Code must then be quit and started again); built with `CHATTREE_PROPOSED_API=0` (and without `enabledApiProposals` in its manifest) it falls back to ghost text and a one-line preview of ours, `Tab` to take and `Esc` to drop. The extension keeps your recent edits (typing in one place counts as one) and gives them to the model for a next edit, and marks the ones that were a suggestion you took. `chattree.completions.enabled` turns it all off; the log (*chattree: Show log*) says why nothing is offered. A request holds the file and your recent edits only: other open files and notes are not sent.

**Edit sessions.** The edits the model is given are kept in an *edit session*, one for each file you edit, made at its first edit and kept in the editor's storage for the workspace (not in your project, so there is nothing for git to see), so they are there again after a restart. A session is paused while its file is closed and taken up when it opens; if the file changed while it was closed (a checkout, another program), the difference is noted as an outside change when it opens, and so is a file that the editor reads again from disk while it is open (a thread writing it, a switch of thread, *Revert File*). Each change is marked by who made it: you, a suggestion you took (all of it, or a word at a time), something outside the editor, or you going back.

The **Edit session** panel (in the chattree side bar; click the status bar item, or run *chattree: Show the edit session panel*) shows the session of the file in front as a timeline, newest first: a dot and a word for each change, a square for a file added to the session or taken out, and a box round the changes the model is shown (the latest few, and not the old ones). Click a row to go to the change. The button that appears beside a row goes back to just after that change, in every file of the session, as one edit that the editor's undo takes back (the files are left unsaved; the going back is itself a row in the timeline, so nothing is lost); the row at the bottom goes back to the start of the session. A file is not taken back if it was changed in a way the session did not see. The files of the session are chips under the timeline: the cross takes one out of the session (the last one forgets the session). **Add file** lists the open files that are not in it, and a file can be dragged onto the panel (hold Shift when dragging from the explorer). The panel follows the file in front.

A session can hold several files, for a change that has to be made in more than one: the model is then given the changes to all of them, and the text of the others. A file is in one session only, so adding it moves it, and the session it left is deleted if it has no other file. This needs a model whose format takes changes to more than one file (the instruct formats and Sweep do; Zeta does not yet; a fill-in model is not given edits at all): with another model adding is off, and the panel says why, and a session that already has several files is shown only the changes of the file in front. The commands *Add this file to another file's edit session*, *Take this file out of its edit session* and *Forget this file's edit session* do the same from the keyboard. A file moved or renamed in the editor keeps its session. With several folders open, a file goes by its folder's name and path. Only files on disk are kept across a restart (an untitled file has a session for as long as it is open), and a file of over a million characters has none.

**IntelliSense and next edits.** VS Code drops an inline edit, without showing it, when its own suggestion popup has an item selected as the request is made (the editor files the answer under the popup's items, which an edit elsewhere cannot extend). So a next edit that arrives while the popup is open at the cursor does not appear until the popup is closed (`Esc`) and the edit is asked for again (`Alt+\`, or type on). Ghost text at the cursor is not affected. This is the editor's behaviour, and the extension does not work around it; if it gets in the way, turn off `editor.quickSuggestions` for the languages you want next edits in. The `chattree` log (set its level to Debug) says `suggest widget open` on a request made this way.
