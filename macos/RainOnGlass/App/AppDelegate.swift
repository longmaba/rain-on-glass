import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        guard !AppEnvironment.isRunningTests else { return }
        AppModel.shared.power.start()
        AppModel.shared.controller.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        guard !AppEnvironment.isRunningTests else { return }
        AppModel.shared.settings.flush()
        AppModel.shared.controller.stop()
    }
}
