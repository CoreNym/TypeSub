# TypeSub

English | [Chinese](README.zh-CN.md)

<p align="center">
  <img src="LOGO.png" alt="TypeSub Logo" width="300">
</p>

> The downloads below are from pre-release 0.1.2. To try the Windows Electron migration, run the current source or build the installer using the steps below.

[![Download for Linux](https://img.shields.io/badge/Download-Linux_AMD64-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/Top-Dimension/TypeSub/releases/download/0.1.2/typesub_0.1.2_amd64.deb)
[![Download for Windows](https://img.shields.io/badge/Download-Windows_x64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/Top-Dimension/TypeSub/releases/download/0.1.2/TypeSub-Setup-0.1.2-x64.exe)
![Version](https://img.shields.io/badge/version-0.1.2-blue)
![Windows: Electron](https://img.shields.io/badge/Windows-Electron-47848F)
![Linux: Electron](https://img.shields.io/badge/Linux-Electron-47848F)
![Engine](https://img.shields.io/badge/engine-Rust-DEA584)
![Migration](https://img.shields.io/badge/Rust%20migration-in%20progress-yellow)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

TypeSub recognizes speech from your microphone and displays live captions one character at a time in an OBS Browser Source. Windows, Linux and macOS share an Electron studio and Rust caption engine. macOS also has a native SwiftUI client that uses the same studio interface.

Choose English or Chinese under **Diagnostics → Interface language**. TypeSub remembers your choice.

## Features

- Click "Try it" in the workspace to preview captions driven by the Rust engine. Punctuation adds a brief pause, the animation catches up when it falls behind, and text revisions preserve unchanged parts.
- Choose horizontal or vertical layout with left, center, or right alignment. Adjust pinyin, tones, fonts, colors, outlines, backgrounds, and typing intervals.
- Start with a gaming/entertainment, voice-room, or vertical teaching preset. Settings are saved automatically for the next launch.
- On Windows, closing the window keeps captions running in the background. Reopen the window from the system tray. On Linux, minimize the window to keep live captions running.
- Under **Studio → Output status**, select **Export SRT subtitles** to save the completed utterances for this recognition session. Save before starting another session or quitting.

## Getting started

Install Node.js, npm and Rust on the target operating system. On Windows x64, use the Rust MSVC toolchain with the Visual Studio C++ build tools and Windows SDK.

```powershell
npm ci
npm start
```

`npm start` builds the Rust caption engine and opens the Electron studio. Keep TypeSub running on the same PC as OBS. Copy the URL from the studio, add a **Browser** source in OBS, and paste the URL into the source properties. Set the source's **Width** and **Height** to the area you want to use. Captions reflow to the source dimensions and advance by complete lines or columns as they fill the available space.

If TypeSub cannot find a local model, click **Download model (134 MB)** under **Input** to download the Zipformer model for Mandarin and English. Choose a microphone under **Input → Microphone** and click **Start recognition** to transcribe offline. Pause recognition to switch devices, and click **Refresh devices** if your microphone is missing from the list. Click **Try it** to check the overlay with sample text.

Run `npm run dist:linux` on Linux x64 to build the AppImage and Debian package in `release/`. On Ubuntu or Debian, install `typesub_<version>_amd64.deb` with `sudo apt install ./release/typesub_<version>_amd64.deb`, substituting the release version. The package configures Electron's sandbox for systems that restrict unprivileged user namespaces.

To use the AppImage, make it executable with `chmod +x` and launch it as a regular user. If FUSE is unavailable, launch it with `--appimage-extract-and-run`. Installing the speech model requires `tar` with bzip2 support. Use the Debian package if Ubuntu reports a Chromium sandbox error when launching the AppImage.

On Windows x64, run `npm run dist:windows` to create the Electron NSIS installer at `release/TypeSub-Setup-<version>-x64.exe`. Use `npm run pack` for an unpacked app. When moving from the 0.1.2 native Windows installer, quit and uninstall that app first. Keep your `%APPDATA%\TypeSub` folder to reuse your settings, OBS URL and downloaded models. If you used AI correction, re-enter your API key in the studio.

### Optional native macOS client (Xcode)

The macOS frontend is a native SwiftUI app in `typesub_macos/`. It uses the sherpa-onnx Swift package for local speech recognition and does not use Siri or Apple Speech. An installer is not currently provided; build and run it with Xcode:

1. Install Xcode and open `typesub_macos/typesub_macos.xcodeproj`.
2. In Xcode, choose **File → Packages → Resolve Package Versions** and wait for `sherpa-onnx` and `onnxruntime-libs` to finish resolving. The first resolution requires network access.
3. Select the `typesub_macos` scheme and **My Mac**, then choose **Product → Run**. Alternatively, from the repository root:

   ```sh
   xcodebuild -resolvePackageDependencies -project typesub_macos/typesub_macos.xcodeproj -scheme typesub_macos
   xcodebuild -project typesub_macos/typesub_macos.xcodeproj -scheme typesub_macos -configuration Debug -sdk macosx build
   ```

When the app opens, it automatically starts its local OBS overlay output service inside the app and displays the generated URL in the interface. There is no separate backend process for users to launch. To begin transcription, open **Input**, download the approximately 134 MB speech model on first use, allow microphone access when macOS asks, then click **Start recognition**. The model runs locally after installation. Copy the OBS URL into an OBS **Browser** source.

If Xcode reports **Missing package product 'sherpa-onnx'**, resolve package versions again and check that GitHub is reachable; then build again. If package resolution fails with a cache permission error, quit Xcode and run the `xcodebuild -resolvePackageDependencies` command from Terminal under the same macOS account, or fix write permissions for Xcode's DerivedData and SwiftPM cache. If recognition cannot start, allow microphone access in **System Settings → Privacy & Security → Microphone**, install the model from **Input**, and retry. If OBS shows a blank page, confirm TypeSub remains open and copy the current URL shown in the app. App data and the downloaded speech model are stored under `~/Library/Application Support/TypeSub/`. If the issue persists, include the exact error and the relevant Xcode build output when reporting it.

### Optional AI correction

Under AI correction, enter an API key and model name. Leave Base URL empty to use the default endpoint, or enter a service that supports Chat Completions. TypeSub displays the raw recognition result immediately and sends the final text of each utterance for correction. The raw subtitle stays visible if the API is unconfigured, fails, or takes longer than two seconds. Choose a fast model with little or no reasoning. TypeSub disables or reduces reasoning where it knows how to configure the provider.

After changing the main process in development, quit the old process from the tray before running `npm run dev`.

Run these commands for the engine tests, application tests and Electron UI checks. The UI check opens a temporary studio window.

```powershell
npm run test:engine
npm run test:app
npm run test:ui
```

## License

MIT. See [LICENSE](LICENSE).

If you encounter a problem, please open an issue or contact: contact@tpdsite.com
