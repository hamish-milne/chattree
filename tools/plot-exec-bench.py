"""
Plots the results of exec-bench runs: latency against the share of tasks whose code works, one panel for fill-in tasks (each model with its
better strategy: a fill-in model's `completion` or `infill`, a next-edit model asked for a completion, an instruct model's `instruct` or
`instruct-complete`) and one for next-edit tasks (with the edit history). Every model is labelled with its quantisation, and the footer says what
it ran on, so the latencies can be compared.

    python3 tools/plot-exec-bench.py docs/images/completion-final.png bench-runs/final-fim/samples.jsonl bench-runs/final-moe/samples.jsonl

Needs matplotlib. Colours are the first eight slots of the reference palette, one for each model family, and every point is labelled, so no
meaning rests on colour alone (the shape says what kind of model it is). New models: add them to the lists and the name tables below.
"""
import json, statistics, sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

OUT = sys.argv[1]
GPU = 'one RTX 4070 Ti Super 16 GB, every layer on the GPU'
S = [json.loads(l) for f in sys.argv[2:] for l in open(f)]
single = lambda s: s.get('set') == 'single'
edit = lambda s: s['kind'] in ('rename', 'call-site')

def stat(target, arm, pred):
    ss = [s for s in S if s['target'] == target and s['arm'] == arm and pred(s) and not s.get('unsupported') and not s.get('error')]
    if not ss: return None
    ok = sum(s.get('verdict') == 'pass' for s in ss)
    ms = [s['timings']['totalMs'] for s in ss if s.get('timings')]
    return 100 * ok / len(ss), statistics.median(ms), len(ss)

Q8 = 'Q8_0'
MODELS = {  # target in the samples: (short name, family, quantisation, kind: fim / edit / chat)
    'qwen-coder-1.5b': ('Qwen2.5-Coder 1.5B', 'Qwen', Q8, 'fim'), 'qwen-coder-7b': ('Qwen2.5-Coder 7B', 'Qwen', Q8, 'fim'),
    'seed-coder-8b': ('Seed-Coder 8B', 'Seed-Coder', Q8, 'fim'), 'mellum-4b': ('Mellum 4B', 'Mellum', Q8, 'fim'),
    'starcoder2-7b': ('StarCoder2 7B', 'StarCoder2', Q8, 'fim'), 'deepseek-coder-6.7b': ('DeepSeek-Coder 6.7B', 'DeepSeek-Coder', Q8, 'fim'),
    'sweep-1.5b': ('Sweep 1.5B', 'Sweep', Q8, 'edit'), 'sweep-7b': ('Sweep 7B', 'Sweep', Q8, 'edit'), 'zeta-2.1': ('Zeta 2.1', 'Zeta 2.1', Q8, 'edit'),
    'qwen3-coder-30b/instruct-tools': ('Qwen3-Coder 30B-A3B', 'Qwen', 'Q3_K_XL', 'chat'),
    'gemma4-26b': ('Gemma 4 26B-A4B', 'Gemma 4', 'Q3_K_M', 'chat'),
}
COLOR = {'Qwen': '#257de0', 'Seed-Coder': '#f47230', 'Mellum': '#00b894', 'StarCoder2': '#f2a600', 'DeepSeek-Coder': '#ee7fac', 'Sweep': '#008a17',
         'Zeta 2.1': '#6a4ce2', 'Gemma 4': '#ec4647'}
MARK = {'fim': 'o', 'edit': 'D', 'chat': 's'}
INK, INK2, GRID = '#191919', '#666666', '#e6e6e6'
present = [m for m in MODELS if any(s['target'] == m for s in S)]

# Panel 1: each model's better strategy on the single-file tasks.
ARMS1 = {'fim': ('completion', 'infill'), 'edit': ('edit-as-completion',), 'chat': ('instruct', 'instruct-complete')}
p1 = []
for m in present:
    best = None
    for arm in ARMS1[MODELS[m][3]]:
        r = stat(m, arm, single)
        if r and (best is None or (r[0], -r[1]) > (best[1][0], -best[1][1])): best = (arm, r)
    if best: p1.append((m, best[1][1], best[1][0], best[0], best[1][2]))
# Panel 2: the next-edit tasks, with the edit history, by the models that take it.
ARM2 = {'edit': 'edit', 'chat': 'instruct-next-edit'}
p2 = []
for m in present:
    if MODELS[m][3] in ARM2:
        r = stat(m, ARM2[MODELS[m][3]], edit)
        if r: p2.append((m, r[1], r[0], r[2]))

plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11, 'text.color': INK, 'axes.labelcolor': INK2, 'xtick.color': INK2, 'ytick.color': INK2})
fig, axes = plt.subplots(1, 2, figsize=(16, 7.2), facecolor='white')

def style(ax, title, sub):
    ax.set_facecolor('white')
    ax.set_xscale('log')
    ax.grid(True, color=GRID, linewidth=0.8, zorder=0)
    for sp in ('top', 'right'): ax.spines[sp].set_visible(False)
    for sp in ('left', 'bottom'): ax.spines[sp].set_color('#bbbbbb')
    ax.set_xlabel('median latency per request, ms (log scale; to the left is faster)')
    ax.set_ylabel('% of tasks whose code works')
    ax.set_title(title, loc='left', fontsize=13, fontweight='bold', color=INK, pad=26)
    ax.text(0, 1.03, sub, transform=ax.transAxes, fontsize=10, color=INK2, va='bottom')
    ax.set_ylim(45, 100)
    from matplotlib.ticker import FixedLocator, FixedFormatter, NullLocator
    ax.xaxis.set_major_locator(FixedLocator([100, 200, 500, 1000, 2000]))
    ax.xaxis.set_major_formatter(FixedFormatter(['100', '200', '500', '1,000', '2,000']))
    ax.xaxis.set_minor_locator(NullLocator())

def label(ax, m, x, y, second, off):
    name, _, quant, _ = MODELS[m]
    dx, dy, ha = off
    ax.annotate(f'{name} \u00b7 {quant}\n{second}', (x, y), textcoords='offset points', xytext=(dx, dy), ha=ha, va='center', fontsize=9, color=INK, linespacing=1.15)

ax = axes[0]
style(ax, 'Fill-in tasks', '63 single-file tasks; each model with its better strategy. Up and left is better.')
OFF1 = {'qwen-coder-1.5b': (8, -4, 'left'), 'qwen-coder-7b': (-8, 12, 'right'), 'seed-coder-8b': (8, 12, 'left'), 'mellum-4b': (-8, -12, 'right'),
        'starcoder2-7b': (8, -16, 'left'), 'deepseek-coder-6.7b': (8, -4, 'left'), 'sweep-1.5b': (8, -14, 'left'), 'sweep-7b': (8, 4, 'left'),
        'zeta-2.1': (-8, -4, 'right'), 'qwen3-coder-30b/instruct-tools': (8, -4, 'left'), 'gemma4-26b': (10, 7, 'left')}
for m, x, y, arm, n in p1:
    ax.scatter(x, y, s=130, marker=MARK[MODELS[m][3]], color=COLOR[MODELS[m][1]], edgecolor='white', linewidth=1.5, zorder=3)
    label(ax, m, x, y, {'edit-as-completion': 'as completion', 'instruct': 'blocks' if 'tools' not in m else 'tool calls',
                        'instruct-complete': 'blocks, completion' if 'tools' not in m else 'tool calls, completion'}.get(arm, arm), OFF1[m])
for mk, t in (('o', 'fill-in model (own format)'), ('D', 'next-edit model asked for a completion'), ('s', 'general model (instruct)')):
    ax.scatter([], [], s=80, marker=mk, color='#888888', label=t)
ax.legend(loc='lower left', frameon=False, fontsize=9.5, labelcolor=INK2)
ax.set_xlim(55, 3500)

ax = axes[1]
style(ax, 'Next-edit tasks', '44 edits (33 renames, 11 call-site changes), with the edit history. Up and left is better.')
OFF2 = {'sweep-1.5b': (10, -14, 'left'), 'sweep-7b': (10, 2, 'left'), 'zeta-2.1': (-10, 14, 'right'),
        'qwen3-coder-30b/instruct-tools': (-10, 10, 'right'), 'gemma4-26b': (10, 4, 'left')}
for m, x, y, n in p2:
    ax.scatter(x, y, s=130, marker=MARK[MODELS[m][3]], color=COLOR[MODELS[m][1]], edgecolor='white', linewidth=1.5, zorder=3)
    label(ax, m, x, y, {'edit': 'its own format', 'chat': 'tool calls' if 'tools' in m else 'blocks'}[MODELS[m][3]], OFF2[m])
ax.set_xlim(300, 3500)

fig.text(0.01, 0.012, f'All models on {GPU}; quantisation as labelled. Latency is the median over requests. The two general models are not set to think and are sampled,\n'
         'so each of their tasks was run five times with different seeds and the runs are counted together; the other models are run once, greedily.', fontsize=9, color=INK2, linespacing=1.4)
fig.tight_layout(rect=(0, 0.05, 1, 1))
fig.savefig(OUT, dpi=160)
