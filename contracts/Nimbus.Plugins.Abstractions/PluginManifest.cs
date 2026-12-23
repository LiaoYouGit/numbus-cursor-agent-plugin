namespace Nimbus.Plugins.Abstractions;

/// <summary>插件可申请的权限。</summary>
[Flags]
public enum PluginPermissions
{
    None = 0,
    FileSystem = 1,
    Network = 2,
    Process = 4,
}

/// <summary>插件 manifest.json 的映射模型。</summary>
public sealed record PluginManifest
{
    public required string Id { get; init; }

    public required string Name { get; init; }

    public required string Version { get; init; }

    /// <summary>相对插件目录的入口程序集文件名。</summary>
    public required string EntryAssembly { get; init; }

    /// <summary>兼容的最低 Nimbus 版本。</summary>
    public string MinHostVersion { get; init; } = "0.1.0";

    public PluginPermissions Permissions { get; init; } = PluginPermissions.None;
}
