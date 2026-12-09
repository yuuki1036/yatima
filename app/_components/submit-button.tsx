"use client";

import { useFormStatus, type FormStatus } from "react-dom";
import type { ComponentProps, ReactNode } from "react";
import { Spinner } from "./spinner";

// 共通の送信ボタン。form の子で useFormStatus() を読み、送信中は自分を disabled にして（form のボタンを
// これで揃えれば、送信中はどれも押せない）、Spinner は押したボタンにだけ出す（YAT-41）。1 つの form に
// name/value 違いのボタンを並べてよく、標準の button 属性（formAction / name / value）は spread で渡せる。
// スタイルは呼び出し側の className に委ね、中身だけ inline-flex で中央寄せする（既存の flex-1 等のレイアウトを
// 壊さない）。
type Props = ComponentProps<"button"> & {
  // 送信中に children を差し替える文言（省略時は children のまま Spinner を前置）。
  pendingLabel?: ReactNode;
};

// 押したボタンの name/value は送信中の FormData（data）に入るので、それで見分ける。name の無いボタンと、
// formAction を持つボタン（React は FormData に name/value を入れない）は見分けられないので、form の送信中は
// 押したものとして扱う。
export function isPressed(
  status: FormStatus,
  button: Pick<Props, "name" | "value" | "formAction">,
): boolean {
  if (!status.pending) return false;
  if (button.name === undefined || button.formAction !== undefined) return true;
  return status.data.getAll(button.name).includes(String(button.value ?? ""));
}

export function SubmitButton({
  children,
  pendingLabel,
  className = "",
  disabled,
  type = "submit",
  ...rest
}: Props) {
  const status = useFormStatus();
  const pressed = isPressed(status, rest);
  // rest を先に spread し、不変条件（type / disabled / aria-busy）は後置で必ず勝たせる。
  return (
    <button
      {...rest}
      type={type}
      disabled={status.pending || disabled}
      aria-busy={pressed}
      className={className}
    >
      <span className="inline-flex items-center justify-center gap-2">
        {pressed && <Spinner className="size-4" />}
        {pressed && pendingLabel !== undefined ? pendingLabel : children}
      </span>
    </button>
  );
}
