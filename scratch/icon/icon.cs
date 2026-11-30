using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

public static class VeilIcon
{
    public static Bitmap Draw(int size)
    {
        int ss = 4;
        int bigSize = size * ss;
        Bitmap big = new Bitmap(bigSize, bigSize, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(big))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(Color.Transparent);
            g.ScaleTransform(bigSize / 100f, bigSize / 100f);

            Color dark = Color.FromArgb(255, 10, 11, 10);
            Color lime = Color.FromArgb(255, 200, 255, 77);

            using (SolidBrush bg = new SolidBrush(dark))
            using (SolidBrush limeBrush = new SolidBrush(lime))
            {
                using (GraphicsPath bgPath = new GraphicsPath())
                {
                    bgPath.AddArc(4, 4, 44, 44, 180, 90);
                    bgPath.AddArc(52, 4, 44, 44, 270, 90);
                    bgPath.AddArc(52, 52, 44, 44, 0, 90);
                    bgPath.AddArc(4, 52, 44, 44, 90, 90);
                    bgPath.CloseFigure();
                    g.FillPath(bg, bgPath);
                }

                // Rounded shield bottom (not a sharp point)
                using (GraphicsPath shieldPath = new GraphicsPath())
                {
                    shieldPath.StartFigure();
                    shieldPath.AddBezier(50, 13, 56.5f, 17.6f, 63.5f, 19.4f, 71, 20.5f);
                    shieldPath.AddLine(71, 20.5f, 71, 44);
                    shieldPath.AddBezier(71, 44, 71, 60, 61, 77, 50, 77);
                    shieldPath.AddBezier(50, 77, 39, 77, 29, 60, 29, 44);
                    shieldPath.AddLine(29, 44, 29, 20.5f);
                    shieldPath.AddBezier(29, 20.5f, 36.5f, 19.4f, 43.5f, 17.6f, 50, 13);
                    shieldPath.CloseFigure();
                    g.FillPath(limeBrush, shieldPath);
                }

                using (Pen pen = new Pen(dark, 9))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    g.DrawLines(pen, new PointF[] {
                        new PointF(38.5f, 50.5f),
                        new PointF(47, 59),
                        new PointF(62.5f, 41.5f)
                    });
                }
            }
        }

        Bitmap final = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (Graphics fg = Graphics.FromImage(final))
        {
            fg.InterpolationMode = InterpolationMode.HighQualityBicubic;
            fg.PixelOffsetMode = PixelOffsetMode.HighQuality;
            fg.Clear(Color.Transparent);
            fg.DrawImage(big, new Rectangle(0, 0, size, size));
        }
        big.Dispose();
        return final;
    }
}