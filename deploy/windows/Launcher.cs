using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Drawing;

internal static class Program
{
    private const string InstanceName = @"Local\MemeForgeLauncher";

    [STAThread]
    private static void Main()
    {
        bool headless = Environment.GetEnvironmentVariable("MEME_FORGE_LAUNCHER_HEADLESS") == "1";
        if (!headless)
            Application.EnableVisualStyles();
        using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset, InstanceName + "Open"))
        using (var mutex = new Mutex(false, InstanceName))
        {
            bool acquired;
            try
            {
                acquired = mutex.WaitOne(0);
            }
            catch (AbandonedMutexException)
            {
                acquired = true;
            }
            if (!acquired)
            {
                activate.Set();
                return;
            }

            try
            {
                using (var launcher = new Launcher(activate, headless))
                    Application.Run(launcher);
            }
            catch (Exception error)
            {
                if (headless)
                    Console.Error.WriteLine(error.Message);
                else
                    MessageBox.Show(error.Message, "Meme Forge", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Environment.ExitCode = 1;
            }
            finally
            {
                mutex.ReleaseMutex();
            }
        }
    }
}

internal sealed class Launcher : ApplicationContext
{
    private const string ReadyPrefix = "Meme Forge ready at ";
    private const int DefaultPort = 28787;
    private readonly EventWaitHandle activate;
    private readonly bool headless;
    private readonly Process server;
    private readonly NotifyIcon tray;
    private readonly System.Windows.Forms.Timer timer;
    private readonly string logPath;
    private readonly string portPath;
    private readonly object logLock = new object();
    private readonly ToolStripMenuItem openItem;
    private readonly Stopwatch starting = Stopwatch.StartNew();
    private volatile string url;
    private bool opened;

    public Launcher(EventWaitHandle activate, bool headless)
    {
        this.activate = activate;
        this.headless = headless;
        string installDirectory = AppDomain.CurrentDomain.BaseDirectory;
        string appDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Meme Forge");
        if (headless)
            appDirectory = Environment.GetEnvironmentVariable("MEME_FORGE_LAUNCHER_DATA_DIRECTORY") ?? appDirectory;
        Directory.CreateDirectory(appDirectory);
        logPath = Path.Combine(appDirectory, "startup.log");
        portPath = Path.Combine(appDirectory, "port.txt");
        File.WriteAllText(logPath, "", Encoding.UTF8);

        var settings = new ProcessStartInfo
        {
            FileName = Path.Combine(installDirectory, "runtime", "node.exe"),
            Arguments = "server/index.mjs",
            WorkingDirectory = installDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        settings.EnvironmentVariables["NODE_ENV"] = "production";
        settings.EnvironmentVariables["HOST"] = "127.0.0.1";
        settings.EnvironmentVariables["PORT"] = PreferredPort().ToString();
        settings.EnvironmentVariables["DATA_DIR"] = Path.Combine(appDirectory, "data");
        settings.EnvironmentVariables["MEME_FORGE_MODE"] = "local";
        settings.EnvironmentVariables["MEME_FORGE_PUBLIC_ORIGIN"] = "";
        settings.EnvironmentVariables["MEME_FORGE_PROXY_AUTH"] = "false";
        settings.EnvironmentVariables["MEME_FORGE_FALLBACK_PORT"] = "1";
        settings.EnvironmentVariables["MEME_FORGE_EXIT_ON_STDIN_END"] = "1";

        server = new Process { StartInfo = settings };
        server.OutputDataReceived += delegate(object sender, DataReceivedEventArgs line) { ReadLine(line.Data, true); };
        server.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs line) { ReadLine(line.Data, false); };
        if (!server.Start())
            throw new InvalidOperationException("无法启动 Meme Forge 服务。");
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();

        if (!headless)
        {
            openItem = new ToolStripMenuItem("打开工作台", null, delegate { OpenWorkspace(); });
            openItem.Enabled = false;
            var menu = new ContextMenuStrip();
            menu.Items.Add(openItem);
            menu.Items.Add("打开日志", null, delegate { Open(logPath); });
            menu.Items.Add("退出", null, delegate { ExitThread(); });
            tray = new NotifyIcon { Icon = SystemIcons.Application, Text = "Meme Forge 正在启动", ContextMenuStrip = menu, Visible = true };
            tray.DoubleClick += delegate { OpenWorkspace(); };
        }
        timer = new System.Windows.Forms.Timer { Interval = 250 };
        timer.Tick += Tick;
        timer.Start();
    }

    private int PreferredPort()
    {
        try
        {
            int savedPort;
            if (int.TryParse(File.ReadAllText(portPath), out savedPort) && savedPort > 0 && savedPort <= 65535)
                return savedPort;
        }
        catch (IOException)
        {
            // The first launch has no saved port.
        }
        return DefaultPort;
    }

    private void ReadLine(string line, bool stdout)
    {
        if (line == null)
            return;
        Uri candidate = null;
        if (stdout && line.StartsWith(ReadyPrefix, StringComparison.Ordinal))
        {
            Uri parsed;
            if (Uri.TryCreate(line.Substring(ReadyPrefix.Length), UriKind.Absolute, out parsed) &&
                parsed.Scheme == Uri.UriSchemeHttp && parsed.Host == "127.0.0.1" && parsed.Port > 0)
                candidate = parsed;
        }
        try
        {
            lock (logLock)
            {
                if (candidate != null)
                    File.WriteAllText(portPath, candidate.Port.ToString(), Encoding.UTF8);
                File.AppendAllText(logPath, line + Environment.NewLine, Encoding.UTF8);
            }
        }
        catch (IOException)
        {
            // Log rotation or a file lock must not block opening the running workspace.
        }
        if (candidate != null)
            url = candidate.AbsoluteUri;
    }

    private void Tick(object sender, EventArgs eventArgs)
    {
        if (server.HasExited || (url == null && starting.Elapsed.TotalSeconds >= 60))
        {
            timer.Stop();
            if (!headless)
                MessageBox.Show("服务启动失败或已停止。启动日志位于 " + logPath,
                    "Meme Forge", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Environment.ExitCode = 1;
            ExitThread();
            return;
        }

        if (headless || url == null)
            return;

        bool requested = activate.WaitOne(0);
        if (!opened)
        {
            opened = true;
            openItem.Enabled = true;
            tray.Text = "Meme Forge";
            OpenWorkspace();
        }
        else if (requested)
            OpenWorkspace();
    }

    private void OpenWorkspace()
    {
        if (url != null)
            Open(url);
    }

    private static void Open(string target)
    {
        try
        {
            Process.Start(new ProcessStartInfo { FileName = target, UseShellExecute = true });
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Meme Forge", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    protected override void ExitThreadCore()
    {
        timer.Dispose();
        if (tray != null)
        {
            tray.Visible = false;
            tray.ContextMenuStrip.Dispose();
            tray.Dispose();
        }
        if (!server.HasExited)
        {
            server.StandardInput.Close();
            if (!server.WaitForExit(9500))
                server.Kill();
        }
        server.Dispose();
        base.ExitThreadCore();
    }
}
