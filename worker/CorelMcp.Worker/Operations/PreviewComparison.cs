using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace CorelMcp.Worker.Operations;

internal static class PreviewComparison
{
    internal static Dictionary<string, object?> Inspect(string directory, string path, PreviewArguments args,
        double widthMm, double heightMm)
    {
        using var input = OpenPng(path);
        string hash = Digest(input);
        using var current = new Bitmap(input);
        var info = Dto.Of(("width_mm", widthMm), ("height_mm", heightMm), ("width_px", current.Width),
            ("height_px", current.Height), ("png_sha256", hash), ("frame_static_id", args.FrameStaticId));
        if (args.Reference is not { } reference) return info;

        var root = Directory.GetParent(directory)!.FullName;
        var prior = Path.Combine(root, Guid.ParseExact(args.CompareJobId!, "D").ToString("D"));
        WorkerArtifacts.EnsureDirectory(prior);
        using var source = OpenPng(Path.Combine(prior, "preview.png"));
        if (Digest(source) != reference.Sha256)
            throw new OperationFailure("PREVIEW_CHANGED", "Контрольная сумма предыдущего превью изменилась.");
        using var baseline = new Bitmap(source);
        info["compare_job_id"] = args.CompareJobId;
        if (baseline.Size != current.Size || Math.Abs(widthMm - reference.WidthMm) > 0.001
            || Math.Abs(heightMm - reference.HeightMm) > 0.001)
        {
            info["comparison"] = "size_mismatch";
            info["reference_width_mm"] = reference.WidthMm;
            info["reference_height_mm"] = reference.HeightMm;
            info["reference_width_px"] = baseline.Width;
            info["reference_height_px"] = baseline.Height;
            return info;
        }

        // Both PNGs are opaque RGB renders from ExportBitmap. Lock rows in the same BGRA format.
        var left = Pixels(baseline);
        var right = Pixels(current);
        int count = 0, minX = current.Width, minY = current.Height, maxX = -1, maxY = -1;
        bool uniform = true;
        for (int i = 0; i < right.Length; i++)
        {
            if (right[i] != right[0]) uniform = false;
            if (left[i] == right[i]) { left[i] = unchecked((int)0xffffffff); continue; }
            int x = i % current.Width, y = i / current.Width;
            minX = Math.Min(x, minX); minY = Math.Min(y, minY);
            maxX = Math.Max(x, maxX); maxY = Math.Max(y, maxY);
            count++;
            // Red for darker pixels, blue for lighter pixels, violet for a hue-only change.
            int delta = Lightness(right[i]) - Lightness(left[i]);
            left[i] = unchecked((int)(delta < 0 ? 0xffc42039u : delta > 0 ? 0xff1261c9u : 0xff852bbbU));
        }
        info["uniform"] = uniform;
        info["comparison"] = count == 0 ? "identical" : "different";
        info["changed_pixels"] = count;
        info["total_pixels"] = right.Length;
        info["changed_percent"] = 100.0 * count / right.Length;
        if (count > 0)
        {
            info["changed_bounds_px"] = Dto.Of(("left", minX), ("top", minY),
                ("width", maxX - minX + 1), ("height", maxY - minY + 1));
            using var map = new Bitmap(current.Width, current.Height, PixelFormat.Format32bppArgb);
            var data = map.LockBits(new Rectangle(Point.Empty, map.Size), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            try { Marshal.Copy(left, 0, data.Scan0, left.Length); }
            finally { map.UnlockBits(data); }
            string destination = Path.Combine(directory, "difference.png");
            using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            map.Save(output, ImageFormat.Png);
            info["difference_path"] = destination;
        }
        return info;
    }

    private static FileStream OpenPng(string path)
    {
        var file = new FileInfo(path);
        if (!file.Exists || (file.Attributes & FileAttributes.ReparsePoint) != 0 || file.Length is <= 0 or > 10 * 1024 * 1024)
            throw new OperationFailure("PREVIEW_INVALID_FILE", "Нужен PNG до 10 МиБ в каталоге задания.");
        return file.Open(FileMode.Open, FileAccess.Read, FileShare.Read);
    }

    private static string Digest(Stream input)
    {
        var hash = Convert.ToHexStringLower(SHA256.HashData(input));
        input.Position = 0;
        return hash;
    }

    private static int Lightness(int argb) => 299 * ((argb >> 16) & 255) + 587 * ((argb >> 8) & 255) + 114 * (argb & 255);

    private static int[] Pixels(Bitmap bitmap)
    {
        var pixels = new int[checked(bitmap.Width * bitmap.Height)];
        var data = bitmap.LockBits(new Rectangle(Point.Empty, bitmap.Size), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            for (int y = 0; y < data.Height; y++)
                Marshal.Copy(data.Scan0 + y * data.Stride, pixels, y * data.Width, data.Width);
        }
        finally { bitmap.UnlockBits(data); }
        return pixels;
    }
}
