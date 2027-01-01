using System;
using System.IO;
using System.Text.Json;

namespace PrintHub;

internal sealed record DemoPreferences
{
    private string PathToSettings = SettingsPath(true);

    private static string SettingsPath(bool demo) => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PrintHub", demo ? "demo-settings.json" : "settings.json");

    public string? Display { get; set; }
    public bool Right { get; set; } = true;
    public double HeightFraction { get; set; } = .44;
    public int Diameter { get; set; } = 96;
    public int WidgetTransparency { get; set; }
    public bool Pinned { get; set; }
    public bool Topmost { get; set; } = true;
    public bool Opaque { get; set; }
    public bool Motion { get; set; } = true;
    public bool Paused { get; set; }
    public bool AutomaticModelReview { get; set; }

    public static DemoPreferences Load(bool demo)
    {
        var path = SettingsPath(demo);
        try
        {
            var settings = JsonSerializer.Deserialize<DemoPreferences>(File.ReadAllText(path)) ?? new();
            settings.PathToSettings = path;
            settings.Diameter = settings.Diameter is 44 or 96 or 110 ? settings.Diameter : 96;
            settings.HeightFraction = Math.Clamp(settings.HeightFraction, 0, 1);
            settings.WidgetTransparency = Math.Clamp(settings.WidgetTransparency, 0, 75);
            return settings;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return new() { PathToSettings = path };
        }
    }

    public void Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(PathToSettings)!);
            File.WriteAllText(PathToSettings, JsonSerializer.Serialize(this));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            System.Diagnostics.Trace.WriteLine("Не удалось сохранить настройки демо Print Hub.");
        }
    }
}
