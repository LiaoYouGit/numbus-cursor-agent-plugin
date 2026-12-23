namespace Nimbus.Plugins.Abstractions;

/// <summary>所有插件入口实现的标记接口。</summary>
public interface INimbusPlugin
{
    void Activate(IPluginContext context);
}

/// <summary>宿主向插件暴露的服务。</summary>
public interface IPluginContext
{
    /// <summary>插件 id（manifest 中的 id）。</summary>
    string PluginId { get; }

    string PluginDirectory { get; }

    /// <summary>宿主版本，插件可据此做兼容判断。</summary>
    string HostVersion { get; }

    /// <summary>manifest 中声明的权限（声明式，宿主据此展示与审计）。</summary>
    PluginPermissions Permissions { get; }
}

/// <summary>命令面板扩展点。</summary>
public interface ICommandProvider
{
    IEnumerable<PluginCommand> GetCommands(IPluginContext context);
}

public sealed record PluginCommand(string Id, string Title, Func<CancellationToken, Task> Execute);
