import { describe, expect, it } from "vite-plus/test";
import { painted } from "./extensions.types.ts";
import {
  describeToolCall,
  describeToolResult,
  renderStatusLine,
  renderToolResult,
  sanitizeTerminalText,
  wrapCells,
} from "../extensions/shared/tui.ts";

const ESC = String.fromCodePoint(27);
const NUL = String.fromCodePoint(0);
const BEL = String.fromCodePoint(7);
const C1 = String.fromCodePoint(155);
const UNICODE_LAYOUT_CONTROLS = [0x202e, 0x200b, 0x2028, 0x2029].map((codePoint) =>
  String.fromCodePoint(codePoint),
);

/** Both theme methods are optional, so a bare object has to render too. */
const plain = {};

describe("call lines", () => {
  it("leads with the question and keeps the profile as a fact", () => {
    const line = describeToolCall(
      "Recall",
      {
        namespace: "default",
        profile: "oritwoen",
        query: "what do I know about TUI rendering",
        thinkingLevel: "medium",
      },
      { symbol: "🔎" },
    );

    expect(line.symbol).toBe("🔎");
    expect(line.title).toBe("Recall");
    expect(line.description).toBe("what do I know about TUI rendering");
    expect(line.meta).toEqual(["default/oritwoen", "thinking medium"]);
  });

  it("falls back to the profile when the call has no subject of its own", () => {
    const line = describeToolCall("List Memories", {
      namespace: "default",
      profile: "oritwoen",
      limit: 25,
    });

    expect(line.description).toBe("default/oritwoen");
    expect(line.meta).toEqual(["limit 25"]);
  });

  it("describes a namespace call by its namespace alone", () => {
    const line = describeToolCall("Create Memory Namespace", { namespace: "scratch" });

    expect(line.description).toBe("scratch");
    expect(line.meta).toBeUndefined();
  });

  it("names every memory a batched get asks for", () => {
    const line = describeToolCall("Get Memory", {
      namespace: "default",
      profile: "oritwoen",
      memoryIds: ["01M0A", "01M0B"],
    });

    expect(line.description).toBe("01M0A, 01M0B");
    expect(line.meta).toEqual(["default/oritwoen"]);
  });

  it("counts the messages handed to ingestion", () => {
    const line = describeToolCall("Ingest Messages", {
      namespace: "default",
      profile: "oritwoen",
      messages: [{ content: "one" }, { content: "two" }, { content: "three" }],
    });

    expect(line.meta).toEqual(["messages 3"]);
  });

  it("counts the profiles a remember call copies into", () => {
    const line = describeToolCall("Remember", {
      namespace: "research",
      profile: "project",
      content: "shared fact",
      copies: [{ namespace: "research", profile: "shared" }],
    });

    expect(line.meta).toEqual(["research/project", "copies 1"]);
  });

  it("marks copies that name their source", () => {
    const line = describeToolCall("Remember", {
      content: "shared fact",
      copies: [{ namespace: "research", profile: "shared" }],
      copySource: true,
    });

    expect(line.meta).toEqual(["copies 1 with source"]);
  });

  it("marks a write that reports what it superseded", () => {
    const line = describeToolCall("Remember", { content: "a fact", reportSuperseded: true });

    expect(line.meta).toEqual(["reports superseded"]);
  });

  it("marks a read that names successors", () => {
    const line = describeToolCall("Get Memories", { memoryIds: ["a"], reportSuccessor: true });

    expect(line.meta).toEqual(["names successors"]);
  });

  it("carries no icon when the harness reports no state", () => {
    expect(describeToolCall("Recall", { query: "q" }).icon).toBeUndefined();
  });

  it("reads the running state from either harness", () => {
    expect(describeToolCall("Recall", {}, { state: { isPartial: true } }).icon).toBe("pending");
    expect(
      describeToolCall("Recall", {}, { state: { isPartial: true, spinnerFrame: 2 } }).icon,
    ).toBe("running");
    expect(
      describeToolCall("Recall", {}, { state: { isPartial: true, executionStarted: true } }).icon,
    ).toBe("running");
    expect(describeToolCall("Recall", {}, { state: { isPartial: false } }).icon).toBe("done");
  });

  it("cuts a long subject down to one field", () => {
    const line = describeToolCall("Recall", { query: "słowo ".repeat(60) });

    expect(line.description).toHaveLength(72);
    expect(line.description?.endsWith("…")).toBe(true);
  });

  it("survives arguments that are not an object", () => {
    expect(describeToolCall("Recall", "not an object").description).toBeUndefined();
    expect(describeToolCall("Recall", undefined).title).toBe("Recall");
  });

  it("strips terminal control sequences out of model arguments", () => {
    const line = describeToolCall("Recall", {
      query: `${ESC}[31mred${ESC}]0;title${BEL}${NUL}text`,
    });

    expect(line.description).toBe("red text");
  });
});

describe("result lines", () => {
  it("names what the service assigned to a stored memory", () => {
    const line = describeToolResult(
      {
        content: [{ type: "text", text: "{}" }],
        details: { id: "01M0", type: "fact", sessionId: "claude-memory-1", summary: "s" },
      },
      false,
    );

    expect(line.icon).toBe("done");
    expect(line.meta).toEqual(["01M0", "fact", "session claude-memory-1"]);
  });

  it("counts a page and says when another one waits", () => {
    const line = describeToolResult(
      { content: [], details: { memories: [{ id: "a" }, { id: "b" }], hasMore: true } },
      false,
    );

    expect(line.meta).toEqual(["2 memories", "more pages"]);
  });

  it("counts the profiles a namespace page holds", () => {
    const line = describeToolResult(
      { content: [], details: { namespace: "default", profiles: [{ name: "agent" }] } },
      false,
    );

    expect(line.meta).toEqual(["1 profile"]);
  });

  it("leaves the delete count to the sentence the tool already wrote", () => {
    const line = describeToolResult(
      {
        content: [{ text: "Deleted session s1 in default/oritwoen, holding 3 memories." }],
        details: {
          namespace: "default",
          profile: "oritwoen",
          sessionId: "s1",
          listedMemories: 3,
          listedAtLeast: false,
        },
      },
      false,
    );

    expect(line.meta).toEqual(["session s1"]);
  });

  it("names a namespace the way every other tool addresses it", () => {
    const line = describeToolResult(
      { content: [], details: { id: "8f2b1c", name: "scratch" } },
      false,
    );

    expect(line.meta).toEqual(["scratch"]);
  });

  it("puts the failure first and keeps the tool name out of the line", () => {
    const line = describeToolResult(
      { content: [{ type: "text", text: "Memory not found\nid: 01M0" }] },
      true,
    );

    expect(line.icon).toBe("error");
    expect(line.badge).toBe("failed");
    expect(line.description).toBe("Memory not found");
    expect(line.title).toBeUndefined();
  });

  it("keeps a streamed update on one descriptive running line", () => {
    const result = { content: [{ type: "text", text: "Searching memories" }], details: {} };
    const line = describeToolResult(result, false, { isPartial: true, spinnerFrame: 2 });

    expect(line.icon).toBe("running");
    expect(line.spinnerFrame).toBe(2);
    expect(line.description).toBe("Searching memories");
    expect(line.badge).toBeUndefined();
    expect(
      renderToolResult(
        { result: result, isError: false, options: { isPartial: true, spinnerFrame: 2 } },
        plain,
      ),
    ).toBe("⠹ Searching memories");
  });

  it("counts the candidates behind a recall answer", () => {
    const line = describeToolResult(
      { content: [], details: { candidates: [{ id: "a" }, { id: "b" }] } },
      false,
    );

    expect(line.meta).toEqual(["2 candidates"]);
  });

  it("ignores details that are not a record", () => {
    expect(describeToolResult({ content: [], details: "text" }, false).meta).toBeUndefined();
  });
});

describe("status line rendering", () => {
  it("paints the icon, the title and the facts", () => {
    const text = renderStatusLine(
      {
        icon: "done",
        symbol: "🔎",
        title: "Recall",
        description: "q",
        meta: ["default/oritwoen"],
      },
      painted,
    );

    expect(text).toBe("<success>✓ <accent>🔎 <toolTitle><b>Recall <dim>q <muted>default/oritwoen");
  });

  it("animates the spinner from the frame the harness reports", () => {
    expect(renderStatusLine({ icon: "running", spinnerFrame: 12 }, plain)).toBe("⠹");
    expect(renderStatusLine({ icon: "running" }, plain)).toBe("◌");
  });

  it("reads without a theme", () => {
    expect(renderStatusLine({ icon: "error", description: "boom", badge: "failed" }, plain)).toBe(
      "✗ boom (failed)",
    );
  });
});

describe("result rendering", () => {
  const body = (lines: number) =>
    Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join("\n");

  it("previews ten lines and counts the rest", () => {
    const text = renderToolResult(
      { result: { content: [{ text: body(14) }] }, isError: false, options: {} },
      plain,
    );
    const rendered = text.split("\n");

    expect(rendered).toHaveLength(12);
    expect(rendered[1]).toBe("  line 1");
    expect(rendered.at(-1)).toBe("  … 4 more lines · expand to view");
  });

  it("shows every line once the user expands the result", () => {
    const text = renderToolResult(
      { result: { content: [{ text: body(14) }] }, isError: false, options: { expanded: true } },
      plain,
    );

    expect(text.split("\n")).toHaveLength(15);
    expect(text).not.toContain("more lines");
  });

  it("cuts a long line down in the preview and shows it whole once expanded", () => {
    /** Longer than the sanitizer's own cap, or the expanded half of this proves nothing. */
    const memory = `{"content":"${"z".repeat(3000)}"}`;
    const collapsed = renderToolResult(
      { result: { content: [{ text: memory }] }, isError: false, options: {} },
      plain,
    );
    const opened = renderToolResult(
      { result: { content: [{ text: memory }] }, isError: false, options: { expanded: true } },
      plain,
    );

    expect(collapsed.split("\n")[1]).toHaveLength(202);
    expect(collapsed.endsWith("…")).toBe(true);
    expect(opened.split("\n")[1]).toHaveLength(memory.length + 2);
  });

  it("keeps the indentation a listing depends on", () => {
    const text = renderToolResult(
      {
        result: { content: [{ text: "memories:\n    - id: 01M0\n    - id: 01M1" }] },
        isError: false,
        options: {},
      },
      plain,
    );

    expect(text.split("\n")[1]).toBe("  memories:");
    expect(text.split("\n")[2]).toBe("      - id: 01M0");
  });

  it("does not reprint an error line the header showed in full", () => {
    /** 85 raw characters, 55 once the header collapses the padding. */
    const padded = `${"  ".repeat(10)}Failed to reach the memory service after three attempts${"  ".repeat(5)}`;

    const text = renderToolResult(
      { result: { content: [{ text: `${padded}\nsecond line` }] }, isError: true, options: {} },
      plain,
    );

    expect(text).toBe(
      "✗ Failed to reach the memory service after three attempts (failed)\n  second line",
    );
  });

  it("still prints an error line the header had to cut short", () => {
    const text = renderToolResult(
      { result: { content: [{ text: `${"e".repeat(100)}\nsecond` }] }, isError: true, options: {} },
      plain,
    );

    expect(text.split("\n")[1]).toBe(`  ${"e".repeat(100)}`);
  });

  it("does not print the first error line twice", () => {
    const text = renderToolResult(
      { result: { content: [{ text: "Memory not found\nid: 01M0" }] }, isError: true, options: {} },
      plain,
    );

    expect(text).toBe("✗ Memory not found (failed)\n  id: 01M0");
  });

  it("prints a header alone when the tool returned no text", () => {
    expect(
      renderToolResult(
        { result: { content: [], details: { id: "01M0" } }, isError: false, options: {} },
        plain,
      ),
    ).toBe("✓ 01M0");
  });

  it("strips control bytes out of the stored text it prints", () => {
    const text = renderToolResult(
      { result: { content: [{ text: `${ESC}[2J${NUL}wiped` }] }, isError: false, options: {} },
      plain,
    );

    expect(text.split("\n")[1]).toBe("   wiped");
  });

  it("strips Unicode format and separator controls from stored text", () => {
    const text = renderToolResult(
      {
        result: { content: [{ text: `before${UNICODE_LAYOUT_CONTROLS.join("")}after` }] },
        isError: false,
        options: {},
      },
      plain,
    );

    expect(text.split("\n")[1]).toBe("  before    after");
  });

  it("skips result parts that carry no text", () => {
    const text = renderToolResult(
      {
        result: {
          content: [
            { type: "image", data: "..." },
            { type: "text", text: "kept" },
          ],
        },
        isError: false,
        options: {},
      },
      plain,
    );

    expect(text.split("\n")[1]).toBe("  kept");
  });
});

describe("surrogate safety", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("replaces an unpaired code unit the model sent", () => {
    expect(sanitizeTerminalText(`start${String.fromCodePoint(0xd800)}end`)).toBe("start end");
    expect(sanitizeTerminalText(`a${String.fromCodePoint(0xdc00)}b`)).toBe("a b");
  });

  it("keeps a real pair whole", () => {
    expect(sanitizeTerminalText(`a${"\u{1F600}"}b`)).toBe(`a${"\u{1F600}"}b`);
  });

  it("never cuts a status field through a pair", () => {
    const line = describeToolCall("Recall", { query: `${"q".repeat(70)}${"\u{1F600}"}rest` });

    expect(lone.test(line.description!)).toBe(false);
  });

  it("never cuts a preview line through a pair", () => {
    const body = `${"y".repeat(198)}${"\u{1F600}"}${"z".repeat(50)}`;
    const preview = renderToolResult(
      { result: { content: [{ text: body }] }, isError: false, options: {} },
      plain,
    ).split("\n")[1];

    expect(lone.test(preview!)).toBe(false);
  });
});

describe("cell wrapping", () => {
  it("keeps wide characters and combining marks whole", () => {
    expect(wrapCells("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(wrapCells("日本語x", 4)).toEqual(["日本", "語x"]);
    expect(wrapCells("1\u{FE0F}\u{20E3}a\u{301}bc", 4)).toEqual([
      "1\u{FE0F}\u{20E3}a\u{301}b",
      "c",
    ]);
  });

  it("counts an emoji with a skin tone as two cells", () => {
    expect(wrapCells("👍🏽👍🏽ab", 4)).toEqual(["👍🏽👍🏽", "ab"]);
  });

  it("carries colors over to the next row", () => {
    const red = `${ESC}[31m`;
    const reset = `${ESC}[39m`;
    expect(wrapCells(`${red}abcdef${reset}g`, 4)).toEqual([
      `${red}abcd${ESC}[0m`,
      `${red}ef${reset}g`,
    ]);
  });

  it("draws a grapheme wider than a whole row as an ellipsis", () => {
    expect(wrapCells("日本a", 1)).toEqual(["…", "…", "a"]);
    expect(wrapCells("a🔎", 2)).toEqual(["a", "🔎"]);
  });

  it("gives an empty line one empty row", () => {
    expect(wrapCells("", 4)).toEqual([""]);
  });
});

describe("field sanitization", () => {
  it("drops a lone C1 introducer together with the sequence it opens", () => {
    expect(sanitizeTerminalText(`${C1}31mplain`)).toBe("plain");
  });

  it("strips Unicode format and separator controls", () => {
    expect(sanitizeTerminalText(`before${UNICODE_LAYOUT_CONTROLS.join("")}after`)).toBe(
      "before after",
    );
  });

  it("collapses a value into one line", () => {
    expect(sanitizeTerminalText("  two\n\nlines  ")).toBe("two lines");
  });

  it("accepts values the schema never promised", () => {
    expect(sanitizeTerminalText(42)).toBe("42");
    expect(sanitizeTerminalText(null)).toBe("null");
  });
});
