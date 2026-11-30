using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;
using Windows.ApplicationModel.DataTransfer;
using Forms = System.Windows.Forms;

namespace TypeSub.WinUI;

public sealed partial class MainWindow : Window
{
    private const string StudioHost = "typesub.local";
    private const string StudioUrl = $"https://{StudioHost}/index.html";
    private readonly BridgeClient _bridge;
    private readonly MicrophoneCapture _microphone;
    private readonly TaskCompletionSource<bool> _bridgeReady = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly SemaphoreSlim _settingsLock = new(1, 1);
    private readonly Forms.NotifyIcon _tray;
    private readonly Forms.ToolStripMenuItem _openStudio = new();
    private readonly Forms.ToolStripMenuItem _toggleCanvas = new();
    private readonly Forms.ToolStripMenuItem _toggleRecognition = new();
    private readonly Forms.ToolStripMenuItem _requestAdmin = new();
    private readonly Forms.ToolStripMenuItem _exitApp = new();
    private TaskCompletionSource<string>? _speechReady;
    private string? _session;
    private bool _loadingStudio;
    private bool _starting;
    private bool _exiting;
    private bool _english = true;
    private bool _rendererReady;
    private JsonNode? _lastFrame;

    public MainWindow(BridgeClient bridge, string assets)
    {
        InitializeComponent();
        _bridge = bridge;
        _microphone = new MicrophoneCapture(bridge);
        _microphone.LevelChanged += level => DispatcherQueue.TryEnqueue(() => Send("speech", new { type = "level", value = level }));
        _microphone.Failed += message => DispatcherQueue.TryEnqueue(() => _ = HandleMicrophoneFailureAsync(message));
        _bridge.EventReceived += (type, data) => DispatcherQueue.TryEnqueue(() => HandleEvent(type, data));
        WindowRoot.Loaded += (_, _) => _ = LoadStudioAsync(assets);
        ConfigureTitleBar();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1120, 780));
        _tray = new Forms.NotifyIcon
        {
            Icon = System.Drawing.SystemIcons.Application,
            Text = "TypeSub",
            ContextMenuStrip = new Forms.ContextMenuStrip(),
            Visible = true
        };
        _tray.ContextMenuStrip.Items.AddRange([_openStudio, _toggleCanvas, _toggleRecognition, new Forms.ToolStripSeparator(), _requestAdmin, _exitApp]);
        _tray.DoubleClick += (_, _) => OpenStudio();
        _openStudio.Click += (_, _) => OpenStudio();
        _toggleCanvas.Click += (_, _) => DispatcherQueue.TryEnqueue(() => Send("hotkey", "toggleCanvas"));
        _toggleRecognition.Click += (_, _) => DispatcherQueue.TryEnqueue(() => Send("hotkey", "toggleRecognition"));
        _requestAdmin.Click += (_, _) => DispatcherQueue.TryEnqueue(() => _ = RequestAdminAsync());
        _exitApp.Click += (_, _) => DispatcherQueue.TryEnqueue(() => _ = ExitAsync());
        UpdateTrayLanguage();
        AppWindow.Closing += (_, args) => { args.Cancel = true; AppWindow.Hide(); };
    }

    private void ConfigureTitleBar()
    {
        if (!Microsoft.UI.Windowing.AppWindowTitleBar.IsCustomizationSupported())
        {
            WindowDragRegion.Visibility = Visibility.Collapsed;
            return;
        }
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(WindowDragRegion);
        var titleBar = AppWindow.TitleBar;
        titleBar.ButtonBackgroundColor = titleBar.ButtonInactiveBackgroundColor = default(Windows.UI.Color);
        titleBar.ButtonForegroundColor = new Windows.UI.Color { A = 255, R = 31, G = 43, B = 51 };
        titleBar.ButtonInactiveForegroundColor = new Windows.UI.Color { A = 255, R = 98, G = 103, B = 107 };
    }

    private async Task LoadStudioAsync(string assets)
    {
        if (_loadingStudio) return;
        _loadingStudio = true;
        try
        {
            await StudioWebView.EnsureCoreWebView2Async();
            var web = StudioWebView.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping(StudioHost, assets, CoreWebView2HostResourceAccessKind.Deny);
            web.Settings.AreDefaultContextMenusEnabled = false;
            web.NavigationStarting += (_, args) =>
            {
                args.Cancel = args.Uri != StudioUrl;
                if (!args.Cancel) _rendererReady = false;
            };
            web.NewWindowRequested += (_, args) => args.Handled = true;
            web.WebMessageReceived += OnWebMessage;
            _ = _bridge.ListenAsync();
            StudioWebView.Source = new Uri(StudioUrl);
        }
        catch (Exception error)
        {
            StudioWebView.Visibility = Visibility.Collapsed;
            StartupError.Text = $"TypeSub could not open the studio.\n{error.Message}";
            StartupError.Visibility = Visibility.Visible;
        }
    }

    internal void OpenStudio() => DispatcherQueue.TryEnqueue(() =>
    {
        AppWindow.Show();
        if (AppWindow.Presenter is Microsoft.UI.Windowing.OverlappedPresenter
            { State: Microsoft.UI.Windowing.OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        Activate();
    });

    private void UpdateTrayLanguage()
    {
        _openStudio.Text = _english ? "Open studio" : "打开工作台";
        _toggleCanvas.Text = _english ? "Show/hide captions" : "显示或隐藏字幕";
        _toggleRecognition.Text = _english ? "Start/stop recognition" : "开始或停止识别";
        _requestAdmin.Text = _english ? "Request administrator access" : "请求管理员权限";
        _exitApp.Text = _english ? "Quit TypeSub" : "退出 TypeSub";
    }

    public void DisposeTray()
    {
        _tray.ContextMenuStrip?.Dispose();
        _tray.Dispose();
    }

    private async void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (args.Source != StudioUrl) return;
        var request = JsonNode.Parse(args.WebMessageAsJson) as JsonObject;
        if (request?["id"] is not JsonValue idValue || !idValue.TryGetValue<int>(out var id)) return;
        try
        {
            var method = request["method"]?.GetValue<string>() ?? "";
            var values = request["args"] as JsonArray ?? new JsonArray();
            var result = await DispatchAsync(method, values);
            Post(new { type = "response", id, data = result });
        }
        catch (Exception error)
        {
            Post(new { type = "response", id, error = error.Message });
        }
    }

    private async Task<object?> DispatchAsync(string method, JsonArray args)
    {
        var value = args.Count > 0 ? args[0] : null;
        switch (method)
        {
            case "runtime":
            {
                await _bridgeReady.Task.WaitAsync(TimeSpan.FromSeconds(5));
                var runtime = await _bridge.CallAsync("runtime");
                _english = runtime?["config"]?["language"]?.ToString() == "en";
                UpdateTrayLanguage();
                _requestAdmin.Enabled = runtime?["elevated"]?.GetValue<bool>() != true;
                var state = await _bridge.CallAsync("state");
                if (runtime is JsonObject info)
                {
                    info["captionVisible"] = state?["visible"]?.DeepClone();
                    info["recognition"] = _session is null ? "idle" : "listening";
                    info["initialFrame"] = _lastFrame?.DeepClone();
                }
                _rendererReady = true;
                return runtime;
            }
            case "language":
                _english = value?.ToString() == "en";
                UpdateTrayLanguage();
                return await _bridge.CallAsync("language", value);
            case "microphones":
                return MicrophoneCapture.Devices().Select(device => new { deviceId = device.Number.ToString(CultureInfo.InvariantCulture), label = device.Name }).ToArray();
            case "start":
                return await StartRecognitionAsync(value?.ToString());
            case "stop":
                await StopRecognitionAsync();
                return new { ok = true };
            case "settings":
                await _settingsLock.WaitAsync();
                try { return await _bridge.CallAsync("settings", value); }
                finally { _settingsLock.Release(); }
            case "caption":
                if (_session is not null && value?["clear"]?.GetValue<bool>() != true) await StopRecognitionAsync();
                return await _bridge.CallAsync("caption", value);
            case "copy":
                var package = new DataPackage();
                package.SetText(value?.GetValue<string>() ?? "");
                Clipboard.SetContent(package);
                return null;
            case "export":
                return ExportDiagnostics(value);
            case "retryOverlay":
            case "download":
                return await _bridge.CallAsync(method);
            case "ai":
            case "visible":
            case "open":
                return await _bridge.CallAsync(method, value);
            default:
                throw new InvalidOperationException("Unknown studio action.");
        }
    }

    private async Task<object> StartRecognitionAsync(string? selectedMicrophone)
    {
        if (_starting || _session is not null) return new { ok = false, message = "Speech recognition is already running." };
        _starting = true;
        _speechReady = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            var result = await _bridge.CallAsync("start", 16000);
            if (result?["ok"]?.GetValue<bool>() != true)
                return new { ok = false, message = result?["message"]?.ToString() ?? "Recognition could not start." };
            var id = result["id"]?.GetValue<string>() ?? "";
            var readyId = await _speechReady.Task.WaitAsync(TimeSpan.FromSeconds(35));
            if (id != readyId) throw new InvalidOperationException("Recognition session changed unexpectedly.");
            var device = int.TryParse(selectedMicrophone, out var number) ? number : -1;
            _microphone.Start(device, id);
            _session = id;
            return new { ok = true };
        }
        catch
        {
            await StopRecognitionAsync();
            throw;
        }
        finally
        {
            _speechReady = null;
            _starting = false;
        }
    }

    private async Task StopRecognitionAsync()
    {
        _microphone.Stop();
        var id = _session;
        _session = null;
        if (id is null) await _bridge.CallAsync("stop");
        else await _bridge.CallAsync("stop", id);
    }

    private async Task HandleMicrophoneFailureAsync(string message)
    {
        if (_session is null) return;
        try { await StopRecognitionAsync(); }
        catch (Exception error) { message = $"{message} {error.Message}"; }
        Send("speech", new { type = "status", status = "error", message });
    }

    private void HandleEvent(string type, JsonNode? data)
    {
        switch (type)
        {
            case "connected":
                _bridgeReady.TrySetResult(true);
                break;
            case "activate":
                OpenStudio();
                break;
            case "frame":
                _lastFrame = data;
                Send(type, data);
                break;
            case "hotkey":
            case "elevation":
                Send(type, data);
                break;
            case "download":
                Send("speech", new { type = "download", progress = data });
                break;
            case "speech":
                var status = data?["status"]?.ToString();
                if (status == "listening") _speechReady?.TrySetResult(data?["id"]?.ToString() ?? "");
                if (status == "error")
                {
                    var message = data?["message"]?.ToString() ?? "Recognition stopped.";
                    if (_speechReady is not null) _speechReady.TrySetException(new InvalidOperationException(message));
                    else Send("speech", new { type = "status", status, message });
                    _microphone.Stop();
                    _session = null;
                }
                break;
        }
    }

    private void Send(string type, object? data)
    {
        if (_rendererReady) Post(new { type, data });
    }

    private void Post(object payload)
    {
        if (_exiting || StudioWebView.Source?.AbsoluteUri != StudioUrl) return;
        StudioWebView.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(payload));
    }

    private bool ExportDiagnostics(JsonNode? report)
    {
        using var picker = new Forms.SaveFileDialog
        {
            FileName = $"typesub-diagnostics-{DateTime.Now:yyyy-MM-dd}.json",
            Filter = "JSON (*.json)|*.json",
            DefaultExt = "json",
            AddExtension = true
        };
        if (picker.ShowDialog() != Forms.DialogResult.OK) return false;
        File.WriteAllText(picker.FileName, report?.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) ?? "{}");
        return true;
    }

    private async Task RequestAdminAsync()
    {
        _requestAdmin.Enabled = false;
        try
        {
            var result = await _bridge.CallAsync("admin");
            if (result?["alreadyElevated"]?.GetValue<bool>() == true || result?["relaunched"]?.GetValue<bool>() == true) return;
            Send("elevation", new { ok = false, message = result?["message"]?.ToString() });
        }
        catch (Exception error) { Send("elevation", new { ok = false, message = error.Message }); }
        _requestAdmin.Enabled = true;
    }

    private async Task ExitAsync()
    {
        if (_exiting) return;
        _exiting = true;
        DisposeTray();
        _microphone.Dispose();
        try { await _bridge.CallAsync("quit").WaitAsync(TimeSpan.FromSeconds(1)); } catch { }
        _bridge.Dispose();
        Application.Current.Exit();
    }
}
