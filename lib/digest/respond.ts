import type { SupabaseClient } from "@supabase/supabase-js";
import { recordFeedback } from "@/lib/ranking/feedback";
import { recordQuizAttempt } from "@/lib/learn/mastery";
import type { QuizQuestion } from "@/lib/types";
import { verifyDigestToken } from "./token";

// 朝の配信（YAT-87）のリンクから開いたページの読み込みと、そこからの判定・回答。
// 判定リンク・回答リンクの経路は proxy を素通しにしている（ログインなしで使う）ので、
// どの関数も DB に触る前に必ずトークンを検証する。ページ（GET）では読むだけで書かない。

type LinkRejection = { ok: false; reason: "expired" | "invalid" };
// ページを開いたときの読み込みの失敗と、ボタンを押したときの記録の失敗は、利用者がやり直す操作
// （開き直す・押し直す）が違うので分ける。
type LoadFailure = LinkRejection | { ok: false; reason: "load_failed" };
type SubmitFailure = LinkRejection | { ok: false; reason: "failed" };
type LinkOpts = { secret: string | undefined; now?: number };

export type JudgeAction = "useful" | "dismiss";
export type JudgeView = { ok: true; title: string; url: string | null } | LoadFailure;
export type JudgeResult = { ok: true; action: JudgeAction } | SubmitFailure;

export type QuizView = { ok: true; stem: string; choices: string[] } | LoadFailure;
export type AnswerResult =
  | {
      ok: true;
      correct: boolean;
      chosenIndex: number;
      answerIndex: number;
      explanation: string;
      // この設問にはリンクの発行後に答えていた（アプリでの回答も含む）。記録せず、最初の回答で結果を返した
      already: boolean;
    }
  | SubmitFailure;

const failed = { ok: false, reason: "failed" } as const;
const loadFailed = { ok: false, reason: "load_failed" } as const;
const invalid = { ok: false, reason: "invalid" } as const;

export async function loadJudgeView(
  supabase: SupabaseClient,
  token: string | undefined,
  opts: LinkOpts,
): Promise<JudgeView> {
  const v = await verifyDigestToken(token, { ...opts, kind: "judge" });
  if (!v.ok) return v;
  const { data, error } = await supabase
    .from("articles")
    .select("title, url")
    .eq("id", v.id)
    .maybeSingle();
  if (error) {
    console.error("digest: 判定リンクの記事を読めない:", error);
    return loadFailed;
  }
  if (!data) return invalid;
  return {
    ok: true,
    title: (data.title as string | null)?.trim() || "（タイトルなし）",
    url: (data.url as string | null) ?? null,
  };
}

export async function judgeFromLink(
  supabase: SupabaseClient,
  p: { token: string | undefined; action: string },
  opts: LinkOpts,
): Promise<JudgeResult> {
  const v = await verifyDigestToken(p.token, { ...opts, kind: "judge" });
  if (!v.ok) return v;
  // リンクから入れる判定は useful / dismiss だけ（open は記事を開いたときの記録なので受けない）。
  if (p.action !== "useful" && p.action !== "dismiss") return invalid;
  try {
    // 再判定は recordFeedback が差分加算で扱うので、期限内なら何度押しても付け替えになる。
    await recordFeedback(supabase, v.id, p.action);
  } catch (e) {
    console.error(`digest: 判定の記録に失敗 article=${v.id}:`, e);
    return failed;
  }
  return { ok: true, action: p.action };
}

export async function loadQuizView(
  supabase: SupabaseClient,
  token: string | undefined,
  opts: LinkOpts,
): Promise<QuizView> {
  const v = await verifyDigestToken(token, { ...opts, kind: "quiz" });
  if (!v.ok) return v;
  // 正解（answer_index）はページに渡さない（答えてから返す）。
  const { data, error } = await supabase
    .from("quiz_questions")
    .select("stem, choices")
    .eq("id", v.id)
    .maybeSingle();
  if (error) {
    console.error("digest: 回答リンクの設問を読めない:", error);
    return loadFailed;
  }
  if (!data) return invalid;
  return { ok: true, stem: data.stem as string, choices: data.choices as string[] };
}

export async function answerFromLink(
  supabase: SupabaseClient,
  p: { token: string | undefined; choice: string },
  opts: LinkOpts,
): Promise<AnswerResult> {
  const v = await verifyDigestToken(p.token, { ...opts, kind: "quiz" });
  if (!v.ok) return v;
  // 選択肢は 4 つ。form の値は文字列で届くので 0〜3 の 1 文字だけを受ける。
  if (!/^[0-3]$/.test(p.choice)) return invalid;
  const chosenIndex = Number(p.choice);

  const { data: q, error: qErr } = await supabase
    .from("quiz_questions")
    .select("answer_index, concept_key, concept_label, category, difficulty, explanation")
    .eq("id", v.id)
    .maybeSingle();
  if (qErr) {
    console.error(`digest: 設問を読めない question=${v.id}:`, qErr);
    return failed;
  }
  if (!q) return invalid;
  const answerIndex = q.answer_index as number;
  const explanation = (q.explanation as string) ?? "";
  const answered = (chosen: number, already: boolean): AnswerResult => ({
    ok: true,
    correct: chosen === answerIndex,
    chosenIndex: chosen,
    answerIndex,
    explanation,
    already,
  });

  const link = {
    questionId: v.id,
    conceptKey: q.concept_key as string,
    issuedAt: new Date(v.iat * 1000).toISOString(),
  };

  // このリンクを発行した後に同じ設問の回答があれば、記録せずにその回答で結果を返す。
  const prev = await firstAnswerSince(supabase, link);
  if (!prev.ok) return failed;
  if (prev.chosenIndex !== null) return answered(prev.chosenIndex, true);

  // 上の確認から記録までは原子的でないので、同じリンクの POST が同時に来ても記録が 1 回になるよう
  // 先に受付を取る（主キーで 1 リンク 1 行）。
  const { error: claimErr } = await supabase
    .from("digest_quiz_claims")
    .insert({ question_id: link.questionId, issued_at: link.issuedAt });
  if (claimErr) {
    if ((claimErr as { code?: string }).code !== "23505") {
      console.error(`digest: 回答を受け付けられない question=${v.id}:`, claimErr);
      return failed;
    }
    // 同じリンクの別の POST が先に受け付けた。記録まで済んでいればその回答を返す。
    const again = await firstAnswerSince(supabase, link);
    // 確かめられなかったときは firstAnswerSince がログを出している（受付が残っているとは限らない）。
    if (!again.ok) return failed;
    if (again.chosenIndex !== null) return answered(again.chosenIndex, true);
    // 受付だけが残っていると、押し直しても同じ受付に当たり続ける。記録中なら受付を消すと二重に記録しうるので、
    // 手で消すのは記録中でないときに限る。
    console.error(
      `digest: 同じリンクの回答を記録中か、消せなかった受付が残っている question=${v.id}。記録中でなければ（しばらく待っても直らなければ）手で直す SQL: ${deleteQuizClaimSql(link)}`,
    );
    return failed;
  }

  try {
    await recordQuizAttempt(supabase, {
      questionId: v.id,
      conceptKey: link.conceptKey,
      conceptLabel: q.concept_label as string,
      category: q.category as string,
      difficulty: q.difficulty as QuizQuestion["difficulty"],
      isCorrect: chosenIndex === answerIndex,
      chosenIndex,
    });
  } catch (e) {
    console.error(`digest: 回答の記録に失敗 question=${v.id}:`, e);
    await undoAnswer(supabase, { ...link, chosenIndex });
    return failed;
  }
  return answered(chosenIndex, false);
}

type LinkAnswer = { questionId: string; conceptKey: string; issuedAt: string };

function deleteQuizClaimSql(p: Pick<LinkAnswer, "questionId" | "issuedAt">): string {
  return `delete from public.digest_quiz_claims where question_id = '${p.questionId}' and issued_at = '${p.issuedAt}';`;
}

// concept_key も条件に入れるのは、quiz_attempts の索引（concept_key, created_at）に乗せるため。
async function firstAnswerSince(
  supabase: SupabaseClient,
  p: LinkAnswer,
): Promise<{ ok: true; chosenIndex: number | null } | { ok: false }> {
  const { data, error } = await supabase
    .from("quiz_attempts")
    .select("chosen_index")
    .eq("concept_key", p.conceptKey)
    .eq("question_id", p.questionId)
    .gte("created_at", p.issuedAt)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) {
    console.error(`digest: 回答済みかを確かめられない question=${p.questionId}:`, error);
    return { ok: false };
  }
  const first = (data ?? [])[0] as { chosen_index: number } | undefined;
  return { ok: true, chosenIndex: first?.chosen_index ?? null };
}

// 記録の途中（習熟度の更新など）で失敗した回答を取り消し、押し直しでやり直せるようにする。回答の行だけが
// 残ると、押し直しが回答済みになって習熟度が二度と更新されないため。
// recordQuizAttempt は入れた行の id を返さないので条件で消す。受付の前に回答が無いことを確かめたが、受付で
// 止まるのは同じリンク（設問と発行時刻が同じ）の POST だけで、アプリや別の日のリンクからの回答は
// 止まらない。それでも条件に合う行をこの回答の行（行を入れる前に失敗していれば 0 行）とみなすのは、自分専用で、
// 同じ設問に同じ選択肢で同時には答えない前提による。
async function undoAnswer(
  supabase: SupabaseClient,
  p: LinkAnswer & { chosenIndex: number },
): Promise<void> {
  const { error: attemptErr } = await supabase
    .from("quiz_attempts")
    .delete()
    .eq("concept_key", p.conceptKey)
    .eq("question_id", p.questionId)
    .eq("chosen_index", p.chosenIndex)
    .gte("created_at", p.issuedAt);
  if (attemptErr) {
    // 手で直す SQL は今の時刻で上を切る。後で流しても、その間にアプリで答えた行を消さない。
    console.error(
      `digest: 失敗した回答を取り消せない（行が残っていると、押し直しは回答済みとして返り、習熟度は更新されない） question=${p.questionId}。手で直す SQL: delete from public.quiz_attempts where question_id = '${p.questionId}' and concept_key = '${p.conceptKey}' and chosen_index = ${p.chosenIndex} and created_at >= '${p.issuedAt}' and created_at <= '${new Date().toISOString()}';`,
      attemptErr,
    );
  }
  // 受付は回答の行を消せなかったときも消す。行が残っていれば、押し直しは受付の前の確認で回答済みになる。
  const { error: claimErr } = await supabase
    .from("digest_quiz_claims")
    .delete()
    .eq("question_id", p.questionId)
    .eq("issued_at", p.issuedAt);
  if (claimErr) {
    console.error(
      `digest: 回答の受付を消せない（このリンクからは答え直せない）。手で直す SQL: ${deleteQuizClaimSql(p)}`,
      claimErr,
    );
  }
}
