"use client";

import Link from "next/link";
import { useActionState } from "react";
import { SubmitButton } from "@/app/_components/submit-button";
import {
  answerFromDigest,
  judgeFromDigest,
  type AnswerFormState,
  type JudgeFormState,
} from "../actions";

// 朝の配信（YAT-87）のリンクから開くページのフォーム。メールと同じく選択肢は A〜D で示す。
const CHOICE_LABELS = ["A", "B", "C", "D"];
const ACTION_LABELS = { useful: "役に立った", dismiss: "不要" } as const;

const buttonBase =
  "border border-border px-4 py-3 text-sm transition-colors hover:bg-foreground hover:text-background disabled:cursor-not-allowed disabled:opacity-50";

const REJECTED_MESSAGES = {
  expired: "このリンクは期限切れです（有効期限は発行から 3 日）。",
  invalid: "このリンクは無効です。",
  failed:
    "記録できませんでした。時間をおいてもう一度試してください。続けて失敗するときは、アプリで開いて操作してください。",
  load_failed: "読み込めませんでした。時間をおいてもう一度開いてください。",
} as const;

// 記録の失敗は押し直せばやり直せるので、フォームを残す（期限切れ・無効は押し直しても変わらない）。
// 失敗が続く場合のために、文言でアプリで開く逃げ道も示す。逃げ道になるのは、配信当日の未判定の記事の判定だけ
// （アプリの TODAY には当日の未判定の記事しか出ない。リンクは 3 日有効）。
// 回答には、その設問を指定して答える入口がアプリに無い。回答の受付が残って押すたびに失敗する場合と、
// 回答の行が残って押し直しが回答済みとして返る（画面では気づけない）場合は、ログの SQL で直す（ERR-MD-009）。
export const showsForm = (state: JudgeFormState | AnswerFormState) =>
  !state || state.ok || state.reason === "failed";

export function LinkRejected({ reason }: { reason: keyof typeof REJECTED_MESSAGES }) {
  return (
    <div>
      <p
        role="alert"
        className="border-l-2 border-accent bg-surface px-4 py-3 text-sm text-foreground"
      >
        {REJECTED_MESSAGES[reason]}
      </p>
      <Link href="/" className="mt-4 inline-block font-mono text-xs tracking-widest underline">
        アプリで開く →
      </Link>
    </div>
  );
}

export function JudgeForm({
  token,
  title,
  url,
}: {
  token: string;
  title: string;
  url: string | null;
}) {
  const [state, action] = useActionState<JudgeFormState, FormData>(judgeFromDigest, null);

  return (
    <div>
      <h1 className="mb-6 text-lg font-bold leading-snug">
        {url ? (
          <a href={url} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
            {title}
          </a>
        ) : (
          title
        )}
      </h1>

      {state && !state.ok && <LinkRejected reason={state.reason} />}

      {showsForm(state) && (
        <form action={action} className="flex gap-3">
          <input type="hidden" name="t" value={token} />
          {(["useful", "dismiss"] as const).map((a) => (
            <SubmitButton
              key={a}
              name="action"
              value={a}
              className={`flex-1 ${buttonBase} ${
                state?.ok && state.action === a ? "border-accent bg-accent text-accent-foreground" : ""
              }`}
            >
              {ACTION_LABELS[a]}
            </SubmitButton>
          ))}
        </form>
      )}

      {state?.ok && (
        <p role="status" className="mt-4 text-sm text-foreground">
          「{ACTION_LABELS[state.action]}」で受け付けました。押し直せば付け替えられます。
        </p>
      )}
    </div>
  );
}

export function QuizForm({
  token,
  stem,
  choices,
}: {
  token: string;
  stem: string;
  choices: string[];
}) {
  const [state, action] = useActionState<AnswerFormState, FormData>(answerFromDigest, null);
  const result = state?.ok ? state : null;

  return (
    <div>
      <p className="mb-5 text-base leading-relaxed">{stem}</p>

      {state && !state.ok && <LinkRejected reason={state.reason} />}

      {showsForm(state) && (
        <form action={action} className="flex flex-col gap-2">
          <input type="hidden" name="t" value={token} />
          {choices.map((choice, i) => {
            let cls = `${buttonBase} text-left`;
            if (result) {
              cls = "border border-border px-4 py-3 text-left text-sm";
              if (i === result.answerIndex) cls += " border-accent bg-accent text-accent-foreground";
              else if (i === result.chosenIndex) cls += " text-muted line-through";
              else cls += " text-faint";
            }
            return (
              <SubmitButton key={i} name="choice" value={String(i)} disabled={!!result} className={cls}>
                {/* 正誤は色だけに頼らず記号でも示す（quiz-deck と同じ）。 */}
                {result && i === result.answerIndex && (
                  <span role="img" aria-label="正解" className="mr-1 font-bold">
                    ✓
                  </span>
                )}
                {result && i === result.chosenIndex && i !== result.answerIndex && (
                  <span role="img" aria-label="不正解" className="mr-1 font-bold">
                    ✗
                  </span>
                )}
                <span className="mr-2 font-mono text-xs text-faint">{CHOICE_LABELS[i] ?? i + 1}</span>
                {choice}
              </SubmitButton>
            );
          })}
        </form>
      )}

      {result && (
        <div role="status" className="mt-5 border-t border-line pt-4">
          <p className="mb-2 font-bold">{result.correct ? "正解" : "不正解"}</p>
          {result.already && (
            <p className="mb-2 text-xs text-muted">この問題は回答済みです（最初の回答の結果を表示しています）。</p>
          )}
          {result.explanation && <p className="text-sm text-foreground">{result.explanation}</p>}
        </div>
      )}
    </div>
  );
}
