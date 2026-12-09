import type { SupabaseClient } from "@supabase/supabase-js";
import type { CurationCard } from "@/lib/types";

// Supabase の埋め込み select 結果の素の形（生成型を使っていないので明示する）。
type PickRow = {
  id: string;
  title: string | null;
  summary: string | null;
  url: string | null;
  published_at: string | null;
  score: number | null;
  is_starred: boolean;
  feeds: { title: string | null } | null;
  article_tags: { tag_slug: string }[] | null;
};

export type TodayDeck = {
  cards: CurationCard[]; // 未判定のカード（score 降順）
  pickedToday: number; // 判定済みも含めた today の pick 総数
};

// picked_date が today の記事のうち、article_feedback に行が無いものをカードにして返す。
// 記事と判定のどちらの読み込みに失敗しても throw する（欠けたデッキを正常な結果として返さないため）。
export async function loadTodayDeck(
  supabase: SupabaseClient,
  today: string,
): Promise<TodayDeck> {
  const picksRes = await supabase
    .from("articles")
    .select(
      "id, title, summary, url, published_at, score, is_starred, feeds(title), article_tags(tag_slug)",
    )
    .eq("picked_date", today)
    .order("score", { ascending: false, nullsFirst: false });
  if (picksRes.error) throw picksRes.error;
  const rows = (picksRes.data ?? []) as unknown as PickRow[];

  // 元帳を全件読むと db-max-rows で黙って切れ、判定済みの記事が未判定に戻る。today の pick に絞る。
  // today の pick は curateToday が上限件数で打ち止めにするので、.in は分割しなくても URL 長に収まる。
  let done = new Set<string>();
  if (rows.length > 0) {
    const { data, error } = await supabase
      .from("article_feedback")
      .select("article_id")
      .in("article_id", rows.map((a) => a.id));
    if (error) throw error;
    done = new Set((data ?? []).map((f) => f.article_id as string));
  }

  const cards = rows
    .filter((a) => !done.has(a.id))
    .map((a) => ({
      id: a.id,
      title: a.title,
      summary: a.summary,
      url: a.url,
      published_at: a.published_at,
      feedTitle: a.feeds?.title ?? null,
      tags: (a.article_tags ?? []).map((t) => t.tag_slug),
      is_starred: a.is_starred,
    }));
  return { cards, pickedToday: rows.length };
}
