import Testing
import Foundation
@testable import RainOnGlass

struct SuspensionPolicyTests {
    private func check(_ c: SystemConditions, battery: Bool = false, lowPower: Bool = true) -> SuspendReason? {
        SuspensionPolicy.reason(c, pauseOnBattery: battery, pauseInLowPowerMode: lowPower)
    }

    @Test func nothingSuspendsWhenClear() {
        #expect(check(SystemConditions()) == nil)
    }

    @Test func displayAsleepWins() {
        var c = SystemConditions()
        c.screensAsleep = true
        c.screenLocked = true
        c.lowPowerMode = true
        c.onBattery = true
        #expect(check(c, battery: true) == .displayAsleep)
    }

    @Test func lockedBeatsPowerReasons() {
        var c = SystemConditions()
        c.screenLocked = true
        c.lowPowerMode = true
        c.onBattery = true
        #expect(check(c, battery: true) == .locked)
    }

    @Test func sessionInactiveAndScreenSaverAreLocked() {
        var c = SystemConditions()
        c.sessionInactive = true
        #expect(check(c) == .locked)
        c = SystemConditions()
        c.screenSaverRunning = true
        #expect(check(c) == .locked)
    }

    @Test func lowPowerBeatsBattery() {
        var c = SystemConditions()
        c.lowPowerMode = true
        c.onBattery = true
        #expect(check(c, battery: true) == .lowPowerMode)
    }

    @Test func batteryAlone() {
        var c = SystemConditions()
        c.onBattery = true
        #expect(check(c, battery: true) == .battery)
        #expect(check(c, battery: false) == nil)
    }

    @Test func lowPowerGate() {
        var c = SystemConditions()
        c.lowPowerMode = true
        #expect(check(c, lowPower: true) == .lowPowerMode)
        #expect(check(c, lowPower: false) == nil)
    }
}
