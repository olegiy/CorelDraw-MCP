using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;

namespace PrintHub;

public enum DockMode { Hidden, Preview, Open, Pinned }

public readonly record struct DisplayArea(string Name, Rectangle WorkArea, double Scale, bool Primary);
public readonly record struct DockLayout(Rectangle Widget, Rectangle Panel);

public sealed class DockController(bool pinned = false)
{
    public DockMode Mode { get; private set; }
    public bool IsPinned { get; private set; } = pinned;

    public void Preview()
    {
        if (Mode == DockMode.Hidden)
            Mode = IsPinned ? DockMode.Pinned : DockMode.Preview;
    }

    public void Open() => Mode = IsPinned ? DockMode.Pinned : DockMode.Open;
    public void Dismiss() => Mode = DockMode.Hidden;

    public void TogglePin()
    {
        IsPinned = !IsPinned;
        Open();
    }

    public void PointerLeft(bool interacting)
    {
        if (Mode == DockMode.Preview && !interacting)
            Dismiss();
    }

    public void ClickOutside()
    {
        if (Mode is DockMode.Preview or DockMode.Open)
            Dismiss();
    }

    public static DisplayArea FindDisplay(IReadOnlyList<DisplayArea> displays, string? name) =>
        displays.FirstOrDefault(d => d.Name == name, displays.FirstOrDefault(d => d.Primary, displays[0]));

    public static DockLayout Layout(DisplayArea display, bool right, double heightFraction, int diameter)
    {
        var work = display.WorkArea;
        int Px(int dip) => (int)Math.Round(dip * display.Scale);
        int margin = Px(12);
        int gap = Px(12);
        int size = Math.Min(Px(diameter), Math.Min(work.Width - 2 * margin, work.Height - 2 * margin));
        int travel = work.Height - 2 * margin - size;
        int y = work.Top + margin + (int)Math.Round(Math.Clamp(heightFraction, 0, 1) * travel);
        int x = right ? work.Right - margin - size : work.Left + margin;
        int panelWidth = Math.Min(Px(380), Math.Max(1, work.Width - size - 2 * margin - gap));
        int panelHeight = Math.Min(Px(668), work.Height - 2 * margin);
        int panelX = right ? x - gap - panelWidth : x + size + gap;
        int panelY = Math.Clamp(y + size / 2 - panelHeight / 2, work.Top + margin, work.Bottom - margin - panelHeight);

        return new DockLayout(new Rectangle(x, y, size, size),
            new Rectangle(panelX, panelY, panelWidth, panelHeight));
    }
}
