import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSyncTurns,
  buildTurnBars,
  computeEffectiveCap,
  fmtHitRate,
  formatConversationHtml,
  formatConversationJson,
  formatConversationMarkdown,
  parseUnifiedDiff,
  sanitizeExportFilename,
} from "../frontend/js/05-pure-helpers.js";

test("fmtHitRate formats cache hit rate to 2 decimal places accurately", () => {
  assert.equal(fmtHitRate(0, 0), "0.00");
  assert.equal(fmtHitRate(174412, 174600), "99.89");
  assert.equal(fmtHitRate(173516, 173600), "99.95");
  assert.equal(fmtHitRate(180000, 170000), "100.00");
});

test("computeEffectiveCap returns raw max when sample is small or uniform", () => {
  const small = computeEffectiveCap([100, 200, 5000]);
  assert.equal(small.isCapped, false);
  assert.equal(small.cap, 5000);

  const uniform = computeEffectiveCap([800, 900, 1000, 1100, 1200, 1300]);
  assert.equal(uniform.isCapped, false);
  assert.equal(uniform.cap, 1300);
});

test("computeEffectiveCap caps extreme outlier spikes cleanly", () => {
  const vals = [500, 600, 700, 800, 900, 1000, 1100, 1200, 1300, 1400, 25000];
  const res = computeEffectiveCap(vals);
  assert.equal(res.isCapped, true);
  assert.ok(res.cap < 25000);
  assert.ok(res.cap >= 2800);
  assert.equal(res.rawMax, 25000);
});

test("buildTurnBars aggregates steps and tracks peakPrompt accurately", () => {
  const steps = [
    { turn: 1, seq: 1, prompt_tokens: 1000, reused: 200, output_tokens: 100, model_ms: 500 },
    { turn: 1, seq: 2, prompt_tokens: 1500, reused: 1000, output_tokens: 200, model_ms: 700 },
    { turn: 2, seq: 3, prompt_tokens: 1200, reused: 1100, output_tokens: 80, model_ms: 300 },
  ];
  const turns = buildTurnBars(steps);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].turn, 1);
  assert.equal(turns[0].count, 2);
  assert.equal(turns[0].peakPrompt, 1500);
  assert.equal(turns[0].prompt_tokens, 2500);
  assert.equal(turns[0].output_tokens, 300);
  assert.equal(turns[1].firstSeq, 3);
  assert.equal(turns[1].lastSeq, 3);
});

test("parseUnifiedDiff tracks old and new line numbers across hunks", () => {
  const raw = [
    "--- a/foo.txt",
    "+++ b/foo.txt",
    "@@ -10,3 +10,4 @@",
    " keep",
    "-old line",
    "+new line 1",
    "+new line 2",
    " tail",
  ].join("\n");
  const rows = parseUnifiedDiff(raw);
  assert.equal(rows[0].kind, "hunk");
  assert.deepEqual(rows[1], { kind: "ctx", oldLn: 10, newLn: 10, text: "keep" });
  assert.deepEqual(rows[2], { kind: "del", oldLn: 11, newLn: "", text: "old line" });
  assert.deepEqual(rows[3], { kind: "add", oldLn: "", newLn: 11, text: "new line 1" });
  assert.deepEqual(rows[4], { kind: "add", oldLn: "", newLn: 12, text: "new line 2" });
  assert.deepEqual(rows[5], { kind: "ctx", oldLn: 12, newLn: 13, text: "tail" });
});

test("conversation export formatters escape HTML and preserve content", () => {
  const conv = {
    title: "测试/导出<demo>",
    workdir: "E:\\demo",
    updatedAt: 1700000000000,
    entries: [
      { role: "user", text: "你好 <script>" },
      { role: "assistant", thinkingText: "分析一下", answerText: "这是回复" },
      { role: "compact", summary: "旧消息摘要" },
    ],
  };
  assert.equal(sanitizeExportFilename(conv.title, "md"), "测试_导出_demo.md");
  const md = formatConversationMarkdown(conv);
  assert.ok(md.includes("## 用户"));
  assert.ok(md.includes("<details><summary>思考过程</summary>"));
  assert.ok(md.includes("这是回复"));

  const html = formatConversationHtml(conv);
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("你好 <script>"));

  const json = JSON.parse(formatConversationJson(conv));
  assert.equal(json.entries.length, 3);
  assert.equal(json.workdir, "E:\\demo");
});

test("buildSyncTurns preserves assistant thinking as reasoning_content", () => {
  const entries = [
    { role: "user", text: "2+3?" },
    { role: "assistant", text: "5", thinking: "MARK-REOPEN-001" },
    { role: "assistant", text: "无分析", thinking: "   " },
    { role: "compact", summary: "旧摘要" },
    { role: "assistant", text: "", thinking: "orphan" },
  ];
  const turns = buildSyncTurns(entries);
  assert.deepEqual(turns, [
    { role: "user", content: "2+3?" },
    { role: "assistant", content: "5", reasoning_content: "MARK-REOPEN-001" },
    { role: "assistant", content: "无分析" },
    { role: "user", content: "<compacted-summary>\n旧摘要\n</compacted-summary>" },
  ]);
});
