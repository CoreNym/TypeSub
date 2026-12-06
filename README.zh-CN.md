# TypeSub

[英文](README.md) | 中文

<p align="center">
  <img src="artwork/typesub-live-captions.png" alt="TypeSub 将麦克风语音实时转为 OBS 直播字幕" width="900">
</p>

![Version](https://img.shields.io/badge/version-1.0.0-blue)
![Windows: Electron](https://img.shields.io/badge/Windows-Electron-47848F)
![Linux: Electron](https://img.shields.io/badge/Linux-Electron-47848F)
![Engine](https://img.shields.io/badge/engine-Rust-DEA584)
![Migration](https://img.shields.io/badge/Rust%20migration-in%20progress-yellow)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

## 下载

[![下载 macOS Apple Silicon 安装包](https://img.shields.io/badge/macOS-ARM64%20DMG-333333?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/CoreNym/TypeSub/releases/download/1.0.0/Typesub-1.0.0-arm64.dmg)

[![下载 Windows ARM64 安装包](https://img.shields.io/badge/Windows-ARM64%20EXE-0078D4?style=for-the-badge)](https://github.com/CoreNym/TypeSub/releases/download/1.0.0/Typesub-Setup-1.0.0-arm64.exe)

[![下载 Windows x64 安装包](https://img.shields.io/badge/Windows-x64%20EXE-0078D4?style=for-the-badge)](https://github.com/CoreNym/TypeSub/releases/download/1.0.0/Typesub-Setup-1.0.0-x64.exe)

[![下载 Linux x64 安装包](https://img.shields.io/badge/Linux-x64%20DEB-A81D33?style=for-the-badge&logo=debian&logoColor=white)](https://github.com/CoreNym/TypeSub/releases/download/1.0.0/typesub_1.0.0_amd64.deb)

[![下载 Linux ARM64 安装包](https://img.shields.io/badge/Linux-ARM64%20DEB-A81D33?style=for-the-badge&logo=debian&logoColor=white)](https://github.com/CoreNym/TypeSub/releases/download/1.0.0/typesub_1.0.0_arm64.deb)

TypeSub 识别麦克风语音，在 OBS 浏览器来源逐字显示字幕，也支持为汉字显示拼音。Windows、Linux 和 macOS 共用 Electron 工作台和 Rust 字幕引擎。

在「诊断 → 界面语言」可以切换中英文，选择会在下次启动时保留。

## 能玩什么

- 点工作台里的「试一试」，看 Rust 引擎驱动的逐字字幕。标点会稍作停顿，进度落后时会追赶，文本改写时也能保留没变的部分。
- 横排、竖排都能选，再搭配左起、居中、右起；拼音、声调、字体、颜色、描边、背景和打字间隔也能随手调。
- 懒得从头调的话，直接用游戏娱乐、语音房或教学竖排预设。设置会自动保存，下次打开接着用。
- Windows 上关闭窗口后，字幕仍会在后台运行，可从托盘重新打开窗口。Linux 上可最小化窗口，让字幕继续运行。
- 在「工作台 → 输出状态」点击「导出 SRT 字幕」，可保存本轮识别中已断句的字幕。请在开始下一轮识别或退出前保存。

## 跑起来

在目标系统安装 Node.js、npm 和 Rust。Windows x64 使用 Rust MSVC 工具链，并需要 Visual Studio C++ 构建工具和 Windows SDK。

```powershell
npm ci
npm start
```

`npm start` 编译 Rust 字幕引擎并打开 Electron 工作台。让 TypeSub 和 OBS 在同一台电脑运行。在 TypeSub 工作台点击「复制 URL」，再在 OBS 添加「浏览器」来源并粘贴 URL。把来源属性里的宽度和高度设为需要的字幕区域。字幕会按来源尺寸自动换行，空间不足时按整行或整列翻页。

如果 TypeSub 未检测到本地语音模型，可以在「输入」中点击「下载模型（134 MB）」，下载支持普通话和英语的 Zipformer 模型。在「输入 → 麦克风」选择设备，然后点击「开始识别」进行离线识别。切换设备前请先暂停识别，列表里没有所需设备时可点击「刷新设备」。也可以先用「试一试」检查 OBS 是否收到示例字幕。

在 Linux x64 运行 `npm run dist:linux`，会在 `release/` 生成 AppImage 和 Debian 安装包。在 Ubuntu 或 Debian 上，可以用 `sudo apt install ./release/typesub_<版本>_amd64.deb` 安装，把 `<版本>` 替换为实际版本号。安装包会为限制非特权用户命名空间的系统配置 Electron 沙箱。

使用 AppImage 时，先用 `chmod +x` 添加执行权限，再以普通用户启动。如果系统无法使用 FUSE，可以加上 `--appimage-extract-and-run` 启动。安装语音模型需要支持 bzip2 的 `tar`。如果 Ubuntu 启动 AppImage 时报告 Chromium 沙箱错误，请使用 Debian 安装包。

在 Windows x64 上运行 `npm run dist:windows`，即可生成 Electron NSIS 安装包 `release/TypeSub-Setup-<版本>-x64.exe`。运行 `npm run pack` 可生成解包版。从 0.1.2 原生 Windows 安装包迁移时，先退出并卸载旧应用，保留 `%APPDATA%\TypeSub` 目录即可沿用设置、OBS 地址和已下载的模型。使用过 AI 校对的用户请在工作台重新填写 API Key。

在 macOS 上运行 `npm run dist:mac`，即可在 `release/` 下生成适用于当前架构的 Electron DMG 安装包。

### 选用 AI 字幕优化

在「AI 优化」填写 API Key 和模型名称，可填写兼容 Chat Completions 的 API Base URL。Base URL 留空时使用默认端点。TypeSub 先显示辨识原文，断句后将文字送去校对。API 未配置、出错或超过 2 秒时，原文会保留。请选择低延迟模型。对于有对应参数的服务，TypeSub 会关闭推理或设为较低档位。

开发时修改主进程后，请从托盘完全退出旧进程，再运行 `npm run dev`。

使用以下命令运行引擎测试、应用测试和 Electron 界面检查。界面检查会打开独立的临时工作台。

```powershell
npm run test:engine
npm run test:app
npm run test:ui
```

## 许可证

MIT，见 [LICENSE](LICENSE)。

如遇问题，请提交 Issue 或联系邮箱：contact@tpdsite.com
