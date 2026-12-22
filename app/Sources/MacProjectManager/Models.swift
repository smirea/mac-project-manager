import Foundation

enum AutoStopIdle: String, Codable, CaseIterable, Identifiable, Sendable {
    case twoHours = "2h"
    case twelveHours = "12h"
    case twentyFourHours = "24h"
    case threeDays = "3d"
    case never = "never"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .twoHours: return "2h"
        case .twelveHours: return "12h"
        case .twentyFourHours: return "24h"
        case .threeDays: return "3 days"
        case .never: return "Never"
        }
    }
}

struct MachineConfig: Codable, Identifiable, Hashable, Sendable {
    var id: String { name }
    let name: String
    let domain: String?
    let tailscaleIp: String?
    let daemonPort: Int
}

struct MpmConfig: Codable, Sendable {
    let machineName: String
    let baseDomain: String?
    let daemonPort: Int
    let codeDirs: [String]
    let machines: [MachineConfig]
}

struct AliasEntry: Codable, Identifiable, Hashable, Sendable {
    var id: String { name }
    let name: String
    let port: Int
    let projectName: String?
    let projectPath: String?
}

struct ListeningPort: Codable, Identifiable, Hashable, Sendable {
    var id: String { "\(pid):\(port)" }
    let port: Int
    let pid: Int
    let command: String
    let cwd: String?
    let aliases: [String]?
    let url: String?
}

struct ServerTarget: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let path: String
    let branch: String?
    let isWorktree: Bool
    let running: Bool
    let managed: Bool
    let status: String
    let pids: [Int]
    let ports: [Int]
    let configuredPort: Int?
    let primaryPort: Int?
    let aliases: [String]
    let urls: [String]
    let primaryUrl: String?
    let command: String?
    let canStart: Bool
    let startedAt: String?
    let exitCode: Int?
    let hasLogs: Bool
}

struct ProjectState: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let path: String
    let branch: String?
    let isWorktree: Bool
    let running: Bool
    let managed: Bool
    let status: String
    let pids: [Int]
    let ports: [Int]
    let configuredPort: Int?
    let primaryPort: Int?
    let aliases: [String]
    let urls: [String]
    let primaryUrl: String?
    let command: String?
    let canStart: Bool
    let startedAt: String?
    let exitCode: Int?
    let hasLogs: Bool
    let worktrees: [ServerTarget]

    var hasAnyRunning: Bool {
        running || worktrees.contains(where: \.running)
    }

    var asServerTarget: ServerTarget {
        ServerTarget(
            id: id,
            name: name,
            path: path,
            branch: branch,
            isWorktree: isWorktree,
            running: running,
            managed: managed,
            status: status,
            pids: pids,
            ports: ports,
            configuredPort: configuredPort,
            primaryPort: primaryPort,
            aliases: aliases,
            urls: urls,
            primaryUrl: primaryUrl,
            command: command,
            canStart: canStart,
            startedAt: startedAt,
            exitCode: exitCode,
            hasLogs: hasLogs
        )
    }
}

struct MachineInfo: Codable, Sendable {
    let name: String
    let hostname: String
    let domain: String?
    let tailscaleIp: String?
    let daemonPort: Int
    let caddyRunning: Bool
    let caddyError: String?
    let uptimeSec: Int
    let autoStopIdle: AutoStopIdle?
}

struct MachineStateResponse: Codable, Sendable {
    let machine: MachineInfo
    let projects: [ProjectState]
    let aliases: [AliasEntry]
    let unattachedPorts: [ListeningPort]
    let timestamp: String
}

struct LogLine: Codable, Identifiable, Hashable, Sendable {
    var id: Int { seq }
    let seq: Int
    let timestamp: String
    let stream: String
    let text: String
}

struct MachineSnapshot: Identifiable, Sendable {
    var id: String { config.name }
    let config: MachineConfig
    let isLocal: Bool
    let reachable: Bool
    let latencyMs: Int?
    let error: String?
    let state: MachineStateResponse?
}

struct ScopedProject: Identifiable {
    var id: String { "\(machine.name)::\(project.path)" }
    let machine: MachineConfig
    let isLocal: Bool
    let project: ProjectState
}

struct LogTargetKey: Hashable, Sendable {
    let machineName: String
    let path: String
}
