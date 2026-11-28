import Foundation
import SherpaOnnx

final class LocalSpeechEngine: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.typesub.local-speech", qos: .userInitiated)
    private var recognizer: SherpaOnnxRecognizer?
    private var previousText = ""
    var onText: (@Sendable (String, Bool) -> Void)?

    func start(modelDirectory: URL) {
        queue.async { [weak self] in
            guard let self else { return }
            let file = { (name: String) in modelDirectory.appendingPathComponent(name).path }
            let transducer = sherpaOnnxOnlineTransducerModelConfig(
                encoder: file("encoder.int8.onnx"),
                decoder: file("decoder.onnx"),
                joiner: file("joiner.int8.onnx")
            )
            let model = sherpaOnnxOnlineModelConfig(
                tokens: file("tokens.txt"),
                transducer: transducer,
                numThreads: 2,
                provider: "cpu"
            )
            let features = sherpaOnnxFeatureConfig(sampleRate: 16_000, featureDim: 80)
            var config = sherpaOnnxOnlineRecognizerConfig(
                featConfig: features,
                modelConfig: model,
                enableEndpoint: true,
                rule1MinTrailingSilence: 2.4,
                rule2MinTrailingSilence: 0.65,
                rule3MinUtteranceLength: 20,
                decodingMethod: "greedy_search"
            )
            self.recognizer = SherpaOnnxRecognizer(config: &config)
            self.previousText = ""
        }
    }

    func append(_ samples: [Float]) {
        queue.async { [weak self] in
            guard let self, let recognizer = self.recognizer else { return }
            recognizer.acceptWaveform(samples: samples, sampleRate: 16_000)
            while recognizer.isReady() { recognizer.decode() }
            let text = recognizer.getResult().text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            let isFinal = recognizer.isEndpoint()
            if text != self.previousText || isFinal {
                self.previousText = text
                self.onText?(text, isFinal)
            }
            if isFinal {
                recognizer.reset()
                self.previousText = ""
            }
        }
    }

    func stop() {
        queue.sync {
            recognizer = nil
            previousText = ""
        }
    }
}
