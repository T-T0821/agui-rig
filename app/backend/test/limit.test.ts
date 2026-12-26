import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";
import type { Usage } from "../src/ledger.ts";

// ---- プロキシの利用上限の確認 (proxy.ts の checkUsageLimit): 台帳を読めないときは既定で断る ----

// Lambda のランタイムが用意する awslambda の代わり (proxy.ts を読み込む前に置く)
class Capture extends Writable {
  data = "";
  meta: Record<string, unknown> | undefined;
  _write(chunk: Buffer, _enc: string, cb: () => void) {
    this.data += chunk.toString();
    cb();
  }
}
(globalThis as Record<string, unknown>).awslambda = {
  HttpResponseStream: { from: (w: Capture, meta: Record<string, unknown>) => ((w.meta = meta), w) },
  streamifyResponse: (h: unknown) => h,
};
const model = "global.anthropic.claude-sonnet-5-5";
process.env.MODEL_PRICES = JSON.stringify({ [model]: { input: 2, output: 10 } });
const { checkUsageLimit, route, usageLimitFailOpen } = await import("../src/proxy.ts");

const usage = (periodUsd: number, limitUsd: number | null): Usage => ({
  todayUsd: 0,
  monthUsd: periodUsd,
  monthStart: "2026-10-31T15:00:00.000Z",
  limitUsd,
  periodStart: "2026-10-31T15:00:00.000Z",
  periodUsd,
  warn: limitUsd !== null && periodUsd >= limitUsd * 0.8,
  blocked: limitUsd !== null && periodUsd >= limitUsd,
});
const broken = async (): Promise<Usage> => {
  throw new Error("ProvisionedThroughputExceededException");
};

test("USAGE_LIMIT_FAIL_OPEN: 1 / true / yes のときだけ通す (既定は断る)", () => {
  assert.equal(usageLimitFailOpen(undefined), false);
  assert.equal(usageLimitFailOpen(""), false);
  assert.equal(usageLimitFailOpen("false"), false);
  assert.equal(usageLimitFailOpen("0"), false);
  assert.equal(usageLimitFailOpen("true"), true);
  assert.equal(usageLimitFailOpen(" TRUE "), true);
  assert.equal(usageLimitFailOpen("1"), true);
  assert.equal(usageLimitFailOpen("yes"), true);
});

test("利用上限の確認: 上限の手前なら通し、達していれば 429", async () => {
  assert.deepEqual(await checkUsageLimit("u1", model, async () => usage(5, 10), false), { ok: true });
  assert.deepEqual(await checkUsageLimit("u1", model, async () => usage(50, null), false), { ok: true });
  const blocked = await checkUsageLimit("u1", model, async () => usage(10, 10), false);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.status, 429);
    assert.equal(blocked.type, "usage_limit_exceeded");
    assert.match(blocked.message, /\$10\.00/);
  }
});

test("利用上限の確認: 台帳を読めないときは、既定で 503 で断る。USAGE_LIMIT_FAIL_OPEN なら通す", async () => {
  const closed = await checkUsageLimit("u1", model, broken, false);
  assert.equal(closed.ok, false);
  if (!closed.ok) {
    assert.equal(closed.status, 503);
    assert.equal(closed.type, "usage_limit_unavailable");
  }
  assert.deepEqual(await checkUsageLimit("u1", model, broken, true), { ok: true });
  // 上限に達しているかが分かっているときは、fail open でも断る
  const blocked = await checkUsageLimit("u1", model, async () => usage(11, 10), true);
  assert.equal(blocked.ok, false);
});

test("プロキシ: 台帳を読めないときは Bedrock を呼ばずに 503 (OpenAI 互換のエラー)", async () => {
  // 台帳のテーブル名が無い = 台帳を読めない (DynamoDB の障害や設定の誤りと同じ扱い)
  delete process.env.USAGE_TABLE;
  delete process.env.LIMITS_TABLE;
  delete process.env.USAGE_LIMIT_FAIL_OPEN;
  const w = new Capture();
  await route(
    {
      httpMethod: "POST",
      resource: "/v1/chat/completions",
      isBase64Encoded: false,
      requestContext: { authorizer: { sub: "u1" } },
      body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
    } as never,
    w,
  );
  assert.equal(w.meta?.statusCode, 503);
  const body = JSON.parse(w.data);
  assert.equal(body.error.code, "usage_limit_unavailable");
  assert.equal(body.error.type, "usage_limit_unavailable");
});
