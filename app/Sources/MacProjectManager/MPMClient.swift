import Foundation

enum MPMClientError: LocalizedError {
    case missingConfig(String)
    case missingToken(String)
    case invalidURL(String)
    case serverError(String)

    var errorDescription: String? {
        switch self {
        case .missingConfig(let msg),
             .missingToken(let msg),
             .invalidURL(let msg),
             .serverError(let msg):
            return msg
        }
    }
}

actor MPMClient {
    private var cachedToken: String?

    private static var homeDir: URL {
        FileManager.default.homeDirectoryForCurrentUser
    }

    private static var configURL: URL {
        homeDir.appendingPathComponent(".config/mac-project-manager/config.json")
    }

    private static var repoRootURL: URL {
        homeDir.appendingPathComponent("code/mac-project-manager")
    }

    func loadConfig() throws -> MpmConfig {
        guard FileManager.default.fileExists(atPath: Self.configURL.path) else {
            throw MPMClientError.missingConfig(
                "Missing ~/.config/mac-project-manager/config.json. Run `mpm setup` first."
            )
        }
        let data = try Data(contentsOf: Self.configURL)
        return try JSONDecoder().decode(MpmConfig.self, from: data)
    }

    func loadToken(forceRefresh: Bool = false) throws -> String {
        if !forceRefresh, let cachedToken, !cachedToken.isEmpty {
            return cachedToken
        }
        if let envToken = ProcessInfo.processInfo.environment["MPM_API_TOKEN"], !envToken.isEmpty {
            cachedToken = envToken
            return envToken
        }

        let envManagerCandidates = [
            Self.homeDir.appendingPathComponent(".bun/bin/env-manager").path,
            "/opt/homebrew/bin/env-manager",
            "/usr/local/bin/env-manager",
        ]
        guard let bin = envManagerCandidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            throw MPMClientError.missingToken("Could not find `env-manager` to read MPM_API_TOKEN.")
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: bin)
        process.arguments = ["values"]
        process.currentDirectoryURL = Self.repoRootURL
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = [
            Self.homeDir.appendingPathComponent(".bun/bin").path,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
        ].joined(separator: ":")
        process.environment = env

        let stdout = Pipe()
        let stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr

        try process.run()
        process.waitUntilExit()

        let outData = stdout.fileHandleForReading.readDataToEndOfFile()
        guard process.terminationStatus == 0,
              let dict = try? JSONDecoder().decode([String: String].self, from: outData),
              let token = dict["MPM_API_TOKEN"], !token.isEmpty else {
            let errText = String(data: stderr.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            throw MPMClientError.missingToken(
                "Failed to load MPM_API_TOKEN from env-manager\(errText.isEmpty ? "" : ": \(errText.trimmingCharacters(in: .whitespacesAndNewlines))")"
            )
        }

        cachedToken = token
        return token
    }

    nonisolated func baseURL(for machine: MachineConfig, localMachineName: String) throws -> String {
        if machine.name == localMachineName {
            return "http://127.0.0.1:\(machine.daemonPort)"
        }
        if let domain = machine.domain, !domain.isEmpty {
            return "https://_mpm.\(domain)"
        }
        if let ip = machine.tailscaleIp, !ip.isEmpty {
            return "http://\(ip):\(machine.daemonPort)"
        }
        throw MPMClientError.invalidURL("Machine \(machine.name) has no domain or Tailscale IP.")
    }

    func fetchAllStates(config: MpmConfig) async throws -> [MachineSnapshot] {
        let token = try loadToken()
        return await withTaskGroup(of: (Int, MachineSnapshot).self) { group in
            for (index, machine) in config.machines.enumerated() {
                group.addTask {
                    let snapshot = await self.fetchState(
                        machine: machine,
                        localMachineName: config.machineName,
                        token: token
                    )
                    return (index, snapshot)
                }
            }

            var results: [(Int, MachineSnapshot)] = []
            for await item in group {
                results.append(item)
            }
            return results.sorted { $0.0 < $1.0 }.map(\.1)
        }
    }

    private func fetchState(
        machine: MachineConfig,
        localMachineName: String,
        token: String
    ) async -> MachineSnapshot {
        let isLocal = machine.name == localMachineName
        let start = Date()
        do {
            let base = try baseURL(for: machine, localMachineName: localMachineName)
            guard let url = URL(string: "\(base)/api/state") else {
                throw MPMClientError.invalidURL("\(base)/api/state")
            }
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            request.timeoutInterval = isLocal ? 2.0 : 4.0
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

            let (data, response) = try await URLSession.shared.data(for: request)
            let latency = Int(Date().timeIntervalSince(start) * 1000)
            guard let http = response as? HTTPURLResponse else {
                throw MPMClientError.serverError("Non-HTTP response")
            }
            guard (200...299).contains(http.statusCode) else {
                let body = String(data: data, encoding: .utf8) ?? ""
                throw MPMClientError.serverError("HTTP \(http.statusCode): \(body)")
            }
            let state = try JSONDecoder().decode(MachineStateResponse.self, from: data)
            return MachineSnapshot(
                config: machine,
                isLocal: isLocal,
                reachable: true,
                latencyMs: latency,
                error: nil,
                state: state
            )
        } catch {
            return MachineSnapshot(
                config: machine,
                isLocal: isLocal,
                reachable: false,
                latencyMs: nil,
                error: error.localizedDescription,
                state: nil
            )
        }
    }

    func postProjectAction(
        machine: MachineConfig,
        localMachineName: String,
        action: String,
        path: String,
        command: String? = nil
    ) async throws {
        let token = try loadToken()
        let base = try baseURL(for: machine, localMachineName: localMachineName)
        guard let url = URL(string: "\(base)/api/projects/\(action)") else {
            throw MPMClientError.invalidURL("\(base)/api/projects/\(action)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        var payload: [String: String] = ["path": path]
        if let command, !command.isEmpty {
            payload["command"] = command
        }
        request.httpBody = try JSONEncoder().encode(payload)

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let msg = parseErrorMessage(from: data) ?? "Action failed"
            throw MPMClientError.serverError(msg)
        }
    }

    func setAlias(
        machine: MachineConfig,
        localMachineName: String,
        name: String,
        port: Int
    ) async throws {
        let token = try loadToken()
        let base = try baseURL(for: machine, localMachineName: localMachineName)
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        guard let url = URL(string: "\(base)/api/aliases/\(encoded)") else {
            throw MPMClientError.invalidURL("\(base)/api/aliases/\(encoded)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 10
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["port": port])

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let msg = parseErrorMessage(from: data) ?? "Failed to save alias"
            throw MPMClientError.serverError(msg)
        }
    }

    func renameAlias(
        machine: MachineConfig,
        localMachineName: String,
        oldName: String?,
        newName: String,
        port: Int,
        projectName: String? = nil,
        projectPath: String? = nil
    ) async throws {
        let token = try loadToken()
        let base = try baseURL(for: machine, localMachineName: localMachineName)
        guard let url = URL(string: "\(base)/api/aliases/rename") else {
            throw MPMClientError.invalidURL("\(base)/api/aliases/rename")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 10
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        struct RenamePayload: Encodable {
            let oldName: String?
            let newName: String
            let port: Int
            let projectName: String?
            let projectPath: String?
        }
        request.httpBody = try JSONEncoder().encode(
            RenamePayload(
                oldName: oldName,
                newName: newName,
                port: port,
                projectName: projectName,
                projectPath: projectPath
            )
        )

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let msg = parseErrorMessage(from: data) ?? "Failed to rename alias"
            throw MPMClientError.serverError(msg)
        }
    }

    func removeAlias(
        machine: MachineConfig,
        localMachineName: String,
        name: String
    ) async throws {
        let token = try loadToken()
        let base = try baseURL(for: machine, localMachineName: localMachineName)
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        guard let url = URL(string: "\(base)/api/aliases/\(encoded)") else {
            throw MPMClientError.invalidURL("\(base)/api/aliases/\(encoded)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.timeoutInterval = 10
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let msg = parseErrorMessage(from: data) ?? "Failed to remove alias"
            throw MPMClientError.serverError(msg)
        }
    }

    func setAutoStopIdle(
        machine: MachineConfig,
        localMachineName: String,
        autoStopIdle: AutoStopIdle
    ) async throws {
        let token = try loadToken()
        let base = try baseURL(for: machine, localMachineName: localMachineName)
        guard let url = URL(string: "\(base)/api/settings") else {
            throw MPMClientError.invalidURL("\(base)/api/settings")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 10
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["autoStopIdle": autoStopIdle.rawValue])

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let msg = parseErrorMessage(from: data) ?? "Failed to update auto-stop setting"
            throw MPMClientError.serverError(msg)
        }
    }

    func streamLogs(
        machine: MachineConfig,
        localMachineName: String,
        path: String,
        lines: Int = 300
    ) async throws -> AsyncThrowingStream<LogLine, Error> {
        let token = try loadToken()
        let base = try baseURL(for: machine, localMachineName: localMachineName)
        var components = URLComponents(string: "\(base)/api/logs")
        components?.queryItems = [
            URLQueryItem(name: "path", value: path),
            URLQueryItem(name: "lines", value: String(lines)),
            URLQueryItem(name: "follow", value: "1"),
        ]
        guard let url = components?.url else {
            throw MPMClientError.invalidURL("\(base)/api/logs")
        }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 3600
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let immutableRequest = request

        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await URLSession.shared.bytes(for: immutableRequest)
                    guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                        throw MPMClientError.serverError("Log stream failed")
                    }
                    let decoder = JSONDecoder()
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        guard line.hasPrefix("data: ") else { continue }
                        let jsonPart = String(line.dropFirst(6))
                        if let data = jsonPart.data(using: .utf8),
                           let parsed = try? decoder.decode(LogLine.self, from: data) {
                            continuation.yield(parsed)
                        }
                    }
                    continuation.finish()
                } catch {
                    if Task.isCancelled {
                        continuation.finish()
                    } else {
                        continuation.finish(throwing: error)
                    }
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    private func parseErrorMessage(from data: Data) -> String? {
        guard let obj = try? JSONDecoder().decode([String: String].self, from: data) else {
            return String(data: data, encoding: .utf8)
        }
        return obj["error"]
    }
}
