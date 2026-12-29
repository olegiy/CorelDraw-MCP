using System;
using PrintHub;
using Xunit;

namespace PrintHub.Tests;

public sealed class AnalysisStateTests
{
    [Fact]
    public void RestartBlocksInterruptedAnalysisAndKeepsJobId()
    {
        string jobId = Guid.NewGuid().ToString();
        var interrupted = new QueueOrder(1, "test", 2, ["C:\\test.cdr"], DraftStatus.Ready, jobId, [], [],
            Analysis: new OrderAnalysis(Guid.NewGuid().ToString("N"), CdrAnalysisState.Running, 0));
        Assert.False(OrderAnalysis.CanStart(interrupted));
        var afterRestart = OrderAnalysis.Interrupt(interrupted);
        Assert.Equal(jobId, afterRestart.ActiveJobId);
        Assert.Equal(CdrAnalysisState.Blocked, afterRestart.Analysis!.State);
        Assert.False(OrderAnalysis.CanStart(afterRestart));
        Assert.Equal(2, afterRestart.Revision);
    }

    [Fact]
    public void ChangedSourceOffersNewRevisionOnlyWithKnownOutcome()
    {
        var order = new QueueOrder(1, "test", 1, ["C:\\test.cdr"], DraftStatus.Ready, null, [], []);
        Assert.True(OrderAnalysis.CanStart(order));
        Assert.True(OrderAnalysis.CanStart(order with { Analysis = new("id", CdrAnalysisState.Failed, 0) }));
        Assert.False(OrderAnalysis.CanStart(order with { Status = DraftStatus.Waiting }));
        Assert.False(OrderAnalysis.CanStart(order with { Analysis = new("id", CdrAnalysisState.Review, 1) }));
    }
}
