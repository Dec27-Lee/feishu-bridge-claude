// 从一张大图生成全部图标资产（favicon / 应用图标 / .app 的 icns）。
//
// 为什么要专门写一个生成器：以前的小尺寸帧是「大图 → 256 → 48」这样两段缩放来的，
// 连降两次比一次降到底糊得多；而任务栏正好要 48px（150% 缩放下 Windows 的图标就是
// 48×48），所以糊在任务栏上最明显。这里统一从原始大图开始，逐级减半再收尾，
// 最后按尺寸补一点 unsharp（小图放大后边缘更实）。
//
// 用法（Windows，仓库自带 .NET Framework 的 csc）：
//   csc /nologo /out:gen-icons.exe /r:System.Drawing.dll gen-icons.cs
//   gen-icons.exe <原始大图.png> <仓库根目录>
//
// 只依赖 System.Drawing，没有第三方库；生成的资产都进仓库，平时不需要重跑。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

class GenIcons
{
    // 每个尺寸补多少锐度：大图不需要，越小小补得越多（但别过头，会有光晕）
    static double AmountFor(int size)
    {
        if (size >= 256) return 0;
        if (size >= 128) return 0.25;
        if (size >= 64) return 0.40;
        if (size >= 48) return 0.55;
        if (size >= 32) return 0.65;
        if (size >= 24) return 0.75;
        return 0.85;
    }

    static double SigmaFor(int size) { return size >= 48 ? 0.6 : 0.45; }

    // 多级减半：一次从 1385 缩到 48 会丢高频，逐级缩每次只缩一半，观感更接近原图
    static Bitmap Down(Bitmap src, int size)
    {
        Bitmap cur = src;
        int w = src.Width, h = src.Height;
        while (w / 2 >= size && h / 2 >= size)
        {
            var next = new Bitmap(w / 2, h / 2, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(next))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.DrawImage(cur, 0, 0, w / 2, h / 2);
            }
            if (!ReferenceEquals(cur, src)) cur.Dispose();
            cur = next; w /= 2; h /= 2;
        }
        var fin = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(fin))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.DrawImage(cur, 0, 0, size, size);
        }
        if (!ReferenceEquals(cur, src)) cur.Dispose();
        return fin;
    }

    // 可分离高斯 + unsharp：out = src + amount * (src - blur)
    static Bitmap Sharpen(Bitmap src, double amount, double sigma)
    {
        if (amount <= 0) return new Bitmap(src);
        int w = src.Width, h = src.Height;
        var dst = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        int r = Math.Max(1, (int)Math.Ceiling(sigma * 2));
        var k = new double[r * 2 + 1];
        double sum = 0;
        for (int i = -r; i <= r; i++) { k[i + r] = Math.Exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
        for (int i = 0; i < k.Length; i++) k[i] /= sum;

        var px = new double[w * h * 4];
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                var c = src.GetPixel(x, y);
                int i = (y * w + x) * 4;
                px[i] = c.R; px[i + 1] = c.G; px[i + 2] = c.B; px[i + 3] = c.A;
            }
        var blur = new double[px.Length];
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                double rr = 0, gg = 0, bb = 0, aa = 0;
                for (int j = -r; j <= r; j++)
                {
                    int yy = Math.Min(h - 1, Math.Max(0, y + j));
                    for (int i2 = -r; i2 <= r; i2++)
                    {
                        int xx = Math.Min(w - 1, Math.Max(0, x + i2));
                        int s = (yy * w + xx) * 4;
                        double wgt = k[j + r] * k[i2 + r];
                        rr += px[s] * wgt; gg += px[s + 1] * wgt; bb += px[s + 2] * wgt; aa += px[s + 3] * wgt;
                    }
                }
                int d = (y * w + x) * 4;
                blur[d] = rr; blur[d + 1] = gg; blur[d + 2] = bb; blur[d + 3] = aa;
            }
        for (int i = 0; i < px.Length; i++)
            px[i] = Math.Max(0, Math.Min(255, px[i] + amount * (px[i] - blur[i])));
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                int i = (y * w + x) * 4;
                dst.SetPixel(x, y, Color.FromArgb((int)px[i + 3], (int)px[i], (int)px[i + 1], (int)px[i + 2]));
            }
        return dst;
    }

    // 每个尺寸都从原图走一遍，按尺寸补锐。
    //
    // 但**设计稿单独导出的那一档优先**：src/logo-<尺寸>.png 存在就直接用，不再缩放。
    // 从 1385 的位图缩到 48，是一次位图重采样；设计工具导出 48 是从矢量直接栅格化，
    // 同样的 48×48，后者边缘干净得多（实测边缘能量 34.6 对 26.6）。
    //
    // 小尺寸（<=48）在没有单独导出时，裁掉四周 4% 再缩：原图的方块几乎占满画布，
    // 边缘那圈很淡的光晕在 48px 上会被放大成「糊」。大尺寸不裁——那里看得见圆角。
    static Bitmap Frame(Bitmap master, int size, string srcDir)
    {
        if (srcDir != null)
        {
            string given = Path.Combine(srcDir, "logo-" + size + ".png");
            if (File.Exists(given))
            {
                var g0 = new Bitmap(Image.FromFile(given));
                if (g0.Width == size && g0.Height == size) return g0;
                using (g0) { }   // 尺寸不对就忽略，走下面的常规路径
            }
        }

        Bitmap src = master;
        bool cropped = false;
        if (size <= 48)
        {
            int cx = (int)(master.Width * 0.04), cy = (int)(master.Height * 0.04);
            var r = new Rectangle(cx, cy, master.Width - cx * 2, master.Height - cy * 2);
            src = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(src))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(master, new Rectangle(0, 0, r.Width, r.Height), r, GraphicsUnit.Pixel);
            }
            cropped = true;
        }
        try
        {
            using (var raw = Down(src, size))
                return Sharpen(raw, AmountFor(size), SigmaFor(size));
        }
        finally
        {
            if (cropped) src.Dispose();
        }
    }

    static byte[] Png(Bitmap b)
    {
        using (var ms = new MemoryStream()) { b.Save(ms, ImageFormat.Png); return ms.ToArray(); }
    }

    // ICO：<=64 用 BMP(DIB) 条目（老工具链也认），更大用 PNG 条目（Vista+ 标准做法）
    static void WriteIco(string path, Bitmap master, int[] sizes, string srcDir)
    {
        var frames = new List<KeyValuePair<int, byte[]>>();
        foreach (int s in sizes)
            using (var b = Frame(master, s, srcDir))
                frames.Add(new KeyValuePair<int, byte[]>(s, s <= 64 ? Dib(b) : Png(b)));

        using (var fs = File.Create(path))
        using (var bw = new BinaryWriter(fs))
        {
            bw.Write((ushort)0); bw.Write((ushort)1); bw.Write((ushort)frames.Count);
            int offset = 6 + 16 * frames.Count;
            foreach (var f in frames)
            {
                bw.Write((byte)(f.Key >= 256 ? 0 : f.Key));
                bw.Write((byte)(f.Key >= 256 ? 0 : f.Key));
                bw.Write((byte)0); bw.Write((byte)0);
                bw.Write((ushort)1); bw.Write((ushort)32);
                bw.Write(f.Value.Length);
                bw.Write(offset);
                offset += f.Value.Length;
            }
            foreach (var f in frames) bw.Write(f.Value);
        }
    }

    // 32 位 BGRA 的 DIB（含全 0 的 AND 掩码，供不认 alpha 的旧代码用）
    static byte[] Dib(Bitmap b)
    {
        int s = b.Width;
        int maskStride = ((s + 31) / 32) * 4;
        var buf = new byte[40 + s * s * 4 + maskStride * s];
        using (var bw = new BinaryWriter(new MemoryStream(buf)))
        {
            bw.Write(40); bw.Write(s); bw.Write(s * 2);
            bw.Write((ushort)1); bw.Write((ushort)32);
            bw.Write(0); bw.Write(s * s * 4); bw.Write(0); bw.Write(0); bw.Write(0); bw.Write(0);
            for (int y = s - 1; y >= 0; y--)
                for (int x = 0; x < s; x++)
                {
                    var c = b.GetPixel(x, y);
                    bw.Write(c.B); bw.Write(c.G); bw.Write(c.R); bw.Write(c.A);
                }
        }
        return buf;
    }

    // ICNS：每个条目就是一个 PNG 块
    static void WriteIcns(string path, Bitmap master, string srcDir)
    {
        var items = new[]
        {
            new[] { "icp4", "16" }, new[] { "icp5", "32" }, new[] { "icp6", "64" },
            new[] { "ic07", "128" }, new[] { "ic08", "256" }, new[] { "ic09", "512" }, new[] { "ic10", "1024" },
        };
        var chunks = new List<byte[]>();
        foreach (var it in items)
        {
            int size = int.Parse(it[1]);
            byte[] png;
            using (var b = Frame(master, size, srcDir)) png = Png(b);
            var chunk = new byte[8 + png.Length];
            Array.Copy(System.Text.Encoding.ASCII.GetBytes(it[0]), 0, chunk, 0, 4);
            chunk[4] = (byte)((chunk.Length >> 24) & 0xFF); chunk[5] = (byte)((chunk.Length >> 16) & 0xFF);
            chunk[6] = (byte)((chunk.Length >> 8) & 0xFF); chunk[7] = (byte)(chunk.Length & 0xFF);
            Array.Copy(png, 0, chunk, 8, png.Length);
            chunks.Add(chunk);
        }
        int total = 8 + chunks.Sum(c => c.Length);
        using (var fs = File.Create(path))
        using (var bw = new BinaryWriter(fs))
        {
            bw.Write(System.Text.Encoding.ASCII.GetBytes("icns"));
            bw.Write(new byte[] { (byte)((total >> 24) & 0xFF), (byte)((total >> 16) & 0xFF), (byte)((total >> 8) & 0xFF), (byte)(total & 0xFF) });
            foreach (var c in chunks) bw.Write(c);
        }
    }

    static void SavePng(Bitmap master, int size, string path, string srcDir)
    {
        using (var b = Frame(master, size, srcDir)) b.Save(path, ImageFormat.Png);
        Console.WriteLine("  " + path + "  " + size);
    }

    static void Main(string[] args)
    {
        if (args.Length < 2)
        {
            Console.WriteLine("用法：gen-icons.exe <原始大图.png> <仓库根目录>");
            Environment.Exit(2);
        }
        string masterPath = args[0], root = args[1];
        string srcDir = Path.Combine(root, "setup", "icons", "src");
        if (!Directory.Exists(srcDir)) srcDir = null;
        using (var master = new Bitmap(Image.FromFile(masterPath)))
        {
            Console.WriteLine("原始图 " + master.Width + "x" + master.Height);

            string ui = Path.Combine(root, "setup", "config-ui");
            SavePng(master, 256, Path.Combine(ui, "icon.png"), srcDir);
            SavePng(master, 180, Path.Combine(ui, "icon-180.png"), srcDir);
            SavePng(master, 512, Path.Combine(ui, "icon-512.png"), srcDir);
            WriteIco(Path.Combine(ui, "favicon.ico"), master, new[] { 16, 24, 32, 48, 64, 128, 256 }, srcDir);
            Console.WriteLine("  favicon.ico");

            SavePng(master, 512, Path.Combine(root, "platform", "linux", "logo.png"), srcDir);
            WriteIco(Path.Combine(root, "platform", "win32", "logo.ico"), master, new[] { 16, 24, 32, 48, 64, 128, 256 }, srcDir);
            Console.WriteLine("  platform/win32/logo.ico");

            WriteIcns(Path.Combine(root, "Feishu Bridge Claude.app", "Contents", "Resources", "AppIcon.icns"), master, srcDir);
            Console.WriteLine("  AppIcon.icns");
        }
    }
}

static class LinqSum
{
    public static int Sum(this IEnumerable<byte[]> src, Func<byte[], int> f)
    {
        int t = 0; foreach (var x in src) t += f(x); return t;
    }
}
