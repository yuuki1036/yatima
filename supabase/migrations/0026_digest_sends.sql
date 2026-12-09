-- YAT-87: 朝の配信の送信台帳と、回答リンクからの回答の受付。
--
-- digest_date（JST の日付）を主キーにして、1 日 1 通にする。送る前に status='claimed' で行を作り、
-- Resend が受け付けたら 'sent' にする。claimed のまま残った行は「前回の実行が記録の前に終わった」印で、
-- 次の実行（07:40 JST の予備か手動）が同じ Idempotency-Key（yatima-digest-<digest_date>）で再送する。
-- Resend は失敗したリクエストを保存しないので、受け付けられていなければ送られ、受け付けられていれば
-- 二重に送られない。
--
-- article_ids / question_id は claim した中身の記録で、判定（article_feedback）や回答（quiz_attempts）とは
-- 別に残す。配信の効果（メールから判定されたか）を後で突き合わせるため。FK は張らない
-- （記事や設問が消えても配信の記録は残す）。再送までに消えた記事・設問は再送の本文に載らないので、
-- その本文が受け付けられると、記録と届いた中身がずれる（欠けは実行の結果に出す: lib/digest/run.ts）。
create table if not exists public.digest_sends (
  digest_date date primary key,
  status      text not null default 'claimed' check (status in ('claimed', 'sent')),
  article_ids uuid[] not null default '{}',
  question_id uuid,
  resend_id   text,
  claimed_at  timestamptz not null default now(),
  sent_at     timestamptz
);

-- RLS: 有効化するがポリシーは付けない（anon / authenticated は全拒否）。
-- 読み書きするのは cron（service_role）だけで、UI から読む予定が無い（0017 と同じ型）。
alter table public.digest_sends enable row level security;

-- 回答リンクからの回答の受付。1 リンク（設問と発行時刻）につき 1 行。
-- 回答済みの確認（quiz_attempts を読む）と記録は別の文で原子的でないので、同じリンクの POST が同時に
-- 来ても回答の記録と習熟度の更新が 1 回になるよう、記録の前にこの主キーで受付を取る。
-- 記録に失敗したら受付を消して、押し直しでやり直せるようにする（lib/digest/respond.ts）。
create table if not exists public.digest_quiz_claims (
  question_id uuid not null,
  issued_at   timestamptz not null,
  claimed_at  timestamptz not null default now(),
  primary key (question_id, issued_at)
);

-- RLS: digest_sends と同じ。読み書きするのは回答リンクの Server Action（service_role）だけ。
alter table public.digest_quiz_claims enable row level security;
