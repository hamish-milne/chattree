/**
 * The repository picker above the graph: a button naming the repository shown and a list of the workspace's
 * repositories. One that holds no chattree conversation is listed but cannot be chosen, and says why.
 */
import type { JSX } from "preact";
import type { GraphModel } from "chattree/ui/model/graph-model";
import { Icon } from "../icons.tsx";
import { Menu, MenuItem } from "../ui/index.tsx";
import css from "./graph.module.css";

type Model = InstanceType<typeof GraphModel>;

export function RepoPicker({ model }: { model: Model }): JSX.Element | null {
  const list = model.repos.value;
  if (list === undefined || list.repos.length === 0) return null;
  const open = model.repoMenuOpen.value;
  const current = list.repos.find((r) => r.id === list.current);
  return (
    <div
      class={css.repo_picker}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          model.closeRepoMenu();
        }
      }}
    >
      <button
        class={css.repo_button}
        aria-label={`Repository: ${current?.name ?? "none chosen"}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current?.path}
        onClick={() => model.toggleRepoMenu()}
      >
        <Icon name="repo" size={14} />
        <span class={css.repo_name}>{current?.name ?? "Choose a repository"}</span>
        {current !== undefined && <span class={css.repo_path}>{current.path}</span>}
        <Icon name="chevron" size={12} />
      </button>
      {open && (
        <Menu placement="below" role="listbox" label="Repository" width={320} onClose={() => model.closeRepoMenu()}>
          {list.repos
            .filter((r) => r.init === undefined)
            .map((r) => (
              <MenuItem
                key={r.id}
                role="option"
                aria-selected={r.id === list.current}
                aria-disabled={!r.chattree}
                disabled={!r.chattree}
                lead={r.id === list.current ? "check" : undefined}
                detail={r.reason ?? (r.attachedAs !== undefined ? "attached to the conversation above it" : undefined)}
                title={r.reason ?? r.path}
                onClick={() => model.selectRepo(r.id)}
              >
                <span class={css.repo_name}>{r.name}</span> <span class={css.repo_path}>{r.path}</span>
              </MenuItem>
            ))}
          {model.initializable.value.map((r, i) => (
            <MenuItem key={r.id} lead="plus" separated={i === 0} title={r.path} onClick={() => model.initRepo(r.id)}>
              Initialize in <span class={css.repo_name}>{r.name}</span> <span class={css.repo_path}>{r.path}</span>
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  );
}
