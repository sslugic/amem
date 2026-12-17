#!/usr/bin/env node
import { disableRerank, enableRerank, RERANK_MODEL, RERANK_REVISION, rerankStatus } from "./rerank.js";
import { installIssues } from "./install-check.js";
import { applyDedupe, autoFixInstalls, planDedupe } from "./install-dedupe.js";
import { isLoopback, startTeamServer } from "./team/server.js";
import { startTeamAutoSync } from "./team/ui-api.js";
import { joinTeam, leaveTeam, loadTeamConfig, shareClaims, syncTeam, teamApi, teamStatus } from "./team/client.js";
import type { Member, TeamFact } from "./team/store.js";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { amemOff, amemOn, toggleState } from "./toggle.js";
import { buildBootstrap, renderRecallMarkdown, resolveScope as resolveMemoryScope, searchMemory, type RecallType } from "./recall.js";
import { exportBlock, exportSkills, importIntoRepo, parseImportFile, renderExportMarkdown } from "./import-export.js";
import { dirname, join, resolve } from "node:path";
import { buildAttestReport, formatAttestHuman, readVersion } from "./attest.js";
import { handleApi, logContextUsage } from "./api/routes.js";
import { cliAction, recordActivity } from "./activity-log.js";
import {
  closeDb,
  getRepoByCwd,
  getSetupState,
  getRepoByName,
  renameWorkspace,
  listClaims,
  listComponents,
  listFlows,
  listRepos,
  listTasks,
  listTasksAll,
  insertTask,
  updateTask,
  completeTask,
  deleteTask,
  findTaskAnyRepo,
  normalizeTaskStatus,
  requireRepo,
  setReportedOnLatest,
  setReportedTokensSaved,
  touchSession,
  upsertRepo,
  upsertSetupState,
  wipeAllRepos,
  wipeRepo,
  openDb,
} from "./db.js";
import { handleHookPayload } from "./hook.js";
import { installClaude, claudeInstallHealth } from "./install/claude.js";
import { installCursor, cursorInstallHealth } from "./install/cursor.js";
import { installHost } from "./install/hosts.js";
import { AGENT_INSTALL_IDS, installAgent } from "./install/agents.js";
import { seedRepoIfEmpty } from "./repo-seed.js";
import { planUninstall } from "./uninstall.js";
import { ensureStableCli, type McpRegistration } from "./install/mcp-register.js";
import {
  allInstructionTargets,
  applyInstructions,
  instructionTargets,
  missingInstructions,
} from "./instructions.js";
import { amemHome, dbPath, tryEnsureDir } from "./paths.js";
import {
  assertExportAllowed,
  assertPlatformAllowed,
  assertRemoteAllowed,
  assertUiAllowed,
  loadPolicy,
  userTelemetryChoice,
} from "./policy.js";
import {
  applyProposal,
  diffProposal,
  exportRepoMemory,
  formatProposalDiff,
  loadProposalFile,
  validateProposal,
} from "./proposal.js";
import {
  detectRepoIdentity,
  parseWorkspaceSlug,
  unbindableRootReason,
  workspaceIdentity,
} from "./repo-identity.js";
import { openActivityPanel, runDesktopApp } from "./app-shell.js";
import {
  startUiServer,
  buildUiLandingUrl,
  openUiInBrowser,
  isAddrInUse,
  probeUiHealth,
} from "./ui/server.js";
import { createInterface } from "node:readline/promises";
import {
  featureForCommand,
  installPingAllowed,
  installPingDone,
  noteInstall,
  noteUsage,
  setTelemetryEnabled,
  telemetryBlockedReason,
  telemetryStatus,
  TELEMETRY_NOTICE,
} from "./telemetry.js";
import { installLoginService, isServiceInstalled, isServiceSupported, uninstallLoginService } from "./service.js";
import { mcpClientConfig, runMcpServer } from "./mcp.js";
import { provisionWorkspace } from "./workspace-setup.js";
import { attestUsage, recomputeUsageEstimates } from "./usage-attest.js";
import {
  HOST_INSTALL_IDS,
  KNOWN_PLATFORMS,
  PLATFORM_ALIASES,
  PLATFORM_GROUPS,
  platformLabel,
  resolvePlatformId,
  usesGenericMcp,
} from "./platforms.js";
import { ensurePersonalWorkspace, PERSONAL_SLUG } from "./personal.js";
import {
  createBackupWithRetention,
  encryptedDbPath,
  isDbEncryptedAtRest,
  lockDatabase,
  resolvePassphrase,
  restoreBackup,
  unlockDatabase,
} from "./crypto.js";
import {
  installBackupSchedule,
  isBackupScheduleInstalled,
  uninstallBackupSchedule,
  writeBackupHelperScript,
  backupSchedulePath,
} from "./backup-schedule.js";
import { rememberContract } from "./remember-contract.js";
import { vaultStatus } from "./vault.js";
import {
  applyLicenseFile,
  clearLicense,
  generateLicenseKeys,
  licenseStatus,
  signLicense,
} from "./license.js";
import {
  embedIndexIssues,
  embedStatus,
  reindexAllEmbeds,
  setEmbedBackend,
} from "./embed.js";
import {
  acceptSafeCleanups,
  decayStaleClaims,
  hygieneReport,
  mergeDuplicate,
  purgeNonFactClaims,
  findCorpusIssues,
  PURGE_SAFETY_FRACTION,
  runScheduledHygiene,
} from "./hygiene.js";
import {
  hygieneSchedulePath,
  installHygieneSchedule,
  isHygieneScheduleInstalled,
  uninstallHygieneSchedule,
  writeHygieneHelperScript,
} from "./hygiene-schedule.js";
import { syncPinnedRules } from "./rules-sync.js";
import { listSkillDrafts } from "./db.js";
import {
  deleteSkill,
  findSkillOnDisk,
  importSkillFromPath,
  isValidSkillName,
  listIndexedSkills,
  readSkillBody,
  renderSkillMarkdown,
  skillsDir,
  slugifySkillName,
  syncSkillIndex,
  writeSkill,
} from "./skills.js";
import { buildSbom, writeItPack } from "./it-pack.js";

function printMcp(mcp: McpRegistration | undefined): void {
  if (!mcp) return;
  if (mcp.status === "skipped") console.log(`  MCP: not registered. ${mcp.note ?? ""}`);
  else if (mcp.status !== "unchanged") console.log(`  MCP server amem ${mcp.status}: ${mcp.path} (restart the client to load amem_* tools)`);
}

function usage(): never {
  console.log(`amem — agent memory, anchored to your code

Usage:
  amem setup [--personal] [--platform <host>]
  amem init --platform <client>          # amem platforms lists every id
  amem init --workspace <name> [--path <dir>] [--platform …]
  amem init --personal
  amem rename "<display name>" --workspace <slug>
  amem status [--workspace <name>]
  amem doctor [--fix] [--attest] [--json]
  amem uninstall [--yes] [--purge]        # dry run unless --yes; --purge also deletes memory
  amem context "<query>" [--workspace <name>] [--platform cursor|claude|luna] [--max-tokens N]
  amem remember "<text>" [--workspace <name>] [--kind session] [--anchor <path>] [--supersedes <id,id>] [--ttl-days N | --expires-at <iso>]
  amem supersede <claimId...> [--by <newerClaimId>] [--workspace <name>]
  amem recipe [--json]
  amem platforms [--json]
  amem task [list] [--status <backlog|next|doing|blocked|done>] [--include-done] [--all] [--json]
  amem task add <title> [--body <notes>] [--status <status>] [--anchor <file>]
  amem task update <id> [--title <title>] [--body <notes>] [--status <status>]
  amem task complete <id>
  amem task delete <id>
  amem propose validate <file.json>
  amem propose diff <file.json>
  amem propose apply <file.json>
  amem export [--out <file>] [--format json|md] [--all] [--scope global|project:<path>]
  amem off [--platform claude] [--status]  # take amem out of Claude Code completely (hooks, MCP, skills, plugin); reversible
  amem on [--platform claude]              # put back exactly what amem off removed
  amem import <file|dir> [--scope global|project|project:<path>] [--workspace <name>] [--dry-run] [--json]
  amem search "<query>" [--types claim,skill,task] [--scope <scope>] [--status <s>] [--tags a,b] [--max-tokens N] [--json]
  amem bootstrap [--scope <scope>] [--files a,b] [--max-tokens 350] [--json]
  amem wipe --yes
  amem wipe --all --yes
  amem lock --passphrase <secret>
  amem unlock --passphrase <secret>
  amem backup [--out <dir>] [--passphrase <secret>] [--label <name>]
  amem backup schedule [--out <dir>] [--hour <0-23>]
  amem backup unschedule
  amem restore --file <backup.db|backup.db.enc> [--passphrase <secret>]
  amem hygiene [--days 90] [--decay] [--accept-safe] [--merge <keepId> <dropId>]
  amem hygiene --purge-nonfacts [--all] [--apply]   # default is a dry run
  amem hygiene --scheduled
  amem hygiene schedule [--hour <0-23>]
  amem hygiene unschedule
  amem instructions [--all] [--platform <id>] [--check]
  amem rules sync
  amem skills list|show <name>|new <name> [--desc <text>]|rm <name>|sync|import <path>
  amem skills drafts|approve <id>|dismiss <id>
  amem team serve --data <dir> [--host 0.0.0.0] [--port 7850] [--name <team>] [--tls-cert <pem> --tls-key <pem>] [--auto-approve]
  amem team join <server-url> <invite> [--name <you>]
  amem team status | sync | leave
  amem team share <claimId...> [--workspace <name>]
  amem team review [approve|reject <factId>]   # admins
  amem team retire <factId>
  amem team invite [--admin] [--hours 72] | members | remove <memberId>   # admins
  amem it-pack [--out <dir>]
  amem doctor [--attest] [--sbom] [--json]
  amem session touch --platform cursor|claude [--session-id <id>]
  amem hook
  amem usage report --saved <n> [--platform cursor|claude] [--event-id <id>]
  amem usage compare [--days 30] [--json] | amem usage attest [--opened <a,b>] [--unanswered] [--event-id <id>]
  amem usage recompute [--apply] [--scope current|all]
  amem usage export [--format json|md|pdf] [--days 30] [--scope current|all] [--out <file>]
  amem ui [--port 7843] [--no-open]
  amem ui --panel                        # live Activity view as a small side panel
  amem app [--port 7843] [--panel]       # --panel: always-on-top Activity window
  amem service install|uninstall|status
  amem mcp [--print-config] [--workspace <name>]
  amem license status|apply|clear|issue|keys
  amem embed status|use hash|use ngram|use external|reindex
  amem telemetry [status|on|off]          # opt-in anonymous usage ping (off by default)
  amem rerank [status|enable|disable]     # optional local reranker model (downloads ~25 MB + runtime)

Install:
  npx @iamem/amem setup
  npm i -g @iamem/amem && amem setup
  # or from a clone: npm install && npm link && amem setup

Privacy:
  All memory stays in ${amemHome()} on this machine.
  Nothing is uploaded or written into the product git history.
  Nothing is sent over the network unless you opt in to an anonymous usage ping
  (version, OS, features used; never memory): amem telemetry on.

Enterprise:
  Policy file: /etc/amem/policy.toml (system) or ~/.amem/policy.toml (user)
  Override: AMEM_POLICY_PATH=/path/to/policy.toml
  Attest: amem doctor --attest
`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        flags.set(key, true);
      } else {
        flags.set(key, next);
        i += 1;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function flagString(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

/** --platform, folded to a canonical id so "claude-code" == "claude". */
function platformFlag(flags: Map<string, string | boolean>): string | undefined {
  const raw = flagString(flags, "platform");
  return raw ? resolvePlatformId(raw) : undefined;
}

function resolveBinding(flags: Map<string, string | boolean>) {
  const workspace = flagString(flags, "workspace") || process.env.AMEM_WORKSPACE;
  if (workspace) {
    const repo = getRepoByName(workspace);
    if (!repo) {
      throw new Error(`No workspace "${workspace}". Run: amem init --workspace ${workspace}`);
    }
    return repo;
  }
  return requireRepo();
}

/** A file, or the rules files a project directory usually has. */
function importCandidates(path: string): string[] {
  if (!existsSync(path)) throw new Error(`Not found: ${path}`);
  if (!statSync(path).isDirectory()) return [path];
  const out = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules", ".windsurfrules"]
    .map((f) => join(path, f))
    .filter((f) => existsSync(f));
  const rulesDir = join(path, ".cursor", "rules");
  if (existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir)) if (/\.(mdc|md)$/.test(f) && !f.startsWith("amem-")) out.push(join(rulesDir, f));
  }
  return out;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Setup asks once whether to share the anonymous usage ping; no answer means no.
 * Not asked without a terminal, or once the user has chosen either way.
 */
async function askTelemetryOnce(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || userTelemetryChoice() !== null) return;
  if (telemetryBlockedReason()) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      "Share an anonymous daily usage ping (version, OS, which features ran; never memory)? [y/N] ",
    );
    const yes = /^y(es)?$/i.test(answer.trim());
    setTelemetryEnabled(yes);
    console.log(yes ? "Usage ping on. Turn it off any time: amem telemetry off" : "Usage ping stays off. Turn it on any time: amem telemetry on");
  } finally {
    rl.close();
  }
}

/**
 * CLI commands throw for usage and validation problems (unknown workspace, bad flags),
 * which are refusals, not failures. Only a broken store counts as an error.
 */
function isStoreFailure(err: unknown): boolean {
  const e = err as { name?: string; code?: unknown; message?: string } | null;
  if (!e) return false;
  if (e.name === "SqliteError" || (typeof e.code === "string" && e.code.startsWith("SQLITE"))) return true;
  return /database is (encrypted|locked)|disk I\/O|EACCES|ENOSPC/i.test(e.message ?? "");
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv);
  const cmd = positional[0];
  if (!cmd) {
    console.log("amem — agent memory, anchored to your code\n");
    console.log("Quick start:  amem setup");
    console.log("Help:         amem help\n");
    console.log(`Home: ${amemHome()}`);
    process.exit(0);
  }

  const feature = featureForCommand(cmd);
  if (feature && !(cmd === "mcp" && flags.get("print-config"))) {
    noteInstall(feature);
    noteUsage(feature);
  }

  const activity = cliAction(positional);
  const started = Date.now();
  let outBytes = 0;
  let failed: "rejected" | "error" | null = null;
  if (activity) {
    // Count what the command printed, not what it said: the log keeps sizes only.
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (typeof chunk === "string") outBytes += Buffer.byteLength(chunk, "utf8");
      else if (chunk instanceof Uint8Array) outBytes += chunk.byteLength;
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
  }

  try {
    switch (cmd) {
      case "setup": {
        const stableNote = ensureStableCli(readVersion());
        if (stableNote) console.log(stableNote);
        const personal = Boolean(flags.get("personal")) || !platformFlag(flags);
        if (personal || flags.get("personal")) {
          const repo = ensurePersonalWorkspace(platformFlag(flags) ?? "app");
          console.log(`Personal prefs workspace ready: ${repo.repo_name} (${repo.id})`);
          console.log(`  remember: amem remember "I prefer …" --workspace ${PERSONAL_SLUG}`);
        }
        const platform = platformFlag(flags);
        if (platform && HOST_INSTALL_IDS.has(platform)) {
          const result = installHost(platform, {
            repoRoot: process.cwd(),
            workspace: PERSONAL_SLUG,
          });
          console.log(`Installed host hints for ${result.host}:`);
          for (const p of result.paths) console.log(`  ${p}`);
          for (const n of result.notes) console.log(`  note: ${n}`);
        } else if (platform === "cursor") {
          const identity = detectRepoIdentity();
          const info = installCursor(identity.rootPath);
          console.log(`Cursor install under ${identity.rootPath}`);
          for (const s of info.skills) console.log(`  skill: ${s}`);
          printMcp(info.mcp);
        } else if (platform === "claude") {
          const info = installClaude(detectRepoIdentity().rootPath);
          console.log(
            info.skippedOff
              ? "amem is off for Claude Code (amem off), so nothing was installed. Run `amem on` to turn it back on."
              : "Claude Code hooks/skills installed",
          );
          for (const s of info.skills) console.log(`  skill: ${s}`);
          printMcp(info.mcp);
        } else if (platform && AGENT_INSTALL_IDS.has(platform)) {
          const info = installAgent(platform);
          console.log(`${platformLabel(platform)} MCP configured`);
          printMcp(info.mcp);
          for (const n of info.notes) console.log(`  note: ${n}`);
        }
        // Wire the host up AND tell it how to use amem. An MCP endpoint on its
        // own teaches a client nothing about the task board or memory.
        if (platform) {
          try {
            const root = detectRepoIdentity().rootPath;
            if (!unbindableRootReason(root)) {
              for (const written of applyInstructions(root, instructionTargets([platform]))) {
                if (written.status !== "unchanged") {
                  console.log(`Instructions: ${written.path} (${written.status})`);
                }
              }
            }
          } catch {
            // setup should not fail over guidance files
          }
        }
        await askTelemetryOnce();
        console.log(`Memory DB: ${dbPath()}`);
        console.log("Next: amem ui   or   amem context \"What should I know?\"");
        console.log("Teach every other client too: amem instructions --all");
        console.log("Host recipe (any MCP client): amem recipe");
        console.log("Install: npx @iamem/amem setup  (or npm i -g @iamem/amem)");
        console.log("Finding it useful? Star https://github.com/sslugic/amem · Bugs and ideas: https://github.com/sslugic/amem/issues");
        break;
      }
      case "init": {
        if (flags.get("personal")) {
          const repo = ensurePersonalWorkspace(platformFlag(flags) ?? "app");
          upsertSetupState(repo.id, [repo.platform ?? "app"], true);
          console.log(`Personal prefs workspace ${repo.repo_name} (${repo.id})`);
          console.log(`Memory DB: ${dbPath()}`);
          console.log(`Root: ${repo.root_path}`);
          console.log(`Use: amem remember "…" --workspace ${PERSONAL_SLUG}`);
          break;
        }
        const workspace = flagString(flags, "workspace");
        if (workspace) {
          const platform = platformFlag(flags) ?? "app";
          const slugPath = join(amemHome(), "workspaces", workspace.toLowerCase());
          const root = resolve(flagString(flags, "path") ?? slugPath);
          tryEnsureDir(root);
          const identity = workspaceIdentity(workspace, root);
          const repo = upsertRepo(identity, platform);
          upsertSetupState(repo.id, [platform], true);
          if (platform === "cursor") installCursor(identity.rootPath);
          else if (platform === "claude") installClaude(identity.rootPath);
          else if (HOST_INSTALL_IDS.has(platform)) {
            installHost(platform, { repoRoot: identity.rootPath, workspace });
          }
          const ready = provisionWorkspace(repo, platform);
          console.log(`Workspace ${repo.repo_name} (${repo.id})`);
          console.log(`Memory DB: ${dbPath()}`);
          console.log(`Root: ${repo.root_path}`);
          console.log(`Platform: ${platform}`);
          for (const line of ready.checks) console.log(`Ready: ${line}`);
          break;
        }
        const platform = platformFlag(flags);
        if (!platform) {
          throw new Error(
            "amem init requires --platform <client>, --workspace <name>, or --personal. " +
              "See the full client list with: amem platforms",
          );
        }
        const policy = loadPolicy().policy;
        assertPlatformAllowed(platform, policy);

        // Claude Desktop, Windsurf, Continue and Zed read a single machine-wide
        // MCP config. There is nothing repo-specific to bind, and binding the
        // cwd here is exactly how running this from a home directory
        // registered the whole home as a repo.
        if (HOST_INSTALL_IDS.has(platform) && platform !== "aider") {
          const hostInfo = installHost(platform, { workspace: PERSONAL_SLUG });
          console.log(`Configured ${hostInfo.host} (machine-wide, no repo binding)`);
          for (const cfgPath of hostInfo.paths) console.log(`Config: ${cfgPath}`);
          for (const note of hostInfo.notes) console.log(`Note: ${note}`);
          break;
        }

        const identity = detectRepoIdentity();
        const unbindable = unbindableRootReason(identity.rootPath);
        if (unbindable) {
          throw new Error(
            `Refusing to bind ${unbindable} (${identity.rootPath}) as a repo. ` +
              "cd into a project first, or use: amem init --workspace <name>",
          );
        }
        assertRemoteAllowed(identity.remoteUrl, policy);
        const repo = upsertRepo(identity, platform);
        let installInfo: { skills?: string[]; rulePath?: string; hooksPath?: string; settingsPath?: string; paths?: string[]; notes?: string[]; host?: string } = { skills: [] };
        if (platform === "cursor") {
          installInfo = installCursor(identity.rootPath);
        } else if (platform === "claude") {
          installInfo = installClaude(identity.rootPath);
        } else if (HOST_INSTALL_IDS.has(platform)) {
          installInfo = installHost(platform, {
            repoRoot: identity.rootPath,
            workspace: identity.repoName,
          });
        } else if (AGENT_INSTALL_IDS.has(platform)) {
          installInfo = installAgent(platform);
        } else if (usesGenericMcp(platform)) {
          // No local installer for this client — bind the repo anyway and hand
          // over the MCP endpoint it can be pointed at.
          const cfg = mcpClientConfig(identity.repoName);
          installInfo = {
            notes: [
              `${platformLabel(platform)} has no local installer — add amem as an MCP server: ${cfg.http.url}`,
              "Full config for any MCP client: amem recipe",
            ],
          };
        } else {
          throw new Error(
            `Unknown platform "${platform}". Run: amem platforms`,
          );
        }
        upsertSetupState(repo.id, [platform], true);
        const seeded = seedRepoIfEmpty(repo);
        if (seeded > 0) console.log(`Seeded ${seeded} facts from the repo's manifests (build, test, CI)`);
        // Teach the host how to use amem. Cursor's rule is written by its own
        // installer (it has collision handling for a hand-written rule file).
        if (platform !== "cursor") {
          for (const written of applyInstructions(
            identity.rootPath,
            instructionTargets([platform]),
          )) {
            if (written.status !== "unchanged") {
              console.log(`Instructions: ${written.path} (${written.status})`);
            }
          }
        }
        console.log(`Bound repo ${repo.repo_name} (${repo.repo_key})`);
        console.log(`Memory DB: ${dbPath()}`);
        console.log(`Platform: ${platform}`);
        if ("rulePath" in installInfo && installInfo.rulePath) {
          console.log(`Cursor rule: ${installInfo.rulePath}`);
        }
        if ("hooksPath" in installInfo && installInfo.hooksPath) {
          console.log(`Cursor hooks: ${installInfo.hooksPath}`);
        }
        if ("settingsPath" in installInfo && installInfo.settingsPath) {
          console.log(`Claude settings: ${installInfo.settingsPath}`);
        }
        if ("mcp" in installInfo) printMcp(installInfo.mcp as McpRegistration | undefined);
        if (installInfo.skills) {
          for (const s of installInfo.skills) console.log(`Skill: ${s}`);
        }
        if (installInfo.paths) {
          for (const p of installInfo.paths) console.log(`Config: ${p}`);
        }
        if (installInfo.notes) {
          for (const n of installInfo.notes) console.log(`Note: ${n}`);
        }
        console.log('Next: amem ui   or   amem context "What should I know?"');
        break;
      }
      case "instructions": {
        const all = Boolean(flags.get("all"));
        const check = Boolean(flags.get("check"));
        const one = platformFlag(flags);
        const identity = detectRepoIdentity();
        const unbindable = unbindableRootReason(identity.rootPath);
        if (unbindable) {
          throw new Error(
            `Refusing to write instructions into ${unbindable} (${identity.rootPath}). ` +
              "cd into a project first.",
          );
        }

        let targets;
        if (all) {
          targets = allInstructionTargets();
        } else if (one) {
          targets = instructionTargets([one]);
        } else {
          // Default to whatever this repo is actually bound to.
          const bound = getRepoByCwd();
          const state = bound ? getSetupState(bound.id) : null;
          let platforms: string[] = [];
          try {
            platforms = state ? (JSON.parse(state.platforms) as string[]) : [];
          } catch {
            platforms = [];
          }
          // Fall back to the platform recorded on the repo row itself.
          if (!platforms.length && bound?.platform) platforms = [bound.platform];
          if (!platforms.length) {
            throw new Error(
              "No platform bound here. Use --platform <id>, or --all for every supported client.",
            );
          }
          targets = instructionTargets(platforms);
        }

        const results = applyInstructions(identity.rootPath, targets, { dryRun: check });
        const changed = results.filter((r) => r.status !== "unchanged");
        console.log(
          `${check ? "Checked" : "Applied"} amem instructions in ${identity.rootPath}`,
        );
        for (const r of results) {
          const hosts = r.platforms.map((id) => platformLabel(id)).join(", ");
          console.log(`  ${r.status.padEnd(11)} ${r.path}  — ${hosts}`);
        }
        if (check && changed.length) {
          console.log(`${changed.length} file(s) missing or out of date. Run: amem instructions`);
          process.exitCode = 1;
        } else if (!changed.length) {
          console.log("All instruction files are current.");
        }
        break;
      }
      case "status": {
        const workspaceFlag = flagString(flags, "workspace") || process.env.AMEM_WORKSPACE;
        const identity = workspaceFlag
          ? (() => {
              const bound = getRepoByName(workspaceFlag);
              if (!bound) throw new Error(`No workspace "${workspaceFlag}"`);
              return { rootPath: bound.root_path, repoKey: bound.repo_key, remoteUrl: bound.remote_url, repoName: bound.repo_name };
            })()
          : detectRepoIdentity();
        const repo = workspaceFlag ? getRepoByName(workspaceFlag) : getRepoByCwd();
        const policy = loadPolicy().policy;
        console.log(`cwd root: ${identity.rootPath}`);
        console.log(`repo key: ${identity.repoKey}`);
        console.log(`remote:   ${identity.remoteUrl ?? "(none)"}`);
        console.log(`amem home:${amemHome()}`);
        console.log(`db:       ${dbPath()}`);
        console.log(`encrypted:${isDbEncryptedAtRest() ? `yes (${encryptedDbPath()})` : existsSync(encryptedDbPath()) ? "unlocked (enc copy present)" : "no"}`);
        console.log(`export:   ${policy.allow_export ? "allowed" : "blocked by policy"}`);
        console.log(`ui:       ${policy.ui_enabled ? `enabled (${policy.ui_bind})` : "disabled by policy"}`);
        console.log(`auto-apply kinds: ${(policy.auto_apply_kinds ?? []).join(", ") || "(none)"}`);
        const vault = vaultStatus();
        console.log(`backup schedule: ${isBackupScheduleInstalled() ? backupSchedulePath() : "not installed"}`);
        console.log(
          `last backup: ${vault.backup.last ? `${vault.backup.last.name} (${vault.backup.last.mtime})` : "none"}`,
        );
        const lic = licenseStatus();
        console.log(`license:  ${lic.tier} (${lic.kind}${lic.valid ? "" : ", invalid"})`);
        const emb = embedStatus();
        console.log(`embed:    ${emb.backend} dim=${emb.dim}${emb.requested !== emb.backend ? ` (requested ${emb.requested})` : ""}`);
        if (!repo) {
          console.log("binding:  not initialized");
        } else {
          const slug = parseWorkspaceSlug(repo.remote_url);
          console.log(`kind:     ${slug ? "workspace" : "git repo"}`);
          console.log(`binding:  ${repo.repo_name} (${repo.id})`);
          if (slug && slug !== repo.repo_name) {
            console.log(`mcp id:   ${slug}`);
          }
          console.log(`platform: ${repo.platform ?? "(unset)"}`);
          console.log(`claims:   ${listClaims(repo.id).length}`);
          console.log(`flows:    ${listFlows(repo.id).length}`);
          console.log(`components: ${listComponents(repo.id).length}`);
        }
        break;
      }
      case "rename": {
        const workspace = flagString(flags, "workspace") || process.env.AMEM_WORKSPACE;
        const name = positional.slice(1).join(" ").trim();
        if (!workspace || !name) {
          throw new Error('Usage: amem rename "<display name>" --workspace <slug>');
        }
        const repo = getRepoByName(workspace);
        if (!repo) throw new Error(`No workspace "${workspace}". Run: amem init --workspace ${workspace}`);
        const updated = renameWorkspace(repo.id, name);
        const slug = parseWorkspaceSlug(updated.remote_url);
        console.log(`Renamed to "${updated.repo_name}"`);
        if (slug) console.log(`MCP id unchanged: ${slug}  (claims stay on ${updated.id})`);
        break;
      }
      case "doctor": {
        if (flags.get("sbom")) {
          const sbom = buildSbom();
          const out = flagString(flags, "out");
          const json = `${JSON.stringify(sbom, null, 2)}\n`;
          if (out) {
            writeFileSync(resolve(out), json, "utf8");
            console.log(`Wrote SBOM to ${resolve(out)}`);
          } else {
            process.stdout.write(json);
          }
          break;
        }
        if (flags.get("attest")) {
          const report = buildAttestReport();
          if (flags.get("json")) {
            console.log(JSON.stringify(report, null, 2));
          } else {
            console.log(formatAttestHuman(report));
            console.log("");
            console.log("--- json ---");
            console.log(JSON.stringify(report, null, 2));
          }
          if (!report.ok) process.exitCode = 1;
          break;
        }
        const identity = detectRepoIdentity();
        const repo = getRepoByCwd();
        if (flags.get("fix")) {
          // Re-run what setup does for this repo's host. Every step is idempotent, so a
          // healthy install reports nothing.
          const fixed: string[] = [];
          // More than one global install: keep one, repoint hosts, remove the rest.
          const dedupe = planDedupe();
          if (dedupe) {
            const r = applyDedupe(dedupe);
            fixed.push(`kept one amem install: ${r.keep.root} (${r.reason})`);
            for (const p of r.rewritten) fixed.push(`pointed at it: ${p}`);
            for (const p of r.reloaded) fixed.push(`reloaded launch agent: ${p}`);
            for (const p of r.removed) fixed.push(`removed extra install: ${p}`);
            for (const e of r.errors) console.error(`could not fix: ${e}`);
          }
          const host = repo?.platform ?? platformFlag(flags);
          if (repo && !unbindableRootReason(identity.rootPath)) {
            if (host === "claude" || host === "cursor") {
              const info = host === "claude" ? installClaude(identity.rootPath) : installCursor(identity.rootPath);
              if (info.mcp && info.mcp.status !== "unchanged") fixed.push(`MCP server ${info.mcp.status}: ${info.mcp.path}`);
              if (info.mcp?.status === "skipped") fixed.push(info.mcp.note ?? "");
              fixed.push(`${host === "claude" ? "Claude Code" : "Cursor"} hooks and skills refreshed`);
            }
            const state = getSetupState(repo.id);
            let bound: string[] = [];
            try {
              bound = state ? (JSON.parse(state.platforms) as string[]) : [];
            } catch {
              bound = [];
            }
            if (!bound.length && repo.platform) bound = [repo.platform];
            for (const w of applyInstructions(identity.rootPath, instructionTargets(bound))) {
              if (w.status !== "unchanged") fixed.push(`instructions ${w.status}: ${w.path}`);
            }
            const seeded = seedRepoIfEmpty(repo);
            if (seeded > 0) fixed.push(`seeded ${seeded} facts from the repo's manifests`);
          }
          for (const line of fixed) console.log(`fixed: ${line}`);
          if (fixed.length === 0) console.log("fixed: nothing needed fixing");
        }
        const issues: string[] = [];
        const loaded = loadPolicy();
        for (const src of loaded.sources) {
          if (src.error) issues.push(`Policy ${src.role}: ${src.error}`);
        }
        if (!repo) issues.push("Repo not initialized — run amem init");
        try {
          issues.push(...embedIndexIssues(openDb()));
        } catch {
          // A locked or absent vault is reported elsewhere; don't fail doctor on it.
        }
        const platform = repo?.platform ?? platformFlag(flags);
        if (platform === "cursor") {
          issues.push(...cursorInstallHealth(identity.rootPath));
        } else if (platform === "claude") {
          issues.push(...claudeInstallHealth());
        } else if (repo && repo.platform !== "luna" && !(repo.remote_url || "").startsWith("amem://workspace/")) {
          issues.push(...cursorInstallHealth(identity.rootPath));
          issues.push(...claudeInstallHealth());
        }
        // Structural corpus problems: phantom bindings, split projects, and
        // hygiene never actually being scheduled.
        const advice: string[] = [];
        // Several installs or a host on another version: worth fixing, not a fault.
        advice.push(...installIssues());
        try {
          for (const issue of findCorpusIssues()) {
            if (issue.severity === "fault") issues.push(issue.message);
            else advice.push(issue.message);
          }
        } catch {
          // corpus checks never break doctor
        }
        // A host wired to amem that was never told how to use it will not use
        // it — the MCP endpoint alone teaches nothing about tasks or memory.
        try {
          if (repo && !unbindableRootReason(identity.rootPath)) {
            const state = getSetupState(repo.id);
            let bound: string[] = [];
            try {
              bound = state ? (JSON.parse(state.platforms) as string[]) : [];
            } catch {
              bound = [];
            }
            if (!bound.length && repo.platform) bound = [repo.platform];
            const stale = missingInstructions(identity.rootPath, instructionTargets(bound));
            for (const row of stale) {
              advice.push(
                `${row.platforms.map((id) => platformLabel(id)).join(", ")} has no current amem instructions (${row.path}). Run \`amem instructions\`, or \`amem instructions --all\` for every client.`,
              );
            }
          }
        } catch {
          // advisory only
        }
        if (issues.length === 0) {
          console.log("amem doctor: ok");
        } else {
          console.log("amem doctor: issues found");
          for (const issue of issues) console.log(`- ${issue}`);
          process.exitCode = 1;
        }
        for (const note of advice) console.log(`note: ${note}`);
        break;
      }
      case "uninstall": {
        const steps = planUninstall({
          repoRoot: unbindableRootReason(detectRepoIdentity().rootPath) ? undefined : detectRepoIdentity().rootPath,
          purge: Boolean(flags.get("purge")),
        });
        const apply = Boolean(flags.get("yes"));
        if (steps.length === 0) {
          console.log("Nothing to remove: amem is not wired into any client here.");
        }
        for (const step of steps) {
          const target = step.path ? ` (${step.path})` : "";
          if (!apply) {
            console.log(`would remove: ${step.what}${target}`);
            continue;
          }
          try {
            step.apply();
            console.log(`removed: ${step.what}${target}`);
          } catch (err) {
            console.log(`failed: ${step.what}${target}: ${(err as Error).message}`);
            process.exitCode = 1;
          }
        }
        if (!apply && steps.length > 0) console.log("Dry run. Re-run with --yes to remove these.");
        if (apply && !flags.get("purge")) console.log(`Memory kept in ${amemHome()}. Delete it with: amem uninstall --yes --purge`);
        console.log("Then remove the CLI: npm rm -g @iamem/amem");
        break;
      }
      case "context": {
        const query = positional.slice(1).join(" ").trim();
        if (!query) throw new Error('Usage: amem context "<query>"');
        const repo = resolveBinding(flags);
        const platform =
          platformFlag(flags) ??
          repo.platform ??
          "unknown";
        if (platform === "cursor" || platform === "claude") {
          assertPlatformAllowed(platform);
        }
        const sessionId =
          flagString(flags, "session-id") ??
          process.env.AMEM_SESSION_ID ??
          process.env.CURSOR_SESSION_ID ??
          process.env.CLAUDE_SESSION_ID;
        const { markdown, event } = logContextUsage({
          repoId: repo.id,
          platform,
          sessionId,
          query,
          maxTokens: Number(flagString(flags, "max-tokens")) || undefined,
        });
        console.log(markdown);
        console.log("");
        console.log(
          `Usage logged: ${event.id} · estimated tokens saved ~${event.estimated_tokens_saved}`,
        );
        break;
      }
      case "remember": {
        const text = positional.slice(1).join(" ").trim();
        const failure = ["approach", "symptom", "cause", "retry-when"].some((k) => flagString(flags, k));
        if (!text && !failure) {
          throw new Error(
            'Usage: amem remember "<text>" [--workspace <name>] [--kind session] [--anchor <path>] [--supersedes <id,id>]\n' +
              '   or: amem remember --approach "<what was tried>" --symptom "<what happened>" [--cause "<why>"] [--retry-when "<condition>"]',
          );
        }
        // A named workspace must exist; otherwise the API binds this repo or falls back to Personal.
        const named = flagString(flags, "workspace") || process.env.AMEM_WORKSPACE;
        const repo = named ? resolveBinding(flags) : getRepoByCwd(process.cwd());
        const anchor = flagString(flags, "anchor");
        const result = handleApi({
          method: "POST",
          pathname: "/api/remember",
          searchParams: new URLSearchParams(),
          body: {
            text,
            repoId: repo?.id,
            platform: "cli",
            kind: flagString(flags, "kind") ?? "session",
            anchors: anchor ? [anchor] : undefined,
            supersedes: flagString(flags, "supersedes"),
            ttl_days: flagString(flags, "ttl-days"),
            expires_at: flagString(flags, "expires-at"),
            approach: flagString(flags, "approach"),
            symptom: flagString(flags, "symptom"),
            cause: flagString(flags, "cause"),
            retry_when: flagString(flags, "retry-when"),
            source: "cli",
          },
          cwd: process.cwd(),
        });
        if (result.status >= 400) {
          throw new Error((result.body as { error?: string }).error || "remember failed");
        }
        const remembered = result.body as {
          savedTo?: { note?: string };
          claimId?: string;
          workspace?: string;
          superseded?: string[];
          expiresAt?: string;
          possiblySupersedes?: Array<{ id: string; updatedAt: string; text: string; similarity: number }>;
        };
        console.log(`Remembered ${remembered.claimId} in ${remembered.workspace || repo?.repo_name || "personal"}`);
        if (remembered.savedTo?.note) console.log(`  ${remembered.savedTo.note}`);
        if (remembered.expiresAt) console.log(`Expires: ${remembered.expiresAt}`);
        if (remembered.superseded?.length) console.log(`Superseded: ${remembered.superseded.join(", ")}`);
        for (const c of remembered.possiblySupersedes ?? []) {
          console.log(`  possibly outdated: ${c.id} (${c.updatedAt.slice(0, 10)}, ${Math.round(c.similarity * 100)}% similar) ${c.text.slice(0, 90)}`);
        }
        if (remembered.possiblySupersedes?.length) {
          console.log(`  retire with: amem supersede <id> --by ${remembered.claimId}`);
        }
        break;
      }
      case "supersede": {
        const ids = positional.slice(1).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
        if (ids.length === 0) throw new Error("Usage: amem supersede <claimId...> [--by <newerClaimId>] [--workspace <name>]");
        const repo = resolveBinding(flags);
        const result = handleApi({
          method: "POST",
          pathname: "/api/supersede",
          searchParams: new URLSearchParams(),
          body: { ids, by: flagString(flags, "by"), repoId: repo.id },
          cwd: process.cwd(),
        });
        if (result.status >= 400) throw new Error((result.body as { error?: string }).error || "supersede failed");
        const out = result.body as { superseded: string[]; notFound: string[]; by: string };
        console.log(`Superseded ${out.superseded.length} claim(s)${out.by !== "retired" ? ` by ${out.by}` : ""}.`);
        if (out.notFound.length) console.log(`Not found or already retired: ${out.notFound.join(", ")}`);
        break;
      }
      case "recipe": {
        const contract = rememberContract();
        if (flags.get("json")) {
          console.log(JSON.stringify(contract, null, 2));
        } else {
          console.log(contract.paste);
        }
        break;
      }
      case "propose": {
        const sub = positional[1];
        const file = positional[2];
        if ((sub !== "validate" && sub !== "apply" && sub !== "diff") || !file) {
          throw new Error("Usage: amem propose validate|diff|apply <file.json>");
        }
        const policy = loadPolicy().policy;
        const proposal = loadProposalFile(resolve(file));
        let existingClaims = undefined as ReturnType<typeof listClaims> | undefined;
        let repoId: string | null = null;
        try {
          const bound = resolveBinding(flags);
          repoId = bound.id;
          existingClaims = listClaims(bound.id, { includeSuperseded: true });
        } catch {
          // validate/diff can run without a binding; conflict checks need one
        }
        const validated = validateProposal(proposal, policy, { existingClaims });
        if (!validated.ok) {
          console.error("Invalid proposal:");
          for (const e of validated.errors) console.error(`- ${e}`);
          process.exitCode = 1;
          break;
        }
        if (validated.warnings.length > 0) {
          console.log("Warnings:");
          for (const w of validated.warnings) console.log(`- ${w}`);
        }
        if (repoId) {
          console.log(formatProposalDiff(diffProposal(repoId, proposal)));
        }
        if (sub === "validate" || sub === "diff") {
          console.log(sub === "diff" ? "Diff complete." : "Proposal is valid.");
          break;
        }
        const repo = resolveBinding(flags);
        assertRemoteAllowed(repo.remote_url, policy);
        const result = applyProposal(repo.id, proposal, policy);
        const supersededBit =
          result.superseded > 0 ? `, ${result.superseded} superseded` : "";
        console.log(
          `Applied: ${result.claims} claims, ${result.flows} flows, ${result.components} components, ${result.edges} edges${supersededBit}`,
        );
        break;
      }
      case "export": {
        assertExportAllowed();
        const format = flagString(flags, "format") === "md" ? "md" : "json";
        const scope = flagString(flags, "scope");
        const all = Boolean(flags.get("all"));
        const scoped = scope ? resolveMemoryScope(scope) : null;
        if (scope && !scoped) throw new Error(`Unknown scope: ${scope}`);
        const repo = all ? null : (scoped ?? resolveBinding(flags));
        const blocks = all ? listRepos().map(exportBlock) : [exportBlock(repo!)];
        const skills = flags.get("no-skills") ? [] : exportSkills();
        let text: string;
        if (format === "md") {
          text = renderExportMarkdown(blocks, skills);
        } else if (all) {
          text = `${JSON.stringify({ exported_at: new Date().toISOString(), version: 2, repos: blocks, skills }, null, 2)}\n`;
        } else {
          const data = {
            exported_at: new Date().toISOString(),
            version: 2,
            scope: blocks[0]!.scope,
            repo: {
              id: repo!.id,
              repo_key: repo!.repo_key,
              repo_name: repo!.repo_name,
              remote_url: repo!.remote_url,
            },
            ...exportRepoMemory(repo!.id),
            tasks: blocks[0]!.tasks,
            skills,
          };
          text = `${JSON.stringify(data, null, 2)}\n`;
        }
        const out = flagString(flags, "out");
        if (out) {
          const path = resolve(out);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text, "utf8");
          console.log(`Wrote personal export to ${path}`);
          console.log("Do not commit this file to a shared repository.");
        } else {
          process.stdout.write(text);
        }
        break;
      }
      case "import": {
        const target = positional[1];
        if (!target) throw new Error("Usage: amem import <file|dir> [--scope global|project] [--dry-run]");
        const scope = flagString(flags, "scope");
        const repo = scope ? resolveMemoryScope(scope) : resolveBinding(flags);
        if (!repo) throw new Error(`Unknown scope: ${scope}. Run amem init in that project first.`);
        const files = importCandidates(resolve(target));
        if (files.length === 0) throw new Error(`Nothing to import at ${target}`);
        const dryRun = Boolean(flags.get("dry-run"));
        const reports = files.map((file) => ({
          file,
          ...importIntoRepo(repo, parseImportFile(file, readFileSync(file, "utf8")), { dryRun }),
        }));
        if (flags.get("json")) {
          console.log(JSON.stringify(reports, null, 2));
          break;
        }
        for (const r of reports) {
          console.log(
            `${dryRun ? "[dry run] " : ""}${r.file} → ${r.workspace} (${r.scope}): ` +
              `facts +${r.claims.added} (${r.claims.skipped} already there), ` +
              `tasks +${r.tasks.added} (${r.tasks.skipped}), skills +${r.skills.added} (${r.skills.skipped})`,
          );
          for (const e of r.errors) console.log(`  skipped: ${e}`);
        }
        break;
      }
      case "search": {
        const query = positional.slice(1).join(" ").trim();
        if (!query) throw new Error('Usage: amem search "<query>" [--types claim,skill,task] [--max-tokens N]');
        const scope = flagString(flags, "scope");
        const repo = scope ? resolveMemoryScope(scope) : flagString(flags, "workspace") ? resolveBinding(flags) : getRepoByCwd();
        const list = (name: string) => (flagString(flags, name) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const result = searchMemory({
          query,
          repo,
          types: list("types").filter((t): t is RecallType => t === "claim" || t === "skill" || t === "task"),
          tags: list("tags"),
          status: flagString(flags, "status"),
          maxTokens: Number(flagString(flags, "max-tokens")) || undefined,
          limit: Number(flagString(flags, "limit")) || undefined,
        });
        if (flags.get("json")) console.log(JSON.stringify(result, null, 2));
        else console.log(renderRecallMarkdown(result));
        break;
      }
      case "bootstrap": {
        const scope = flagString(flags, "scope");
        const repo = scope ? resolveMemoryScope(scope) : flagString(flags, "workspace") ? resolveBinding(flags) : getRepoByCwd();
        const payload = buildBootstrap(repo, {
          files: (flagString(flags, "files") ?? "").split(",").filter(Boolean),
          maxTokens: Number(flagString(flags, "max-tokens")) || undefined,
        });
        if (flags.get("json")) console.log(JSON.stringify(payload, null, 2));
        else console.log(payload.markdown);
        break;
      }
      case "lock": {
        const passphrase = resolvePassphrase(flagString(flags, "passphrase"));
        closeDb();
        const result = lockDatabase(passphrase);
        console.log(`Locked database → ${result.encPath}`);
        console.log("Plaintext graph.db removed. Unlock with: amem unlock --passphrase …");
        break;
      }
      case "unlock": {
        const passphrase = resolvePassphrase(flagString(flags, "passphrase"));
        closeDb();
        const result = unlockDatabase(passphrase);
        console.log(`Unlocked database → ${result.dbPath}`);
        console.log("Keep AMEM_PASSPHRASE set in your shell if you re-lock between sessions.");
        break;
      }
      case "backup": {
        const sub = positional[1];
        if (sub === "schedule") {
          const out = flagString(flags, "out");
          const hourRaw = flagString(flags, "hour");
          const hour = hourRaw !== undefined ? Number(hourRaw) : undefined;
          if (hour !== undefined && (!Number.isFinite(hour) || hour < 0 || hour > 23)) {
            throw new Error("--hour must be 0–23");
          }
          const result = installBackupSchedule({ outDir: out, hour });
          const helper = writeBackupHelperScript(result.outDir);
          console.log(`Scheduled local backup (${result.platform}): ${result.path}`);
          console.log(`Backup dir: ${result.outDir}`);
          console.log(`Helper script: ${helper}`);
          console.log("Passphrase (if set via AMEM_PASSPHRASE) is used by `amem backup` when encrypting.");
          break;
        }
        if (sub === "unschedule") {
          const result = uninstallBackupSchedule();
          console.log(`Removed backup schedule (${result.platform}): ${result.path}`);
          break;
        }
        if (sub && sub !== "now") {
          throw new Error("Usage: amem backup [--out <dir>] [--passphrase …] | amem backup schedule|unschedule");
        }
        closeDb();
        let passphrase: string | undefined;
        try {
          passphrase = resolvePassphrase(flagString(flags, "passphrase"));
        } catch {
          passphrase = undefined;
        }
        const result = createBackupWithRetention({
          outDir: flagString(flags, "out") || undefined,
          passphrase,
          label: flagString(flags, "label"),
        });
        console.log(`Backup written: ${result.path}`);
        console.log(`Encrypted: ${result.encrypted ? "yes" : "no (pass --passphrase to encrypt)"}`);
        if (result.pruned > 0) {
          console.log(`Removed ${result.pruned} old backup(s), freed ${(result.bytesFreed / 1048576).toFixed(0)} MB (keeps 14 days + 12 monthly).`);
        }
        break;
      }
      case "restore": {
        const file = flagString(flags, "file") || positional[1];
        if (!file) throw new Error("Usage: amem restore --file <backup.db|backup.db.enc>");
        closeDb();
        let passphrase: string | undefined;
        try {
          passphrase = resolvePassphrase(flagString(flags, "passphrase"));
        } catch {
          passphrase = undefined;
        }
        const result = restoreBackup({ file: resolve(file), passphrase });
        openDb();
        console.log(`Restored ${result.dbPath} from ${result.from}`);
        if (result.safetyCopy) console.log(`Previous DB saved at ${result.safetyCopy}`);
        break;
      }
      case "hygiene": {
        const sub = positional[1];
        if (sub === "schedule") {
          const hourRaw = flagString(flags, "hour");
          const hour = hourRaw !== undefined ? Number(hourRaw) : undefined;
          if (hour !== undefined && (!Number.isFinite(hour) || hour < 0 || hour > 23)) {
            throw new Error("--hour must be 0–23");
          }
          const result = installHygieneSchedule({ hour });
          const helper = writeHygieneHelperScript();
          console.log(`Scheduled weekly hygiene (${result.platform}): ${result.path}`);
          console.log(`Runs Sunday ~${result.hour}:20 local`);
          console.log(`Helper script: ${helper}`);
          break;
        }
        if (sub === "unschedule") {
          const result = uninstallHygieneSchedule();
          console.log(`Removed hygiene schedule (${result.platform}): ${result.path}`);
          break;
        }
        if (flags.get("scheduled") || sub === "run") {
          const days = Number(flagString(flags, "days") ?? "90");
          const result = runScheduledHygiene(Number.isFinite(days) ? days : 90);
          if (result.skipped) {
            console.log(`Hygiene schedule skipped: ${result.reason}`);
            break;
          }
          if (result.backup) console.log(`Safety backup: ${result.backup}`);
          for (const row of result.repos) {
            if (row.error) {
              console.log(`${row.name}: error — ${row.error}`);
              continue;
            }
            console.log(
              `${row.name}: purged ${row.purged}, decayed ${row.decayed}, merged ${row.merged}`,
            );
            if (row.purgeHeld > 0) {
              console.log(
                `  held back ${row.purgeHeld} junk claim(s) — over ${Math.round(
                  PURGE_SAFETY_FRACTION * 100,
                )}% of this repo. Review with \`amem hygiene --purge-nonfacts\`.`,
              );
            }
          }
          break;
        }
        if (flags.get("purge-nonfacts")) {
          const all = Boolean(flags.get("all"));
          const scope = all ? {} : { repoId: resolveBinding(flags).id };
          // Dry run unless --apply is passed: deletion is not reversible.
          const preview = purgeNonFactClaims({ ...scope, dryRun: true });
          const byReason = new Map<string, number>();
          for (const row of preview.matched) {
            byReason.set(row.reason, (byReason.get(row.reason) ?? 0) + 1);
          }
          console.log(
            `Scanned ${preview.scanned} claim(s)${all ? " across every repo" : ""}; ${preview.matched.length} look like clear junk.`,
          );
          for (const [reason, n] of [...byReason].sort((a, b) => b[1] - a[1])) {
            console.log(`  ${reason}: ${n}`);
          }
          for (const row of preview.matched.slice(0, 8)) {
            console.log(`  - [${row.repoName}] ${row.reason}: ${row.preview}`);
          }
          if (preview.matched.length > 8) {
            console.log(`  … and ${preview.matched.length - 8} more`);
          }
          if (!flags.get("apply")) {
            console.log("Dry run. Re-run with --apply to delete. Back up first: amem backup");
            break;
          }
          const result = purgeNonFactClaims({ ...scope, dryRun: false });
          console.log(`Deleted ${result.deleted} claim(s).`);
          break;
        }
        const repo = resolveBinding(flags);
        const days = Number(flagString(flags, "days") ?? "90");
        const keep = flagString(flags, "merge");
        if (keep) {
          const drop = positional[2] || positional[1];
          if (!drop) throw new Error("Usage: amem hygiene --merge <keepId> <dropId>");
          const merged = mergeDuplicate(repo.id, keep, drop);
          console.log(`Merged ${merged.dropId} into ${merged.keepId}`);
          break;
        }
        if (flags.get("accept-safe")) {
          const result = acceptSafeCleanups(repo.id, Number.isFinite(days) ? days : 90);
          console.log(`Decayed ${result.decayed.length}; merged ${result.merged.length}`);
          break;
        }
        const report = hygieneReport(repo.id, Number.isFinite(days) ? days : 90);
        if (flags.get("decay")) {
          const result = decayStaleClaims(repo.id, Number.isFinite(days) ? days : 90);
          console.log(`Decayed ${result.decayed.length} unused facts`);
          break;
        }
        if (flags.get("json")) console.log(JSON.stringify(report, null, 2));
        else {
          console.log(`active: ${report.active}`);
          console.log(`stale (unused ${Number.isFinite(days) ? days : 90}d): ${report.stale.length}`);
          console.log(`duplicates: ${report.duplicates.length}`);
          console.log(`pending drafts: ${report.pendingDrafts}`);
          console.log(
            `schedule: ${isHygieneScheduleInstalled() ? hygieneSchedulePath() : "not installed"}`,
          );
          for (const d of report.duplicates.slice(0, 8)) {
            console.log(`  merge ${d.dropId} → ${d.keepId} (${Math.round(d.similarity * 100)}%)`);
          }
        }
        break;
      }
      case "rules": {
        if (positional[1] !== "sync") throw new Error("Usage: amem rules sync");
        const repo = resolveBinding(flags);
        const result = syncPinnedRules(repo);
        console.log(`Wrote ${result.pinned} pinned facts → ${result.path}`);
        console.log("Keep this file out of shared git if it contains personal notes.");
        break;
      }
      case "team": {
        const sub = positional[1] || "status";
        if (sub === "serve") {
          const dataDir = flagString(flags, "data");
          if (!dataDir) throw new Error("Choose where the team server keeps its data: amem team serve --data <dir>");
          const host = flagString(flags, "host") ?? "127.0.0.1";
          const tlsCert = flagString(flags, "tls-cert");
          const tlsKey = flagString(flags, "tls-key");
          const { store, url } = await startTeamServer({
            dataDir,
            host,
            port: Number(flagString(flags, "port") ?? "7850"),
            name: flagString(flags, "name"),
            autoApprove: Boolean(flags.get("auto-approve")),
            tlsCert,
            tlsKey,
            version: process.env.npm_package_version,
          });
          console.log(`amem team server on ${url} (data: ${dataDir})`);
          if (!isLoopback(host) && !(tlsCert && tlsKey)) {
            console.log("warning: listening beyond this machine without TLS. Put it behind HTTPS (a reverse proxy, or --tls-cert/--tls-key) before teammates connect.");
          }
          if (store.countAdmins() === 0) {
            const inv = store.createInvite("admin", null, 24 * 7);
            console.log("");
            console.log("No admin yet. Join as the first admin from your own machine:");
            console.log(`  amem team join ${url.replace("0.0.0.0", "<this-server's-address>")} ${inv.code} --name "<your name>"`);
            console.log(`This invite works once and expires ${inv.expires_at}.`);
          }
          console.log("Press Ctrl+C to stop.");
          await new Promise(() => {
            // run until killed
          });
          break;
        }
        if (sub === "join") {
          const [url, invite] = [positional[2], positional[3]];
          if (!url || !invite) throw new Error("Usage: amem team join <server-url> <invite> [--name <you>]");
          const name = flagString(flags, "name") ?? process.env.USER ?? "member";
          const cfg = await joinTeam(url, invite, name);
          console.log(`Joined ${cfg.team} as ${cfg.member.name} (${cfg.member.role}).`);
          const r = await syncTeam();
          console.log(`Pulled ${r.pulled} team fact(s).`);
          break;
        }
        if (sub === "status") {
          const st = teamStatus();
          if (!st.joined) {
            console.log("Not in a team. Join one with: amem team join <server-url> <invite>");
            break;
          }
          console.log(`team:      ${st.team}`);
          console.log(`server:    ${st.url}`);
          console.log(`you:       ${st.member.name} (${st.member.role})`);
          console.log(`last sync: ${st.lastSync ?? "never"}`);
          break;
        }
        if (sub === "leave") {
          console.log(leaveTeam() ? "Left the team on this machine. Team facts already pulled stay in your memory." : "Not in a team.");
          break;
        }
        if (sub === "sync") {
          const r = await syncTeam();
          console.log(`Pulled ${r.pulled}, removed ${r.removed}, skipped ${r.skipped}.`);
          if (r.unmatchedSpaces.length) console.log(`No local memory for: ${r.unmatchedSpaces.join(", ")} (run amem setup in those repos to receive their team facts)`);
          break;
        }
        if (sub === "share") {
          const ids = positional.slice(2);
          if (!ids.length) throw new Error("Usage: amem team share <claimId...> [--workspace <name>]");
          const repo = resolveBinding(flags);
          const r = await shareClaims(repo.id, ids);
          console.log(`Shared ${r.shared} fact(s)${r.shared ? (r.approved ? "; the team has them now." : "; waiting for an admin to approve.") : "."}`);
          for (const x of r.refused) console.log(`not shared: ${x.id} (${x.reason})`);
          break;
        }
        if (sub === "review") {
          const action = positional[2];
          if (action === "approve" || action === "reject") {
            const id = positional[3];
            if (!id) throw new Error(`Usage: amem team review ${action} <factId>`);
            await teamApi(`/v1/facts/${encodeURIComponent(id)}/${action}`, { method: "POST", body: {} });
            console.log(`${action === "approve" ? "Approved" : "Rejected"} ${id}.`);
            break;
          }
          const out = await teamApi<{ facts: TeamFact[] }>("/v1/review");
          if (!out.facts.length) console.log("Nothing waiting for review.");
          for (const f of out.facts) console.log(`${f.id}  [${f.space_name}] ${f.author_name}: ${f.text.slice(0, 140)}`);
          break;
        }
        if (sub === "retire") {
          const id = positional[2];
          if (!id) throw new Error("Usage: amem team retire <factId>");
          await teamApi(`/v1/facts/${encodeURIComponent(id)}/retire`, { method: "POST", body: {} });
          console.log(`Retired ${id}. Teammates drop it on their next sync.`);
          break;
        }
        if (sub === "invite") {
          const out = await teamApi<{ code: string; expires_at: string }>("/v1/invites", {
            method: "POST",
            body: { role: flags.get("admin") ? "admin" : "member", ttl_hours: Number(flagString(flags, "hours") ?? "72") },
          });
          const cfg = loadTeamConfig();
          console.log(`Send this to your teammate (works once, expires ${out.expires_at}):`);
          console.log(`  amem team join ${cfg?.url ?? "<server-url>"} ${out.code}`);
          break;
        }
        if (sub === "members") {
          const out = await teamApi<{ members: Member[] }>("/v1/members");
          for (const m of out.members) console.log(`${m.id}  ${m.name} (${m.role})${m.revoked_at ? " removed" : ""}`);
          break;
        }
        if (sub === "remove") {
          const id = positional[2];
          if (!id) throw new Error("Usage: amem team remove <memberId>");
          const out = await teamApi<{ revoked: boolean }>(`/v1/members/${encodeURIComponent(id)}/revoke`, { method: "POST", body: {} });
          console.log(out.revoked ? `Removed ${id}; their token no longer works.` : `${id} was not an active member.`);
          break;
        }
        throw new Error(`Unknown team command: ${sub}`);
      }
      case "task":
      case "tasks": {
        const sub = positional[1] || "list";
        if (sub === "list") {
          const isAll = Boolean(flags.get("all"));
          const statusRaw = flagString(flags, "status");
          const status = statusRaw ? (normalizeTaskStatus(statusRaw) ?? undefined) : undefined;
          const includeDone = Boolean(flags.get("include-done") || flags.get("all") || status === "done");
          let tasks;
          if (isAll) {
            tasks = listTasksAll({ status, includeDone });
          } else {
            let repo;
            try {
              repo = resolveBinding(flags);
            } catch {
              repo = getRepoByCwd() || ensurePersonalWorkspace();
            }
            tasks = listTasks(repo.id, { status, includeDone });
          }
          if (flags.get("json")) {
            console.log(JSON.stringify({ tasks }, null, 2));
            break;
          }
          if (tasks.length === 0) {
            console.log("No tasks found.");
            break;
          }
          const repoMap = new Map(listRepos().map((r) => [r.id, r.repo_name]));
          for (const t of tasks) {
            const repoLabel = isAll ? ` [${repoMap.get(t.repo_id) || "repo"}]` : "";
            const body = t.body ? ` — ${t.body}` : "";
            console.log(`[${t.status}] ${t.title}${body}${repoLabel} (${t.id})`);
          }
          break;
        }
        if (sub === "add") {
          const title = positional.slice(2).join(" ") || flagString(flags, "title");
          if (!title || !title.trim()) {
            throw new Error("Usage: amem task add <title> [--body <notes>] [--status <status>] [--anchor <file>]");
          }
          let repo;
          try {
            repo = resolveBinding(flags);
          } catch {
            repo = getRepoByCwd() || ensurePersonalWorkspace();
          }
          const body = flagString(flags, "body") || "";
          const status = flagString(flags, "status") || "backlog";
          const anchor = flagString(flags, "anchor");
          const anchors = anchor ? [anchor] : undefined;
          const task = insertTask({
            repoId: repo.id,
            title: title.trim(),
            body,
            status,
            anchors,
            source: "cli",
          });
          console.log(`Created task ${task.id} [${task.status}]: ${task.title}`);
          break;
        }
        if (sub === "update") {
          const id = positional[2];
          if (!id) throw new Error("Usage: amem task update <id> [--title <title>] [--body <notes>] [--status <status>]");
          const found = findTaskAnyRepo(id);
          if (!found) throw new Error(`Task not found: ${id}`);
          const title = flagString(flags, "title");
          const body = flagString(flags, "body");
          const status = flagString(flags, "status");
          const anchor = flagString(flags, "anchor");
          const anchors = anchor ? [anchor] : undefined;
          const updated = updateTask(found.repo_id, id, {
            title,
            body,
            status,
            anchors,
          });
          if (!updated) throw new Error(`Task not found: ${id}`);
          console.log(`Updated task ${updated.id} [${updated.status}]: ${updated.title}`);
          break;
        }
        if (sub === "complete" || sub === "done") {
          const id = positional[2];
          if (!id) throw new Error("Usage: amem task complete <id>");
          const found = findTaskAnyRepo(id);
          if (!found) throw new Error(`Task not found: ${id}`);
          const completed = completeTask(found.repo_id, id);
          if (!completed) throw new Error(`Task not found: ${id}`);
          console.log(`Completed task ${completed.id}: ${completed.title}`);
          break;
        }
        if (sub === "rm" || sub === "delete") {
          const id = positional[2];
          if (!id) throw new Error("Usage: amem task delete <id>");
          const found = findTaskAnyRepo(id);
          if (!found) throw new Error(`Task not found: ${id}`);
          const ok = deleteTask(found.repo_id, id);
          if (!ok) throw new Error(`Task not found: ${id}`);
          console.log(`Deleted task ${id}`);
          break;
        }
        throw new Error("Usage: amem task list|add|update|complete|delete");
      }
      case "skills": {
        const sub = positional[1] || "list";
        if (sub === "list") {
          const skills = listIndexedSkills();
          if (skills.length === 0) {
            console.log(`No skills yet. Create one with: amem skills new <name>`);
            console.log(`Skills live in ${skillsDir()}`);
            break;
          }
          for (const s of skills) {
            const flag = s.modified ? " (edited)" : "";
            const used = s.uses > 0 ? ` · used ${s.uses}×` : "";
            console.log(`${s.name}${flag}${used}`);
            if (s.description) console.log(`  ${s.description}`);
          }
          console.log(`\n${skills.length} skill(s) in ${skillsDir()}`);
          break;
        }
        if (sub === "show") {
          const name = positional[2];
          if (!name) throw new Error("Usage: amem skills show <name>");
          const body = readSkillBody(name);
          if (body === null) throw new Error(`Skill not found: ${name}`);
          console.log(body);
          break;
        }
        if (sub === "new") {
          const name = positional[2];
          if (!name) throw new Error("Usage: amem skills new <name> [--desc <text>]");
          const slug = slugifySkillName(name);
          if (!isValidSkillName(slug)) throw new Error(`Invalid skill name: ${name}`);
          if (findSkillOnDisk(slug)) throw new Error(`Skill already exists: ${slug}`);
          const markdown = renderSkillMarkdown({
            name: slug,
            description: flagString(flags, "desc") || `Procedure: ${slug.replace(/[-_]+/g, " ")}`,
          });
          const written = writeSkill(slug, markdown);
          syncSkillIndex();
          console.log(`Created ${written.path}`);
          console.log("Edit it, then agents will see it in their skill index.");
          break;
        }
        if (sub === "rm") {
          const name = positional[2];
          if (!name) throw new Error("Usage: amem skills rm <name>");
          if (!deleteSkill(name)) throw new Error(`Skill not found: ${name}`);
          syncSkillIndex();
          console.log(`Deleted skill ${slugifySkillName(name)}`);
          break;
        }
        if (sub === "sync") {
          const skills = syncSkillIndex();
          console.log(`Indexed ${skills.length} skill(s) from ${skillsDir()}`);
          const edited = skills.filter((s) => s.modified);
          if (edited.length > 0) {
            console.log(`${edited.length} locally edited: ${edited.map((s) => s.name).join(", ")}`);
          }
          break;
        }
        if (sub === "drafts") {
          const drafts = listSkillDrafts({ status: "pending", limit: 50 });
          if (drafts.length === 0) {
            console.log("No pending skill drafts.");
            break;
          }
          for (const d of drafts) {
            const label =
              d.kind === "revision" ? `revise ${d.target_skill}` : d.kind === "create" ? "staged" : "suggestion";
            console.log(`${d.id}  [${label}]  ${d.title}`);
            const why = JSON.parse(d.reasons || "[]");
            if (Array.isArray(why) && why.length) console.log(`  why: ${why.join(", ")}`);
          }
          console.log(`\n${drafts.length} pending · approve with: amem skills approve <id>`);
          break;
        }
        if (sub === "approve" || sub === "dismiss") {
          const id = positional[2];
          if (!id) throw new Error(`Usage: amem skills ${sub} <draft-id>`);
          const path = sub === "approve" ? "/api/skills/drafts/apply" : "/api/skills/drafts/dismiss";
          const result = handleApi({
            method: "POST",
            pathname: path,
            searchParams: new URLSearchParams(),
            body: { id },
            cwd: process.cwd(),
          });
          if (result.status >= 400) {
            throw new Error(String((result.body as { error?: string })?.error || "Failed"));
          }
          console.log(sub === "approve" ? `Applied ${id}` : `Dismissed ${id}`);
          break;
        }
        if (sub === "import") {
          const src = positional[2];
          if (!src) throw new Error("Usage: amem skills import <path-to-skill-dir>");
          const result = importSkillFromPath(src, flagString(flags, "name"));
          syncSkillIndex();
          console.log(`Imported ${result.name} → ${result.path}`);
          console.log("Review it before trusting: skills are instructions agents follow.");
          break;
        }
        throw new Error("Usage: amem skills list|show|new|rm|sync|import");
      }
      case "it-pack": {
        const out = resolve(flagString(flags, "out") || join(amemHome(), "it-pack"));
        const result = writeItPack(out);
        console.log(`IT pack written to ${result.dir}`);
        for (const f of result.files) console.log(`  ${f}`);
        break;
      }
      case "wipe": {
        if (!flags.get("yes")) {
          throw new Error("Refusing to wipe without --yes");
        }
        if (flags.get("all")) {
          const count = wipeAllRepos();
          closeDb();
          // Remove local memory home for IT offboarding (db + sessions + user policy).
          rmSync(amemHome(), { recursive: true, force: true });
          console.log(`Wiped all local amem data (${count} repos) under ${amemHome()}`);
          break;
        }
        const repo = resolveBinding(flags);
        wipeRepo(repo.id);
        console.log(`Wiped local memory for ${repo.repo_name}`);
        break;
      }
      case "session": {
        const sub = positional[1];
        if (sub !== "touch") throw new Error("Usage: amem session touch --platform <p>");
        const platform = platformFlag(flags);
        if (platform !== "cursor" && platform !== "claude") {
          throw new Error("--platform cursor|claude required");
        }
        assertPlatformAllowed(platform);
        const repo = getRepoByCwd();
        if (!repo) {
          process.exit(0);
        }
        const sessionId =
          flagString(flags, "session-id") ??
          process.env.AMEM_SESSION_ID ??
          process.env.CURSOR_SESSION_ID ??
          process.env.CLAUDE_SESSION_ID ??
          "unknown";
        touchSession(platform, sessionId, repo.id);
        break;
      }
      case "off":
      case "on": {
        const raw = flagString(flags, "platform") || "claude";
        const platform = resolvePlatformId(raw) ?? raw;
        if (platform !== "claude") throw new Error(`amem ${cmd} supports --platform claude for now.`);
        if (flags.get("status")) {
          const s = toggleState("claude");
          console.log(`amem is ${s.state} for Claude Code${s.since ? ` since ${s.since}` : ""}.`);
          break;
        }
        const r = cmd === "off" ? amemOff("claude") : amemOn("claude");
        if (flags.get("json")) {
          console.log(JSON.stringify(r, null, 2));
          break;
        }
        if (!r.changed) {
          console.log(r.notes[0]);
          break;
        }
        const c = r.removed ?? r.restored!;
        const verb = cmd === "off" ? "Removed" : "Restored";
        console.log(`amem is now ${r.state} for Claude Code.`);
        console.log(`${verb}: ${c.hooks} hook(s), ${c.mcp ? "the MCP server" : "no MCP server"}, ${c.skills} skill(s)${c.plugins ? `, ${c.plugins} plugin(s)` : ""}.`);
        for (const n of r.notes.slice(r.notes.length - 1)) console.log(n);
        for (const n of r.notes.slice(0, -1)) console.log(`Note: ${n}`);
        if (cmd === "off") console.log("Turn it back on with: amem on");
        break;
      }
      case "hook": {
        try {
          const result = handleHookPayload(await readStdin());
          process.stdout.write(`${JSON.stringify(result)}\n`);
        } catch {
          process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
        }
        break;
      }
      case "usage": {
        const sub = positional[1];
        if (sub === "compare") {
          const days = Number(flagString(flags, "days") ?? "30");
          const { loadCostComparison, formatCostComparison } = await import("./cost-compare.js");
          const result = loadCostComparison(Number.isFinite(days) && days > 0 ? days : 30);
          console.log(flags.get("json") ? JSON.stringify(result, null, 2) : formatCostComparison(result));
          break;
        }
        if (sub === "export") {
          const format = flagString(flags, "format") ?? "json";
          const days = flagString(flags, "days") ?? "30";
          const scope = flagString(flags, "scope") ?? "current";
          const repo = scope === "all" ? null : resolveBinding(flags);
          const result = handleApi({
            method: "GET",
            pathname: "/api/usage/export",
            searchParams: new URLSearchParams({
              format,
              days,
              scope,
              ...(repo ? { repo: repo.id } : {}),
            }),
            body: null,
            cwd: process.cwd(),
          });
          if (result.status >= 400) {
            throw new Error((result.body as { error?: string }).error || "export failed");
          }
          const payload = result.body as {
            filename?: string;
            markdown?: string;
            contentBase64?: string;
            report?: unknown;
          };
          const out =
            flagString(flags, "out") ||
            join(process.cwd(), payload.filename || `amem-savings.${format}`);
          if (payload.contentBase64) {
            writeFileSync(out, Buffer.from(payload.contentBase64, "base64"));
          } else if (payload.markdown) {
            writeFileSync(out, payload.markdown, "utf8");
          } else {
            writeFileSync(out, JSON.stringify(payload.report ?? payload, null, 2), "utf8");
          }
          console.log(`Wrote savings export to ${out}`);
          console.log("Proxy only — not a Cursor or model bill.");
          break;
        }
        if (sub === "attest") {
          // The measured path: say what you opened, not what you think it saved.
          const openedRaw = flagString(flags, "opened") ?? "";
          const anchorsOpened = openedRaw
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean);
          const repoForAttest = flags.get("event-id") ? null : resolveBinding(flags);
          const res = attestUsage({
            eventId: flagString(flags, "event-id") ?? null,
            repoId: repoForAttest?.id ?? null,
            platform: platformFlag(flags) ?? repoForAttest?.platform ?? null,
            anchorsOpened,
            answered: !flags.get("unanswered"),
          });
          const net = res.reportedTokensSaved;
          console.log(`Attested ${res.event.id}`);
          console.log(
            `  anchors: ${res.anchorsReturned.length} returned, ${res.anchorsOpened.length} opened, ${res.anchorsUnopened.length} avoided`,
          );
          console.log(
            `  measured: ${res.measuredFiles} file(s) sized on disk, ${res.uncountedAnchors} not a file (worth 0)`,
          );
          console.log(
            `  reported tokens saved: ${net} (modelled was ${res.estimatedTokensSaved})`,
          );
          if (net < 0) console.log("  net loss on this packet — that is a real result, not an error.");
          break;
        }
        if (sub === "recompute") {
          const scope = flagString(flags, "scope") ?? "current";
          const apply = Boolean(flags.get("apply"));
          const repoForRecompute = scope === "all" ? null : resolveBinding(flags);
          const res = recomputeUsageEstimates({ repoId: repoForRecompute?.id ?? null, apply });
          console.log(`${apply ? "Recomputed" : "Dry run"} over ${res.scanned} usage event(s)`);
          console.log(`  anchors: ${res.measuredFiles} files measured, ${res.uncountedAnchors} not a file (worth 0)`);
          console.log(`  estimated tokens saved: ${res.before} → ${res.after}`);
          console.log(`  reported by agents: ${res.reportedBefore} → ${res.reportedAfter}`);
          console.log(`  events changed: ${res.changed}`);
          if (!apply) console.log("Re-run with --apply to write these back.");
          break;
        }
        if (sub !== "report") {
          throw new Error(
            "Usage: amem usage compare [--days 30] [--json] | amem usage attest [--opened <a,b>] | amem usage recompute [--apply] | amem usage report --saved <n> | amem usage export [--format json|md|pdf]",
          );
        }
        const savedRaw = flagString(flags, "saved");
        if (savedRaw === undefined) throw new Error("--saved <n> required");
        const saved = Number(savedRaw);
        if (!Number.isFinite(saved) || saved < 0) {
          throw new Error("--saved must be a non-negative number");
        }
        const eventId = flagString(flags, "event-id");
        if (eventId) {
          const event = setReportedTokensSaved(eventId, saved);
          console.log(`Updated ${event.id} reported_tokens_saved=${saved}`);
          break;
        }
        const repo = resolveBinding(flags);
        const platform = platformFlag(flags) ?? repo.platform ?? "unknown";
        const event = setReportedOnLatest(repo.id, platform, saved);
        console.log(`Updated ${event.id} reported_tokens_saved=${saved}`);
        break;
      }
      case "ui": {
        assertUiAllowed();
        if (flags.get("panel")) {
          await openActivityPanel({
            port: Number(flagString(flags, "port") ?? "7843"),
            cwd: process.cwd(),
          });
          closeDb();
          break;
        }
        const policy = loadPolicy().policy;
        const port = Number(flagString(flags, "port") ?? "7843");
        const openBrowser = !flags.get("no-open");
        const landing = buildUiLandingUrl(port, process.cwd());
        try {
          const server = await startUiServer({
            port,
            cwd: process.cwd(),
            openBrowser,
            host: policy.ui_bind,
            landingUrl: landing,
          });
          console.log(`amem ui at ${server.url} (localhost only)`);
          // Pull teammates' shared facts every few minutes while the dashboard runs.
          startTeamAutoSync();
          // The login dashboard is the one amem process that always restarts after an
          // upgrade, so it tidies duplicate installs (only when it runs from the one it keeps).
          if (port === 7843 && process.env.NODE_ENV !== "test" && !process.env.CI) {
            setTimeout(() => {
              try {
                const r = autoFixInstalls();
                if (r) {
                  console.log(`amem: kept ${r.keep.root}; removed ${r.removed.join(", ") || "nothing"}; updated ${r.rewritten.length} config file(s)`);
                  for (const e of r.errors) console.error(`amem: install fix: ${e}`);
                }
              } catch (e) {
                console.error(`amem: install fix failed: ${e instanceof Error ? e.message : String(e)}`);
              }
            }, 5_000).unref();
          }
          console.log(`focused: ${process.cwd()}`);
          console.log("Press Ctrl+C to stop.");
          await new Promise(() => {
            // run until killed
          });
        } catch (error) {
          if (!isAddrInUse(error)) throw error;
          const probe = await probeUiHealth(port);
          if (!probe.hasVault) {
            console.error(`Port ${port} is already serving an older amem without lock/backup APIs.`);
            console.error("Stop that process, then run amem ui again:");
            console.error(`  lsof -nP -iTCP:${port} -sTCP:LISTEN`);
            closeDb();
            process.exitCode = 1;
            break;
          }
          if (openBrowser) openUiInBrowser(landing);
          console.log(`amem ui already running — opened setup:`);
          console.log(landing);
          closeDb();
        }
        break;
      }
      case "app": {
        assertUiAllowed();
        const port = Number(flagString(flags, "port") ?? "7843");
        try {
          if (flags.get("panel")) await openActivityPanel({ port, cwd: process.cwd() });
          else await runDesktopApp({ port, cwd: process.cwd() });
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          closeDb();
          process.exitCode = 1;
          break;
        }
        closeDb();
        break;
      }
      case "service": {
        const sub = positional[1];
        if (sub === "status") {
          console.log(`platform: ${process.platform}`);
          console.log(`supported: ${isServiceSupported() ? "yes" : "no"}`);
          console.log(`login item: ${isServiceInstalled() ? "installed" : "not installed"}`);
          break;
        }
        if (sub === "install") {
          const result = installLoginService();
          console.log(`Installed login item (${result.platform}): ${result.path}`);
          console.log("amem ui will start on login (localhost only).");
          break;
        }
        if (sub === "uninstall") {
          const result = uninstallLoginService();
          console.log(`Removed login item (${result.platform}): ${result.path}`);
          break;
        }
        throw new Error("Usage: amem service install|uninstall|status");
      }
      case "mcp": {
        if (flags.get("print-config")) {
          const ws = flagString(flags, "workspace") || process.env.AMEM_WORKSPACE || "my-app";
          console.log(JSON.stringify(mcpClientConfig(ws), null, 2));
          break;
        }
        await runMcpServer();
        break;
      }
      case "license": {
        const sub = positional[1];
        if (!sub || sub === "status") {
          const status = licenseStatus();
          if (flags.get("json")) console.log(JSON.stringify(status, null, 2));
          else {
            console.log(`tier: ${status.tier} (${status.kind}${status.valid ? "" : ", invalid"})`);
            console.log(`features: ${status.features.join(", ") || "(none)"}`);
            console.log(`path: ${status.path}`);
            if (status.issues.length) {
              for (const issue of status.issues) console.log(`issue: ${issue}`);
            }
          }
          break;
        }
        if (sub === "apply") {
          const file = flagString(flags, "file") || positional[2];
          if (!file) throw new Error("Usage: amem license apply --file <license.json>");
          const status = applyLicenseFile(file);
          console.log(`Applied ${status.kind} license · tier ${status.tier}`);
          break;
        }
        if (sub === "activate") {
          console.log("amem is 100% free and open — all features are already unlocked.");
          break;
        }
        if (sub === "clear") {
          clearLicense();
          console.log("License cleared · tier free");
          break;
        }
        if (sub === "issue") {
          const priv = process.env.AMEM_LICENSE_PRIVKEY;
          if (!priv) throw new Error("Set AMEM_LICENSE_PRIVKEY to issue a signed license");
          const tier = flagString(flags, "tier");
          if (tier !== "pro" && tier !== "it" && tier !== "free") {
            throw new Error("--tier must be free, pro, or it");
          }
          const issued = signLicense(priv, {
            tier,
            subject: flagString(flags, "subject"),
            issued_at: new Date().toISOString(),
            expires_at: flagString(flags, "expires"),
          });
          const out = flagString(flags, "out") || "amem-license.json";
          writeFileSync(out, `${JSON.stringify(issued, null, 2)}\n`, "utf8");
          console.log(`Wrote signed license to ${out}`);
          break;
        }
        if (sub === "keys") {
          const keys = generateLicenseKeys();
          const dir = flagString(flags, "out-dir");
          if (dir) {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            writeFileSync(join(dir, "license.pub"), `${keys.publicKeyHex}\n`, { mode: 0o644 });
            writeFileSync(join(dir, "license.priv"), `${keys.privateKeyHex}\n`, { mode: 0o600 });
            console.log(`Wrote shop/.data-style keys under ${dir}`);
            console.log(`public: ${keys.publicKeyHex}`);
            console.log("Put that public hex in src/license.ts DEFAULT_LICENSE_PUBKEY_HEX if it differs.");
            break;
          }
          console.log(`public: ${keys.publicKeyHex}`);
          console.log(`private: ${keys.privateKeyHex}`);
          break;
        }
        throw new Error("Usage: amem license status|apply|clear|issue|keys");
      }
      case "embed": {
        const sub = positional[1];
        if (!sub || sub === "status") {
          const status = embedStatus();
          if (flags.get("json")) console.log(JSON.stringify(status, null, 2));
          else {
            console.log(`backend: ${status.backend} (requested ${status.requested})`);
            console.log(`dim: ${status.dim}`);
            console.log(`licensed: ${status.licensed}`);
          }
          break;
        }
        if (sub === "use") {
          const backend = positional[2];
          if (backend !== "hash" && backend !== "ngram" && backend !== "external") {
            throw new Error("Usage: amem embed use hash|ngram|external --cmd <bin>");
          }
          const cmd = flagString(flags, "cmd") || flagString(flags, "command");
          const dimRaw = flagString(flags, "dim");
          const status = setEmbedBackend(backend, {
            command: cmd,
            args: flagString(flags, "args")?.split(/\s+/).filter(Boolean),
            dim: dimRaw ? Number(dimRaw) : undefined,
          });
          console.log(`Embed backend ${status.backend} dim=${status.dim}`);
          if (status.command) console.log(`command: ${status.command} ${status.args.join(" ")}`);
          console.log("Reindex with: amem embed reindex");
          break;
        }
        if (sub === "reindex") {
          const result = reindexAllEmbeds(openDb());
          console.log(`Reindexed ${result.claims} claims across ${result.repos} repos (${embedStatus().backend})`);
          break;
        }
        throw new Error("Usage: amem embed status|use hash|use ngram|reindex");
      }
      case "platforms": {
        if (flags.get("json")) {
          console.log(JSON.stringify(KNOWN_PLATFORMS.filter((p) => !p.hidden), null, 2));
          break;
        }
        console.log("Clients amem can be pointed at (use the id with --platform):\n");
        for (const group of PLATFORM_GROUPS) {
          const rows = KNOWN_PLATFORMS.filter((p) => p.group === group.id && !p.hidden);
          if (rows.length === 0) continue;
          console.log(group.label);
          for (const row of rows) {
            const how = row.installs ? "installer" : "MCP recipe";
            console.log(`  ${row.id.padEnd(16)} ${row.label.padEnd(24)} ${how}`);
          }
          console.log("");
        }
        const aliasCount = Object.keys(PLATFORM_ALIASES).length;
        console.log(`Aliases: ${aliasCount} extra spellings resolve to these ids (claude-code → claude, vscode → copilot, …).`);
        console.log("Clients with no installer connect over MCP: amem recipe");
        break;
      }
      case "rerank": {
        const sub = positional[1] || "status";
        if (sub === "enable") {
          await enableRerank();
          console.log("Reranking on: amem rescores retrieved memories with iamem/amem-reranker-minilm, locally.");
        } else if (sub === "disable") {
          disableRerank(Boolean(flags.get("purge")));
          console.log(flags.get("purge") ? "Reranking off; model and runtime removed." : "Reranking off (files kept; --purge removes them).");
        } else if (sub !== "status") {
          throw new Error("Usage: amem rerank [status|enable|disable [--purge]]");
        }
        const st = rerankStatus();
        console.log(`rerank: ${st.active ? "on" : "off"} (${st.reason}) · model ${RERANK_MODEL}@${RERANK_REVISION.slice(0, 7)} · installed: ${st.installed ? "yes" : "no"}`);
        break;
      }
      case "telemetry": {
        const sub = positional[1] || "status";
        if (sub === "on" || sub === "off") setTelemetryEnabled(sub === "on");
        else if (sub !== "status") throw new Error("Usage: amem telemetry [status|on|off]");
        const status = telemetryStatus();
        console.log(`telemetry: ${status.enabled ? "on" : "off"} (${status.reason})`);
        console.log(`install ping: ${installPingDone() ? "sent" : installPingAllowed() ? "due on next run" : "off"} (one-time, anonymous, no id)`);
        if (!status.enabled && sub === "status") console.log(TELEMETRY_NOTICE);
        break;
      }
      case "help":
      case "--help":
      case "-h":
        usage();
        break;
      default:
        console.error(`Unknown command: ${cmd}`);
        usage();
    }
  } catch (err) {
    failed = isStoreFailure(err) ? "error" : "rejected";
    throw err;
  } finally {
    if (activity) {
      recordActivity({
        client: "cli",
        channel: "cli",
        action: activity.action,
        direction: activity.direction,
        outcome: failed || (process.exitCode ? "rejected" : "ok"),
        resultBytes: outBytes,
        latencyMs: Date.now() - started,
      });
    }
    if (cmd !== "ui" && cmd !== "mcp") closeDb();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(message);
  closeDb();
  process.exit(1);
});
