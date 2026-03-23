/**
 * pi-markdown-preview — lightweight markdown preview via cmux browser.
 *
 * Renders assistant markdown to styled HTML, opens it in a cmux browser
 * split, and takes a screenshot for inline terminal display. No puppeteer,
 * no heavy dependencies — uses the cmux browser that's already running.
 *
 * Flow:
 *   1. Extract assistant markdown from session
 *   2. Convert to styled HTML (built-in converter, no pandoc required)
 *   3. Write HTML to temp file
 *   4. Open/navigate cmux browser split to file:// URL
 *   5. Screenshot → display as inline terminal image
 *
 * Commands:
 *   /preview          — render last assistant message in terminal
 *   /preview --pick   — pick which assistant message to preview
 *   /preview --file   — preview a markdown file from disk
 *   /preview --browser — keep the browser split open (don't screenshot)
 */

import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@mariozechner/pi-coding-agent";
import {
  allocateImageId,
  Container,
  deleteKittyImage,
  getCapabilities,
  Image,
  matchesKey,
  type SelectItem,
  SelectList,
  Spacer,
  Text,
  type TUI,
} from "@mariozechner/pi-tui";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

// ─── Constants ──────────────────────────────────────────────────────────────

const CACHE_DIR = join(homedir(), ".pi", "cache", "markdown-preview");
const RENDER_VERSION = "v1";

// ─── cmux helpers ───────────────────────────────────────────────────────────

function cmux(args: string[], timeout = 10_000): string {
  try {
    return execFileSync("cmux", args, {
      encoding: "utf-8",
      timeout,
      env: process.env,
    }).trim();
  } catch (err: any) {
    throw new Error(`cmux failed: cmux ${args.join(" ")}\n${err.message}`);
  }
}

function isCmuxAvailable(): boolean {
  try {
    const socketPath =
      process.env.CMUX_SOCKET_PATH ??
      (process.env.HOME
        ? join(process.env.HOME, "Library/Application Support/cmux/cmux.sock")
        : "");
    return !!(
      process.env.CMUX_WORKSPACE_ID &&
      process.env.CMUX_SURFACE_ID &&
      socketPath &&
      existsSync(socketPath)
    );
  } catch {
    return false;
  }
}

// ─── Markdown → HTML ────────────────────────────────────────────────────────
//
// Minimal built-in converter — handles the common cases from assistant output.
// No pandoc dependency required.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function markdownToHtml(md: string): string {
  let html = "";
  const lines = md.split("\n");
  let i = 0;
  let inCodeBlock = false;
  let codeLang = "";
  let codeLines: string[] = [];
  let inList = false;
  let listType: "ul" | "ol" = "ul";
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      const text = paragraphLines.join("\n");
      html += `<p>${inlineMarkdown(text)}</p>\n`;
      paragraphLines = [];
    }
  };

  const flushList = () => {
    if (inList) {
      html += `</${listType}>\n`;
      inList = false;
    }
  };

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code blocks
    if (line.startsWith("```")) {
      if (!inCodeBlock) {
        flushParagraph();
        flushList();
        inCodeBlock = true;
        codeLang = line.slice(3).trim();
        codeLines = [];
        i++;
        continue;
      } else {
        const langClass = codeLang ? ` class="language-${escapeHtml(codeLang)}"` : "";
        html += `<pre><code${langClass}>${escapeHtml(codeLines.join("\n"))}</code></pre>\n`;
        inCodeBlock = false;
        codeLang = "";
        codeLines = [];
        i++;
        continue;
      }
    }

    if (inCodeBlock) {
      codeLines.push(line);
      i++;
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      i++;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      flushList();
      const level = headingMatch[1]!.length;
      html += `<h${level}>${inlineMarkdown(headingMatch[2]!)}</h${level}>\n`;
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushParagraph();
      flushList();
      html += "<hr>\n";
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith("> ")) {
      flushParagraph();
      flushList();
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i]!.startsWith("> ") || lines[i]!.startsWith(">"))) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ""));
        i++;
      }
      html += `<blockquote><p>${inlineMarkdown(quoteLines.join("\n"))}</p></blockquote>\n`;
      continue;
    }

    // Unordered list
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      flushParagraph();
      if (!inList || listType !== "ul") {
        flushList();
        html += "<ul>\n";
        inList = true;
        listType = "ul";
      }
      html += `<li>${inlineMarkdown(ulMatch[2]!)}</li>\n`;
      i++;
      continue;
    }

    // Ordered list
    const olMatch = line.match(/^(\s*)\d+\.\s+(.+)$/);
    if (olMatch) {
      flushParagraph();
      if (!inList || listType !== "ol") {
        flushList();
        html += "<ol>\n";
        inList = true;
        listType = "ol";
      }
      html += `<li>${inlineMarkdown(olMatch[2]!)}</li>\n`;
      i++;
      continue;
    }

    // Table (simple)
    if (line.includes("|") && line.trim().startsWith("|")) {
      flushParagraph();
      flushList();
      const tableLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        tableLines.push(lines[i]!);
        i++;
      }
      html += renderTable(tableLines);
      continue;
    }

    // Regular paragraph line
    paragraphLines.push(line);
    i++;
  }

  // Close unclosed code block
  if (inCodeBlock) {
    const langClass = codeLang ? ` class="language-${escapeHtml(codeLang)}"` : "";
    html += `<pre><code${langClass}>${escapeHtml(codeLines.join("\n"))}</code></pre>\n`;
  }

  flushParagraph();
  flushList();

  return html;
}

function inlineMarkdown(text: string): string {
  let result = escapeHtml(text);

  // Images: ![alt](src)
  result = result.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1" />');

  // Links: [text](url)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  // Bold + italic: ***text*** or ___text___
  result = result.replace(/\*{3}(.+?)\*{3}/g, "<strong><em>$1</em></strong>");
  result = result.replace(/_{3}(.+?)_{3}/g, "<strong><em>$1</em></strong>");

  // Bold: **text** or __text__
  result = result.replace(/\*{2}(.+?)\*{2}/g, "<strong>$1</strong>");
  result = result.replace(/_{2}(.+?)_{2}/g, "<strong>$1</strong>");

  // Italic: *text* or _text_
  result = result.replace(/\*(.+?)\*/g, "<em>$1</em>");
  result = result.replace(/(?<!\w)_(.+?)_(?!\w)/g, "<em>$1</em>");

  // Strikethrough: ~~text~~
  result = result.replace(/~~(.+?)~~/g, "<del>$1</del>");

  // Inline code: `code`
  result = result.replace(/`([^`]+)`/g, "<code>$1</code>");

  // Line breaks
  result = result.replace(/  \n/g, "<br>");

  return result;
}

function renderTable(lines: string[]): string {
  const parseRow = (line: string): string[] =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());

  if (lines.length < 2) return "";

  const headers = parseRow(lines[0]!);
  // Skip separator line (line[1])
  const rows = lines.slice(2).map(parseRow);

  let html = "<table>\n<thead><tr>";
  for (const h of headers) {
    html += `<th>${inlineMarkdown(h)}</th>`;
  }
  html += "</tr></thead>\n<tbody>\n";
  for (const row of rows) {
    html += "<tr>";
    for (const cell of row) {
      html += `<td>${inlineMarkdown(cell)}</td>`;
    }
    html += "</tr>\n";
  }
  html += "</tbody></table>\n";
  return html;
}

// ─── HTML template ──────────────────────────────────────────────────────────

interface ThemeColors {
  bg: string;
  card: string;
  border: string;
  text: string;
  muted: string;
  codeBg: string;
  link: string;
  mode: "dark" | "light";
}

function getThemeColors(theme: Theme): ThemeColors {
  // Detect dark/light from theme
  const isDark = theme.name?.toLowerCase().includes("dark") !== false;
  if (isDark) {
    return {
      bg: "#0f1117",
      card: "#171b24",
      border: "#2b3343",
      text: "#e6edf3",
      muted: "#9da7b5",
      codeBg: "#13171e",
      link: "#58a6ff",
      mode: "dark",
    };
  }
  return {
    bg: "#f5f7fb",
    card: "#ffffff",
    border: "#d0d7de",
    text: "#1f2328",
    muted: "#57606a",
    codeBg: "#f7f7f7",
    link: "#0969da",
    mode: "light",
  };
}

function buildHtml(bodyHtml: string, colors: ThemeColors): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Markdown Preview</title>
<style>
:root {
  --bg: ${colors.bg};
  --card: ${colors.card};
  --border: ${colors.border};
  --text: ${colors.text};
  --muted: ${colors.muted};
  --code-bg: ${colors.codeBg};
  --link: ${colors.link};
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background: var(--bg);
  color: var(--text);
}
body {
  min-height: 100vh;
  padding: 28px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
}
#root {
  max-width: 900px;
  margin: 0 auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 24px 28px;
  line-height: 1.6;
  font-size: 16px;
  overflow-wrap: anywhere;
}
h1, h2, h3, h4, h5, h6 { margin-top: 1.2em; margin-bottom: 0.5em; line-height: 1.25; }
h1 { font-size: 2em; border-bottom: 1px solid var(--border); padding-bottom: 0.3em; }
h2 { font-size: 1.5em; border-bottom: 1px solid var(--border); padding-bottom: 0.25em; }
p, ul, ol, blockquote, table { margin-top: 0; margin-bottom: 1em; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
blockquote {
  margin-left: 0; padding: 0 1em;
  border-left: 0.25em solid var(--border);
  color: var(--muted);
}
pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  overflow-x: auto;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
}
:not(pre) > code {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 0.12em 0.35em;
}
table { border-collapse: collapse; display: block; max-width: 100%; overflow: auto; }
th, td { border: 1px solid var(--border); padding: 6px 12px; }
th { background: var(--code-bg); }
hr { border: 0; border-top: 1px solid var(--border); margin: 1.25em 0; }
img { max-width: 100%; }
del { opacity: 0.5; }
</style>
</head>
<body>
  <article id="root">${bodyHtml}</article>
</body>
</html>`;
}

// ─── Session helpers ────────────────────────────────────────────────────────

interface AssistantMessage {
  index: number;
  markdown: string;
  preview: string;
}

function getAssistantMessages(ctx: ExtensionCommandContext): AssistantMessage[] {
  const branch = ctx.sessionManager.getBranch();
  const messages: AssistantMessage[] = [];
  let messageIndex = 0;

  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (!("role" in msg) || msg.role !== "assistant") continue;

    const textBlocks = msg.content.filter(
      (c): c is { type: "text"; text: string } => c.type === "text" && !!c.text.trim(),
    );
    if (textBlocks.length === 0) continue;

    const markdown = textBlocks.map((c) => c.text).join("\n\n");
    const firstLine = markdown.split("\n").find((l) => l.trim().length > 0) ?? "";
    const preview = firstLine.replace(/^#+\s*/, "").slice(0, 80);
    messages.push({ index: messageIndex, markdown, preview });
    messageIndex++;
  }

  return messages;
}

function getLastAssistantMarkdown(ctx: ExtensionCommandContext): string | undefined {
  const messages = getAssistantMessages(ctx);
  return messages.length > 0 ? messages[messages.length - 1]!.markdown : undefined;
}

// ─── Render + screenshot via cmux ───────────────────────────────────────────

async function renderToFile(markdown: string, colors: ThemeColors): Promise<string> {
  const hash = createHash("sha256")
    .update(RENDER_VERSION)
    .update("\0")
    .update(colors.mode)
    .update("\0")
    .update(markdown)
    .digest("hex");
  const htmlPath = join(CACHE_DIR, `${hash}.html`);

  if (!existsSync(htmlPath)) {
    await mkdir(CACHE_DIR, { recursive: true });
    const bodyHtml = markdownToHtml(markdown);
    const fullHtml = buildHtml(bodyHtml, colors);
    await writeFile(htmlPath, fullHtml, "utf-8");
  }

  return htmlPath;
}

interface ScreenshotResult {
  base64Png: string;
  surfaceId: string;
}

async function screenshotViaCmux(htmlPath: string): Promise<ScreenshotResult> {
  const fileUrl = pathToFileURL(htmlPath).href;

  // Open a new browser split
  const output = cmux(["browser", "open", fileUrl], 15_000);
  const surfaceMatch = output.match(/surface=(surface:\d+)/) ?? output.match(/(surface:\d+)/);
  if (!surfaceMatch) {
    throw new Error(`Failed to open cmux browser: ${output}`);
  }
  const surfaceId = surfaceMatch[1]!;

  // Wait for page to load
  try {
    cmux(["browser", "--surface", surfaceId, "wait", "--load-state", "complete", "--timeout-ms", "8000"], 10_000);
  } catch {
    // Timeout is non-fatal — page may still be usable
  }

  // Small delay for rendering
  await new Promise((r) => setTimeout(r, 300));

  // Take screenshot
  const screenshotPath = join(CACHE_DIR, `screenshot-${Date.now()}.png`);
  await mkdir(CACHE_DIR, { recursive: true });
  cmux(["browser", "--surface", surfaceId, "screenshot", "--out", screenshotPath], 10_000);

  const buffer = await readFile(screenshotPath);
  await unlink(screenshotPath).catch(() => {});

  // Close the browser split
  try {
    cmux(["close-surface", "--surface", surfaceId], 5_000);
  } catch {
    // Non-fatal — surface may already be closed
  }

  return {
    base64Png: buffer.toString("base64"),
    surfaceId,
  };
}

async function openInCmuxBrowser(htmlPath: string): Promise<string> {
  const fileUrl = pathToFileURL(htmlPath).href;
  const output = cmux(["browser", "open", fileUrl], 15_000);
  const surfaceMatch = output.match(/surface=(surface:\d+)/) ?? output.match(/(surface:\d+)/);
  if (!surfaceMatch) {
    throw new Error(`Failed to open cmux browser: ${output}`);
  }
  return surfaceMatch[1]!;
}

// ─── Preview overlay ────────────────────────────────────────────────────────

class PreviewOverlay {
  private container = new Container();
  private statusLine: string | undefined;
  private isRefreshing = false;
  private imageId: number | undefined;
  private readonly useKittyDeletion = getCapabilities().images === "kitty";

  constructor(
    private tui: TUI,
    private theme: Theme,
    private base64Png: string,
    private done: () => void,
    private refresh: () => Promise<string>,
  ) {
    if (this.useKittyDeletion) {
      this.imageId = allocateImageId();
    }
    this.rebuild();
  }

  private clearImage(): void {
    if (this.useKittyDeletion && this.imageId !== undefined) {
      try {
        this.tui.terminal.write(deleteKittyImage(this.imageId));
      } catch {}
    }
  }

  private rebuild(): void {
    this.container.clear();

    const title = `${this.theme.bold("Markdown Preview")}`;
    this.container.addChild(new Text(this.theme.fg("accent", title), 0, 0));

    const controls = `${matchesKey ? "esc" : "q"} close • r refresh`;
    this.container.addChild(new Text(this.theme.fg("dim", controls), 0, 0));

    if (this.statusLine) {
      this.container.addChild(new Text(this.statusLine, 0, 0));
    }

    this.container.addChild(new Spacer(1));
    this.container.addChild(
      new Image(this.base64Png, "image/png", {
        fallbackColor: (str: string) => this.theme.fg("muted", str),
      }, {
        maxWidthCells: 280,
        imageId: this.imageId,
      }),
    );
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.clearImage();
      this.done();
      return;
    }

    if (matchesKey(data, "r") && !this.isRefreshing) {
      this.isRefreshing = true;
      this.statusLine = this.theme.fg("warning", "Refreshing...");
      this.rebuild();
      this.tui.requestRender();

      void this.refresh()
        .then((newPng) => {
          this.clearImage();
          this.base64Png = newPng;
          if (this.useKittyDeletion) this.imageId = allocateImageId();
          this.statusLine = this.theme.fg("success", "Refreshed.");
        })
        .catch((err) => {
          this.statusLine = this.theme.fg("error", `Refresh failed: ${err.message}`);
        })
        .finally(() => {
          this.isRefreshing = false;
          this.rebuild();
          this.tui.requestRender();
        });
    }
  }

  render(width: number): string[] {
    return this.container.render(width);
  }

  invalidate(): void {
    this.container.invalidate();
    this.rebuild();
  }

  dispose(): void {
    this.clearImage();
  }
}

// ─── Pick message UI ────────────────────────────────────────────────────────

async function pickAssistantMessage(ctx: ExtensionCommandContext): Promise<string | null> {
  const messages = getAssistantMessages(ctx);

  if (messages.length === 0) {
    ctx.ui.notify("No assistant messages in current branch.", "warning");
    return null;
  }

  if (messages.length === 1) {
    return messages[0]!.markdown;
  }

  const items: SelectItem[] = messages.map((msg, i) => ({
    value: String(i),
    label: `Response ${msg.index + 1}`,
    description: msg.preview,
  }));

  const result = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", theme.bold("Select Response to Preview")), 1, 0));

    const selectList = new SelectList(items, Math.min(items.length, 10), {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("warning", text),
    });

    // Start at last (most recent)
    for (let i = 0; i < items.length - 1; i++) {
      selectList.handleInput("\x1b[B");
    }

    selectList.onSelect = (item: any) => done(item.value);
    selectList.onCancel = () => done(null);
    container.addChild(selectList);

    container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc cancel"), 1, 0));

    return {
      render(width: number) { return container.render(width); },
      invalidate() { container.invalidate(); },
      handleInput(data: string) { selectList.handleInput(data); tui.requestRender(); },
    };
  });

  if (result === null) return null;
  const selected = messages[Number(result)];
  return selected ? selected.markdown : null;
}

// ─── Argument parsing ───────────────────────────────────────────────────────

interface ParsedArgs {
  mode: "terminal" | "browser";
  pick: boolean;
  file?: string;
  help: boolean;
  error?: string;
}

function parseArgs(args: string): ParsedArgs {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  let mode: "terminal" | "browser" = "terminal";
  let pick = false;
  let file: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;

    if (t === "--help" || t === "-h" || t === "help") {
      return { mode, pick, help: true };
    }
    if (t === "--pick" || t === "-p" || t === "pick") {
      pick = true;
      continue;
    }
    if (t === "--browser" || t === "browser") {
      mode = "browser";
      continue;
    }
    if (t === "--file" || t === "-f") {
      const next = tokens[i + 1];
      if (!next || next.startsWith("-")) {
        return { mode, pick, help: false, error: "Missing path after --file." };
      }
      file = next;
      i++;
      continue;
    }
    // Bare arg → file path
    if (!file && !t.startsWith("-")) {
      file = t;
      continue;
    }

    return { mode, pick, help: false, error: `Unknown argument: "${t}"` };
  }

  if (file && pick) {
    return { mode, pick, help: false, error: "Cannot use --pick and --file together." };
  }

  return { mode, pick, file, help: false };
}

// ─── Main command ───────────────────────────────────────────────────────────

async function runPreview(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const parsed = parseArgs(args);

  if (parsed.help) {
    ctx.ui.notify(
      "Usage: /preview [--pick|-p] [--file|-f <path>] [--browser]\n" +
      "  (default)   — screenshot in terminal\n" +
      "  --browser   — open in cmux browser split\n" +
      "  --pick      — choose which assistant response\n" +
      "  --file path — preview a file",
      "info",
    );
    return;
  }

  if (parsed.error) {
    ctx.ui.notify(parsed.error, "error");
    return;
  }

  if (!isCmuxAvailable()) {
    ctx.ui.notify(
      "cmux is not available. This plugin requires cmux browser.\n" +
      "Make sure you're running inside a cmux terminal.",
      "error",
    );
    return;
  }

  await ctx.waitForIdle();

  // Resolve markdown content
  let markdown: string | undefined;
  if (parsed.file) {
    try {
      const expanded = parsed.file.startsWith("~/")
        ? join(homedir(), parsed.file.slice(2))
        : parsed.file;
      const filePath = resolvePath(ctx.cwd, expanded);
      markdown = await readFile(filePath, "utf-8");
    } catch (err: any) {
      ctx.ui.notify(`Failed to read file: ${err.message}`, "error");
      return;
    }
  } else if (parsed.pick) {
    const picked = await pickAssistantMessage(ctx);
    if (picked === null) return;
    markdown = picked;
  } else {
    markdown = getLastAssistantMarkdown(ctx);
  }

  if (!markdown) {
    ctx.ui.notify("No markdown content to preview.", "warning");
    return;
  }

  const colors = getThemeColors(ctx.ui.theme);
  const htmlPath = await renderToFile(markdown, colors);

  // Browser mode: just open and leave it
  if (parsed.mode === "browser") {
    try {
      await openInCmuxBrowser(htmlPath);
      ctx.ui.notify("Preview opened in cmux browser split.", "info");
    } catch (err: any) {
      ctx.ui.notify(`Browser preview failed: ${err.message}`, "error");
    }
    return;
  }

  // Terminal mode: screenshot → inline image overlay
  try {
    const { base64Png } = await screenshotViaCmux(htmlPath);

    await ctx.ui.custom<void>((tui, theme, _kb, done) =>
      new PreviewOverlay(
        tui,
        theme,
        base64Png,
        done,
        async () => {
          const result = await screenshotViaCmux(htmlPath);
          return result.base64Png;
        },
      ),
    );
  } catch (err: any) {
    ctx.ui.notify(`Preview failed: ${err.message}`, "error");
  }
}

// ─── Plugin entry ───────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  pi.registerCommand("preview", {
    description:
      "Rendered markdown preview — screenshot in terminal or open in cmux browser split",
    handler: runPreview,
  });

  pi.registerCommand("preview-browser", {
    description: "Open rendered markdown preview in cmux browser split (stays open)",
    handler: async (args, ctx) => {
      await runPreview(`--browser ${args}`.trim(), ctx);
    },
  });

  pi.registerCommand("preview-clear-cache", {
    description: "Clear rendered preview cache (~/.pi/cache/markdown-preview)",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      try {
        const { rm } = await import("node:fs/promises");
        await rm(CACHE_DIR, { recursive: true, force: true });
        ctx.ui.notify(`Cleared preview cache: ${CACHE_DIR}`, "info");
      } catch (err: any) {
        ctx.ui.notify(`Failed to clear cache: ${err.message}`, "error");
      }
    },
  });
}
