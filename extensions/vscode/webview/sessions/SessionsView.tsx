/**
 * The edit-session panel: a timeline of the session of the file in front, newest first, drawn as a line with a dot for each row; the dot's
 * colour and the word beside it say what the row is (the person, a suggestion, something outside the editor, going back, a file added or
 * removed). A box marks the rows a prompt is made from. Below it are the session's files, as chips that take a file out, and a list to add one;
 * a file can also be dropped on the panel. All state is in the `SessionPanelModel`.
 */
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { droppedUris, type PanelRow, type RowKind, type SessionPanelModel } from "chattree/ui/model/session-panel";
import { cn } from "../cn.ts";
import { Bar, BarTitle, Button, Chip, Chips, Empty, IconButton, Menu, MenuItem } from "../ui/index.tsx";
import css from "./sessions.module.css";

type Model = InstanceType<typeof SessionPanelModel>;

const WORD: Record<RowKind, string> = {
  user: "you",
  assistant: "suggestion",
  external: "outside the editor",
  revert: "went back",
  join: "file added",
  leave: "file removed",
  start: "start of the session",
};

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return "now";
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129_600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
};

function Row({ row, model, first, last }: { row: PanelRow; model: Model; first: boolean; last: boolean }): JSX.Element {
  const isChange = row.line > 0;
  const label = row.kind === "join" || row.kind === "leave" ? `${WORD[row.kind]}: ${fileName(row.path)}` : WORD[row.kind];
  return (
    <li class={cn(css.row, first && css.row_first, last && css.row_last, !row.member && css.row_gone)} data-kind={row.kind}>
      <span class={cn(css.dot, css[`dot_${row.kind}`])} aria-hidden="true" />
      <button
        class={css.row_main}
        onClick={() => model.reveal(row)}
        title={row.path === "" ? undefined : `${row.path}${isChange ? `:${row.line}` : ""}`}
      >
        <span class={css.row_head}>
          <span class={cn(css.kind, css[`kind_${row.kind}`])}>{label}</span>
          {isChange && <span class={css.file}>{fileName(row.path)}</span>}
          {row.at > 0 && <span class={css.when}>{ago(Date.now() - row.at)}</span>}
        </span>
        {isChange && (
          <span class={css.row_text}>
            <span class={css.added}>+{row.added}</span> <span class={css.removed}>−{row.removed}</span>
            {row.text !== "" && <code class={css.snippet}>{row.text}</code>}
          </span>
        )}
      </button>
      {row.point !== undefined && (
        <IconButton
          class={css.revert}
          icon="rewind"
          title={row.kind === "start" ? "Go back to the start of the session" : "Go back to just after this change"}
          aria-label={
            row.kind === "start" ? "Go back to the start of the session" : `Go back to just after this change in ${fileName(row.path)}`
          }
          onClick={() => model.revert(row)}
        />
      )}
    </li>
  );
}

const fileName = (path: string): string => path.split("/").at(-1) ?? path;

export function SessionsView({ model }: { model: Model }): JSX.Element {
  // The times shown are as old as the last state: look again while the panel is open.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const s = model.state.value;
  const box = model.box.value;
  const reason = model.addReason.value;
  if (s === undefined) return <div class={css.panel} />;

  const renderRow = (r: PanelRow, i: number): JSX.Element => (
    <Row key={r.key} row={r} model={model} first={i === 0 && box?.from !== 0} last={i === s.rows.length - 1} />
  );
  const inside = box === undefined ? [] : s.rows.slice(box.from, box.to + 1);
  return (
    <div
      class={cn(css.panel, model.dropping.value && css.panel_dropping)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && model.menuOpen.value) {
          e.stopPropagation();
          model.closeMenu();
        }
      }}
      onDragOver={(e) => {
        if (s.session === undefined) return;
        e.preventDefault();
        model.dropping.value = true;
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) model.dropping.value = false;
      }}
      onDrop={(e) => {
        e.preventDefault();
        model.drop(e.dataTransfer === null ? [] : droppedUris(e.dataTransfer));
      }}
    >
      <Bar>
        <BarTitle title={s.active}>{s.active === undefined ? "Edit session" : fileName(s.active)}</BarTitle>
        {s.session !== undefined && (
          <span class={css.sub}>
            {s.rows.length - 1 + s.hidden} {s.rows.length - 1 + s.hidden === 1 ? "row" : "rows"}
            {s.session.paused ? " · paused" : ""}
          </span>
        )}
        {s.session !== undefined && (
          <IconButton icon="trash" title="Forget this session" aria-label="Forget this session" onClick={() => model.forget()} />
        )}
      </Bar>

      {s.session === undefined ? (
        <Empty>
          <p>{s.active === undefined ? "Open a file to see its edit session." : "No edits yet in this file."}</p>
          <p>A session starts with the first change. The changes in it are what a next edit is made from.</p>
        </Empty>
      ) : (
        <div class={css.scroll}>
          <ol class={css.timeline}>
            {box === undefined ? (
              s.rows.map(renderRow)
            ) : (
              <>
                {s.rows.slice(0, box.from).map(renderRow)}
                <li class={css.window_item}>
                  <div class={css.window} role="group" aria-label="Changes the model is shown">
                    <span class={cn(css.window_label, box.from === 0 && css.window_label_first)}>shown to the model</span>
                    <ol class={css.timeline}>{inside.map((r, i) => renderRow(r, i + box.from))}</ol>
                  </div>
                </li>
                {s.rows.slice(box.to + 1).map((r, i) => renderRow(r, i + box.to + 1))}
              </>
            )}
          </ol>
          {s.hidden > 0 && <p class={css.more}>{s.hidden} older rows are not shown.</p>}
        </div>
      )}

      {s.session !== undefined && (
        <Bar as="footer" edge="top" class={css.foot}>
          <Chips label="Files in the session">
            {s.files.map((f) => (
              <Chip
                key={f.path}
                icon="file"
                dim={!f.open}
                title={f.path}
                removeLabel={s.files.length === 1 ? `Remove ${f.name} and forget the session` : `Take ${f.name} out of the session`}
                onRemove={() => model.remove(f.path)}
              >
                {f.name}
              </Chip>
            ))}
          </Chips>
          <div class={css.add}>
            <Button
              size="sm"
              icon="plus"
              disabled={!model.canAdd.value}
              title={reason ?? "Add an open file to this session"}
              aria-haspopup="listbox"
              aria-expanded={model.menuOpen.value}
              onClick={() => model.toggleMenu()}
            >
              Add file
            </Button>
            {model.menuOpen.value && (
              <Menu placement="above" role="listbox" label="Open files" onClose={() => model.closeMenu()}>
                {s.addable.map((f) => (
                  <MenuItem
                    key={f.path}
                    role="option"
                    aria-selected={false}
                    lead="file"
                    detail={f.path}
                    title={f.path}
                    onClick={() => model.add(f.path)}
                  >
                    {f.name}
                  </MenuItem>
                ))}
              </Menu>
            )}
          </div>
          <p class={css.hint}>
            {reason !== undefined && s.addable.length > 0 ? reason : "Or drag files here (hold Shift when dragging from the explorer)."}
          </p>
        </Bar>
      )}
    </div>
  );
}
