import Foundation
import Network
import Observation

@MainActor
@Observable
final class OverlayService {
    static let shared = OverlayService()

    private(set) var url = ""
    private(set) var status = "正在启动输出服务"
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "com.typesub.overlay")
    private let token = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    private var snapshot: [String: Any] = ["typed": "", "syllables": [String](), "cursor": false, "visible": true, "settings": [String: Any]()]
    private let html = """
    <!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    *{box-sizing:border-box}html,body,#stage{width:100%;height:100%;margin:0;overflow:hidden}body{background:transparent}#stage{position:relative;background:transparent}#caption{position:absolute;inset:3%;display:flex;align-content:flex-end;justify-content:center;flex-wrap:wrap}.glyph{display:inline-flex;flex-direction:column;align-items:center;white-space:pre;font-weight:650;line-height:1.18;-webkit-text-stroke:var(--outline) var(--outline-color);paint-order:stroke fill}.pinyin{font-size:var(--pinyin-size);line-height:1.1;min-height:1.1em;-webkit-text-stroke:0}.character{font-size:.56em}.vertical{writing-mode:vertical-rl;align-content:start}.left{justify-content:flex-start}.right{justify-content:flex-end}.center{justify-content:center}.cursor{width:.06em;height:1em;background:currentColor;animation:blink 1s step-end infinite}@keyframes blink{50%{opacity:0}}
    </style></head><body><main id="stage"><div id="caption"></div></main><script>
    const cap=document.querySelector('#caption'),stage=document.querySelector('#stage');const source=new EventSource('./events');source.onmessage=e=>{const f=JSON.parse(e.data),s=f.settings||{};stage.hidden=!f.visible;stage.style.background=s.backgroundMode==='green'?'#18d27b':s.backgroundMode==='black'?'#060908':s.backgroundMode==='custom'?(s.backgroundColor||'#18d27b'):'transparent';cap.className=[s.orientation==='vertical'?'vertical':'',s.direction||'center'].join(' ');cap.style.color=s.textColor||'#fff';cap.style.fontFamily=JSON.stringify(s.fontFamily||'-apple-system')+',sans-serif';cap.style.fontSize=Math.min(+(s.fontSize||64),innerWidth,innerHeight)+'px';cap.style.setProperty('--outline',(s.outlineWidth??3)+'px');cap.style.setProperty('--outline-color',s.outlineColor||'#081019');cap.style.setProperty('--pinyin-size',Math.max(.35,Math.min(.75,(+(s.pinyinSize||55))/100))+'em');cap.replaceChildren();[...f.typed].forEach((ch,i)=>{const g=document.createElement('span');g.className='glyph';if(s.pinyin!==false){const p=document.createElement('span');p.className='pinyin';p.textContent=f.syllables?.[i]||'';g.append(p)}const c=document.createElement('span');c.className='character';c.textContent=ch;g.append(c);cap.append(g)});if(f.cursor&&s.cursorBlink!==false){const c=document.createElement('i');c.className='cursor';cap.append(c)}};
    </script></body></html>
    """

    private init() {}

    func start() {
        guard listener == nil else { return }
        do {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
            let server = try NWListener(using: parameters)
            listener = server
            server.newConnectionHandler = { [weak self] connection in
                guard let service = self else { return }
                Task { @MainActor [service, connection] in service.accept(connection) }
            }
            server.stateUpdateHandler = { [weak self] state in
                guard let service = self else { return }
                Task { @MainActor [service, server, state] in
                    switch state {
                    case .ready:
                        guard let port = server.port?.rawValue else { return }
                        service.url = "http://127.0.0.1:\(port)/overlay/\(service.token)/"
                        service.status = "OBS 输出已就绪"
                    case .failed(let error): service.status = "输出服务错误：\(error.localizedDescription)"
                    case .cancelled: service.status = "输出服务已停止"
                    default: break
                    }
                }
            }
            server.start(queue: queue)
        } catch {
            status = "输出服务启动失败：\(error.localizedDescription)"
        }
    }

    func stop() {
        connections.values.forEach { $0.cancel() }
        connections.removeAll()
        listener?.cancel()
        listener = nil
        url = ""
    }

    func publish(typed: String, visible: Bool, settings: [String: Any]) {
        let syllables = typed.map { character -> String in
            let value = String(character)
            let latin = value.applyingTransform(.toLatin, reverse: false) ?? ""
            return settings["tone"] as? Bool == false ? (latin.applyingTransform(.stripDiacritics, reverse: false) ?? latin) : latin
        }
        snapshot = ["typed": typed, "syllables": syllables, "cursor": !typed.isEmpty, "visible": visible, "settings": settings]
        let payload = "data: \(json(snapshot))\n\n"
        for connection in connections.values {
            connection.send(content: payload.data(using: .utf8), completion: .contentProcessed { _ in })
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
            guard case .cancelled = state,
                  let service = self,
                  let connection else { return }
            Task { @MainActor [service, connection] in
                service.connections.removeValue(forKey: ObjectIdentifier(connection))
            }
        }
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, _, error in
            guard let service = self,
                  let data, error == nil,
                  let request = String(data: data, encoding: .utf8),
                  let first = request.components(separatedBy: "\r\n").first else {
                connection.cancel()
                return
            }
            Task { @MainActor [service, connection, first] in service.respond(first, on: connection) }
        }
    }

    private func respond(_ request: String, on connection: NWConnection) {
        let parts = request.split(separator: " ")
        guard parts.count >= 2, parts[0] == "GET" else { send("404 Not Found", body: Data(), type: "text/plain", on: connection); return }
        let prefix = "/overlay/\(token)/"
        guard parts[1].hasPrefix(prefix) else { send("404 Not Found", body: Data(), type: "text/plain", on: connection); return }
        let route = String(parts[1].dropFirst(prefix.count))
        if route == "events" {
            let header = Data("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\nretry: 1000\ndata: \(json(snapshot))\n\n".utf8)
            connection.send(content: header, completion: .contentProcessed { _ in })
        } else if route.isEmpty {
            send("200 OK", body: Data(html.utf8), type: "text/html; charset=utf-8", on: connection)
        } else {
            send("404 Not Found", body: Data(), type: "text/plain", on: connection)
        }
    }

    private func send(_ status: String, body: Data, type: String, on connection: NWConnection) {
        var response = Data("HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n".utf8)
        response.append(body)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }

    private func json(_ value: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]),
              let string = String(data: data, encoding: .utf8) else { return "{}" }
        return string
    }
}
