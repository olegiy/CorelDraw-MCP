using Xunit;

namespace PrintHub.Tests;

public class PresentationTests
{
    [Theory]
    [InlineData(0, "0")]
    [InlineData(1.9311101953943468, "1,931")]
    [InlineData(375.146604374504, "375,1")]
    [InlineData(1099.8290603306418, "1100")]
    [InlineData(0.0937931869315362, "0,09379")]
    [InlineData(9.9999, "10,00")]
    [InlineData(-0.002, "-0,002000")]
    public void MeasurementShowsFourSignificantDigits(double value, string expected) =>
        Assert.Equal(expected, Presentation.Measurement(value));

    [Theory]
    [InlineData(8, 12, 67)]
    [InlineData(0, 0, null)]
    [InlineData(20, 12, 100)]
    public void ProgressIsBasedOnKnownFiles(int done, int total, int? expected) =>
        Assert.Equal(expected, Presentation.Progress(done, total));

    [Fact]
    public void UnresolvedQuestionsPreventConfirmedAmount()
    {
        Assert.Null(Presentation.ConfirmedAmount(HubViewState.Complete, 2, 12450m));
        Assert.Equal(12450m, Presentation.ConfirmedAmount(HubViewState.Complete, 0, 12450m));
    }

    [Fact]
    public void PausingLetsCurrentOrderFinish()
    {
        var orders = new DemoOrders();
        orders.Select(HubViewState.Calculation);
        orders.Auto = true;
        orders.Paused = true;
        orders.Tick();
        Assert.Equal(HubViewState.Complete, orders.State);
        orders.Tick();
        Assert.Equal(HubViewState.Complete, orders.State);
    }
}
