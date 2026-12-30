/**
 * Draws Markdown as Preact elements, from `marked`'s tokens. No HTML string is ever built or inserted, so nothing in
 * a model's output (a script tag, an event handler, a `javascript:` link) can run: raw HTML in the text is shown as
 * text, a link must be http, https or mailto (or a path in the workspace, which becomes a button that asks the
 * controller to open it), and a remote image is shown as its description, not loaded.
 */
import { Lexer, type MarkedToken, type Token } from "marked";
import type { ComponentChild, JSX } from "preact";
import { useMemo } from "preact/hooks";
import { parseFileRef } from "chattree/ui/model/file-ref";
import { FileLink, FileLinkContext, type FileLinks } from "./chat/FileLink.tsx";
import { Icon } from "./icons.tsx";
import css from "./markdown.module.css";
import { cn } from "./cn.ts";
import { IconButton } from "./ui/index.tsx";

const KNOWN = new Set([
  "blockquote",
  "br",
  "checkbox",
  "code",
  "codespan",
  "def",
  "del",
  "em",
  "escape",
  "heading",
  "hr",
  "html",
  "image",
  "link",
  "list",
  "list_item",
  "paragraph",
  "space",
  "strong",
  "table",
  "tag",
  "text",
]);
const known = (t: Token): t is MarkedToken => KNOWN.has(t.type);
/**
 * The tokens of a text, kept for the last few hundred texts: a transcript draws only what is near the view, so scrolling back over
 * a block draws it again, and lexing is the dearest part of that. (Tokens are read, never changed.)
 */
const LEXED = new Map<string, Token[]>();
function lex(source: string): Token[] {
  const hit = LEXED.get(source);
  if (hit !== undefined) {
    LEXED.delete(source);
    LEXED.set(source, hit);
    return hit;
  }
  const tokens = Lexer.lex(source);
  LEXED.set(source, tokens);
  if (LEXED.size > 400) LEXED.delete(LEXED.keys().next().value ?? "");
  return tokens;
}
const SAFE_LINK = /^(https?:|mailto:)/i;

function inline(t: Token, key: number): ComponentChild {
  if (!known(t)) return t.raw;
  switch (t.type) {
    case "text":
      return t.tokens === undefined ? t.text : <Inline key={key} tokens={t.tokens} />;
    case "escape":
      return t.text;
    case "strong":
      return (
        <strong key={key}>
          <Inline tokens={t.tokens} />
        </strong>
      );
    case "em":
      return (
        <em key={key}>
          <Inline tokens={t.tokens} />
        </em>
      );
    case "del":
      return (
        <del key={key}>
          <Inline tokens={t.tokens} />
        </del>
      );
    case "codespan":
      return <code key={key}>{t.text}</code>;
    case "br":
      return <br key={key} />;
    case "link": {
      const file = parseFileRef(t.href);
      if (file !== undefined)
        return (
          <FileLink key={key} file={file}>
            <Inline tokens={t.tokens} />
          </FileLink>
        );
      return SAFE_LINK.test(t.href) ? (
        <a key={key} href={t.href} title={t.title ?? undefined} target="_blank" rel="noopener noreferrer">
          <Inline tokens={t.tokens} />
        </a>
      ) : (
        <span key={key}>
          <Inline tokens={t.tokens} />
        </span>
      );
    }
    case "image":
      return (
        <span key={key} class={css.md_image}>
          [image: {t.text === "" ? t.href : t.text}]
        </span>
      );
    case "checkbox":
      return <input key={key} type="checkbox" checked={t.checked} disabled aria-label={t.checked ? "done" : "not done"} />;
    default:
      // Raw HTML and tags are text; definitions and spaces draw nothing.
      return t.type === "html" ? t.raw : null;
  }
}

function Inline({ tokens }: { tokens: Token[] }): JSX.Element {
  return <>{tokens.map(inline)}</>;
}

function CodeBlock({ lang, text }: { lang: string | undefined; text: string }): JSX.Element {
  return (
    <div class={css.md_code}>
      <div class={css.md_code_head}>
        <span>{lang ?? ""}</span>
        <IconButton title="Copy" aria-label="Copy code" onClick={() => void navigator.clipboard.writeText(text)}>
          <Icon name="copy" />
        </IconButton>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
}

function block(t: Token, key: number): ComponentChild {
  if (!known(t)) return <p key={key}>{t.raw}</p>;
  switch (t.type) {
    case "paragraph":
      return (
        <p key={key}>
          <Inline tokens={t.tokens} />
        </p>
      );
    case "text":
      return t.tokens === undefined ? t.text : <Inline key={key} tokens={t.tokens} />;
    case "heading":
      // Headings in a chat reply are small: a level 1 is only a little bigger than the text.
      return (
        <div
          key={key}
          class={cn(css.md_h, t.depth === 1 ? css.md_h1 : t.depth === 2 ? css.md_h2 : undefined)}
          role="heading"
          aria-level={Math.min(t.depth + 2, 6)}
        >
          <Inline tokens={t.tokens} />
        </div>
      );
    case "code":
      return <CodeBlock key={key} lang={t.lang} text={t.text} />;
    case "blockquote":
      return <blockquote key={key}>{t.tokens.map(block)}</blockquote>;
    case "hr":
      return <hr key={key} />;
    case "list": {
      const items = t.items.map((item, i) => (
        <li key={i} class={item.task ? css.task : undefined}>
          {item.tokens.map(block)}
        </li>
      ));
      return t.ordered ? (
        <ol key={key} start={typeof t.start === "number" ? t.start : 1}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case "table":
      return (
        <div key={key} class={css.md_table}>
          <table>
            <thead>
              <tr>
                {t.header.map((c, i) => (
                  <th key={i} style={{ textAlign: c.align ?? undefined }}>
                    <Inline tokens={c.tokens} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {t.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j} style={{ textAlign: c.align ?? undefined }}>
                      <Inline tokens={c.tokens} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "html":
      return <p key={key}>{t.raw}</p>;
    case "space":
    case "def":
      return null;
    default:
      return inline(t, key);
  }
}

/** Markdown as elements. A reply that is still arriving can end mid-fence or mid-list; it is drawn as far as it goes. */
export function Markdown({ source, files, caret }: { source: string; files?: FileLinks; caret?: boolean }): JSX.Element {
  const tokens = useMemo(() => lex(source), [source]);
  return (
    <FileLinkContext.Provider value={files}>
      <div class={cn(css.md, caret === true && css.caret)}>{tokens.map(block)}</div>
    </FileLinkContext.Provider>
  );
}
