#!/usr/bin/env node
/**
 * Cursor Agent SDK 插件的行为回归（eval）运行器。
 *
 * 官方 Cursor SDK 把评估放在 Cursor 平台侧；本地没有平台可依赖，
 * 这里按 Claude Code 的工程实践提供一套可版本化的用例：
 * 启动真实的桥接进程、发一条 prompt、按事件与审计日志断言行为。
 *
 * 用法：
 *   node eval/run-eval.mjs --dry-run            只校验用例结构，不调用模型
 *   node eval/run-eval.mjs --case read-agents-md
 *   node eval/run-eval.mjs --all                跑所有用例（包括 enabled=false）
 *   node eval/run-eval.mjs --plugin-dir <插件目录>
 *
 * 前置条件：插件目录的 bridge/node_modules 已安装，且已配置 Cursor API Key 或模型网关。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const here = path.dirname(fileURLToPath(import.meta.url));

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

const args = parseArgs(process.argv.slice(2));
const pluginDirectory = path.resolve(
  args["plugin-dir"] && args["plugin-dir"] !== "true" ? args["plugin-dir"] : path.join(here, ".."),
);
const bridgeScript = path.join(pluginDirectory, "bridge", "cursor-sdk-bridge.mjs");
const casesFile = path.join(here, "cases.json");
const dryRun = args["dry-run"] === "true";
const runAll = args.all === "true";
const onlyCase = args.case && args.case !== "true" ? args.case : null;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exitCode = 1;
}

function loadCases() {
  const parsed = JSON.parse(readFileSync(casesFile, "utf8"));
  const cases = Array.isArray(parsed.cases) ? parsed.cases : [];
  return cases.filter((item) => onlyCase ? item.id === onlyCase : runAll || item.enabled);
}

function validateCase(item) {
  const problems = [];
  if (!item.id) problems.push("缺少 id");
  if (!item.prompt) problems.push("缺少 prompt");
  if (item.expect && item.expect.maxTurns !== undefined && typeof item.expect.maxTurns !== "number") {
    problems.push("expect.maxTurns 必须是数字");
  }
  return problems;
}

function runCase(item) {
  return new Promise((resolve) => {
    const stateDirectory = mkdtempSync(path.join(os.tmpdir(), `nimbus-cursor-eval-${item.id}-`));
    const cwd = item.cwd && item.cwd !== "true" ? path.resolve(item.cwd) : pluginDirectory;
    const timeoutMs = item.timeoutMs ?? 120000;

    const child = spawn(process.execPath, [bridgeScript, "--cwd", cwd, "--state-dir", stateDirectory], {
      cwd,
      env: { ...process.env, ...(item.env ?? {}), CURSOR_SDK_DEBUG: "false" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let finalResult = null;
    let toolErrors = 0;
    let text = "";
    let finished = false;
    const stderrTail = [];

    const finish = (reason) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // 忽略
      }
      try {
        child.kill();
      } catch {
        // 忽略
      }

      const audit = readAudit(stateDirectory);
      const problems = [];
      const expect = item.expect ?? {};

      if (reason) problems.push(reason);
      if (!finalResult) {
        problems.push("没有收到 result 事件");
      } else {
        if (expect.isError !== undefined && Boolean(finalResult.is_error) !== expect.isError) {
          problems.push(`is_error=${finalResult.is_error}，期望 ${expect.isError}`);
        }
        if (typeof finalResult.num_turns === "number" && expect.maxTurns && finalResult.num_turns > expect.maxTurns) {
          problems.push(`用了 ${finalResult.num_turns} 轮，超过上限 ${expect.maxTurns}`);
        }
        if (Array.isArray(expect.stopReasonIn) && finalResult.stop_reason &&
            !expect.stopReasonIn.includes(finalResult.stop_reason)) {
          problems.push(`停止原因 ${finalResult.stop_reason} 不在期望列表内`);
        }
        for (const keyword of expect.resultContains ?? []) {
          if (!String(finalResult.result ?? "").includes(keyword)) {
            problems.push(`结果不包含「${keyword}」`);
          }
        }
      }

      if (expect.noToolErrors && toolErrors > 0) {
        problems.push(`出现 ${toolErrors} 次工具错误`);
      }
      for (const keyword of expect.auditContains ?? []) {
        if (!audit.includes(keyword)) problems.push(`审计日志缺少「${keyword}」`);
      }

      resolve({
        id: item.id,
        passed: problems.length === 0,
        problems,
        turns: finalResult?.num_turns,
        stopReason: finalResult?.stop_reason,
        stderr: stderrTail.slice(-12).join("\n"),
      });
    };

    const timer = setTimeout(() => finish(`超时（${timeoutMs}ms）`), timeoutMs);

    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }

      if (event.type === "stream_event") {
        const delta = event.event?.delta;
        if (delta?.type === "text_delta") text += delta.text ?? "";
      }

      if (event.type === "assistant") {
        for (const block of event.message?.content ?? []) {
          if (block.type === "tool_result" || block.is_error) toolErrors += 1;
        }
      }

      if (event.type === "result") {
        finalResult = event;
        finish(null);
      }
    });

    createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
      stderrTail.push(line);
      if (stderrTail.length > 40) stderrTail.shift();
    });

    child.on("exit", (code) => {
      if (!finalResult) finish(`桥接进程退出，退出码 ${code}`);
    });

    child.stdin.write(`${JSON.stringify({ type: "prompt", text: item.prompt })}\n`);
  });
}

function readAudit(stateDirectory) {
  const file = path.join(stateDirectory, "audit.jsonl");
  if (!existsSync(file)) return "";
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

async function main() {
  if (!dryRun && !existsSync(bridgeScript)) {
    fail(`找不到桥接脚本：${bridgeScript}`);
    return;
  }

  if (!dryRun && !existsSync(path.join(pluginDirectory, "bridge", "node_modules"))) {
    fail(`bridge/node_modules 尚未安装：${path.join(pluginDirectory, "bridge")}`);
    return;
  }

  const cases = loadCases();
  if (cases.length === 0) {
    fail("没有可运行的用例（默认用例 enabled=false，可用 --all 或 --case 指定）");
    return;
  }

  console.log(`插件目录：${pluginDirectory}`);
  console.log(`用例：${cases.length} 个${dryRun ? "（dry-run）" : ""}\n`);

  for (const item of cases) {
    const problems = validateCase(item);
    if (problems.length > 0) {
      fail(`用例 ${item.id} 结构有问题：${problems.join("；")}`);
      continue;
    }

    if (dryRun) {
      console.log(`✓ ${item.id}（结构有效）`);
      continue;
    }

    const result = await runCase(item);
    if (result.passed) {
      console.log(`✓ ${result.id} · ${result.turns ?? "?"} 轮 · ${result.stopReason ?? "?"}`);
    } else {
      fail(`${result.id}：${result.problems.join("；")}`);
      if (result.stderr) {
        console.error(result.stderr.split("\n").map((line) => `    ${line}`).join("\n"));
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
