import { describe, expect, it, vi } from "vitest";
import {
  argOf,
  callName,
  createRecorder,
  isFrom,
  type RecordedCall,
  type Recorder,
  type StubResponse,
} from "@/lib/llm/supabase-recorder.testkit";
import { answerFromLink, judgeFromLink, loadJudgeView, loadQuizView } from "./respond";
import { DIGEST_LINK_TTL_SEC, signDigestToken } from "./token";

const SECRET = "s".repeat(32);
const ARTICLE = "11111111-1111-4111-8111-111111111111";
const QUESTION = "22222222-2222-4222-8222-222222222222";
const NOW = Date.UTC(2026, 11, 8, 21, 40);
const opts = { secret: SECRET, now: NOW };

const judgeToken = () => signDigestToken({ kind: "judge", id: ARTICLE }, opts);
const quizToken = () => signDigestToken({ kind: "quiz", id: QUESTION }, opts);
const tamper = (t: string) => {
  const i = t.lastIndexOf(".") + 1;
  return t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
};
const expiredOpts = { secret: SECRET, now: NOW + (DIGEST_LINK_TTL_SEC + 1) * 1000 };

const writes = (calls: RecordedCall[]) =>
  calls.filter(
    (c) =>
      c.kind === "from" &&
      c.chain.some((s) => ["insert", "update", "upsert", "delete"].includes(s.method)),
  );

// チェーン中の指定メソッドの引数をすべて（argOf は最初の 1 つだけ）。
const stepsOf = (c: RecordedCall | undefined, method: string) =>
  c?.kind === "from" ? c.chain.filter((s) => s.method === method).map((s) => s.args) : [];

// recordFeedback が読む article_tags / articles / article_feedback に空で応える。
function feedbackDb(extra?: (c: RecordedCall) => StubResponse | undefined) {
  return createRecorder((c) => {
    const r = extra?.(c);
    if (r) return r;
    if (isFrom(c, "article_tags", "select")) return { data: [{ tag_slug: "tech/ai" }] };
    if (isFrom(c, "articles", "select")) return { data: { feed_id: null } };
    if (isFrom(c, "article_feedback", "select")) return { data: null };
    if (isFrom(c, "preferences", "select")) return { data: [] };
    return undefined;
  });
}

describe("Scenario 2: 判定リンクから判定する", () => {
  it.each(["useful", "dismiss"] as const)("%s を押すと article_feedback に記録される", async (action) => {
    const db = feedbackDb();
    const r = await judgeFromLink(db.client, { token: await judgeToken(), action }, opts);
    expect(r).toEqual({ ok: true, action });
    const upsert = db.calls.find((c) => isFrom(c, "article_feedback", "upsert"));
    expect(upsert && argOf(upsert, "upsert")?.[0]).toMatchObject({ article_id: ARTICLE, action });
  });

  it("判定リンクを開いただけ（ページの読み込み）では何も書かない", async () => {
    const db = createRecorder((c) =>
      isFrom(c, "articles", "select")
        ? { data: { title: "記事 A", url: "https://example.com/a" } }
        : undefined,
    );
    const v = await loadJudgeView(db.client, await judgeToken(), opts);
    expect(v).toEqual({ ok: true, title: "記事 A", url: "https://example.com/a" });
    expect(writes(db.calls)).toEqual([]);
  });

  it("発行から 3 日に 1 秒足りないリンクは受け付ける", async () => {
    const db = feedbackDb();
    const r = await judgeFromLink(
      db.client,
      { token: await judgeToken(), action: "useful" },
      { secret: SECRET, now: NOW + (DIGEST_LINK_TTL_SEC - 1) * 1000 },
    );
    expect(r.ok).toBe(true);
  });

  it("open はリンクから受けない", async () => {
    const db = feedbackDb();
    const r = await judgeFromLink(db.client, { token: await judgeToken(), action: "open" }, opts);
    expect(r).toEqual({ ok: false, reason: "invalid" });
    expect(db.calls).toEqual([]);
  });

  it("記録に失敗したら failed", async () => {
    const db = feedbackDb((c) =>
      isFrom(c, "article_feedback", "upsert") ? { error: { message: "down" } } : undefined,
    );
    const r = await judgeFromLink(db.client, { token: await judgeToken(), action: "useful" }, opts);
    expect(r).toEqual({ ok: false, reason: "failed" });
  });
});

describe("Scenario 3: 受け付けないリンク", () => {
  it("判定リンクの署名が改ざんされていれば、開いても押しても DB に触らない", async () => {
    const db = feedbackDb();
    const t = tamper(await judgeToken());
    expect(await loadJudgeView(db.client, t, opts)).toEqual({ ok: false, reason: "invalid" });
    expect(await judgeFromLink(db.client, { token: t, action: "useful" }, opts)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(db.calls).toEqual([]);
  });

  it("判定リンクが期限切れなら expired で、DB に触らない", async () => {
    const db = feedbackDb();
    const t = await judgeToken();
    expect(await loadJudgeView(db.client, t, expiredOpts)).toEqual({ ok: false, reason: "expired" });
    expect(await judgeFromLink(db.client, { token: t, action: "useful" }, expiredOpts)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(db.calls).toEqual([]);
  });

  it("回答リンクの署名が改ざんされていれば、開いても答えても DB に触らない", async () => {
    const db = createRecorder(() => undefined);
    const t = tamper(await quizToken());
    expect(await loadQuizView(db.client, t, opts)).toEqual({ ok: false, reason: "invalid" });
    expect(await answerFromLink(db.client, { token: t, choice: "0" }, opts)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(db.calls).toEqual([]);
  });

  it("回答リンクが期限切れなら expired で、DB に触らない", async () => {
    const db = createRecorder(() => undefined);
    const t = await quizToken();
    expect(await loadQuizView(db.client, t, expiredOpts)).toEqual({ ok: false, reason: "expired" });
    expect(await answerFromLink(db.client, { token: t, choice: "0" }, expiredOpts)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(db.calls).toEqual([]);
  });

  it("回答リンクのトークンでは判定できない（種別違い）", async () => {
    const db = feedbackDb();
    const r = await judgeFromLink(db.client, { token: await quizToken(), action: "useful" }, opts);
    expect(r).toEqual({ ok: false, reason: "invalid" });
    expect(await loadJudgeView(db.client, await quizToken(), opts)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(db.calls).toEqual([]);
  });
});

// 回答リンクの設問。正解は B（index 1）。
const QUESTION_ROW = {
  stem: "問題",
  choices: ["a", "b", "c", "d"],
  answer_index: 1,
  concept_key: "http-status",
  concept_label: "HTTP ステータス",
  category: "tech/web",
  difficulty: "easy",
  explanation: "409 は Conflict",
};
const ISSUED_AT = new Date(NOW).toISOString();

// 既定は「設問あり・リンクの発行後の回答なし・書き込みはすべて成功」。over で応答を差し替える。
function quizDb(over?: (c: RecordedCall) => StubResponse | undefined) {
  return createRecorder((c) => {
    const r = over?.(c);
    if (r) return r;
    if (isFrom(c, "quiz_questions", "select")) return { data: QUESTION_ROW };
    if (isFrom(c, "quiz_attempts", "select")) return { data: [] };
    if (isFrom(c, "topic_mastery", "select")) return { data: null };
    return undefined;
  });
}
const answer = async (db: Recorder, choice = "1") =>
  answerFromLink(db.client, { token: await quizToken(), choice }, opts);
const down = { error: { message: "down" } };
const duplicate = { error: { code: "23505", message: "duplicate key" } };

// run の間に console.error へ出たメッセージ（1 つ目の引数）を集める。
async function errorLogsOf(run: () => Promise<void>): Promise<string[]> {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await run();
    return log.mock.calls.map((a) => String(a[0]));
  } finally {
    log.mockRestore();
  }
}
const deleteQuizClaimSql = `delete from public.digest_quiz_claims where question_id = '${QUESTION}' and issued_at = '${ISSUED_AT}';`;

describe("Scenario 5: 回答リンクから答える", () => {
  it("回答リンクを開くと問題文と選択肢だけを読み、何も書かない", async () => {
    const db = quizDb();
    const v = await loadQuizView(db.client, await quizToken(), opts);
    expect(v).toEqual({ ok: true, stem: "問題", choices: ["a", "b", "c", "d"] });
    const select = db.calls.find((c) => isFrom(c, "quiz_questions", "select"));
    expect(select && argOf(select, "select")?.[0]).not.toContain("answer_index");
    expect(writes(db.calls)).toEqual([]);
  });

  it.each([
    { choice: "1", correct: true },
    { choice: "3", correct: false },
  ])("選択肢 $choice を押すと正誤（$correct）が DB の正解で決まり、記録される", async ({ choice, correct }) => {
    const db = quizDb();
    const r = await answer(db, choice);
    expect(r).toEqual({
      ok: true,
      correct,
      chosenIndex: Number(choice),
      answerIndex: 1,
      explanation: "409 は Conflict",
      already: false,
    });
    const insert = db.calls.find((c) => isFrom(c, "quiz_attempts", "insert"));
    expect(insert && argOf(insert, "insert")?.[0]).toMatchObject({
      question_id: QUESTION,
      is_correct: correct,
      chosen_index: Number(choice),
    });
  });

  it("記録の前に、リンク（設問と発行時刻）の受付を取る", async () => {
    const db = quizDb();
    await answer(db);
    expect(db.calls.map(callName)).toEqual([
      "quiz_questions.select",
      "quiz_attempts.select",
      "digest_quiz_claims.insert",
      "quiz_attempts.insert",
      "topic_mastery.select",
      "topic_mastery.upsert",
    ]);
    const claim = db.calls.find((c) => isFrom(c, "digest_quiz_claims", "insert"));
    expect(claim && argOf(claim, "insert")?.[0]).toEqual({ question_id: QUESTION, issued_at: ISSUED_AT });
  });

  it("この問題にリンクの発行後の回答があれば（アプリでの回答も含む）記録せず、最初の回答の結果を返す", async () => {
    const db = quizDb((c) =>
      isFrom(c, "quiz_attempts", "select") ? { data: [{ chosen_index: 3 }] } : undefined,
    );
    const r = await answer(db, "1");
    expect(r).toMatchObject({ ok: true, correct: false, chosenIndex: 3, already: true });
    expect(writes(db.calls)).toEqual([]);
    // 同じ設問の、リンクの発行後の回答だけを見る（concept_key は quiz_attempts の索引に乗せるための条件）。
    const prev = db.calls.find((c) => isFrom(c, "quiz_attempts", "select"));
    expect(stepsOf(prev, "eq")).toEqual([
      ["concept_key", "http-status"],
      ["question_id", QUESTION],
    ]);
    expect(stepsOf(prev, "gte")).toEqual([["created_at", ISSUED_AT]]);
  });

  it.each(["4", "-1", "x", ""])("選択肢 %j は受けない", async (choice) => {
    const db = quizDb();
    const r = await answer(db, choice);
    expect(r).toEqual({ ok: false, reason: "invalid" });
    expect(db.calls).toEqual([]);
  });
});

describe("回答リンク: 同じリンクの POST が同時に来たとき", () => {
  it("受付が先に取られていて記録も済んでいれば、記録せずにその回答を返す", async () => {
    let reads = 0;
    const db = quizDb((c) => {
      if (isFrom(c, "digest_quiz_claims", "insert")) return duplicate;
      if (isFrom(c, "quiz_attempts", "select")) return { data: reads++ === 0 ? [] : [{ chosen_index: 2 }] };
      return undefined;
    });
    const r = await answer(db, "1");
    expect(r).toMatchObject({ ok: true, correct: false, chosenIndex: 2, already: true });
    expect(writes(db.calls).map(callName)).toEqual(["digest_quiz_claims.insert"]);
  });

  it("受付が先に取られていて記録がまだなら、記録せずに failed", async () => {
    const db = quizDb((c) => (isFrom(c, "digest_quiz_claims", "insert") ? duplicate : undefined));
    expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    expect(writes(db.calls).map(callName)).toEqual(["digest_quiz_claims.insert"]);
  });

  it("受付だけがあって回答の行が無ければ failed で、受付を手で消す SQL をログに出す", async () => {
    const db = quizDb((c) => (isFrom(c, "digest_quiz_claims", "insert") ? duplicate : undefined));
    const logs = await errorLogsOf(async () => {
      expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    });
    expect(logs).toContainEqual(expect.stringContaining(deleteQuizClaimSql));
  });

  it("受付が先に取られていて、回答済みかを確かめ直せなければ failed で、受付を手で消す SQL は出さない", async () => {
    let reads = 0;
    const db = quizDb((c) => {
      if (isFrom(c, "digest_quiz_claims", "insert")) return duplicate;
      if (isFrom(c, "quiz_attempts", "select")) return reads++ === 0 ? { data: [] } : down;
      return undefined;
    });
    const logs = await errorLogsOf(async () => {
      expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    });
    expect(reads).toBe(2);
    expect(writes(db.calls).map(callName)).toEqual(["digest_quiz_claims.insert"]);
    expect(logs).toContainEqual(expect.stringContaining("回答済みかを確かめられない"));
    expect(logs).not.toContainEqual(expect.stringContaining("digest_quiz_claims"));
  });

  it("受付を取れなければ（重複以外の失敗）、記録せずに failed", async () => {
    const db = quizDb((c) => (isFrom(c, "digest_quiz_claims", "insert") ? down : undefined));
    expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    expect(writes(db.calls).map(callName)).toEqual(["digest_quiz_claims.insert"]);
  });
});

describe("回答リンク: 記録の途中で失敗したときの取り消し", () => {
  const undoOf = (calls: RecordedCall[]) => ({
    attempt: calls.find((c) => isFrom(c, "quiz_attempts", "delete")),
    claim: calls.find((c) => isFrom(c, "digest_quiz_claims", "delete")),
  });

  it.each([
    { step: "回答の行を入れる", fails: (c: RecordedCall) => isFrom(c, "quiz_attempts", "insert") },
    { step: "習熟度を読む", fails: (c: RecordedCall) => isFrom(c, "topic_mastery", "select") },
    { step: "習熟度を更新する", fails: (c: RecordedCall) => isFrom(c, "topic_mastery", "upsert") },
  ])("$step ところで失敗したら、正誤を出さずに failed で、この回答の行と受付を消す", async ({ fails }) => {
    const db = quizDb((c) => (fails(c) ? down : undefined));
    expect(await answer(db, "3")).toEqual({ ok: false, reason: "failed" });
    const { attempt, claim } = undoOf(db.calls);
    expect(stepsOf(attempt, "eq")).toEqual([
      ["concept_key", "http-status"],
      ["question_id", QUESTION],
      ["chosen_index", 3],
    ]);
    expect(stepsOf(attempt, "gte")).toEqual([["created_at", ISSUED_AT]]);
    expect(stepsOf(claim, "eq")).toEqual([
      ["question_id", QUESTION],
      ["issued_at", ISSUED_AT],
    ]);
  });

  it("習熟度の更新に失敗した後に押し直すと、回答済みにならずに記録し直す", async () => {
    // 回答の行と受付を DB の状態として持ち、取り消しが押し直しに効くことを確かめる。
    const attempts: { chosen_index: number }[] = [];
    const claims = new Set<string>();
    let upsertFails = true;
    const db = quizDb((c) => {
      if (isFrom(c, "quiz_attempts", "select")) return { data: [...attempts] };
      if (isFrom(c, "quiz_attempts", "insert")) {
        attempts.push(argOf(c, "insert")?.[0] as { chosen_index: number });
        return {};
      }
      if (isFrom(c, "quiz_attempts", "delete")) {
        attempts.length = 0;
        return {};
      }
      if (isFrom(c, "digest_quiz_claims", "insert")) {
        const key = JSON.stringify(argOf(c, "insert")?.[0]);
        if (claims.has(key)) return duplicate;
        claims.add(key);
        return {};
      }
      if (isFrom(c, "digest_quiz_claims", "delete")) {
        claims.clear();
        return {};
      }
      if (isFrom(c, "topic_mastery", "upsert") && upsertFails) return down;
      return undefined;
    });

    expect(await answer(db, "3")).toEqual({ ok: false, reason: "failed" });
    expect(attempts).toEqual([]);
    upsertFails = false;
    expect(await answer(db, "3")).toMatchObject({ ok: true, chosenIndex: 3, already: false });
    expect(attempts).toHaveLength(1);
    expect(db.calls.filter((c) => isFrom(c, "topic_mastery", "upsert"))).toHaveLength(2);
  });

  it("回答の行を消せなくても受付は消して failed（押し直しは回答済みとして返る）", async () => {
    const db = quizDb((c) =>
      isFrom(c, "topic_mastery", "upsert") || isFrom(c, "quiz_attempts", "delete") ? down : undefined,
    );
    expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    expect(undoOf(db.calls).claim).toBeDefined();
  });

  it("回答の行を消せなければ、手で直す SQL をログに出す", async () => {
    const db = quizDb((c) =>
      isFrom(c, "topic_mastery", "upsert") || isFrom(c, "quiz_attempts", "delete") ? down : undefined,
    );
    const before = new Date().toISOString();
    const logs = await errorLogsOf(async () => {
      expect(await answer(db, "3")).toEqual({ ok: false, reason: "failed" });
    });
    const after = new Date().toISOString();
    const sql = logs
      .map((l) => /手で直す SQL: (delete from public\.quiz_attempts .*;)$/.exec(l)?.[1])
      .find(Boolean);
    const upper = /and created_at <= '([^']+)';$/.exec(sql ?? "")?.[1] ?? "";
    expect(sql).toContain(
      `delete from public.quiz_attempts where question_id = '${QUESTION}' and concept_key = 'http-status' and chosen_index = 3 and created_at >= '${ISSUED_AT}' and created_at <= '`,
    );
    // 上限は取り消そうとした時刻。後で流しても、その後の回答を消さない。
    expect(upper >= before && upper <= after).toBe(true);
  });

  it("受付を消せなければ、手で直す SQL をログに出して failed", async () => {
    const db = quizDb((c) =>
      isFrom(c, "topic_mastery", "upsert") || isFrom(c, "digest_quiz_claims", "delete") ? down : undefined,
    );
    const logs = await errorLogsOf(async () => {
      expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    });
    expect(logs).toContainEqual(expect.stringContaining(deleteQuizClaimSql));
  });
});

describe("DB の失敗と行が無いとき", () => {
  const selectFails = (table: string) =>
    createRecorder((c) => (isFrom(c, table, "select") ? down : undefined));
  const noRows = () => createRecorder(() => undefined);

  it("判定リンクを開いたときに記事を読めなければ load_failed", async () => {
    const db = selectFails("articles");
    expect(await loadJudgeView(db.client, await judgeToken(), opts)).toEqual({
      ok: false,
      reason: "load_failed",
    });
  });

  it("判定リンクの記事が無ければ invalid", async () => {
    const db = noRows();
    expect(await loadJudgeView(db.client, await judgeToken(), opts)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("回答リンクを開いたときに設問を読めなければ load_failed", async () => {
    const db = selectFails("quiz_questions");
    expect(await loadQuizView(db.client, await quizToken(), opts)).toEqual({
      ok: false,
      reason: "load_failed",
    });
  });

  it("回答リンクの設問が無ければ invalid", async () => {
    const db = noRows();
    expect(await loadQuizView(db.client, await quizToken(), opts)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("答えたときに設問を読めなければ failed で、何も書かない", async () => {
    const db = selectFails("quiz_questions");
    expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    expect(writes(db.calls)).toEqual([]);
  });

  it("答えたときに設問が無ければ invalid で、何も書かない", async () => {
    const db = noRows();
    expect(await answer(db)).toEqual({ ok: false, reason: "invalid" });
    expect(writes(db.calls)).toEqual([]);
  });

  it("回答済みかを確かめられなければ failed で、何も書かない", async () => {
    const db = quizDb((c) => (isFrom(c, "quiz_attempts", "select") ? down : undefined));
    expect(await answer(db)).toEqual({ ok: false, reason: "failed" });
    expect(writes(db.calls)).toEqual([]);
  });
});
