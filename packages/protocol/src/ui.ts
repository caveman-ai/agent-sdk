// Constrained, streamable native UI block protocol and incremental partial-JSON compiler.
//
// Models can emit interactive, structured UI blocks inline via fenced ```caveman-ui / ```ui
// JSON blocks or over the wire via `agent.ui.block.delta` / `agent.ui.block` events.
//
// Design invariants:
// 1. Constrained component catalog: only declarative, branded primitives — never raw JS eval.
// 2. Implicit closing while streaming: partial JSON strings, arrays, and objects auto-close
//    deterministically so blocks mount and populate progressively as tokens arrive.
// 3. Fault-tolerant degradation: unknown components or invalid inputs return null (or safe
//    defaults) and every valid block carries deterministic `fallback_markdown` for plain-text,
//    CLI, log, and copy-as-Markdown consumers.

export const UI_COMPONENT_KINDS = [
  "metrics",
  "comparison",
  "chart",
  "checklist",
  "tabs",
  "callout",
  "kv",
] as const;

export type UiComponentKind = (typeof UI_COMPONENT_KINDS)[number];

export type UiTone = "neutral" | "info" | "success" | "warning" | "destructive";

export interface UiMetricItem {
  readonly label: string;
  readonly value: string;
  readonly delta?: string;
  readonly tone?: UiTone;
}

export interface UiMetricsProps {
  readonly title?: string;
  readonly items: ReadonlyArray<UiMetricItem>;
}

export interface UiComparisonRow {
  readonly label: string;
  readonly values: ReadonlyArray<string>;
  readonly highlight?: boolean;
}

export interface UiComparisonProps {
  readonly title?: string;
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<UiComparisonRow>;
}

export interface UiChartDatum {
  readonly label: string;
  readonly value: number;
  readonly tone?: UiTone;
}

export interface UiChartProps {
  readonly title?: string;
  readonly kind?: "bar" | "horizontal" | "sparkline";
  readonly unit?: string;
  readonly series: ReadonlyArray<UiChartDatum>;
}

export interface UiChecklistItem {
  readonly id: string;
  readonly label: string;
  readonly checked?: boolean;
  readonly note?: string;
}

export interface UiChecklistProps {
  readonly title?: string;
  readonly items: ReadonlyArray<UiChecklistItem>;
}

export interface UiTabItem {
  readonly id: string;
  readonly label: string;
  readonly content: string;
}

export interface UiTabsProps {
  readonly title?: string;
  readonly tabs: ReadonlyArray<UiTabItem>;
}

export interface UiCalloutProps {
  readonly title?: string;
  readonly tone?: Exclude<UiTone, "neutral">;
  readonly body: string;
}

export interface UiKvItem {
  readonly key: string;
  readonly value: string;
  readonly mono?: boolean;
}

export interface UiKvProps {
  readonly title?: string;
  readonly items: ReadonlyArray<UiKvItem>;
}

export type UiBlockProps =
  | UiMetricsProps
  | UiComparisonProps
  | UiChartProps
  | UiChecklistProps
  | UiTabsProps
  | UiCalloutProps
  | UiKvProps
  | Readonly<Record<string, unknown>>;

export interface UiBlock {
  /** Stable block identity across streaming updates so client interaction state survives chunks. */
  readonly id: string;
  readonly component: UiComponentKind;
  readonly props: Readonly<Record<string, unknown>>;
  readonly streaming: boolean;
  /** Pure Markdown representation for CLI, logs, copy-as-Markdown, and non-UI clients. */
  readonly fallback_markdown: string;
}

const COMPONENT_SET: ReadonlySet<string> = new Set(UI_COMPONENT_KINDS);
const TONE_SET: ReadonlySet<string> = new Set(["neutral", "info", "success", "warning", "destructive"]);

export function isUiComponentKind(value: unknown): value is UiComponentKind {
  return typeof value === "string" && COMPONENT_SET.has(value);
}

/**
 * Repairs an incomplete JSON value streamed token-by-token by implicitly closing
 * open strings, dropping incomplete trailing object keys/colons/commas, completing
 * partial primitive literals, and closing all open `{` / `[` containers.
 *
 * Returns `null` when the prefix cannot be interpreted as valid JSON yet.
 */
export function repairPartialJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  // Fast path: already complete valid JSON.
  try {
    return JSON.parse(trimmed);
  } catch {
    // Continue to single-pass incremental repair.
  }

  // Only attempt structural repair for JSON objects or arrays.
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return null;

  const stack: Array<"{" | "["> = [];
  let inString = false;
  let escape = false;
  let out = "";

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    out += ch;
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" && stack.at(-1) === "{") {
      stack.pop();
    } else if (ch === "]" && stack.at(-1) === "[") {
      stack.pop();
    }
  }

  if (inString) {
    // Remove dangling escape backslash so the implicit closing quote is valid JSON.
    if (escape && out.endsWith("\\")) out = out.slice(0, -1);
    // Strip incomplete \uXXXX escape at the very tail only when preceded by an odd number of backslashes.
    const unicodeTail = /\\u[0-9a-fA-F]{0,3}$/.exec(out);
    if (unicodeTail) {
      let backslashes = 0;
      for (let k = unicodeTail.index; k >= 0 && out[k] === "\\"; k--) backslashes++;
      if (backslashes % 2 === 1) out = out.slice(0, unicodeTail.index);
    }
    out += '"';
  }

  // Clean incomplete trailing tokens at container boundaries.
  let repaired = out.trimEnd();
  // Repeatedly trim dangling separators, incomplete literals, or unpaired object keys.
  for (let pass = 0; pass < 4; pass++) {
    const before = repaired;
    // Complete or drop truncated primitive literals (`tru`, `fals`, `nul`) or dangling number parts (`-`, `12.`, `1e+`).
    repaired = repaired.replace(/(?<=[:[,]\s*)(?:t(?:r(?:u)?)?|f(?:a(?:l(?:s)?)?)?|n(?:u(?:l)?)?)$/, (m) => {
      if ("true".startsWith(m)) return "true";
      if ("false".startsWith(m)) return "false";
      if ("null".startsWith(m)) return "null";
      return "null";
    });
    repaired = repaired.replace(/(?<=[:[,]\s*)-$/, "0");
    repaired = repaired.replace(/(?<=[:[,]\s*-?\d+)\.$/, ".0");
    repaired = repaired.replace(/(?<=[:[,]\s*-?\d+(?:\.\d+)?)[eE][+-]?$/, "");

    // Trailing comma before implicit close.
    repaired = repaired.replace(/,\s*$/, "");

    // Dangling `"key":` or `"key"` inside an open object -> strip in linear time.
    if (stack.at(-1) === "{") {
      repaired = stripTrailingObjectKey(repaired);
      repaired = repaired.replace(/,\s*$/, "");
    }

    if (repaired === before) break;
  }

  // Implicitly close every open container, innermost first.
  for (let i = stack.length - 1; i >= 0; i--) {
    repaired += stack[i] === "{" ? "}" : "]";
  }

  try {
    return JSON.parse(repaired);
  } catch {
    return null;
  }
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;

const asTone = (value: unknown): UiTone | undefined =>
  typeof value === "string" && TONE_SET.has(value) ? (value as UiTone) : undefined;

function normalizeProps(component: UiComponentKind, raw: Record<string, unknown>): Record<string, unknown> {
  const title = typeof raw.title === "string" && raw.title.trim() !== "" ? raw.title.trim() : undefined;
  const base = title === undefined ? {} : { title };

  switch (component) {
    case "metrics": {
      const items = Array.isArray(raw.items)
        ? raw.items.flatMap((entry): UiMetricItem[] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            const label = asString(rec.label);
            const value = asString(rec.value);
            if (!label && !value) return [];
            const delta = asString(rec.delta);
            const tone = asTone(rec.tone);
            return [
              {
                label: label ?? "",
                value: value ?? "",
                ...(delta === undefined ? {} : { delta }),
                ...(tone === undefined ? {} : { tone }),
              },
            ];
          })
        : [];
      return { ...base, items };
    }
    case "comparison": {
      const columns = Array.isArray(raw.columns) ? raw.columns.map((c) => asString(c) ?? "") : [];
      const rows = Array.isArray(raw.rows)
        ? raw.rows.flatMap((entry): UiComparisonRow[] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            const label = asString(rec.label);
            const values = Array.isArray(rec.values) ? rec.values.map((v) => asString(v) ?? "") : [];
            if (!label && values.length === 0) return [];
            return [
              {
                label: label ?? "",
                values,
                ...(rec.highlight === true ? { highlight: true } : {}),
              },
            ];
          })
        : [];
      return { ...base, columns, rows };
    }
    case "chart": {
      const kind = raw.kind === "horizontal" || raw.kind === "sparkline" || raw.kind === "bar" ? raw.kind : "horizontal";
      const unit = typeof raw.unit === "string" ? raw.unit : undefined;
      const series = Array.isArray(raw.series)
        ? raw.series.flatMap((entry): UiChartDatum[] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            const label = asString(rec.label);
            const rawValue = rec.value;
            const num =
              typeof rawValue === "number"
                ? rawValue
                : typeof rawValue === "string" && rawValue.trim() !== ""
                  ? Number(rawValue)
                  : Number.NaN;
            if (!label || !Number.isFinite(num)) return [];
            const tone = asTone(rec.tone);
            return [{ label, value: num, ...(tone === undefined ? {} : { tone }) }];
          })
        : [];
      return { ...base, kind, ...(unit === undefined ? {} : { unit }), series };
    }
    case "checklist": {
      const items = Array.isArray(raw.items)
        ? raw.items.flatMap((entry, index): UiChecklistItem[] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            const label = asString(rec.label);
            if (!label) return [];
            const id = asString(rec.id) || `item-${index}`;
            const note = asString(rec.note);
            return [
              {
                id,
                label,
                ...(typeof rec.checked === "boolean" ? { checked: rec.checked } : {}),
                ...(note === undefined ? {} : { note }),
              },
            ];
          })
        : [];
      return { ...base, items };
    }
    case "tabs": {
      const tabs = Array.isArray(raw.tabs)
        ? raw.tabs.flatMap((entry, index): UiTabItem[] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            const label = asString(rec.label);
            const content = asString(rec.content) ?? "";
            if (!label && !content) return [];
            const id = asString(rec.id) || `tab-${index}`;
            return [{ id, label: label ?? `Tab ${index + 1}`, content }];
          })
        : [];
      return { ...base, tabs };
    }
    case "callout": {
      const tone =
        raw.tone === "success" || raw.tone === "warning" || raw.tone === "destructive" || raw.tone === "info"
          ? raw.tone
          : "info";
      const body = asString(raw.body) ?? "";
      return { ...base, tone, body };
    }
    case "kv": {
      const items = Array.isArray(raw.items)
        ? raw.items.flatMap((entry): UiKvItem[] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            const key = asString(rec.key);
            const value = asString(rec.value);
            if (!key && !value) return [];
            return [{ key: key ?? "", value: value ?? "", ...(rec.mono === true ? { mono: true } : {}) }];
          })
        : [];
      return { ...base, items };
    }
  }
}

/** Strips a trailing dangling `"key":` or `"key"` inside an open object in linear time. */
function stripTrailingObjectKey(input: string): string {
  let end = input.length;
  while (end > 0 && /\s/.test(input[end - 1]!)) end--;
  if (end > 0 && input[end - 1] === ":") {
    end--;
    while (end > 0 && /\s/.test(input[end - 1]!)) end--;
  }
  if (end === 0 || input[end - 1] !== '"') return input;
  let i = end - 2;
  while (i >= 0) {
    if (input[i] === '"') {
      let backslashes = 0;
      while (i - 1 - backslashes >= 0 && input[i - 1 - backslashes] === "\\") backslashes++;
      if (backslashes % 2 === 0) break;
    }
    i--;
  }
  if (i < 0) return input;
  let before = i;
  while (before > 0 && /\s/.test(input[before - 1]!)) before--;
  if (before === 0) return input;
  const delim = input[before - 1]!;
  if (delim === ",") return input.slice(0, before - 1);
  if (delim === "{") return input.slice(0, before);
  return input;
}

const escCell = (text: string) => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** Generates a deterministic pure Markdown fallback for any native UI block. */
export function uiBlockFallbackMarkdown(
  component: UiComponentKind,
  props: Readonly<Record<string, unknown>>,
): string {
  const title = typeof props.title === "string" && props.title.trim() ? `**${props.title.trim()}**\n\n` : "";

  switch (component) {
    case "metrics": {
      const items = Array.isArray(props.items) ? (props.items as ReadonlyArray<UiMetricItem>) : [];
      if (items.length === 0) return title.trim();
      const lines = [
        "| Metric | Value | Change |",
        "| --- | --- | --- |",
        ...items.map((m) => `| ${escCell(m.label)} | ${escCell(m.value)} | ${escCell(m.delta ?? "")} |`),
      ];
      return `${title}${lines.join("\n")}`;
    }
    case "comparison": {
      const columns = Array.isArray(props.columns) ? (props.columns as ReadonlyArray<string>) : [];
      const rows = Array.isArray(props.rows) ? (props.rows as ReadonlyArray<UiComparisonRow>) : [];
      if (columns.length === 0 && rows.length === 0) return title.trim();
      const head = ["Item", ...columns];
      const lines = [
        `| ${head.map(escCell).join(" | ")} |`,
        `| ${head.map(() => "---").join(" | ")} |`,
        ...rows.map((r) => {
          const cells = [r.label, ...columns.map((_, i) => r.values[i] ?? "")];
          return `| ${cells.map(escCell).join(" | ")} |`;
        }),
      ];
      return `${title}${lines.join("\n")}`;
    }
    case "chart": {
      const unit = typeof props.unit === "string" ? props.unit : "";
      const series = Array.isArray(props.series) ? (props.series as ReadonlyArray<UiChartDatum>) : [];
      if (series.length === 0) return title.trim();
      const lines = [
        "| Label | Value |",
        "| --- | --- |",
        ...series.map((d) => `| ${escCell(d.label)} | ${d.value}${unit} |`),
      ];
      return `${title}${lines.join("\n")}`;
    }
    case "checklist": {
      const items = Array.isArray(props.items) ? (props.items as ReadonlyArray<UiChecklistItem>) : [];
      if (items.length === 0) return title.trim();
      const lines = items.map((item) => `- [${item.checked ? "x" : " "}] ${item.label}${item.note ? ` — ${item.note}` : ""}`);
      return `${title}${lines.join("\n")}`;
    }
    case "tabs": {
      const tabs = Array.isArray(props.tabs) ? (props.tabs as ReadonlyArray<UiTabItem>) : [];
      if (tabs.length === 0) return title.trim();
      const sections = tabs.map((tab) => `#### ${tab.label}\n\n${tab.content}`);
      return `${title}${sections.join("\n\n")}`;
    }
    case "callout": {
      const tone = typeof props.tone === "string" ? props.tone : "info";
      const alert = tone === "destructive" ? "CAUTION" : tone === "warning" ? "WARNING" : tone === "success" ? "TIP" : "NOTE";
      const body = typeof props.body === "string" ? props.body : "";
      const header = typeof props.title === "string" && props.title.trim() ? `> **${props.title.trim()}**\n>\n` : "";
      const quoted = body
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      return `> [!${alert}]\n${header}${quoted}`;
    }
    case "kv": {
      const items = Array.isArray(props.items) ? (props.items as ReadonlyArray<UiKvItem>) : [];
      if (items.length === 0) return title.trim();
      const lines = [
        "| Field | Value |",
        "| --- | --- |",
        ...items.map((item) => `| ${escCell(item.key)} | ${item.mono ? `\`${escCell(item.value)}\`` : escCell(item.value)} |`),
      ];
      return `${title}${lines.join("\n")}`;
    }
  }
}

/**
 * Compiles a raw (possibly partial) JSON string into a typed `UiBlock` with
 * normalized props and a pure Markdown fallback. Returns `null` when the
 * component type is unknown or not yet identifiable in the stream.
 */
export function parseStreamingUiBlock(
  raw: string,
  options: { readonly id: string; readonly streaming: boolean },
): UiBlock | null {
  let parsed: unknown;
  if (options.streaming) {
    parsed = repairPartialJson(raw);
  } else {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const componentRaw = record.component ?? record.type;
  if (!isUiComponentKind(componentRaw)) return null;
  const rawProps =
    record.props && typeof record.props === "object" && !Array.isArray(record.props)
      ? (record.props as Record<string, unknown>)
      : record;
  const props = normalizeProps(componentRaw, rawProps);
  const stableId =
    options.id.trim() !== ""
      ? options.id
      : typeof record.id === "string" && record.id.trim() !== ""
        ? record.id.trim()
        : "ui-block";
  return {
    id: stableId,
    component: componentRaw,
    props,
    streaming: options.streaming,
    fallback_markdown: uiBlockFallbackMarkdown(componentRaw, props),
  };
}

const UI_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(?:caveman-ui|ui)\b[^\n]*$/;

/**
 * Scans Markdown (including an in-progress stream) for fenced `caveman-ui` / `ui`
 * blocks and compiles each into a `UiBlock`. Unclosed fences at the tail are
 * implicitly closed when `streaming` is true.
 */
export function extractStreamingUiBlocks(
  markdown: string,
  options: { readonly streaming: boolean; readonly idPrefix?: string },
): ReadonlyArray<UiBlock> {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return [];
  const lines = markdown.split("\n");
  const blocks: UiBlock[] = [];
  const prefix = options.idPrefix ?? "ui";

  let activeFence: { marker: string; startLine: number; body: string[] } | null = null;
  let otherFence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence !== null) {
      const trimmed = line.trim();
      const closes =
        trimmed.length >= activeFence.marker.length &&
        trimmed[0] === activeFence.marker[0] &&
        [...trimmed].every((c) => c === activeFence!.marker[0]);
      if (closes) {
        const compiled = parseStreamingUiBlock(activeFence.body.join("\n"), {
          id: `${prefix}:${activeFence.startLine}`,
          streaming: false,
        });
        if (compiled) blocks.push(compiled);
        activeFence = null;
      } else {
        activeFence.body.push(line);
      }
      continue;
    }

    if (otherFence !== null) {
      const trimmed = line.trim();
      if (
        trimmed.length >= otherFence.length &&
        trimmed[0] === otherFence[0] &&
        [...trimmed].every((c) => c === otherFence![0])
      ) {
        otherFence = null;
      }
      continue;
    }

    const uiMatch = UI_FENCE_OPEN.exec(line);
    if (uiMatch) {
      activeFence = { marker: uiMatch[1]!, startLine: i + 1, body: [] };
      continue;
    }

    const genericMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (genericMatch) {
      otherFence = genericMatch[1]!;
    }
  }

  // Implicitly close a trailing UI fence while the response is still streaming.
  if (activeFence !== null && options.streaming) {
    const compiled = parseStreamingUiBlock(activeFence.body.join("\n"), {
      id: `${prefix}:${activeFence.startLine}`,
      streaming: true,
    });
    if (compiled) blocks.push(compiled);
  }

  return blocks;
}
