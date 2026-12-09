import { describe, expect, it } from "vitest";
import type { AnswerFormState, JudgeFormState } from "../actions";
import { showsForm } from "./digest-forms";

describe("showsForm: 結果の表示の下にフォームを残すか", () => {
  it.each<{ name: string; state: JudgeFormState | AnswerFormState; shows: boolean }>([
    { name: "まだ押していない", state: null, shows: true },
    { name: "判定を受け付けた", state: { ok: true, action: "useful" }, shows: true },
    {
      name: "回答を記録した",
      state: {
        ok: true,
        correct: false,
        chosenIndex: 3,
        answerIndex: 1,
        explanation: "",
        already: false,
      },
      shows: true,
    },
    { name: "記録に失敗した", state: { ok: false, reason: "failed" }, shows: true },
    { name: "期限切れ", state: { ok: false, reason: "expired" }, shows: false },
    { name: "無効", state: { ok: false, reason: "invalid" }, shows: false },
  ])("$name なら $shows", ({ state, shows }) => {
    expect(showsForm(state)).toBe(shows);
  });
});
