import AVFoundation
import AudioToolbox
import CoreAudio
import CryptoKit
import Security
import Foundation
import Observation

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
    private(set) var isStarting = false
    private(set) var microphoneLevel = 0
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
    var interfaceLanguage = UserDefaults.standard.string(forKey: "interface.language") ?? "zh-CN" {
        didSet { UserDefaults.standard.set(interfaceLanguage, forKey: "interface.language") }
    }
    var captionVisible = true
    var modelInstalled = false
    var isInstallingModel = false
    var modelInstallStatus = "尚未安装"

    private(set) var transcript: [SubtitleCue] = []
    private var recognitionID = UUID()
    private var correctionTask: Task<Void, Never>?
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

    var syllables: [String] {
        visibleText.map { character in
            let pinyin = String(character).applyingTransform(.toLatin, reverse: false) ?? ""
            return settings.tone ? pinyin : (pinyin.applyingTransform(.stripDiacritics, reverse: false) ?? pinyin)
        }
    }

    func start() {
        Task { await startFromStudio() }
    }

    func startFromStudio() async {
        guard !isListening, !isStarting else { return }
        errorMessage = nil
        guard modelInstalled else {
            fail("请先在“输入”页面下载并安装本地语音模型。安装后无需 Apple Speech 或 Siri。")
            return
        }
        isStarting = true
        defer { isStarting = false }
        status = "正在请求麦克风权限"
        let granted = await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
        }
        guard granted else {
            fail("请在“系统设置 → 隐私与安全性 → 麦克风”中允许 TypeSub 使用麦克风。")
            return
        }
        startRecognition()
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
            let speechEngine = self.speechEngine
            let id = UUID()
            speechEngine.start(modelDirectory: Self.speechModelDirectory) { [weak self] text, cue in
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.isListening, self.recognitionID == id else { return }
                    self.setCaption(text)
                    if let cue {
                        let index = self.transcript.count
                        self.transcript.append(cue)
                        self.correctionTask = Task { await self.optimizeCaption(text, cueIndex: index) }
                    }
                }
            }
            let levelInterval = max(1, AVAudioFramePosition(format.sampleRate / 8))
            input.installTap(onBus: 0, bufferSize: 1_024, format: format) { @Sendable [weak self] buffer, timestamp in
                Self.convertAudio(buffer, using: converter, speechEngine: speechEngine)
                let length = Int(buffer.frameLength)
                guard length > 0, timestamp.isSampleTimeValid,
                      timestamp.sampleTime % levelInterval < length,
                      let channel = buffer.floatChannelData?.pointee else { return }
                let samples = UnsafeBufferPointer(start: channel, count: length)
                let meanSquare = samples.reduce(0) { $0 + Double($1 * $1) } / Double(length)
                let level = Int(min(100, (sqrt(meanSquare) * 300).rounded()))
                Task { @MainActor [weak self] in
                    guard let self, self.isListening else { return }
                    self.microphoneLevel = level
                }
            }
            hasAudioTap = true
            audioEngine.prepare()
            try audioEngine.start()
            recognitionID = id
            transcript = []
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
        correctionTask?.cancel()
        isListening = false
        stopAudio()
        status = "已停止"
    }

    func shutdown() {
        stop()
        overlay.stop()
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

    private func saveAI(apiKey: String?) -> Bool {
        let base = aiBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: base),
              ["https", "http"].contains(components.scheme?.lowercased() ?? ""),
              components.user == nil, components.password == nil, components.query == nil, components.fragment == nil,
              components.scheme?.lowercased() != "http" || ["localhost", "127.0.0.1", "[::1]"].contains(components.host ?? "") else {
            aiStatus = "Base URL 无效（远程地址必须使用 HTTPS）"
            return false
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
        return true
    }

    func saveStudioAI(baseURL: String?, model: String?, apiKey: String?) -> [String: Any] {
        let previous = (aiBaseURL, aiModel)
        aiBaseURL = baseURL ?? aiBaseURL
        aiModel = model ?? aiModel
        guard saveAI(apiKey: apiKey) else {
            (aiBaseURL, aiModel) = previous
            return ["ok": false, "message": aiStatus]
        }
        return ["ok": true, "hasKey": hasAIKey, "model": aiModel]
    }

    private func optimizeCaption(_ text: String, cueIndex: Int) async {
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
            guard !Task.isCancelled else { return }
            transcript[cueIndex].text = corrected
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
        correctionTask?.cancel()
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
        microphoneLevel = 0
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
