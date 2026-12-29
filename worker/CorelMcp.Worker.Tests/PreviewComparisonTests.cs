using System.Drawing;
using System.Drawing.Imaging;
using CorelMcp.Worker.Operations;
using Xunit;

namespace CorelMcp.Worker.Tests;

public sealed class PreviewComparisonTests
{
    [Fact]
    public void ComparesPixelsAndRejectsChangedReference()
    {
        var root = Directory.CreateTempSubdirectory("CorelPreview_");
        try
        {
            string id = Guid.NewGuid().ToString();
            string before = Path.Combine(root.CreateSubdirectory(id).FullName, "preview.png");
            string current = root.CreateSubdirectory("current").FullName;
            string after = Path.Combine(current, "current.png");
            using var image = new Bitmap(64, 64);
            image.SetPixel(0, 0, Color.Black);
            image.Save(before, ImageFormat.Png);
            image.Save(after, ImageFormat.Png);
            var baseline = PreviewComparison.Inspect(current, before, new("doc"), 10, 10);
            var args = new PreviewArguments("doc", CompareJobId: id, Reference: new((string)baseline["png_sha256"]!, 10, 10));
            Assert.Equal("identical", PreviewComparison.Inspect(current, after, args, 10, 10)["comparison"]);
            Assert.Equal("size_mismatch", PreviewComparison.Inspect(current, after, args, 20, 10)["comparison"]);
            image.SetPixel(42, 12, Color.Red);
            image.Save(after, ImageFormat.Png);
            var diff = PreviewComparison.Inspect(current, after, args, 10, 10);
            Assert.Equal(1, diff["changed_pixels"]);
            Assert.True(File.Exists((string)diff["difference_path"]!));
            image.Save(before, ImageFormat.Png);
            Assert.Equal("PREVIEW_CHANGED", Assert.Throws<OperationFailure>(() =>
                PreviewComparison.Inspect(current, after, args, 10, 10)).Code);
        }
        finally { root.Delete(true); }
    }
}
