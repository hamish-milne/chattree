/**
 * The design system of the views: the components that more than one view uses, and the tokens (`tokens.css`) they and the views draw from.
 * A view uses `Button`, `IconButton`, `Chip`, `Pill`, `Bar`, `Menu`, `Empty` and `Card` instead of styling its own; what is particular to it
 * (its rows, its graph) stays in its own stylesheet and takes its sizes and colours from the tokens.
 */
import type { ComponentChildren, JSX } from "preact";
import { cn } from "../cn.ts";
import { Icon, type IconName } from "../icons.tsx";
import css from "./ui.module.css";

type ButtonProps = Omit<JSX.IntrinsicElements["button"], "size"> & { class?: string | undefined };

/** A text button. `primary` is the one thing to do, `secondary` the others, `ghost` has no fill (a command in a bar), `danger` confirms what cannot be undone. `sm` is for bars and rows. */
export function Button({
  variant = "secondary",
  size = "md",
  icon,
  class: extra,
  children,
  ...rest
}: ButtonProps & { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "md" | "sm"; icon?: IconName | undefined }): JSX.Element {
  return (
    <button type="button" {...rest} class={cn(css.button, css[variant], size === "sm" && css.button_sm, extra)}>
      {icon !== undefined && <Icon name={icon} size={size === "sm" ? 12 : 14} />}
      {children}
    </button>
  );
}

/** A button that is an icon alone: say what it does with `title` and `aria-label`. */
export function IconButton({
  size = "md",
  icon,
  class: extra,
  children,
  ...rest
}: ButtonProps & { size?: "md" | "sm"; icon?: IconName | undefined }): JSX.Element {
  return (
    <button type="button" {...rest} class={cn(css.icon_button, size === "sm" && css.icon_button_sm, extra)}>
      {icon !== undefined && <Icon name={icon} size={size === "sm" ? 12 : 14} />}
      {children}
    </button>
  );
}

/** A row of chips (use `Chip` inside), as a list. */
export function Chips({ children, label, class: extra }: { children: ComponentChildren; label?: string; class?: string }): JSX.Element {
  return (
    <ul class={cn(css.chips, extra)} aria-label={label}>
      {children}
    </ul>
  );
}

/** A small filled label for a thing the person has (a file, a tag), with a cross to take it away when `onRemove` is given. */
export function Chip({
  icon,
  detail,
  dim,
  title,
  removeLabel,
  onRemove,
  children,
}: {
  icon?: IconName;
  /** Secondary text after the name (a size). */
  detail?: string;
  /** Shown less strongly (a thing that is not open, say). */
  dim?: boolean;
  title?: string;
  /** What the cross does, for a screen reader and the tooltip; with `onRemove`. */
  removeLabel?: string;
  onRemove?: () => void;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <li class={cn(css.chip, dim === true && css.chip_dim)} title={title}>
      {icon !== undefined && <Icon name={icon} size={12} />}
      <span class={css.chip_name}>{children}</span>
      {detail !== undefined && <span class={css.chip_detail}>{detail}</span>}
      {onRemove !== undefined && <IconButton size="sm" icon="x" title={removeLabel} aria-label={removeLabel} onClick={onRemove} />}
    </li>
  );
}

/** A small outlined label; a button when it has `onClick` (a choice that is `on` or not). */
export function Pill({
  on,
  dim,
  role,
  class: extra,
  children,
  ...rest
}: Omit<JSX.IntrinsicElements["button"], "size" | "role"> & {
  role?: "note" | undefined;
  on?: boolean | undefined;
  dim?: boolean | undefined;
  class?: string | undefined;
}): JSX.Element {
  const c = cn(css.pill, on === true && css.pill_on, dim === true && css.pill_dim, extra);
  return rest.onClick === undefined ? (
    <span class={c} title={rest.title} role={role} aria-label={rest["aria-label"]}>
      {children}
    </span>
  ) : (
    <button type="button" {...rest} aria-pressed={on} class={c}>
      {children}
    </button>
  );
}

/** A bar across a view: its header (`edge="bottom"` draws the rule under it), toolbar or footer (`edge="top"`). */
export function Bar({
  as: Tag = "div",
  edge = "bottom",
  class: extra,
  children,
}: {
  as?: "div" | "header" | "footer";
  edge?: "bottom" | "top";
  class?: string | undefined;
  children: ComponentChildren;
}): JSX.Element {
  return <Tag class={cn(css.bar, edge === "bottom" ? css.bar_bottom : css.bar_top, extra)}>{children}</Tag>;
}

/** The title in a bar. */
export function BarTitle({ title, children }: { title?: string | undefined; children: ComponentChildren }): JSX.Element {
  return (
    <span class={css.bar_title} title={title}>
      {children}
    </span>
  );
}

/**
 * A menu over the view. With `at` it is at those coordinates of the view (a context menu); with `placement` it opens from the element it is in
 * (that element is `position: relative`: a button's wrapper). A click outside, or `onClose` from the keyboard, closes it.
 */
export function Menu({
  at,
  placement = "below",
  width,
  role = "menu",
  label,
  onClose,
  children,
}: {
  at?: { x: number; y: number };
  placement?: "below" | "above";
  /** A fixed width (px), where the menu is made to read well and not to fit its items. */
  width?: number;
  role?: "menu" | "listbox";
  label?: string;
  onClose: () => void;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <>
      <div class={css.menu_scrim} onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())} />
      <div
        class={cn(css.menu, at !== undefined ? css.menu_fixed : placement === "above" ? css.menu_above : css.menu_below)}
        role={role}
        aria-label={label}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
        style={{
          ...(at === undefined ? {} : { left: `${at.x}px`, top: `${at.y}px` }),
          ...(width === undefined ? {} : { width: `${width}px` }),
        }}
      >
        {children}
      </div>
    </>
  );
}

/** One choice in a menu: `lead` is an icon or a check in the margin, `detail` a second, smaller line. */
export function MenuItem({
  lead,
  detail,
  separated,
  danger,
  class: extra,
  children,
  ...rest
}: Omit<JSX.IntrinsicElements["button"], "size"> & {
  lead?: IconName | undefined;
  detail?: string | undefined;
  separated?: boolean | undefined;
  danger?: boolean | undefined;
  class?: string | undefined;
}): JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      {...rest}
      class={cn(css.menu_item, separated === true && css.menu_separated, danger === true && css.menu_danger, extra)}
    >
      {lead !== undefined && (
        <span class={css.menu_lead}>
          <Icon name={lead} size={14} />
        </span>
      )}
      <span class={css.menu_text}>
        <span>{children}</span>
        {detail !== undefined && <span class={css.menu_detail}>{detail}</span>}
      </span>
    </button>
  );
}

/** What a view says when it has nothing to show: a few short paragraphs, and the one thing to do about it. */
export function Empty({ children }: { children: ComponentChildren }): JSX.Element {
  return <div class={css.empty}>{children}</div>;
}

/** A bordered group of settings or details; `bad` outlines it as having a problem. */
export function Card({ bad, class: extra, children }: { bad?: boolean; class?: string; children: ComponentChildren }): JSX.Element {
  return <div class={cn(css.card, bad === true && css.card_bad, extra)}>{children}</div>;
}
