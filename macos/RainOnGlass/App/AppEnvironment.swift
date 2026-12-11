import Foundation

enum AppEnvironment {
    /// True when the process is the host of a test bundle.
    static var isRunningTests: Bool {
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil { return true }
        return NSClassFromString("XCTestCase") != nil
    }
}
