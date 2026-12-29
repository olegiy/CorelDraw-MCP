using System;
using System.IO;
using System.Text.Json;

namespace PrintHub;

internal sealed record DemoPreferences
{
    private static readonly string PathToSettings = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PrintHub", "demo-settings.json");

    public string? Display { get; set; }
    public bool Right { get; set; } = true;
    public double HeightFraction { get; set; } = .44;
    public int Diameter { get; set; } = 96;
    public bool Pinned { get; set; }
    public bool Topmost { get; set; } = true;
    public bool Opaque { get; set; }
    public bool Motion { get; set; } = true;

    public static DemoPreferences Load()
    {
        try
        {
            var settings = JsonSerializer.Deserialize<DemoPreferences>(File.ReadAllText(PathToSettings)) ?? new();
            settings.Diameter = settings.Diameter is 44 or 96 or 110 ? settings.Diameter : 96;
            settings.HeightFraction = Math.Clamp(settings.HeightFraction, 0, 1);
            return settings;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return new();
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
