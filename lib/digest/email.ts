// 朝の配信（YAT-87）のメール本文の組み立てと、Resend での送信。
// cron（tsx）から import するので "server-only" は付けない。

// 独自ドメインを検証していないので、Resend の共用の差出人を使う（宛先はアカウントのメールに限られる）。
export const DIGEST_FROM = "yatima <onboarding@resend.dev>";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_TIMEOUT_MS = 15_000;
const CHOICE_LABELS = ["A", "B", "C", "D"];

export type DigestArticle = {
  title: string | null;
  summary: string | null;
  url: string | null; // 元記事
  feedTitle: string | null;
  tags: string[];
  judgeUrl: string;
};

export type DigestQuiz = {
  stem: string;
  choices: string[];
  answerUrl: string;
};

export type DigestEmail = { subject: string; html: string; text: string };

const escapeHtml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

// http(s) の URL だけをリンクにする。記事の URL は RSS 由来なので javascript: などが混ざりうる。
function safeHref(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

// "2026-12-09" → "12/9"
function shortDate(date: string): string {
  const [, m, d] = date.split("-");
  return `${Number(m)}/${Number(d)}`;
}

function subjectOf(date: string, articles: number, hasQuiz: boolean): string {
  const parts = [
    articles > 0 ? `記事 ${articles} 件` : null,
    hasQuiz ? "クイズ 1 問" : null,
  ].filter(Boolean);
  return `yatima ${shortDate(date)}: ${parts.join("と")}`;
}

export function composeDigestEmail(p: {
  date: string; // JST の YYYY-MM-DD
  articles: DigestArticle[];
  quiz: DigestQuiz | null;
  linkTtlDays: number;
}): DigestEmail {
  const html: string[] = [];
  const text: string[] = [];
  const linkStyle = "color:#b4380b;font-weight:600";

  if (p.articles.length > 0) {
    html.push('<h2 style="font-size:16px;margin:24px 0 8px">今日の記事</h2>');
    text.push("■ 今日の記事", "");
    for (const a of p.articles) {
      const title = a.title?.trim() || "（タイトルなし）";
      const href = safeHref(a.url);
      const judge = safeHref(a.judgeUrl);
      const meta = [a.feedTitle, ...a.tags].filter(Boolean).join(" · ");
      html.push('<div style="margin:0 0 20px;padding:0 0 16px;border-bottom:1px solid #ddd">');
      html.push(
        `<p style="font-size:15px;font-weight:700;margin:0 0 4px">${
          href ? `<a href="${escapeHtml(href)}" style="color:inherit">${escapeHtml(title)}</a>` : escapeHtml(title)
        }</p>`,
      );
      if (meta) html.push(`<p style="font-size:12px;color:#666;margin:0 0 6px">${escapeHtml(meta)}</p>`);
      if (a.summary) html.push(`<p style="font-size:14px;line-height:1.6;margin:0 0 8px">${escapeHtml(a.summary)}</p>`);
      if (judge) html.push(`<p style="margin:0"><a href="${escapeHtml(judge)}" style="${linkStyle}">判定する →</a></p>`);
      html.push("</div>");

      text.push(title);
      if (meta) text.push(meta);
      if (a.summary) text.push(a.summary);
      if (href) text.push(`元記事: ${href}`);
      if (judge) text.push(`判定する: ${judge}`);
      text.push("");
    }
  }

  if (p.quiz) {
    const answer = safeHref(p.quiz.answerUrl);
    html.push('<h2 style="font-size:16px;margin:24px 0 8px">今日のクイズ</h2>');
    html.push(`<p style="font-size:14px;line-height:1.6;margin:0 0 8px">${escapeHtml(p.quiz.stem)}</p>`);
    html.push('<ol type="A" style="font-size:14px;line-height:1.8;margin:0 0 8px">');
    for (const c of p.quiz.choices) html.push(`<li>${escapeHtml(c)}</li>`);
    html.push("</ol>");
    if (answer) html.push(`<p style="margin:0"><a href="${escapeHtml(answer)}" style="${linkStyle}">答える →</a></p>`);

    text.push("■ 今日のクイズ", "", p.quiz.stem);
    p.quiz.choices.forEach((c, i) => text.push(`${CHOICE_LABELS[i] ?? i + 1}. ${c}`));
    if (answer) text.push(`答える: ${answer}`);
    text.push("");
  }

  const footer = `リンクの有効期限は ${p.linkTtlDays} 日です。`;
  html.push(`<p style="font-size:12px;color:#666;margin:24px 0 0">${escapeHtml(footer)}</p>`);
  text.push(footer);

  return {
    subject: subjectOf(p.date, p.articles.length, p.quiz !== null),
    html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;color:#111">${html.join("")}</div>`,
    text: text.join("\n"),
  };
}

export type DigestMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
};

// sent: 受け付けられた / duplicate: 同じ Idempotency-Key で先に成功した送信がある
// （409 invalid_idempotent_request）/ rejected: 送られていないと確定（409 以外の 4xx）/
// unknown: 受け付けられたか分からない（5xx・通信の失敗・timeout・それ以外の 409）。
// 409 concurrent_idempotent_requests は同じキーの先の要求がまだ処理中で、それが成功するかは分からない。
// Resend は失敗したリクエストを Idempotency-Key に保存しないので、rejected と unknown は同じキーで再送してよい。
export type SendResult =
  | { kind: "sent"; id: string | null }
  | { kind: "duplicate" }
  | { kind: "rejected"; status: number; message: string }
  | { kind: "unknown"; status?: number; message: string };

// message は公開リポジトリの Actions ログに出る。Resend のエラー本文はアカウントのメールアドレスを
// 含むことがある（403 validation_error）ので伏せる。
// 一致は区切りの文字で切れた連続の先頭からだけ始める。途中からも始め直すと、@ の無い長い連続
// （data URI の base64 など）で長さの 2 乗の時間がかかる。伏せる範囲は変わらない（途中から始まる
// 一致は、先頭から始めても一致する）。
const ADDRESS_CHAR = String.raw`[^\s<>()"',;:]`;
const EMAIL_PATTERN = new RegExp(String.raw`(?<!${ADDRESS_CHAR})${ADDRESS_CHAR}+@${ADDRESS_CHAR}+`, "g");
const redactEmails = (s: string) => s.replace(EMAIL_PATTERN, "[redacted]");

async function errorOf(res: Response): Promise<{ name: string | null; message: string }> {
  const body = await res.text().catch(() => "");
  let name: string | null = null;
  // 伏せてから切る。先に切ると切れ目がアドレスの途中に来たとき正規表現に当たらず、断片が残る。
  let message = redactEmails(body).slice(0, 300) || res.statusText;
  try {
    const j = JSON.parse(body) as { name?: unknown; message?: unknown } | null;
    if (typeof j?.name === "string") name = j.name;
    if (typeof j?.message === "string") message = j.message;
  } catch {
    // JSON でなければ、伏せて切った本文を使う
  }
  // JSON の message も長さに上限が無いので、伏せてから同じ長さで切る。
  return { name, message: redactEmails(name ? `${name}: ${message}` : message).slice(0, 300) };
}

// fetch は通信の失敗を message が "fetch failed" だけの TypeError で投げ、原因（ECONNREFUSED・ENOTFOUND など）は
// cause に入る。
function failureText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const c = e.cause;
  const why = c instanceof Error ? ((c as NodeJS.ErrnoException).code ?? c.message) : null;
  return why ? `${e.message} (${why})` : e.message;
}

export async function sendViaResend(
  msg: DigestMessage,
  opts: {
    apiKey: string;
    idempotencyKey: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<SendResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": opts.idempotencyKey,
      },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (e) {
    return { kind: "unknown", message: redactEmails(failureText(e)) };
  }

  if (res.ok) {
    const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
    return { kind: "sent", id: typeof body?.id === "string" ? body.id : null };
  }
  const { name, message } = await errorOf(res);
  if (res.status === 409) {
    if (name === "invalid_idempotent_request") return { kind: "duplicate" };
    return { kind: "unknown", status: 409, message };
  }
  if (res.status >= 400 && res.status < 500) return { kind: "rejected", status: res.status, message };
  return { kind: "unknown", status: res.status, message };
}
