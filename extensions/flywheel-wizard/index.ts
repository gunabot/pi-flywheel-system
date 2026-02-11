import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import {
  Editor,
  type EditorTheme,
  Key,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from "@mariozechner/pi-tui";
import { diffLines } from "diff";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

type ModelRef = { provider: string; id: string };

type FlywheelPhase = 0 | 1 | 2 | 3 | 4 | 5 | 6;

type FlywheelState = {
  planPath: string;
  phase: FlywheelPhase;
  sectionIndex: number;
  answers: Record<string, string>;

  critiqueModels: ModelRef[];

  // Phase 2 convergence state
  roundsRun: number;
  consecutiveSmallRounds: number;
  converged: boolean;

  // Phase 3/4 state
  beadsInitialized: boolean;
  beadsGenerated: boolean;
  beadsQaPasses: number;
  beadsQaStableStreak: number;
  beadsQaConverged: boolean;
  lastBeadsQaSignature?: string;

  // Phase 5/6 state
  swarmRuns: number;
  reviewPasses: number;
  reviewStableStreak: number;
  reviewConverged: boolean;
  lastReviewSignature?: string;

  // Session-local review log for transparency.
  reviewLog: {
    round: number;
    model: string;
    applied: boolean;
    changedLines: number;
    note?: string;
    patchSnippet?: string;
  }[];
};

const STATE_CUSTOM_TYPE = "flywheel_wizard_state";

const DEFAULT_SECTION_IDS = [
  "project",
  "users",
  "problem",
  "goals",
  "non_goals",
  "constraints",
  "stack",
  "architecture",
  "data_model",
  "security_privacy",
  "performance",
  "ops_observability",
  "testing",
  "rollout",
  "risks",
  "task_breakdown",
] as const;

type SectionId = (typeof DEFAULT_SECTION_IDS)[number];

const SECTIONS: { id: SectionId; title: string; prompt: string }[] = [
  { id: "project", title: "Project", prompt: "Project name + one sentence summary." },
  { id: "users", title: "Users", prompt: "Who are the target users? What jobs are they trying to do?" },
  { id: "problem", title: "Problem", prompt: "What problem are we solving? What is the current pain?" },
  { id: "goals", title: "Goals", prompt: "Concrete goals (measurable if possible)." },
  { id: "non_goals", title: "Non-goals", prompt: "Explicitly out-of-scope items." },
  { id: "constraints", title: "Constraints", prompt: "Hard constraints: time, budget, infra, compliance, platform." },
  { id: "stack", title: "Stack", prompt: "Preferred language/frameworks/runtime/deployment environment." },
  { id: "architecture", title: "Architecture", prompt: "High-level architecture: components, boundaries, data flow." },
  { id: "data_model", title: "Data model", prompt: "Core entities/schemas, identifiers, invariants, migrations." },
  { id: "security_privacy", title: "Security", prompt: "Threats, authn/z, secrets, PII, encryption, audit." },
  { id: "performance", title: "Performance", prompt: "Latency/throughput targets, scalability assumptions, budgets." },
  { id: "ops_observability", title: "Ops", prompt: "Deploy, monitoring, alerts, logging, rollback, runbooks." },
  { id: "testing", title: "Testing", prompt: "Unit/integration/e2e approach, key scenarios, failure reproduction." },
  { id: "rollout", title: "Rollout", prompt: "Feature flags, phased rollout, backward compatibility, migrations." },
  { id: "risks", title: "Risks", prompt: "Top risks + mitigations + what to validate early." },
  { id: "task_breakdown", title: "Tasks", prompt: "Task breakdown that can become a dependency graph (beads)." },
];

function defaultState(cwd: string): FlywheelState {
  return {
    planPath: path.join(cwd, "PLAN.md"),
    phase: 1,
    sectionIndex: 0,
    answers: {},
    critiqueModels: [
      { provider: "openai-codex", id: "gpt-5.3-codex" },
      { provider: "anthropic", id: "claude-opus-4-6" },
    ],
    roundsRun: 0,
    consecutiveSmallRounds: 0,
    converged: false,
    beadsInitialized: false,
    beadsGenerated: false,
    beadsQaPasses: 0,
    beadsQaStableStreak: 0,
    beadsQaConverged: false,
    swarmRuns: 0,
    reviewPasses: 0,
    reviewStableStreak: 0,
    reviewConverged: false,
    reviewLog: [],
  };
}

function extractPatchText(raw: string): string {
  // Prefer ```diff fenced blocks.
  const fenced = raw.match(/```(?:diff|patch)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();

  // Otherwise try to find a unified diff region inside mixed output.
  // Many models will output analysis + then a diff.
  const m = raw.match(/^(diff --git[\s\S]*|--- [^\n]*\n\+\+\+ [^\n]*[\s\S]*)/m);
  if (m?.[1]) return m[1].trim();

  return raw.trim();
}

function countChangedLinesInPatch(patch: string): number {
  const lines = patch.split("\n");
  let changed = 0;
  for (const l of lines) {
    if (l.startsWith("+++") || l.startsWith("---") || l.startsWith("@@") || l.startsWith("diff ")) continue;
    if (l.startsWith("+") || l.startsWith("-")) changed++;
  }
  return changed;
}

function countChangedLinesBetween(before: string, after: string): number {
  const parts = diffLines(before, after);
  let changed = 0;
  for (const p of parts) {
    if (p.added || p.removed) {
      changed += p.count ?? p.value.split("\n").length;
    }
  }
  return changed;
}

function buildPlanMarkdown(state: FlywheelState): string {
  const a = (id: SectionId) => (state.answers[id] || "").trim();

  const title = a("project") || "Project Plan";

  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push("");
  lines.push("## Goals");
  lines.push(a("goals") || "(fill in)");
  lines.push("");
  lines.push("## Non-goals");
  lines.push(a("non_goals") || "(fill in)");
  lines.push("");
  lines.push("## Users");
  lines.push(a("users") || "(fill in)");
  lines.push("");
  lines.push("## Problem Statement");
  lines.push(a("problem") || "(fill in)");
  lines.push("");
  lines.push("## Constraints");
  lines.push(a("constraints") || "(fill in)");
  lines.push("");
  lines.push("## Environment / Stack");
  lines.push(a("stack") || "(fill in)");
  lines.push("");
  lines.push("## Architecture");
  lines.push(a("architecture") || "(fill in)");
  lines.push("");
  lines.push("## Data Model");
  lines.push(a("data_model") || "(fill in)");
  lines.push("");
  lines.push("## Security & Privacy");
  lines.push(a("security_privacy") || "(fill in)");
  lines.push("");
  lines.push("## Performance Targets");
  lines.push(a("performance") || "(fill in)");
  lines.push("");
  lines.push("## Operations & Observability");
  lines.push(a("ops_observability") || "(fill in)");
  lines.push("");
  lines.push("## Testing Plan");
  lines.push(a("testing") || "(fill in)");
  lines.push("");
  lines.push("## Rollout Plan");
  lines.push(a("rollout") || "(fill in)");
  lines.push("");
  lines.push("## Risks");
  lines.push(a("risks") || "(fill in)");
  lines.push("");
  lines.push("## Task Breakdown (Beads-ready)");
  lines.push(a("task_breakdown") || "(fill in)");
  lines.push("");

  return lines.join("\n");
}

function buildCritiquePromptFromTemplate(template: string, planBody: string): string {
  // The Flywheel template includes <PASTE THE COMPLETE PLAN HERE>.
  // Keep the template verbatim and do a minimal substitution.
  const placeholder = "<PASTE THE COMPLETE PLAN HERE>";
  if (!template.includes(placeholder)) {
    throw new Error(`Flywheel template is missing placeholder: ${placeholder}`);
  }
  return template.replace(placeholder, planBody.trimEnd());
}

function buildMergePromptFromTemplate(template: string, planBody: string, competingOutputs: string): string {
  const planPlaceholder = "<PASTE CURRENT PLAN HERE>";
  const outputsPlaceholder = "<PASTE OTHER MODEL OUTPUTS HERE>";
  if (!template.includes(planPlaceholder)) {
    throw new Error(`Flywheel template is missing placeholder: ${planPlaceholder}`);
  }
  if (!template.includes(outputsPlaceholder)) {
    throw new Error(`Flywheel template is missing placeholder: ${outputsPlaceholder}`);
  }

  return template
    .replace(planPlaceholder, planBody.trimEnd())
    .replace(outputsPlaceholder, competingOutputs.trimEnd());
}

function buildIntegrationPromptFromTemplate(template: string, planPath: string, reviewOutput: string): string {
  const pathPlaceholder = "<PLAN_FILE_PATH>";
  const reviewPlaceholder = "<PASTE THE COMPLETE REVIEW OUTPUT HERE>";
  if (!template.includes(pathPlaceholder)) {
    throw new Error(`Flywheel template is missing placeholder: ${pathPlaceholder}`);
  }
  if (!template.includes(reviewPlaceholder)) {
    throw new Error(`Flywheel template is missing placeholder: ${reviewPlaceholder}`);
  }

  return template
    .replaceAll(pathPlaceholder, planPath)
    .replace(reviewPlaceholder, reviewOutput.trimEnd());
}

function buildPlanDraftPromptFromTemplate(template: string, state: FlywheelState): string {
  const get = (id: SectionId, label: string) => {
    const v = (state.answers[id] || "").trim();
    if (!v) throw new Error(`Missing Phase 1 input: ${label}`);
    return v;
  };

  const replacements: Record<string, string> = {
    "<PROJECT_NAME>": get("project", "Project"),
    "<TARGET_USERS>": get("users", "Users"),
    "<PROBLEM_STATEMENT>": get("problem", "Problem statement"),
    "<CONSTRAINTS>": get("constraints", "Constraints"),
    "<LANGUAGE/STACK/PLATFORM>": get("stack", "Environment/stack"),
  };

  let out = template;
  for (const [k, v] of Object.entries(replacements)) {
    out = out.replaceAll(k, v);
  }

  // Ensure we didn't miss placeholders.
  for (const k of Object.keys(replacements)) {
    if (out.includes(k)) throw new Error(`Failed to substitute placeholder: ${k}`);
  }

  return out;
}

async function ensureDefaultModels(ctx: ExtensionCommandContext, state: FlywheelState) {
  const available = await ctx.modelRegistry.getAvailable();
  const availableKey = new Set(available.map((m) => `${m.provider}/${m.id}`));
  const filtered = state.critiqueModels.filter((m) => availableKey.has(`${m.provider}/${m.id}`));
  if (filtered.length >= 1) {
    state.critiqueModels = filtered;
    return;
  }

  // If none of the defaults are available, prompt for at least one model.
  if (!ctx.hasUI) return;
  const choices = available.map((m) => `${m.provider}/${m.id}`);
  const picked = await ctx.ui.select("Pick a critique model", choices);
  if (!picked) return;
  const [provider, id] = picked.split("/");
  state.critiqueModels = [{ provider, id }];
}

async function configureModels(ctx: ExtensionCommandContext, state: FlywheelState) {
  const available = await ctx.modelRegistry.getAvailable();
  const choices = available.map((m) => `${m.provider}/${m.id}`);
  if (choices.length === 0) {
    ctx.ui.notify("No available models (missing API keys/login)", "error");
    return;
  }
  const picked1 = await ctx.ui.select("Pick critique model #1", choices);
  if (!picked1) return;
  const picked2 = await ctx.ui.select("Pick critique model #2 (optional)", ["(none)", ...choices]);
  const next: ModelRef[] = [];
  {
    const [p, id] = picked1.split("/");
    next.push({ provider: p, id });
  }
  if (picked2 && picked2 !== "(none)") {
    const [p, id] = picked2.split("/");
    if (!next.find((m) => m.provider === p && m.id === id)) next.push({ provider: p, id });
  }
  state.critiqueModels = next;
}

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(EXTENSION_DIR, "..", "..");
const FLYWHEEL_PROMPTS_DIR = path.join(PACKAGE_ROOT, "prompts", "flywheel");

async function readFlywheelPrompt(filename: string): Promise<string> {
  const p = path.join(FLYWHEEL_PROMPTS_DIR, filename);
  try {
    return await fs.readFile(p, "utf8");
  } catch (e: any) {
    throw new Error(`Missing Flywheel prompt template: ${p}. Re-run the prompt extraction step or restore the file.`);
  }
}

function renderModel(m: ModelRef): string {
  return `${m.provider}/${m.id}`;
}

const SUBAGENT_SYSTEM_PROMPT = [
  "You are a subagent running in an isolated fresh context window.",
  "",
  "Before doing ANY substantive work:",
  "1) Use the read tool to read AGENTS.md (tool rules, safety constraints).",
  "2) Use the read tool to read README.md (project overview / conventions) if it exists.",
  "",
  "Then execute the user instructions precisely.",
].join("\n");

const BEADS_BRIDGE_SYSTEM_PROMPT = [
  "This project uses beads_rust commands:",
  "- Use `br` for bead creation/updates/dependencies (Rust replacement for `bd`).",
  "- Use `bv` for analysis and robot flags.",
  "",
  "When a prompt mentions `bd`, execute the equivalent operation with `br`.",
  "For QA flows, keep `bv` usage to robot flags as requested.",
].join("\n");

type PiJsonSubagentResult = {
  exitCode: number;
  assistantText: string;
  stderr: string;
};

async function runPiJsonSubagent(options: {
  cwd: string;
  model: ModelRef;
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  tools: string[];
  userPrompt: string;
  appendSystemPrompt?: string;
  signal?: AbortSignal;
  onUpdateText?: (text: string) => void;
}): Promise<PiJsonSubagentResult> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-flywheel-subagent-"));
  const promptPath = path.join(tmpDir, "prompt.md");
  const systemPath = path.join(tmpDir, "system.md");

  await fs.writeFile(promptPath, options.userPrompt, { encoding: "utf8", mode: 0o600 });
  const system = (options.appendSystemPrompt || "").trim();
  if (system) {
    await fs.writeFile(systemPath, system, { encoding: "utf8", mode: 0o600 });
  }

  const args: string[] = [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--provider",
    options.model.provider,
    "--model",
    options.model.id,
    "--tools",
    options.tools.join(","),
  ];

  if (options.thinking) args.push("--thinking", options.thinking);
  if (system) args.push("--append-system-prompt", systemPath);

  // Use @file to avoid command line length limits.
  args.push(`@${promptPath}`);

  let stderr = "";
  const assistantChunks: string[] = [];

  const exitCode = await new Promise<number>((resolve) => {
    const proc = spawn("pi", args, { cwd: options.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });

    let buffer = "";

    const processLine = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }

      if (event.type === "message_end" && event.message && event.message.role === "assistant") {
        const parts = Array.isArray(event.message.content) ? event.message.content : [];
        const text = parts
          .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("");

        if (text) {
          assistantChunks.push(text);
          options.onUpdateText?.(text);
        }
      }
    };

    proc.stdout.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const ln of lines) processLine(ln);
    });

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      if (buffer.trim()) processLine(buffer);
      resolve(code ?? 0);
    });

    proc.on("error", () => resolve(1));

    if (options.signal) {
      const killProc = () => {
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (!proc.killed) proc.kill("SIGKILL");
        }, 5000);
      };
      if (options.signal.aborted) killProc();
      else options.signal.addEventListener("abort", killProc, { once: true });
    }
  });

  await fs.rm(tmpDir, { recursive: true, force: true });

  return {
    exitCode,
    assistantText: assistantChunks.join("\n\n").trim(),
    stderr,
  };
}

type CommandResult = { exitCode: number; stdout: string; stderr: string };

async function runCommand(cmd: string, args: string[], cwd: string): Promise<CommandResult> {
  return await new Promise<CommandResult>((resolve) => {
    const proc = spawn(cmd, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });

    proc.on("close", (code) => resolve({ exitCode: code ?? 0, stdout, stderr }));
    proc.on("error", (err: any) => {
      resolve({ exitCode: 1, stdout, stderr: `${stderr}\n${err?.message ?? String(err)}` });
    });
  });
}

async function ensureBinaryAvailable(name: string, cwd: string) {
  const res = await runCommand("bash", ["-lc", `command -v ${name}`], cwd);
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    throw new Error(`Required binary '${name}' is not available in PATH.`);
  }
}

async function ensureBeadsWorkspace(ctx: ExtensionCommandContext, state: FlywheelState): Promise<void> {
  await ensureBinaryAvailable("br", ctx.cwd);

  const beadsDir = path.join(ctx.cwd, ".beads");
  const exists = await fs
    .access(beadsDir)
    .then(() => true)
    .catch(() => false);

  if (exists) {
    state.beadsInitialized = true;
    return;
  }

  ctx.ui.setStatus("flywheel", "Initializing beads_rust workspace (.beads)...");
  const init = await runCommand("br", ["init"], ctx.cwd);
  if (init.exitCode !== 0) {
    throw new Error(`Failed to initialize beads workspace with 'br init': ${init.stderr || init.stdout}`);
  }
  state.beadsInitialized = true;
}

function buildPlanToBeadsPromptFromTemplate(template: string, planPath: string): string {
  const placeholder = "<PLAN_FILE_PATH>";
  if (!template.includes(placeholder)) {
    throw new Error(`Flywheel template is missing placeholder: ${placeholder}`);
  }
  return template.replaceAll(placeholder, planPath);
}

function buildBeadsQaPromptFromTemplate(template: string): string {
  // This template has no mandatory placeholders, but keep strict/verbatim behavior.
  const txt = template.trim();
  if (!txt) throw new Error("Flywheel beads QA template is empty");
  return txt + "\n";
}

async function chooseModel(ctx: ExtensionCommandContext, preferred: ModelRef[]): Promise<ModelRef> {
  const available = await ctx.modelRegistry.getAvailable();
  const availableKey = new Set(available.map((m) => `${m.provider}/${m.id}`));

  for (const p of preferred) {
    if (availableKey.has(renderModel(p))) return p;
  }

  if (available.length === 0) throw new Error("No available models. Check /login and API keys.");
  return { provider: available[0].provider, id: available[0].id };
}

async function collectBeadsQaSignal(cwd: string): Promise<{ signature: string; payload: string }> {
  const commands: { name: string; args: string[] }[] = [
    { name: "br", args: ["ready", "--json"] },
    { name: "br", args: ["blocked", "--json"] },
    { name: "bv", args: ["-robot-next"] },
    { name: "bv", args: ["-robot-triage"] },
    { name: "bv", args: ["-robot-insights"] },
  ];

  const parts: string[] = [];
  for (const c of commands) {
    const r = await runCommand(c.name, c.args, cwd);
    parts.push(`$ ${c.name} ${c.args.join(" ")}`);
    parts.push(r.exitCode === 0 ? r.stdout.trim() : `ERROR(${r.exitCode}): ${(r.stderr || r.stdout).trim()}`);
    parts.push("");
  }

  const payload = parts.join("\n");
  const signature = createHash("sha256").update(payload).digest("hex");
  return { signature, payload };
}

async function collectRepoSignal(cwd: string): Promise<{ signature: string; payload: string }> {
  const commands: { name: string; args: string[] }[] = [
    { name: "bash", args: ["-lc", "git status --porcelain=v1 2>/dev/null || true"] },
    { name: "bash", args: ["-lc", "git diff -- . 2>/dev/null || true"] },
    { name: "bash", args: ["-lc", "git diff --cached -- . 2>/dev/null || true"] },
  ];

  const parts: string[] = [];
  for (const c of commands) {
    const r = await runCommand(c.name, c.args, cwd);
    parts.push(`$ ${c.name} ${c.args.join(" ")}`);
    parts.push(r.exitCode === 0 ? r.stdout.trim() : `ERROR(${r.exitCode}): ${(r.stderr || r.stdout).trim()}`);
    parts.push("");
  }

  const payload = parts.join("\n");
  const signature = createHash("sha256").update(payload).digest("hex");
  return { signature, payload };
}

async function runPhase3BeadsConversion(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();

  await ensureBinaryAvailable("br", ctx.cwd);
  await ensureBinaryAvailable("bv", ctx.cwd);
  await ensureBeadsWorkspace(ctx, state);

  const planExists = await fs
    .access(state.planPath)
    .then(() => true)
    .catch(() => false);
  if (!planExists) {
    throw new Error(`PLAN.md not found at ${state.planPath}. Complete Phase 1/2 first.`);
  }

  const template = await readFlywheelPrompt("plan-to-beads-conversion-prompt.md");
  const prompt = buildPlanToBeadsPromptFromTemplate(template, state.planPath);

  const model = await chooseModel(ctx, [
    { provider: "openai-codex", id: "gpt-5.3-codex" },
    ...state.critiqueModels,
  ]);

  const before = await runCommand("br", ["list", "--all", "--json"], ctx.cwd);

  ctx.ui.setStatus("flywheel", `Phase 3: converting plan → beads (${renderModel(model)})...`);

  const res = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model,
    thinking: "high",
    tools: ["read", "bash", "grep", "find", "ls"],
    userPrompt: prompt,
    appendSystemPrompt: [SUBAGENT_SYSTEM_PROMPT, "", BEADS_BRIDGE_SYSTEM_PROMPT].join("\n"),
  });

  if (res.exitCode !== 0) {
    throw new Error(`Phase 3 subagent failed (exit ${res.exitCode}). ${res.stderr}`);
  }

  const after = await runCommand("br", ["list", "--all", "--json"], ctx.cwd);
  const changed = countChangedLinesBetween(before.stdout, after.stdout);

  state.beadsGenerated = true;
  state.reviewLog.push({
    round: state.roundsRun,
    model: `phase3:${renderModel(model)}`,
    applied: true,
    changedLines: changed,
    note: "Plan converted to beads",
  });

  ctx.ui.setStatus("flywheel", `Phase 3 complete (beads changed ~${changed} lines)`);
}

async function runPhase4BeadsQa(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();

  await ensureBinaryAvailable("br", ctx.cwd);
  await ensureBinaryAvailable("bv", ctx.cwd);
  await ensureBeadsWorkspace(ctx, state);

  if (!state.beadsGenerated) {
    ctx.ui.notify("Phase 3 has not been marked complete yet. Running QA anyway.", "warning");
  }

  const template = await readFlywheelPrompt("beads-qa-prompt.md");
  const prompt = buildBeadsQaPromptFromTemplate(template);

  const model = await chooseModel(ctx, [
    { provider: "anthropic", id: "claude-opus-4-6" },
    ...state.critiqueModels,
  ]);

  const beforeList = await runCommand("br", ["list", "--all", "--json"], ctx.cwd);
  const beforeSignal = await collectBeadsQaSignal(ctx.cwd);

  const pass = state.beadsQaPasses + 1;
  ctx.ui.setStatus("flywheel", `Phase 4: QA pass ${pass} (${renderModel(model)})...`);

  const res = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model,
    thinking: "high",
    tools: ["read", "bash", "grep", "find", "ls"],
    userPrompt: prompt,
    appendSystemPrompt: [SUBAGENT_SYSTEM_PROMPT, "", BEADS_BRIDGE_SYSTEM_PROMPT].join("\n"),
  });

  if (res.exitCode !== 0) {
    throw new Error(`Phase 4 subagent failed (exit ${res.exitCode}). ${res.stderr}`);
  }

  const afterList = await runCommand("br", ["list", "--all", "--json"], ctx.cwd);
  const afterSignal = await collectBeadsQaSignal(ctx.cwd);

  const changed = countChangedLinesBetween(beforeList.stdout, afterList.stdout);

  state.beadsQaPasses = pass;
  if (state.lastBeadsQaSignature && state.lastBeadsQaSignature === afterSignal.signature) {
    state.beadsQaStableStreak += 1;
  } else {
    state.beadsQaStableStreak = 0;
  }
  state.lastBeadsQaSignature = afterSignal.signature;
  state.beadsQaConverged = state.beadsQaStableStreak >= 1;

  state.reviewLog.push({
    round: state.roundsRun,
    model: `phase4:${renderModel(model)}`,
    applied: true,
    changedLines: changed,
    note: `QA pass ${pass}; signal changed=${beforeSignal.signature !== afterSignal.signature}`,
  });

  ctx.ui.setStatus(
    "flywheel",
    state.beadsQaConverged
      ? `Phase 4 converged (pass ${pass})`
      : `Phase 4 pass ${pass} complete (bead diff ~${changed} lines)`,
  );
}

async function runReanchorForModel(
  ctx: ExtensionCommandContext,
  state: FlywheelState,
  model: ModelRef,
  tag: string,
): Promise<void> {
  const template = await readFlywheelPrompt("re-anchor-prompt.md");
  const modelName = renderModel(model);

  ctx.ui.setStatus("flywheel", `${tag}: re-anchor (${modelName})...`);

  const res = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model,
    thinking: "high",
    tools: ["read", "grep", "find", "ls"],
    userPrompt: template,
    appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
  });

  state.reviewLog.push({
    round: state.roundsRun,
    model: `${tag}:re-anchor:${modelName}`,
    applied: res.exitCode === 0,
    changedLines: 0,
    note: res.exitCode === 0 ? "ok" : `exit ${res.exitCode}`,
    patchSnippet: res.stderr ? res.stderr.slice(0, 800) : undefined,
  });

  if (res.exitCode !== 0) {
    throw new Error(`Re-anchor failed (${modelName}) exit ${res.exitCode}. ${res.stderr}`);
  }
}

async function runManualReanchor(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();
  const model = await chooseModel(ctx, [
    { provider: "anthropic", id: "claude-opus-4-6" },
    ...state.critiqueModels,
  ]);

  await runReanchorForModel(ctx, state, model, "manual");
  ctx.ui.setStatus("flywheel", `Manual re-anchor complete (${renderModel(model)})`);
}

async function runCommitPackaging(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();

  const template = await readFlywheelPrompt("commit-prompt.md");
  const model = await chooseModel(ctx, [
    { provider: "openai-codex", id: "gpt-5.3-codex" },
    ...state.critiqueModels,
  ]);

  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      "Run commit/push step?",
      "This runs the verbatim commit prompt in a fresh subagent. Continue?",
    );
    if (!ok) return;
  }

  const before = await collectRepoSignal(ctx.cwd);

  ctx.ui.setStatus("flywheel", `Commit packaging (${renderModel(model)})...`);
  const res = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model,
    thinking: "high",
    tools: ["read", "bash", "grep", "find", "ls"],
    userPrompt: template,
    appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
  });

  if (res.exitCode !== 0) {
    throw new Error(`Commit packaging failed (exit ${res.exitCode}). ${res.stderr}`);
  }

  const after = await collectRepoSignal(ctx.cwd);
  const changed = countChangedLinesBetween(before.payload, after.payload);

  state.reviewLog.push({
    round: state.roundsRun,
    model: `manual:commit:${renderModel(model)}`,
    applied: true,
    changedLines: changed,
    note: "commit prompt executed",
  });

  ctx.ui.setStatus("flywheel", `Commit prompt complete (${renderModel(model)})`);
}

async function runPhase5Swarm(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();

  await ensureBinaryAvailable("br", ctx.cwd);
  await ensureBinaryAvailable("bv", ctx.cwd);
  await ensureBeadsWorkspace(ctx, state);

  const template = await readFlywheelPrompt("marching-orders.md");

  const available = await ctx.modelRegistry.getAvailable();
  if (available.length === 0) throw new Error("No available models for Phase 5.");
  const availableKey = new Set(available.map((m) => `${m.provider}/${m.id}`));

  const swarmModels = state.critiqueModels.filter((m, i, arr) => {
    const key = renderModel(m);
    return availableKey.has(key) && arr.findIndex((x) => renderModel(x) === key) === i;
  });

  if (swarmModels.length === 0) {
    swarmModels.push({ provider: available[0].provider, id: available[0].id });
  }

  const before = await collectRepoSignal(ctx.cwd);
  let okRuns = 0;

  for (let i = 0; i < swarmModels.length; i++) {
    const model = swarmModels[i];
    const modelName = renderModel(model);

    ctx.ui.setStatus("flywheel", `Phase 5: swarm agent ${i + 1}/${swarmModels.length} (${modelName})...`);

    const prompt = [
      template.trimEnd(),
      "",
      "Additional bounded-run constraints from orchestrator:",
      "- This is a bounded swarm burst, not an endless run.",
      "- Use `bv -robot-next` and/or `bv -robot-triage` to pick high-impact actionable beads.",
      "- Use `br` (beads_rust) for bead operations (claim/update/close/deps).",
      "- Complete at least one meaningful bead slice if feasible, including tests/logging the bead requires.",
      "- Keep AGENTS.md and README.md rules strictly.",
    ].join("\n");

    let success = false;
    let lastRes: PiJsonSubagentResult | undefined;

    for (let attempt = 1; attempt <= 2 && !success; attempt++) {
      // Auto re-anchor before each swarm attempt.
      await runReanchorForModel(ctx, state, model, `phase5-agent-${i + 1}-attempt-${attempt}`);

      const res = await runPiJsonSubagent({
        cwd: ctx.cwd,
        model,
        thinking: "high",
        tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
        userPrompt: prompt,
        appendSystemPrompt: [SUBAGENT_SYSTEM_PROMPT, "", BEADS_BRIDGE_SYSTEM_PROMPT].join("\n"),
      });
      lastRes = res;

      if (res.exitCode === 0) {
        success = true;
        okRuns += 1;
      } else if (attempt < 2) {
        state.reviewLog.push({
          round: state.roundsRun,
          model: `phase5:${modelName}`,
          applied: false,
          changedLines: 0,
          note: `attempt ${attempt} failed (exit ${res.exitCode}); retrying after re-anchor`,
          patchSnippet: res.stderr ? res.stderr.slice(0, 800) : undefined,
        });
      }
    }

    state.reviewLog.push({
      round: state.roundsRun,
      model: `phase5:${modelName}`,
      applied: success,
      changedLines: 0,
      note: success ? "swarm burst complete" : `failed after retry (exit ${lastRes?.exitCode ?? "?"})`,
      patchSnippet: lastRes?.stderr ? lastRes.stderr.slice(0, 800) : undefined,
    });
  }

  if (okRuns === 0) {
    throw new Error("All Phase 5 swarm subagents failed.");
  }

  const after = await collectRepoSignal(ctx.cwd);
  const changed = countChangedLinesBetween(before.payload, after.payload);

  state.swarmRuns += 1;
  state.reviewLog.push({
    round: state.roundsRun,
    model: "phase5:orchestrator",
    applied: true,
    changedLines: changed,
    note: `swarm runs=${state.swarmRuns}`,
  });

  ctx.ui.setStatus("flywheel", `Phase 5 swarm run complete (repo diff ~${changed} lines)`);
}

async function runPhase6ReviewPass(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();

  const selfTemplate = await readFlywheelPrompt("self-review-prompt.md");
  const crossTemplate = await readFlywheelPrompt("cross-agent-review-prompt.md");

  const selfModel = await chooseModel(ctx, [
    { provider: "openai-codex", id: "gpt-5.3-codex" },
    ...state.critiqueModels,
  ]);

  const crossModel = await chooseModel(ctx, [
    { provider: "anthropic", id: "claude-opus-4-6" },
    ...state.critiqueModels,
  ]);

  const before = await collectRepoSignal(ctx.cwd);
  const pass = state.reviewPasses + 1;

  ctx.ui.setStatus("flywheel", `Phase 6: self-review pass ${pass} (${renderModel(selfModel)})...`);
  const selfRes = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model: selfModel,
    thinking: "high",
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    userPrompt: selfTemplate,
    appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
  });

  if (selfRes.exitCode !== 0) {
    throw new Error(`Phase 6 self-review failed (exit ${selfRes.exitCode}). ${selfRes.stderr}`);
  }

  ctx.ui.setStatus("flywheel", `Phase 6: cross-agent review pass ${pass} (${renderModel(crossModel)})...`);
  const crossRes = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model: crossModel,
    thinking: "high",
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    userPrompt: crossTemplate,
    appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
  });

  if (crossRes.exitCode !== 0) {
    throw new Error(`Phase 6 cross-review failed (exit ${crossRes.exitCode}). ${crossRes.stderr}`);
  }

  const after = await collectRepoSignal(ctx.cwd);
  const changed = countChangedLinesBetween(before.payload, after.payload);

  state.reviewPasses = pass;
  if (state.lastReviewSignature && state.lastReviewSignature === after.signature) {
    state.reviewStableStreak += 1;
  } else {
    state.reviewStableStreak = 0;
  }
  state.lastReviewSignature = after.signature;
  state.reviewConverged = state.reviewStableStreak >= 1;

  state.reviewLog.push({
    round: state.roundsRun,
    model: `phase6:self:${renderModel(selfModel)}`,
    applied: true,
    changedLines: changed,
    note: `pass ${pass}`,
  });
  state.reviewLog.push({
    round: state.roundsRun,
    model: `phase6:cross:${renderModel(crossModel)}`,
    applied: true,
    changedLines: 0,
    note: `pass ${pass}`,
  });

  ctx.ui.setStatus(
    "flywheel",
    state.reviewConverged
      ? `Phase 6 converged (pass ${pass})`
      : `Phase 6 pass ${pass} complete (repo diff ~${changed} lines)`,
  );
}

async function runPlanDrafting(ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();

  const template = await readFlywheelPrompt("plan-drafting-prompt.md");
  const prompt = buildPlanDraftPromptFromTemplate(template, state);

  // Prefer Opus for drafting (strong reasoning), fall back to first available.
  const available = await ctx.modelRegistry.getAvailable();
  const availableKey = new Set(available.map((m) => `${m.provider}/${m.id}`));

  let model: ModelRef = { provider: "anthropic", id: "claude-opus-4-6" };
  if (!availableKey.has(renderModel(model))) {
    model = state.critiqueModels.find((m) => availableKey.has(renderModel(m))) ??
      (available.length > 0 ? { provider: available[0].provider, id: available[0].id } : model);
  }

  // Confirm overwrite.
  const exists = await fs
    .access(state.planPath)
    .then(() => true)
    .catch(() => false);
  if (exists && ctx.hasUI) {
    const ok = await ctx.ui.confirm("Overwrite PLAN.md?", `Overwrite ${state.planPath}?`);
    if (!ok) return;
  }

  ctx.ui.setStatus("flywheel", `Drafting PLAN.md (${renderModel(model)})...`);

  const res = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model,
    thinking: "high",
    tools: ["read", "grep", "find", "ls"],
    userPrompt: prompt,
    appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
  });

  if (res.exitCode !== 0 || !res.assistantText.trim()) {
    throw new Error(`Plan drafting subagent failed (exit ${res.exitCode}). ${res.stderr}`);
  }

  await fs.mkdir(path.dirname(state.planPath), { recursive: true });
  await fs.writeFile(state.planPath, res.assistantText.trimEnd() + "\n", "utf8");

  state.reviewLog.push({
    round: 0,
    model: `draft:${renderModel(model)}`,
    applied: true,
    changedLines: res.assistantText.split("\n").length,
  });

  ctx.ui.setStatus("flywheel", `Drafted ${state.planPath}`);
}

async function runRefinementRound(_pi: ExtensionAPI, ctx: ExtensionCommandContext, state: FlywheelState) {
  await ctx.waitForIdle();
  await ensureDefaultModels(ctx, state);

  const planBefore = await fs
    .readFile(state.planPath, "utf8")
    .catch(() => {
      throw new Error(`PLAN.md not found at ${state.planPath}. Create it in Phase 1 first.`);
    });

  const critiqueTemplate = await readFlywheelPrompt("single-model-critique-prompt.md");
  const mergeTemplate = await readFlywheelPrompt("multi-model-merge-prompt.md");
  const integrationTemplate = await readFlywheelPrompt("integration-prompt.md");

  state.roundsRun++;
  const round = state.roundsRun;

  const critiqueResults: { model: ModelRef; output: string; exitCode: number; stderr: string }[] = [];

  for (const modelRef of state.critiqueModels) {
    const modelName = renderModel(modelRef);
    ctx.ui.setStatus("flywheel", `Round ${round}: critique (${modelName})...`);

    const prompt = buildCritiquePromptFromTemplate(critiqueTemplate, planBefore);

    const res = await runPiJsonSubagent({
      cwd: ctx.cwd,
      model: modelRef,
      thinking: "high",
      tools: ["read", "grep", "find", "ls"],
      userPrompt: prompt,
      appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
    });

    critiqueResults.push({ model: modelRef, output: res.assistantText, exitCode: res.exitCode, stderr: res.stderr });

    const patch = extractPatchText(res.assistantText);
    state.reviewLog.push({
      round,
      model: `critique:${modelName}`,
      applied: false,
      changedLines: patch ? countChangedLinesInPatch(patch) : 0,
      note: res.exitCode === 0 ? undefined : `exit ${res.exitCode}`,
      patchSnippet: patch ? patch.slice(0, 4000) : undefined,
    });
  }

  const okCritiques = critiqueResults.filter((r) => r.exitCode === 0 && r.output.trim().length > 0);
  if (okCritiques.length === 0) {
    ctx.ui.setStatus("flywheel", `Round ${round}: critique failed`);
    throw new Error("All critique subagents failed. Check your credentials and try again.");
  }

  // Merge competing reviews into a single patch.
  let reviewOutput = okCritiques[0].output;
  if (okCritiques.length > 1) {
    const competing = okCritiques
      .map((r) => `## ${renderModel(r.model)}\n\n${r.output}`)
      .join("\n\n---\n\n");

    const mergeModel =
      state.critiqueModels.find((m) => m.provider === "anthropic" && m.id.includes("opus")) ?? okCritiques[0].model;

    ctx.ui.setStatus("flywheel", `Round ${round}: merge (${renderModel(mergeModel)})...`);

    const mergePrompt = buildMergePromptFromTemplate(mergeTemplate, planBefore, competing);
    const mergeRes = await runPiJsonSubagent({
      cwd: ctx.cwd,
      model: mergeModel,
      thinking: "high",
      tools: ["read"],
      userPrompt: mergePrompt,
      appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
    });

    if (mergeRes.exitCode !== 0 || !mergeRes.assistantText.trim()) {
      throw new Error(`Merge subagent failed (exit ${mergeRes.exitCode}). ${mergeRes.stderr}`);
    }

    reviewOutput = mergeRes.assistantText;
    const patch = extractPatchText(reviewOutput);
    state.reviewLog.push({
      round,
      model: `merge:${renderModel(mergeModel)}`,
      applied: false,
      changedLines: patch ? countChangedLinesInPatch(patch) : 0,
      patchSnippet: patch ? patch.slice(0, 4000) : undefined,
    });
  }

  // Integrate the merged review output into PLAN.md using a coding agent (still a subagent).
  const integrationModel =
    state.critiqueModels.find((m) => !(m.provider === "anthropic" && m.id.includes("opus"))) ?? state.critiqueModels[0];

  ctx.ui.setStatus("flywheel", `Round ${round}: integrate (${renderModel(integrationModel)})...`);

  const integrationPrompt = buildIntegrationPromptFromTemplate(integrationTemplate, state.planPath, reviewOutput);
  const integrationRes = await runPiJsonSubagent({
    cwd: ctx.cwd,
    model: integrationModel,
    thinking: "high",
    tools: ["read", "edit", "write", "grep", "find", "ls", "bash"],
    userPrompt: integrationPrompt,
    appendSystemPrompt: SUBAGENT_SYSTEM_PROMPT,
  });

  if (integrationRes.exitCode !== 0) {
    throw new Error(`Integration subagent failed (exit ${integrationRes.exitCode}). ${integrationRes.stderr}`);
  }

  const planAfter = await fs.readFile(state.planPath, "utf8");
  const changed = countChangedLinesBetween(planBefore, planAfter);

  state.reviewLog.push({
    round,
    model: `integrate:${renderModel(integrationModel)}`,
    applied: true,
    changedLines: changed,
  });

  if (changed < 10) state.consecutiveSmallRounds++;
  else state.consecutiveSmallRounds = 0;

  if (state.consecutiveSmallRounds >= 2) state.converged = true;

  ctx.ui.setStatus(
    "flywheel",
    state.converged ? `Converged (round ${round})` : `Round ${round} done (changed lines ~${changed})`,
  );
}

type WizardAction =
  | { type: "exit"; state: Partial<FlywheelState> }
  | { type: "save_plan"; state: Partial<FlywheelState> }
  | { type: "generate_plan"; state: Partial<FlywheelState> }
  | { type: "configure_models"; state: Partial<FlywheelState> }
  | { type: "run_round"; state: Partial<FlywheelState> }
  | { type: "run_phase3"; state: Partial<FlywheelState> }
  | { type: "run_phase4"; state: Partial<FlywheelState> }
  | { type: "run_phase5"; state: Partial<FlywheelState> }
  | { type: "run_phase6"; state: Partial<FlywheelState> }
  | { type: "run_reanchor"; state: Partial<FlywheelState> }
  | { type: "run_commit"; state: Partial<FlywheelState> }
  | { type: "noop"; state: Partial<FlywheelState> };

class TextViewer implements Component {
  private scroll = 0;
  private content = "Loading...";
  private cachedWidth?: number;
  private cachedLines?: string[];

  private headings: { index: number; label: string }[] = [];
  private headingPos = 0;
  private lastWrappedLen = 0;
  private lastBodyH = 0;

  constructor(
    private tui: TUI,
    private theme: any,
    private title: string,
    private contentProvider: () => Promise<string> | string,
    private onClose: () => void,
  ) {
    // Fire and forget.
    void this.reload();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  private requestRender() {
    (this.tui as any).requestRender?.();
  }

  async reload() {
    this.content = "Loading...";
    this.scroll = 0;
    this.invalidate();
    this.requestRender();

    try {
      const next = await this.contentProvider();
      this.content = (next ?? "").toString();
    } catch (e: any) {
      this.content = `Failed to load content: ${e?.message ?? String(e)}`;
    }

    this.invalidate();
    this.requestRender();
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.onClose();
      return;
    }

    if (data === "r" || data === "R") {
      void this.reload();
      return;
    }

    const bodyH = this.lastBodyH || 20;
    const maxScroll = Math.max(0, this.lastWrappedLen - bodyH);

    if (matchesKey(data, Key.tab) && this.headings.length > 0) {
      this.headingPos = (this.headingPos + 1) % this.headings.length;
      this.scroll = Math.max(0, Math.min(this.headings[this.headingPos].index, maxScroll));
      this.invalidate();
      this.requestRender();
      return;
    }

    if (matchesKey(data, Key.shift("tab")) && this.headings.length > 0) {
      this.headingPos = (this.headingPos - 1 + this.headings.length) % this.headings.length;
      this.scroll = Math.max(0, Math.min(this.headings[this.headingPos].index, maxScroll));
      this.invalidate();
      this.requestRender();
      return;
    }

    if (matchesKey(data, Key.up)) this.scroll = Math.max(0, this.scroll - 1);
    if (matchesKey(data, Key.down)) this.scroll = Math.min(maxScroll, this.scroll + 1);
    if (matchesKey(data, Key.pageUp)) this.scroll = Math.max(0, this.scroll - bodyH);
    if (matchesKey(data, Key.pageDown)) this.scroll = Math.min(maxScroll, this.scroll + bodyH);

    this.invalidate();
    this.requestRender();
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    const termH = (this.tui as any)?.terminal?.rows ?? 40;
    const maxH = Math.max(10, Math.floor(termH * 0.8));

    const innerWidth = Math.max(10, width - 2);
    const wrapped = wrapTextWithAnsi(this.content, innerWidth - 2);

    const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "").replace(/\u001b_pi:c\u0007/g, "");

    // Extract markdown headings (## ...) for Tab/Shift+Tab navigation.
    this.headings = [];
    for (let i = 0; i < wrapped.length; i++) {
      const line = stripAnsi(wrapped[i]).trimEnd();
      const m = line.match(/^(#{1,6})\s+(.*)$/);
      if (m) {
        const level = m[1].length;
        const label = m[2].trim();
        const indent = level > 1 ? "  ".repeat(level - 1) : "";
        this.headings.push({ index: i, label: `${indent}${label}` });
      }
    }
    if (this.headingPos >= this.headings.length) this.headingPos = 0;

    const bodyH = Math.max(4, maxH - 7);
    this.lastWrappedLen = wrapped.length;
    this.lastBodyH = bodyH;

    const maxScroll = Math.max(0, wrapped.length - bodyH);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));

    const top = "┌" + "─".repeat(innerWidth) + "┐";
    const bottom = "└" + "─".repeat(innerWidth) + "┘";

    const title = truncateToWidth(this.theme.fg("accent", ` ${this.title} `), innerWidth, "...", false);
    const scrollInfo = this.theme.fg(
      "dim",
      `Lines ${wrapped.length === 0 ? 0 : this.scroll + 1}-${Math.min(this.scroll + bodyH, wrapped.length)} / ${wrapped.length}  (↑↓ PgUp/PgDn, Tab/Shift+Tab headings, r reload, Esc close)`,
    );

    const lines: string[] = [];
    lines.push(top);
    lines.push(`│${truncateToWidth(title, innerWidth, "...", true)}│`);
    lines.push(`│${truncateToWidth(this.theme.fg("dim", "─".repeat(innerWidth)), innerWidth, "...", true)}│`);

    const slice = wrapped.slice(this.scroll, this.scroll + bodyH);
    for (let i = 0; i < bodyH; i++) {
      const ln = slice[i] ?? "";
      lines.push(`│${truncateToWidth(ln, innerWidth, "...", true)}│`);
    }

    lines.push(`│${truncateToWidth(scrollInfo, innerWidth, "...", true)}│`);
    lines.push(bottom);

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}

async function showWizard(ctx: ExtensionCommandContext, state: FlywheelState): Promise<WizardAction> {
  if (!ctx.hasUI) return { type: "exit", state: {} };

  return await ctx.ui.custom<WizardAction>((tui, theme, _kb, done) => {
    const editorTheme: EditorTheme = {
      borderColor: (s) => theme.fg("accent", s),
      selectList: {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("dim", t),
        noMatch: (t) => theme.fg("warning", t),
      },
    };

    // Local mutable copies
    let phase: FlywheelPhase = state.phase;
    let sectionIndex = state.sectionIndex;
    const answers: Record<string, string> = { ...state.answers };

    const editor = new Editor(tui, editorTheme);
    editor.setText(answers[SECTIONS[sectionIndex].id] || "");

    const phases: { id: FlywheelPhase; title: string }[] = [
      { id: 0, title: "Phase 0: Prereqs" },
      { id: 1, title: "Phase 1: Draft" },
      { id: 2, title: "Phase 2: Refine" },
      { id: 3, title: "Phase 3: Beads" },
      { id: 4, title: "Phase 4: Beads QA" },
      { id: 5, title: "Phase 5: Swarm" },
      { id: 6, title: "Phase 6: Review" },
    ];

    function persistEditor() {
      const currentId = SECTIONS[sectionIndex].id;
      answers[currentId] = editor.getText();
    }

    function finish(type: WizardAction["type"]) {
      persistEditor();
      done({
        type,
        state: {
          phase,
          sectionIndex,
          answers,
        },
      } as WizardAction);
    }

    function moveSection(delta: number) {
      persistEditor();
      sectionIndex = Math.max(0, Math.min(SECTIONS.length - 1, sectionIndex + delta));
      editor.setText(answers[SECTIONS[sectionIndex].id] || "");
      tui.requestRender();
    }

    function setPhase(p: FlywheelPhase) {
      persistEditor();
      phase = p;
      tui.requestRender();
    }

    function openTextViewer(title: string, contentProvider: () => Promise<string> | string) {
      const viewer = new TextViewer(
        tui as unknown as TUI,
        theme,
        title,
        contentProvider,
        () => {
          // Close topmost overlay.
          (tui as any).hideOverlay?.();
          tui.requestRender();
        },
      );
      (tui as any).showOverlay?.(viewer, { width: "85%", maxHeight: "85%", anchor: "center", margin: 2 });
      tui.requestRender();
    }

    return {
      wantsKeyRelease: false,
      focused: true,
      invalidate() {},
      handleInput(data: string) {
        // Global keys
        if (matchesKey(data, Key.escape)) return finish("exit");
        if (matchesKey(data, Key.ctrl("s"))) return finish("save_plan");
        if (matchesKey(data, Key.ctrl("g")) && phase === 1) return finish("generate_plan");
        if (matchesKey(data, Key.ctrl("m"))) return finish("configure_models");
        if (matchesKey(data, Key.ctrl("a"))) return finish("run_reanchor");
        if (matchesKey(data, Key.ctrl("k"))) return finish("run_commit");
        if (matchesKey(data, Key.ctrl("q")) && phase === 1) {
          const sec = SECTIONS[sectionIndex];
          openTextViewer(`Phase 1 — ${sec.title} (prompt)`, () => sec.prompt);
          return;
        }

        if (matchesKey(data, Key.ctrl("e"))) {
          persistEditor();
          openTextViewer(`PLAN.md — ${state.planPath}`, async () => {
            // Prefer on-disk plan if present; otherwise show current in-memory draft.
            try {
              return await fs.readFile(state.planPath, "utf8");
            } catch {
              const tmp: FlywheelState = { ...state, answers: { ...answers } };
              const generated = buildPlanMarkdown(tmp).trimEnd() + "\n";
              return (
                generated +
                "\n" +
                "(Note: PLAN.md does not exist yet in this directory. Use Ctrl+G in Phase 1 to draft it via Flywheel.)\n"
              );
            }
          });
          return;
        }

        if (matchesKey(data, Key.ctrl("1"))) return setPhase(1);
        if (matchesKey(data, Key.ctrl("2"))) return setPhase(2);
        if (matchesKey(data, Key.ctrl("3"))) return setPhase(3);
        if (matchesKey(data, Key.ctrl("4"))) return setPhase(4);
        if (matchesKey(data, Key.ctrl("5"))) return setPhase(5);
        if (matchesKey(data, Key.ctrl("6"))) return setPhase(6);

        // Phase-specific
        if (phase === 1) {
          if (matchesKey(data, Key.tab)) return moveSection(+1);
          if (matchesKey(data, Key.shift("tab"))) return moveSection(-1);
          editor.handleInput(data);
          tui.requestRender();
          return;
        }

        if (phase === 2) {
          if (matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("r"))) return finish("run_round");
          return;
        }

        if (phase === 3) {
          if (matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("r"))) return finish("run_phase3");
          return;
        }

        if (phase === 4) {
          if (matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("r"))) return finish("run_phase4");
          return;
        }

        if (phase === 5) {
          if (matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("r"))) return finish("run_phase5");
          return;
        }

        if (phase === 6) {
          if (matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("r"))) return finish("run_phase6");
          return;
        }
      },
      render(width: number): string[] {
        // Focus the text editor only when we're in the interview phase.
        editor.focused = phase === 1;

        const leftWidth = Math.min(28, Math.max(18, Math.floor(width * 0.30)));
        const sep = " │ ";
        const rightWidth = Math.max(20, width - leftWidth - sep.length);

        const lines: string[] = [];

        const header = `Flywheel Wizard  |  ${state.planPath}  |  rounds: ${state.roundsRun}  |  ${state.converged ? "CONVERGED" : ""}`;
        lines.push(truncateToWidth(theme.fg("accent", header), width));
        lines.push(truncateToWidth(theme.fg("dim", "─".repeat(width)), width));

        const maxBodyLines = 18;

        // Build left nav
        const left: string[] = [];
        left.push(theme.fg("muted", "Phases"));
        for (const p of phases) {
          const active = p.id === phase;
          const t = active ? theme.fg("accent", `> ${p.title}`) : `  ${p.title}`;
          left.push(t);
        }
        left.push("");
        left.push(theme.fg("muted", "Keys"));
        left.push("Esc  exit");
        left.push("Ctrl+S save notes");
        left.push("Ctrl+G draft PLAN (Flywheel)");
        left.push("Ctrl+M models");
        left.push("Ctrl+A re-anchor now");
        left.push("Ctrl+K commit/push step");
        left.push("Ctrl+1-6 phases");
        left.push("Enter/Ctrl+R run phase action");
        left.push("Ctrl+Q view prompt");
        left.push("Ctrl+E view PLAN.md");

        // Build right content
        const right: string[] = [];
        if (phase === 0) {
          right.push(theme.fg("muted", "Phase 0: prerequisites (manual)"));
          right.push("");
          right.push(...wrapTextWithAnsi("Ensure AGENTS.md exists and beads tooling is ready.", rightWidth));
        } else if (phase === 1) {
          const sec = SECTIONS[sectionIndex];
          right.push(theme.fg("accent", `Phase 1: Draft plan interview (${sectionIndex + 1}/${SECTIONS.length})`));
          right.push("");
          right.push(theme.fg("muted", `${sec.title}`));
          right.push(...wrapTextWithAnsi(sec.prompt, rightWidth));
          right.push("");
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Tab/Shift+Tab to move sections. Ctrl+S saves notes. Ctrl+G drafts PLAN.md via Flywheel prompt."), rightWidth));
          right.push("");
          right.push(...editor.render(rightWidth));
        } else if (phase === 2) {
          right.push(theme.fg("accent", "Phase 2: Refine plan (multi-model subagents)"));
          right.push("");
          right.push(`Models:`);
          for (const m of state.critiqueModels) right.push(`- ${m.provider}/${m.id}`);
          right.push("");
          right.push(`Plan convergence streak: ${state.consecutiveSmallRounds}`);
          right.push(`Plan converged: ${state.converged ? "yes" : "no"}`);
          right.push("");
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Enter/Ctrl+R: run critique → merge → integrate subagent round."), rightWidth));
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Ctrl+M: reconfigure critique models."), rightWidth));
        } else if (phase === 3) {
          right.push(theme.fg("accent", "Phase 3: Convert PLAN.md to beads (br)"));
          right.push("");
          right.push(`PLAN: ${state.planPath}`);
          right.push(`beads initialized: ${state.beadsInitialized ? "yes" : "no"}`);
          right.push(`beads generated: ${state.beadsGenerated ? "yes" : "no"}`);
          right.push("");
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Enter/Ctrl+R: run plan-to-beads conversion prompt in a fresh subagent."), rightWidth));
          right.push(...wrapTextWithAnsi(theme.fg("dim", "The subagent maps flywheel 'bd' instructions to br (beads_rust)."), rightWidth));
        } else if (phase === 4) {
          right.push(theme.fg("accent", "Phase 4: QA beads (br + bv robot flags)"));
          right.push("");
          right.push(`QA passes: ${state.beadsQaPasses}`);
          right.push(`Stable signature streak: ${state.beadsQaStableStreak}`);
          right.push(`QA converged: ${state.beadsQaConverged ? "yes" : "no"}`);
          right.push("");
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Enter/Ctrl+R: run one beads QA pass in a fresh subagent."), rightWidth));
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Convergence is detected from repeated bv/br robot signal signatures."), rightWidth));
        } else if (phase === 5) {
          right.push(theme.fg("accent", "Phase 5: Implement with agent swarm"));
          right.push("");
          right.push(`Swarm runs: ${state.swarmRuns}`);
          right.push(`Models in swarm set: ${state.critiqueModels.length}`);
          right.push("");
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Enter/Ctrl+R: launch bounded swarm burst subagents using marching-orders template."), rightWidth));
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Subagents read AGENTS.md + README.md, use bv robot triage, and execute beads via br."), rightWidth));
        } else {
          right.push(theme.fg("accent", "Phase 6: Fresh-eyes review loops"));
          right.push("");
          right.push(`Review passes: ${state.reviewPasses}`);
          right.push(`Stable signature streak: ${state.reviewStableStreak}`);
          right.push(`Review converged: ${state.reviewConverged ? "yes" : "no"}`);
          right.push("");
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Enter/Ctrl+R: run one self-review + cross-review subagent pass."), rightWidth));
          right.push(...wrapTextWithAnsi(theme.fg("dim", "Converges when two consecutive passes produce identical repo signal signatures."), rightWidth));
        }

        // Compose two columns
        for (let i = 0; i < maxBodyLines; i++) {
          const l = left[i] ?? "";
          const r = right[i] ?? "";
          // Pad left column using ANSI-aware width calculation.
          const ll = truncateToWidth(l, leftWidth, "...", true);
          const rr = truncateToWidth(r, rightWidth);
          lines.push(ll + sep + rr);
        }

        if (width < 4) {
          return lines.map((ln) => truncateToWidth(ln, width));
        }

        const innerWidth = width - 2;
        const top = "┌" + "─".repeat(innerWidth) + "┐";
        const bottom = "└" + "─".repeat(innerWidth) + "┘";

        const framed = [
          top,
          ...lines.map((ln) => `│${truncateToWidth(ln, innerWidth, "...", true)}│`),
          bottom,
        ];

        return framed;
      },
    };
  }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" } });
}

export default function flywheelWizard(pi: ExtensionAPI) {
  let state: FlywheelState | undefined;

  pi.on("session_start", async (_event, ctx) => {
    state = defaultState(ctx.cwd);

    // Restore from last persisted entry, if present.
    for (const entry of ctx.sessionManager.getEntries() as any[]) {
      if (entry?.type === "custom" && entry?.customType === STATE_CUSTOM_TYPE && entry?.data) {
        state = { ...state, ...entry.data } as FlywheelState;
      }
    }

    // Keep plan path aligned to cwd unless user explicitly changed it.
    if (!state.planPath) state.planPath = path.join(ctx.cwd, "PLAN.md");
  });

  pi.registerCommand("flywheel", {
    description: "Open the Flywheel wizard (Phases 1-6 with subagent orchestration)",
    handler: async (_args: string | undefined, ctx: ExtensionCommandContext) => {
      state = state ?? defaultState(ctx.cwd);
      state.planPath = state.planPath || path.join(ctx.cwd, "PLAN.md");

      // Ensure we have a review log placeholder.
      if (state.reviewLog.length === 0) {
        // no-op
      }

      while (true) {
        const action = await showWizard(ctx, state);
        state = { ...state, ...action.state } as FlywheelState;

        try {
          if (action.type === "exit") break;
          if (action.type === "save_plan") {
            ctx.ui.notify("Interview answers saved in session state. Use Ctrl+G for Flywheel plan drafting.", "info");
          }
          if (action.type === "generate_plan") {
            await runPlanDrafting(ctx, state);
            ctx.ui.notify(`Drafted ${state.planPath}`, "info");
          }
          if (action.type === "configure_models") {
            await configureModels(ctx, state);
            ctx.ui.notify(`Models set: ${state.critiqueModels.map((m) => `${m.provider}/${m.id}`).join(", ")}`, "info");
          }
          if (action.type === "run_round") {
            await runRefinementRound(pi, ctx, state);
            ctx.ui.notify(`Refinement round ${state.roundsRun} complete`, "info");
          }
          if (action.type === "run_phase3") {
            await runPhase3BeadsConversion(ctx, state);
            ctx.ui.notify("Phase 3 conversion complete", "info");
          }
          if (action.type === "run_phase4") {
            await runPhase4BeadsQa(ctx, state);
            ctx.ui.notify(`Phase 4 QA pass ${state.beadsQaPasses} complete`, "info");
          }
          if (action.type === "run_phase5") {
            await runPhase5Swarm(ctx, state);
            ctx.ui.notify(`Phase 5 swarm run ${state.swarmRuns} complete`, "info");
          }
          if (action.type === "run_phase6") {
            await runPhase6ReviewPass(ctx, state);
            ctx.ui.notify(`Phase 6 review pass ${state.reviewPasses} complete`, "info");
          }
          if (action.type === "run_reanchor") {
            await runManualReanchor(ctx, state);
            ctx.ui.notify("Re-anchor complete", "info");
          }
          if (action.type === "run_commit") {
            await runCommitPackaging(ctx, state);
            ctx.ui.notify("Commit/push step complete", "info");
          }
        } finally {
          // Persist state in session.
          pi.appendEntry(STATE_CUSTOM_TYPE, state);
        }
      }
    },
  });
}
