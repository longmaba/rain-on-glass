import Foundation

struct SystemConditions: Equatable {
    var screensAsleep = false
    var sessionInactive = false
    var screenLocked = false
    var screenSaverRunning = false
    var onBattery = false
    var lowPowerMode = false
}

enum SuspendReason: Equatable {
    case displayAsleep, locked, lowPowerMode, battery
}

enum SuspensionPolicy {
    /// Priority: displayAsleep > locked (session inactive, locked or screen saver) > low power mode
    /// (if enabled) > battery (if enabled).
    static func reason(_ c: SystemConditions, pauseOnBattery: Bool, pauseInLowPowerMode: Bool) -> SuspendReason? {
        if c.screensAsleep { return .displayAsleep }
        if c.sessionInactive || c.screenLocked || c.screenSaverRunning { return .locked }
        if c.lowPowerMode && pauseInLowPowerMode { return .lowPowerMode }
        if c.onBattery && pauseOnBattery { return .battery }
        return nil
    }
}
