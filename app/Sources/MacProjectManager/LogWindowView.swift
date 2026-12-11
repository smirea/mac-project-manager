import AppKit
import SwiftUI

private let ansiRegex = try? NSRegularExpression(pattern: "\\u{001B}\\[[0-9;]*[A-Za-z]", options: [])

private func stripANSI(_ input: String) -> String {
    guard let ansiRegex else { return input }
    let range = NSRange(input.startIndex..<input.endIndex, in: input)
    return ansiRegex.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: "")
}

@MainActor
final class LogStreamViewModel: ObservableObject {
    @Published var lines: [LogLine] = []
    @Published var isConnected = false
    @Published var errorMessage: String?
    @Published var filterText = ""
    @Published var autoScroll = true
    @Published var isBusy = false

    let machine: MachineConfig
    let localMachineName: String
    let target: ServerTarget
    let client: MPMClient
    private let onActionCompleted: @MainActor () async -> Void
    private var streamTask: Task<Void, Never>?

    init(
        machine: MachineConfig,
        localMachineName: String,
        target: ServerTarget,
        client: MPMClient,
        onActionCompleted: @escaping @MainActor () async -> Void
    ) {
        self.machine = machine
        self.localMachineName = localMachineName
        self.target = target
        self.client = client
        self.onActionCompleted = onActionCompleted
    }

    var filteredLines: [LogLine] {
        let q = filterText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return lines }
        return lines.filter { stripANSI($0.text).lowercased().contains(q) }
    }

    func startStreaming() {
        streamTask?.cancel()
        errorMessage = nil
        streamTask = Task { [weak self] in
            guard let self else { return }
            do {
                let stream = try await self.client.streamLogs(
                    machine: self.machine,
                    localMachineName: self.localMachineName,
                    path: self.target.path,
                    lines: 400
                )
                self.isConnected = true
                for try await line in stream {
                    if Task.isCancelled { break }
                    self.lines.append(line)
                    if self.lines.count > 2500 {
                        self.lines.removeFirst(self.lines.count - 2000)
                    }
                }
                self.isConnected = false
            } catch {
                self.isConnected = false
                if !Task.isCancelled {
                    self.errorMessage = error.localizedDescription
                }
            }
        }
    }

    func stopStreaming() {
        streamTask?.cancel()
        streamTask = nil
        isConnected = false
    }

    func clear() {
        lines.removeAll()
    }

    func copyAll() {
        let text = filteredLines.map { line in
            let ts = line.timestamp.count >= 19 ? String(line.timestamp.dropFirst(11).prefix(8)) : ""
            return "[\(ts)] \(stripANSI(line.text))"
        }.joined(separator: "\n")
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func triggerAction(_ action: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await client.postProjectAction(
                machine: machine,
                localMachineName: localMachineName,
                action: action,
                path: target.path
            )
            await onActionCompleted()
            if !isConnected {
                startStreaming()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct LogWindowView: View {
    @ObservedObject var viewModel: LogStreamViewModel
    @Environment(\.colorScheme) private var colorScheme

    private var linkColor: Color {
        colorScheme == .dark
            ? Color(red: 0.56, green: 0.86, blue: 1.0)
            : Color(red: 0.0, green: 0.38, blue: 0.78)
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider()
            if let err = viewModel.errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(err)
                        .font(.caption)
                        .lineLimit(2)
                    Spacer()
                    Button("Reconnect") { viewModel.startStreaming() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.1))
                Divider()
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        if viewModel.filteredLines.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(viewModel.target.running && !viewModel.target.managed
                                    ? "This server was started outside MPM (no stdout pipe attached)."
                                    : "Waiting for log output…")
                                    .foregroundStyle(.secondary)
                                if viewModel.target.running && !viewModel.target.managed {
                                    Button("Restart under MPM to capture live logs") {
                                        Task { await viewModel.triggerAction("restart") }
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                }
                            }
                            .padding(16)
                        } else {
                            ForEach(viewModel.filteredLines) { line in
                                LogLineRow(line: line)
                                    .id(line.seq)
                            }
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Color(nsColor: .textBackgroundColor))
                .onChange(of: viewModel.lines.last?.seq) { lastSeq in
                    guard viewModel.autoScroll, let lastSeq else { return }
                    proxy.scrollTo(lastSeq, anchor: .bottom)
                }
            }
        }
        .frame(minWidth: 680, minHeight: 420)
        .onAppear { viewModel.startStreaming() }
        .onDisappear { viewModel.stopStreaming() }
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(viewModel.isConnected ? Color.green : Color.secondary.opacity(0.5))
                .frame(width: 8, height: 8)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(viewModel.target.name)
                        .font(.headline)
                    Text(viewModel.machine.name)
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Color.accentColor.opacity(0.15))
                        .clipShape(Capsule())
                    if let url = viewModel.target.primaryUrl {
                        Button {
                            if let parsed = URL(string: url) {
                                NSWorkspace.shared.open(parsed)
                            }
                        } label: {
                            Text(url.replacingOccurrences(of: "https://", with: ""))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(linkColor)
                        }
                        .buttonStyle(.plain)
                    }
                }
                Text(viewModel.target.path)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer()

            TextField("Filter logs…", text: $viewModel.filterText)
                .textFieldStyle(.roundedBorder)
                .frame(width: 150)

            Toggle("Auto-scroll", isOn: $viewModel.autoScroll)
                .toggleStyle(.checkbox)
                .font(.caption)

            Button {
                Task { await viewModel.triggerAction("restart") }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .help("Restart server")
            .disabled(viewModel.isBusy)

            Button {
                Task { await viewModel.triggerAction("stop") }
            } label: {
                Image(systemName: "stop.fill")
            }
            .help("Stop server")
            .disabled(viewModel.isBusy)

            Button {
                viewModel.copyAll()
            } label: {
                Image(systemName: "doc.on.doc")
            }
            .help("Copy visible logs")

            Button {
                viewModel.clear()
            } label: {
                Image(systemName: "trash")
            }
            .help("Clear view")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
}

private struct LogLineRow: View {
    let line: LogLine

    private var timeString: String {
        line.timestamp.count >= 19 ? String(line.timestamp.dropFirst(11).prefix(8)) : ""
    }

    private var textColor: Color {
        switch line.stream {
        case "stderr": return .red
        case "system": return .accentColor
        default: return .primary
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(timeString)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.tertiary)
                .frame(width: 58, alignment: .leading)
            Text(stripANSI(line.text))
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(textColor)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

@MainActor
final class LogWindowManager: NSObject, NSWindowDelegate {
    static let shared = LogWindowManager()

    private var windows: [LogTargetKey: (NSWindow, LogStreamViewModel)] = [:]

    func openLogs(
        machine: MachineConfig,
        localMachineName: String,
        target: ServerTarget,
        client: MPMClient,
        onActionCompleted: @escaping @MainActor () async -> Void
    ) {
        let key = LogTargetKey(machineName: machine.name, path: target.path)
        if let (existingWindow, existingVM) = windows[key] {
            existingWindow.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            if !existingVM.isConnected {
                existingVM.startStreaming()
            }
            return
        }

        let vm = LogStreamViewModel(
            machine: machine,
            localMachineName: localMachineName,
            target: target,
            client: client,
            onActionCompleted: onActionCompleted
        )
        let hosting = NSHostingController(rootView: LogWindowView(viewModel: vm))
        let window = NSWindow(contentViewController: hosting)
        window.title = "Logs — \(target.name) (\(machine.name))"
        window.setContentSize(NSSize(width: 820, height: 500))
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        windows[key] = (window, vm)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowWillClose(_ notification: Notification) {
        guard let closed = notification.object as? NSWindow else { return }
        if let match = windows.first(where: { $0.value.0 === closed }) {
            match.value.1.stopStreaming()
            windows.removeValue(forKey: match.key)
        }
    }
}
