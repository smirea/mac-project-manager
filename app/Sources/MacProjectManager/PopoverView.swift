import AppKit
import SwiftUI

struct PopoverView: View {
    @ObservedObject var store: ManagerStore
    @State private var newAliasName = ""
    @State private var newAliasPort = ""
    @State private var newAliasMachine = "all"

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            machineBar
            Divider()

            if let error = store.errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(error)
                        .font(.caption)
                        .lineLimit(2)
                    Spacer()
                    Button { store.errorMessage = nil } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.12))
                Divider()
            }

            switch store.activeTab {
            case .projects:
                projectsContent
            case .aliases:
                aliasesContent
            }

            Divider()
            footerBar
        }
        .frame(width: 520, height: 600)
        .onAppear { store.popoverOpened() }
        .onDisappear { store.popoverClosed() }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "server.rack")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(.tint)
            Text("Project Manager")
                .font(.headline)

            if store.totalRunningCount > 0 {
                Text("\(store.totalRunningCount) running")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.green)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.green.opacity(0.14))
                    .clipShape(Capsule())
            }

            Spacer()

            Picker("", selection: $store.activeTab) {
                ForEach(PopoverTab.allCases) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 150)

            Button {
                Task { await store.refresh() }
            } label: {
                if store.isRefreshing {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .help("Refresh all machines")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private var machineBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                MachineChip(
                    title: "All",
                    subtitle: "\(store.totalRunningCount)",
                    isSelected: store.selectedMachine == nil,
                    dotColor: store.snapshots.contains(where: \.reachable) ? .green : .red
                ) {
                    store.selectedMachine = nil
                }

                ForEach(store.snapshots) { snap in
                    let count = store.runningCount(for: snap.config.name)
                    let subtitle = snap.reachable
                        ? (count > 0 ? "\(count) running" : (snap.latencyMs.map { "\($0)ms" } ?? "ok"))
                        : "offline"
                    MachineChip(
                        title: snap.isLocal ? "\(snap.config.name) (local)" : snap.config.name,
                        subtitle: subtitle,
                        isSelected: store.selectedMachine == snap.config.name,
                        dotColor: !snap.reachable ? .red : (snap.state?.machine.caddyRunning == false ? .orange : .green)
                    ) {
                        store.selectedMachine = snap.config.name
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
        }
    }

    private var projectsContent: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .font(.caption)
                    TextField("Filter projects, branches, ports…", text: $store.searchText)
                        .textFieldStyle(.plain)
                        .font(.subheadline)
                    if !store.searchText.isEmpty {
                        Button { store.searchText = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(Color.primary.opacity(0.06))
                .clipShape(RoundedRectangle(cornerRadius: 6))

                Toggle("Running", isOn: $store.runningOnly)
                    .toggleStyle(.checkbox)
                    .font(.caption)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    let projects = store.filteredProjects
                    let running = projects.filter { $0.project.hasAnyRunning }
                    let stopped = projects.filter { !$0.project.hasAnyRunning }

                    if projects.isEmpty {
                        VStack(spacing: 6) {
                            Text(store.isRefreshing ? "Loading machines…" : "No matching projects")
                                .foregroundStyle(.secondary)
                                .font(.subheadline)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 40)
                    } else {
                        if !running.isEmpty {
                            SectionLabel(title: "Running", count: running.count)
                            ForEach(running) { item in
                                ProjectCardRow(
                                    item: item,
                                    showMachineBadge: store.selectedMachine == nil,
                                    store: store
                                )
                            }
                        }

                        if !stopped.isEmpty {
                            SectionLabel(title: "Projects", count: stopped.count)
                                .padding(.top, running.isEmpty ? 0 : 8)
                            ForEach(stopped) { item in
                                ProjectCardRow(
                                    item: item,
                                    showMachineBadge: store.selectedMachine == nil,
                                    store: store
                                )
                            }
                        }
                    }

                    // Show any unattached dev server ports if present
                    let unattached = store.visibleSnapshots.flatMap { snap -> [(MachineConfig, ListeningPort)] in
                        (snap.state?.unattachedPorts ?? []).map { (snap.config, $0) }
                    }
                    if !unattached.isEmpty && store.searchText.isEmpty {
                        SectionLabel(title: "Other Listening Ports", count: unattached.count)
                            .padding(.top, 8)
                        ForEach(unattached, id: \.1.id) { machine, lp in
                            let url = machine.domain.map { "https://\(lp.port).\($0)" } ?? "https://\(lp.port).localhost"
                            HStack(spacing: 8) {
                                Circle().fill(Color.green).frame(width: 6, height: 6)
                                Text(":\(String(lp.port))")
                                    .font(.system(.caption, design: .monospaced).weight(.semibold))
                                Text(machine.name)
                                    .font(.caption2)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Color.primary.opacity(0.08))
                                    .clipShape(Capsule())
                                Button(url.replacingOccurrences(of: "https://", with: "")) {
                                    store.openURL(url)
                                }
                                .buttonStyle(.link)
                                .font(.caption)
                                Spacer()
                                Text("pid \(String(lp.pid))")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Color.primary.opacity(0.03))
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
        }
    }

    private var aliasesContent: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                TextField("alias (e.g. pandemic0)", text: $newAliasName)
                    .textFieldStyle(.roundedBorder)
                    .font(.caption)
                TextField("port", text: $newAliasPort)
                    .textFieldStyle(.roundedBorder)
                    .font(.caption)
                    .frame(width: 68)
                Picker("", selection: $newAliasMachine) {
                    Text("All").tag("all")
                    ForEach(store.config?.machines ?? []) { m in
                        Text(m.name).tag(m.name)
                    }
                }
                .labelsHidden()
                .frame(width: 88)
                Button("Set") {
                    guard let port = Int(newAliasPort.trimmingCharacters(in: .whitespaces)),
                          !newAliasName.trimmingCharacters(in: .whitespaces).isEmpty else { return }
                    let name = newAliasName.trimmingCharacters(in: .whitespaces)
                    let target = newAliasMachine
                    newAliasName = ""
                    newAliasPort = ""
                    Task { await store.setAlias(name: name, port: port, targetMachine: target) }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(newAliasName.trimmingCharacters(in: .whitespaces).isEmpty || Int(newAliasPort) == nil)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(store.visibleSnapshots) { snap in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(snap.isLocal ? "\(snap.config.name) (local)" : snap.config.name)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                if let domain = snap.config.domain {
                                    Text("*.\(domain)")
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                }
                                Spacer()
                                if !snap.reachable {
                                    Text("offline")
                                        .font(.caption2)
                                        .foregroundStyle(.red)
                                }
                            }

                            if let aliases = snap.state?.aliases, !aliases.isEmpty {
                                ForEach(aliases) { alias in
                                    let host = snap.config.domain.map { "https://\(alias.name).\($0)" }
                                        ?? "https://\(alias.name).localhost"
                                    HStack(spacing: 8) {
                                        Text(alias.name)
                                            .font(.system(.caption, design: .monospaced).weight(.medium))
                                        Text("→ :\(String(alias.port))")
                                            .font(.system(.caption, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                        Spacer()
                                        Button {
                                            store.openURL(host)
                                        } label: {
                                            Image(systemName: "arrow.up.right.square")
                                        }
                                        .buttonStyle(.borderless)
                                        .help("Open \(host)")

                                        Button {
                                            store.copyText(host, label: "Copied URL")
                                        } label: {
                                            Image(systemName: "doc.on.doc")
                                        }
                                        .buttonStyle(.borderless)
                                        .help("Copy \(host)")

                                        Button {
                                            Task { await store.removeAlias(name: alias.name, machine: snap.config) }
                                        } label: {
                                            Image(systemName: "trash")
                                                .foregroundStyle(.red.opacity(0.8))
                                        }
                                        .buttonStyle(.borderless)
                                        .help("Remove alias on \(snap.config.name)")
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color.primary.opacity(0.035))
                                    .clipShape(RoundedRectangle(cornerRadius: 6))
                                }
                            } else if snap.reachable {
                                Text("No aliases configured")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
        }
    }

    private var footerBar: some View {
        HStack(spacing: 10) {
            Toggle(
                "Launch at login",
                isOn: Binding(
                    get: { store.launchAtLogin },
                    set: { store.setLaunchAtLogin($0) }
                )
            )
            .toggleStyle(.checkbox)
            .font(.caption)

            if let notice = store.notice {
                Text(notice)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            Spacer()

            Button("Quit") {
                NSApplication.shared.terminate(nil)
            }
            .buttonStyle(.borderless)
            .font(.caption)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
}

private struct MachineChip: View {
    let title: String
    let subtitle: String
    let isSelected: Bool
    let dotColor: Color
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 5) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .regular))
                Text(subtitle)
                    .font(.caption2)
                    .foregroundStyle(isSelected ? .primary : .secondary)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(isSelected ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.05))
            .overlay(
                RoundedRectangle(cornerRadius: 7)
                    .stroke(isSelected ? Color.accentColor.opacity(0.45) : Color.clear, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(.plain)
    }
}

private struct SectionLabel: View {
    let title: String
    let count: Int

    var body: some View {
        HStack(spacing: 5) {
            Text(title.uppercased())
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
            Text("\(count)")
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
        .padding(.horizontal, 2)
    }
}

private struct ProjectCardRow: View {
    let item: ScopedProject
    let showMachineBadge: Bool
    @ObservedObject var store: ManagerStore

    private var project: ProjectState { item.project }

    private var runningWorktrees: [ServerTarget] {
        project.worktrees.filter(\.running)
    }

    private var stoppedWorktrees: [ServerTarget] {
        project.worktrees.filter { !$0.running }
    }

    private var isExpanded: Bool {
        store.expandedWorktrees.contains(item.id)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            TargetRowContent(
                machine: item.machine,
                target: project.asServerTarget,
                showMachineBadge: showMachineBadge,
                store: store
            )

            // Always nest running worktrees directly underneath their parent project.
            if !runningWorktrees.isEmpty || (isExpanded && !stoppedWorktrees.isEmpty) {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(runningWorktrees) { wt in
                        NestedWorktreeRow(machine: item.machine, worktree: wt, store: store)
                    }
                    if isExpanded {
                        ForEach(stoppedWorktrees) { wt in
                            NestedWorktreeRow(machine: item.machine, worktree: wt, store: store)
                        }
                    }
                }
                .padding(.leading, 14)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(Color.primary.opacity(0.12))
                        .frame(width: 1.5)
                        .padding(.leading, 6)
                        .padding(.vertical, 2)
                }
            }

            if !stoppedWorktrees.isEmpty {
                Button {
                    store.toggleWorktreesExpanded(item.id)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text(
                            isExpanded
                                ? "Hide \(stoppedWorktrees.count) stopped worktree\(stoppedWorktrees.count == 1 ? "" : "s")"
                                : "\(stoppedWorktrees.count) more worktree\(stoppedWorktrees.count == 1 ? "" : "s")"
                        )
                        .font(.caption2)
                    }
                    .foregroundStyle(.secondary)
                    .padding(.leading, 14)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            project.hasAnyRunning
                ? Color.green.opacity(0.055)
                : Color.primary.opacity(0.03)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(
                    project.hasAnyRunning ? Color.green.opacity(0.22) : Color.primary.opacity(0.06),
                    lineWidth: 1
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

private struct TargetRowContent: View {
    let machine: MachineConfig
    let target: ServerTarget
    let showMachineBadge: Bool
    @ObservedObject var store: ManagerStore

    private var isBusy: Bool {
        store.busyKeys.contains(store.busyKey(machine: machine, path: target.path))
    }

    private var statusColor: Color {
        if target.running { return .green }
        if target.status == "crashed" { return .red }
        return .secondary.opacity(0.4)
    }

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor)
                .frame(width: 7, height: 7)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(target.name)
                        .font(.system(size: 12.5, weight: .semibold))
                        .lineLimit(1)

                    if showMachineBadge {
                        Text(machine.name)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.primary.opacity(0.08))
                            .clipShape(Capsule())
                    }

                    if !target.ports.isEmpty {
                        Text(":\(target.ports.map(String.init).joined(separator: ","))")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)
                    } else if let port = target.configuredPort {
                        Text(":\(String(port))")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                    }

                    if target.running && !target.managed {
                        Text("ext")
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(.orange)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 0.5)
                            .background(Color.orange.opacity(0.14))
                            .clipShape(Capsule())
                            .help("Started outside MPM; click Restart to manage and capture live logs")
                    }
                }

                if let primaryUrl = target.primaryUrl {
                    HStack(spacing: 4) {
                        Button(primaryUrl.replacingOccurrences(of: "https://", with: "")) {
                            store.openURL(primaryUrl)
                        }
                        .buttonStyle(.link)
                        .font(.system(size: 11))
                        .lineLimit(1)

                        Button {
                            store.copyText(primaryUrl, label: "Copied")
                        } label: {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 9.5))
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("Copy \(primaryUrl)")
                    }
                }
            }

            Spacer(minLength: 4)

            if isBusy {
                ProgressView()
                    .controlSize(.small)
            } else {
                HStack(spacing: 4) {
                    if target.running {
                        ActionIconButton(symbol: "arrow.clockwise", help: "Restart") {
                            Task { await store.performAction("restart", machine: machine, target: target) }
                        }
                        ActionIconButton(symbol: "stop.fill", help: "Stop", tint: .red) {
                            Task { await store.performAction("stop", machine: machine, target: target) }
                        }
                    } else if target.canStart {
                        ActionIconButton(symbol: "play.fill", help: "Start", tint: .green) {
                            Task { await store.performAction("start", machine: machine, target: target) }
                        }
                    }

                    ActionIconButton(symbol: "text.alignleft", help: "Live logs") {
                        LogWindowManager.shared.openLogs(
                            machine: machine,
                            localMachineName: store.localMachineName,
                            target: target,
                            client: store.client
                        ) {
                            await store.refresh()
                        }
                    }
                }
            }
        }
    }
}

private struct NestedWorktreeRow: View {
    let machine: MachineConfig
    let worktree: ServerTarget
    @ObservedObject var store: ManagerStore

    private var isBusy: Bool {
        store.busyKeys.contains(store.busyKey(machine: machine, path: worktree.path))
    }

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 10))
                .foregroundStyle(worktree.running ? .green : .secondary)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 5) {
                    Text(worktree.name)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                    if !worktree.ports.isEmpty {
                        Text(":\(worktree.ports.map(String.init).joined(separator: ","))")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.secondary)
                    } else if let port = worktree.configuredPort {
                        Text(":\(String(port))")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.tertiary)
                    }
                }
                if let url = worktree.primaryUrl {
                    Button(url.replacingOccurrences(of: "https://", with: "")) {
                        store.openURL(url)
                    }
                    .buttonStyle(.link)
                    .font(.system(size: 10.5))
                    .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            if isBusy {
                ProgressView()
                    .controlSize(.small)
            } else {
                HStack(spacing: 3) {
                    if worktree.running {
                        ActionIconButton(symbol: "arrow.clockwise", help: "Restart worktree") {
                            Task { await store.performAction("restart", machine: machine, target: worktree) }
                        }
                        ActionIconButton(symbol: "stop.fill", help: "Stop worktree", tint: .red) {
                            Task { await store.performAction("stop", machine: machine, target: worktree) }
                        }
                    } else if worktree.canStart {
                        ActionIconButton(symbol: "play.fill", help: "Start worktree", tint: .green) {
                            Task { await store.performAction("start", machine: machine, target: worktree) }
                        }
                    }
                    ActionIconButton(symbol: "text.alignleft", help: "Worktree logs") {
                        LogWindowManager.shared.openLogs(
                            machine: machine,
                            localMachineName: store.localMachineName,
                            target: worktree,
                            client: store.client
                        ) {
                            await store.refresh()
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(worktree.running ? Color.green.opacity(0.06) : Color.primary.opacity(0.025))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

private struct ActionIconButton: View {
    let symbol: String
    let help: String
    var tint: Color = .primary
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(tint)
                .frame(width: 22, height: 22)
                .background(Color.primary.opacity(0.06))
                .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(.plain)
        .help(help)
    }
}
