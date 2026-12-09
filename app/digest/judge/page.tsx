import type { Metadata } from "next";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { loadJudgeView } from "@/lib/digest/respond";
import { JudgeForm, LinkRejected } from "../_components/digest-forms";

export const dynamic = "force-dynamic";

// 元記事へ移るときに Referer でトークン入りの URL を渡さない。検索エンジンにも載せない。
export const metadata: Metadata = {
  title: "判定 · yatima",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

// 朝の配信（YAT-87）の判定リンクから開くページ。ログインなしで開ける（proxy はこのページを素通しにする）。
// 開いただけでは書かない（メールの安全検査やプリフェッチが GET を踏むため）。判定はボタンの POST で確定する。
export default async function DigestJudgePage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string | string[] }>;
}) {
  const { t } = await searchParams;
  const token = typeof t === "string" ? t : undefined;
  const view = await loadJudgeView(await createSupabaseServerClient(), token, {
    secret: process.env.DIGEST_LINK_SECRET,
  });

  return (
    <div className="mx-auto max-w-xl">
      <p className="mb-5 font-mono text-xs font-medium tracking-widest text-accent">
        MORNING DIGEST
      </p>
      {view.ok && token ? (
        <JudgeForm token={token} title={view.title} url={view.url} />
      ) : (
        <LinkRejected reason={view.ok ? "invalid" : view.reason} />
      )}
    </div>
  );
}
