import { describe, expect, it } from "vitest";
import { argOf, createRecorder, isFrom } from "@/lib/llm/supabase-recorder.testkit";
import { loadTodayDeck } from "./deck";

// 今日の pick（score 降順で返る前提）と判定済みの記事 id を返すスタブ。
function stub(picks: unknown[], judged: string[]) {
  return createRecorder((c) => {
    if (isFrom(c, "articles", "select")) return { data: picks };
    if (isFrom(c, "article_feedback", "select"))
      return { data: judged.map((article_id) => ({ article_id })) };
    return undefined;
  });
}

const pick = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `title-${id}`,
  summary: `summary-${id}`,
  url: `https://example.com/${id}`,
  published_at: "2026-12-08T00:00:00Z",
  score: 1,
  is_starred: false,
  feeds: { title: "Feed" },
  article_tags: [{ tag_slug: "tech/ai" }],
  ...extra,
});

describe("loadTodayDeck", () => {
  it("判定済みの記事を除き、DB が返した順（score 降順）を保つ", async () => {
    const r = stub([pick("a"), pick("b"), pick("c")], ["b"]);
    const deck = await loadTodayDeck(r.client, "2026-12-08");
    expect(deck.cards.map((c) => c.id)).toEqual(["a", "c"]);
  });

  it("pickedToday は判定済みも含めた今日の pick の総数", async () => {
    const r = stub([pick("a"), pick("b"), pick("c")], ["a", "b", "c"]);
    const deck = await loadTodayDeck(r.client, "2026-12-08");
    expect(deck.cards).toEqual([]);
    expect(deck.pickedToday).toBe(3);
  });

  it("カードの形に変換する（フィード名・タグ・★）", async () => {
    const r = stub(
      [pick("a", { feeds: null, article_tags: null, is_starred: true })],
      [],
    );
    const [card] = (await loadTodayDeck(r.client, "2026-12-08")).cards;
    expect(card).toEqual({
      id: "a",
      title: "title-a",
      summary: "summary-a",
      url: "https://example.com/a",
      published_at: "2026-12-08T00:00:00Z",
      feedTitle: null,
      tags: [],
      is_starred: true,
    });
  });

  it("今日の日付で pick を絞る", async () => {
    const r = stub([], []);
    await loadTodayDeck(r.client, "2026-12-08");
    const call = r.calls.find((c) => isFrom(c, "articles", "select"));
    expect(call?.kind === "from" && call.chain).toContainEqual({
      method: "eq",
      args: ["picked_date", "2026-12-08"],
    });
  });

  it("pick を score 降順（null は末尾）で DB に並べさせる", async () => {
    const r = stub([], []);
    await loadTodayDeck(r.client, "2026-12-08");
    const call = r.calls.find((c) => isFrom(c, "articles", "select"));
    expect(call && argOf(call, "order")).toEqual([
      "score",
      { ascending: false, nullsFirst: false },
    ]);
  });

  it("判定済みは今日の pick の id だけで引く", async () => {
    const r = stub([pick("a"), pick("b")], []);
    await loadTodayDeck(r.client, "2026-12-08");
    const call = r.calls.find((c) => isFrom(c, "article_feedback", "select"));
    expect(call && argOf(call, "in")).toEqual(["article_id", ["a", "b"]]);
  });

  it("pick の取得に失敗したら throw する", async () => {
    const r = createRecorder((c) =>
      isFrom(c, "articles", "select") ? { error: { message: "boom" } } : undefined,
    );
    await expect(loadTodayDeck(r.client, "2026-12-08")).rejects.toMatchObject({
      message: "boom",
    });
  });

  it("判定済みの取得に失敗したら throw する（判定済みを未判定として返さない）", async () => {
    const r = createRecorder((c) => {
      if (isFrom(c, "articles", "select")) return { data: [pick("a")] };
      if (isFrom(c, "article_feedback", "select")) return { error: { message: "fb down" } };
      return undefined;
    });
    await expect(loadTodayDeck(r.client, "2026-12-08")).rejects.toMatchObject({
      message: "fb down",
    });
  });
});
