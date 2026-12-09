import { describe, expect, it, vi } from "vitest";
import {
  argOf,
  createRecorder,
  isFrom,
  type RecordedCall,
  type StubResponse,
} from "@/lib/llm/supabase-recorder.testkit";
import type { DigestMessage, SendResult } from "./email";
import {
  deleteClaimSql,
  digestRunFailed,
  markSentSql,
  readDigestConfig,
  runMorningDigest,
  type DigestConfig,
  type DigestRunResult,
} from "./run";
import { verifyDigestToken } from "./token";

const NOW = Date.UTC(2026, 11, 8, 21, 40); // 2026-12-09 06:40 JST
const DATE = "2026-12-09";
const config: DigestConfig = {
  resendApiKey: "rk",
  to: "me@example.com",
  linkSecret: "k".repeat(32),
  appBaseUrl: "https://app.example",
};

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pick = (n: number) => ({
  id: uuid(n),
  title: `記事 ${n}`,
  summary: `要約 ${n}`,
  url: `https://example.com/${n}`,
  published_at: null,
  score: 100 - n,
  is_starred: false,
  feeds: { title: "Feed" },
  article_tags: [],
});
const question = {
  id: uuid(900),
  concept_key: "http-status",
  concept_label: "HTTP ステータス",
  category: "tech/web",
  difficulty: "easy",
  stem: "HTTP 409 の意味は？",
  choices: ["Conflict", "Gone", "Too Many Requests", "Locked"],
  answer_index: 0,
  explanation: "",
  source_quote: null,
  grounded: true,
  source_ref: null,
};
// 前回の実行が claim した設問（今回の選定が返す question とは別物にして、取り違えを捕まえる）
const storedQuestion = {
  ...question,
  id: uuid(901),
  concept_key: "dns-ttl",
  concept_label: "DNS の TTL",
  stem: "DNS の TTL の単位は？",
  choices: ["秒", "分", "時間", "日"],
};

type World = {
  unjudged: number;
  quiz: boolean;
  sendRow?: { status: "claimed" | "sent"; article_ids: string[]; question_id: string | null } | null;
  judged?: string[]; // article_feedback に行がある記事
  override?: (c: RecordedCall) => StubResponse | undefined;
};

function world(w: World) {
  return createRecorder((c) => {
    const o = w.override?.(c);
    if (o) return o;
    if (isFrom(c, "digest_sends", "select")) return { data: w.sendRow ?? null };
    if (isFrom(c, "articles", "select")) {
      // claim した記事の読み直し（in）は、並びを崩して返す
      const ids = argOf(c, "in")?.[1] as string[] | undefined;
      if (ids) return { data: ids.map((id) => pick(Number(id.slice(-12)))).reverse() };
      return { data: Array.from({ length: w.unjudged }, (_, i) => pick(i + 1)) };
    }
    if (isFrom(c, "article_feedback", "select"))
      return { data: (w.judged ?? []).map((id) => ({ article_id: id })) };
    if (isFrom(c, "quiz_questions", "select")) {
      if (argOf(c, "maybeSingle"))
        return { data: [question, storedQuestion].find((q) => q.id === argOf(c, "eq")?.[1]) ?? null };
      return { data: w.quiz ? [question] : [] };
    }
    if (isFrom(c, "topic_mastery", "select")) return { data: [] };
    if (isFrom(c, "quiz_attempts", "select")) return { data: [] };
    return undefined;
  });
}

function sender(result: SendResult = { kind: "sent", id: "re_1" }) {
  const calls: { msg: DigestMessage; key: string }[] = [];
  const send = vi.fn(async (msg: DigestMessage, key: string) => {
    calls.push({ msg, key });
    return result;
  });
  return { send, calls };
}

// Resend が受け付けた応答（新しく送った・同じキーで先に送れていた）。
const accepted = [
  { kind: "sent", result: { kind: "sent", id: "re_1" } as SendResult },
  { kind: "duplicate", result: { kind: "duplicate" } as SendResult },
];

const insertOf = (calls: RecordedCall[]) => calls.find((c) => isFrom(c, "digest_sends", "insert"));
const updateOf = (calls: RecordedCall[]) => calls.find((c) => isFrom(c, "digest_sends", "update"));
const judgeLinks = (html: string) => html.match(/\/digest\/judge\?t=[^"]+/g) ?? [];

// メールのリンクのトークンが指す id（並びはメールの順）。
async function linkIds(html: string, kind: "judge" | "quiz") {
  const tokens = (html.match(new RegExp(`/digest/${kind}\\?t=[^"]+`, "g")) ?? []).map((l) =>
    decodeURIComponent(l.split("?t=")[1]),
  );
  return Promise.all(
    tokens.map(async (t) => {
      const v = await verifyDigestToken(t, { secret: config.linkSecret, kind, now: NOW });
      return v.ok ? v.id : null;
    }),
  );
}

// 出題済みにした concept_key。
function servedKeys(calls: RecordedCall[]) {
  const upsert = calls.find((c) => isFrom(c, "topic_mastery", "upsert"));
  if (!upsert) return [];
  return (argOf(upsert, "upsert")?.[0] as { concept_key: string }[]).map((r) => r.concept_key);
}

// 今日の分を選び直したか（TODAY デッキか出題プールを読んだか）。
const selectedFresh = (calls: RecordedCall[]) =>
  calls.some(
    (c) =>
      (isFrom(c, "articles", "select") && !argOf(c, "in")) ||
      (isFrom(c, "quiz_questions", "select") && !argOf(c, "maybeSingle")),
  );

describe("Scenario 1: 朝の配信で上位の記事とクイズが届く", () => {
  it.each([
    { unjudged: 7, quiz: true, sentArticles: 5, sentQuiz: true },
    { unjudged: 5, quiz: true, sentArticles: 5, sentQuiz: true },
    { unjudged: 4, quiz: true, sentArticles: 4, sentQuiz: true },
    { unjudged: 1, quiz: true, sentArticles: 1, sentQuiz: true },
    { unjudged: 0, quiz: true, sentArticles: 0, sentQuiz: true },
    { unjudged: 3, quiz: false, sentArticles: 3, sentQuiz: false },
  ])(
    "未判定 $unjudged 件・クイズ $quiz → 記事 $sentArticles 件・クイズ $sentQuiz を送る",
    async ({ unjudged, quiz, sentArticles, sentQuiz }) => {
      const db = world({ unjudged, quiz });
      const s = sender();
      const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });

      expect(r).toMatchObject({ kind: "sent", date: DATE, articles: sentArticles, quiz: sentQuiz, resendId: "re_1" });
      expect(s.calls).toHaveLength(1);
      const { msg, key } = s.calls[0];
      expect(key).toBe(`yatima-digest-${DATE}`);
      expect(msg.to).toBe("me@example.com");
      expect(judgeLinks(msg.html)).toHaveLength(sentArticles);
      expect(msg.html.includes("/digest/quiz?t=")).toBe(sentQuiz);

      // 送る前に claim し、送れたら sent にする
      const ids = Array.from({ length: sentArticles }, (_, i) => uuid(i + 1));
      expect(argOf(insertOf(db.calls)!, "insert")?.[0]).toMatchObject({
        digest_date: DATE,
        status: "claimed",
        article_ids: ids,
        question_id: sentQuiz ? question.id : null,
      });
      expect(argOf(updateOf(db.calls)!, "update")?.[0]).toEqual({
        status: "sent",
        sent_at: new Date(NOW).toISOString(),
        resend_id: "re_1",
      });
      expect(digestRunFailed(r)).toBe(false);
    },
  );

  it("上位から順に選び、リンクのトークンはその記事を指す", async () => {
    const db = world({ unjudged: 7, quiz: false });
    const s = sender();
    await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(await linkIds(s.calls[0].msg.html, "judge")).toEqual([1, 2, 3, 4, 5].map(uuid));
  });

  it("送れたらクイズの concept を出題済みにする", async () => {
    const db = world({ unjudged: 2, quiz: true });
    await runMorningDigest(db.client, { config, send: sender().send, now: NOW });
    const upsert = db.calls.find((c) => isFrom(c, "topic_mastery", "upsert"));
    expect(argOf(upsert!, "upsert")?.[0]).toEqual([
      expect.objectContaining({ concept_key: "http-status", attempts: 0 }),
    ]);
  });

  it("クイズを選べなくても記事は送り、run は失敗にする", async () => {
    const db = world({
      unjudged: 2,
      quiz: true,
      override: (c) =>
        isFrom(c, "quiz_questions", "select") ? { error: { message: "pool down" } } : undefined,
    });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toMatchObject({ kind: "sent", articles: 2, quiz: false, quizError: "pool down" });
    expect(digestRunFailed(r)).toBe(true);
  });
});

describe("Scenario 4: 送らない条件", () => {
  it("今日の配信が送信済みなら何も送らず、claim もしない", async () => {
    const db = world({ unjudged: 7, quiz: true, sendRow: { status: "sent", article_ids: [], question_id: null } });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toEqual({ date: DATE, kind: "already_sent" });
    expect(s.send).not.toHaveBeenCalled();
    expect(insertOf(db.calls)).toBeUndefined();
    expect(digestRunFailed(r)).toBe(false);
  });

  it("未判定の記事も出題できるクイズも 0 件なら何も送らず、記録も作らない", async () => {
    const db = world({ unjudged: 0, quiz: false });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toEqual({ date: DATE, kind: "nothing_to_send", quizError: null });
    expect(s.send).not.toHaveBeenCalled();
    expect(insertOf(db.calls)).toBeUndefined();
    expect(digestRunFailed(r)).toBe(false);
  });

  it("未判定の記事が 0 件でクイズを選べなければ、何も送らず run を失敗にする", async () => {
    const db = world({
      unjudged: 0,
      quiz: true,
      override: (c) =>
        isFrom(c, "quiz_questions", "select") ? { error: { message: "pool down" } } : undefined,
    });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toEqual({ date: DATE, kind: "nothing_to_send", quizError: "pool down" });
    expect(s.send).not.toHaveBeenCalled();
    expect(insertOf(db.calls)).toBeUndefined();
    expect(digestRunFailed(r)).toBe(true);
  });

  it("同時に走った run が先に claim していたら送らない", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      override: (c) =>
        isFrom(c, "digest_sends", "insert") ? { error: { code: "23505", message: "dup" } } : undefined,
    });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toEqual({ date: DATE, kind: "claim_conflict" });
    expect(s.send).not.toHaveBeenCalled();
    expect(digestRunFailed(r)).toBe(false);
  });
});

describe("ERR-MD-002 / 003: 送れなかったとき", () => {
  it.each([
    { result: { kind: "rejected", status: 422, message: "bad to" } as SendResult, status: 422, message: "bad to", unknown: false },
    { result: { kind: "unknown", message: "timeout" } as SendResult, status: null, message: "timeout", unknown: true },
  ])("$result.kind なら claim を残して失敗にし、出題済みにもしない", async ({ result, status, message, unknown }) => {
    const db = world({ unjudged: 3, quiz: true });
    const r = await runMorningDigest(db.client, { config, send: sender(result).send, now: NOW });
    expect(r).toMatchObject({ kind: "send_failed", status, message, unknown, retried: false });
    expect(updateOf(db.calls)).toBeUndefined();
    expect(db.calls.some((c) => isFrom(c, "digest_sends", "delete"))).toBe(false);
    expect(db.calls.some((c) => isFrom(c, "topic_mastery", "upsert"))).toBe(false);
    expect(digestRunFailed(r)).toBe(true);
  });

  it("claim が残っている回に送れなければ、再送の印を付けて失敗にする", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
    });
    const r = await runMorningDigest(db.client, {
      config,
      send: sender({ kind: "unknown", message: "timeout" }).send,
      now: NOW,
    });
    expect(r).toMatchObject({ kind: "send_failed", unknown: true, retried: true });
    expect(updateOf(db.calls)).toBeUndefined();
  });

  it("claim が残っていれば選び直さず、判定済みになった記事も含めて claim した記事・設問を同じキーで再送する", async () => {
    const db = world({
      unjudged: 7,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(3), uuid(1)], question_id: storedQuestion.id },
      judged: [uuid(3)],
    });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toMatchObject({ kind: "sent", retried: true, articles: 2, quiz: true });
    expect(insertOf(db.calls)).toBeUndefined();
    expect(selectedFresh(db.calls)).toBe(false);
    const { msg, key } = s.calls[0];
    expect(key).toBe(`yatima-digest-${DATE}`);
    expect(await linkIds(msg.html, "judge")).toEqual([uuid(3), uuid(1)]);
    expect(await linkIds(msg.html, "quiz")).toEqual([storedQuestion.id]);
    expect(msg.html).toContain(storedQuestion.stem);
    expect(argOf(updateOf(db.calls)!, "update")?.[0]).toEqual({
      status: "sent",
      sent_at: new Date(NOW).toISOString(),
      resend_id: "re_1",
    });
    expect(servedKeys(db.calls)).toEqual([storedQuestion.concept_key]);
  });

  it("再送が 409 なら先の送信が受け付けられている: claim した設問を出題済みにし、記録は status と sent_at だけ直す", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
    });
    const r = await runMorningDigest(db.client, {
      config,
      send: sender({ kind: "duplicate" }).send,
      now: NOW,
    });
    expect(r).toEqual({
      date: DATE,
      kind: "duplicate",
      retried: true,
      quizError: null,
      missingArticles: 0,
      servedError: null,
    });
    expect(argOf(updateOf(db.calls)!, "update")?.[0]).toEqual({
      status: "sent",
      sent_at: new Date(NOW).toISOString(),
    });
    expect(servedKeys(db.calls)).toEqual([storedQuestion.concept_key]);
    expect(digestRunFailed(r)).toBe(false);
  });

  it("claim した記事・設問がどれも見つからなければ、再送せず claim を残して run を失敗にする", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
      override: (c) => {
        if (isFrom(c, "articles", "select") && argOf(c, "in")) return { data: [] };
        if (isFrom(c, "quiz_questions", "select") && argOf(c, "maybeSingle")) return { data: null };
        return undefined;
      },
    });
    const s = sender();
    const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
    expect(r).toEqual({ date: DATE, kind: "claimed_gone" });
    expect(s.send).not.toHaveBeenCalled();
    expect(updateOf(db.calls)).toBeUndefined();
    expect(db.calls.some((c) => isFrom(c, "digest_sends", "delete"))).toBe(false);
    expect(digestRunFailed(r)).toBe(true);
  });

  it("claim した設問を読めなければ、送らずに throw して claim を残す", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
      override: (c) =>
        isFrom(c, "quiz_questions", "select") && argOf(c, "maybeSingle")
          ? { error: { message: "qq down" } }
          : undefined,
    });
    const s = sender();
    await expect(runMorningDigest(db.client, { config, send: s.send, now: NOW })).rejects.toMatchObject({
      message: "qq down",
    });
    expect(s.send).not.toHaveBeenCalled();
    expect(updateOf(db.calls)).toBeUndefined();
  });

  it("claim した記事を読めなければ、送らずに throw して claim を残す", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
      override: (c) =>
        isFrom(c, "articles", "select") && argOf(c, "in")
          ? { error: { message: "articles down" } }
          : undefined,
    });
    const s = sender();
    await expect(runMorningDigest(db.client, { config, send: s.send, now: NOW })).rejects.toMatchObject({
      message: "articles down",
    });
    expect(s.send).not.toHaveBeenCalled();
    expect(updateOf(db.calls)).toBeUndefined();
  });

  it.each(accepted)(
    "claim した記事の一部が見つからなければ、見つかった記事だけを本文に載せ、欠けた件数を返す（$kind）",
    async ({ kind, result }) => {
      const db = world({
        unjudged: 3,
        quiz: true,
        sendRow: { status: "claimed", article_ids: [uuid(1), uuid(2)], question_id: storedQuestion.id },
        override: (c) =>
          isFrom(c, "articles", "select") && argOf(c, "in") ? { data: [pick(1)] } : undefined,
      });
      const s = sender(result);
      const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
      expect(r).toMatchObject({ kind, retried: true, quizError: null, missingArticles: 1 });
      const { msg } = s.calls[0];
      expect(await linkIds(msg.html, "judge")).toEqual([uuid(1)]);
      expect(await linkIds(msg.html, "quiz")).toEqual([storedQuestion.id]);
      expect(argOf(updateOf(db.calls)!, "update")?.[0]).toMatchObject({ status: "sent" });
      expect(digestRunFailed(r)).toBe(false);
    },
  );

  it.each([
    { ...accepted[0], failed: true },
    { ...accepted[1], failed: false },
  ])(
    "claim した設問が見つからなければ、選び直さずにクイズなしの本文で送る（$kind → run の失敗 $failed）",
    async ({ kind, result, failed }) => {
      const db = world({
        unjudged: 3,
        quiz: true,
        sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
        override: (c) =>
          isFrom(c, "quiz_questions", "select") && argOf(c, "maybeSingle") ? { data: null } : undefined,
      });
      const s = sender(result);
      const r = await runMorningDigest(db.client, { config, send: s.send, now: NOW });
      expect(r).toMatchObject({
        kind,
        retried: true,
        quizError: "claim した設問が見つからない（削除された）",
        missingArticles: 0,
      });
      expect(selectedFresh(db.calls)).toBe(false);
      const { msg } = s.calls[0];
      expect(await linkIds(msg.html, "judge")).toEqual([uuid(1)]);
      expect(msg.html.includes("/digest/quiz?t=")).toBe(false);
      expect(servedKeys(db.calls)).toEqual([]);
      expect(argOf(updateOf(db.calls)!, "update")?.[0]).toMatchObject({ status: "sent" });
      expect(digestRunFailed(r)).toBe(failed);
    },
  );
});

describe("クイズを選べずに送信か記録で失敗したとき", () => {
  it.each([
    { kind: "send_failed", result: { kind: "unknown", message: "timeout" } as SendResult, updateDown: false },
    { kind: "record_failed", result: { kind: "sent", id: "re_1" } as SendResult, updateDown: true },
  ])("$kind にもクイズを選べなかった理由を載せる", async ({ kind, result, updateDown }) => {
    const db = world({
      unjudged: 2,
      quiz: true,
      override: (c) => {
        if (isFrom(c, "quiz_questions", "select")) return { error: { message: "pool down" } };
        if (updateDown && isFrom(c, "digest_sends", "update")) return { error: { message: "down" } };
        return undefined;
      },
    });
    const r = await runMorningDigest(db.client, { config, send: sender(result).send, now: NOW });
    expect(r).toMatchObject({ kind, quizError: "pool down" });
    expect(digestRunFailed(r)).toBe(true);
  });
});

describe("送信記録を読み書きできないとき", () => {
  it("送信記録を読めなければ、送らずに throw する", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      override: (c) =>
        isFrom(c, "digest_sends", "select") ? { error: { message: "read down" } } : undefined,
    });
    const s = sender();
    await expect(runMorningDigest(db.client, { config, send: s.send, now: NOW })).rejects.toMatchObject({
      message: "read down",
    });
    expect(s.send).not.toHaveBeenCalled();
    expect(insertOf(db.calls)).toBeUndefined();
  });

  it("claim の insert が 23505 以外のエラーなら、送らずに throw する", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      override: (c) =>
        isFrom(c, "digest_sends", "insert") ? { error: { code: "42501", message: "denied" } } : undefined,
    });
    const s = sender();
    await expect(runMorningDigest(db.client, { config, send: s.send, now: NOW })).rejects.toMatchObject({
      code: "42501",
    });
    expect(s.send).not.toHaveBeenCalled();
  });
});

describe("ERR-MD-004: 送れたが記録を更新できなかったとき", () => {
  it("手で直す SQL を添えて失敗にし、出題済みにはする", async () => {
    const db = world({
      unjudged: 1,
      quiz: true,
      override: (c) =>
        isFrom(c, "digest_sends", "update") ? { error: { message: "down" } } : undefined,
    });
    const r = await runMorningDigest(db.client, { config, send: sender().send, now: NOW });
    expect(r).toEqual({
      date: DATE,
      kind: "record_failed",
      message: "down",
      sql: `update public.digest_sends set status = 'sent', sent_at = now(), resend_id = 're_1' where digest_date = '${DATE}';`,
      duplicate: false,
      quizError: null,
      missingArticles: 0,
      servedError: null,
    });
    expect(servedKeys(db.calls)).toEqual([question.concept_key]);
    expect(digestRunFailed(r)).toBe(true);
  });

  it("409 の回でも同じく手で直す SQL を添えて失敗にし、claim した設問を出題済みにする", async () => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
      override: (c) =>
        isFrom(c, "digest_sends", "update") ? { error: { message: "down" } } : undefined,
    });
    const r = await runMorningDigest(db.client, {
      config,
      send: sender({ kind: "duplicate" }).send,
      now: NOW,
    });
    expect(r).toEqual({
      date: DATE,
      kind: "record_failed",
      message: "down",
      sql: `update public.digest_sends set status = 'sent', sent_at = now() where digest_date = '${DATE}';`,
      duplicate: true,
      quizError: null,
      missingArticles: 0,
      servedError: null,
    });
    expect(servedKeys(db.calls)).toEqual([storedQuestion.concept_key]);
    expect(digestRunFailed(r)).toBe(true);
  });

  it.each(accepted)(
    "再送の回に claim した記事の一部が見つからなければ、欠けた件数も返す（$kind）",
    async ({ kind, result }) => {
      const db = world({
        unjudged: 3,
        quiz: true,
        sendRow: { status: "claimed", article_ids: [uuid(1), uuid(2)], question_id: storedQuestion.id },
        override: (c) => {
          if (isFrom(c, "articles", "select") && argOf(c, "in")) return { data: [pick(1)] };
          if (isFrom(c, "digest_sends", "update")) return { error: { message: "down" } };
          return undefined;
        },
      });
      const r = await runMorningDigest(db.client, { config, send: sender(result).send, now: NOW });
      expect(r).toMatchObject({
        kind: "record_failed",
        duplicate: kind === "duplicate",
        quizError: null,
        missingArticles: 1,
      });
      expect(digestRunFailed(r)).toBe(true);
    },
  );
});

describe("ERR-MD-007: 送れたが出題の記録に失敗したとき", () => {
  it.each(accepted)("$kind でも送信済みにし、理由を返して run は成功にする", async ({ kind, result }) => {
    const db = world({
      unjudged: 3,
      quiz: true,
      sendRow: { status: "claimed", article_ids: [uuid(1)], question_id: storedQuestion.id },
      override: (c) =>
        isFrom(c, "topic_mastery", "upsert") ? { error: { message: "tm down" } } : undefined,
    });
    const r = await runMorningDigest(db.client, { config, send: sender(result).send, now: NOW });
    expect(r).toMatchObject({ kind, quizError: null, servedError: "tm down" });
    expect(argOf(updateOf(db.calls)!, "update")?.[0]).toMatchObject({ status: "sent" });
    expect(digestRunFailed(r)).toBe(false);
  });

  it("送信記録の更新にも失敗したら、record_failed に出題の記録の失敗の理由も載せる", async () => {
    const db = world({
      unjudged: 1,
      quiz: true,
      override: (c) => {
        if (isFrom(c, "topic_mastery", "upsert")) return { error: { message: "tm down" } };
        if (isFrom(c, "digest_sends", "update")) return { error: { message: "down" } };
        return undefined;
      },
    });
    const r = await runMorningDigest(db.client, { config, send: sender().send, now: NOW });
    expect(r).toMatchObject({ kind: "record_failed", servedError: "tm down" });
    expect(digestRunFailed(r)).toBe(true);
  });
});

describe("digestRunFailed: 終了コードを 1 にする結果", () => {
  const sent: Extract<DigestRunResult, { kind: "sent" }> = {
    date: DATE,
    kind: "sent",
    articles: 1,
    quiz: true,
    resendId: "re_1",
    retried: false,
    quizError: null,
    missingArticles: 0,
    servedError: null,
  };
  const duplicate: Extract<DigestRunResult, { kind: "duplicate" }> = {
    date: DATE,
    kind: "duplicate",
    retried: true,
    quizError: null,
    missingArticles: 0,
    servedError: null,
  };
  it.each<{ name: string; r: DigestRunResult; failed: boolean }>([
    { name: "already_sent", r: { date: DATE, kind: "already_sent" }, failed: false },
    { name: "claim_conflict", r: { date: DATE, kind: "claim_conflict" }, failed: false },
    { name: "claimed_gone", r: { date: DATE, kind: "claimed_gone" }, failed: true },
    { name: "nothing_to_send", r: { date: DATE, kind: "nothing_to_send", quizError: null }, failed: false },
    {
      name: "nothing_to_send（クイズを選べない）",
      r: { date: DATE, kind: "nothing_to_send", quizError: "pool down" },
      failed: true,
    },
    { name: "sent", r: sent, failed: false },
    { name: "sent（クイズを選べない）", r: { ...sent, quizError: "pool down" }, failed: true },
    {
      name: "sent（記事の欠けと出題の記録の失敗だけ）",
      r: { ...sent, missingArticles: 2, servedError: "tm down" },
      failed: false,
    },
    { name: "duplicate", r: duplicate, failed: false },
    { name: "duplicate（今回の本文で設問が見つからない）", r: { ...duplicate, quizError: "gone" }, failed: false },
    {
      name: "duplicate（記事の欠けと出題の記録の失敗だけ）",
      r: { ...duplicate, missingArticles: 2, servedError: "tm down" },
      failed: false,
    },
    {
      name: "send_failed",
      r: {
        date: DATE,
        kind: "send_failed",
        status: null,
        message: "timeout",
        unknown: true,
        retried: false,
        quizError: null,
      },
      failed: true,
    },
    {
      name: "record_failed",
      r: {
        date: DATE,
        kind: "record_failed",
        message: "down",
        sql: "",
        duplicate: false,
        quizError: null,
        missingArticles: 0,
        servedError: null,
      },
      failed: true,
    },
    {
      name: "record_failed（409 の後・今回の本文で設問が見つからない）",
      r: {
        date: DATE,
        kind: "record_failed",
        message: "down",
        sql: "",
        duplicate: true,
        quizError: "gone",
        missingArticles: 0,
        servedError: null,
      },
      failed: true,
    },
  ])("$name → $failed", ({ r, failed }) => {
    expect(digestRunFailed(r)).toBe(failed);
  });
});

describe("手で直す SQL", () => {
  it("送信済みにする SQL は、resend_id の ' を重ねてエスケープする", () => {
    expect(markSentSql(DATE, null)).toBe(
      `update public.digest_sends set status = 'sent', sent_at = now() where digest_date = '${DATE}';`,
    );
    expect(markSentSql(DATE, "re_'x")).toBe(
      `update public.digest_sends set status = 'sent', sent_at = now(), resend_id = 're_''x' where digest_date = '${DATE}';`,
    );
  });

  it("claim を消す SQL は、claim のままの行だけを消す", () => {
    expect(deleteClaimSql(DATE)).toBe(
      `delete from public.digest_sends where digest_date = '${DATE}' and status = 'claimed';`,
    );
  });
});

describe("ERR-MD-001: readDigestConfig", () => {
  const full = {
    NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "srk",
    RESEND_API_KEY: "rk",
    DIGEST_EMAIL_TO: "me@example.com",
    DIGEST_LINK_SECRET: "k".repeat(32),
    APP_BASE_URL: "https://app.example/",
  };

  it("揃っていれば末尾の / を落とした URL で返す", () => {
    expect(readDigestConfig(full)).toEqual({
      ok: true,
      config: { ...config, appBaseUrl: "https://app.example" },
    });
  });

  it("欠けている名前を全部挙げる", () => {
    const r = readDigestConfig({ ...full, RESEND_API_KEY: "", DIGEST_EMAIL_TO: undefined });
    expect(r).toEqual({ ok: false, problems: ["RESEND_API_KEY", "DIGEST_EMAIL_TO"] });
  });

  it("短い鍵と http(s) でない URL は不正", () => {
    const r = readDigestConfig({ ...full, DIGEST_LINK_SECRET: "short", APP_BASE_URL: "ftp://x" });
    expect(r).toEqual({
      ok: false,
      problems: ["DIGEST_LINK_SECRET（32 文字以上）", "APP_BASE_URL（http(s) の URL）"],
    });
  });
});
