using System.Drawing;
using Xunit;

namespace PrintHub.Tests;

public class DockTests
{
    [Fact]
    public void HoverPreviewHidesOnlyWhenInteractionEnds()
    {
        var dock = new DockController();
        dock.Preview();
        Assert.Equal(DockMode.Preview, dock.Mode);
        dock.PointerLeft(interacting: true);
        Assert.Equal(DockMode.Preview, dock.Mode);
        dock.PointerLeft(interacting: false);
        Assert.Equal(DockMode.Hidden, dock.Mode);
    }

    [Fact]
    public void EscapeHidesAndClickOutsideRespectsPin()
    {
        var dock = new DockController();
        dock.Open();
        dock.TogglePin();
        dock.ClickOutside();
        Assert.Equal(DockMode.Pinned, dock.Mode);
        dock.Dismiss();
        Assert.Equal(DockMode.Hidden, dock.Mode);
        dock.Open();
        Assert.Equal(DockMode.Pinned, dock.Mode);
        dock.TogglePin();
        dock.ClickOutside();
        Assert.Equal(DockMode.Hidden, dock.Mode);
    }

    [Fact]
    public void MissingDisplayFallsBackToPrimary()
    {
        var main = new DisplayArea("primary", new Rectangle(0, 0, 1920, 1040), 1.5, true);
        Assert.Equal(main, DockController.FindDisplay([main], "disconnected"));
        var layout = DockController.Layout(main, right: true, heightFraction: 1, diameter: 96);
        Assert.Equal(144, layout.Widget.Width);
        Assert.Equal(570, layout.Panel.Width);
        Assert.True(main.WorkArea.Contains(layout.Widget));
        Assert.True(main.WorkArea.Contains(layout.Panel));
    }

    [Fact]
    public void DockFitsOnNarrowSecondaryDisplayWithNegativeCoordinates()
    {
        var display = new DisplayArea("left", new Rectangle(-620, -100, 620, 480), 1.5, false);
        var layout = DockController.Layout(display, right: false, heightFraction: 0, diameter: 110);
        Assert.True(display.WorkArea.Contains(layout.Widget));
        Assert.True(display.WorkArea.Contains(layout.Panel));
        Assert.True(layout.Panel.Left > layout.Widget.Right);
    }
}
