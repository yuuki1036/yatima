import { createSupabaseServerClient } from "@/lib/supabase/server";
import { todayJst, errorMessage } from "@/lib/format";
import type { CurationCard } from "@/lib/types";
import { loadTodayDeck } from "@/lib/ranking/deck";
import { submitFeedback, toggleStar } from "./actions";
import { CurationDeck } from "./_components/curation-deck";
import { RefreshButton } from "./_components/refresh-button";

export const dynamic = "force-dynamic";
// 手動「更新」(refreshNow) が取得→要約→curate を同期実行するため、関数時間を延ばす。
export const maxDuration = 60;

export default async function Home() {
  let cards: CurationCard[] = [];
  let pickedToday = 0; // 今日の総ピック数（判定済み込み）。「未生成」と「全件完了」の区別に使う
  let errorMsg: string | null = null;

  try {
    const supabase = await createSupabaseServerClient();
    ({ cards, pickedToday } = await loadTodayDeck(supabase, todayJst()));
  } catch (e) {
    errorMsg = errorMessage(e);
  }

  return (
    <div>
      <div className="mb-4 flex justify-end">
        <RefreshButton />
      </div>

      {errorMsg && (
        <>
          <p className="mb-5 font-mono text-xs font-medium tracking-widest text-accent">
            TODAY&apos;S PICK
          </p>
          <div className="border-l-2 border-accent bg-surface px-4 py-3 text-sm text-foreground">
            記事を取得できませんでした: {errorMsg}
            <br />
            <span className="text-xs text-muted">
              .env.local の Supabase 設定と、supabase/migrations の適用を確認してください。
            </span>
          </div>
        </>
      )}

      {!errorMsg && (
        <CurationDeck
          cards={cards}
          pickedToday={pickedToday}
          submitFeedbackAction={submitFeedback}
          toggleStarAction={toggleStar}
        />
      )}
    </div>
  );
}
