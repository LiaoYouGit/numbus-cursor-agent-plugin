using Nimbus.Plugins.Abstractions;

namespace Nimbus.Plugin.CursorSdk;

/// <summary>
/// 闭源 Agent 插件（Ⅱ类）：Cursor Agent SDK。
/// Cursor 不开放自定义模型端点，模型调用经社区方案 cursor-sdk-gateway
/// 代理到用户配置的 OpenAI 兼容大模型；配置项由本插件声明，设置界面随所选 Agent 切换表单。
/// </summary>
public sealed class CursorSdkPlugin : INimbusPlugin, IAgentProvider, IAgentAdapterProvider
{
    private static readonly AgentProfile CursorAgent = new()
    {
        Id = "cursor-agent-sdk",
        DisplayName = "Cursor Agent (SDK)",
        // 用 node 作为探测命令：SDK 由本插件的 Node 桥接进程加载
        Command = "node",
        Protocol = AgentProtocol.StreamJson,
        AdapterId = CursorSdkAdapter.AdapterId,
        Settings =
        [
            new AgentSettingField
            {
                Key = "CURSOR_API_KEY",
                Label = "Cursor API Key",
                Kind = AgentSettingKind.Secret,
                Description = "Cursor 账号的 API Key；留空则沿用系统环境变量 CURSOR_API_KEY。",
                Placeholder = "cursor 账号 API Key",
            },
            new AgentSettingField
            {
                Key = "CURSOR_SDK_MODEL",
                Label = "模型 ID",
                DefaultValue = "auto",
                Description = "传给 Cursor SDK 的模型 ID；启用网关时填写网关侧模型名，例如 deepseek/deepseek-v4-flash。",
                Placeholder = "auto",
            },
            new AgentSettingField
            {
                Key = "CURSOR_GATEWAY_ENABLED",
                Label = "启用模型重定向",
                Kind = AgentSettingKind.Bool,
                DefaultValue = "false",
                Description = "通过 cursor-sdk-gateway 拦截 Cursor 的模型调用，转发到下方 OpenAI 兼容端点。",
            },
            new AgentSettingField
            {
                Key = "CURSOR_GATEWAY_PROVIDER",
                Label = "网关类型",
                Kind = AgentSettingKind.Choice,
                DefaultValue = "openai-compatible",
                Options = [new AgentSettingOption("openai-compatible", "OpenAI 兼容端点")],
            },
            new AgentSettingField
            {
                Key = "CURSOR_GATEWAY_BASE_URL",
                Label = "网关 Base URL",
                Description = "OpenAI 兼容端点，例如 https://openrouter.ai/api/v1。",
                Placeholder = "https://openrouter.ai/api/v1",
            },
            new AgentSettingField
            {
                Key = "CURSOR_NODE_PATH",
                Label = "Node 可执行文件（可选）",
                Description = "Cursor SDK 需要 Node.js 22.13 以上版本；PATH 中的 node 版本过低时在这里指定完整路径。",
                Placeholder = "C:\\Program Files\\nodejs\\node.exe",
            },
            new AgentSettingField
            {
                Key = "CURSOR_GATEWAY_API_KEY",
                Label = "网关 API Key",
                Kind = AgentSettingKind.Secret,
                Description = "重定向后模型提供商的 API Key；留空则沿用系统环境变量 OPENROUTER_API_KEY 等。",
            },
            new AgentSettingField
            {
                Key = "CURSOR_SDK_MAX_TURNS",
                Label = "最大自动续跑轮数",
                DefaultValue = "50",
                Description = "单次任务最多自动续跑多少轮；对应 Claude Code 的 max turns，避免长任务无限消耗。",
                Placeholder = "50",
            },
            new AgentSettingField
            {
                Key = "CURSOR_SDK_TOKEN_BUDGET",
                Label = "单次任务 token 预算",
                DefaultValue = "0",
                Description = "输入+输出累计上限，0 表示不限制；模型网关上报用量后生效。",
                Placeholder = "0",
            },
            new AgentSettingField
            {
                Key = "CURSOR_SDK_MAX_TOOL_FAILURES",
                Label = "连续工具失败上限",
                DefaultValue = "5",
                Description = "连续工具执行失败达到该次数后停止本轮并报告原因，避免反复重试同一个动作。",
                Placeholder = "5",
            },
            new AgentSettingField
            {
                Key = "CURSOR_SDK_AUDIT",
                Label = "记录审计日志",
                Kind = AgentSettingKind.Bool,
                DefaultValue = "true",
                Description = "把每轮的工具调用、策略违规与停止原因写入会话状态目录下的 audit.jsonl。",
            },
            new AgentSettingField
            {
                Key = "CURSOR_SDK_POLICY_PATH",
                Label = "额外策略文件（可选）",
                Description = "指向一份 policy.json；与插件默认、用户级、项目级策略合并后生效。",
                Placeholder = "D:\\policy.json",
            },
        ],
    };

    private IPluginContext? _context;

    public void Activate(IPluginContext context) => _context = context;

    public IEnumerable<AgentProfile> GetAgents()
    {
        yield return CursorAgent;
    }

    public IEnumerable<IAgentAdapterFactory> GetAdapterFactories()
    {
        yield return new CursorSdkAdapterFactory(() => _context?.PluginDirectory);
    }
}
