import SwiftUI

@main
struct RainOnGlassApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        // The menu-bar item must not exist while running tests.
        MenuBarExtra(isInserted: .constant(!AppEnvironment.isRunningTests)) {
            MenuPanelView(model: AppModel.shared)
        } label: {
            Image(systemName: AppModel.shared.settings.isEnabled ? "cloud.rain.fill" : "cloud.rain")
                .renderingMode(.template)
        }
        .menuBarExtraStyle(.window)
    }
}
