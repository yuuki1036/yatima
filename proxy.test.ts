import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

// 未ログインに固定する（本物は server-only を読み、dev では認証をバイパスすることがある）。
vi.mock("@/lib/auth/session", () => ({ SESSION_COOKIE: "session", verifyToken: async () => null }));

const run = (path: string) => proxy(new NextRequest(new URL(path, "https://yatima.example")));

describe("proxy の未認証の素通し", () => {
  it.each(["/digest/judge", "/digest/quiz"])("配信のページ %s はログインなしで通す", async (path) => {
    const res = await run(path);
    expect(res.headers.get("location")).toBeNull();
  });

  it.each(["/digest", "/digest/", "/digest/history", "/digest/judge/x"])(
    "それ以外の /digest の path %s はログインへ送る",
    async (path) => {
      const res = await run(path);
      expect(res.headers.get("location")).toBe("https://yatima.example/login");
    },
  );
});
