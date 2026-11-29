import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const { extractSymbols, buildSymbolIndex, findSimilarModules, codeMap, wordsOf } = await import("../dist/symbols.js");

function shopRepo() {
  const root = mkdtempSync(join(tmpdir(), "amem-guard-"));
  const put = (rel, text) => {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put("src/billing/PaymentService.ts", "export class PaymentService {}\nexport function refundPayment() {}\nexport const STRIPE_API = 1;\n");
  put("src/api/orders.ts", "export function createOrder() {}\n");
  put("src/api/users.ts", "export function listUsers() {}\n");
  put("src/billing/PaymentService.test.ts", "export function testOnly() {}\n");
  put("node_modules/x/index.js", "export function vendored() {}\n");
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["add", "-A"], { cwd: root });
  return root;
}

function hook(root, home, payload, extraEnv = {}) {
  const env = { ...process.env, AMEM_HOME: home, CLAUDE_PROJECT_DIR: root, ...extraEnv };
  delete env.CURSOR_PROJECT_DIR;
  const r = spawnSync(process.execPath, [CLI, "hook"], { input: JSON.stringify(payload), env, encoding: "utf8" });
  return JSON.parse(r.stdout || "{}");
}

const write = (root, rel, content = "", session = "s1") => ({
  hook_event_name: "PreToolUse",
  session_id: session,
  cwd: root,
  tool_name: "Write",
  tool_input: { file_path: join(root, rel), content },
});

test("extractSymbols reads exports across languages", () => {
  assert.deepEqual(
    extractSymbols("a.ts", "export class A {}\nexport async function b() {}\nexport { c, d as e }\nconst hidden = 1;\n").sort(),
    ["A", "b", "c", "e"],
  );
  assert.deepEqual(extractSymbols("a.py", "def run():\n  pass\nclass Thing:\n  pass\ndef _private():\n  pass\n").sort(), ["Thing", "run"]);
  assert.deepEqual(extractSymbols("a.go", "func Public() {}\nfunc private() {}\ntype Store struct{}\n").sort(), ["Public", "Store"]);
  assert.deepEqual(wordsOf("src/billing/PaymentService.ts"), ["billing", "payment", "service"]);
});

test("symbol index skips tests and vendored code", () => {
  const root = shopRepo();
  const paths = buildSymbolIndex(root).files.map((f) => f.path).sort();
  assert.deepEqual(paths, ["src/api/orders.ts", "src/api/users.ts", "src/billing/PaymentService.ts"]);
});

test("findSimilarModules finds the existing module and ignores unrelated or weak matches", () => {
  const index = buildSymbolIndex(shopRepo());
  assert.equal(findSimilarModules(index, "src/payments/stripePayment.ts")[0]?.path, "src/billing/PaymentService.ts");
  assert.equal(findSimilarModules(index, "src/billing/refunds.ts", "export function refundPayment() {}")[0]?.path, "src/billing/PaymentService.ts");
  assert.deepEqual(findSimilarModules(index, "src/search/indexer.ts", "export class StripePaymentClient {}"), [], "content alone is not enough");
  assert.deepEqual(findSimilarModules(index, "src/api/products.ts"), [], "one generic shared word is not a duplicate");
  assert.deepEqual(findSimilarModules(index, "docs/payment.md"), [], "only source files");
  assert.deepEqual(findSimilarModules(index, "src/billing/PaymentService.test.ts"), [], "tests are free to add");
});

test("nudge: the first write of a likely duplicate is turned away, a retry goes through", () => {
  const root = shopRepo();
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  const first = hook(root, home, write(root, "src/payments/stripePayment.ts"));
  assert.equal(first.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /src\/billing\/PaymentService\.ts/);
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /write it again/);
  const retry = hook(root, home, write(root, "src/payments/stripePayment.ts"));
  assert.equal(retry.hookSpecificOutput, undefined, "second attempt is allowed");
  const otherSession = hook(root, home, write(root, "src/payments/stripePayment.ts", "", "s2"));
  assert.equal(otherSession.hookSpecificOutput?.permissionDecision, "deny", "a new session asks again");
  assert.equal(hook(root, home, write(root, "src/api/orders.ts")).hookSpecificOutput, undefined, "existing files are edits");
  assert.equal(hook(root, home, write(root, "src/search/indexer.ts")).hookSpecificOutput, undefined, "nothing similar");
  assert.equal(hook(root, home, { ...write(root, "src/payments/x.ts"), tool_name: "Edit" }).hookSpecificOutput, undefined);
});

test("warn mode adds context without stopping the write; off does nothing", () => {
  const root = shopRepo();
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  writeFileSync(join(home, "policy.toml"), 'new_file_guard = "warn"\n');
  const warn = hook(root, home, write(root, "src/payments/stripePayment.ts"));
  assert.equal(warn.hookSpecificOutput?.permissionDecision, undefined);
  assert.match(warn.hookSpecificOutput?.additionalContext ?? "", /PaymentService/);
  writeFileSync(join(home, "policy.toml"), 'new_file_guard = "off"\n');
  assert.equal(hook(root, home, write(root, "src/payments/stripePayment.ts")).hookSpecificOutput, undefined);
  writeFileSync(join(home, "policy.toml"), 'new_file_guard = "loud"\n');
  assert.equal(hook(root, home, write(root, "src/payments/stripePayment.ts")).hookSpecificOutput?.permissionDecision, "deny", "a bad value keeps the default");
});

test("only Claude Code's Write is guarded", () => {
  const root = shopRepo();
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  const grok = hook(root, home, write(root, "src/payments/stripePayment.ts"), { GROK_HOOK_EVENT: "PreToolUse" });
  assert.equal(grok.hookSpecificOutput, undefined);
});

test("codeMap lists the main areas with their exported names", () => {
  const lines = codeMap(buildSymbolIndex(shopRepo()));
  const billing = lines.find((l) => l.dir === "src/billing");
  assert.ok(billing);
  assert.deepEqual(billing.symbols, ["PaymentService", "STRIPE_API"]);
  assert.equal(lines.find((l) => l.dir === "src/api")?.files, 2);
});

test("installing for Claude Code registers the guard on Write", () => {
  const claudeHome = mkdtempSync(join(tmpdir(), "amem-claude-"));
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  const env = { ...process.env, AMEM_HOME: home, CLAUDE_HOME: claudeHome, HOME: mkdtempSync(join(tmpdir(), "amem-userhome-")) };
  spawnSync(process.execPath, [CLI, "init", "--platform", "claude"], { cwd: shopRepo(), env, encoding: "utf8" });
  const settings = JSON.parse(readFileSync(join(claudeHome, "settings.json"), "utf8"));
  const pre = settings.hooks.PreToolUse;
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, "Write|ExitPlanMode|TodoWrite");
  assert.match(pre[0].hooks[0].command, /amem.* hook$/);
});

const { extractPlannedPaths, declareNewFiles, declaredFiles } = await import("../dist/new-file-guard.js");

test("extractPlannedPaths finds source files with a folder in plan text", () => {
  const plan = "## Plan\n1. Add `src/payments/stripeWebhook.ts` for the webhook.\n2. Update src/billing/PaymentService.ts\n- tests in test/stripe.test.ts\n- see docs/README.md, and ./lib/util/x.py.\nNot a path: v1.2.ts or package.json";
  assert.deepEqual(extractPlannedPaths(plan).sort(), [
    "lib/util/x.py",
    "src/billing/PaymentService.ts",
    "src/payments/stripeWebhook.ts",
    "test/stripe.test.ts",
  ]);
});

test("files named in a plan or todo list are let through; others are still checked", () => {
  const root = shopRepo();
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  const plan = hook(root, home, {
    hook_event_name: "PreToolUse",
    session_id: "p1",
    cwd: root,
    tool_name: "ExitPlanMode",
    tool_input: { plan: "1. Create `src/payments/stripeWebhook.ts` and wire it to PaymentService." },
  });
  assert.equal(plan.hookSpecificOutput, undefined, "plan capture never blocks");
  assert.equal(hook(root, home, write(root, "src/payments/stripeWebhook.ts", "", "p1")).hookSpecificOutput, undefined, "planned file goes through");
  assert.equal(hook(root, home, write(root, "src/payments/stripeWebhook.ts", "", "other")).hookSpecificOutput, undefined, "planned files hold across sessions");
  assert.equal(hook(root, home, write(root, "src/payments/stripePayment.ts", "", "p1")).hookSpecificOutput?.permissionDecision, "deny", "unplanned look-alike is still checked");

  hook(root, home, {
    hook_event_name: "PreToolUse",
    session_id: "p1",
    cwd: root,
    tool_name: "TodoWrite",
    tool_input: { todos: [{ content: "Add src/billing/refundQueue.ts", status: "pending" }] },
  });
  assert.equal(hook(root, home, write(root, "src/billing/refundQueue.ts", "", "p1")).hookSpecificOutput, undefined, "todo-listed file goes through");
});

test("declareNewFiles keeps new files in the repo and skips the rest; the API route uses it", async () => {
  const root = shopRepo();
  const home = mkdtempSync(join(tmpdir(), "amem-home-"));
  const prev = process.env.AMEM_HOME;
  process.env.AMEM_HOME = home;
  try {
    const r = declareNewFiles(root, ["src/payments/new.ts", "./src/api/orders.ts", "../elsewhere/x.ts", join(root, "src/payments/abs.ts")]);
    assert.deepEqual(r.declared.sort(), ["src/payments/abs.ts", "src/payments/new.ts"]);
    assert.deepEqual(r.skipped.map((s) => s.reason).sort(), ["already exists", "outside this repository"]);
    assert.deepEqual(declaredFiles(root), ["src/payments/abs.ts", "src/payments/new.ts"]);

    const { detectRepoIdentity } = await import("../dist/repo-identity.js");
    const { upsertRepo } = await import("../dist/db.js");
    const { handleApi } = await import("../dist/api/routes.js");
    upsertRepo(detectRepoIdentity(root), "claude");
    const res = handleApi({ method: "POST", pathname: "/api/declare-files", searchParams: new URLSearchParams(), body: { paths: ["src/search/index.ts"] }, cwd: root });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.declared, ["src/search/index.ts"]);
    assert.ok(res.body.planned.includes("src/payments/new.ts"));
    const bad = handleApi({ method: "POST", pathname: "/api/declare-files", searchParams: new URLSearchParams(), body: {}, cwd: root });
    assert.equal(bad.status, 400);
  } finally {
    if (prev === undefined) delete process.env.AMEM_HOME;
    else process.env.AMEM_HOME = prev;
  }
});
