import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

struct StudioView: View {
    let session: CaptionSession

    var body: some View {
        if let entry = Bundle.main.url(forResource: "index", withExtension: "html") {
            StudioWebView(entry: entry, session: session, state: StudioState(session))
                .ignoresSafeArea(.container, edges: .top)
                .preferredColorScheme(.light)
        } else {
            Text("找不到 TypeSub 工作台资源。")
        }
    }
}

private struct StudioState: Equatable {
    let text: String
    let syllables: [String]
    let cursor: Bool
    let listening: Bool
    let starting: Bool
    let microphoneLevel: Int
    let visible: Bool
    let status: String
    let overlayURL: String
    let overlayStatus: String
    let canRetryOverlay: Bool
    let modelInstalled: Bool
    let modelInstalling: Bool
    let error: String?

    init(_ session: CaptionSession) {
        text = session.visibleText
        syllables = text.isEmpty ? [] : session.syllables
        cursor = session.settings.cursorBlink && (session.isListening || !text.isEmpty)
        listening = session.isListening
        starting = session.isStarting
        microphoneLevel = session.microphoneLevel
        visible = session.captionVisible
        status = session.status
        overlayURL = session.overlayURL
        overlayStatus = session.overlayStatus
        canRetryOverlay = session.canRetryOverlay
        modelInstalled = session.modelInstalled
        modelInstalling = session.isInstallingModel
        error = session.errorMessage
    }

    var frame: [String: Any] {
        ["event": "frame", "typed": text, "syllables": syllables, "cursor": cursor]
    }

    var overlay: [String: Any] {
        ["overlayUrl": overlayURL, "overlayStatus": overlayStatus,
         "overlayError": overlayURL.isEmpty && canRetryOverlay ? ["code": "unavailable", "message": overlayStatus] as Any : NSNull()]
    }

    var model: [String: Any] {
        ["installed": modelInstalled,
         "progress": modelInstalling ? ["phase": "installing"] as Any : NSNull()]
    }
}

private struct StudioWebView: NSViewRepresentable {
    let entry: URL
    let session: CaptionSession
    let state: StudioState

    func makeCoordinator() -> Coordinator { Coordinator(session: session, entry: entry) }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(context.coordinator, name: "typeSub")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        context.coordinator.webView = webView
        webView.loadFileURL(entry, allowingReadAccessTo: entry.deletingLastPathComponent())
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.update(state)
    }

    static func dismantleNSView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "typeSub")
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        private let session: CaptionSession
        private let entry: URL
        weak var webView: WKWebView?
        private var ready = false
        private var prior: StudioState?

        init(session: CaptionSession, entry: URL) {
            self.session = session
            self.entry = entry
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            action.targetFrame?.isMainFrame == true && action.request.url == entry ? .allow : .cancel
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, message.frameInfo.request.url == entry,
                  let request = message.body as? [String: Any], let id = request["id"] as? Int,
                  let method = request["method"] as? String else { return }
            let args = request["args"] as? [Any] ?? []
            Task { @MainActor in
                do {
                    let result = try await dispatch(method, value: args.first)
                    post(["type": "response", "id": id, "data": result])
                    if method == "runtime" { ready = true }
                } catch {
                    post(["type": "response", "id": id, "error": error.localizedDescription])
                }
            }
        }

        func update(_ state: StudioState) {
            let previous = prior
            prior = state
            guard ready, let previous, previous != state else { return }
            if previous.text != state.text || previous.syllables != state.syllables || previous.cursor != state.cursor {
                send("frame", state.frame)
            }
            if previous.listening != state.listening || previous.starting != state.starting || previous.status != state.status {
                send("speech", ["type": "native-state", "recognition": state.listening ? "listening" : state.starting ? "starting" : "idle", "message": state.status])
            }
            if previous.microphoneLevel != state.microphoneLevel {
                send("speech", ["type": "level", "value": state.microphoneLevel])
            }
            if previous.visible != state.visible { send("speech", ["type": "visibility", "visible": state.visible]) }
            if previous.overlayURL != state.overlayURL || previous.overlayStatus != state.overlayStatus || previous.canRetryOverlay != state.canRetryOverlay {
                send("speech", ["type": "overlay", "overlay": state.overlay])
            }
            if previous.modelInstalled != state.modelInstalled || previous.modelInstalling != state.modelInstalling {
                send("speech", ["type": "model", "model": state.model])
            }
            if let error = state.error, error != previous.error { send("speech", ["type": "feedback", "message": error]) }
        }

        private func dispatch(_ method: String, value: Any?) async throws -> Any {
            switch method {
            case "runtime":
                let state = StudioState(session)
                var result = state.overlay
                result["version"] = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
                result["dataDir"] = session.dataDirectory
                result["logPath"] = session.logFile
                result["speechModel"] = state.model
                result["captionVisible"] = state.visible
                result["initialFrame"] = state.frame
                result["recognition"] = state.listening ? "listening" : state.starting ? "starting" : "idle"
                result["config"] = ["language": session.interfaceLanguage,
                  "settings": try JSONSerialization.jsonObject(with: JSONEncoder().encode(session.settings)),
                  "ai": ["baseUrl": session.aiBaseURL, "model": session.aiModel, "hasKey": session.hasAIKey]] as [String: Any]
                return result
            case "microphones":
                session.listMicrophones()
                return session.microphones.map { ["deviceId": $0.id, "label": $0.name] }
            case "start":
                session.update { $0.microphoneId = value as? String ?? "" }
                await session.startFromStudio()
                return ["ok": session.isListening, "message": session.errorMessage ?? "无法启动麦克风。"] as [String: Any]
            case "stop":
                session.stop()
            case "settings":
                guard let value, JSONSerialization.isValidJSONObject(value) else { throw StudioError.invalidRequest }
                let data = try JSONSerialization.data(withJSONObject: value)
                session.settings = try JSONDecoder().decode(CaptionSettings.self, from: data)
            case "language":
                session.interfaceLanguage = value as? String == "en" ? "en" : "zh-CN"
            case "download":
                await session.installSpeechModel()
                return ["ok": session.modelInstalled, "model": StudioState(session).model,
                        "message": session.errorMessage ?? session.modelInstallStatus] as [String: Any]
            case "retryOverlay":
                session.retryOverlay()
                return StudioState(session).overlay
            case "ai":
                let options = value as? [String: String] ?? [:]
                return session.saveStudioAI(baseURL: options["baseUrl"], model: options["model"], apiKey: options["apiKey"])
            case "caption":
                guard let value = value as? [String: Any] else { throw StudioError.invalidRequest }
                if value["clear"] as? Bool == true { session.clear() }
                else {
                    if session.isListening { session.stop() }
                    if value["optimize"] as? Bool == true { session.clear() }
                    session.setCaption(String((value["text"] as? String ?? "").prefix(120)))
                }
            case "visible":
                session.setCaptionVisible(value as? Bool ?? true)
            case "copy":
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value as? String ?? "", forType: .string)
            case "open":
                if value as? String == "logs", FileManager.default.fileExists(atPath: session.logFile) {
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: session.logFile)])
                } else {
                    let directory = URL(fileURLWithPath: session.dataDirectory, isDirectory: true)
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    NSWorkspace.shared.open(directory)
                }
            case "export":
                guard let value, JSONSerialization.isValidJSONObject(value) else { throw StudioError.invalidRequest }
                let data = try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
                return try await saveExport(data, name: "typesub-diagnostics", fileType: .json)
            case "transcript":
                return try JSONSerialization.jsonObject(with: JSONEncoder().encode(session.transcript))
            case "exportSrt":
                guard let content = value as? String, let type = UTType(filenameExtension: "srt") else {
                    throw StudioError.invalidRequest
                }
                return try await saveExport(Data(content.utf8), name: "TypeSub", fileType: type)
            default:
                throw StudioError.invalidRequest
            }
            return ["ok": true]
        }

        private func saveExport(_ data: Data, name: String, fileType: UTType) async throws -> Bool {
            let panel = NSSavePanel()
            panel.allowedContentTypes = [fileType]
            panel.nameFieldStringValue = "\(name)-\(Date.now.formatted(.iso8601.year().month().day())).\(fileType.preferredFilenameExtension ?? "")"
            let response = await panel.begin()
            guard response == .OK, let destination = panel.url else { return false }
            try data.write(to: destination, options: .atomic)
            return true
        }

        private func send(_ event: String, _ data: Any) { post(["type": event, "data": data]) }

        private func post(_ message: [String: Any]) {
            webView?.callAsyncJavaScript("window.receiveTypeSub(message)", arguments: ["message": message],
                                         in: nil, in: .page, completionHandler: nil)
        }
    }
}

private enum StudioError: LocalizedError {
    case invalidRequest
    var errorDescription: String? { "工作台请求无效。" }
}
