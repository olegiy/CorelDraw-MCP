using System;
using System.Globalization;

namespace PrintHub;

public enum HubViewState { Idle, Intake, Analysis, Review, Calculation, Complete, Questions, Error }

public static class Presentation
{
    private static readonly CultureInfo Russian = CultureInfo.GetCultureInfo("ru-RU");

    public static string Measurement(double value)
    {
        if (!double.IsFinite(value)) return "—";
        if (value == 0) return "0";
        string scientific = value.ToString("E3", Russian);
        int exponent = int.Parse(scientific.AsSpan(scientific.IndexOf('E') + 1), CultureInfo.InvariantCulture);
        return exponent is >= -5 and <= 3 ? value.ToString($"F{3 - exponent}", Russian) : scientific;
    }

    public static int? Progress(int done, int total) =>
        total <= 0 ? null : (int)Math.Round(100.0 * Math.Clamp(done, 0, total) / total);

    public static decimal? ConfirmedAmount(HubViewState state, int questions, decimal? amount) =>
        state == HubViewState.Complete && questions == 0 ? amount : null;
}
