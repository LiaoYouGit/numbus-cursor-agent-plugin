using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Nimbus.Plugins.Abstractions;

namespace Nimbus.Plugin.CursorSdk;

/// <summary>
/// 适配器工厂：把插件注册到宿主的适配器注册表，AgentProfile.AdapterId 为 cursor-agent-sdk。
/// </summary>
public sealed class CursorSdkAdapterFactory : IAgentAdapterFactory
{
    private readonly Func<string?> _pluginDirectory;

    public CursorSdkAdapterFactory(Func<string?> pluginDirectory) => _pluginDirectory = pluginDirectory;

    public string Id => CursorSdkAdapter.AdapterId;

    public bool CanHandle(AgentProfile agent) =>
        string.Equals(agent.AdapterId, Id, StringComparison.OrdinalIgnoreCase);

    public IAgentAdapter Create(IAgentSession session) =>
        new CursorSdkAdapter(session, _pluginDirectory()
            ?? throw new InvalidOperationException("无法确定插件目录，Cursor SDK 桥接脚本不可用。"));
}

/// <summary>
/// 常驻 Node 桥接进程：@cursor/sdk 负责本地 Agent 执行，stdout 按 Claude stream-json 兼容格式
/// 输出事件，因此可直接复用 Nimbus 的消息、工具与用量展示。
/// </summary>
public sealed class CursorSdkAdapter : IAgentAdapter
{
    public const string AdapterId = "cursor-agent-sdk";

    /// <summary>
    /// SDK 没有独立的系统提示参数，只能把指令附在每条用户消息前面。
    /// 指令由插件层按 Cursor 官方规则（AGENTS.md / .cursorrules / .cursor/rules）组装，
    /// 再叠加用户级补充与行为边界；每次发送时重新读取，规则改动即时生效。
    /// </summary>
    private string BuildInstructions()
    {
        var policy = CursorAgentPolicy.Load(
            _pluginDirectory,
            _session.WorkingDirectory,
            _session.EnvironmentVariables);
        return CursorAgentInstructions.Build(_pluginDirectory, _session.WorkingDirectory, policy);
    }

    private readonly IAgentSession _session;
    private readonly string _pluginDirectory;
    private readonly Channel<AgentEvent> _channel = Channel.CreateUnbounded<AgentEvent>(
        new UnboundedChannelOptions { SingleReader = true, SingleWriter = false });

    private readonly SemaphoreSlim _stdinGate = new(1, 1);
    private readonly StringBuilder _stderrTail = new();
    private readonly object _logGate = new();
    private string? _logPath;
    private Process? _process;
    private string? _chatId;
    private bool _disposed;

    public CursorSdkAdapter(IAgentSession session, string pluginDirectory)
    {
        _session = session;
        _pluginDirectory = pluginDirectory;
        _chatId = session.ResumeSessionId;
    }

    public IAgentSession Session => _session;

    public Task StartAsync(CancellationToken cancellationToken = default)
    {
        EnsureStarted();
        return Task.CompletedTask;
    }

    public Task SendAsync(
        string text,
        IReadOnlyList<AgentImage> images,
        CancellationToken cancellationToken = default)
    {
        EnsureStarted();

        var message = new JsonObject
        {
            ["type"] = "prompt",
            ["text"] = text.StartsWith('/') ? text : BuildInstructions() + "\n\n" + text,
        };

        if (images.Count > 0)
        {
            var array = new JsonArray();
            foreach (var image in images)
            {
                array.Add(new JsonObject
                {
                    ["mimeType"] = image.MediaType,
                    ["data"] = Convert.ToBase64String(image.Data),
                });
            }

            message["images"] = array;
        }

        return WriteLineAsync(message.ToJsonString(), cancellationToken);
    }

    public Task InterruptAsync(CancellationToken cancellationToken = default) =>
        WriteLineAsync(new JsonObject { ["type"] = "interrupt" }.ToJsonString(), cancellationToken);

    public IAsyncEnumerable<AgentEvent> ReadEventsAsync(CancellationToken cancellationToken = default) =>
        _channel.Reader.ReadAllAsync(cancellationToken);

    public async Task StopAsync()
    {
        if (_process is { HasExited: false })
        {
            try
            {
                await WriteLineAsync(new JsonObject { ["type"] = "stop" }.ToJsonString(), CancellationToken.None);
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await _process.WaitForExitAsync(timeout.Token);
            }
            catch
            {
                // 桥接进程未按时退出时强制结束
            }
        }

        KillProcess();
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        await StopAsync();
        _channel.Writer.TryComplete();
        _stdinGate.Dispose();
    }

    private void EnsureStarted()
    {
        if (_process is { HasExited: false })
        {
            return;
        }

        var script = Path.Combine(_pluginDirectory, "bridge", "cursor-sdk-bridge.mjs");
        if (!File.Exists(script))
        {
            throw new InvalidOperationException($"Cursor SDK 桥接脚本不存在：{script}");
        }

        var executable = _session.Agent.ExecutablePath ?? "node";
        if (_session.EnvironmentVariables.TryGetValue("CURSOR_NODE_PATH", out var nodePath) &&
            !string.IsNullOrWhiteSpace(nodePath) &&
            File.Exists(nodePath))
        {
            // 用户显式指定的 Node：Cursor SDK 要求 22.13+，PATH 里的旧版本可用它覆盖
            executable = nodePath.Trim();
        }
        var startInfo = new ProcessStartInfo
        {
            FileName = executable,
            WorkingDirectory = _session.WorkingDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };

        startInfo.ArgumentList.Add(script);
        startInfo.ArgumentList.Add("--cwd");
        startInfo.ArgumentList.Add(_session.WorkingDirectory);

        var stateDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Nimbus",
            "cursor-sdk",
            _session.Id.ToString("N"));
        startInfo.ArgumentList.Add("--state-dir");
        startInfo.ArgumentList.Add(stateDir);

        if (!string.IsNullOrWhiteSpace(_chatId))
        {
            startInfo.ArgumentList.Add("--resume");
            startInfo.ArgumentList.Add(_chatId);
        }

        var configPath = Path.Combine(_pluginDirectory, "cursor-sdk.json");
        if (File.Exists(configPath))
        {
            startInfo.ArgumentList.Add("--config");
            startInfo.ArgumentList.Add(configPath);
        }

        foreach (var (name, value) in _session.EnvironmentVariables)
        {
            startInfo.Environment[name] = value;
        }

        startInfo.Environment["NIMBUS_SESSION_ID"] = _session.Id.ToString("N");

        // 官方 Cursor 没有把策略下发给 SDK 的入口；按 Claude Code 的做法由插件层注入，
        // 桥接进程据此写审计、判定策略违规并在失败过多时停止。
        CursorAgentPolicy
            .Load(_pluginDirectory, _session.WorkingDirectory, _session.EnvironmentVariables)
            .ApplyToEnvironment(startInfo.Environment);

        var process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data is null)
            {
                return;
            }

            var type = ReadEventType(e.Data);
            // 长任务中断后需要事后核对，落盘记录事件类型与内容（超长事件只记摘要）
            AppendLog("out", e.Data.Length <= 2000
                ? $"{type}: {e.Data}"
                : $"{type}: ({e.Data.Length} chars)");
            _channel.Writer.TryWrite(new AgentEvent(type, e.Data));
        };
        process.ErrorDataReceived += (_, e) =>
        {
            if (string.IsNullOrWhiteSpace(e.Data))
            {
                return;
            }

            AppendLog("err", e.Data);
            _stderrTail.AppendLine(e.Data);
            if (_stderrTail.Length > 8000)
            {
                _stderrTail.Remove(0, _stderrTail.Length - 8000);
            }

            _channel.Writer.TryWrite(new AgentEvent("stderr", e.Data));
        };
        process.Exited += (_, _) =>
        {
            var code = process.ExitCode;
            AppendLog("exit", $"进程退出，退出码 {code}");
            if (code != 0 && _stderrTail.Length > 0)
            {
                _channel.Writer.TryWrite(new AgentEvent("stderr", _stderrTail.ToString()));
            }

            _channel.Writer.TryWrite(new AgentEvent("exit", code.ToString()));
        };

        if (!process.Start())
        {
            throw new InvalidOperationException("无法启动 Cursor SDK 桥接进程。");
        }

        var modelSummary =
            _session.EnvironmentVariables.TryGetValue("CURSOR_SDK_MODEL", out var configuredModel) &&
            !string.IsNullOrWhiteSpace(configuredModel)
                ? configuredModel.Trim()
                : "auto";
        var gatewayEnabled =
            _session.EnvironmentVariables.TryGetValue("CURSOR_GATEWAY_ENABLED", out var gateway) &&
            string.Equals(gateway.Trim(), "true", StringComparison.OrdinalIgnoreCase);

        AppendLog("start",
            $"已启动桥接进程（pid {process.Id}，node {executable}，模型 {modelSummary}，网关 {(gatewayEnabled ? "启用" : "关闭")}）");

        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        _process = process;
    }

    /// <summary>把桥接进程的 stdout/stderr 摘要写到本地日志，便于排查长任务中断。</summary>
    private void AppendLog(string channel, string text)
    {
        try
        {
            lock (_logGate)
            {
                _logPath ??= CreateLogPath();
                File.AppendAllText(
                    _logPath,
                    $"{DateTime.Now:HH:mm:ss.fff} [{channel}] {text}{Environment.NewLine}");
            }
        }
        catch
        {
            // 日志写入失败不能影响会话
        }
    }

    private string CreateLogPath()
    {
        var directory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Nimbus",
            "cursor-sdk",
            "logs");
        Directory.CreateDirectory(directory);
        return Path.Combine(directory, $"{_session.Id:N}-{DateTime.Now:yyyyMMdd-HHmmss}.log");
    }

    private static string ReadEventType(string line)
    {
        try
        {
            using var document = JsonDocument.Parse(line);
            return document.RootElement.TryGetProperty("type", out var type) &&
                   type.ValueKind == JsonValueKind.String
                ? type.GetString() ?? "system"
                : "system";
        }
        catch (JsonException)
        {
            return "stderr";
        }
    }

    private async Task WriteLineAsync(string line, CancellationToken cancellationToken)
    {
        var process = _process;
        if (process is not { HasExited: false })
        {
            throw new InvalidOperationException("Cursor SDK 桥接进程未在运行。");
        }

        await _stdinGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await process.StandardInput.WriteLineAsync(line.AsMemory(), cancellationToken).ConfigureAwait(false);
            await process.StandardInput.FlushAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _stdinGate.Release();
        }
    }

    private void KillProcess()
    {
        try
        {
            if (_process is { HasExited: false })
            {
                _process.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // 进程可能已经退出
        }
        finally
        {
            _process?.Dispose();
            _process = null;
        }
    }
}
