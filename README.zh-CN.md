# TypeSub

[英文](README.md) | 中文

<p align="center">
  <img src="LOGO.png" alt="TypeSub Logo" width="300">
</p>

> 软件正在开发初期,以下下载的是Pre-release版本

[![Download for Linux](https://img.shields.io/badge/Download-Linux_AMD64-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/Top-Dimension/TypeSub/releases/download/0.1.2/typesub_0.1.2_amd64.deb)
[![Download for Windows](https://img.shields.io/badge/Download-Windows_x64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/Top-Dimension/TypeSub/releases/download/0.1.2/TypeSub-Setup-0.1.2-x64.exe)
![Version](https://img.shields.io/badge/version-0.1.2-blue)
![Windows: WinUI 3](https://img.shields.io/badge/Windows-WinUI_3-0078D6)
![Linux: Electron](https://img.shields.io/badge/Linux-Electron-47848F)
![Engine](https://img.shields.io/badge/engine-Rust-DEA584)
![Migration](https://img.shields.io/badge/Rust%20migration-in%20progress-yellow)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**macOS：** macOS 版已作为独立 SwiftUI 前端进行适配和优化。由于我们项目目前的发布与签名准备原因，暂不提供 macOS 安装包；你可以按下方步骤从源码用 Xcode 构建。`typesub_macos` 仅是 macOS 前端，不是 Windows 或 Linux 版本。

TypeSub 识别麦克风的语音，在 OBS 浏览器来源逐字显示字幕，也支持为汉字显示拼音。

**Windows 桌面端已迁移到 WinUI 3，Linux 继续使用 Electron。** Windows 安装包内置 Node.js 字幕服务，两个平台都由 Rust 引擎控制字幕的逐字显示。

界面支持中文和英文，可在顶部或首次打开时切换；语言选择会在下次启动时保留。

## 能玩什么

- 点工作台里的「试一试」，看 Rust 引擎驱动的逐字字幕。标点会稍作停顿，进度落后时会追赶，文本改写时也能保留没变的部分。
- 横排、竖排都能选，再搭配左起、居中、右起；拼音、声调、字体、颜色、描边、背景和打字间隔也能随手调。
- 懒得从头调的话，直接用游戏娱乐、语音房或教学竖排预设。设置会自动保存，下次打开接着用。
- Windows 上关闭窗口后，字幕仍会在后台运行，可从托盘重新打开窗口。Linux 上可最小化窗口，让字幕继续运行。

## 跑起来

从源码运行需要 Node.js、npm 和 Rust。Windows 还需要 .NET 8 SDK，以及带 Windows App SDK 构建工具的 Visual Studio 2022。Windows 构建使用 Rust 的 MSVC 工具链，Linux x64 构建使用本机 GNU 工具链并生成 AppImage。

```powershell
npm install
npm start
```

`npm start` 会编译 Rust 引擎，在 Windows 上还会编译并打开 WinUI 界面；Linux 则打开原有 Electron 界面。让 TypeSub 和 OBS 在同一台电脑运行。在 TypeSub 工作台点击「复制 URL」，再在 OBS 添加「浏览器」来源并粘贴 URL。把来源属性里的宽度和高度设为需要的字幕区域。字幕会按来源尺寸自动换行，空间不足时按整行或整列翻页。

如果 TypeSub 未检测到本地语音模型，可以在「输入」中点击「下载模型（134 MB）」，下载支持普通话和英语的 Zipformer 模型。Windows 版的「组件」页面也提供下载按钮。在「输入 → 麦克风」选择设备，然后点击「开始识别」进行离线识别。切换设备前请先暂停识别，列表里没有所需设备时可点击「刷新设备」。也可以先用「试一试」检查 OBS 是否收到示例字幕。

在 Linux x64 运行 `npm run dist:linux`，会在 `release/` 生成 AppImage 和 Debian 安装包。在 Ubuntu 或 Debian 上，可以用 `sudo apt install ./release/typesub_<版本>_amd64.deb` 安装，把 `<版本>` 替换为实际版本号。安装包会为限制非特权用户命名空间的系统配置 Electron 沙箱。

使用 AppImage 时，先用 `chmod +x` 添加执行权限，再以普通用户启动。如果系统无法使用 FUSE，可以加上 `--appimage-extract-and-run` 启动。安装语音模型需要支持 bzip2 的 `tar`。如果 Ubuntu 启动 AppImage 时报告 Chromium 沙箱错误，请使用 Debian 安装包。

在 Windows x64 上安装 Inno Setup 6，再运行 `npm run dist:windows` 生成 `release/TypeSub-Setup-<版本>-x64.exe`。WinUI 3 安装包包含 WebView2 运行时安装程序。语音模型在安装后按需从 TypeSub 下载。

### macOS（从源码构建）

macOS 前端是 `typesub_macos/` 下的原生 SwiftUI 应用，使用 sherpa-onnx Swift package 进行本地语音识别，不依赖 Siri 或 Apple Speech。目前暂不提供安装包，请使用 Xcode 构建和运行：

1. 安装 Xcode，并打开 `typesub_macos/typesub_macos.xcodeproj`。
2. 在 Xcode 菜单选择 **File → Packages → Resolve Package Versions**，等待 `sherpa-onnx` 和 `onnxruntime-libs` 解析完成。首次解析需要网络连接。
3. 选择 `typesub_macos` scheme 和 **My Mac**，然后点 **Product → Run**。也可以在仓库根目录执行：

   ```sh
   xcodebuild -resolvePackageDependencies -project typesub_macos/typesub_macos.xcodeproj -scheme typesub_macos
   xcodebuild -project typesub_macos/typesub_macos.xcodeproj -scheme typesub_macos -configuration Debug -sdk macosx build
   ```

应用窗口打开时，会自动在应用内部启动本机 OBS 字幕输出服务，并在界面显示生成的字幕 URL。用户不需要另行启动后端进程。首次使用时，进入「输入」页面下载约 134 MB 的语音模型；按系统提示允许麦克风权限后，点击「开始识别」。模型安装后在本机运行。将应用里显示的 OBS URL 复制到 OBS「浏览器」来源即可。

遇到 **Missing package product 'sherpa-onnx'** 时，在 Xcode 里重新解析 package，并确认可以访问 GitHub，然后重新构建。若解析时报缓存目录权限错误，退出 Xcode 后用当前 macOS 账户在终端运行上面的 `xcodebuild -resolvePackageDependencies` 命令，或修复 Xcode DerivedData 和 SwiftPM 缓存的写入权限。识别无法启动时，检查「系统设置 → 隐私与安全性 → 麦克风」中是否允许 TypeSub 使用麦克风，并确认已在「输入」页面安装模型。OBS 页面空白时，确认 TypeSub 仍在运行，并重新复制应用当前显示的 URL。应用数据和下载的语音模型位于 `~/Library/Application Support/TypeSub/`。问题仍未解决时，反馈具体报错，并附上 Xcode 中相关的构建输出。

### 选用 AI 字幕优化

在「AI 优化」填写 API Key 和模型名称，可填写兼容 Chat Completions 的 API Base URL。Base URL 留空时使用默认端点。TypeSub 先显示辨识原文，断句后将文字送去校对。API 未配置、出错或超过 2 秒时，原文会保留。请选择低延迟模型。对于有对应参数的服务，TypeSub 会关闭推理或设为较低档位。

开发时修改主进程后，请从托盘完全退出旧进程，再运行 `npm run dev`。

运行应用和 Rust 引擎测试：

```powershell
npm run test:engine
npm run test:app
```

## 许可证

MIT，见 [LICENSE](LICENSE)。

如遇问题，请提交 Issue 或联系邮箱：contact@tpdsite.com
