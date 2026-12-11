import AppKit
import SwiftUI

@main
struct MacProjectManagerApp: App {
    @StateObject private var store = ManagerStore()

    var body: some Scene {
        MenuBarExtra {
            PopoverView(store: store)
        } label: {
            Image(systemName: "server.rack")
                .accessibilityLabel("Mac Project Manager")
        }
        .menuBarExtraStyle(.window)
    }
}
