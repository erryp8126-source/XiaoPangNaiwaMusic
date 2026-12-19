import Foundation
import Network
import Security
import CFNetwork

/// The public probe sends no credentials and accepts only HTTPS on port 443.
/// Use a numeric destination while keeping the original name for HTTP and TLS.
enum PinnedAudioProbe {
    typealias Resolve = (URL) -> [String]
    typealias Send = (URL, String) -> HTTPURLResponse?

    static func follow(_ initial: URL, resolve: Resolve, send: Send) -> HTTPURLResponse? {
        var current = initial
        for hop in 0...SafeHttpGuard.maxRedirects {
            guard let checked = SafeHttpGuard.validateStrictProbeUrlSyntax(current.absoluteString),
                  let address = resolve(checked).first,
                  let response = send(checked, address) else { return nil }
            if ![301, 302, 303, 307, 308].contains(response.statusCode) { return response }
            guard hop < SafeHttpGuard.maxRedirects,
                  let location = response.value(forHTTPHeaderField: "Location"),
                  let next = URL(string: location, relativeTo: checked)?.absoluteURL else { return nil }
            current = next
        }
        return nil
    }

    static func request(_ url: URL, agent: String, timeout: TimeInterval,
                        token: MusicUnblockEngine.WorkerCancelToken?) -> HTTPURLResponse? {
        let deadline = DispatchTime.now() + timeout
        return follow(url, resolve: SafeHttpGuard.strictProbeAddresses) { target, ip in
            guard token?.isCancelled != true, DispatchTime.now() < deadline,
                  let name = target.host,
                  let parts = URLComponents(url: target, resolvingAgainstBaseURL: false) else { return nil }
            let host = name.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            let endpoint: NWEndpoint.Host
            if let v4 = IPv4Address(ip) { endpoint = .ipv4(v4) }
            else if let v6 = IPv6Address(ip) { endpoint = .ipv6(v6) }
            else { return nil }

            let tls = NWProtocolTLS.Options()
            let options = tls.securityProtocolOptions
            host.withCString { sec_protocol_options_set_tls_server_name(options, $0) }
            let queue = DispatchQueue(label: "music.probe.headers")
            sec_protocol_options_set_verify_block(options, { _, trust, complete in
                let serverTrust = sec_trust_copy_ref(trust).takeRetainedValue()
                let policy = SecPolicyCreateSSL(true, host as CFString)
                complete(SecTrustSetPolicies(serverTrust, policy) == errSecSuccess &&
                         SecTrustEvaluateWithError(serverTrust, nil))
            }, queue)
            let connection = NWConnection(host: endpoint, port: 443, using: NWParameters(tls: tls))
            let path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
            let resource = path + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
            let authority = host.contains(":") ? "[\(host)]" : host
            let request = "GET \(resource) HTTP/1.1\r\nHost: \(authority)\r\nUser-Agent: \(agent)\r\nRange: bytes=0-1\r\nConnection: close\r\n\r\n"
            let done = DispatchSemaphore(value: 0)
            let message = CFHTTPMessageCreateEmpty(nil, false).takeRetainedValue()
            var length = 0
            var result: HTTPURLResponse?
            func receive() {
                connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { chunk, _, end, error in
                    guard let data = chunk, !data.isEmpty, length + data.count <= 32768 else {
                        done.signal()
                        return
                    }
                    length += data.count
                    let valid = data.withUnsafeBytes { bytes in
                        CFHTTPMessageAppendBytes(message, bytes.bindMemory(to: UInt8.self).baseAddress!, data.count)
                    }
                    if valid && CFHTTPMessageIsHeaderComplete(message) {
                        let headers = CFHTTPMessageCopyAllHeaderFields(message)?.takeRetainedValue() as? [String: String]
                        result = HTTPURLResponse(url: target, statusCode: CFHTTPMessageGetResponseStatusCode(message),
                                                 httpVersion: "HTTP/1.1", headerFields: headers)
                        done.signal()
                    } else if valid && !end && error == nil { receive() }
                    else { done.signal() }
                }
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .failed, .cancelled: done.signal()
                default: break
                }
            }
            token?.register { connection.cancel() }
            connection.start(queue: queue)
            defer { connection.cancel() }
            connection.send(content: Data(request.utf8), completion: .contentProcessed { error in
                if error != nil { done.signal() } else { receive() }
            })
            guard done.wait(timeout: deadline) == .success, token?.isCancelled != true else { return nil }
            return queue.sync { result }
        }
    }
}
