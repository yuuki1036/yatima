import { config } from "dotenv";

// ローカル実行用に .env.local を読む。
// GitHub Actions では secrets が既に process.env にあるため、ここは実質 no-op。
config({ path: ".env.local" });

import { createAdminClient } from "../lib/supabase/admin";
import { sendViaResend } from "../lib/digest/email";
import {
  deleteClaimSql,
  digestRunFailed,
  markSentSql,
  readDigestConfig,
  runMorningDigest,
  type DigestRunResult,
} from "../lib/digest/run";

// 朝の配信（YAT-87）。.github/workflows/digest.yml から 06:40 と予備の 07:40 JST に呼ばれる。
// 送れたか分からない回は終了コード 1 で終え、次の実行（予備の回か手動）が同じ冪等キーで再送する。

function warnMissing(n: number) {
  if (n > 0) console.warn(`digest: claim した記事 ${n} 件が見つからず（削除された）、送らなかった`);
}

// 409 の回は今回の本文が断られ、届いたのは先に受け付けられた送信なので、欠けを届いた中身の話として書かない。
function warnRejectedBody(r: { quizError: string | null; missingArticles: number }) {
  if (r.quizError) {
    console.warn(
      `digest: 今回の再送の本文にはクイズを載せられなかった（先に受け付けられた送信には含まれていた可能性がある）: ${r.quizError}`,
    );
  }
  if (r.missingArticles > 0) {
    console.warn(
      `digest: 今回の再送の本文では、claim した記事 ${r.missingArticles} 件が見つからず（削除された）載せられなかった（先に受け付けられた送信には含まれていた可能性がある）`,
    );
  }
}

function report(r: DigestRunResult) {
  const at = `date=${r.date}`;
  switch (r.kind) {
    case "already_sent":
      console.log(`digest: 今日の分は送信済み ${at}`);
      return;
    case "nothing_to_send":
      // クイズを選べなかったときは「出題できるクイズも 0」とは言えないので、選べなかった理由を出す。
      if (r.quizError) {
        console.error(
          `digest: 未判定の記事が 0 件で、クイズも選べなかったので送らなかった ${at}: ${r.quizError}`,
        );
        return;
      }
      console.log(`digest: 送るものが無い（未判定の記事も出題できるクイズも 0）${at}`);
      return;
    case "claimed_gone":
      console.error(`digest: 前回 claim した記事・設問がどれも見つからず（削除された）、再送できない ${at}`);
      // 届いたかでなく受け付けられたかで決める。Resend は受け付けた要求を同じキーで 24 時間覚えていて、配送の
      // 成否は見ない。受け付け済みなら、届いていなくても、行を消して再実行しても再送されない。
      console.error(
        `  送信記録は claim のまま。Resend のダッシュボード（Emails）で今日の配信が受け付けられているかを確かめ、受け付けられていれば（届いたかによらず）この行を送信済みにする:`,
      );
      console.error(`  ${markSentSql(r.date, null)}`);
      console.error(`  受け付けられていなければ行を消して再実行する:`);
      console.error(`  ${deleteClaimSql(r.date)}`);
      return;
    case "claim_conflict":
      console.warn(`digest: 別の実行が先に claim した ${at}`);
      return;
    case "sent":
      console.log(
        `digest: 送信した ${at} articles=${r.articles} quiz=${r.quiz ? 1 : 0} id=${r.resendId ?? "-"}${r.retried ? "（前回の再送）" : ""}`,
      );
      if (r.quizError) console.error(`digest: クイズを選べず記事だけ送った: ${r.quizError}`);
      warnMissing(r.missingArticles);
      if (r.servedError) console.warn(`digest: 出題の記録に失敗した（配信は成立）: ${r.servedError}`);
      return;
    case "duplicate":
      console.log(`digest: 同じ冪等キーで先に送れていた（409）。送信済みにした ${at}`);
      warnRejectedBody(r);
      if (r.servedError) console.warn(`digest: 出題の記録に失敗した（配信は成立）: ${r.servedError}`);
      return;
    case "send_failed":
      console.error(
        r.status === null
          ? `digest: 送信の応答が無い ${at}: ${r.message}`
          : `digest: 送信に失敗した status=${r.status} ${at}: ${r.message}`,
      );
      console.error(`  送信記録は claim のまま。次の実行が同じ冪等キーで再送する`);
      if (r.quizError) console.error(`digest: クイズを選べなかった: ${r.quizError}`);
      return;
    case "record_failed":
      console.error(`digest: 送信記録の更新に失敗した ${at}: ${r.message}`);
      console.error(`  メールは送れている。次の SQL で送信済みにする:`);
      console.error(`  ${r.sql}`);
      if (r.duplicate) {
        warnRejectedBody(r);
      } else {
        if (r.quizError) console.error(`digest: クイズを選べなかった: ${r.quizError}`);
        warnMissing(r.missingArticles);
      }
      if (r.servedError) console.warn(`digest: 出題の記録にも失敗した: ${r.servedError}`);
      return;
  }
  const _exhaustive: never = r;
  return _exhaustive;
}

async function main() {
  const cfg = readDigestConfig(process.env);
  if (!cfg.ok) {
    console.error(`digest: 設定が足りない: ${cfg.problems.join(", ")}`);
    process.exit(1);
  }
  const { config: digest } = cfg;

  const result = await runMorningDigest(createAdminClient(), {
    config: digest,
    send: (msg, key) =>
      sendViaResend(msg, { apiKey: digest.resendApiKey, idempotencyKey: key }),
  });
  report(result);
  if (digestRunFailed(result)) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
