import AppKit
import SwiftUI

private func activeURLColor(for colorScheme: ColorScheme) -> Color {
    colorScheme == .dark
        ? Color(red: 0.56, green: 0.86, blue: 1.0)
        : Color(red: 0.0, green: 0.38, blue: 0.78)
}

struct PopoverView: View {
    @ObservedObject var store: ManagerStore
    @State private var newAliasName = ""
    @State private var newAliasPort = ""
    @State private var newAliasSyncAll = true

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
                Text("\(String(store.totalRunningCount)) running")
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
                ForEach(store.snapshots) { snap in
                    let count = store.runningCount(for: snap.config.name)
                    let badge: String? = !snap.reachable
                        ? "offline"
                        : (count > 0 ? "\(String(count)) running" : nil)
                    let tooltip = snap.reachable
                        ? [
                            snap.config.domain.map { "*.\($0)" },
                            snap.latencyMs.map { "\(String($0))ms" },
                        ].compactMap { $0 }.joined(separator: " · ")
                        : (snap.error ?? "Offline")

                    MachineChip(
                        title: snap.isLocal ? "\(snap.config.name) (local)" : snap.config.name,
                        badge: badge,
                        isSelected: store.selectedMachine == snap.config.name,
                        dotColor: !snap.reachable
                            ? .red
                            : (snap.state?.machine.caddyRunning == false ? .orange : .green)
                    ) {
                        store.selectedMachine = snap.config.name
                        store.renameEditor = nil
                    }
                    .help(tooltip)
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
                // Regular VStack avoids LazyVStack view recycling when items move between Running and Projects.
                VStack(alignment: .leading, spacing: 6) {
                    if let snap = store.currentSnapshot, !snap.reachable {
                        VStack(spacing: 6) {
                            Image(systemName: "wifi.slash")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text("\(snap.config.name) is offline")
                                .font(.subheadline.weight(.medium))
                            if let err = snap.error {
                                Text(err)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else {
                        let projects = store.filteredProjects
                        let running = projects.filter { $0.project.hasAnyRunning }
                        let starredStopped = projects.filter {
                            !$0.project.hasAnyRunning && store.isStarred($0.project.name)
                        }
                        let otherStopped = projects.filter {
                            !$0.project.hasAnyRunning && !store.isStarred($0.project.name)
                        }

                        if projects.isEmpty {
                            VStack(spacing: 6) {
                                Text(store.isRefreshing ? "Loading…" : "No matching HTTP projects")
                                    .foregroundStyle(.secondary)
                                    .font(.subheadline)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 40)
                        } else {
                            if !running.isEmpty {
                                SectionLabel(title: "Running", count: running.count)
                                ForEach(running, id: \.id) { item in
                                    ProjectCardRow(item: item, store: store)
                                }
                            }

                            if !starredStopped.isEmpty {
                                SectionLabel(title: "Starred", count: starredStopped.count)
                                    .padding(.top, running.isEmpty ? 0 : 8)
                                ForEach(starredStopped, id: \.id) { item in
                                    ProjectCardRow(item: item, store: store)
                                }
                            }

                            if !otherStopped.isEmpty {
                                SectionLabel(title: "Projects", count: otherStopped.count)
                                    .padding(.top, (running.isEmpty && starredStopped.isEmpty) ? 0 : 8)
                                ForEach(otherStopped, id: \.id) { item in
                                    ProjectCardRow(item: item, store: store)
                                }
                            }
                        }

                        if let snap = store.currentSnapshot,
                           let unattached = snap.state?.unattachedPorts,
                           !unattached.isEmpty,
                           store.searchText.isEmpty {
                            SectionLabel(title: "Other Listening Ports", count: unattached.count)
                                .padding(.top, 8)
                            ForEach(unattached) { lp in
                                UnattachedPortRow(machine: snap.config, portInfo: lp, store: store)
                            }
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
                Toggle("All", isOn: $newAliasSyncAll)
                    .toggleStyle(.checkbox)
                    .font(.caption)
                    .help("Apply to all connected Macs")
                Button("Set") {
                    guard let port = Int(newAliasPort.trimmingCharacters(in: .whitespaces)),
                          !newAliasName.trimmingCharacters(in: .whitespaces).isEmpty else { return }
                    let name = newAliasName.trimmingCharacters(in: .whitespaces)
                    let syncAll = newAliasSyncAll
                    newAliasName = ""
                    newAliasPort = ""
                    Task { await store.setAlias(name: name, port: port, syncAll: syncAll) }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(newAliasName.trimmingCharacters(in: .whitespaces).isEmpty || Int(newAliasPort) == nil)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    if let snap = store.currentSnapshot {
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
                                AliasRow(machine: snap.config, alias: alias, store: store)
                            }
                        } else if snap.reachable {
                            Text("No aliases configured")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                                .padding(.vertical, 12)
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

            if let snap = store.currentSnapshot, snap.reachable {
                HStack(spacing: 4) {
                    Text("Idle stop")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Picker(
                        "",
                        selection: Binding(
                            get: { store.currentAutoStopIdle },
                            set: { value in Task { await store.setAutoStopIdle(value) } }
                        )
                    ) {
                        ForEach(AutoStopIdle.allCases) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .controlSize(.small)
                    .fixedSize()
                }
                .help("Auto-stop idle managed dev servers on \(snap.config.name)")
            }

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
    let badge: String?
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
                if let badge {
                    Text(badge)
                        .font(.caption2)
                        .foregroundStyle(isSelected ? .primary : .secondary)
                }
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
            Text(String(count))
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
        .padding(.horizontal, 2)
    }
}

private struct FocusableTextField: NSViewRepresentable {
    let placeholder: String
    @Binding var text: String
    let focusToken: String
    let onSubmit: () -> Void
    let onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> NSTextField {
        let field = NSTextField()
        field.placeholderString = placeholder
        field.stringValue = text
        field.bezelStyle = .roundedBezel
        field.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        field.usesSingleLineMode = true
        field.lineBreakMode = .byTruncatingTail
        field.focusRingType = .default
        field.delegate = context.coordinator
        return field
    }

    func updateNSView(_ nsView: NSTextField, context: Context) {
        context.coordinator.parent = self
        if nsView.placeholderString != placeholder {
            nsView.placeholderString = placeholder
        }
        if nsView.stringValue != text {
            nsView.stringValue = text
        }
        if context.coordinator.lastFocusedToken != focusToken {
            context.coordinator.focusIfReady(nsView, token: focusToken)
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: FocusableTextField
        var lastFocusedToken: String?

        init(parent: FocusableTextField) {
            self.parent = parent
        }

        func focusIfReady(_ field: NSTextField, token: String, attemptsRemaining: Int = 8) {
            guard lastFocusedToken != token else { return }
            if let window = field.window {
                lastFocusedToken = token
                DispatchQueue.main.async { [weak field, weak window] in
                    guard let field, let window else { return }
                    NSApp.activate(ignoringOtherApps: true)
                    window.makeKey()
                    window.makeFirstResponder(field)
                    field.currentEditor()?.selectAll(nil)
                }
            } else if attemptsRemaining > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.025) { [weak self, weak field] in
                    guard let self, let field else { return }
                    self.focusIfReady(field, token: token, attemptsRemaining: attemptsRemaining - 1)
                }
            }
        }

        func controlTextDidChange(_ obj: Notification) {
            guard let field = obj.object as? NSTextField else { return }
            if parent.text != field.stringValue {
                parent.text = field.stringValue
            }
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
            if commandSelector == #selector(NSResponder.insertNewline(_:)) {
                parent.onSubmit()
                return true
            }
            if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
                parent.onCancel()
                return true
            }
            return false
        }
    }
}

private struct InlineRenameBar: View {
    let machine: MachineConfig
    @ObservedObject var store: ManagerStore

    var body: some View {
        if let editor = store.renameEditor {
            HStack(spacing: 6) {
                FocusableTextField(
                    placeholder: "alias for :\(editor.portText)",
                    text: Binding(
                        get: { store.renameEditor?.newName ?? "" },
                        set: { store.renameEditor?.newName = $0 }
                    ),
                    focusToken: editor.key,
                    onSubmit: {
                        Task { await store.commitRename(machine: machine) }
                    },
                    onCancel: {
                        store.renameEditor = nil
                    }
                )
                .frame(height: 22)

                if editor.allowPortEdit {
                    TextField(
                        "port",
                        text: Binding(
                            get: { store.renameEditor?.portText ?? "" },
                            set: { store.renameEditor?.portText = $0 }
                        )
                    )
                    .textFieldStyle(.roundedBorder)
                    .font(.caption)
                    .frame(width: 62)
                    .onSubmit {
                        Task { await store.commitRename(machine: machine) }
                    }
                }

                Button("Save") {
                    Task { await store.commitRename(machine: machine) }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)

                Button {
                    store.renameEditor = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                }
                .buttonStyle(.borderless)
            }
            .padding(.top, 4)
            .onExitCommand { store.renameEditor = nil }
        }
    }
}

private struct ClickableURLView: View {
    let urlString: String
    let isRunning: Bool
    let fontSize: CGFloat
    let onOpen: () -> Void
    let onCopy: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var isHovering = false

    private var displayHost: String {
        urlString.replacingOccurrences(of: "https://", with: "")
    }

    var body: some View {
        HStack(spacing: 4) {
            if isRunning {
                Button(action: onOpen) {
                    Text(displayHost)
                        .font(.system(size: fontSize, weight: .medium))
                        .foregroundStyle(activeURLColor(for: colorScheme))
                        .underline(isHovering)
                        .lineLimit(1)
                }
                .buttonStyle(.plain)
                .onHover { isHovering = $0 }
                .pointingHandCursor()
            } else {
                Text(displayHost)
                    .font(.system(size: fontSize))
                    .foregroundStyle(Color.primary.opacity(0.65))
                    .lineLimit(1)
                    .help("Server is stopped — click Play to start it")
            }

            Button(action: onCopy) {
                Image(systemName: "doc.on.doc")
                    .font(.system(size: 9.5))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .help("Copy \(urlString)")
        }
    }
}

private extension View {
    func pointingHandCursor() -> some View {
        onHover { inside in
            if inside {
                NSCursor.pointingHand.push()
            } else {
                NSCursor.pop()
            }
        }
    }
}

private struct ProjectCardRow: View {
    let item: ScopedProject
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
                store: store
            )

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
                                ? "Hide \(String(stoppedWorktrees.count)) stopped worktree\(stoppedWorktrees.count == 1 ? "" : "s")"
                                : "\(String(stoppedWorktrees.count)) more worktree\(stoppedWorktrees.count == 1 ? "" : "s")"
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
            project.running
                ? Color.green.opacity(0.06)
                : Color.primary.opacity(0.03)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(
                    project.running
                        ? Color.green.opacity(0.24)
                        : (!runningWorktrees.isEmpty ? Color.green.opacity(0.14) : Color.primary.opacity(0.06)),
                    lineWidth: 1
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

private struct TargetRowContent: View {
    let machine: MachineConfig
    let target: ServerTarget
    @ObservedObject var store: ManagerStore

    private var isBusy: Bool {
        store.busyKeys.contains(store.busyKey(machine: machine, path: target.path))
    }

    private var renameKey: String {
        "project::\(machine.name)::\(target.path)"
    }

    private var statusColor: Color {
        if target.running { return .green }
        if target.status == "crashed" { return .red }
        return .secondary.opacity(0.4)
    }

    private var starred: Bool {
        store.isStarred(target.name)
    }

    private var portLabel: String? {
        if !target.ports.isEmpty {
            return ":\(target.ports.map(String.init).joined(separator: ","))"
        }
        if let port = target.configuredPort {
            return ":\(String(port))"
        }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 7) {
                Button {
                    store.toggleStar(target.name)
                } label: {
                    Image(systemName: starred ? "star.fill" : "star")
                        .font(.system(size: 11))
                        .foregroundStyle(starred ? Color.yellow : Color.secondary.opacity(0.45))
                }
                .buttonStyle(.plain)
                .help(starred ? "Unstar project" : "Star project")

                Circle()
                    .fill(statusColor)
                    .frame(width: 7, height: 7)

                HStack(spacing: 5) {
                    Text(target.name)
                        .font(.system(size: 12.5, weight: .semibold))
                        .lineLimit(1)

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

                Spacer(minLength: 4)

                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    HStack(spacing: 4) {
                        if let port = target.primaryPort {
                            let isConfiguredPrimary = target.configuredPort == nil || port == target.configuredPort
                            let activePortAlias = store.currentSnapshot?.state?.aliases.first(where: {
                                $0.port == port && target.aliases.contains($0.name)
                            })?.name
                            let helpText = isConfiguredPrimary
                                ? "Rename alias for :\(String(port)) across all Macs"
                                : "Alias port :\(String(port))"
                            ActionIconButton(symbol: "tag", help: helpText) {
                                store.beginRename(
                                    key: renameKey,
                                    oldName: isConfiguredPrimary ? (activePortAlias ?? target.aliases.first) : activePortAlias,
                                    port: port,
                                    projectName: isConfiguredPrimary ? target.name : nil,
                                    projectPath: target.path,
                                    allowPortEdit: false,
                                    syncAllMachines: isConfiguredPrimary
                                )
                            }
                        }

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

            if target.primaryUrl != nil || portLabel != nil {
                HStack(spacing: 6) {
                    if let primaryUrl = target.primaryUrl {
                        ClickableURLView(
                            urlString: primaryUrl,
                            isRunning: target.running,
                            fontSize: 11,
                            onOpen: { store.openURL(primaryUrl) },
                            onCopy: { store.copyText(primaryUrl, label: "Copied") }
                        )
                    }
                    Spacer(minLength: 8)
                    if let portLabel {
                        Text(portLabel)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(target.running ? Color.primary.opacity(0.70) : Color.secondary)
                    }
                }
                .padding(.leading, 26)
            }

            if store.renameEditor?.key == renameKey {
                InlineRenameBar(machine: machine, store: store)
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

    private var renameKey: String {
        "worktree::\(machine.name)::\(worktree.path)"
    }

    private var portLabel: String? {
        if !worktree.ports.isEmpty {
            return ":\(worktree.ports.map(String.init).joined(separator: ","))"
        }
        if let port = worktree.configuredPort {
            return ":\(String(port))"
        }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10))
                    .foregroundStyle(worktree.running ? .green : .secondary)

                Text(worktree.name)
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)

                Spacer(minLength: 4)

                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    HStack(spacing: 3) {
                        if let port = worktree.primaryPort {
                            let activePortAlias = store.currentSnapshot?.state?.aliases.first(where: {
                                $0.port == port && worktree.aliases.contains($0.name)
                            })?.name
                            ActionIconButton(symbol: "tag", help: "Alias port :\(String(port))") {
                                store.beginRename(
                                    key: renameKey,
                                    oldName: activePortAlias,
                                    port: port,
                                    projectName: nil,
                                    projectPath: worktree.path,
                                    allowPortEdit: false,
                                    syncAllMachines: false
                                )
                            }
                        }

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

            if worktree.primaryUrl != nil || portLabel != nil {
                HStack(spacing: 6) {
                    if let url = worktree.primaryUrl {
                        ClickableURLView(
                            urlString: url,
                            isRunning: worktree.running,
                            fontSize: 10.5,
                            onOpen: { store.openURL(url) },
                            onCopy: { store.copyText(url, label: "Copied") }
                        )
                    }
                    Spacer(minLength: 8)
                    if let portLabel {
                        Text(portLabel)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(worktree.running ? Color.primary.opacity(0.70) : Color.secondary)
                    }
                }
                .padding(.leading, 16)
            }

            if store.renameEditor?.key == renameKey {
                InlineRenameBar(machine: machine, store: store)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(worktree.running ? Color.green.opacity(0.09) : Color.primary.opacity(0.025))
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .stroke(worktree.running ? Color.green.opacity(0.28) : Color.clear, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

private struct UnattachedPortRow: View {
    let machine: MachineConfig
    let portInfo: ListeningPort
    @ObservedObject var store: ManagerStore
    @Environment(\.colorScheme) private var colorScheme

    private var renameKey: String {
        "port::\(machine.name)::\(portInfo.port)"
    }

    private var resolvedURL: String {
        if let url = portInfo.url { return url }
        return machine.domain.map { "https://\(String(portInfo.port)).\($0)" }
            ?? "https://\(String(portInfo.port)).localhost"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Circle().fill(Color.green).frame(width: 6, height: 6)
                Button {
                    store.openURL(resolvedURL)
                } label: {
                    Text(resolvedURL.replacingOccurrences(of: "https://", with: ""))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(activeURLColor(for: colorScheme))
                }
                .buttonStyle(.plain)
                Spacer()
                Text(":\(String(portInfo.port))")
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.secondary)
                ActionIconButton(symbol: "tag", help: "Alias port :\(String(portInfo.port))") {
                    store.beginRename(
                        key: renameKey,
                        oldName: portInfo.aliases?.first,
                        port: portInfo.port,
                        projectName: nil,
                        allowPortEdit: false,
                        syncAllMachines: false
                    )
                }
            }
            if store.renameEditor?.key == renameKey {
                InlineRenameBar(machine: machine, store: store)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Color.green.opacity(0.05))
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .stroke(Color.green.opacity(0.18), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

private struct AliasRow: View {
    let machine: MachineConfig
    let alias: AliasEntry
    @ObservedObject var store: ManagerStore

    private var renameKey: String {
        "alias::\(machine.name)::\(alias.name)"
    }

    private var host: String {
        machine.domain.map { "https://\(alias.name).\($0)" } ?? "https://\(alias.name).localhost"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(alias.name)
                    .font(.system(.caption, design: .monospaced).weight(.medium))
                Text("→ :\(String(alias.port))")
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    let matchedProject = store.currentSnapshot?.state?.projects.first {
                        $0.aliases.contains(alias.name)
                    }
                    store.beginRename(
                        key: renameKey,
                        oldName: alias.name,
                        port: alias.port,
                        projectName: alias.projectName ?? matchedProject?.name,
                        projectPath: alias.projectPath ?? matchedProject?.path,
                        allowPortEdit: true,
                        syncAllMachines: true
                    )
                } label: {
                    Image(systemName: "pencil")
                }
                .buttonStyle(.borderless)
                .help("Rename alias across all Macs")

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
                    Task { await store.removeAlias(name: alias.name, machine: machine) }
                } label: {
                    Image(systemName: "trash")
                        .foregroundStyle(.red.opacity(0.8))
                }
                .buttonStyle(.borderless)
                .help("Remove alias on \(machine.name)")
            }

            if store.renameEditor?.key == renameKey {
                InlineRenameBar(machine: machine, store: store)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(Color.primary.opacity(0.035))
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
