using System;
using System.Collections.Generic;

namespace PrintHub;

public sealed class DemoOrders
{
    public static readonly string[] Labels =
        ["Ожидание", "Приём файлов", "Анализ макетов", "Сверка версий", "Расчёт", "Готово", "Требуется уточнение", "Ошибка"];
    public List<string> Pending { get; } = ["Кофейня", "Этикетки", "Афиши"];
    public string Order { get; private set; } = "ООО Вектор";
    public HubViewState State { get; private set; } = HubViewState.Analysis;
    public int Done { get; private set; } = 8;
    public int Total { get; private set; } = 12;
    public bool Auto { get; set; }
    public bool Paused { get; set; }
    public int Questions => State == HubViewState.Questions ? 2 : 0;
    public decimal? Amount => Presentation.ConfirmedAmount(State, Questions, 12450m);
    public string Draft { get; set; } = "";

    public void Select(HubViewState state)
    {
        State = state;
        if (state == HubViewState.Analysis)
            Done = Math.Min(8, Total);
    }

    public void Tick()
    {
        if (!Auto)
            return;

        switch (State)
        {
            case HubViewState.Idle or HubViewState.Complete when !Paused && Pending.Count > 0:
                Order = Pending[0];
                Pending.RemoveAt(0);
                Done = 0;
                Total = 12;
                State = HubViewState.Analysis;
                break;
            case HubViewState.Analysis:
                if (++Done >= Total)
                    State = HubViewState.Review;
                break;
            case HubViewState.Review:
                State = HubViewState.Calculation;
                break;
            case HubViewState.Calculation:
                State = HubViewState.Complete;
                break;
        }
    }
}
