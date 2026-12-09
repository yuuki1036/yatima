import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Server Action は使われたページへの POST として届くので、proxy が未認証で素通しにする path
// （/login・/login/*・/digest/ 配下）では proxy の認証を経ない（Next.js 16 の proxy.md
// 「Server Functions are not separate routes」）。そこでは action 自身の認証だけが防御線になるため、
// このテストは読み取れない形を見逃さず、落とす側に倒す。

const EXPECTED_MODULES = [
  "app/actions.ts",
  "app/ask/actions.ts",
  "app/digest/actions.ts",
  "app/login/actions.ts",
];

// 冒頭で await すれば認証済みとみなすガード（未認証なら redirect で投げる）。名前の一致だけでは
// 同名のローカル関数を通してしまうので、import 元まで照合する。
const GUARD = { from: "@/lib/auth/session", names: ["requireSession"] };
// 配信のリンクのトークンを検証してから DB に触る関数。結果をそのまま返す形でだけ認める。
const LINK = {
  from: "@/lib/digest/respond",
  file: "lib/digest/respond.ts",
  names: ["answerFromLink", "judgeFromLink"],
};

// 認証しなくても害の無いもの（理由を残す）。
const ALLOWED: Record<string, string> = {
  "app/login/actions.ts#logout": "Cookie を消すだけで、データに触らない",
};

const ROOT = process.cwd();
// ルート直下の生成物とドット始まり（.next・.git・別の作業ツリーを置く .claude など）は走査しない。
const SKIP_AT_ROOT = new Set(["build", "coverage", "out"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const skip =
        e.name === "node_modules" ||
        (dir === ROOT && (e.name.startsWith(".") || SKIP_AT_ROOT.has(e.name)));
      return skip ? [] : sourceFiles(p);
    }
    // テストはアプリに載らないので外す（このファイル自身が "use server" の文字列を持つ）。
    return /\.[cm]?[jt]sx?$/.test(e.name) && !/\.test\.[cm]?[jt]sx?$/.test(e.name) ? [p] : [];
  });
}

const lineOf = (n: ts.Node) =>
  n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;

const hasModifier = (s: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((m) => m.kind === kind);

// await・new・タグ付きテンプレートは呼び出し先を確かめられないので、どれも認めない。
function callsOnly(n: ts.Node, ok: (c: ts.CallExpression) => boolean): boolean {
  if (ts.isAwaitExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) return false;
  if (ts.isCallExpression(n) && !ok(n)) return false;
  return !ts.forEachChild(n, (c) => !callsOnly(c, ok) || undefined);
}

const isGetCall = (c: ts.CallExpression) =>
  ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === "get";

// 引数の既定値は本体より先に評価され、冒頭のガードやトークンの検証より前に走る。分割代入も中に既定値や
// 計算されたキーを持てるので、名前だけの引数に限る。
const plainParams = (fn: ts.FunctionLikeDeclaration) =>
  fn.parameters.every((p) => ts.isIdentifier(p.name) && !p.initializer);

function inPrologue(stmt: ts.Statement, statements: readonly ts.Statement[]): boolean {
  for (const s of statements) {
    if (s === stmt) return true;
    if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) return false;
  }
  return false;
}

// ローカル名 → "<import 元>#<export 名>"
function importsOf(sf: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const b = s.importClause?.namedBindings;
    if (s.importClause?.isTypeOnly || !b || !ts.isNamedImports(b)) continue;
    for (const el of b.elements) {
      if (!el.isTypeOnly) {
        out.set(el.name.text, `${s.moduleSpecifier.text}#${(el.propertyName ?? el.name).text}`);
      }
    }
  }
  return out;
}

function callTarget(e: ts.Expression | undefined, imports: Map<string, string>) {
  if (!e || !ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) return null;
  const id = imports.get(e.expression.text);
  return id ? { id, call: e } : null;
}

const GUARD_IDS = new Set(GUARD.names.map((n) => `${GUARD.from}#${n}`));
const LINK_IDS = new Set(LINK.names.map((n) => `${LINK.from}#${n}`));
const CLIENT_ID = "@/lib/supabase/admin#createAdminClient";

// リンク検証の引数はトークンの検証より先に評価され、catch はトークンが無くても走る。await の無い呼び出しでも
// 書き込めるので、置ける呼び出しを書き込まないものに限る。引数は admin クライアントの生成・String・.get と、
// それだけを呼ぶ同じモジュールの helper。catch は console だけ。
function readOnlyHelpers(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const s of sf.statements) {
    if (!ts.isVariableStatement(s) || hasModifier(s, ts.SyntaxKind.ExportKeyword)) continue;
    if (!(s.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const d of s.declarationList.declarations) {
      const f = d.initializer;
      if (!ts.isIdentifier(d.name) || !f || !(ts.isArrowFunction(f) || ts.isFunctionExpression(f))) continue;
      if (!hasModifier(f, ts.SyntaxKind.AsyncKeyword) && callsOnly(f, isGetCall)) out.add(d.name.text);
    }
  }
  return out;
}

function isLinkArgCall(c: ts.CallExpression, imports: Map<string, string>, helpers: Set<string>) {
  if (isGetCall(c)) return true;
  if (!ts.isIdentifier(c.expression)) return false;
  const id = imports.get(c.expression.text);
  if (id) return id === CLIENT_ID && c.arguments.length === 0;
  return helpers.has(c.expression.text) || c.expression.text === "String";
}

const isConsoleCall = (c: ts.CallExpression, imports: Map<string, string>) =>
  ts.isPropertyAccessExpression(c.expression) &&
  ts.isIdentifier(c.expression.expression) &&
  c.expression.expression.text === "console" &&
  !imports.has("console");

// 引数の評価は認証より先に走る。await の無い呼び出しでも書き込めるので、引数を取らないガードに引数を
// 渡す形は認めない。
function isGuard(s: ts.Statement, imports: Map<string, string>): boolean {
  const e = ts.isExpressionStatement(s)
    ? s.expression
    : ts.isVariableStatement(s) && s.declarationList.declarations.length === 1
      ? s.declarationList.declarations[0].initializer
      : undefined;
  if (!e || !ts.isAwaitExpression(e)) return false;
  const t = callTarget(e.expression, imports);
  return !!t && GUARD_IDS.has(t.id) && t.call.arguments.length === 0;
}

function isLinkReturn(s: ts.Statement, imports: Map<string, string>, helpers: Set<string>): boolean {
  if (!ts.isReturnStatement(s) || !s.expression) return false;
  const e = ts.isAwaitExpression(s.expression) ? s.expression.expression : s.expression;
  const t = callTarget(e, imports);
  return (
    !!t &&
    LINK_IDS.has(t.id) &&
    t.call.arguments.every((a) => callsOnly(a, (c) => isLinkArgCall(c, imports, helpers)))
  );
}

function authProblem(
  fn: ts.FunctionDeclaration,
  imports: Map<string, string>,
  helpers: Set<string>,
): string | null {
  if (!plainParams(fn)) {
    return `${lineOf(fn)}: 引数に既定値か分割代入がある（本体より先に評価され、認証の前に走る）`;
  }
  const body = fn.body?.statements ?? [];
  const [first] = body;
  if (first && (isGuard(first, imports) || isLinkReturn(first, imports, helpers))) return null;
  // try で包めるのはリンク検証の結果を返す形だけ。ガードを包むと redirect の throw を catch が飲み、
  // try の後ろが未認証で走る。
  if (
    first &&
    ts.isTryStatement(first) &&
    body.length === 1 &&
    !first.finallyBlock &&
    first.tryBlock.statements.length === 1 &&
    isLinkReturn(first.tryBlock.statements[0], imports, helpers) &&
    (!first.catchClause || callsOnly(first.catchClause, (c) => isConsoleCall(c, imports)))
  ) {
    return null;
  }
  return `${lineOf(fn)}: 冒頭の文が await requireSession() でも、リンク検証の結果を返す return でもない`;
}

function analyze(path: string, src: string) {
  const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];
  let isModule = false;
  let literals = 0;

  const visit = (n: ts.Node): void => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === "use server") {
      literals++;
      const stmt = n.parent;
      const owner = stmt.parent;
      const directive =
        ts.isStringLiteral(n) &&
        ts.isExpressionStatement(stmt) &&
        stmt.expression === n &&
        (ts.isSourceFile(owner) || ts.isBlock(owner)) &&
        inPrologue(stmt, owner.statements);
      if (directive && ts.isSourceFile(owner)) {
        isModule = true;
      } else if (directive && ts.isFunctionLike(owner.parent)) {
        // inline の action は期待の一覧で数えられず見落としやすいので、置き場所を揃える。
        problems.push(`${path}:${lineOf(n)} inline の "use server"（"use server" ファイルの export にする）`);
      } else {
        problems.push(`${path}:${lineOf(n)} directive として読めない位置の "use server"`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (literals === 0 && src.includes("use server")) {
    problems.push(`${path}: "use server" を含むが directive として読めない（コメントなら言い換える）`);
  }

  const functions: { name: string; problem: string | null }[] = [];
  if (isModule) {
    const imports = importsOf(sf);
    const helpers = readOnlyHelpers(sf);
    for (const s of sf.statements) {
      if (ts.isExportDeclaration(s)) {
        // 再 export された関数は本体が別ファイルにあり、ここでは認証を確かめられない。
        if (!s.isTypeOnly) problems.push(`${path}:${lineOf(s)} export { } / export * は使わない`);
      } else if (ts.isExportAssignment(s)) {
        problems.push(`${path}:${lineOf(s)} export default / export = は使わない`);
      } else if (!hasModifier(s, ts.SyntaxKind.ExportKeyword)) {
        continue;
      } else if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) {
        continue;
      } else if (
        ts.isFunctionDeclaration(s) &&
        s.name &&
        !hasModifier(s, ts.SyntaxKind.DefaultKeyword)
      ) {
        // 本体の無い宣言はオーバーロードのシグネチャで、実装側を確かめる。
        if (s.body) functions.push({ name: s.name.text, problem: authProblem(s, imports, helpers) });
      } else {
        problems.push(`${path}:${lineOf(s)} 名前付きの関数宣言以外の export（const の関数など）は置かない`);
      }
    }
  }
  return { path, isModule, problems, functions };
}

// リンク検証の関数も名前では信用せず、DB に触る前にトークンを検証して失敗を返すことを中身で確かめる。
// 引数の既定値と検証の引数もトークンの検証より先に評価されるので、どちらにも呼び出しを置かせない。
function verifiesTokenFirst(src: string, name: string): boolean {
  const sf = ts.createSourceFile(LINK.file, src, ts.ScriptTarget.Latest, true);
  const fn = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) &&
      s.name?.text === name &&
      hasModifier(s, ts.SyntaxKind.ExportKeyword),
  );
  if (!fn || !plainParams(fn)) return false;
  const [first, second] = fn.body?.statements ?? [];

  const decl =
    first && ts.isVariableStatement(first) && first.declarationList.declarations.length === 1
      ? first.declarationList.declarations[0]
      : undefined;
  const init = decl?.initializer;
  const verify =
    init && ts.isAwaitExpression(init) ? callTarget(init.expression, importsOf(sf)) : null;
  if (
    verify?.id !== "./token#verifyDigestToken" ||
    !verify.call.arguments.every((a) => callsOnly(a, () => false)) ||
    !decl ||
    !ts.isIdentifier(decl.name)
  ) {
    return false;
  }

  if (!second || !ts.isIfStatement(second)) return false;
  if (second.expression.getText() !== `!${decl.name.text}.ok`) return false;
  const then = second.thenStatement;
  const head = ts.isBlock(then) ? then.statements[0] : then;
  return !!head && ts.isReturnStatement(head);
}

const analyses = sourceFiles(ROOT).map((p) =>
  analyze(relative(ROOT, p).split(sep).join("/"), readFileSync(p, "utf8")),
);
const modules = analyses.filter((a) => a.isModule);
const actions = modules.flatMap((m) => m.functions.map((f) => ({ ...f, path: m.path })));

describe("Server Action の認証", () => {
  it("Server Action のモジュールが期待の一覧と一致する", () => {
    expect(modules.map((m) => m.path).sort()).toEqual([...EXPECTED_MODULES].sort());
  });

  it("認証を確かめられない形の \"use server\" や export が無い", () => {
    expect(analyses.flatMap((a) => a.problems)).toEqual([]);
  });

  it("ALLOWED は実在する action だけを挙げる", () => {
    const keys = new Set(actions.map((a) => `${a.path}#${a.name}`));
    expect(Object.keys(ALLOWED).filter((k) => !keys.has(k))).toEqual([]);
  });

  it.each(actions)(
    "$path の $name は冒頭で認証するかリンクのトークンを検証する",
    ({ path, name, problem }) => {
      if (ALLOWED[`${path}#${name}`]) return;
      expect(problem).toBeNull();
    },
  );

  it.each(LINK.names)("%s はトークンを検証し、失敗ならその場で返す", (name) => {
    expect(verifiesTokenFirst(readFileSync(join(ROOT, LINK.file), "utf8"), name)).toBe(true);
  });
});

// 検出器そのものの反例と正例。実在のファイルが正しい限り上のテストは緑なので、検出器が落とすべき形を
// 通すようになっても気づけない。合成したソースで確かめる。
const FIXTURE = "app/fixture/actions.ts";
const AUTH_IMPORTS = [
  'import { requireSession } from "@/lib/auth/session";',
  'import { judgeFromLink } from "@/lib/digest/respond";',
  'import { createAdminClient } from "@/lib/supabase/admin";',
].join("\n");
const serverModule = (body: string, imports = AUTH_IMPORTS) => `"use server";\n${imports}\n\n${body}\n`;
const action = (body: string, imports = AUTH_IMPORTS) =>
  serverModule(`export async function f(formData: FormData) {\n${body}\n}`, imports);
const LINK_CALL = 'judgeFromLink(createAdminClient(), { token: String(formData.get("t")) }, {})';
const tryLink = (catchBody: string) =>
  action(`try {\n  return await ${LINK_CALL};\n} catch (e) {\n${catchBody}\n}`);
const withHelper = (helper: string) =>
  serverModule(
    `const field = ${helper};\n\nexport async function f(formData: FormData) {\n` +
      'return await judgeFromLink(createAdminClient(), { token: field(formData, "t") }, {});\n}',
  );
const READ_FIELD = '(fd: FormData, k: string) => {\n  const v = fd.get(k);\n  return typeof v === "string" ? v : "";\n}';

const ACCEPTED_ACTIONS = [
  {
    name: "冒頭で await requireSession() する action",
    src: action('await requireSession();\nawait remove(formData.get("id"));'),
  },
  {
    name: "try でリンク検証の結果を返す action",
    src: tryLink("  console.error(e);\n  return null;"),
  },
  { name: "値を読むだけの helper をリンク検証の引数で呼ぶ action", src: withHelper(READ_FIELD) },
];

const REJECTED_ACTIONS = [
  {
    name: "ガードの前に別の await がある action",
    src: action('await remove(formData.get("id"));\nawait requireSession();'),
  },
  {
    name: "await の無い requireSession() で始まる action",
    src: action('requireSession();\nawait remove(formData.get("id"));'),
  },
  {
    name: "requireSession を try で包む action",
    src: action('try {\n  await requireSession();\n} catch {}\nawait remove(formData.get("id"));'),
  },
  {
    name: "ガードの引数に await がある action",
    src: action('await requireSession(await loadUser(formData.get("id")));'),
  },
  {
    name: "ガードの引数に await の無い呼び出しがある action",
    src: action('await requireSession(void remove(formData.get("id")));'),
  },
  {
    name: "引数の既定値で書き込む action",
    src: serverModule(
      'export async function f(formData: FormData, _ = remove(formData.get("id"))) {\nawait requireSession();\n}',
    ),
  },
  {
    name: "分割代入の既定値で書き込む action",
    src: serverModule('export async function f({ id = remove("x") }: { id?: unknown }) {\nawait requireSession();\n}'),
  },
  {
    name: "import 元の違う requireSession で始まる action",
    src: action(
      'await requireSession();\nawait remove(formData.get("id"));',
      'import { requireSession } from "@/lib/auth/fake";',
    ),
  },
  {
    name: "ローカルの同名の requireSession で始まる action",
    src: serverModule(
      'async function requireSession() {}\n\nexport async function f(formData: FormData) {\n' +
        'await requireSession();\nawait remove(formData.get("id"));\n}',
      "",
    ),
  },
  {
    name: "catch に await がある try の action",
    src: action(`try {\n  return await ${LINK_CALL};\n} catch {\n  await remove("x");\n  return null;\n}`),
  },
  {
    name: "try の後ろに文が続く action",
    src: action(
      `try {\n  return await ${LINK_CALL};\n} catch (e) {\n  console.error(e);\n}\nawait remove(formData.get("id"));`,
    ),
  },
  {
    name: "finally のある try の action",
    src: action(`try {\n  return await ${LINK_CALL};\n} finally {\n  await remove("x");\n}`),
  },
  {
    name: "ガードが 2 文目の action",
    src: action('const id = formData.get("id");\nawait requireSession();\nawait remove(id);'),
  },
  {
    name: "リンク検証の結果を返さずに先へ進む action",
    src: action(`await ${LINK_CALL};\nawait remove(formData.get("id"));`),
  },
  {
    name: "リンク検証の引数に await がある action",
    src: action('return await judgeFromLink(await loadClient(), { token: "t" }, {});'),
  },
  {
    name: "リンク検証の引数に await の無い呼び出しがある action",
    src: action('return await judgeFromLink(createAdminClient(), { token: "t", x: void remove(formData.get("id")) }, {});'),
  },
  {
    name: "書き込む helper をリンク検証の引数で呼ぶ action",
    src: withHelper('(fd: FormData, k: string) => {\n  void remove(fd.get(k));\n  return "";\n}'),
  },
  { name: "catch に await の無い呼び出しがある try の action", src: tryLink('  void remove("x");\n  return null;') },
  {
    name: "リンク検証でない関数の結果を返す action",
    src: action(
      'return await deleteArticle(String(formData.get("id")));',
      'import { deleteArticle } from "@/lib/digest/respond";',
    ),
  },
  {
    name: "requireSession の別名にした getSession で始まる action",
    src: action(
      'await requireSession();\nawait remove(formData.get("id"));',
      'import { getSession as requireSession } from "@/lib/auth/session";',
    ),
  },
];

const REJECTED_MODULES = [
  { name: "export const の関数", src: serverModule("export const f = async () => {\n  await requireSession();\n};") },
  {
    name: "export { }",
    src: serverModule("async function f() {\n  await requireSession();\n}\n\nexport { f };"),
  },
  { name: "export *", src: serverModule('export * from "./other";') },
  {
    name: "export default の関数宣言",
    src: serverModule("export default async function f() {\n  await requireSession();\n}"),
  },
  {
    name: "export default の式",
    src: serverModule("async function f() {\n  await requireSession();\n}\n\nexport default f;"),
  },
  {
    name: '関数内の inline の "use server"',
    src:
      `${AUTH_IMPORTS}\n\nexport default async function Page() {\n` +
      '  async function act() {\n    "use server";\n    await requireSession();\n  }\n  return act;\n}\n',
  },
];

const linkModule = (
  body: string,
  imports = 'import { verifyDigestToken } from "./token";',
  params = "db: Db, p: { token: string }, opts: Opts",
) => `${imports}\n\nexport async function judgeFromLink(${params}) {\n${body}\n}\n`;
const VERIFY = 'const v = await verifyDigestToken(p.token, { ...opts, kind: "judge" });';
const WRITE = 'await db.from("article_feedback").insert({});';

const REJECTED_LINKS = [
  { name: "トークンの検証が 2 文目の関数", src: linkModule(`${WRITE}\n${VERIFY}\nif (!v.ok) return v;`) },
  { name: "検証の後に if (!v.ok) return が無い関数", src: linkModule(`${VERIFY}\n${WRITE}`) },
  { name: "失敗の分岐で返さない関数", src: linkModule(`${VERIFY}\nif (!v.ok) console.error(v);\n${WRITE}`) },
  { name: "成功のときに返し、失敗なら先へ進む関数", src: linkModule(`${VERIFY}\nif (v.ok) return v;\n${WRITE}`) },
  {
    name: "import 元の違う verifyDigestToken の関数",
    src: linkModule(`${VERIFY}\nif (!v.ok) return v;\n${WRITE}`, 'import { verifyDigestToken } from "./fake-token";'),
  },
  {
    name: "引数の既定値で書き込む関数",
    src: linkModule(
      `${VERIFY}\nif (!v.ok) return v;`,
      undefined,
      'db: Db, p: { token: string }, opts: Opts, _ = db.from("article_feedback").insert({})',
    ),
  },
  {
    name: "検証の引数で書き込む関数",
    src: linkModule(
      'const v = await verifyDigestToken(p.token, { ...opts, x: void db.from("article_feedback").insert({}) });\n' +
        "if (!v.ok) return v;",
    ),
  },
  {
    name: "検証と同じ宣言で書き込む関数",
    src: linkModule(
      'const v = await verifyDigestToken(p.token, opts), w = await db.from("article_feedback").insert({});\n' +
        "if (!v.ok) return v;",
    ),
  },
];

describe("認証の検出器", () => {
  it.each(ACCEPTED_ACTIONS)("$name を通す", ({ src }) => {
    expect(analyze(FIXTURE, src)).toMatchObject({
      isModule: true,
      problems: [],
      functions: [{ name: "f", problem: null }],
    });
  });

  it.each(REJECTED_ACTIONS)("$name を落とす", ({ src }) => {
    expect(analyze(FIXTURE, src).functions).toEqual([{ name: "f", problem: expect.any(String) }]);
  });

  it.each(REJECTED_MODULES)("$name を落とす", ({ src }) => {
    expect(analyze(FIXTURE, src).problems).not.toEqual([]);
  });

  it("トークンを検証し、失敗ならその場で返す関数を通す", () => {
    expect(verifiesTokenFirst(linkModule(`${VERIFY}\nif (!v.ok) return v;\n${WRITE}`), "judgeFromLink")).toBe(true);
  });

  it.each(REJECTED_LINKS)("$name を落とす", ({ src }) => {
    expect(verifiesTokenFirst(src, "judgeFromLink")).toBe(false);
  });
});
