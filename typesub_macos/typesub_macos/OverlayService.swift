import Foundation
import Network
import Observation

@MainActor
@Observable
final class OverlayService {
    static let shared = OverlayService()
    private static let tokenKey = "overlay.token"
    private static let portKey = "overlay.port"

    private(set) var url = ""
    private(set) var status = "正在启动输出服务"
    var canRetry: Bool { listener == nil }

    private var listener: NWListener?
    private let queue = DispatchQueue(label: "com.typesub.overlay")
    private let token: String
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    private var subscribers: Set<ObjectIdentifier> = []
    private var snapshot: [String: Any] = ["typed": "", "syllables": [String](), "cursor": false, "visible": true, "settings": [String: Any]()]
    private let assetTypes = [
        "": ("overlay.html", "text/html; charset=utf-8"),
        "overlay.css": ("overlay.css", "text/css; charset=utf-8"),
        "overlay.js": ("overlay.js", "text/javascript; charset=utf-8")
    ]

    private init() {
        let preferences = UserDefaults.standard
        let savedToken = preferences.string(forKey: Self.tokenKey).flatMap(UUID.init(uuidString:))
        let id = savedToken ?? UUID()
        token = id.uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        if savedToken == nil { preferences.set(id.uuidString, forKey: Self.tokenKey) }
    }

    func start() {
        guard listener == nil else { return }
        status = "正在启动输出服务"
        let requestedPort = UInt16(exactly: UserDefaults.standard.integer(forKey: Self.portKey))
            .flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
        do {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: requestedPort)
            let server = try NWListener(using: parameters)
            listener = server
            server.newConnectionHandler = { [weak self, weak server] connection in
                guard let service = self, let server else {
                    connection.cancel()
                    return
                }
                Task { @MainActor [service, server, connection] in
                    guard service.listener === server else {
                        connection.cancel()
                        return
                    }
                    service.accept(connection)
                }
            }
            server.stateUpdateHandler = { [weak self, weak server] state in
                guard let service = self, let server else { return }
                Task { @MainActor [service, server, state] in
                    guard service.listener === server else { return }
                    switch state {
                    case .ready:
                        guard let port = server.port?.rawValue else { return }
                        if requestedPort == .any {
                            UserDefaults.standard.set(Int(port), forKey: Self.portKey)
                        }
                        service.url = "http://127.0.0.1:\(port)/overlay/\(service.token)/"
                        service.status = "OBS 输出已就绪"
                    case .waiting(let error), .failed(let error):
                        service.reportStartFailure(error, port: requestedPort)
                    case .cancelled:
                        service.stop()
                    default: break
                    }
                }
            }
            server.start(queue: queue)
        } catch {
            reportStartFailure(error, port: requestedPort)
        }
    }

    private func reportStartFailure(_ error: Error, port: NWEndpoint.Port) {
        stop()
        if let networkError = error as? NWError, case .posix(.EADDRINUSE) = networkError, port != .any {
            status = "OBS 端口 \(port.rawValue) 正在使用，请释放后重试"
        } else {
            status = "输出服务启动失败：\(error.localizedDescription)"
        }
    }

    func stop() {
        connections.values.forEach { $0.cancel() }
        connections.removeAll()
        subscribers.removeAll()
        listener?.cancel()
        listener = nil
        url = ""
        status = "输出服务已停止"
    }

    func publish(typed: String, visible: Bool, settings: [String: Any]) {
        let syllables = typed.map { character -> String in
            let value = String(character)
            let latin = value.applyingTransform(.toLatin, reverse: false) ?? ""
            return settings["tone"] as? Bool == false ? (latin.applyingTransform(.stripDiacritics, reverse: false) ?? latin) : latin
        }
        snapshot = ["typed": typed, "syllables": syllables, "cursor": !typed.isEmpty, "visible": visible, "settings": settings]
        let payload = Data("data: \(json(snapshot))\n\n".utf8)
        for id in subscribers {
            guard let connection = connections[id] else { continue }
            connection.send(content: payload, completion: .contentProcessed { error in
                if error != nil { connection.cancel() }
            })
        }
    }

    private func accept(_ connection: NWConnection) {
        guard case .hostPort(let host, _) = connection.endpoint,
              host.debugDescription == "127.0.0.1" else {
            connection.cancel()
            return
        }
        connections[ObjectIdentifier(connection)] = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            switch state {
            case .cancelled, .failed:
                guard let service = self, let connection else { return }
                Task { @MainActor [service, connection] in
                    let id = ObjectIdentifier(connection)
                    service.subscribers.remove(id)
                    service.connections.removeValue(forKey: id)
                }
            default: break
            }
        }
        connection.start(queue: queue)
        receiveRequest(on: connection, buffered: Data())
    }

    private func receiveRequest(on connection: NWConnection, buffered: Data) {
        let capacity = 16_384 - buffered.count
        connection.receive(minimumIncompleteLength: 1, maximumLength: capacity) { [weak self] data, _, isComplete, error in
            guard let service = self, let data, error == nil else {
                connection.cancel()
                return
            }
            var request = buffered
            request.append(data)
            if let end = request.range(of: Data("\r\n\r\n".utf8)) {
                guard let head = String(data: request[..<end.lowerBound], encoding: .utf8),
                      let first = head.components(separatedBy: "\r\n").first else {
                    connection.cancel()
                    return
                }
                Task { @MainActor [service, connection, first] in service.respond(first, on: connection) }
            } else if !isComplete, data.count < capacity {
                Task { @MainActor [service, connection, request] in
                    service.receiveRequest(on: connection, buffered: request)
                }
            } else {
                connection.cancel()
            }
        }
    }

    private func respond(_ request: String, on connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        guard connections[id] != nil else { return }
        let parts = request.split(separator: " ")
        guard parts.count >= 2, parts[0] == "GET" else { send("404 Not Found", body: Data(), type: "text/plain", on: connection); return }
        let prefix = "/overlay/\(token)/"
        guard parts[1].hasPrefix(prefix) else { send("404 Not Found", body: Data(), type: "text/plain", on: connection); return }
        let route = String(parts[1].dropFirst(prefix.count).prefix { $0 != "?" })
        if route == "events" {
            let header = Data("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\nretry: 1000\ndata: \(json(snapshot))\n\n".utf8)
            connection.send(content: header, completion: .contentProcessed { error in
                if error != nil { connection.cancel() }
            })
            subscribers.insert(id)
            // An SSE client sends no more requests on this connection. Observe EOF even when captions are idle.
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in connection.cancel() }
        } else if let (name, type) = assetTypes[route],
                  let file = Bundle.main.resourceURL?.appendingPathComponent(name),
                  let data = try? Data(contentsOf: file) {
            send("200 OK", body: data, type: type, on: connection)
        } else {
            send("404 Not Found", body: Data(), type: "text/plain", on: connection)
        }
    }

    private func send(_ status: String, body: Data, type: String, on connection: NWConnection) {
        var response = Data("HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'\r\nConnection: close\r\n\r\n".utf8)
        response.append(body)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }

    private func json(_ value: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]),
              let string = String(data: data, encoding: .utf8) else { return "{}" }
        return string
    }
}
