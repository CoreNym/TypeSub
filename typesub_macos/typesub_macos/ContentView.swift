import AVFoundation
import AudioToolbox
import CoreAudio
import CryptoKit
import Security
import SwiftUI

struct CaptionSettings: Codable {
    var orientation = "horizontal"
    var direction = "center"
    var pinyin = true
    var tone = true
    var pinyinSize = 55.0
    var verticalAnchor = "top"
    var centerMode = "block"
    var fontFamily = "PingFang SC"
    var fontSize = 64.0
    var backgroundMode = "transparent"
    var textColor = "#ffffff"
    var outlineColor = "#081019"
    var backgroundColor = "#18d27b"
    var outlineWidth = 3.0
    var minInterval = 45.0
    var cursorBlink = true
    var microphoneId = ""
    var preset = "gaming"
    var language = "zh-CN"
}

struct MicrophoneChoice: Identifiable, Hashable {
    var id: String
    var name: String
}

@MainActor
@Observable
final class CaptionSession {
    private static let speechModelID = "sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05"
    private static let speechModelSize = 133_898_007
    private static let speechModelSHA256 = "8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399"

    var status = "准备就绪"
    var isListening = false
    var sourceText = ""
    var visibleText = ""
    var errorMessage: String?
    var settings: CaptionSettings {
        didSet {
            saveSettings()
            publish()
        }
    }
    var microphones: [MicrophoneChoice] = []
    var aiBaseURL = UserDefaults.standard.string(forKey: "ai.baseURL") ?? "https://api.openai.com/v1"
    var aiModel = UserDefaults.standard.string(forKey: "ai.model") ?? ""
    var hasAIKey = false
    var aiStatus = "未设置，使用原文"
    var interfaceLanguage = UserDefaults.standard.string(forKey: "interface.language") ?? "zh-CN"
    var captionVisible = true
    var modelInstalled = false
    var isInstallingModel = false
    var modelInstallStatus = "尚未安装"

    private let audioEngine = AVAudioEngine()
    private let speechEngine = LocalSpeechEngine()
    private var audioConverter: AVAudioConverter?
    private var revealTask: Task<Void, Never>?
    private var hasAudioTap = false
    private let overlay = OverlayService.shared

    init() {
        if let data = UserDefaults.standard.data(forKey: "caption.settings"),
           let saved = try? JSONDecoder().decode(CaptionSettings.self, from: data) {
            settings = saved
        } else {
            settings = CaptionSettings()
        }
        if let savedKey = keychainKey() { hasAIKey = !savedKey.isEmpty }
        aiStatus = hasAIKey && !aiModel.isEmpty ? "AI 优化已启用" : "未设置，使用原文"
        modelInstalled = Self.hasSpeechModel
        modelInstallStatus = modelInstalled ? "已安装，可离线识别" : "首次使用需下载 134 MB 模型"
        speechEngine.onText = { [weak self] text, isFinal in
            guard let session = self else { return }
            Task { @MainActor [session, text, isFinal] in
                guard session.isListening else { return }
                session.setCaption(text)
                if isFinal { Task { await session.optimizeCaption(text) } }
            }
        }
        listMicrophones()
        overlay.start()
        publish()
    }

    var overlayURL: String { overlay.url }
    var overlayStatus: String { overlay.status }
    var canRetryOverlay: Bool { overlay.canRetry }
    var dataDirectory: String { Self.dataDirectoryURL.path }
    var logFile: String { Self.dataDirectoryURL.appendingPathComponent("typesub.log").path }
    private static var dataDirectoryURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("TypeSub", isDirectory: true)
    }
    private static var speechModelDirectory: URL {
        dataDirectoryURL.appendingPathComponent(speechModelID, isDirectory: true)
    }
    private static var hasSpeechModel: Bool {
        ["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt"].allSatisfy {
            let file = speechModelDirectory.appendingPathComponent($0)
            return (try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])).map {
                $0.isRegularFile == true && ($0.fileSize ?? 0) > 0
            } ?? false
        }
    }

    func installSpeechModel() async {
        guard !modelInstalled, !isInstallingModel else { return }
        isInstallingModel = true
        modelInstallStatus = "正在下载语音模型…"
        let root = Self.dataDirectoryURL
        let staging = root.appendingPathComponent(".speech-model-install-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
            let archive = staging.appendingPathComponent("model.tar.bz2")
            let url = URL(string: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/\(Self.speechModelID).tar.bz2")!
            let (downloaded, response) = try await URLSession.shared.download(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                throw SpeechModelError.download
            }
            try FileManager.default.moveItem(at: downloaded, to: archive)
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: archive.path),
                  (attributes[.size] as? NSNumber)?.intValue == Self.speechModelSize,
                  try Self.sha256(of: archive) == Self.speechModelSHA256 else {
                throw SpeechModelError.checksum
            }

            let extracted = staging.appendingPathComponent("files", isDirectory: true)
            try FileManager.default.createDirectory(at: extracted, withIntermediateDirectories: true)
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
            process.arguments = [
                "-xjf", archive.path, "-C", extracted.path, "--strip-components=1",
                "\(Self.speechModelID)/encoder.int8.onnx",
                "\(Self.speechModelID)/decoder.onnx",
                "\(Self.speechModelID)/joiner.int8.onnx",
                "\(Self.speechModelID)/tokens.txt"
            ]
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            try process.run()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { throw SpeechModelError.extract }

            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: Self.speechModelDirectory.path) {
                try FileManager.default.removeItem(at: Self.speechModelDirectory)
            }
            try FileManager.default.moveItem(at: extracted, to: Self.speechModelDirectory)
            modelInstalled = Self.hasSpeechModel
            guard modelInstalled else { throw SpeechModelError.extract }
            modelInstallStatus = "已安装，可离线识别"
        } catch {
            modelInstallStatus = "安装失败，可重试"
            errorMessage = "本地语音模型安装失败：\(error.localizedDescription)"
        }
        try? FileManager.default.removeItem(at: staging)
        isInstallingModel = false
    }

    private static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hash = SHA256()
        while true {
            let data = try handle.read(upToCount: 1_048_576) ?? Data()
            guard !data.isEmpty else { break }
            hash.update(data: data)
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    var pinyinText: String {
        guard settings.pinyin, !visibleText.isEmpty else { return "" }
        return visibleText.map { character in
            let pinyin = String(character).applyingTransform(.toLatin, reverse: false) ?? ""
            return settings.tone ? pinyin : (pinyin.applyingTransform(.stripDiacritics, reverse: false) ?? pinyin)
        }.joined(separator: " ")
    }

    var syllables: [String] {
        visibleText.map { character in
            let pinyin = String(character).applyingTransform(.toLatin, reverse: false) ?? ""
            return settings.tone ? pinyin : (pinyin.applyingTransform(.stripDiacritics, reverse: false) ?? pinyin)
        }
    }

    func start() {
        guard !isListening else { return }
        errorMessage = nil
        guard modelInstalled else {
            fail("请先在“输入”页面下载并安装本地语音模型。安装后无需 Apple Speech 或 Siri。")
            return
        }
        status = "正在请求麦克风权限"
        requestMicrophone { [weak self] granted in
            guard let session = self else { return }
            Task { @MainActor [session, granted] in
                guard granted else {
                    session.fail("请在“系统设置 → 隐私与安全性 → 麦克风”中允许 TypeSub 使用麦克风。")
                    return
                }
                session.startRecognition()
            }
        }
    }

    private func requestMicrophone(_ completion: @escaping @Sendable (Bool) -> Void) {
        AVAudioApplication.requestRecordPermission(completionHandler: completion)
    }

    private func startRecognition() {
        do {
            let input = audioEngine.inputNode
            if let deviceID = selectedAudioDeviceID(), let unit = input.audioUnit {
                var currentID = deviceID
                let result = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &currentID, UInt32(MemoryLayout<AudioDeviceID>.size))
                guard result == noErr else {
                    fail("无法切换到所选麦克风。")
                    return
                }
            }
            let format = input.outputFormat(forBus: 0)
            guard let recognitionFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
                  let converter = AVAudioConverter(from: format, to: recognitionFormat) else {
                fail("无法将麦克风音频转换为本地识别格式。")
                return
            }
            audioConverter = converter
            speechEngine.start(modelDirectory: Self.speechModelDirectory)
            let speechEngine = self.speechEngine
            input.installTap(onBus: 0, bufferSize: 1_024, format: format) { @Sendable buffer, _ in
                Self.convertAudio(buffer, using: converter, speechEngine: speechEngine)
            }
            hasAudioTap = true
            audioEngine.prepare()
            try audioEngine.start()
            isListening = true
            status = "本地识别中 · 普通话 / English"
        } catch {
            fail("无法启动麦克风：\(error.localizedDescription)")
        }
    }

    private nonisolated static func convertAudio(
        _ source: AVAudioPCMBuffer,
        using converter: AVAudioConverter,
        speechEngine: LocalSpeechEngine
    ) {
        guard source.frameLength > 0 else { return }
        let format = source.format
        let bytesPerFrame = Int(format.streamDescription.pointee.mBytesPerFrame)
        guard bytesPerFrame > 0 else { return }
        let outputFormat = converter.outputFormat
        let capacity = AVAudioFrameCount(Double(source.frameLength) * outputFormat.sampleRate / format.sampleRate + 64)
        guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return }

        var offset: AVAudioFrameCount = 0
        var scratch: AVAudioPCMBuffer?
        while true {
            output.frameLength = 0
            let result = converter.convert(to: output, error: nil) { requestedPackets, inputStatus in
                // Linear PCM has one frame per packet. Feed each frame only once.
                let count = min(requestedPackets, source.frameLength - offset)
                inputStatus.pointee = .noDataNow
                guard count > 0 else { return nil }
                if offset == 0, count == source.frameLength {
                    offset = count
                    inputStatus.pointee = .haveData
                    return source
                }

                guard let chunk = scratch ?? AVAudioPCMBuffer(pcmFormat: format, frameCapacity: source.frameLength) else {
                    return nil
                }
                scratch = chunk
                chunk.frameLength = count
                let sourceBuffers = UnsafeMutableAudioBufferListPointer(source.mutableAudioBufferList)
                let chunkBuffers = UnsafeMutableAudioBufferListPointer(chunk.mutableAudioBufferList)
                for (input, destination) in zip(sourceBuffers, chunkBuffers) {
                    guard let from = input.mData, let to = destination.mData else { return nil }
                    to.copyMemory(from: from.advanced(by: Int(offset) * bytesPerFrame), byteCount: Int(count) * bytesPerFrame)
                }
                offset += count
                inputStatus.pointee = .haveData
                return chunk
            }
            if result == .error || result == .endOfStream {
                converter.reset()
                return
            }
            guard let channel = output.floatChannelData?[0], output.frameLength > 0 else { return }
            speechEngine.append(Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength))))
            if result != .haveData { return }
        }
    }

    func stop() {
        isListening = false
        stopAudio()
        status = "已停止"
    }

    func shutdown() {
        stop()
        overlay.stop()
    }

    func demo() {
        if isListening { stop() }
        status = "演示字幕"
        setCaption("欢迎来到 TypeSub，实时字幕正在逐字显示。")
    }

    func setCaptionVisible(_ visible: Bool) {
        captionVisible = visible
        publish()
    }

    func retryOverlay() {
        overlay.start()
    }

    func update(_ change: (inout CaptionSettings) -> Void) {
        var next = settings
        change(&next)
        settings = next
    }

    func resetSettings() { settings = CaptionSettings() }

    func applyPreset(_ name: String) {
        var next = settings
        next.preset = name
        switch name {
        case "voice":
            next.direction = "left"; next.orientation = "horizontal"; next.fontSize = 56; next.outlineWidth = 2; next.backgroundMode = "green"; next.pinyin = false
        case "teaching":
            next.direction = "right"; next.orientation = "vertical"; next.fontSize = 58; next.outlineWidth = 3; next.backgroundMode = "black"; next.pinyin = true
        default:
            next.direction = "center"; next.orientation = "horizontal"; next.fontSize = 64; next.outlineWidth = 3; next.backgroundMode = "green"; next.pinyin = true
        }
        settings = next
    }

    func listMicrophones() {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else { return }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return }
        microphones = ids.compactMap { device in
            var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
            var byteCount: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &byteCount) == noErr else { return nil }
            let buffer = UnsafeMutableRawPointer.allocate(byteCount: Int(byteCount), alignment: MemoryLayout<AudioBufferList>.alignment)
            defer { buffer.deallocate() }
            guard AudioObjectGetPropertyData(device, &streams, 0, nil, &byteCount, buffer) == noErr else { return nil }
            let list = buffer.bindMemory(to: AudioBufferList.self, capacity: 1)
            guard list.pointee.mNumberBuffers > 0 else { return nil }
            var uidAddress = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var nameAddress = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var uid: CFString = "" as CFString
            var name: CFString = "" as CFString
            var valueSize = UInt32(MemoryLayout<CFString>.size)
            guard AudioObjectGetPropertyData(device, &uidAddress, 0, nil, &valueSize, &uid) == noErr else { return nil }
            valueSize = UInt32(MemoryLayout<CFString>.size)
            guard AudioObjectGetPropertyData(device, &nameAddress, 0, nil, &valueSize, &name) == noErr else { return nil }
            return MicrophoneChoice(id: uid as String, name: name as String)
        }.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    private func selectedAudioDeviceID() -> AudioDeviceID? {
        guard !settings.microphoneId.isEmpty else { return nil }
        for device in microphones {
            guard device.id == settings.microphoneId else { continue }
            var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var uid: CFString = "" as CFString
            var size = UInt32(MemoryLayout<CFString>.size)
            var dataAddress = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var count: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &dataAddress, 0, nil, &count) == noErr else { return nil }
            var ids = [AudioDeviceID](repeating: 0, count: Int(count) / MemoryLayout<AudioDeviceID>.size)
            guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &dataAddress, 0, nil, &count, &ids) == noErr else { return nil }
            for id in ids {
                guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &uid) == noErr,
                      (uid as String) == device.id else { continue }
                return id
            }
        }
        return nil
    }

    func saveAI(apiKey: String?) {
        let base = aiBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: base),
              ["https", "http"].contains(components.scheme?.lowercased() ?? ""),
              components.user == nil, components.password == nil, components.query == nil, components.fragment == nil,
              components.scheme?.lowercased() != "http" || ["localhost", "127.0.0.1", "[::1]"].contains(components.host ?? "") else {
            aiStatus = "Base URL 无效（远程地址必须使用 HTTPS）"
            return
        }
        if let apiKey {
            if apiKey.isEmpty { deleteKeychainKey() }
            else { storeKeychainKey(apiKey) }
        }
        UserDefaults.standard.set(base, forKey: "ai.baseURL")
        UserDefaults.standard.set(aiModel.trimmingCharacters(in: .whitespacesAndNewlines), forKey: "ai.model")
        aiBaseURL = base
        aiModel = aiModel.trimmingCharacters(in: .whitespacesAndNewlines)
        hasAIKey = keychainKey() != nil
        aiStatus = hasAIKey && !aiModel.isEmpty ? "AI 优化已启用" : "未设置，使用原文"
    }

    private func optimizeCaption(_ text: String) async {
        guard hasAIKey, !aiModel.isEmpty, let key = keychainKey(), !text.isEmpty else { return }
        let base = aiBaseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: base.hasSuffix("/chat/completions") ? base : base + "/chat/completions") else { return }
        var request = URLRequest(url: url, timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "model": aiModel, "stream": false, "max_tokens": min(512, max(64, text.count * 3)),
            "messages": [
                ["role": "system", "content": "快速校对语音辨识字幕。只修正错字、明显误听、不通顺之处和标点，保留原意，只输出字幕本身。"],
                ["role": "user", "content": text]
            ]
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let choices = json["choices"] as? [[String: Any]],
                  let message = choices.first?["message"] as? [String: Any],
                  let content = message["content"] as? String else { return }
            let corrected = content.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !corrected.isEmpty, corrected.count <= text.count * 2, sourceText == text else { return }
            setCaption(corrected)
        } catch { }
    }

    private func keychainKey() -> String? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.typesub.macos.ai", kSecAttrAccount as String: "api-key", kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func storeKeychainKey(_ key: String) {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.typesub.macos.ai", kSecAttrAccount as String: "api-key"]
        let data = Data(key.utf8)
        if SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            SecItemAdd(item as CFDictionary, nil)
        }
    }

    private func deleteKeychainKey() {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.typesub.macos.ai", kSecAttrAccount as String: "api-key"] as CFDictionary)
    }

    private func saveSettings() {
        if let data = try? JSONEncoder().encode(settings) { UserDefaults.standard.set(data, forKey: "caption.settings") }
    }

    private func publish() {
        var values: [String: Any] = [
            "orientation": settings.orientation, "direction": settings.direction, "pinyin": settings.pinyin,
            "tone": settings.tone, "pinyinSize": settings.pinyinSize, "verticalAnchor": settings.verticalAnchor,
            "centerMode": settings.centerMode, "fontFamily": settings.fontFamily, "fontSize": settings.fontSize,
            "backgroundMode": settings.backgroundMode, "textColor": settings.textColor, "outlineColor": settings.outlineColor,
            "backgroundColor": settings.backgroundColor, "outlineWidth": settings.outlineWidth,
            "minInterval": settings.minInterval, "cursorBlink": settings.cursorBlink
        ]
        if settings.orientation == "vertical" { values["verticalAnchor"] = settings.verticalAnchor }
        overlay.publish(typed: visibleText, visible: captionVisible, settings: values)
    }

    func clear() {
        setCaption("")
        if !isListening { status = "准备就绪" }
    }

    func setCaption(_ text: String) {
        guard text != sourceText else { return }
        sourceText = text
        revealTask?.cancel()
        let chars = Array(text)
        let prior = Array(visibleText)
        let stable = zip(prior, chars).prefix(while: ==).count
        if stable < prior.count {
            visibleText = String(chars.prefix(stable))
            publish()
        }
        guard stable < chars.count else { return }
        revealTask = Task { [weak self] in
            guard let self else { return }
            var index = stable
            while index < chars.count {
                guard !Task.isCancelled else { return }
                self.visibleText.append(chars[index])
                self.publish()
                index += 1
                try? await Task.sleep(for: .milliseconds(Int(self.settings.minInterval)))
            }
        }
    }

    private func stopAudio() {
        if hasAudioTap {
            audioEngine.inputNode.removeTap(onBus: 0)
            hasAudioTap = false
        }
        audioEngine.stop()
        audioEngine.reset()
        audioConverter = nil
        speechEngine.stop()
    }

    private func fail(_ message: String) {
        stopAudio()
        isListening = false
        status = "需要处理"
        errorMessage = message
    }
}

private enum SpeechModelError: LocalizedError {
    case download
    case checksum
    case extract

    var errorDescription: String? {
        switch self {
        case .download: "下载失败，请检查网络后重试。"
        case .checksum: "模型文件校验失败，请重新下载。"
        case .extract: "模型解压失败，请检查磁盘空间后重试。"
        }
    }
}

private extension Color {
    init(hex: String) {
        let value = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        let number = UInt64(value, radix: 16) ?? 0xFFFFFF
        self.init(.sRGB,
                  red: Double((number >> 16) & 0xFF) / 255,
                  green: Double((number >> 8) & 0xFF) / 255,
                  blue: Double(number & 0xFF) / 255,
                  opacity: 1)
    }

    var hexString: String {
        guard let components = NSColor(self).usingColorSpace(.deviceRGB)?.cgColor.components,
              components.count >= 3 else { return "#ffffff" }
        return String(format: "#%02x%02x%02x", Int(components[0] * 255), Int(components[1] * 255), Int(components[2] * 255))
    }
}

struct ContentView: View {
    @State private var session: CaptionSession
    @State private var selectedTab = "工作台"
    @State private var manualText = ""
    @State private var aiKeyDraft = ""

    private let ink = Color(red: 0.12, green: 0.17, blue: 0.20)
    private let mint = Color(red: 0.12, green: 0.53, blue: 0.43)

    init(session: CaptionSession) {
        _session = State(initialValue: session)
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    header
                    if selectedTab == "工作台" { workspace } else { settingsPage }
                }
                .padding(.horizontal, 34)
                .padding(.vertical, 30)
                .frame(maxWidth: 900, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)
            }
        }
        .frame(minWidth: 940, minHeight: 680)
        .background(Color(nsColor: .windowBackgroundColor))
        .preferredColorScheme(.light)
        .onAppear { session.listMicrophones() }
        .alert("TypeSub", isPresented: Binding(get: { session.errorMessage != nil }, set: { if !$0 { session.errorMessage = nil } })) {
            Button("好", role: .cancel) { session.errorMessage = nil }
        } message: {
            Text(session.errorMessage ?? "")
        }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 11) {
                Image(systemName: "captions.bubble.fill")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 38, height: 38)
                    .background(mint, in: RoundedRectangle(cornerRadius: 12))
                VStack(alignment: .leading, spacing: 2) {
                    Text("TypeSub").font(.system(size: 16, weight: .bold))
                    Text("实时字幕工作台").font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            .padding(.bottom, 24)

            ForEach([("工作台", "rectangle.grid.2x2"), ("外观", "textformat"), ("输入", "mic"), ("AI 优化", "sparkles"), ("预设", "square.grid.2x2"), ("诊断", "stethoscope")], id: \.0) { title, icon in
                Button { selectedTab = title } label: {
                    Label(title, systemImage: icon)
                        .font(.system(size: 13, weight: selectedTab == title ? .semibold : .regular))
                        .foregroundStyle(selectedTab == title ? ink : .secondary)
                        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
                        .padding(.horizontal, 14)
                        .background(selectedTab == title ? Color.black.opacity(0.055) : .clear, in: RoundedRectangle(cornerRadius: 9))
                }
                .frame(maxWidth: .infinity)
                .contentShape(Rectangle())
                .buttonStyle(.plain)
            }
            Spacer()
            HStack(spacing: 8) {
                Circle().fill(session.isListening ? mint : .gray.opacity(0.55)).frame(width: 7, height: 7)
                Text(session.status).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
            }
            .padding(.horizontal, 10).padding(.bottom, 8)
        }
        .padding(18)
        .frame(width: 206)
        .background(.ultraThinMaterial)
        .overlay(alignment: .trailing) { Rectangle().fill(.black.opacity(0.06)).frame(width: 1) }
    }

    private var header: some View {
        HStack(alignment: .center) {
            VStack(alignment: .leading, spacing: 5) {
                Text(selectedTab).font(.system(size: 25, weight: .bold)).foregroundStyle(ink)
                Text(selectedTab == "工作台" ? "管理实时识别与字幕输出" : "调整 TypeSub 的字幕偏好")
                    .font(.system(size: 13)).foregroundStyle(.secondary)
            }
            Spacer()
            Label("本地优先", systemImage: "lock.shield")
                .font(.system(size: 11, weight: .medium)).foregroundStyle(mint)
                .padding(.horizontal, 11).padding(.vertical, 7)
                .glassEffect(.regular, in: Capsule())
        }
    }

    private var workspace: some View {
        VStack(alignment: .leading, spacing: 20) {
            if !session.modelInstalled {
                firstRunCard
            }
            HStack(spacing: 14) {
                Button {
                    if session.isListening { session.stop() }
                    else if session.modelInstalled { session.start() }
                    else { selectedTab = "输入" }
                } label: {
                    Label(session.isListening ? "停止识别" : session.modelInstalled ? "开始识别" : "安装模型", systemImage: session.isListening ? "stop.fill" : session.modelInstalled ? "mic.fill" : "arrow.down.circle")
                        .frame(width: 142)
                }
                .buttonStyle(.borderedProminent).tint(mint).controlSize(.large)
                Button { session.demo() } label: { Label("试一试", systemImage: "play.fill") }
                    .buttonStyle(.bordered).controlSize(.large)
                Button { session.clear() } label: { Image(systemName: "trash") }
                    .buttonStyle(.bordered).controlSize(.large).help("清空字幕")
                Spacer()
                Button {
                    session.setCaptionVisible(!session.captionVisible)
                } label: {
                    Label(session.captionVisible ? "隐藏字幕" : "显示字幕", systemImage: session.captionVisible ? "eye.slash" : "eye")
                }
                .buttonStyle(.bordered).controlSize(.large)
                Label(session.isListening ? "麦克风工作中" : session.overlayStatus, systemImage: session.isListening ? "waveform" : "dot.radiowaves.left.and.right")
                    .font(.system(size: 12)).foregroundStyle(session.isListening ? mint : .secondary)
            }

            VStack(alignment: .leading, spacing: 15) {
                HStack {
                    Label("字幕预览", systemImage: "captions.bubble")
                        .font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                    Spacer()
                    Text(session.isListening ? "实时" : "预览")
                        .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(.white.opacity(0.75), in: Capsule())
                }
                Spacer(minLength: 12)
                Text(session.visibleText.isEmpty ? "字幕将在这里逐字显示" : session.visibleText)
                    .font(.custom(session.settings.fontFamily, size: session.settings.fontSize * 0.56).weight(.semibold))
                    .foregroundStyle(Color(hex: session.settings.textColor))
                    .shadow(color: .black.opacity(0.68), radius: session.settings.outlineWidth, y: 1)
                    .frame(maxWidth: .infinity, minHeight: 150, alignment: .center)
                    .multilineTextAlignment(.center)
                if !session.pinyinText.isEmpty {
                    Text(session.pinyinText)
                        .font(.system(size: max(10, session.settings.fontSize * session.settings.pinyinSize / 400), weight: .medium))
                        .foregroundStyle(.white.opacity(0.76))
                        .frame(maxWidth: .infinity)
                        .lineLimit(2)
                }
                Spacer(minLength: 10)
                HStack {
                    Text("中文 · 麦克风").font(.system(size: 11)).foregroundStyle(.white.opacity(0.78))
                    Spacer()
                    Text("\(session.visibleText.count) 字").font(.system(size: 11).monospacedDigit()).foregroundStyle(.white.opacity(0.78))
                }
            }
            .padding(22)
            .background {
                ZStack {
                    RoundedRectangle(cornerRadius: 18).fill(Color(red: 0.12, green: 0.18, blue: 0.19))
                    RoundedRectangle(cornerRadius: 18).fill(LinearGradient(colors: [mint.opacity(0.35), .clear], startPoint: .topLeading, endPoint: .bottomTrailing))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).stroke(.white.opacity(0.22), lineWidth: 1))
            .shadow(color: ink.opacity(0.10), radius: 16, y: 8)

            HStack(spacing: 8) {
                TextField("输入测试字幕", text: $manualText)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { session.setCaption(manualText) }
                Button("发送") { session.setCaption(manualText) }.buttonStyle(.borderedProminent).tint(mint)
                Button("清空") { manualText = ""; session.clear() }.buttonStyle(.bordered)
            }

            VStack(alignment: .leading, spacing: 9) {
                HStack {
                    Label("OBS 浏览器来源", systemImage: "dot.radiowaves.left.and.right").font(.system(size: 13, weight: .semibold))
                    Spacer()
                    Text(session.overlayStatus).font(.system(size: 11)).foregroundStyle(mint)
                }
                HStack(spacing: 8) {
                    TextField("本地字幕输出 URL", text: .constant(session.overlayURL)).textFieldStyle(.roundedBorder).disabled(true)
                    Button { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(session.overlayURL, forType: .string) } label: { Image(systemName: "doc.on.doc") }
                        .buttonStyle(.bordered).disabled(session.overlayURL.isEmpty).help("复制 OBS URL")
                    if session.canRetryOverlay {
                        Button { session.retryOverlay() } label: { Image(systemName: "arrow.clockwise") }
                            .buttonStyle(.bordered).help("重试 OBS 输出").accessibilityLabel("重试 OBS 输出")
                    }
                }
                Text("在 OBS 中添加“浏览器”来源并粘贴此地址。服务随 TypeSub 启动，仅接受本机连接。")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .padding(16)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))

            HStack(alignment: .top, spacing: 22) {
                VStack(alignment: .leading, spacing: 13) {
                    sectionTitle("识别设置", subtitle: "优先使用设备端识别")
                    Toggle("拼音标注", isOn: $session.settings.pinyin).tint(mint)
                    Toggle("显示声调", isOn: $session.settings.tone).tint(mint).disabled(!session.settings.pinyin)
                    HStack {
                        Text("逐字间隔").font(.system(size: 12))
                        Slider(value: $session.settings.minInterval, in: 20...200, step: 5)
                        Text("\(Int(session.settings.minInterval)) ms").font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary).frame(width: 60, alignment: .trailing)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 13) {
                    sectionTitle("输出状态", subtitle: "当前会话")
                    statusRow("识别引擎", value: session.isListening ? "sherpa-onnx 本地模型" : "未启动", icon: "waveform")
                    statusRow("识别语言", value: "简体中文 / English 自动识别", icon: "character.bubble")
                    statusRow("字幕动画", value: "逐字显示", icon: "text.cursor")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var firstRunCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("开始使用本地字幕", systemImage: "waveform")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(ink)
            Text("先下载一次普通话 / English 语音模型（约 134 MB），之后即可离线识别。TypeSub 不使用 Apple Speech 或 Siri；只需允许麦克风访问。")
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 12) {
                Button {
                    Task { await session.installSpeechModel() }
                } label: {
                    Label(session.isInstallingModel ? "正在安装…" : "下载并安装模型", systemImage: "arrow.down.circle.fill")
                        .frame(minWidth: 176, minHeight: 38)
                }
                .buttonStyle(.borderedProminent)
                .tint(mint)
                .disabled(session.isInstallingModel)
                Text(session.modelInstallStatus)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }
            if session.isInstallingModel { ProgressView().controlSize(.small) }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(.black.opacity(0.06), lineWidth: 1))
    }

    private var settingsPage: some View {
        Group {
            switch selectedTab {
            case "外观": appearanceSettings
            case "输入": inputSettings
            case "AI 优化": aiSettings
            case "预设": presets
            case "诊断": diagnostics
            default: appearanceSettings
            }
        }
        .padding(22)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(.white.opacity(0.65), lineWidth: 1))
    }

    private var appearanceSettings: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionTitle("字幕样式", subtitle: "参数实时同步到预览和 OBS")
            Picker("排版方向", selection: $session.settings.orientation) { Text("横排").tag("horizontal"); Text("竖排").tag("vertical") }.pickerStyle(.segmented).frame(maxWidth: 300)
            Picker("字幕位置", selection: $session.settings.direction) { Text("靠左").tag("left"); Text("居中").tag("center"); Text("靠右").tag("right") }.pickerStyle(.segmented).frame(maxWidth: 360)
            if session.settings.orientation == "vertical" {
                Picker("竖排锚点", selection: $session.settings.verticalAnchor) { Text("顶部").tag("top"); Text("居中").tag("center"); Text("底部").tag("bottom") }.pickerStyle(.segmented).frame(maxWidth: 360)
            }
            Picker("对齐方式", selection: $session.settings.centerMode) { Text("整体").tag("block"); Text("逐行").tag("line") }.pickerStyle(.segmented).frame(maxWidth: 240)
            HStack { Text("字号").frame(width: 90, alignment: .leading); Slider(value: $session.settings.fontSize, in: 24...128, step: 2); Text("\(Int(session.settings.fontSize)) pt").monospacedDigit().frame(width: 60, alignment: .trailing) }
            HStack { Text("拼音大小").frame(width: 90, alignment: .leading); Slider(value: $session.settings.pinyinSize, in: 35...75, step: 1); Text("\(Int(session.settings.pinyinSize))%").monospacedDigit().frame(width: 60, alignment: .trailing) }
            HStack { Text("字体").frame(width: 90, alignment: .leading); TextField("PingFang SC", text: $session.settings.fontFamily).textFieldStyle(.roundedBorder).frame(maxWidth: 280) }
            HStack(spacing: 24) {
                ColorPicker("文字颜色", selection: colorBinding(\.textColor))
                ColorPicker("描边颜色", selection: colorBinding(\.outlineColor))
                ColorPicker("自定义背景", selection: colorBinding(\.backgroundColor))
            }
            Picker("背景", selection: $session.settings.backgroundMode) { Text("透明").tag("transparent"); Text("绿幕").tag("green"); Text("黑色").tag("black"); Text("自定义").tag("custom") }.pickerStyle(.segmented).frame(maxWidth: 440)
            HStack { Text("描边宽度").frame(width: 90, alignment: .leading); Slider(value: $session.settings.outlineWidth, in: 0...12, step: 0.5); Text("\(session.settings.outlineWidth, specifier: "%.1f") px").monospacedDigit().frame(width: 60, alignment: .trailing) }
            Toggle("显示闪烁光标", isOn: $session.settings.cursorBlink).tint(mint)
            Toggle("显示拼音", isOn: $session.settings.pinyin).tint(mint)
            Toggle("标注声调", isOn: $session.settings.tone).tint(mint).disabled(!session.settings.pinyin)
            Button("恢复默认") { session.resetSettings() }.buttonStyle(.bordered)
        }
    }

    private var inputSettings: some View {
        VStack(alignment: .leading, spacing: 16) {
            sectionTitle("本地离线语音输入", subtitle: "sherpa-onnx 流式识别 · 普通话 / English")
            HStack {
                Picker("麦克风", selection: $session.settings.microphoneId) {
                    Text("系统默认输入").tag("")
                    ForEach(session.microphones) { mic in Text(mic.name).tag(mic.id) }
                }.frame(maxWidth: 440)
                Button { session.listMicrophones() } label: { Image(systemName: "arrow.clockwise") }.buttonStyle(.bordered).help("刷新麦克风列表")
            }
            HStack(spacing: 12) {
                Label(session.modelInstallStatus, systemImage: session.modelInstalled ? "checkmark.circle.fill" : "arrow.down.circle")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(session.modelInstalled ? mint : .secondary)
                if !session.modelInstalled {
                    Button(session.isInstallingModel ? "正在安装…" : "下载模型（约 134 MB）") {
                        Task { await session.installSpeechModel() }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(mint)
                    .disabled(session.isInstallingModel)
                }
            }
            if session.isInstallingModel { ProgressView("正在下载并校验本地模型…").frame(maxWidth: 360, alignment: .leading) }
            Text("模型安装后可离线识别，不需要 Apple Speech / Siri 或语音识别权限。首次开始时 macOS 只会请求麦克风权限。切换麦克风请先停止识别。")
                .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Button(session.isListening ? "停止识别" : "开始识别") {
                if session.isListening { session.stop() }
                else if session.modelInstalled { session.start() }
            }
                .buttonStyle(.borderedProminent).tint(mint)
                .disabled(!session.modelInstalled && !session.isListening)
        }
    }

    private var aiSettings: some View {
        VStack(alignment: .leading, spacing: 15) {
            sectionTitle("AI 字幕优化", subtitle: "可选的 Chat Completions 兼容服务；超时或失败时保留原文")
            SecureField(session.hasAIKey ? "已保存 API Key，留空保持不变" : "API Key", text: $aiKeyDraft).textFieldStyle(.roundedBorder).frame(maxWidth: 520)
            TextField("API Base URL", text: $session.aiBaseURL).textFieldStyle(.roundedBorder).frame(maxWidth: 520)
            TextField("模型名称", text: $session.aiModel).textFieldStyle(.roundedBorder).frame(maxWidth: 320)
            HStack {
                Button("保存 AI 设置") { session.saveAI(apiKey: aiKeyDraft.isEmpty ? nil : aiKeyDraft); aiKeyDraft = "" }.buttonStyle(.borderedProminent).tint(mint)
                Button("清除 API Key") { session.saveAI(apiKey: "") }.buttonStyle(.bordered)
                Text(session.aiStatus).font(.system(size: 12)).foregroundStyle(.secondary)
            }
            Text("API Key 保存在 macOS 钥匙串中。仅每段最终识别文本会发送到你配置的服务，字幕原文始终先显示。")
                .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var presets: some View {
        VStack(alignment: .leading, spacing: 16) {
            sectionTitle("场景预设", subtitle: "选择后立即应用并保存")
            presetButton("gaming", title: "游戏娱乐", detail: "横排居中 · 绿幕 · 拼音")
            presetButton("voice", title: "语音房", detail: "横排靠左 · 绿幕 · 关闭拼音")
            presetButton("teaching", title: "教学竖排", detail: "竖排靠右 · 黑底 · 拼音")
        }
    }

    private var diagnostics: some View {
        VStack(alignment: .leading, spacing: 14) {
            sectionTitle("诊断与日志", subtitle: "诊断导出不包含音频、字幕或 API Key")
            statusRow("主程序", value: "运行正常 · macOS", icon: "checkmark.circle")
            statusRow("字幕输出", value: session.overlayURL.isEmpty ? "\(session.overlayStatus)" : "127.0.0.1 · 在线", icon: "dot.radiowaves.left.and.right")
            statusRow("语音识别", value: session.isListening ? session.status : "待机", icon: "waveform")
            pathRow("配置目录", path: session.dataDirectory)
            pathRow("日志文件", path: session.logFile)
            Button("导出诊断信息") { exportDiagnostics() }.buttonStyle(.borderedProminent).tint(mint)
        }
    }

    private func presetButton(_ name: String, title: String, detail: String) -> some View {
        Button { session.applyPreset(name) } label: {
            HStack(spacing: 14) {
                Image(systemName: session.settings.preset == name ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(session.settings.preset == name ? mint : .secondary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                    Text(detail).font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer()
            }
            .padding(13)
            .background(.white.opacity(0.72), in: RoundedRectangle(cornerRadius: 10))
        }.buttonStyle(.plain)
    }

    private func colorBinding(_ keyPath: WritableKeyPath<CaptionSettings, String>) -> Binding<Color> {
        Binding(get: { Color(hex: session.settings[keyPath: keyPath]) }, set: { color in
            session.update { $0[keyPath: keyPath] = color.hexString }
        })
    }

    private func pathRow(_ title: String, path: String) -> some View {
        HStack {
            Text(title).font(.system(size: 12)).foregroundStyle(.secondary)
            Text(path).font(.system(size: 11, design: .monospaced)).lineLimit(1).textSelection(.enabled)
            Spacer()
            Button { NSWorkspace.shared.open(URL(fileURLWithPath: path).deletingLastPathComponent()) } label: { Image(systemName: "folder") }
                .buttonStyle(.bordered).help("在 Finder 中显示")
        }
    }

    private func exportDiagnostics() {
        let report: [String: Any] = [
            "generatedAt": ISO8601DateFormatter().string(from: Date()), "app": "TypeSub macOS", "version": "1.0",
            "recognition": session.status, "overlay": session.overlayStatus,
            "settings": ["orientation": session.settings.orientation, "direction": session.settings.direction,
                         "language": session.settings.language, "preset": session.settings.preset],
            "privacy": "此诊断信息不包含音频、字幕内容或 API Key。"
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "typesub-diagnostics-\(ISO8601DateFormatter().string(from: Date()).prefix(10)).json"
        panel.allowedContentTypes = [.json]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        try? data.write(to: url, options: .atomic)
    }

    private func sectionTitle(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.system(size: 14, weight: .semibold)).foregroundStyle(ink)
            Text(subtitle).font(.system(size: 11)).foregroundStyle(.secondary)
        }
    }

    private func statusRow(_ title: String, value: String, icon: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: icon).font(.system(size: 12)).foregroundStyle(mint).frame(width: 18)
            Text(title).font(.system(size: 12)).foregroundStyle(.secondary)
            Spacer(minLength: 6)
            Text(value).font(.system(size: 12, weight: .medium)).foregroundStyle(ink)
        }
    }
}

#Preview {
    ContentView(session: CaptionSession())
}
