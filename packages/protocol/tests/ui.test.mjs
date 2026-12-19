import test from "node:test";
import assert from "node:assert/strict";
import {
  EPHEMERAL_EVENT_TYPES,
  UI_COMPONENT_KINDS,
  extractStreamingUiBlocks,
  isEphemeralEvent,
  isValidEventType,
  parseStreamingUiBlock,
  repairPartialJson,
  uiBlockFallbackMarkdown,
} from "../dist/index.js";

test("ephemeral delta registry includes tool_use and ui block deltas", () => {
  for (const type of ["agent.tool_use.delta", "agent.ui.block.delta"]) {
    assert.equal(isValidEventType(type), true);
    assert.equal(EPHEMERAL_EVENT_TYPES.has(type), true);
    assert.equal(isEphemeralEvent({ type }), true);
  }
  assert.equal(isValidEventType("agent.ui.block"), true);
  assert.equal(isEphemeralEvent({ type: "agent.ui.block" }), false);
});

test("repairPartialJson implicitly closes partial streaming JSON frames", () => {
  assert.deepEqual(repairPartialJson('{"component":"metrics","items":[{"label":"Latency","value":"12ms'), {
    component: "metrics",
    items: [{ label: "Latency", value: "12ms" }],
  });
  assert.deepEqual(repairPartialJson('{"component":"checklist","items":[{"label":"Deploy","checked":tru'), {
    component: "checklist",
    items: [{ label: "Deploy", checked: true }],
  });
  assert.deepEqual(repairPartialJson('{"component":"chart","series":[{"label":"p50","value":12.'), {
    component: "chart",
    series: [{ label: "p50", value: 12.0 }],
  });
  // Dangling object key without colon or value is dropped cleanly.
  assert.deepEqual(repairPartialJson('{"component":"callout","tone":"info","body":"Ready","tit'), {
    component: "callout",
    tone: "info",
    body: "Ready",
  });
  assert.deepEqual(repairPartialJson('{"component":"callout","body":"Ready","title":'), {
    component: "callout",
    body: "Ready",
  });
  // Unparseable non-container prefix returns null.
  assert.equal(repairPartialJson("not json"), null);
});

test("parseStreamingUiBlock validates catalog and generates pure Markdown fallback", () => {
  assert.equal(UI_COMPONENT_KINDS.length, 7);
  // Unknown component types fail closed.
  assert.equal(
    parseStreamingUiBlock('{"component":"script_runner","code":"alert(1)"}', { id: "b1", streaming: false }),
    null,
  );

  const partial = parseStreamingUiBlock(
    '{"component":"metrics","title":"Streaming perf","items":[{"label":"TTFT","value":"140ms","delta":"-38%","tone":"success"},{"label":"CPU","value":"3.',
    { id: "m1:1", streaming: true },
  );
  assert.ok(partial);
  assert.equal(partial.id, "m1:1");
  assert.equal(partial.component, "metrics");
  assert.equal(partial.streaming, true);
  assert.equal(partial.props.items.length, 2);
  assert.match(partial.fallback_markdown, /\*\*Streaming perf\*\*/);
  assert.match(partial.fallback_markdown, /\| TTFT \| 140ms \| -38% \|/);

  const calloutMd = uiBlockFallbackMarkdown("callout", {
    title: "Notice",
    tone: "warning",
    body: "Check migration status.",
  });
  assert.match(calloutMd, /^> \[!WARNING\]/);
  assert.match(calloutMd, /Check migration status\./);
});

test("extractStreamingUiBlocks handles open streaming fences and closed fences", () => {
  const partialMarkdown = [
    "Here is the live breakdown:",
    "",
    "```caveman-ui",
    '{"component":"chart","title":"Latency","unit":"ms","series":[{"label":"p50","value":18},{"label":"p95","value":42',
  ].join("\n");

  const liveBlocks = extractStreamingUiBlocks(partialMarkdown, { streaming: true, idPrefix: "msg1" });
  assert.equal(liveBlocks.length, 1);
  assert.equal(liveBlocks[0].id, "msg1:3");
  assert.equal(liveBlocks[0].component, "chart");
  assert.equal(liveBlocks[0].streaming, true);
  assert.equal(liveBlocks[0].props.series.length, 2);

  // When not streaming, unclosed fences are not emitted.
  const settledBlocks = extractStreamingUiBlocks(partialMarkdown, { streaming: false, idPrefix: "msg1" });
  assert.equal(settledBlocks.length, 0);

  // Closed fence emits streaming=false and ignores non-ui code fences.
  const finishedMarkdown = [
    "```ts",
    'const x = "```caveman-ui";',
    "```",
    "",
    "```ui",
    '{"id":"chk-1","component":"checklist","items":[{"label":"Build","checked":true}]}',
    "```",
  ].join("\n");

  const closedBlocks = extractStreamingUiBlocks(finishedMarkdown, { streaming: false, idPrefix: "msg2" });
  assert.equal(closedBlocks.length, 1);
  // Caller-supplied positional ID stays stable even when payload carries an `id` field.
  assert.equal(closedBlocks[0].id, "msg2:5");
  assert.equal(closedBlocks[0].streaming, false);
  assert.match(closedBlocks[0].fallback_markdown, /- \[x\] Build/);

  // Closed blocks with malformed/incomplete JSON are rejected instead of repaired as final data.
  assert.equal(
    parseStreamingUiBlock('{"component":"chart","series":[{"label":"p50","value":1e+', { id: "c1", streaming: false }),
    null,
  );
  // Escaped backslash before `u` is preserved during partial string repair.
  const escaped = repairPartialJson('{"component":"callout","body":"C:\\\\u');
  assert.equal(escaped.body, "C:\\u");
  // Blank comparison column headers preserve alignment and null/blank chart values are omitted, not 0.
  const chart = parseStreamingUiBlock(
    '{"component":"chart","series":[{"label":"a","value":null},{"label":"b","value":""},{"label":"c","value":5}]}',
    { id: "c2", streaming: false },
  );
  assert.deepEqual(chart.props.series, [{ label: "c", value: 5 }]);
});
