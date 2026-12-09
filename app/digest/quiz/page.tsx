import type { Metadata } from "next";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { loadQuizView } from "@/lib/digest/respond";
import { LinkRejected, QuizForm } from "../_components/digest-forms";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "クイズ · yatima",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

// 朝の配信（YAT-87）の回答リンクから開くページ。ログインなしで開ける（proxy はこのページを素通しにする）。
// 正解はここでは渡さず、選択肢のボタンの POST で記録してから返す。
export default async function DigestQuizPage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string | string[] }>;
}) {
  const { t } = await searchParams;
  const token = typeof t === "string" ? t : undefined;
  const view = await loadQuizView(await createSupabaseServerClient(), token, {
    secret: process.env.DIGEST_LINK_SECRET,
  });

  return (
    <div className="mx-auto max-w-xl">
      <p className="mb-5 font-mono text-xs font-medium tracking-widest text-accent">
        MORNING DIGEST · QUIZ
      </p>
      {view.ok && token ? (
        <QuizForm token={token} stem={view.stem} choices={view.choices} />
      ) : (
        <LinkRejected reason={view.ok ? "invalid" : view.reason} />
      )}
    </div>
  );
}
