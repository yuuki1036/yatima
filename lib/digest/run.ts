import type { SupabaseClient } from "@supabase/supabase-js";
import { errorMessage, todayJst } from "@/lib/format";
import { loadTodayDeck } from "@/lib/ranking/deck";
import {
  markConceptsServed,
  selectSessionQuestions,
  type ServedConcept,
} from "@/lib/learn/mastery";
import type { CurationCard, QuizQuestion } from "@/lib/types";
import {
  DIGEST_FROM,
  composeDigestEmail,
  type DigestMessage,
  type SendResult,
} from "./email";
import { DIGEST_LINK_TTL_SEC, signDigestToken } from "./token";

// 朝の配信（YAT-87）の本体。cron（scripts/digest.ts）から 1 日 2 回（06:40 と予備の 07:40 JST）呼ばれる。
//
// 二重送信の防ぎ方: digest_sends（JST 日付が主キー）に送る記事・設問を claim してから送り、Resend には
// Idempotency-Key `yatima-digest-<日付>` を付ける。送れたかが分からないまま終わった回は claim が残り、
// 次の実行が claim した記事・設問を同じキーで再送する。Resend は失敗したリクエストを保存せず、
// 先に成功した送信があれば同じキーの再送を送らない（本文が違えば 409 invalid_idempotent_request）ので、
// 受け付けられていれば二重にならず、受け付けられていなければ送られる。
// 再送で選び直さないのは、409 が「先に成功した送信がある」ことしか示さず、どの回の中身が受け付けられたかを
// 示さないため。どの回も claim した中身を送れば、受け付けられたのは claim の中身だと決まる。
// ただし再送までに消えた記事・設問は送れないので、その回の中身は claim より少ない（article_ids /
// question_id とずれる）。消えた記事の件数は sent・record_failed・duplicate の missingArticles に、消えた設問は
// quizError に出す。duplicate と、409 の後の record_failed では、これらは断られた今回の本文の欠けで、届いた
// 中身（先に受け付けられた送信）の欠けとは限らない。
// 実行は workflow の concurrency で直列なので、claim が残っていれば前回が途中で終わったと決まる
// （時間で古さを判定しない）。

export const DIGEST_ARTICLE_COUNT = 5;

export type DigestConfig = {
  resendApiKey: string;
  to: string;
  linkSecret: string;
  appBaseUrl: string; // 末尾の / なし
};

const REQUIRED_ENV = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RESEND_API_KEY",
  "DIGEST_EMAIL_TO",
  "DIGEST_LINK_SECRET",
  "APP_BASE_URL",
] as const;

// 設定の不足・不正をまとめて返す（ERR-MD-001）。足りなければ送らずに run を失敗にする。
export function readDigestConfig(
  env: Record<string, string | undefined>,
): { ok: true; config: DigestConfig } | { ok: false; problems: string[] } {
  const problems: string[] = REQUIRED_ENV.filter((k) => !env[k]?.trim());
  const secret = env.DIGEST_LINK_SECRET ?? "";
  if (secret && secret.length < 32) problems.push("DIGEST_LINK_SECRET（32 文字以上）");
  const base = env.APP_BASE_URL?.trim() ?? "";
  if (base) {
    let okUrl = false;
    try {
      const u = new URL(base);
      okUrl = u.protocol === "http:" || u.protocol === "https:";
    } catch {
      okUrl = false;
    }
    if (!okUrl) problems.push("APP_BASE_URL（http(s) の URL）");
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      resendApiKey: env.RESEND_API_KEY!.trim(),
      to: env.DIGEST_EMAIL_TO!.trim(),
      linkSecret: secret,
      appBaseUrl: base.replace(/\/+$/, ""),
    },
  };
}

export type DigestRunResult = { date: string } & (
  | { kind: "already_sent" }
  // 今日の分を選んだが送るものが無い。claim が無い回だけの結果で、claim も作らない
  | { kind: "nothing_to_send"; quizError: string | null }
  // claim した記事・設問がどれも見つからない（削除された）。読めない（DB エラー）ときは
  // throw するのでここに来ない。選び直すと受け付けられた中身が分からなくなるので、claim は残す
  | { kind: "claimed_gone" }
  // 同時に走った別の run が先に claim した（concurrency で起きないはずの経路）
  | { kind: "claim_conflict" }
  | {
      kind: "sent";
      articles: number;
      quiz: boolean;
      resendId: string | null;
      retried: boolean; // 前回の claim が残っていた
      quizError: string | null; // クイズを選べず記事だけ送った
      missingArticles: number; // claim した記事のうち、見つからず送らなかった件数
      servedError: string | null; // 出題の記録に失敗（配信は成立）
    }
  // 同じキーで先に成功した送信があった（409 invalid_idempotent_request）。claim した中身が受け付けられたとして
  // sent にした。quizError・missingArticles は断られた今回の本文の欠けで、届いた中身の欠けとは限らない
  | {
      kind: "duplicate";
      retried: boolean;
      quizError: string | null;
      missingArticles: number;
      servedError: string | null;
    }
  // 受け付けられていない、または受け付けられたか分からない。claim を残したので次の実行が再送する
  | {
      kind: "send_failed";
      status: number | null;
      message: string;
      unknown: boolean;
      retried: boolean;
      quizError: string | null;
    }
  // 送れたが記録を sent にできなかった。手で直す SQL を添える
  | {
      kind: "record_failed";
      message: string;
      sql: string;
      duplicate: boolean; // 送信が 409 だった。quizError・missingArticles は duplicate と同じく、断られた今回の本文の欠け
      quizError: string | null;
      missingArticles: number;
      servedError: string | null;
    }
);

// 終了コードを 1 にする結果か（失敗を Issue に上げる）。
export function digestRunFailed(r: DigestRunResult): boolean {
  switch (r.kind) {
    case "send_failed":
    case "record_failed":
      return true;
    case "claimed_gone":
      // claim は人が Resend で受け付けを確かめて直すまで残り、次の実行も同じ結果になるので Issue に上げる。
      return true;
    case "sent":
    case "nothing_to_send":
      return r.quizError !== null;
    case "duplicate":
      // quizError は断られた今回の本文の欠けで、届いた中身の欠けとは限らない（多くは初回が受け付け済みで、
      // その本文は claim の全件を含む）ので、Issue を上げない。
      return false;
    case "already_sent":
    case "claim_conflict":
      return false;
  }
  const _exhaustive: never = r;
  return _exhaustive;
}

export const markSentSql = (date: string, resendId: string | null) =>
  `update public.digest_sends set status = 'sent', sent_at = now()${
    resendId ? `, resend_id = '${resendId.replaceAll("'", "''")}'` : ""
  } where digest_date = '${date}';`;

// status を条件に入れるのは、手で流すまでに送信済みになった行を消さないため。
export const deleteClaimSql = (date: string) =>
  `delete from public.digest_sends where digest_date = '${date}' and status = 'claimed';`;

type SendRow = {
  status: "claimed" | "sent";
  article_ids: string[] | null;
  question_id: string | null;
};

type DigestPick = Pick<CurationCard, "id" | "title" | "summary" | "url" | "feedTitle" | "tags">;
type DigestQuestion = Pick<
  QuizQuestion,
  "id" | "concept_key" | "concept_label" | "category" | "stem" | "choices"
>;

type ClaimedArticleRow = {
  id: string;
  title: string | null;
  summary: string | null;
  url: string | null;
  feeds: { title: string | null } | null;
  article_tags: { tag_slug: string }[] | null;
};

// 今日の分を選ぶ。記事は TODAY の未判定の上位、クイズは適応選定の 1 問。
async function selectFresh(
  supabase: SupabaseClient,
  date: string,
): Promise<{ articles: DigestPick[]; quiz: DigestQuestion | null; quizError: string | null }> {
  const articles = (await loadTodayDeck(supabase, date)).cards.slice(0, DIGEST_ARTICLE_COUNT);
  try {
    const [quiz = null] = await selectSessionQuestions(supabase, { category: null, size: 1 });
    return { articles, quiz, quizError: null };
  } catch (e) {
    // クイズを選べなくても記事は届ける。run は失敗にして Issue で気付けるようにする。
    return { articles, quiz: null, quizError: errorMessage(e) };
  }
}

// claim した記事・設問を読み直す。判定済みになっていても送る（受け付けられる中身を claim に揃えるため）。
// 見つからない（削除された）記事・設問は送れないので除き、記事は件数、設問は quizError で返す。
// 読めない（DB エラー）ときは送らずに throw する。claim が残るので次の実行が読み直す。
async function loadClaimed(
  supabase: SupabaseClient,
  row: SendRow,
): Promise<{
  articles: DigestPick[];
  quiz: DigestQuestion | null;
  quizError: string | null;
  missingArticles: number;
}> {
  const ids = row.article_ids ?? [];
  const [articlesRes, questionRes] = await Promise.all([
    ids.length > 0
      ? supabase
          .from("articles")
          .select("id, title, summary, url, feeds(title), article_tags(tag_slug)")
          .in("id", ids)
      : null,
    row.question_id
      ? supabase
          .from("quiz_questions")
          .select("id, concept_key, concept_label, category, stem, choices")
          .eq("id", row.question_id)
          .maybeSingle()
      : null,
  ]);
  if (articlesRes?.error) throw articlesRes.error;
  if (questionRes?.error) throw questionRes.error;

  const byId = new Map(
    ((articlesRes?.data ?? []) as unknown as ClaimedArticleRow[]).map((a) => [a.id, a]),
  );
  const articles = ids.flatMap((id) => {
    const a = byId.get(id);
    if (!a) return [];
    return [
      {
        id: a.id,
        title: a.title,
        summary: a.summary,
        url: a.url,
        feedTitle: a.feeds?.title ?? null,
        tags: (a.article_tags ?? []).map((t) => t.tag_slug),
      },
    ];
  });
  const quiz = (questionRes?.data ?? null) as DigestQuestion | null;
  return {
    articles,
    quiz,
    quizError: row.question_id && !quiz ? "claim した設問が見つからない（削除された）" : null,
    missingArticles: ids.length - articles.length,
  };
}

const servedOf = (q: Pick<QuizQuestion, "concept_key" | "concept_label" | "category">): ServedConcept => ({
  concept_key: q.concept_key,
  concept_label: q.concept_label,
  category: q.category,
});

// 出題の記録（間隔ボーナス用）。失敗しても配信は成立させる（アプリの startQuizSession と同じ扱い）。
async function markServed(
  supabase: SupabaseClient,
  served: ServedConcept | null,
): Promise<string | null> {
  if (!served) return null;
  try {
    await markConceptsServed(supabase, [served]);
    return null;
  } catch (e) {
    return errorMessage(e);
  }
}

export async function runMorningDigest(
  supabase: SupabaseClient,
  deps: {
    config: DigestConfig;
    send: (msg: DigestMessage, idempotencyKey: string) => Promise<SendResult>;
    now?: number;
  },
): Promise<DigestRunResult> {
  const now = deps.now ?? Date.now();
  const date = todayJst(now);

  const { data: existing, error: readErr } = await supabase
    .from("digest_sends")
    .select("status, article_ids, question_id")
    .eq("digest_date", date)
    .maybeSingle();
  if (readErr) throw readErr;
  const row = existing as SendRow | null;
  if (row?.status === "sent") return { date, kind: "already_sent" };
  const retried = row !== null;

  const { articles, quiz, quizError, missingArticles } = row
    ? await loadClaimed(supabase, row)
    : { ...(await selectFresh(supabase, date)), missingArticles: 0 };
  if (articles.length === 0 && !quiz) {
    return row ? { date, kind: "claimed_gone" } : { date, kind: "nothing_to_send", quizError };
  }

  if (!row) {
    const { error: claimErr } = await supabase.from("digest_sends").insert({
      digest_date: date,
      status: "claimed",
      article_ids: articles.map((a) => a.id),
      question_id: quiz?.id ?? null,
    });
    if (claimErr) {
      if ((claimErr as { code?: string }).code === "23505") return { date, kind: "claim_conflict" };
      throw claimErr;
    }
  }

  const { config } = deps;
  const link = async (kind: "judge" | "quiz", id: string) =>
    `${config.appBaseUrl}/digest/${kind}?t=${encodeURIComponent(
      await signDigestToken({ kind, id }, { secret: config.linkSecret, now }),
    )}`;
  const email = composeDigestEmail({
    date,
    articles: await Promise.all(
      articles.map(async (a) => ({
        title: a.title,
        summary: a.summary,
        url: a.url,
        feedTitle: a.feedTitle,
        tags: a.tags,
        judgeUrl: await link("judge", a.id),
      })),
    ),
    quiz: quiz
      ? { stem: quiz.stem, choices: quiz.choices, answerUrl: await link("quiz", quiz.id) }
      : null,
    linkTtlDays: DIGEST_LINK_TTL_SEC / 86400,
  });

  const result = await deps.send(
    { from: DIGEST_FROM, to: config.to, ...email },
    `yatima-digest-${date}`,
  );

  if (result.kind === "rejected" || result.kind === "unknown") {
    return {
      date,
      kind: "send_failed",
      status: result.status ?? null,
      message: result.message,
      unknown: result.kind === "unknown",
      retried,
      quizError,
    };
  }

  // 受け付けられたのは claim した中身（再送でも選び直さないため。再送の本文の欠けの扱いはファイル冒頭のコメント）。
  // duplicate で claim した設問が消えていると、届いたクイズの concept を引けず、出題済みにできない。
  // 出題の記録を先に済ませるのは、記録の更新に失敗して手で直す経路でも出題済みにするため。
  const servedError = await markServed(supabase, quiz ? servedOf(quiz) : null);
  const resendId = result.kind === "sent" ? result.id : null;
  const { error } = await supabase
    .from("digest_sends")
    .update({
      status: "sent",
      sent_at: new Date(now).toISOString(),
      ...(resendId ? { resend_id: resendId } : {}),
    })
    .eq("digest_date", date);
  if (error) {
    return {
      date,
      kind: "record_failed",
      message: errorMessage(error),
      sql: markSentSql(date, resendId),
      duplicate: result.kind === "duplicate",
      quizError,
      missingArticles,
      servedError,
    };
  }
  if (result.kind === "duplicate") {
    return { date, kind: "duplicate", retried, quizError, missingArticles, servedError };
  }
  return {
    date,
    kind: "sent",
    articles: articles.length,
    quiz: quiz !== null,
    resendId,
    retried,
    quizError,
    missingArticles,
    servedError,
  };
}
