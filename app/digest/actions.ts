"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import {
  answerFromLink,
  judgeFromLink,
  type AnswerResult,
  type JudgeResult,
} from "@/lib/digest/respond";

// 朝の配信（YAT-87）のリンクから開いたページの Server Action。
// Server Action の POST はそれを使うページの path（/digest/judge・/digest/quiz）へ送られ、proxy は
// その 2 つの path をログインなしで素通しにするので、ここに来る POST はログインを確かめられていない。
// 認証の代わりに、ここの export は必ず *FromLink（トークンを検証してから DB に触る）を呼ぶ
// （app/server-actions-auth.test.ts が確かめる）。

export type JudgeFormState = JudgeResult | null;
export type AnswerFormState = AnswerResult | null;

const field = (formData: FormData, name: string) => {
  const v = formData.get(name);
  return typeof v === "string" ? v : "";
};

export async function judgeFromDigest(
  _prev: JudgeFormState,
  formData: FormData,
): Promise<JudgeFormState> {
  try {
    return await judgeFromLink(
      createAdminClient(),
      { token: field(formData, "t"), action: field(formData, "action") },
      { secret: process.env.DIGEST_LINK_SECRET },
    );
  } catch (e) {
    console.error("digest: 判定に失敗:", e);
    return { ok: false, reason: "failed" };
  }
}

export async function answerFromDigest(
  _prev: AnswerFormState,
  formData: FormData,
): Promise<AnswerFormState> {
  try {
    return await answerFromLink(
      createAdminClient(),
      { token: field(formData, "t"), choice: field(formData, "choice") },
      { secret: process.env.DIGEST_LINK_SECRET },
    );
  } catch (e) {
    console.error("digest: 回答に失敗:", e);
    return { ok: false, reason: "failed" };
  }
}
