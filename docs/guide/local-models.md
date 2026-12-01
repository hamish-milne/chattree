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

Add a `local-models` provider to `harness.yml` and name a model from your settings. In the history a model is recorded as `name@hash8`, the first eight hex digits of its file's SHA-256, so a changed file under the same name shows up as a model change.

Sampling (temperature, top-p, and so on) comes from your settings, and where you give none, from the model's own metadata. It is copied into the thread's setup when the model is chosen, so the history records what was used.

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

`chattree` itself does not read it yet; the completion bench does (`--model NAME` with no format uses it, and the thinking arms of a model with `completion.thinking` off are not run).

**Bounding the thinking.** A request can carry the model setting `reasoning_budget` (tokens). On the server's chat template the server keeps it. With a `dialect`, chattree keeps it, because the server cannot count thinking that the prompt itself opened (the prompt ends in `<think>`): the first request is cut at the budget, and if the model is still thinking then, a second request writes the end of the thinking and goes on from there, as one answer (the server's prompt cache makes the second cheap). `max_output_tokens` stays the whole limit, thinking included, so set it to the budget plus the reply you want. It does nothing for a dialect whose model does not think.

Local models are free in the ledger (an explicit zero, not unknown).
