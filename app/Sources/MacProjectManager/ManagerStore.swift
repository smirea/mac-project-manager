import AppKit
import SwiftUI

enum PopoverTab: String, CaseIterable, Identifiable {
    case projects = "Projects"
    case aliases = "Aliases"

    var id: String { rawValue }
}

@MainActor
final class ManagerStore: ObservableObject {
    @Published var config: MpmConfig?
    @Published var snapshots: [MachineSnapshot] = []
    @Published var isRefreshing = false
    @Published var errorMessage: String?
    @Published var notice: String?
    @Published var selectedMachine: String? // nil == All
    @Published var activeTab: PopoverTab = .projects
    @Published var searchText = ""
    @Published var runningOnly = false
    @Published var busyKeys: Set<String> = []
    @Published var expandedWorktrees: Set<String> = []
    @Published var launchAtLogin: Bool

    let client = MPMClient()
    private var pollTask: Task<Void, Never>?
    private var noticeTask: Task<Void, Never>?

    init() {
        launchAtLogin = LoginItemController.isEnabled
    }

    var localMachineName: String {
        config?.machineName ?? ""
    }

    var totalRunningCount: Int {
        snapshots.reduce(0) { sum, snap in
            guard let projects = snap.state?.projects else { return sum }
            return sum + projects.reduce(0) { acc, proj in
                acc + (proj.running ? 1 : 0) + proj.worktrees.filter(\.running).count
            }
        }
    }

    func runningCount(for machineName: String) -> Int {
        guard let projects = snapshots.first(where: { $0.config.name == machineName })?.state?.projects else {
            return 0
        }
        return projects.reduce(0) { acc, proj in
            acc + (proj.running ? 1 : 0) + proj.worktrees.filter(\.running).count
        }
    }

    var visibleSnapshots: [MachineSnapshot] {
        if let selectedMachine {
            return snapshots.filter { $0.config.name == selectedMachine }
        }
        return snapshots
    }

    var filteredProjects: [ScopedProject] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var items: [ScopedProject] = []

        for snap in visibleSnapshots {
            guard snap.reachable, let state = snap.state else { continue }
            for project in state.projects {
                if runningOnly && !project.hasAnyRunning { continue }
                if !query.isEmpty {
                    let projectMatches =
                        project.name.lowercased().contains(query) ||
                        project.aliases.contains { $0.lowercased().contains(query) } ||
                        project.ports.contains { String($0).contains(query) } ||
                        (project.configuredPort.map { String($0).contains(query) } ?? false) ||
                        snap.config.name.lowercased().contains(query)

                    let worktreeMatches = project.worktrees.contains { wt in
                        wt.name.lowercased().contains(query) ||
                        (wt.branch?.lowercased().contains(query) ?? false) ||
                        wt.ports.contains { String($0).contains(query) } ||
                        (wt.configuredPort.map { String($0).contains(query) } ?? false)
                    }

                    if !projectMatches && !worktreeMatches { continue }
                }
                items.append(ScopedProject(machine: snap.config, isLocal: snap.isLocal, project: project))
            }
        }

        return items.sorted { lhs, rhs in
            if lhs.project.hasAnyRunning != rhs.project.hasAnyRunning {
                return lhs.project.hasAnyRunning && !rhs.project.hasAnyRunning
            }
            let lhsHasRoute = !lhs.project.aliases.isEmpty || lhs.project.configuredPort != nil
            let rhsHasRoute = !rhs.project.aliases.isEmpty || rhs.project.configuredPort != nil
            if lhsHasRoute != rhsHasRoute {
                return lhsHasRoute && !rhsHasRoute
            }
            if lhs.project.name != rhs.project.name {
                return lhs.project.name.localizedCaseInsensitiveCompare(rhs.project.name) == .orderedAscending
            }
            return lhs.machine.name < rhs.machine.name
        }
    }

    func popoverOpened() {
        launchAtLogin = LoginItemController.isEnabled
        pollTask?.cancel()
        // Poll ONLY while the popover is visible so idle CPU and network stay at zero.
        pollTask = Task { [weak self] in
            guard let self else { return }
            await self.refresh()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled { break }
                await self.refresh()
            }
        }
    }

    func popoverClosed() {
        pollTask?.cancel()
        pollTask = nil
    }

    func refresh() async {
        isRefreshing = true
        defer { isRefreshing = false }

        do {
            let loadedConfig = try await client.loadConfig()
            config = loadedConfig
            snapshots = try await client.fetchAllStates(config: loadedConfig)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func busyKey(machine: MachineConfig, path: String) -> String {
        "\(machine.name)::\(path)"
    }

    func performAction(_ action: String, machine: MachineConfig, target: ServerTarget) async {
        let key = busyKey(machine: machine, path: target.path)
        busyKeys.insert(key)
        defer { busyKeys.remove(key) }

        do {
            try await client.postProjectAction(
                machine: machine,
                localMachineName: localMachineName,
                action: action,
                path: target.path
            )
            let past = action == "start" ? "Started" : action == "stop" ? "Stopped" : "Restarted"
            showNotice("\(past) \(target.name) on \(machine.name)")
            try? await Task.sleep(for: .milliseconds(350))
            await refresh()
        } catch {
            errorMessage = "\(action.capitalized) failed: \(error.localizedDescription)"
        }
    }

    func setAlias(name: String, port: Int, targetMachine: String?) async {
        guard let config else { return }
        let targets: [MachineConfig]
        if let targetMachine, targetMachine != "all" {
            targets = config.machines.filter { $0.name == targetMachine }
        } else {
            targets = config.machines
        }

        var succeeded: [String] = []
        var errors: [String] = []
        for machine in targets {
            do {
                try await client.setAlias(
                    machine: machine,
                    localMachineName: config.machineName,
                    name: name,
                    port: port
                )
                succeeded.append(machine.name)
            } catch {
                errors.append("\(machine.name): \(error.localizedDescription)")
            }
        }

        if !succeeded.isEmpty {
            showNotice("Set \(name) → :\(port) on \(succeeded.joined(separator: ", "))")
        }
        if !errors.isEmpty {
            errorMessage = errors.joined(separator: " · ")
        }
        await refresh()
    }

    func removeAlias(name: String, machine: MachineConfig) async {
        do {
            try await client.removeAlias(
                machine: machine,
                localMachineName: localMachineName,
                name: name
            )
            showNotice("Removed \(name) on \(machine.name)")
            await refresh()
        } catch {
            errorMessage = "Remove failed: \(error.localizedDescription)"
        }
    }

    func openURL(_ urlString: String?) {
        guard let urlString, let url = URL(string: urlString) else { return }
        NSWorkspace.shared.open(url)
    }

    func copyText(_ text: String, label: String = "Copied") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        showNotice("\(label): \(text)")
    }

    func toggleWorktreesExpanded(_ projectId: String) {
        if expandedWorktrees.contains(projectId) {
            expandedWorktrees.remove(projectId)
        } else {
            expandedWorktrees.insert(projectId)
        }
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            try LoginItemController.setEnabled(enabled)
            launchAtLogin = LoginItemController.isEnabled
            showNotice(enabled ? "Launch at login enabled" : "Launch at login disabled")
        } catch {
            launchAtLogin = LoginItemController.isEnabled
            errorMessage = error.localizedDescription
        }
    }

    func showNotice(_ message: String) {
        notice = message
        noticeTask?.cancel()
        noticeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled {
                self?.notice = nil
            }
        }
    }
}
