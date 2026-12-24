using System.Text;

namespace Nimbus.Plugin.CursorSdk;

/// <summary>
/// 组装注入给模型的指令（插件层）。
///
/// 优先级与来源遵循 Cursor 官方约定：
///   1. 插件内置的身份与工作准则
///   2. 用户全局补充（Cursor 官方把 User Rules 放在应用设置里，SDK 读不到；
///      这里用 Claude Code 的用户级记忆位置 ~/.nimbus/agents/cursor-sdk/instructions.md 补齐）
///   3. 项目规则：AGENTS.md、.cursorrules、.cursor/rules/*.mdc（含 front matter）
///   4. 行为边界摘要：由 <see cref="CursorAgentPolicy"/> 生成
///
/// 所有内容都只读，失败时跳过该来源，不影响会话。
/// </summary>
public static class CursorAgentInstructions
{
    /// <summary>注入内容的字符上限，避免把上下文塞满。</summary>
    private const int MaxChars = 32_000;

    private const string BaseIdentity =
        "你运行在 Cursor Agent SDK 中（Agent 能力由 Anysphere 的 Cursor 提供，宿主程序是 Nimbus），" +
        "是一个可以读取/修改文件、执行命令、检索代码的编程代理。\n" +
        "底层模型可以随时替换：当用户询问身份时，说明你是运行在 Cursor Agent SDK 里的编程代理，" +
        "不要声称自己是某个具体大模型（如通义千问、DeepSeek、Claude 等）。\n" +
        "请始终使用简体中文回答，思考过程也用简体中文表达；代码、命令、路径和专有名词保持原文。";

    public static string Build(string? pluginDirectory, string workingDirectory, CursorAgentPolicy policy)
    {
        var sections = new List<string> { BaseIdentity };

        if (!string.IsNullOrWhiteSpace(pluginDirectory))
        {
            AddFile(sections, "插件默认准则", Path.Combine(pluginDirectory, "agent", "instructions.md"));
        }

        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        AddFile(
            sections,
            "用户全局补充",
            Path.Combine(home, ".nimbus", "agents", "cursor-sdk", "instructions.md"));

        // Cursor 官方项目规则（顺序与官方一致：AGENTS.md → .cursorrules → .cursor/rules）
        AddFile(sections, "项目规则（AGENTS.md）", Path.Combine(workingDirectory, "AGENTS.md"));
        AddFile(sections, "项目规则（.cursorrules）", Path.Combine(workingDirectory, ".cursorrules"));
        AddCursorRules(sections, Path.Combine(workingDirectory, ".cursor", "rules"));

        sections.Add(policy.ToPromptSummary(workingDirectory));

        return TrimToLimit(sections);
    }

    private static void AddFile(List<string> sections, string title, string path)
    {
        try
        {
            if (!File.Exists(path))
            {
                return;
            }

            var text = File.ReadAllText(path).Trim();
            if (text.Length == 0)
            {
                return;
            }

            sections.Add($"## {title}\n{text}");
        }
        catch
        {
            // 单个文件读取失败时跳过
        }
    }

    private static void AddCursorRules(List<string> sections, string directory)
    {
        string[] files;
        try
        {
            if (!Directory.Exists(directory))
            {
                return;
            }

            files = Directory.GetFiles(directory, "*.mdc");
        }
        catch
        {
            return;
        }

        Array.Sort(files, StringComparer.OrdinalIgnoreCase);
        foreach (var file in files)
        {
            try
            {
                var raw = File.ReadAllText(file).Trim();
                if (raw.Length == 0)
                {
                    continue;
                }

                var (meta, body) = SplitFrontMatter(raw);
                if (body.Length == 0)
                {
                    continue;
                }

                var name = Path.GetFileNameWithoutExtension(file);
                var header = string.IsNullOrWhiteSpace(meta)
                    ? $"## Cursor 规则：{name}"
                    : $"## Cursor 规则：{name}\n<!-- {meta.Replace("\r", " ").Replace("\n", " · ")} -->";

                sections.Add($"{header}\n{body}");
            }
            catch
            {
                // 单个规则文件损坏时跳过
            }
        }
    }

    /// <summary>拆分 .mdc 的 YAML front matter；没有 front matter 时原样返回正文。</summary>
    private static (string Meta, string Body) SplitFrontMatter(string text)
    {
        if (!text.StartsWith("---", StringComparison.Ordinal))
        {
            return (string.Empty, text);
        }

        var end = text.IndexOf("\n---", 3, StringComparison.Ordinal);
        if (end < 0)
        {
            return (string.Empty, text);
        }

        var meta = text[3..end].Trim();
        var body = text[(end + 4)..].TrimStart('\r', '\n').Trim();
        return (meta, body);
    }

    private static string TrimToLimit(List<string> sections)
    {
        var builder = new StringBuilder();
        foreach (var section in sections)
        {
            if (string.IsNullOrWhiteSpace(section))
            {
                continue;
            }

            if (builder.Length + section.Length + 2 > MaxChars)
            {
                builder.Append("\n\n（其余指令因长度上限被省略。）");
                break;
            }

            if (builder.Length > 0)
            {
                builder.Append("\n\n");
            }

            builder.Append(section);
        }

        return builder.ToString();
    }
}
