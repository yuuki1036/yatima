import type { FormStatus } from "react-dom";
import { describe, expect, it } from "vitest";
import { isPressed } from "./submit-button";

const idle: FormStatus = { pending: false, data: null, method: null, action: null };
// 押したボタンの name/value は、React が送信中の FormData に入れる。
const submitting = (fields: [string, string][]): FormStatus => {
  const data = new FormData();
  for (const [k, v] of fields) data.append(k, v);
  return { pending: true, data, method: "post", action: () => {} };
};

describe("isPressed: 送信中の表示を出すボタン", () => {
  it("送信中でなければ出さない", () => {
    expect(isPressed(idle, { name: "choice", value: "1" })).toBe(false);
    expect(isPressed(idle, {})).toBe(false);
  });

  it("name/value 違いのボタンが並ぶ form では、押したボタンにだけ出す", () => {
    const s = submitting([
      ["t", "token"],
      ["choice", "2"],
    ]);
    expect([0, 1, 2, 3].map((i) => isPressed(s, { name: "choice", value: String(i) }))).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });

  it("name の無いボタンは form の送信中ずっと出す", () => {
    expect(isPressed(submitting([["url", "https://example.com/feed.xml"]]), {})).toBe(true);
  });

  it("formAction を持つボタンは押したボタンを見分けられないので、form の送信中ずっと出す", () => {
    expect(isPressed(submitting([]), { name: "action", value: "useful", formAction: () => {} })).toBe(
      true,
    );
  });
});
