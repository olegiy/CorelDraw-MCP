using System;

namespace PrintHub;

public enum HubViewState { Idle, Intake, Analysis, Review, Calculation, Complete, Questions, Error }

public static class Presentation
{
    public static int? Progress(int done, int total) =>
        total <= 0 ? null : (int)Math.Round(100.0 * Math.Clamp(done, 0, total) / total);

    public static decimal? ConfirmedAmount(HubViewState state, int questions, decimal? amount) =>
        state == HubViewState.Complete && questions == 0 ? amount : null;
}
