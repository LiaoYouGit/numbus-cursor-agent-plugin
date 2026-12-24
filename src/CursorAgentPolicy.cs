using System.Text.Json;

namespace Nimbus.Plugin.CursorSdk;

/// <summary>
/// Cursor Agent 的行为边界与停止策略（插件层，不依赖宿主）。
///
/// 分层覆盖顺序（后者追加/收紧前者）：
///   1. 插件默认 agent/policy.json
///   2. 用户级 ~/.nimbus/agents/cursor-sdk/policy.json
///   3. 项目级 &lt;cwd&gt;/.nimbus/cursor-policy.json
///   4. CURSOR_SDK_POLICY_PATH 指定的文件
///   5. Nimbus 设置注入的环境变量（用户显式设置优先）
///
/// 策略同时用于两处：注入模型的指令摘要（让它知道边界），
/// 以及通过环境变量传给桥接进程做审计与停止判定。
/// </summary>
public sealed class CursorAgentPolicy
{
    public int Version { get; set; } = 1;

    /// <summary>单条消息最多自动续跑多少轮。</summary>
    public int MaxTurns { get; set; } = 50;

    /// <summary>单条消息的 token 预算（输入+输出）；0 表示不限。</summary>
    public int TokenBudget { get; set; }

    /// <summary>连续多少次工具失败后停止本轮。</summary>
    public int MaxConsecutiveToolFailures { get; set; } = 5;

    /// <summary>是否把每轮的工具调用与停止原因写入 audit.jsonl。</summary>
    public bool Audit { get; set; } = true;

    public List<string> DeniedTools { get; set; } = [];

    /// <summary>命中即视为策略违规的命令正则（破坏性操作）。</summary>
    public List<string> DeniedCommandPatterns { get; set; } = [];

    /// <summary>执行前应征得同意的命令正则（推送、发布等）。</summary>
    public List<string> RequireConfirmation { get; set; } = [];

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    public static CursorAgentPolicy Load(
        string? pluginDirectory,
        string? workingDirectory,
        IReadOnlyDictionary<string, string>? environment = null)
    {
        var policy = new CursorAgentPolicy();

        if (!string.IsNullOrWhiteSpace(pluginDirectory))
        {
            policy.MergeFromFile(Path.Combine(pluginDirectory, "agent", "policy.json"));
        }

        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        policy.MergeFromFile(Path.Combine(home, ".nimbus", "agents", "cursor-sdk", "policy.json"));

        if (!string.IsNullOrWhiteSpace(workingDirectory))
        {
            policy.MergeFromFile(Path.Combine(workingDirectory, ".nimbus", "cursor-policy.json"));
        }

        var extra = Get(environment, "CURSOR_SDK_POLICY_PATH");
        if (!string.IsNullOrWhiteSpace(extra))
        {
            policy.MergeFromFile(extra!);
        }

        policy.ApplyEnvironmentOverrides(environment);
        policy.Normalize();
        return policy;
    }

    /// <summary>
    /// 把策略写进桥接进程的环境变量；已有同名变量（来自 Nimbus 设置）时不覆盖。
    /// </summary>
    public void ApplyToEnvironment(IDictionary<string, string?> environment, string? deniedOverride = null)
    {
        SetIfAbsent(environment, "CURSOR_SDK_MAX_TURNS", MaxTurns.ToString());
        SetIfAbsent(environment, "CURSOR_SDK_TOKEN_BUDGET", TokenBudget.ToString());
        SetIfAbsent(environment, "CURSOR_SDK_MAX_TOOL_FAILURES", MaxConsecutiveToolFailures.ToString());
        SetIfAbsent(environment, "CURSOR_SDK_AUDIT", Audit ? "true" : "false");
        SetIfAbsent(environment, "CURSOR_SDK_POLICY_DENIED_TOOLS", JsonSerializer.Serialize(DeniedTools));
        SetIfAbsent(environment, "CURSOR_SDK_POLICY_DENIED_COMMANDS", JsonSerializer.Serialize(DeniedCommandPatterns));
        SetIfAbsent(environment, "CURSOR_SDK_POLICY_CONFIRM", JsonSerializer.Serialize(RequireConfirmation));

        if (!string.IsNullOrWhiteSpace(deniedOverride))
        {
            environment["CURSOR_SDK_POLICY_DENIED_COMMANDS"] = deniedOverride;
        }
    }

    /// <summary>注入模型指令的一段策略摘要。</summary>
    public string ToPromptSummary(string workingDirectory)
    {
        var lines = new List<string>
        {
            "## 行为边界与停止条件",
            $"- 工作目录：{workingDirectory}（只修改这里的文件；越界前先征得同意）。",
            $"- 单次任务最多自动续跑 {MaxTurns} 轮；达到上限就停下来说明进度。",
        };

        if (TokenBudget > 0)
        {
            lines.Add($"- 单次任务 token 预算 {TokenBudget}；接近预算时先收尾并汇报。");
        }

        lines.Add($"- 连续 {MaxConsecutiveToolFailures} 次工具执行失败时必须停止重试并报告原因。");

        if (DeniedTools.Count > 0)
        {
            lines.Add($"- 禁止使用这些工具：{string.Join("、", DeniedTools)}。");
        }

        if (DeniedCommandPatterns.Count > 0)
        {
            lines.Add("- 禁止执行递归删除、格式化磁盘、关机等破坏性命令；这些边界会被审计记录。");
        }

        if (RequireConfirmation.Count > 0)
        {
            lines.Add("- 提交/推送/发布类操作必须先征得用户明确同意。");
        }

        return string.Join("\n", lines);
    }

    private void MergeFromFile(string path)
    {
        try
        {
            if (!File.Exists(path))
            {
                return;
            }

            using var document = JsonDocument.Parse(File.ReadAllText(path));
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return;
            }

            if (TryGetInt(root, "version", out var version))
            {
                Version = version;
            }

            if (TryGetInt(root, "maxTurns", out var maxTurns))
            {
                MaxTurns = maxTurns;
            }

            if (TryGetInt(root, "tokenBudget", out var tokenBudget))
            {
                TokenBudget = tokenBudget;
            }

            if (TryGetInt(root, "maxConsecutiveToolFailures", out var failures))
            {
                MaxConsecutiveToolFailures = failures;
            }

            if (TryGetBool(root, "audit", out var audit))
            {
                Audit = audit;
            }

            MergeList(root, "deniedTools", DeniedTools);
            MergeList(root, "deniedCommandPatterns", DeniedCommandPatterns);
            MergeList(root, "requireConfirmation", RequireConfirmation);
        }
        catch
        {
            // 策略文件损坏时沿用上一层，不影响会话
        }
    }

    private void ApplyEnvironmentOverrides(IReadOnlyDictionary<string, string>? environment)
    {
        if (environment is null)
        {
            return;
        }

        if (int.TryParse(Get(environment, "CURSOR_SDK_MAX_TURNS"), out var maxTurns) && maxTurns > 0)
        {
            MaxTurns = maxTurns;
        }

        if (int.TryParse(Get(environment, "CURSOR_SDK_TOKEN_BUDGET"), out var tokenBudget) && tokenBudget >= 0)
        {
            TokenBudget = tokenBudget;
        }

        if (int.TryParse(Get(environment, "CURSOR_SDK_MAX_TOOL_FAILURES"), out var failures) && failures > 0)
        {
            MaxConsecutiveToolFailures = failures;
        }

        if (TryParseBool(Get(environment, "CURSOR_SDK_AUDIT"), out var audit))
        {
            Audit = audit;
        }

        MergeList(Get(environment, "CURSOR_SDK_POLICY_DENIED_TOOLS"), DeniedTools);
        MergeList(Get(environment, "CURSOR_SDK_POLICY_DENIED_COMMANDS"), DeniedCommandPatterns);
        MergeList(Get(environment, "CURSOR_SDK_POLICY_CONFIRM"), RequireConfirmation);
    }

    private void Normalize()
    {
        MaxTurns = Math.Clamp(MaxTurns, 1, 1000);
        TokenBudget = Math.Max(0, TokenBudget);
        MaxConsecutiveToolFailures = Math.Clamp(MaxConsecutiveToolFailures, 1, 100);
        Deduplicate(DeniedTools);
        Deduplicate(DeniedCommandPatterns);
        Deduplicate(RequireConfirmation);
    }

    private static void Deduplicate(List<string> values)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        values.RemoveAll(value => string.IsNullOrWhiteSpace(value) || !seen.Add(value.Trim()));
    }

    private static void MergeList(JsonElement root, string name, List<string> target)
    {
        if (!root.TryGetProperty(name, out var element) || element.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        foreach (var item in element.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is { Length: > 0 } value)
            {
                target.Add(value);
            }
        }
    }

    /// <summary>环境变量里的列表：JSON 数组，或分号/逗号分隔的字符串。</summary>
    private static void MergeList(string? raw, List<string> target)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return;
        }

        var text = raw.Trim();
        if (text.StartsWith('['))
        {
            try
            {
                foreach (var item in JsonSerializer.Deserialize<List<string>>(text) ?? [])
                {
                    if (!string.IsNullOrWhiteSpace(item))
                    {
                        target.Add(item);
                    }
                }

                return;
            }
            catch
            {
                // 解析失败时退回分隔符切分
            }
        }

        foreach (var item in text.Split([';', ','], StringSplitOptions.RemoveEmptyEntries))
        {
            if (!string.IsNullOrWhiteSpace(item))
            {
                target.Add(item.Trim());
            }
        }
    }

    private static bool TryGetInt(JsonElement root, string name, out int value)
    {
        value = 0;
        return root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.Number &&
               element.TryGetInt32(out value);
    }

    private static bool TryGetBool(JsonElement root, string name, out bool value)
    {
        value = false;
        if (!root.TryGetProperty(name, out var element))
        {
            return false;
        }

        switch (element.ValueKind)
        {
            case JsonValueKind.True:
                value = true;
                return true;
            case JsonValueKind.False:
                value = false;
                return true;
            case JsonValueKind.String:
                return TryParseBool(element.GetString(), out value);
            default:
                return false;
        }
    }

    private static bool TryParseBool(string? raw, out bool value)
    {
        value = false;
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        var text = raw.Trim();
        if (bool.TryParse(text, out value))
        {
            return true;
        }

        value = text is "1" or "yes" or "on";
        return text is "1" or "0" or "yes" or "no" or "on" or "off";
    }

    private static string? Get(IReadOnlyDictionary<string, string>? environment, string key) =>
        environment is not null && environment.TryGetValue(key, out var value) && !string.IsNullOrWhiteSpace(value)
            ? value
            : null;

    private static void SetIfAbsent(IDictionary<string, string?> environment, string key, string value)
    {
        if (!environment.ContainsKey(key))
        {
            environment[key] = value;
        }
    }
}
