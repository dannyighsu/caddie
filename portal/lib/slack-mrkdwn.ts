/**
 * Markdown → Slack `mrkdwn`, for text on its way out to Slack.
 *
 * Slack's `text` field is not Markdown. It is `mrkdwn`, a smaller and partly
 * incompatible syntax: bold is one asterisk and not two, italic is an
 * underscore, links are `<url|label>` — including a link the author left bare,
 * because Slack's own autolinker decides where the address ends and takes the
 * emphasis marker next to it — and there are no headings at all. So
 * Markdown posted verbatim renders as its own source — `## What I built`,
 * `**bold**` and `[PR](https://…)` arrive on screen exactly as typed. Every
 * agent writes Markdown, because that is what a model writes and what the
 * portal and email paths want, which makes this the single translation at the
 * Slack edge rather than a rule each author has to remember.
 *
 * Two properties make it safe to apply at the transport (./slack) instead of at
 * each of the eight-odd call sites that post:
 *
 * - **It is idempotent.** Nothing it emits is re-translated by a second pass.
 * - **It never reinterprets valid `mrkdwn`.** Single-asterisk bold, `_italic_`,
 *   `<url|label>`, `<@U123>` and `:emoji:` pass through untouched. That matters
 *   because plenty of our outbound text is hand-built `mrkdwn` already — the
 *   `*[from]*` attribution in the control API, the `<url|View trace>` link the
 *   Slack handler appends, the mention in a session's seed post — and it shares
 *   these functions with the Markdown the agent wrote.
 *
 * What it deliberately does not do: escape `&`, `<` and `>`. Slack asks for
 * that, but our outbound text already contains intentional `<…>` spans (links
 * and mentions), and escaping them would turn working links into literals. It
 * also leaves `blocks` alone — a caller that supplies Block Kit built the
 * layout on purpose, and its `text` is only the notification fallback.
 */

/** A span of the input that must survive translation character for character. */
interface Protected {
  /** The placeholder standing in for it while the rest is translated. */
  token: string;
  text: string;
}

/**
 * A private-use character, so a placeholder can never collide with input: no
 * agent, and no Slack message, writes U+E000.
 */
const SENTINEL = "";

/** Translate Markdown into Slack `mrkdwn`. Never throws. */
export function toMrkdwn(input: string): string {
  if (!input) return input;

  const blocks = splitFences(input);
  return blocks
    .map((block) => (block.fenced ? block.text : translate(block.text)))
    .join("");
}

/**
 * Split on fenced code blocks, which are the one construct Slack renders the
 * same way Markdown does. An unterminated fence runs to the end of the input —
 * the same thing Slack does with it, and the same thing a truncated answer
 * means.
 */
function splitFences(input: string): { text: string; fenced: boolean }[] {
  const out: { text: string; fenced: boolean }[] = [];
  const fence = /^[ \t]*(?:```|~~~).*$/gm;
  let cursor = 0;
  let open: number | null = null;
  let match: RegExpExecArray | null;

  while ((match = fence.exec(input)) !== null) {
    if (open === null) {
      open = match.index;
      continue;
    }
    const end = match.index + match[0].length;
    if (open > cursor) out.push({ text: input.slice(cursor, open), fenced: false });
    // Slack's own fence is three backticks; normalize `~~~` so it renders.
    out.push({ text: normalizeFence(input.slice(open, end)), fenced: true });
    cursor = end;
    open = null;
  }

  if (open !== null) {
    if (open > cursor) out.push({ text: input.slice(cursor, open), fenced: false });
    out.push({ text: normalizeFence(input.slice(open)), fenced: true });
    return out;
  }
  if (cursor < input.length) out.push({ text: input.slice(cursor), fenced: false });
  return out;
}

function normalizeFence(block: string): string {
  return block.replace(/^([ \t]*)~~~/gm, "$1```");
}

/** Everything outside a fenced block: lines first, then inline runs. */
function translate(text: string): string {
  const lines = text.split("\n");
  const converted: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const table = tableAt(lines, i);
    if (table) {
      converted.push(table.rendered);
      i = table.lastLine;
      continue;
    }
    converted.push(inline(lineStructure(lines[i])));
  }

  return converted.join("\n");
}

/**
 * Line-level Markdown that `mrkdwn` has no equivalent for.
 *
 * Headings become a bold line, which is the closest Slack has — it has no
 * heading at all, so the alternative is the literal `###`. Bullets become `•`
 * (`◦` when nested) because Markdown's `-`/`*`/`+` markers render as
 * themselves, and an asterisk marker in particular reads as a stray bold.
 * Numbered lists are left alone: `1. ` already looks like what it is.
 */
function lineStructure(line: string): string {
  const heading = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
  if (heading) {
    const title = heading[2].trim();
    return title ? `*${title}*` : "";
  }

  const bullet = /^([ \t]*)([-*+])[ \t]+(.*)$/.exec(line);
  if (bullet) {
    const indent = bullet[1].replace(/\t/g, "  ");
    // One Markdown level is two spaces; anything indented at all is a sub-item.
    const marker = indent.length >= 2 ? "◦" : "•";
    return `${indent}${marker} ${bullet[3]}`;
  }

  return line;
}

/**
 * Inline Markdown, with inline code and existing `<…>` spans pulled out first
 * so nothing inside a URL, a mention or a code span is rewritten.
 */
function inline(line: string): string {
  const protect: Protected[] = [];
  let text = line;

  text = hide(text, /`[^`\n]*`/g, protect);
  text = hide(text, /<[^<>\n]*>/g, protect);

  // Links before emphasis: a label can be bold, and a URL can contain anything.
  // The address is protected as it is built — the label is not, so emphasis
  // inside it still translates, while `autolink` below leaves the URL alone.
  const link = (url: string, label: string) => `<${keep(url, protect)}|${label}>`;
  text = text.replace(/!\[([^\]]*)\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt, url) =>
    link(url, alt || url),
  );
  text = text.replace(/\[([^\]]*)\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g, (_m, label, url) =>
    label ? link(url, label) : `<${keep(url, protect)}>`,
  );

  // Links the author left bare, wrapped in the angle brackets Slack uses for
  // one, before emphasis runs. See `autolink` for why a bare URL cannot be
  // left to Slack to find the end of.
  text = autolink(text);

  // Bold-italic, then bold. Single `*` and single `_` are already `mrkdwn` and
  // are left exactly as they are — that is what keeps a second pass a no-op.
  text = text.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, "*_$1_*");
  text = text.replace(/___(?=\S)([\s\S]*?\S)___/g, "*_$1_*");
  text = text.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "*$1*");
  text = text.replace(/__(?=\S)([\s\S]*?\S)__/g, "*$1*");
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "~$1~");

  return restore(text, protect);
}

function hide(text: string, pattern: RegExp, protect: Protected[]): string {
  return text.replace(pattern, (match) => keep(match, protect));
}

/** Protect one string outright, including one this pass just built. */
function keep(text: string, protect: Protected[]): string {
  const token = `${SENTINEL}${protect.length}${SENTINEL}`;
  protect.push({ token, text });
  return token;
}

/**
 * Put the protected spans back, newest first: a span hidden later can contain
 * the placeholder of one hidden earlier (the second pass over `<…>` spans
 * covers links built from Markdown), and unwinding in reverse resolves the
 * inner one after its container is back in place.
 */
function restore(text: string, protect: Protected[]): string {
  let out = text;
  for (let i = protect.length - 1; i >= 0; i--) {
    const { token, text: original } = protect[i];
    out = out.split(token).join(original);
  }
  return out;
}

/**
 * A bare `https://…` URL, wrapped as `<url>`.
 *
 * Slack autolinks a bare URL, but it decides where the URL ends by itself and
 * it is greedy: the `*` closing a bold run that ends on a link gets eaten by
 * the link, so `*see https://x/y*` arrives as a stray asterisk and a link to
 * `y*`. The angle brackets are Slack's own form for a link and settle the
 * question — the emphasis marker is then plainly outside it. It also keeps the
 * sentence's full stop out of the address, and stops an underscore inside a
 * path from reading as italics.
 *
 * Trailing characters that belong to the prose rather than the address are
 * handed back: emphasis markers, sentence punctuation, and a closing bracket
 * with no opener inside the URL (so a Wikipedia `…_(disambiguation)` link
 * survives intact, but `(see https://x/y)` does not swallow the parenthesis).
 */
function autolink(text: string): string {
  return text.replace(/(?<![<|])\bhttps?:\/\/[^\s<>]+/g, (url) => {
    const address = withoutTrailingProse(url);
    // Nothing but a scheme left: not an address, so leave the text alone.
    if (!/^https?:\/\/\S/.test(address)) return url;
    return `<${address}>${url.slice(address.length)}`;
  });
}

const TRAILING_PROSE = /[*_~.,;:!?'"]/;
const BRACKETS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function withoutTrailingProse(url: string): string {
  let end = url.length;
  while (end > 0) {
    const char = url[end - 1];
    if (TRAILING_PROSE.test(char)) {
      end--;
      continue;
    }
    const opener = BRACKETS[char];
    if (opener) {
      const inside = url.slice(0, end);
      if (occurrences(inside, char) > occurrences(inside, opener)) {
        end--;
        continue;
      }
    }
    break;
  }
  return url.slice(0, end);
}

function occurrences(text: string, char: string): number {
  let count = 0;
  for (const c of text) if (c === char) count++;
  return count;
}

/**
 * A GitHub-flavoured pipe table, rendered as a fenced block of padded columns.
 *
 * Slack has no table, and a pipe table posted as text wraps into unreadable
 * rubble. A monospace block keeps the columns lined up, which is the whole
 * reason the author reached for a table. Recognized only by the delimiter row
 * (`---|---`), so a sentence that happens to contain a pipe is not a table.
 */
function tableAt(
  lines: string[],
  start: number,
): { rendered: string; lastLine: number } | null {
  if (start + 1 >= lines.length) return null;
  if (!isTableRow(lines[start]) || !isDelimiterRow(lines[start + 1])) return null;

  const rows: string[][] = [cells(lines[start])];
  let last = start + 1;
  for (let i = start + 2; i < lines.length && isTableRow(lines[i]); i++) {
    rows.push(cells(lines[i]));
    last = i;
  }

  const width = Math.max(...rows.map((r) => r.length));
  const columns = Array.from({ length: width }, (_, c) =>
    Math.max(...rows.map((r) => (r[c] ?? "").length)),
  );
  const render = (row: string[]) =>
    columns.map((w, c) => (row[c] ?? "").padEnd(w)).join("  ").trimEnd();

  const [header, ...body] = rows;
  const rule = columns.map((w) => "-".repeat(w)).join("  ");
  return {
    rendered: ["```", render(header), rule, ...body.map(render), "```"].join("\n"),
    lastLine: last,
  };
}

function isTableRow(line: string): boolean {
  return line.includes("|") && line.trim().length > 0;
}

function isDelimiterRow(line: string): boolean {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  if (!trimmed.includes("-")) return false;
  return trimmed.split("|").every((cell) => /^\s*:?-{1,}:?\s*$/.test(cell));
}

function cells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => plain(cell.trim()));
}

/**
 * A table cell, flattened for a monospace block. A code block is a verbatim
 * context — `mrkdwn` does not render inside one — so emphasis markers would
 * show as themselves and a `<url|label>` link would show as its own markup.
 * Strip the markers and spell a link out as `label (url)`, which loses the
 * click but not the address.
 */
function plain(cell: string): string {
  return cell
    .replace(/!?\[([^\]]*)\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g, (_m, label, url) =>
      label ? `${label} (${url})` : url,
    )
    .replace(/\*\*\*|___|\*\*|__|~~|`/g, "");
}
