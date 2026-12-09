import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { DIGEST_LINK_TTL_SEC, signDigestToken, verifyDigestToken } from "./token";

const SECRET = "x".repeat(32);
const ID = "3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c";
const NOW = Date.UTC(2026, 11, 8, 21, 40); // 2026-12-09 06:40 JST

describe("signDigestToken / verifyDigestToken", () => {
  it("署名したトークンは同じ種別で検証でき、id と iat が戻る", async () => {
    const t = await signDigestToken({ kind: "judge", id: ID }, { secret: SECRET, now: NOW });
    const r = await verifyDigestToken(t, { secret: SECRET, kind: "judge", now: NOW });
    expect(r).toEqual({ ok: true, id: ID, iat: NOW / 1000 });
  });

  it("発行から 3 日に 1 秒足りなければ受け付け、3 日と 1 秒なら expired", async () => {
    const t = await signDigestToken({ kind: "quiz", id: ID }, { secret: SECRET, now: NOW });
    const inside = await verifyDigestToken(t, {
      secret: SECRET,
      kind: "quiz",
      now: NOW + (DIGEST_LINK_TTL_SEC - 1) * 1000,
    });
    const outside = await verifyDigestToken(t, {
      secret: SECRET,
      kind: "quiz",
      now: NOW + (DIGEST_LINK_TTL_SEC + 1) * 1000,
    });
    expect(inside.ok).toBe(true);
    expect(outside).toEqual({ ok: false, reason: "expired" });
  });

  it("有効期限は 3 日", () => {
    expect(DIGEST_LINK_TTL_SEC).toBe(259200);
  });

  it("署名を 1 文字変えたものは invalid", async () => {
    const t = await signDigestToken({ kind: "judge", id: ID }, { secret: SECRET, now: NOW });
    // 署名部の先頭を変える（末尾の文字は下位ビットが余りで、変えても同じバイト列に戻ることがある）。
    const i = t.lastIndexOf(".") + 1;
    const tampered = t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
    const r = await verifyDigestToken(tampered, { secret: SECRET, kind: "judge", now: NOW });
    expect(r).toEqual({ ok: false, reason: "invalid" });
  });

  it("別の鍵で署名したものは invalid", async () => {
    const t = await signDigestToken({ kind: "judge", id: ID }, { secret: "y".repeat(32), now: NOW });
    const r = await verifyDigestToken(t, { secret: SECRET, kind: "judge", now: NOW });
    expect(r).toEqual({ ok: false, reason: "invalid" });
  });

  it("種別が違えば invalid（回答リンクのトークンで判定はできない）", async () => {
    const t = await signDigestToken({ kind: "quiz", id: ID }, { secret: SECRET, now: NOW });
    const r = await verifyDigestToken(t, { secret: SECRET, kind: "judge", now: NOW });
    expect(r).toEqual({ ok: false, reason: "invalid" });
  });

  it("同じ鍵で作ったセッション形のトークン（sub=owner・aud なし）は invalid", async () => {
    const session = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner")
      .setIssuedAt(NOW / 1000)
      .setExpirationTime(NOW / 1000 + 3600)
      .sign(new TextEncoder().encode(SECRET));
    const r = await verifyDigestToken(session, { secret: SECRET, kind: "judge", now: NOW });
    expect(r).toEqual({ ok: false, reason: "invalid" });
  });

  it("トークンが無い・形式が壊れているものは invalid", async () => {
    expect(await verifyDigestToken(undefined, { secret: SECRET, kind: "judge" })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await verifyDigestToken("not-a-jwt", { secret: SECRET, kind: "judge" })).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("鍵が未設定・32 文字未満なら検証は invalid、署名は throw", async () => {
    const t = await signDigestToken({ kind: "judge", id: ID }, { secret: SECRET, now: NOW });
    expect(await verifyDigestToken(t, { secret: undefined, kind: "judge", now: NOW })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await verifyDigestToken(t, { secret: "short", kind: "judge", now: NOW })).toEqual({
      ok: false,
      reason: "invalid",
    });
    await expect(signDigestToken({ kind: "judge", id: ID }, { secret: "short" })).rejects.toThrow(
      /DIGEST_LINK_SECRET/,
    );
  });

  it("id が UUID でなければ署名しない", async () => {
    await expect(
      signDigestToken({ kind: "judge", id: "not-uuid" }, { secret: SECRET }),
    ).rejects.toThrow(/UUID/);
  });
});
