import { describe, expect, it, vi } from "vitest";
import {
  DIGEST_FROM,
  composeDigestEmail,
  sendViaResend,
  type DigestArticle,
  type DigestQuiz,
} from "./email";

const article = (i: number, extra: Partial<DigestArticle> = {}): DigestArticle => ({
  title: `記事 ${i}`,
  summary: `要約 ${i}`,
  url: `https://example.com/${i}`,
  feedTitle: "Feed",
  tags: ["tech/ai"],
  judgeUrl: `https://app.example/digest/judge?t=tok${i}`,
  ...extra,
});

const quiz: DigestQuiz = {
  stem: "HTTP 409 の意味は？",
  choices: ["Conflict", "Gone", "Too Many Requests", "Locked"],
  answerUrl: "https://app.example/digest/quiz?t=qtok",
};

describe("composeDigestEmail", () => {
  it("記事とクイズの件数を件名に出す", () => {
    const both = composeDigestEmail({ date: "2026-12-09", articles: [article(1), article(2)], quiz, linkTtlDays: 3 });
    const onlyArticles = composeDigestEmail({ date: "2026-12-09", articles: [article(1)], quiz: null, linkTtlDays: 3 });
    const onlyQuiz = composeDigestEmail({ date: "2026-12-09", articles: [], quiz, linkTtlDays: 3 });
    expect(both.subject).toBe("yatima 12/9: 記事 2 件とクイズ 1 問");
    expect(onlyArticles.subject).toBe("yatima 12/9: 記事 1 件");
    expect(onlyQuiz.subject).toBe("yatima 12/9: クイズ 1 問");
  });

  it("記事ごとにタイトル・要約・元記事リンク・判定リンクを載せる", () => {
    const m = composeDigestEmail({ date: "2026-12-09", articles: [article(1)], quiz: null, linkTtlDays: 3 });
    expect(m.html).toContain('href="https://example.com/1"');
    expect(m.html).toContain("記事 1");
    expect(m.html).toContain("要約 1");
    expect(m.html).toContain('href="https://app.example/digest/judge?t=tok1"');
    expect(m.text).toContain("https://example.com/1");
    expect(m.text).toContain("https://app.example/digest/judge?t=tok1");
  });

  it("クイズは問題文・4 つの選択肢・回答リンクを載せ、正解は載せない", () => {
    const m = composeDigestEmail({ date: "2026-12-09", articles: [], quiz, linkTtlDays: 3 });
    for (const c of quiz.choices) expect(m.html).toContain(c);
    expect(m.html).toContain("HTTP 409 の意味は？");
    expect(m.html).toContain('href="https://app.example/digest/quiz?t=qtok"');
    expect(m.text).toContain("A. Conflict");
    expect(m.text).toContain("D. Locked");
    expect(m.html).not.toMatch(/正解/);
  });

  it("クイズが無ければクイズ欄を出さず、記事が無ければ記事欄を出さない", () => {
    const noQuiz = composeDigestEmail({ date: "2026-12-09", articles: [article(1)], quiz: null, linkTtlDays: 3 });
    const noArticles = composeDigestEmail({ date: "2026-12-09", articles: [], quiz, linkTtlDays: 3 });
    expect(noQuiz.html).not.toContain("今日のクイズ");
    expect(noArticles.html).not.toContain("今日の記事");
  });

  it("タイトル・要約の HTML はエスケープする", () => {
    const m = composeDigestEmail({
      date: "2026-12-09",
      articles: [article(1, { title: '<script>alert("x")</script>', summary: "a & b" })],
      quiz: null,
      linkTtlDays: 3,
    });
    expect(m.html).not.toContain("<script>");
    expect(m.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(m.html).toContain("a &amp; b");
  });

  it("http(s) でない元記事の URL はリンクにしない", () => {
    const m = composeDigestEmail({
      date: "2026-12-09",
      articles: [article(1, { url: "javascript:alert(1)" })],
      quiz: null,
      linkTtlDays: 3,
    });
    expect(m.html).not.toContain("javascript:");
    expect(m.text).not.toContain("javascript:");
  });

  it("リンクの有効期限を書く", () => {
    const m = composeDigestEmail({ date: "2026-12-09", articles: [article(1)], quiz, linkTtlDays: 3 });
    expect(m.html).toContain("3 日");
    expect(m.text).toContain("3 日");
  });
});

describe("sendViaResend", () => {
  const msg = { from: DIGEST_FROM, to: "me@example.com", subject: "s", html: "<p>h</p>", text: "t" };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("Resend の emails API に API キーと Idempotency-Key を付けて POST する", async () => {
    const fetchImpl = vi.fn(async () => json(200, { id: "re_1" }));
    await sendViaResend(msg, { apiKey: "rk", idempotencyKey: "yatima-digest-2026-12-09", fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer rk");
    expect(headers.get("idempotency-key")).toBe("yatima-digest-2026-12-09");
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(msg);
  });

  it("2xx は sent（Resend の id 付き）", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => json(200, { id: "re_1" }),
    });
    expect(r).toEqual({ kind: "sent", id: "re_1" });
  });

  it("409 invalid_idempotent_request は duplicate（同じキーで先に成功した送信がある）", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => json(409, { name: "invalid_idempotent_request", message: "m" }),
    });
    expect(r).toEqual({ kind: "duplicate" });
  });

  it("409 concurrent_idempotent_requests は unknown（先の要求がまだ処理中で、成否が分からない）", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () =>
        json(409, {
          name: "concurrent_idempotent_requests",
          message: "There is another request in progress with the same idempotency key.",
        }),
    });
    expect(r).toEqual({
      kind: "unknown",
      status: 409,
      message:
        "concurrent_idempotent_requests: There is another request in progress with the same idempotency key.",
    });
  });

  it("name で見分けられない 409 も unknown", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => new Response("conflict", { status: 409 }),
    });
    expect(r).toEqual({ kind: "unknown", status: 409, message: "conflict" });
  });

  it("409 以外の 4xx は rejected（送られていないと確定）", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => json(422, { name: "validation_error", message: "bad to" }),
    });
    expect(r).toEqual({ kind: "rejected", status: 422, message: "validation_error: bad to" });
  });

  it("エラー本文のメールアドレスは伏せる（message は公開のログに出る）", async () => {
    const json403 = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () =>
        json(403, {
          statusCode: 403,
          name: "validation_error",
          message:
            "You can only send testing emails to your own email address (owner.name+tag@mail.example.co.jp). To send emails to other recipients, please verify a domain at resend.com/domains.",
        }),
    });
    expect(json403).toEqual({
      kind: "rejected",
      status: 403,
      message:
        "validation_error: You can only send testing emails to your own email address ([redacted]). To send emails to other recipients, please verify a domain at resend.com/domains.",
    });

    const plain = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => new Response("upstream rejected owner@example.com", { status: 502 }),
    });
    expect(plain).toEqual({ kind: "unknown", status: 502, message: "upstream rejected [redacted]" });
  });

  // JSON でない本文は 300 字で切る。切れ目がアドレスの途中に来ても断片を残さない。
  it.each([
    [290, "[redacted]"],
    [296, "[red"],
  ])("300 字の切れ目をまたぐメールアドレスも伏せる（前に %i 字）", async (pad, tail) => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => new Response(`${" ".repeat(pad)}owner.name@gmail.com rest`, { status: 502 }),
    });
    expect(r).toEqual({ kind: "unknown", status: 502, message: " ".repeat(pad) + tail });
  });

  // 伏せるのは長さに上限の無い文字列（切る前の本文・JSON の message）なので、区切りの無い長い連続でも
  // 線形の時間で終わる必要がある。連続の途中からも一致を始め直す正規表現だと、この長さで既定の timeout（5 秒）を超える。
  const longRun = "QUJD".repeat(75_000); // @ の無い 30 万字（base64 風）
  it.each([
    [
      "JSON でない本文",
      () =>
        new Response(`upstream rejected owner@example.com <img src="data:image/png;base64,${longRun}">`, {
          status: 502,
        }),
    ],
    ["JSON の message", () => json(502, { name: "internal_server_error", message: `${longRun} owner@example.com` })],
  ])("区切りの無い 30 万字の連続があっても、時間をかけずに伏せる（%s）", async (_, res) => {
    const r = await sendViaResend(msg, { apiKey: "rk", idempotencyKey: "k", fetchImpl: async () => res() });
    expect(r).toMatchObject({ kind: "unknown", status: 502, message: expect.not.stringMatching(/owner|@/) });
  });

  it("JSON の message も 300 字で切る", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => json(502, { name: "internal_server_error", message: "x".repeat(1000) }),
    });
    expect(r).toEqual({
      kind: "unknown",
      status: 502,
      message: `internal_server_error: ${"x".repeat(300 - "internal_server_error: ".length)}`,
    });
  });

  it("通信の失敗の message もメールアドレスを伏せる", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => {
        throw new Error("to a@example.com failed");
      },
    });
    expect(r).toEqual({ kind: "unknown", message: "to [redacted] failed" });
  });

  it("通信の失敗は原因のコードも出す", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" });
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => {
        throw new TypeError("fetch failed", { cause });
      },
    });
    expect(r).toEqual({ kind: "unknown", message: "fetch failed (ECONNREFUSED)" });
  });

  it("5xx は unknown（受け付けられたか分からない）", async () => {
    const r = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => new Response("oops", { status: 502 }),
    });
    expect(r).toMatchObject({ kind: "unknown", status: 502 });
  });

  it("通信の失敗と timeout は unknown", async () => {
    const thrown = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(thrown).toMatchObject({ kind: "unknown", message: "fetch failed" });

    const slow = await sendViaResend(msg, {
      apiKey: "rk",
      idempotencyKey: "k",
      timeoutMs: 10,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    expect(slow.kind).toBe("unknown");
  });
});
