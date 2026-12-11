import AppKit
import Foundation
import Observation
import IOKit.ps
import CoreGraphics

/// Tracks the system conditions the suspension policy feeds on: display sleep, session activity,
/// screen lock, screen saver, power source and low power mode.
@Observable final class PowerMonitor {
    private(set) var conditions = SystemConditions()
    var onChange: (() -> Void)?

    private var observers: [NSObjectProtocol] = []
    private var distributedObservers: [NSObjectProtocol] = []
    private var powerSourceRunLoop: CFRunLoopSource?
    private var started = false

    func start() {
        guard !started else { return }
        started = true
        let nc = NSWorkspace.shared.notificationCenter
        let watch: [(Notification.Name, WritableKeyPath<SystemConditions, Bool>, Bool)] = [
            (NSWorkspace.screensDidSleepNotification, \.screensAsleep, true),
            (NSWorkspace.screensDidWakeNotification, \.screensAsleep, false),
            (NSWorkspace.sessionDidResignActiveNotification, \.sessionInactive, true),
            (NSWorkspace.sessionDidBecomeActiveNotification, \.sessionInactive, false),
        ]
        for (name, keyPath, value) in watch {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.update { $0[keyPath: keyPath] = value }
            })
        }
        let dnc = DistributedNotificationCenter.default()
        let dwatch: [(String, WritableKeyPath<SystemConditions, Bool>, Bool)] = [
            ("com.apple.screenIsLocked", \.screenLocked, true),
            ("com.apple.screenIsUnlocked", \.screenLocked, false),
            ("com.apple.screensaver.didstart", \.screenSaverRunning, true),
            ("com.apple.screensaver.didstop", \.screenSaverRunning, false),
        ]
        for (name, keyPath, value) in dwatch {
            distributedObservers.append(dnc.addObserver(forName: NSNotification.Name(name), object: nil, queue: .main) { [weak self] _ in
                self?.update { $0[keyPath: keyPath] = value }
            })
        }

        // Power source: IOKit power source notifications.
        let context = Unmanaged.passUnretained(self).toOpaque()
        if let source = IOPSNotificationCreateRunLoopSource({ context in
            guard let context else { return }
            let monitor = Unmanaged<PowerMonitor>.fromOpaque(context).takeUnretainedValue()
            DispatchQueue.main.async {
                monitor.refreshPowerState()
            }
        }, context)?.takeRetainedValue() {
            powerSourceRunLoop = source
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .defaultMode)
        }
        refreshPowerState()

        observers.append(NotificationCenter.default.addObserver(forName: .NSProcessInfoPowerStateDidChange,
                                                                object: nil, queue: .main) { [weak self] _ in
            self?.refreshPowerState()
        })

        // Seed the states no notification will repeat: the lock screen and the display sleep may have
        // started long before the app launched.
        update {
            if let session = CGSessionCopyCurrentDictionary() as? [String: Any],
               let locked = session["CGSSessionScreenIsLocked"] as? Int {
                $0.screenLocked = locked != 0
            }
            $0.screensAsleep = CGDisplayIsAsleep(CGMainDisplayID()) != 0
        }
    }

    func stop() {
        guard started else { return }
        started = false
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        for observer in distributedObservers { DistributedNotificationCenter.default().removeObserver(observer) }
        distributedObservers.removeAll()
        if let powerSourceRunLoop {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), powerSourceRunLoop, .defaultMode)
            self.powerSourceRunLoop = nil
        }
    }

    private func refreshPowerState() {
        var battery = false
        if let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue() {
            let type = IOPSGetProvidingPowerSourceType(info).takeUnretainedValue() as String
            battery = type == kIOPMBatteryPowerKey
        }
        let lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        update {
            $0.onBattery = battery
            $0.lowPowerMode = lowPower
        }
    }

    private func update(_ mutate: (inout SystemConditions) -> Void) {
        var next = conditions
        mutate(&next)
        guard next != conditions else { return }
        conditions = next
        onChange?()
    }
}
