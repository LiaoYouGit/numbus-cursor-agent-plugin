namespace Nimbus.Plugins.Abstractions;

/// <summary>Agent 进程与外壳之间的通信协议。</summary>
public enum AgentProtocol
{
    /// <summary>结构化流式 JSON 协议（如 Claude Code / Cursor CLI 的 stream-json）。</summary>
    StreamJson,

    /// <summary>伪终端模式，兼容任意 CLI。</summary>
    Pty,
}

/// <summary>
/// Agent 的对话历史由谁维护、存放在哪里。
/// 只有显式声明了历史的 Agent，宿主才会去读取、回放或迁移对应的记录。
/// </summary>
public enum AgentHistoryKind
{
    /// <summary>由 Agent 自己管理（宿主不读取外部文件，只保存自己的 resume id）。</summary>
    None,

    /// <summary>Claude Code：本机 ~/.claude/projects/&lt;cwd&gt;/&lt;session-id&gt;.jsonl。</summary>
    ClaudeCode,
}

/// <summary>
/// 单个 Agent 的声明式接入配置。
/// 插件可以返回自定义 Profile 来把新的 Agent 接入 Nimbus。
/// </summary>
public sealed record AgentProfile
{
    public required string Id { get; init; }

    public required string DisplayName { get; init; }

    /// <summary>命令名（在 PATH 中查找，也可直接写完整路径）。</summary>
    public required string Command { get; init; }

    /// <summary>创建会话时附加的默认参数。</summary>
    public IReadOnlyList<string> DefaultArgs { get; init; } = [];

    public AgentProtocol Protocol { get; init; } = AgentProtocol.Pty;

    /// <summary>
    /// 适配器标识：内置 <c>stream-json</c> / <c>cursor-cli</c>，
    /// 插件可通过 <see cref="IAgentAdapterProvider"/> 注册更多值。
    /// </summary>
    public string AdapterId { get; init; } = "stream-json";

    /// <summary>
    /// 历史记录归属。默认 <see cref="AgentHistoryKind.None"/>：
    /// 宿主只保存该 Agent 的 resume id，不读取/回放/迁移任何外部历史，
    /// 避免把某个 Agent 的历史误接到另一个 Agent 的会话上。
    /// </summary>
    public AgentHistoryKind HistoryKind { get; init; } = AgentHistoryKind.None;

    /// <summary>探测到的可执行文件完整路径。</summary>
    public string? ExecutablePath { get; init; }

    /// <summary>探测到的版本号（--version 输出首行）。</summary>
    public string? Version { get; init; }

    /// <summary>是否在本机探测到该 Agent。</summary>
    public bool IsDetected { get; init; }

    /// <summary>
    /// 是否为用户自定义 Profile（false 表示内置或插件提供）。
    /// </summary>
    public bool IsCustom { get; init; }

    /// <summary>是否由插件提供（用于设置界面分组与卸载提示）。</summary>
    public bool IsFromPlugin { get; init; }

    /// <summary>
    /// 这个 Agent 的专属设置项；设置界面随所选 Agent 自动切换表单。
    /// 每项的 Key 同时作为注入 Agent 进程的环境变量名。
    /// </summary>
    public IReadOnlyList<AgentSettingField> Settings { get; init; } = [];
}

/// <summary>Agent 专属设置项的类型。</summary>
public enum AgentSettingKind
{
    Text,
    Secret,
    Bool,
    Choice,
}

/// <summary>下拉选项。</summary>
public sealed record AgentSettingOption(string Value, string Label);

/// <summary>插件为某个 Agent 声明的一项设置。</summary>
public sealed record AgentSettingField
{
    /// <summary>设置键；同时作为注入 Agent 进程的环境变量名（建议全大写）。</summary>
    public required string Key { get; init; }

    public required string Label { get; init; }

    /// <summary>说明文字，可为空。</summary>
    public string Description { get; init; } = "";

    public AgentSettingKind Kind { get; init; } = AgentSettingKind.Text;

    public string DefaultValue { get; init; } = "";

    public string Placeholder { get; init; } = "";

    /// <summary>Kind 为 Choice 时的候选值。</summary>
    public IReadOnlyList<AgentSettingOption> Options { get; init; } = [];

    /// <summary>必填项：为空时设置界面给出提示（不强制阻断保存）。</summary>
    public bool Required { get; init; }
}

/// <summary>适配器需要读取的会话信息（宿主实现，插件只读）。</summary>
public interface IAgentSession
{
    Guid Id { get; }

    AgentProfile Agent { get; }

    string WorkingDirectory { get; }

    IReadOnlyDictionary<string, string> EnvironmentVariables { get; }

    IReadOnlyList<string> ExtraArguments { get; }

    string? ResumeSessionId { get; }

    string? ResumeSessionPath { get; }

    bool ForkSession { get; }

    bool UseResume { get; }
}

/// <summary>适配器输出到外壳的统一事件。</summary>
/// <param name="Type">事件类型，如 system / assistant / result / stderr / exit。</param>
/// <param name="Payload">结构化内容（JSON 或纯文本）。</param>
public sealed record AgentEvent(string Type, string Payload);

/// <summary>随用户消息发送的图片（原始字节，发送时由适配器决定编码方式）。</summary>
public sealed record AgentImage(string MediaType, byte[] Data);

/// <summary>外壳与 Agent 进程之间的通信层。</summary>
public interface IAgentAdapter : IAsyncDisposable
{
    IAgentSession Session { get; }

    Task StartAsync(CancellationToken cancellationToken = default);

    /// <summary>发送纯文本；默认转发到带图片的重载。</summary>
    Task SendAsync(string text, CancellationToken cancellationToken = default) =>
        SendAsync(text, [], cancellationToken);

    Task SendAsync(string text, IReadOnlyList<AgentImage> images, CancellationToken cancellationToken = default);

    /// <summary>打断当前回合（agent 停止本次回复，但进程继续运行）。</summary>
    Task InterruptAsync(CancellationToken cancellationToken = default);

    IAsyncEnumerable<AgentEvent> ReadEventsAsync(CancellationToken cancellationToken = default);

    Task StopAsync();
}

/// <summary>按 Agent 创建适配器的工厂；插件可实现它来支持新的 Agent CLI。</summary>
public interface IAgentAdapterFactory
{
    /// <summary>与 <see cref="AgentProfile.AdapterId"/> 对应的唯一标识。</summary>
    string Id { get; }

    bool CanHandle(AgentProfile agent);

    IAgentAdapter Create(IAgentSession session);
}

/// <summary>插件扩展点：注册 Agent 适配器工厂。</summary>
public interface IAgentAdapterProvider
{
    IEnumerable<IAgentAdapterFactory> GetAdapterFactories();
}

/// <summary>插件扩展点：向 Nimbus 注册新的 Agent（设置里的「默认 Agent」列表会出现它们）。</summary>
public interface IAgentProvider
{
    IEnumerable<AgentProfile> GetAgents();
}
