import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, verifyToken } from "@/lib/auth/session";

// Next.js 16 で middleware は proxy に改称（機能は同じ）。
// 自分専用アプリの認証ゲート（ログインは Google OAuth）: /login・/login/*・配信のページ 2 つと静的アセット
// 以外の全ルートをゲートする。Cookie の JWT 検証のみの楽観チェック（DB アクセスなし）。
// Server Action は使われたページへの POST として届くので、素通しの path ではここを認証なしで抜ける。
// そのため各 Server Action が自前で認証（requireSession）かリンクのトークン検証をする
// （公式: proxy だけを防御線にするな。app/server-actions-auth.test.ts が確かめる）。

const LOGIN_PATH = "/login";
// 前方一致にしない。app/digest/ に後からページを足しても、黙って未認証で開けるページにならないように。
const DIGEST_PATHS = new Set(["/digest/judge", "/digest/quiz"]);

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const session = await verifyToken(token);

  // 認証済みで /login を開いたら TODAY へ送る。
  if (pathname === LOGIN_PATH) {
    if (session) {
      return NextResponse.redirect(new URL("/", req.nextUrl));
    }
    return NextResponse.next();
  }

  // /login/* は Google OAuth の開始・コールバック経路（未認証で通す。YAT-34）。
  // 認証成立はコールバックが担うので、ここでは素通しする。
  if (pathname.startsWith(`${LOGIN_PATH}/`)) {
    return NextResponse.next();
  }

  // 朝の配信のメールのリンクから開くページ（未認証で通す）。
  // 認証の代わりに署名付きトークンを、ページと Server Action の両方で検証する（lib/digest/respond.ts）。
  if (DIGEST_PATHS.has(pathname)) {
    return NextResponse.next();
  }

  // 未認証は /login へ。リダイレクトは Server Action の POST も含めて遮断する。
  if (!session) {
    return NextResponse.redirect(new URL(LOGIN_PATH, req.nextUrl));
  }

  return NextResponse.next();
}

// 静的アセットと画像最適化は除外。それ以外（ページ・Server Action の POST 先）は全て通す。
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
