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
