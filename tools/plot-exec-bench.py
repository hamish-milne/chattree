"""
Plots the result of an exec-bench run: latency against the share of tasks whose code works, one panel for fill-in tasks (each model with its
better of `completion` and `infill`, and a next-edit model asked for a completion) and one for next-edit tasks (with and without the edit history).

    python3 tools/plot-exec-bench.py bench-runs/matrix/samples.jsonl docs/images/completion-matrix.png

Needs matplotlib. Colours are the first seven slots of the reference palette, one for each model family, and every point is labelled, so no
meaning rests on colour alone. New models: add them to the lists and the two name tables below.
"""
import json, statistics, sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

S = [json.loads(l) for l in open(sys.argv[1])]
single = lambda s: s.get('set') == 'single'
edit = lambda s: s['kind'] in ('rename', 'call-site')

def stat(target, arm, pred):
    ss = [s for s in S if s['target'] == target and s['arm'] == arm and pred(s) and not s.get('unsupported') and not s.get('error')]
    if not ss: return None
    ok = sum(s.get('verdict') == 'pass' for s in ss)
    ms = [s['timings']['totalMs'] for s in ss if s.get('timings')]
    return 100 * ok / len(ss), statistics.median(ms), len(ss)

FAMILY = {'qwen-coder-1.5b': 'Qwen2.5-Coder', 'qwen-coder-7b': 'Qwen2.5-Coder', 'seed-coder-8b': 'Seed-Coder', 'mellum-4b': 'Mellum',
          'starcoder2-7b': 'StarCoder2', 'deepseek-coder-6.7b': 'DeepSeek-Coder', 'sweep-1.5b': 'Sweep', 'sweep-7b': 'Sweep', 'zeta-2.1': 'Zeta 2.1'}
SHORT = {'qwen-coder-1.5b': 'Qwen 1.5B', 'qwen-coder-7b': 'Qwen 7B', 'seed-coder-8b': 'Seed-Coder 8B', 'mellum-4b': 'Mellum 4B',
         'starcoder2-7b': 'StarCoder2 7B', 'deepseek-coder-6.7b': 'DeepSeek 6.7B', 'sweep-1.5b': 'Sweep 1.5B', 'sweep-7b': 'Sweep 7B', 'zeta-2.1': 'Zeta 2.1'}
COLOR = {'Qwen2.5-Coder': '#257de0', 'Seed-Coder': '#f47230', 'Mellum': '#00b894', 'StarCoder2': '#f2a600', 'DeepSeek-Coder': '#ee7fac', 'Sweep': '#008a17', 'Zeta 2.1': '#6a4ce2'}
INK, INK2, GRID = '#191919', '#666666', '#e6e6e6'

fim_models = ['qwen-coder-1.5b', 'qwen-coder-7b', 'seed-coder-8b', 'mellum-4b', 'starcoder2-7b', 'deepseek-coder-6.7b']
edit_models = ['sweep-1.5b', 'sweep-7b', 'zeta-2.1']

p1 = []  # (label, x ms, y %, family, shape, strategy)
for m in fim_models:
    best = None
    for arm in ('completion', 'infill'):
        r = stat(m, arm, single)
        if r and (best is None or (r[0], -r[1]) > (best[1][0], -best[1][1])): best = (arm, r)
    p1.append((m, best[1][1], best[1][0], 'fim', best[0]))
for m in edit_models:
    r = stat(m, 'edit-as-completion', single)
    p1.append((m, r[1], r[0], 'edit', 'as completion'))
p2 = []
for m in edit_models:
    a = stat(m, 'edit', edit); b = stat(m, 'edit-no-history', edit)
    p2.append((m, a, b))

plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11, 'text.color': INK, 'axes.labelcolor': INK2, 'xtick.color': INK2, 'ytick.color': INK2})
fig, axes = plt.subplots(1, 2, figsize=(15, 6.2), facecolor='white')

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
    ax.set_ylim(60, 100)
    from matplotlib.ticker import FixedLocator, FixedFormatter, NullLocator
    ax.xaxis.set_major_locator(FixedLocator([100, 200, 500, 1000, 2000]))
    ax.xaxis.set_major_formatter(FixedFormatter(['100', '200', '500', '1,000', '2,000']))
    ax.xaxis.set_minor_locator(NullLocator())

ax = axes[0]
style(ax, 'Fill-in tasks', '63 single-file tasks; each model with its better strategy. Up and left is better.')
OFF1 = {'qwen-coder-1.5b': (8, -4, 'left'), 'qwen-coder-7b': (-8, 9, 'right'), 'seed-coder-8b': (8, 7, 'left'), 'mellum-4b': (-8, -12, 'right'),
        'starcoder2-7b': (-8, 4, 'right'), 'deepseek-coder-6.7b': (8, -4, 'left'), 'sweep-1.5b': (8, -12, 'left'), 'sweep-7b': (8, 3, 'left'), 'zeta-2.1': (8, -3, 'left')}
for m, x, y, kind, strat in p1:
    c = COLOR[FAMILY[m]]
    ax.scatter(x, y, s=130, marker='o' if kind == 'fim' else 'D', color=c, edgecolor='white', linewidth=1.5, zorder=3)
    dx, dy, ha = OFF1[m]
    ax.annotate(f'{SHORT[m]}\n{strat}', (x, y), textcoords='offset points', xytext=(dx, dy), ha=ha, va='center', fontsize=9.5, color=INK, linespacing=1.15)
ax.scatter([], [], s=90, marker='o', color='#888888', label='fill-in model (own format)')
ax.scatter([], [], s=80, marker='D', color='#888888', label='next-edit model asked for a completion')
ax.legend(loc='lower right', frameon=False, fontsize=9.5, labelcolor=INK2)
ax.set_xlim(55, 3000)

ax = axes[1]
style(ax, 'Next-edit tasks', '44 edits (33 renames, 11 call-site changes). Hollow: the same without the edit history.')
OFF2 = {'sweep-1.5b': (10, 4, 'left'), 'sweep-7b': (10, 5, 'left'), 'zeta-2.1': (10, 6, 'left')}
for m, a, b in p2:
    c = COLOR[FAMILY[m]]
    ax.plot([a[1], b[1]], [a[0], b[0]], color=c, linewidth=1.6, alpha=0.7, zorder=2)
    ax.scatter(b[1], b[0], s=130, marker='D', facecolor='white', edgecolor=c, linewidth=2, zorder=3)
    ax.scatter(a[1], a[0], s=130, marker='D', color=c, edgecolor='white', linewidth=1.5, zorder=4)
    dx, dy, ha = OFF2[m]
    ax.annotate(f'{SHORT[m]}\n{a[0]:.0f}% with history, {b[0]:.0f}% without', (a[1], a[0]), textcoords='offset points', xytext=(dx, dy), ha=ha, va='center', fontsize=9.5, color=INK, linespacing=1.15)
ax.set_xlim(300, 3000)
ax.set_ylim(60, 100)
fig.tight_layout()
fig.savefig(sys.argv[2], dpi=160)
