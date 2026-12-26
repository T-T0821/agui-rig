import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, summarize, usageUpdates } from "../src/ledger.ts";

// ---- 台帳への足し算と、上限の判定 (ledger.ts) ----

const tokens = { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 1000, cacheWriteInputTokens: 5 };

test("台帳への足し算: 今月と今日の項目に、料金とトークン数を ADD で足す (日の項目だけ TTL)", () => {
  const now = new Date("2026-11-30T15:30:00Z"); // 日本時間では 12 月 1 日 0:30
  const { month, day } = usageUpdates("usage", "auth0|1", "m1", tokens, 0.25, now, 540);
  assert.deepEqual(month.Key, { pk: "auth0|1", sk: "M#2026-12" });
  assert.deepEqual(day.Key, { pk: "auth0|1", sk: "D#2026-12-01" });
  assert.equal(month.TableName, "usage");
  assert.equal(day.TableName, "usage");
  // SET で上書きせず、ADD で足す (同時に呼ばれても数え漏れない)
  for (const u of [month, day]) {
    assert.match(u.UpdateExpression ?? "", /^ADD costUsd :cost, inputTokens :in, outputTokens :out, cacheReadInputTokens :cr, cacheWriteInputTokens :cw, requests :one SET /);
    assert.equal(u.ExpressionAttributeValues?.[":cost"], 0.25);
    assert.equal(u.ExpressionAttributeValues?.[":in"], 100);
    assert.equal(u.ExpressionAttributeValues?.[":out"], 20);
    assert.equal(u.ExpressionAttributeValues?.[":cr"], 1000);
    assert.equal(u.ExpressionAttributeValues?.[":cw"], 5);
    assert.equal(u.ExpressionAttributeValues?.[":one"], 1);
    assert.equal(u.ExpressionAttributeValues?.[":model"], "m1");
    assert.equal(u.ExpressionAttributeValues?.[":now"], now.toISOString());
  }
  // 月の項目は消さない。日の項目は 100 日後に TTL で消える
  assert.ok(!(month.UpdateExpression ?? "").includes("expiresAt"));
  assert.equal(month.ExpressionAttributeValues?.[":exp"], undefined);
  assert.ok((day.UpdateExpression ?? "").includes("expiresAt = :exp"));
  assert.equal(day.ExpressionAttributeValues?.[":exp"], Math.floor(now.getTime() / 1000) + 100 * 86_400);
});

test("台帳への足し算: 月と日の区切りは UTC_OFFSET_MINUTES のタイムゾーン", () => {
  const now = new Date("2026-11-30T15:30:00Z");
  const utc = usageUpdates("usage", "u", "m", tokens, 0, now, 0);
  assert.equal(utc.month.Key?.sk, "M#2026-11");
  assert.equal(utc.day.Key?.sk, "D#2026-11-30");
});

test("上限の判定: 上限ちょうどで止め、上限なし (null) は止めない", () => {
  assert.deepEqual(evaluate(9.999, 10, 0.8), { warn: true, blocked: false });
  assert.deepEqual(evaluate(10, 10, 0.8), { warn: true, blocked: true });
  assert.deepEqual(evaluate(10.5, 10, 0.8), { warn: true, blocked: true });
  assert.deepEqual(evaluate(0, 10, 0.8), { warn: false, blocked: false });
  assert.deepEqual(evaluate(1_000_000, null, 0.8), { warn: false, blocked: false });
  // 警告の割合が 1 なら、止めるときだけ警告する
  assert.deepEqual(evaluate(9.9, 10, 1), { warn: false, blocked: false });
});

test("上限の判定: 利用者ごとの上限が既定値より優先し、手動リセットの後はリセット時点の額を引いて比べる", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  const opts = { offset: 540, defaultLimitUsd: 10, warnRatio: 0.8 };
  // 既定 $10 では止まるが、この人の上限は $50
  const raised = summarize(now, { todayUsd: 0, monthUsd: 12 }, { monthlyLimitUsd: 50 }, opts);
  assert.deepEqual([raised.limitUsd, raised.warn, raised.blocked], [50, false, false]);
  // この人だけ上限なし (0)
  const unlimited = summarize(now, { todayUsd: 0, monthUsd: 1000 }, { monthlyLimitUsd: 0 }, opts);
  assert.deepEqual([unlimited.limitUsd, unlimited.blocked], [null, false]);
  // リセット後に使った額 (12 - 2 = 10) が上限に届けば、また止める
  const again = summarize(now, { todayUsd: 0, monthUsd: 12 }, { resetAt: "2026-11-10T00:00:00.000Z", resetBaseUsd: 2 }, opts);
  assert.deepEqual([again.periodUsd, again.blocked], [10, true]);
  // リセット時点の額が台帳より大きくても、使った額は 0 未満にしない
  const negative = summarize(now, { todayUsd: 0, monthUsd: 1 }, { resetAt: "2026-11-10T00:00:00.000Z", resetBaseUsd: 5 }, opts);
  assert.equal(negative.periodUsd, 0);
});
