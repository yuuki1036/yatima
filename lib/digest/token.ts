import { SignJWT, errors, jwtVerify } from "jose";

// 朝の配信（YAT-87）のメールに載せるリンクのトークン。判定リンク（judge）と回答リンク（quiz）の 2 種類。
//
// 鍵は DIGEST_LINK_SECRET で、セッションの SESSION_SECRET とは分ける。署名するのは GitHub Actions の
// cron なので、GitHub の secret が漏れてもセッションを偽造できないようにするため。同じ値を誤って
// 入れても混線しない: このトークンには sub が無いのでセッションの verifyToken（sub="owner"）が弾き、
// セッションのトークンには aud・k・id が無いのでこちらの検証が弾く。
//
// cron（tsx）からも import するので "server-only" は付けない（lib/supabase/admin.ts と同じ）。

export type DigestLinkKind = "judge" | "quiz";

export type DigestTokenResult =
  | { ok: true; id: string; iat: number }
  | { ok: false; reason: "expired" | "invalid" };

// リンクの有効期限（3 日）。
export const DIGEST_LINK_TTL_SEC = 60 * 60 * 24 * 3;

const AUDIENCE = "yatima:digest";
// SESSION_SECRET と同じ最小長（openssl rand -base64 32 相当）。
const MIN_SECRET_LENGTH = 32;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function keyOf(secret: string | undefined): Uint8Array | null {
  if (!secret || secret.length < MIN_SECRET_LENGTH) return null;
  return new TextEncoder().encode(secret);
}

export async function signDigestToken(
  p: { kind: DigestLinkKind; id: string },
  opts: { secret: string | undefined; now?: number },
): Promise<string> {
  const key = keyOf(opts.secret);
  if (!key) {
    throw new Error(
      `DIGEST_LINK_SECRET が未設定または短すぎます（${MIN_SECRET_LENGTH} 文字以上・openssl rand -base64 32 で生成）`,
    );
  }
  if (!UUID_RE.test(p.id)) throw new Error(`リンクに載せる id が UUID ではない: ${p.id}`);
  const iat = Math.floor((opts.now ?? Date.now()) / 1000);
  return new SignJWT({ k: p.kind, id: p.id })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(iat + DIGEST_LINK_TTL_SEC)
    .sign(key);
}

// 期限切れだけを expired に分け、それ以外（署名違い・aud 違い・形式不正・種別違い・鍵の不備）は
// invalid にまとめる。画面に出すのは「期限切れか、無効か」だけで足りるため。
export async function verifyDigestToken(
  token: string | null | undefined,
  opts: { secret: string | undefined; kind: DigestLinkKind; now?: number },
): Promise<DigestTokenResult> {
  const invalid = { ok: false, reason: "invalid" } as const;
  if (!token) return invalid;
  const key = keyOf(opts.secret);
  if (!key) {
    // 全リンクが無効に見えるので、利用者ではなく設定の問題だとサーバのログに残す。
    console.error(
      `DIGEST_LINK_SECRET が未設定または短すぎるため、配信のリンクを検証できない（${MIN_SECRET_LENGTH} 文字以上）`,
    );
    return invalid;
  }
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      audience: AUDIENCE,
      requiredClaims: ["exp", "iat"],
      maxTokenAge: DIGEST_LINK_TTL_SEC,
      currentDate: new Date(opts.now ?? Date.now()),
    });
    if (payload.k !== opts.kind) return invalid;
    if (typeof payload.id !== "string" || !UUID_RE.test(payload.id)) return invalid;
    return { ok: true, id: payload.id, iat: payload.iat as number };
  } catch (e) {
    if (e instanceof errors.JWTExpired) return { ok: false, reason: "expired" };
    return invalid;
  }
}
