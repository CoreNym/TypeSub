import SwiftUI

@main
struct MyApp: App {
    @State private var session = CaptionSession()

    var body: some Scene {
        WindowGroup {
            StudioView(session: session)
                .frame(minWidth: 940, minHeight: 680)
        }
        .defaultSize(width: 1120, height: 780)
        .windowResizability(.contentMinSize)
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unified)

        MenuBarExtra("TypeSub", systemImage: "captions.bubble.fill") {
            Text(session.status)
            Divider()
            if session.modelInstalled {
                Button(session.isListening ? "停止识别" : "开始识别") {
                    session.isListening ? session.stop() : session.start()
                }
            } else {
                Button(session.isInstallingModel ? "正在安装本地模型…" : "下载本地语音模型（约 134 MB）") {
                    Task { await session.installSpeechModel() }
                }
                .disabled(session.isInstallingModel)
            }
            Button(session.captionVisible ? "隐藏 OBS 字幕" : "显示 OBS 字幕") {
                session.setCaptionVisible(!session.captionVisible)
            }
            Button("清空字幕") { session.clear() }
            Divider()
            Button("退出 TypeSub") { NSApplication.shared.terminate(nil) }
        }
    }
}
