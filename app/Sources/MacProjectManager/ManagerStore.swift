import AppKit
import SwiftUI

enum PopoverTab: String, CaseIterable, Identifiable {
    case projects = "Projects"
    case aliases = "Aliases"

    var id: String { rawValue }
}

struct RenameEditorState: Equatable {
    let key: String
    let oldName: String?
    var newName: String
    var portText: String
    let projectName: String?
    let projectPath: String?
    let allowPortEdit: Bool
    let syncAllMachines: Bool
}

@MainActor
final class ManagerStore: ObservableObject {
    private static let selectedMachineKey = "mpm.selectedMachine"
    private static let activeTabKey = "mpm.activeTab"
    private static let starredProjectsKey = "mpm.starredProjects"

    @Published var config: MpmConfig?
    @Published var snapshots: [MachineSnapshot] = []
    @Published var isRefreshing = false
    @Published var errorMessage: String?
    @Published var notice: String?
    @Published var selectedMachine: String {
        didSet {
            if !selectedMachine.isEmpty {
                UserDefaults.standard.set(selectedMachine, forKey: Self.selectedMachineKey)
            }
        }
    }
    @Published var activeTab: PopoverTab {
        didSet {
            UserDefaults.standard.set(activeTab.rawValue, forKey: Self.activeTabKey)
        }
    }
    @Published var starredProjects: Set<String> {
        didSet {
            UserDefaults.standard.set(Array(starredProjects).sorted(), forKey: Self.starredProjectsKey)
        }
    }
    @Published var searchText = ""
    @Published var runningOnly = false
    @Published var busyKeys: Set<String> = []
    @Published var expandedWorktrees: Set<String> = []
    @Published var renameEditor: RenameEditorState?
    @Published var launchAtLogin: Bool

    let client = MPMClient()
    private var pollTask: Task<Void, Never>?
    private var noticeTask: Task<Void, Never>?

    init() {
        selectedMachine = UserDefaults.standard.string(forKey: Self.selectedMachineKey) ?? ""
        if let rawTab = UserDefaults.standard.string(forKey: Self.activeTabKey),
           let savedTab = PopoverTab(rawValue: rawTab) {
            activeTab = savedTab
        } else {
            activeTab = .projects
        }
        let savedStars = UserDefaults.standard.stringArray(forKey: Self.starredProjectsKey) ?? []
        starredProjects = Set(savedStars)
        launchAtLogin = LoginItemController.isEnabled
    }

    var localMachineName: String {
        config?.machineName ?? ""
    }

    var currentSnapshot: MachineSnapshot? {
        snapshots.first(where: { $0.config.name == selectedMachine })
            ?? snapshots.first(where: \.isLocal)
            ?? snapshots.first
    }

    var currentAutoStopIdle: AutoStopIdle {
        currentSnapshot?.state?.machine.autoStopIdle ?? .twoHours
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

    func isStarred(_ projectName: String) -> Bool {
        starredProjects.contains(projectName)
    }

    func toggleStar(_ projectName: String) {
        if starredProjects.contains(projectName) {
            starredProjects.remove(projectName)
        } else {
            starredProjects.insert(projectName)
        }
    }

    var filteredProjects: [ScopedProject] {
        guard let snap = currentSnapshot, snap.reachable, let state = snap.state else { return [] }
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let filtered = state.projects.filter { project in
            if runningOnly && !project.hasAnyRunning { return false }
            guard !query.isEmpty else { return true }

            let projectMatches =
                project.name.lowercased().contains(query) ||
                project.aliases.contains { $0.lowercased().contains(query) } ||
                project.ports.contains { String($0).contains(query) } ||
                (project.configuredPort.map { String($0).contains(query) } ?? false)

            let worktreeMatches = project.worktrees.contains { wt in
                wt.name.lowercased().contains(query) ||
                (wt.branch?.lowercased().contains(query) ?? false) ||
                wt.aliases.contains { $0.lowercased().contains(query) } ||
                wt.ports.contains { String($0).contains(query) } ||
                (wt.configuredPort.map { String($0).contains(query) } ?? false)
            }

            return projectMatches || worktreeMatches
        }

        return filtered
            .map { ScopedProject(machine: snap.config, isLocal: snap.isLocal, project: $0) }
            .sorted { lhs, rhs in
                if lhs.project.hasAnyRunning != rhs.project.hasAnyRunning {
                    return lhs.project.hasAnyRunning && !rhs.project.hasAnyRunning
                }
                let lhsStar = isStarred(lhs.project.name)
                let rhsStar = isStarred(rhs.project.name)
                if lhsStar != rhsStar {
                    return lhsStar && !rhsStar
                }
                return lhs.project.name.localizedCaseInsensitiveCompare(rhs.project.name) == .orderedAscending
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
            if selectedMachine.isEmpty || !loadedConfig.machines.contains(where: { $0.name == selectedMachine }) {
                selectedMachine = loadedConfig.machineName
            }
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

    func beginRename(
        key: String,
        oldName: String?,
        port: Int,
        projectName: String? = nil,
        projectPath: String? = nil,
        allowPortEdit: Bool = false,
        syncAllMachines: Bool = true
    ) {
        if renameEditor?.key == key {
            renameEditor = nil
            return
        }
        renameEditor = RenameEditorState(
            key: key,
            oldName: oldName,
            newName: oldName ?? "",
            portText: String(port),
            projectName: projectName,
            projectPath: projectPath,
            allowPortEdit: allowPortEdit,
            syncAllMachines: syncAllMachines
        )
    }

    func commitRename(machine: MachineConfig) async {
        guard let editor = renameEditor, let config else { return }
        let trimmedName = editor.newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            errorMessage = "Alias name cannot be empty."
            return
        }
        guard let port = Int(editor.portText.trimmingCharacters(in: .whitespacesAndNewlines)),
              port >= 1 && port <= 65_535 else {
            errorMessage = "Port must be an integer between 1 and 65535."
            return
        }

        let targets = editor.syncAllMachines ? config.machines : [machine]
        var succeeded: [String] = []
        var errors: [String] = []

        for targetMachine in targets {
            do {
                let isOriginMachine = targetMachine.name == machine.name
                let peerProject: ProjectState? = if !isOriginMachine, let projectName = editor.projectName {
                    snapshots
                        .first(where: { $0.config.name == targetMachine.name })?
                        .state?
                        .projects
                        .first(where: { $0.name.caseInsensitiveCompare(projectName) == .orderedSame })
                } else {
                    nil
                }
                let targetOldName = isOriginMachine ? editor.oldName : (peerProject?.aliases.first ?? editor.oldName)
                let targetPort = (isOriginMachine || editor.allowPortEdit) ? port : (peerProject?.primaryPort ?? port)
                let targetPath = isOriginMachine ? editor.projectPath : peerProject?.path
                try await client.renameAlias(
                    machine: targetMachine,
                    localMachineName: config.machineName,
                    oldName: targetOldName,
                    newName: trimmedName,
                    port: targetPort,
                    projectName: editor.projectName,
                    projectPath: targetPath
                )
                succeeded.append(targetMachine.name)
            } catch {
                errors.append("\(targetMachine.name): \(error.localizedDescription)")
            }
        }

        renameEditor = nil
        if !succeeded.isEmpty {
            showNotice("Aliased :\(String(port)) → \(trimmedName) on \(succeeded.joined(separator: ", "))")
        }
        if !errors.isEmpty {
            errorMessage = errors.joined(separator: " · ")
        }
        await refresh()
    }

    func setAlias(name: String, port: Int, syncAll: Bool) async {
        guard let config, let current = currentSnapshot?.config else { return }
        let targets = syncAll ? config.machines : [current]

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
            showNotice("Set \(name) → :\(String(port)) on \(succeeded.joined(separator: ", "))")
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

    func setAutoStopIdle(_ value: AutoStopIdle) async {
        guard let machine = currentSnapshot?.config else { return }
        do {
            try await client.setAutoStopIdle(
                machine: machine,
                localMachineName: localMachineName,
                autoStopIdle: value
            )
            showNotice("Auto-stop \(value.label) on \(machine.name)")
            await refresh()
        } catch {
            errorMessage = "Auto-stop update failed: \(error.localizedDescription)"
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
