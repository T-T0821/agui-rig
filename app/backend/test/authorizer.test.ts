import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { authorize } from "../src/authorizer.ts";
import { verifyIdToken } from "../src/jwt.ts";

// ---- オーソライザー (authorizer.ts) と ID トークンの検証 (jwt.ts) ----

const issuer = "https://idp.example.com/";
const audience = "client-1";
const methodArn = "arn:aws:execute-api:ap-northeast-1:123456789012:abc123/prod/POST/v1/chat/completions";

type SignOptions = { iss?: string; aud?: string; exp?: string; nbf?: string };

async function signer() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const sign = (claims: Record<string, unknown>, opts: SignOptions = {}) => {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(opts.iss ?? issuer)
      .setAudience(opts.aud ?? audience)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? "1h");
    if (opts.nbf) jwt.setNotBefore(opts.nbf);
    return jwt.sign(privateKey);
  };
  return { keys, sign };
}

const event = (authorizationToken: string | undefined) =>
  ({ type: "TOKEN", authorizationToken, methodArn }) as never;

test("オーソライザー: 正しい ID トークンなら、同じステージの全ルートを許し、sub と利用者名を渡す", async () => {
  const { keys, sign } = await signer();
  const options = () => ({ issuer, audience, keys });
  const token = await sign({ sub: "auth0|1", name: "山田 太郎" });
  const result = await authorize(event(`Bearer ${token}`), options);
  assert.equal(result.principalId, "auth0|1");
  assert.deepEqual(result.policyDocument.Statement, [
    { Action: "execute-api:Invoke", Effect: "Allow", Resource: "arn:aws:execute-api:ap-northeast-1:123456789012:abc123/prod/*/*" },
  ]);
  assert.deepEqual(result.context, { sub: "auth0|1", userName: "山田 太郎" });

  // 利用者名のクレームが無ければ context に userName を入れない
  const plain = await authorize(event(`Bearer ${await sign({ sub: "auth0|2" })}`), options);
  assert.deepEqual(plain.context, { sub: "auth0|2" });
});

test("オーソライザー: 期限切れ・aud 違い・iss 違い・別の鍵は Unauthorized (API Gateway が 401 にする)", async () => {
  const { keys, sign } = await signer();
  const options = () => ({ issuer, audience, keys });
  const unauthorized = { message: "Unauthorized" };
  await assert.rejects(authorize(event(`Bearer ${await sign({ sub: "u" }, { exp: "-10m" })}`), options), unauthorized);
  await assert.rejects(authorize(event(`Bearer ${await sign({ sub: "u" }, { aud: "other-client" })}`), options), unauthorized);
  await assert.rejects(authorize(event(`Bearer ${await sign({ sub: "u" }, { iss: "https://evil.example.com/" })}`), options), unauthorized);
  const other = await signer();
  await assert.rejects(authorize(event(`Bearer ${await other.sign({ sub: "u" })}`), options), unauthorized);
  // Cognito のアクセストークン (token_use が access) は認めない
  await assert.rejects(authorize(event(`Bearer ${await sign({ sub: "u", token_use: "access" })}`), options), unauthorized);
});

test("オーソライザー: ヘッダーが無い・Bearer でない・壊れたトークンは Unauthorized", async () => {
  const { keys } = await signer();
  let called = 0;
  const options = () => {
    called++;
    return { issuer, audience, keys };
  };
  const unauthorized = { message: "Unauthorized" };
  await assert.rejects(authorize(event(undefined), options), unauthorized);
  await assert.rejects(authorize(event(""), options), unauthorized);
  await assert.rejects(authorize(event("Basic dXNlcjpwYXNz"), options), unauthorized);
  await assert.rejects(authorize(event("Bearer"), options), unauthorized);
  // ヘッダーの形が違うものは、検証の前に断る
  assert.equal(called, 0);
  await assert.rejects(authorize(event("Bearer not.a.jwt"), options), unauthorized);
});

test("オーソライザー: 設定 (環境変数) が足りないときも Unauthorized にする (500 にしない)", async () => {
  const { sign } = await signer();
  const missing = () => {
    throw new Error("環境変数 OIDC_ISSUER がありません");
  };
  await assert.rejects(authorize(event(`Bearer ${await sign({ sub: "u" })}`), missing), { message: "Unauthorized" });
});

test("ID トークン: 時計のずれは 30 秒まで許し、nbf が未来のもの・空の sub・HS256 は認めない", async () => {
  const { keys, sign } = await signer();
  const verify = (t: string) => verifyIdToken(t, { issuer, audience, keys });
  // 10 秒前に切れたものは、許すずれ (30 秒) の内
  assert.equal((await verify(await sign({ sub: "u" }, { exp: "-10s" }))).sub, "u");
  await assert.rejects(verify(await sign({ sub: "u" }, { nbf: "10m" })));
  await assert.rejects(verify(await sign({ sub: "" })));
  // 共有鍵 (HS256) で署名したものは、アルゴリズムの許可リストで断る
  const hs = await new SignJWT({ sub: "u" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode("a-shared-secret-that-is-long-enough"));
  await assert.rejects(verify(hs));
});
