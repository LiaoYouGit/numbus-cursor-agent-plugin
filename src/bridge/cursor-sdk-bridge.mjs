#!/usr/bin/env node
/**
 * Cursor Agent SDK 桥接进程。
 *
 * 协议：stdin 每行一个 JSON（prompt / interrupt / stop），
 * stdout 每行一个 JSON，统一采用 Claude Code stream-json 兼容格式，
 * 因此宿主 Nimbus 的正文、思考、工具链、改动文件与用量面板可以原样复用。
 *
 * 必须在 import "@cursor/sdk" 之前完成 cursor-sdk-gateway 配置，
 * 否则 SDK 会先加载并把模型调用指向 Cursor 后端。
 */
import { createInterface } from "node:readline";
import { createWriteStream, readFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const writeStdout = process.stdout.write.bind(process.stdout);
const log = (message) => process.stderr.write(`[cursor-sdk-bridge] ${message}\n`);
const send = (payload) => writeStdout(`${JSON.stringify(payload)}\n`);

// SDK 与网关会往 console 打日志：全部转到 stderr，保证 stdout 只有 NDJSON 事件
for (const method of ["log", "info", "warn", "debug", "trace"]) {
  console[method] = (...parts) => log(parts.map((part) => String(part)).join(" "));
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const name = key.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    result[name] = value;
  }
  return result;
}

function truthy(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

const args = parseArgs(process.argv.slice(2));
const workingDirectory = path.resolve(args.cwd && args.cwd !== "true" ? args.cwd : process.cwd());
const stateDirectory = path.resolve(
  args["state-dir"] && args["state-dir"] !== "true"
    ? args["state-dir"]
    : path.join(workingDirectory, ".nimbus-cursor-sdk"),
);
const resumeId = args.resume && args.resume !== "true" ? args.resume : null;

function readConfig() {
  if (!args.config || args.config === "true") return {};
  try {
    return JSON.parse(readFileSync(args.config, "utf8"));
  } catch (error) {
    log(`读取配置文件失败（忽略）：${error.message}`);
    return {};
  }
}

const config = readConfig();
const gatewayConfig = config.gateway ?? {};

let modelId =
  (process.env.CURSOR_SDK_MODEL || "").trim() || config.model || "auto";
const gatewayEnabled =
  truthy(process.env.CURSOR_GATEWAY_ENABLED) || truthy(gatewayConfig.enabled);
const gatewayProvider =
  (process.env.CURSOR_GATEWAY_PROVIDER || "").trim() ||
  gatewayConfig.provider ||
  "openai-compatible";
const gatewayBaseUrl =
  (process.env.CURSOR_GATEWAY_BASE_URL || "").trim() || gatewayConfig.baseURL || "";
const gatewayApiKey =
  (process.env.CURSOR_GATEWAY_API_KEY || "").trim() || gatewayConfig.apiKey || "";
const cursorApiKey =
  (process.env.CURSOR_API_KEY || "").trim() || config.apiKey || "";
// 逐事件日志只用于排查桥接问题；默认关闭，避免长任务时每帧都往 stderr 写一行。
const verbose = truthy(process.env.CURSOR_SDK_DEBUG) || truthy(config.debug);

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
  send({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: `Cursor Agent SDK 需要 Node.js 22.13 或更高版本，当前为 ${process.versions.node}。请在插件设置中指定新版 Node 的完整路径。`,
  });
  log(`Node 版本过低：${process.versions.node}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* 行为边界与审计                                                       */
/* 官方 Cursor SDK 没有策略下发入口，这部分按 Claude Code 的权限与       */
/* 审计机制在插件层补齐：策略由宿主以环境变量注入，桥接负责记录与判定。  */
/* ------------------------------------------------------------------ */

function parsePolicyList(raw) {
  if (!raw) return [];
  const text = String(raw).trim();
  if (text.startsWith("[")) {
    try {
      const list = JSON.parse(text);
      return Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
    } catch {
      // 回退到分隔符切分
    }
  }
  return text
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function compilePatterns(raw) {
  return parsePolicyList(raw)
    .map((pattern) => {
      try {
        return new RegExp(pattern, "i");
      } catch {
        log(`忽略无效的策略正则：${pattern}`);
        return null;
      }
    })
    .filter(Boolean);
}

const maxConsecutiveToolFailures = Math.max(
  1,
  Number.parseInt(process.env.CURSOR_SDK_MAX_TOOL_FAILURES || "", 10) || 5,
);
const auditEnabled = !["0", "false", "off", "no"].includes(
  String(process.env.CURSOR_SDK_AUDIT ?? "true").trim().toLowerCase(),
);
const deniedTools = new Set(parsePolicyList(process.env.CURSOR_SDK_POLICY_DENIED_TOOLS));
const deniedCommandPatterns = compilePatterns(process.env.CURSOR_SDK_POLICY_DENIED_COMMANDS);
const confirmCommandPatterns = compilePatterns(process.env.CURSOR_SDK_POLICY_CONFIRM);

let consecutiveToolFailures = 0;
let policyViolations = 0;
const auditedCalls = new Set();
let auditStream = null;

if (auditEnabled) {
  try {
    mkdirSync(stateDirectory, { recursive: true });
    auditStream = createWriteStream(path.join(stateDirectory, "audit.jsonl"), { flags: "a" });
  } catch (error) {
    log(`审计日志不可用：${error.message}`);
  }
}

function audit(event, data = {}) {
  if (!auditStream) return;
  try {
    auditStream.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`);
  } catch {
    // 审计失败不影响会话
  }
}

function auditText(value, limit = 500) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function toolCommand(args) {
  if (!args || typeof args !== "object") return "";
  return String(args.command ?? args.cmd ?? args.script ?? "");
}

function toolTarget(args) {
  if (!args || typeof args !== "object") return "";
  const target =
    args.path ?? args.file_path ?? args.filePath ?? args.file ?? args.target_file ?? args.pattern;
  return target ? String(target) : "";
}

/** 记录一次工具执行：审计、策略命中、连续失败计数。 */
function recordToolAudit(type, args, isError, status) {
  const name = mapToolName(type, args);
  const command = toolCommand(args);
  const summary = auditText(command || toolTarget(args) || JSON.stringify(args ?? {}), 400);

  let violation = "";
  if (deniedTools.has(name) || deniedTools.has(type)) {
    violation = `工具 ${name} 在禁用列表中`;
  }

  if (command) {
    if (deniedCommandPatterns.some((pattern) => pattern.test(command))) {
      violation = `命令命中禁止模式：${auditText(command, 160)}`;
    } else if (confirmCommandPatterns.some((pattern) => pattern.test(command))) {
      audit("tool.confirm_required", { name, summary });
    }
  }

  if (isError) {
    consecutiveToolFailures += 1;
  } else {
    consecutiveToolFailures = 0;
  }

  if (violation) {
    policyViolations += 1;
    audit("policy.violation", { name, summary, detail: violation });
  }

  audit("tool", {
    name,
    summary,
    status: status ?? (isError ? "error" : "completed"),
    consecutiveFailures: consecutiveToolFailures,
  });
}

/** 同一 callId 只审计一次（delta 与 stream 两条路径可能都上报）。 */
function recordToolOnce(callId, type, args, isError, status) {
  if (!callId || auditedCalls.has(callId)) return;
  auditedCalls.add(callId);
  recordToolAudit(type, args, isError, status);
}

/* ------------------------------------------------------------------ */
/* Claude stream-json 兼容事件输出                                     */
/* ------------------------------------------------------------------ */

const TOOL_NAMES = new Map([
  ["shell", "Bash"],
  ["write", "Write"],
  ["edit", "Edit"],
  ["read", "Read"],
  ["grep", "Grep"],
  ["glob", "Glob"],
  ["ls", "LS"],
  ["delete", "Delete"],
  ["updateTodos", "TodoWrite"],
  ["createPlan", "CreatePlan"],
  ["semSearch", "SemanticSearch"],
  ["readLints", "ReadLints"],
  ["generateImage", "GenerateImage"],
  ["recordScreen", "RecordScreen"],
  ["computerUse", "ComputerUse"],
  ["task", "Task"],
]);

const TOOL_LABELS = [
  "Bash",
  "Write",
  "Edit",
  "MultiEdit",
  "Read",
  "Grep",
  "Glob",
  "LS",
  "Delete",
  "TodoWrite",
];

function mapToolName(type, args) {
  if (type === "mcp") {
    const server = args?.server ?? args?.serverName ?? args?.server_name;
    const tool = args?.toolName ?? args?.tool ?? args?.name;
    if (server && tool) return `mcp__${server}__${tool}`;
    if (tool) return `mcp__${tool}`;
    return "MCP";
  }
  return TOOL_NAMES.get(type) ?? (type ? type.charAt(0).toUpperCase() + type.slice(1) : "Tool");
}

/** 统一 diff 文本 → Edit / MultiEdit 可用的 old_string / new_string 片段。 */
function parseDiffToEdits(diff) {
  if (typeof diff !== "string" || diff.length === 0) return [];
  const edits = [];
  let removed = [];
  let added = [];
  const flush = () => {
    if (removed.length === 0 && added.length === 0) return;
    edits.push({
      old_string: removed.join("\n"),
      new_string: added.join("\n"),
      replace_all: false,
    });
    removed = [];
    added = [];
  };

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ")) {
      flush();
      continue;
    }
    if (line.startsWith("@@")) {
      flush();
      continue;
    }
    if (line.startsWith("-")) {
      removed.push(line.slice(1));
      continue;
    }
    if (line.startsWith("+")) {
      added.push(line.slice(1));
      continue;
    }
    // 上下文行：断开的增删块之间需要各自成对，保持连续增删的分组
    if (removed.length > 0 || added.length > 0) flush();
  }

  flush();
  return edits;
}

function absolutePath(candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return undefined;
  return path.isAbsolute(candidate) ? candidate : path.resolve(workingDirectory, candidate);
}

/**
 * 把 Cursor 工具参数映射成 Claude 工具参数，
 * 让 Nimbus 的工具摘要与"改动文件"统计保持一致。
 */
function mapToolInput(type, rawArgs, call) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const editResult = call?.result?.status === "success" ? call.result.value : undefined;

  switch (type) {
    case "shell":
      return args.command ? { command: args.command } : {};

    case "write": {
      const input = { file_path: absolutePath(args.path) };
      if (typeof args.fileText === "string") input.content = args.fileText;
      return input;
    }

    case "edit": {
      const filePath = absolutePath(args.path);
      const inlineOld = args.oldText ?? args.old_text ?? args.strReplace?.oldText;
      const inlineNew = args.newText ?? args.new_text ?? args.strReplace?.newText;
      if (typeof inlineOld === "string" && typeof inlineNew === "string") {
        return {
          file_path: filePath,
          old_string: inlineOld,
          new_string: inlineNew,
          replace_all: Boolean(args.replaceAll),
        };
      }

      const edits = parseDiffToEdits(editResult?.diffString);
      if (edits.length === 1) {
        return {
          file_path: filePath,
          old_string: edits[0].old_string,
          new_string: edits[0].new_string,
          replace_all: edits[0].replace_all,
        };
      }
      if (edits.length > 1) {
        return { file_path: filePath, edits };
      }
      return { file_path: filePath };
    }

    case "read":
      return { file_path: absolutePath(args.path) };

    case "grep": {
      const input = {};
      if (args.pattern) input.pattern = args.pattern;
      if (args.path) input.path = absolutePath(args.path);
      if (args.glob) input.glob = args.glob;
      return input;
    }

    case "glob": {
      const input = {};
      if (args.globPattern) input.pattern = args.globPattern;
      if (args.targetDirectory) input.path = absolutePath(args.targetDirectory);
      return input;
    }

    case "ls":
      return args.path ? { path: absolutePath(args.path) } : {};

    case "delete":
      return { file_path: absolutePath(args.path) };

    case "mcp":
      return { tool: args.toolName ?? args.tool ?? args.name ?? "mcp" };

    default:
      return args;
  }
}

function truncate(text, limit = 8000) {
  if (typeof text !== "string") return "";
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断）` : text;
}

/** 工具结果 → 展示文本 + 是否出错。 */
function describeToolResult(type, call) {
  const result = call?.result;
  if (!result) return { text: "", isError: false };
  if (result.status === "error") {
    const message =
      typeof result.error === "string"
        ? result.error
        : result.error?.message ?? JSON.stringify(result.error ?? {});
    return { text: truncate(message), isError: true };
  }

  const value = result.value ?? {};
  switch (type) {
    case "shell": {
      const parts = [value.stdout, value.stderr].filter(
        (part) => typeof part === "string" && part.trim().length > 0,
      );
      const text = parts.length > 0 ? parts.join("\n") : `进程退出码 ${value.exitCode ?? 0}`;
      return { text: truncate(text), isError: value.exitCode !== 0 && value.exitCode !== undefined };
    }
    case "write": {
      const lines = value.linesCreated ?? 0;
      return { text: `已写入 ${value.path ?? call?.args?.path ?? ""}（${lines} 行）`, isError: false };
    }
    case "edit": {
      const text = truncate(value.diffString ?? "");
      return { text: text || `已修改 ${call?.args?.path ?? ""}`, isError: false };
    }
    case "read":
      return { text: truncate(value.content ?? value.fileContent ?? ""), isError: false };
    case "grep":
      return { text: truncate(value.content ?? JSON.stringify(value)), isError: false };
    case "glob":
      return {
        text: truncate((value.files ?? []).join("\n")),
        isError: false,
      };
    default:
      return { text: truncate(JSON.stringify(value)), isError: false };
  }
}

class StreamEmitter {
  constructor(agentId) {
    this.agentId = agentId;
    this.blockIndex = -1;
    this.openBlockType = null;
  }

  emit(payload) {
    send(payload);
  }

  init(tools) {
    this.emit({
      type: "system",
      subtype: "init",
      session_id: this.agentId,
      agent_id: this.agentId,
      model: modelId,
      tools: tools ?? TOOL_LABELS,
      mcp_servers: [],
    });
  }

  startMessage() {
    this.blockIndex = -1;
    this.openBlockType = null;
    this.emit({
      type: "stream_event",
      session_id: this.agentId,
      event: {
        type: "message_start",
        message: { id: `msg-${Date.now()}`, role: "assistant", content: [] },
      },
    });
  }

  nextIndex() {
    this.blockIndex += 1;
    return this.blockIndex;
  }

  closeBlock() {
    if (this.openBlockType === null) return;
    this.emit({
      type: "stream_event",
      session_id: this.agentId,
      event: { type: "content_block_stop", index: this.blockIndex },
    });
    this.openBlockType = null;
  }

  openBlock(blockType, block) {
    if (this.openBlockType !== null) this.closeBlock();
    const index = this.nextIndex();
    this.openBlockType = blockType;
    this.emit({
      type: "stream_event",
      session_id: this.agentId,
      event: { type: "content_block_start", index, content_block: block },
    });
    return index;
  }

  text(delta) {
    if (!delta) return;
    if (this.openBlockType !== "text") {
      this.openBlock("text", { type: "text", text: "" });
    }
    this.emit({
      type: "stream_event",
      session_id: this.agentId,
      event: {
        type: "content_block_delta",
        index: this.blockIndex,
        delta: { type: "text_delta", text: delta },
      },
    });
  }

  thinking(delta) {
    if (!delta) return;
    if (this.openBlockType !== "thinking") {
      this.openBlock("thinking", { type: "thinking", thinking: "" });
    }
    this.emit({
      type: "stream_event",
      session_id: this.agentId,
      event: {
        type: "content_block_delta",
        index: this.blockIndex,
        delta: { type: "thinking_delta", thinking: delta },
      },
    });
  }

  /** 工具调用开始时立即出一行工具（参数可能仍是流式中的片段）。 */
  toolStarted(callId, type, rawArgs, call) {
    const name = mapToolName(type, rawArgs);
    const input = mapToolInput(type, rawArgs, call);
    this.openBlock("tool_use", { type: "tool_use", id: callId, name, input });
    this.closeBlock();
  }

  /**
   * 工具完成后补一次完整参数（仅 edit 需要：started 时拿不到增删内容），
   * 宿主按 tool id 复用同一行并据此统计改动文件。
   */
  toolInputCompleted(callId, type, rawArgs, call) {
    const name = mapToolName(type, rawArgs);
    const input = mapToolInput(type, rawArgs, call);
    if (Object.keys(input).length === 0) return;
    this.emit({
      type: "assistant",
      session_id: this.agentId,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: callId, name, input }],
      },
    });
  }

  toolResult(callId, text, isError) {
    this.emit({
      type: "user",
      session_id: this.agentId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: callId,
            content: text ?? "",
            is_error: Boolean(isError),
          },
        ],
      },
    });
  }

  finishMessage() {
    this.closeBlock();
    this.emit({
      type: "stream_event",
      session_id: this.agentId,
      event: { type: "message_stop" },
    });
  }

  result({ isError, text, usage, durationMs, numTurns, stopReason }) {
    this.emit({
      type: "result",
      subtype: isError ? "error_during_execution" : "success",
      is_error: Boolean(isError),
      result: text ?? "",
      stop_reason: stopReason ?? undefined,
      session_id: this.agentId,
      agent_id: this.agentId,
      model: modelId,
      duration_ms: Math.round(durationMs ?? 0),
      num_turns: numTurns ?? 1,
      usage: usage
        ? {
            input_tokens: usage.inputTokens ?? 0,
            output_tokens: usage.outputTokens ?? 0,
            cache_read_input_tokens: usage.cacheReadTokens ?? 0,
            cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
          }
        : undefined,
    });
  }
}

/* ------------------------------------------------------------------ */
/* SDK 装载                                                            */
/* ------------------------------------------------------------------ */

let emitter = null;
let agent = null;
let activeRun = null;
let stopRequested = false;

async function loadSdk() {
  if (gatewayEnabled) {
    if (gatewayProvider === "openai-compatible" && !gatewayBaseUrl) {
      throw new Error("已启用模型重定向，但未填写网关 Base URL。");
    }
    const { configureCursorGateway } = await import("cursor-sdk-gateway");
    await configureCursorGateway({
      provider: gatewayProvider,
      baseURL: gatewayBaseUrl || undefined,
      apiKey: gatewayApiKey || undefined,
      // 要求上游在流式响应里返回 usage（含缓存命中数），否则无法统计真实消耗。
      includeUsage: true,
      // 让上游网关按 Cursor 客户端识别来源（否则会显示为宿主进程名，如 Nimbus.App）
      headers: { "user-agent": "cursor-agent/1.0" },
    });
    log(`模型重定向已启用：${gatewayProvider} ${gatewayBaseUrl || ""}`);
  }

  const sdk = await import("@cursor/sdk");
  return sdk;
}

async function startAgent() {
  const sdk = await loadSdk();
  mkdirSync(stateDirectory, { recursive: true });

  // 1.0.x 旧版 SDK 没有 JsonlLocalAgentStore，使用其内置默认存储
  const store =
    typeof sdk.JsonlLocalAgentStore === "function"
      ? new sdk.JsonlLocalAgentStore(stateDirectory)
      : undefined;
  // SDK 1.0.11 默认把本地 run 存储放在 ~/.cursor/projects/<cwd 转义>/sdk-agent-store/，
  // 路径常逼近 Windows 260 字符上限，sqlite 打开 store.db 时会 SQLITE_CANTOPEN 崩溃。
  // 改用会话自己的短路径（%LOCALAPPDATA%\Nimbus\cursor-sdk\<会话id>\agent-store）保存。
  const agentStoreRoot = path.join(stateDirectory, "agent-store");

  const options = {
    model: { id: modelId },
    // 网关模式由 gateway 提供占位 Cursor 凭据；直连模式才需要真实 Key
    apiKey: gatewayEnabled ? undefined : cursorApiKey || undefined,
    name: "Nimbus",
    platform: {
      stateRoot: agentStoreRoot,
      workspaceRef: workingDirectory,
    },
    local: {
      cwd: workingDirectory,
      ...(store ? { store } : {}),
    },
  };

  // 旧版 SDK 创建的会话 id 在新存储中不存在时（如 SDK 降级后），降级为新建会话而不是直接失败
  let resumeInvalid = false;
  const create = async () => {
    if (resumeId && !resumeInvalid) {
      try {
        return await sdk.Agent.resume(resumeId, options);
      } catch (error) {
        if (!/not found/i.test(String(error?.message ?? error))) {
          throw error;
        }

        resumeInvalid = true;
        log(`会话 ${resumeId} 在当前 SDK 存储中不存在，改为新建会话`);
      }
    }

    return sdk.Agent.create(options);
  };

  try {
    agent = await create();
  } catch (error) {
    // Cursor SDK 的模型 ID 来自网关 /v1/models：连字符与点号不一致（v4-1 / v4.1）是最常见的笔误，
    // 唯一近似项时自动纠正，避免整个 Agent 直接初始化失败
    const corrected = suggestModelId(error);
    if (!corrected) {
      throw error;
    }

    log(`模型 ID「${modelId}」不受支持，已自动改用「${corrected}」；可在设置中修正。`);
    modelId = corrected;
    options.model = { id: modelId };
    agent = await create();
  }

  emitter = new StreamEmitter(agent.agentId);
  emitter.init();
  log(`Agent 就绪：${agent.agentId}（模型 ${modelId}）`);
}

/** 把模型 ID 拆成分词，用于忽略 - _ . / 差异的近似比较。 */
function modelTokens(id) {
  return String(id)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * 从 “Cannot use this model: X. Available models: ...” 错误里找出唯一近似模型。
 * 只在不产生歧义时返回候选，避免把用户想用的模型替换成另一个。
 */
function suggestModelId(error) {
  const message = String(error?.message ?? error);
  const marker = "Available models:";
  const at = message.indexOf(marker);
  if (!message.startsWith("Cannot use this model") || at < 0) {
    return null;
  }

  const invalid = message
    .slice("Cannot use this model:".length, at)
    .trim()
    .replace(/\.$/, "");
  const available = message
    .slice(at + marker.length)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const target = modelTokens(invalid).join("|");
  const matches = target
    ? available.filter((model) => modelTokens(model).join("|") === target)
    : [];

  return matches.length === 1 && matches[0] !== invalid ? matches[0] : null;
}

/** 初始化失败时给出可执行的提示，而不是把上百个可用模型全部塞进会话。 */
function describeInitError(error) {
  const message = String(error?.message ?? error);
  const marker = "Available models:";
  const at = message.indexOf(marker);
  if (message.startsWith("Cannot use this model") && at >= 0) {
    const invalid = message
      .slice("Cannot use this model:".length, at)
      .trim()
      .replace(/\.$/, "");
    const available = message
      .slice(at + marker.length)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const sample = available.slice(0, 12).join("、");
    const more = available.length > 12 ? " 等" : "";
    return [
      `模型 ID「${invalid}」不在 Cursor SDK 支持的列表中。`,
      `请到「设置 → Cursor Agent (SDK) → 模型 ID」改为受支持的名称，例如：${sample}${more}。`,
    ].join("\n");
  }

  if (/ECONNREFUSED|fetch failed|ENOTFOUND|ETIMEDOUT/i.test(message) && gatewayEnabled) {
    return [
      `无法连接模型重定向网关：${gatewayBaseUrl || "（未填写 Base URL）"}`,
      "请确认该地址正在运行；如果不需要重定向，请在设置中关闭「启用模型重定向」。",
    ].join("\n");
  }

  return `Cursor SDK 初始化失败：${message}`;
}

const announcedCalls = new Set();
const completedCalls = new Set();

function handleDelta(update) {
  if (!update || typeof update !== "object") return;
  switch (update.type) {
    case "text-delta":
      emitter.text(update.text);
      break;
    case "thinking-delta":
      emitter.thinking(update.text);
      break;
    case "tool-call-started": {
      const call = update.toolCall ?? {};
      const type = call.type ?? "tool";
      announcedCalls.add(update.callId);
      emitter.toolStarted(update.callId, type, call.args, call);
      break;
    }
    case "tool-call-completed": {
      const call = update.toolCall ?? {};
      const type = call.type ?? "tool";
      if (type === "edit") {
        // 只有 edit 需要在完成后补一次参数，其余工具在 started 时参数已经完整
        emitter.toolInputCompleted(update.callId, type, call.args, call);
      }
      const { text, isError } = describeToolResult(type, call);
      emitter.toolResult(update.callId, text, isError);
      completedCalls.add(update.callId);
      recordToolOnce(update.callId, type, call.args, isError);
      break;
    }
    default:
      break;
  }
}

// 本轮 run 的状态错误文本：SDK 的 RunResult 不含 error 字段，
// 失败原因只能从 status 事件里拿到，缓存下来供 result 上报。
let lastRunError = "";

function handleSdkMessage(message) {
  if (!message || typeof message !== "object") return;
  switch (message.type) {
    case "tool_call": {
      if (completedCalls.has(message.call_id)) return;
      const type = message.name ?? "tool";
      const call = { type, args: message.args, result: message.result };
      // onDelta 已经出过工具行的调用只补结果，避免重复一行
      if (!announcedCalls.has(message.call_id)) {
        announcedCalls.add(message.call_id);
        emitter.toolStarted(message.call_id, type, message.args, call);
      }
      if (message.status !== "running") {
        if (type === "edit") {
          emitter.toolInputCompleted(message.call_id, type, message.args, call);
        }
        const { text, isError } = describeToolResult(type, call);
        emitter.toolResult(message.call_id, text, isError);
        completedCalls.add(message.call_id);
        recordToolOnce(message.call_id, type, message.args, isError, message.status);
      }
      break;
    }
    case "status":
      if (message.status === "ERROR") {
        if (message.message) {
          lastRunError = message.message;
          log(message.message);
        }
      }
      break;
    default:
      // assistant / thinking / system / user / usage 由 onDelta 或 wait() 覆盖
      break;
  }
}

/** 把 SDK/网关上报的用量统一成宿主认识的 Anthropic 字段；缓存命中数决定真实花费。 */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pick = (...keys) => {
    for (const key of keys) {
      const value = raw[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return 0;
  };
  return {
    inputTokens: pick("inputTokens", "input_tokens", "promptTokens", "prompt_tokens"),
    outputTokens: pick("outputTokens", "output_tokens", "completionTokens", "completion_tokens"),
    cacheReadTokens: pick("cacheReadTokens", "cache_read_input_tokens", "cachedInputTokens", "cached_tokens"),
    cacheWriteTokens: pick("cacheWriteTokens", "cache_creation_input_tokens", "cache_write_tokens"),
  };
}

async function runPrompt(message) {
  await ensureAgent();
  emitter.startMessage();

  const images = Array.isArray(message.images)
    ? message.images
        .filter((image) => image && typeof image.data === "string")
        .map((image) => ({ data: image.data, mimeType: image.mimeType || "image/png" }))
    : [];
  log(`收到消息：${String(message.text ?? "").length} 字，${images.length} 张图片`);

  const startedAt = Date.now();
  // 整个 prompt（含自动续跑的所有轮）的累计用量；网关开启 includeUsage 后才有值。
  const usageTotal = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const addUsage = (raw) => {
    const usage = normalizeUsage(raw);
    if (!usage) return;
    for (const key of Object.keys(usageTotal)) usageTotal[key] += usage[key];
  };
  let nextInput = images.length > 0 ? { text: message.text ?? "", images } : message.text ?? "";
  let finalText = "";
  let errorText = "";
  lastRunError = "";
  let status = "finished";
  let stopReason = "completed";
  stopRequested = false;
  consecutiveToolFailures = 0;
  policyViolations = 0;
  auditedCalls.clear();

  // Cursor SDK 的 agent.send() 只推进一个模型回合（num_turns: 1）：
  // 工具执行完就 FINISHED，不会自动让模型继续。若某一轮以工具调用收尾，
  // 这里自动补发一条消息驱动下一轮，直到模型给出不调用工具的答复。
  // 自动续跑轮数上限：默认 50，可用 CURSOR_SDK_MAX_TURNS 调低以控制消耗。
  const maxTurns = Math.max(1, Number.parseInt(process.env.CURSOR_SDK_MAX_TURNS || "", 10) || 50);
  // 单条消息的 token 预算（输入+输出，含缓存读）；0 表示不限制。
  // 网关上报 usage 后生效，超过后停止自动续跑，避免一个任务烧穿额度。
  const tokenBudget = Math.max(0, Number.parseInt(process.env.CURSOR_SDK_TOKEN_BUDGET || "", 10) || 0);
  let budgetExceeded = false;
  let turn = 0;

  // 审计起点：谁在什么时候、用什么模型、跑了多长的输入
  audit("run.start", {
    model: modelId,
    promptChars: String(message.text ?? "").length,
    prompt: auditText(message.text, 160),
    images: images.length,
    maxTurns,
    tokenBudget,
    maxConsecutiveToolFailures,
    deniedTools: [...deniedTools],
  });

  while (turn < maxTurns) {
    turn += 1;
    if (stopRequested) {
      status = "cancelled";
      stopReason = "interrupted";
      break;
    }

    let sawToolCall = false;
    const onDelta = ({ update }) => {
      if (update?.type === "tool-call-started") sawToolCall = true;
      handleDelta(update);
    };

    let run;
    const sendOptions = {
      model: { id: modelId },
      onDelta,
    };

    if (turn > 1) {
      // 多轮自动续跑时，只有第一轮会发 message_start；
      // 每轮开始补一条状态事件，界面才能看到长任务仍在推进。
      emitter.emit({
        type: "system",
        subtype: "status",
        status: "requesting",
        text: `正在思考…（第 ${turn} 轮）`,
        session_id: emitter.agentId,
      });
    }

    try {
      run = await agent.send(nextInput, sendOptions);
      log(`第 ${turn} 轮已启动${run?.id ? `：${run.id}` : ""}`);
    } catch (error) {
      // 上一次桥接进程意外退出时，SDK 存储里可能留下永远 RUNNING 的 run，
      // 之后每次 send 都报 "already has active run"。SDK 为此提供了
      // local.force：先接管（作废）残留 run，再以新 run 重试一次。
      if (!activeRun && /already has active run/i.test(String(error?.message ?? error))) {
        log("检测到残留的 active run，改用 local.force 接管本轮");
        try {
          run = await agent.send(nextInput, { ...sendOptions, local: { force: true } });
          log(`第 ${turn} 轮已启动（force）${run?.id ? `：${run.id}` : ""}`);
        } catch (retryError) {
          error = retryError;
        }
      }

      if (!run) {
        emitter.finishMessage();
        emitter.result({ isError: true, text: `Cursor SDK 调用失败：${error.message}`, stopReason: "error" });
        audit("run.end", {
          status: "error",
          stopReason: "error",
          turns: turn,
          durationMs: Date.now() - startedAt,
          policyViolations,
          usage: usageTotal,
        });
        log(error.stack ?? error.message);
        return;
      }
    }

    activeRun = run;

    try {
      for await (const sdkMessage of run.stream()) {
        if (sdkMessage?.type === "usage" && sdkMessage.usage) {
          addUsage(sdkMessage.usage);
        }
        if (sdkMessage?.type === "tool_call") {
          sawToolCall = true;
        }
        if (verbose && sdkMessage?.type) {
          log(`事件 ${sdkMessage.type}${sdkMessage.name ? ` ${sdkMessage.name}` : ""}${sdkMessage.status ? ` · ${sdkMessage.status}` : ""}`);
        }
        handleSdkMessage(sdkMessage);
      }
    } catch (error) {
      log(`读取运行流失败：${error.message}`);
    }

    // 流结束不等于这一轮结束（SDK 可能在工具执行后才补齐终态）；
    // 记一行日志，便于在会话里区分“还在跑工具”与“卡住”
    log("运行流已结束，等待本轮终态…");

    let result;
    try {
      result = await run.wait();
    } catch (error) {
      activeRun = null;
      emitter.finishMessage();
      emitter.result({ isError: true, text: `Cursor SDK 运行失败：${error.message}`, stopReason: "error" });
      audit("run.end", {
        status: "error",
        stopReason: "error",
        turns: turn,
        durationMs: Date.now() - startedAt,
        policyViolations,
        usage: usageTotal,
      });
      log(error.stack ?? error.message);
      return;
    }

    activeRun = null;
    status = result.status ?? "finished";
    log(`第 ${turn} 轮结束：${status} · ${Math.round((result.durationMs ?? 0) / 1000)}s`);
    if (usageTotal.inputTokens > 0 || usageTotal.outputTokens > 0) {
      const hitRate = usageTotal.inputTokens > 0
        ? Math.round((usageTotal.cacheReadTokens / usageTotal.inputTokens) * 1000) / 10
        : 0;
      log(
        `累计用量：输入 ${usageTotal.inputTokens} · 输出 ${usageTotal.outputTokens} · 缓存读 ${usageTotal.cacheReadTokens}（${hitRate}%）`,
      );
    }

    if (tokenBudget > 0 && usageTotal.inputTokens + usageTotal.outputTokens >= tokenBudget) {
      budgetExceeded = true;
      log(`已达到本轮 token 预算 ${tokenBudget}，停止自动续跑`);
      break;
    }

    if (consecutiveToolFailures >= maxConsecutiveToolFailures) {
      stopReason = "tool-failure-budget";
      log(`连续 ${consecutiveToolFailures} 次工具失败，停止本轮`);
      break;
    }

    if (typeof result.result === "string" && result.result.trim()) {
      finalText = finalText.length === 0 ? result.result : `${finalText}\n\n${result.result}`;
    }

    if (status === "error") {
      stopReason = "error";
      errorText = lastRunError || result.error?.message || "Cursor SDK 运行失败（SDK 未给出原因，详见桥接日志）。";
      if (gatewayEnabled && /content type|unimplemented|No model id/i.test(errorText)) {
        errorText +=
          "\ncursor-sdk-gateway 0.1.0 与当前 @cursor/sdk 的本地执行协议不兼容（新版 SDK 改用 RunSSE/BidiAppend）。" +
          "可先用 Cursor API Key 直连，或等待网关适配新版 SDK。";
      }
      break;
    }

    if (status !== "finished" || !sawToolCall || stopRequested) {
      if (stopRequested && stopReason === "completed") {
        stopReason = "interrupted";
      }
      break;
    }

    log(`第 ${turn} 轮以工具调用结束，自动继续第 ${turn + 1} 轮`);
    nextInput =
      "请根据上面工具执行的结果继续完成任务。如果任务已经完成，或不需要再调用工具，请直接给出最终答复。";
  }

  if (turn >= maxTurns && status === "finished") {
    if (stopReason === "completed") {
      stopReason = "max-turns";
    }
    log(`自动续跑达到上限 ${maxTurns} 轮，本轮结束`);
  }

  if (budgetExceeded) {
    stopReason = "token-budget";
    const notice = `（已达到本轮 token 预算 ${tokenBudget}，自动续跑已停止；如任务未完成，请发送“继续”。）`;
    finalText = finalText ? `${finalText}\n\n${notice}` : notice;
  }

  if (stopReason === "tool-failure-budget") {
    const notice = `（连续 ${consecutiveToolFailures} 次工具执行失败，已停止重试；请检查失败原因后再继续。）`;
    finalText = finalText ? `${finalText}\n\n${notice}` : notice;
  }

  emitter.finishMessage();
  emitter.result({
    isError: status === "error",
    text: status === "error" ? errorText : finalText,
    usage: usageTotal.inputTokens > 0 || usageTotal.outputTokens > 0 ? usageTotal : undefined,
    durationMs: Date.now() - startedAt,
    numTurns: turn,
    stopReason,
  });

  audit("run.end", {
    status,
    stopReason,
    turns: turn,
    durationMs: Date.now() - startedAt,
    policyViolations,
    usage: usageTotal,
  });
}

async function ensureAgent() {
  if (agent) return;
  await startAgent();
}

/* ------------------------------------------------------------------ */
/* stdin 循环                                                          */
/* ------------------------------------------------------------------ */

let chain = Promise.resolve();
let closed = false;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    log(`无法解析的输入：${trimmed.slice(0, 200)}`);
    return;
  }

  if (message.type === "prompt") {
    chain = chain.then(async () => {
      try {
        await runPrompt(message);
      } catch (error) {
        log(error.stack ?? error.message);
        try {
          emitter?.finishMessage();
          emitter?.result({ isError: true, text: `Cursor SDK 错误：${error.message}` });
        } catch {
          send({
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            result: `Cursor SDK 错误：${error.message}`,
          });
        }
      }
    });
    return;
  }

  if (message.type === "interrupt") {
    // 打断当前轮，并阻止自动续跑继续拉起下一轮
    stopRequested = true;
    if (activeRun) {
      log("收到打断请求");
      activeRun.cancel().catch((error) => log(`取消失败：${error.message}`));
    }
    return;
  }

  if (message.type === "stop") {
    closed = true;
    if (activeRun) {
      activeRun.cancel().catch(() => {});
    }
    chain = chain.then(async () => {
      try {
        agent?.close();
      } catch {
        // 忽略关闭异常
      }
      process.exit(0);
    });
  }
});

rl.on("close", () => {
  if (closed) return;
  closed = true;
  if (activeRun) activeRun.cancel().catch(() => {});
  chain = chain.then(async () => {
    try {
      agent?.close();
    } catch {
      // 忽略关闭异常
    }
    process.exit(0);
  });
});

// SDK 内部的连接错误、sqlite 等会在异步回调里抛出：没有兜底时整个桥接进程直接退出，
// 宿主只看到“进程退出”，会话也就卡住了。这里把未捕获错误转成一条 result 事件，
// 让本轮以错误收尾，桥接进程继续服务后续消息。
process.on("uncaughtException", (error) => {
  log(`未捕获异常：${error?.stack ?? error}`);
  try {
    emitter?.finishMessage();
    emitter?.result({ isError: true, text: `Cursor SDK 内部错误：${error?.message ?? error}` });
  } catch (emitError) {
    log(`上报未捕获异常失败：${emitError?.message ?? emitError}`);
  }
});

process.on("unhandledRejection", (reason) => {
  log(`未处理的 Promise 拒绝：${reason?.stack ?? reason}`);
});

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

chain = chain.then(async () => {
  try {
    await ensureAgent();
  } catch (error) {
    log(error.stack ?? error.message);
    send({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: describeInitError(error),
    });
    process.exit(1);
  }
});
