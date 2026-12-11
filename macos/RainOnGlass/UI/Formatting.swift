import SwiftUI

extension String {
    /// Title-style capitalization for control labels: minor words stay lowercase unless first;
    /// hyphenated parts are capitalized individually.
    var titleCased: String {
        let minor: Set<String> = ["a", "an", "and", "as", "at", "but", "by", "for",
                                  "in", "of", "on", "or", "the", "to", "via", "vs"]
        return split(separator: " ", omittingEmptySubsequences: false).enumerated().map { index, word in
            let lower = word.lowercased()
            if index > 0 && minor.contains(lower) { return lower }
            return word.split(separator: "-", omittingEmptySubsequences: false)
                .map { part in
                    guard let first = part.first else { return "" }
                    return first.uppercased() + part.dropFirst()
                }
                .joined(separator: "-")
        }.joined(separator: " ")
    }
}

enum ParamFormat {
    static func string(_ value: Double, step: Double) -> String {
        let digits = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3
        return value.formatted(.number.precision(.fractionLength(digits)))
    }
}

enum PresetSymbol {
    static func name(for preset: String) -> String {
        switch preset {
        case "Night drizzle": return "cloud.drizzle.fill"
        case "Downpour": return "cloud.heavyrain.fill"
        case "After the storm": return "cloud.moon.fill"
        case "Fogged window": return "cloud.fog.fill"
        case "Windy squall": return "wind"
        default: return "cloud.rain.fill"
        }
    }
}

enum StatusText {
    static func string(for status: WallpaperController.Status) -> String {
        switch status {
        case .off: return "Off"
        case .starting: return "Starting…"
        case .running(let displays): return displays == 1 ? "On" : "On · \(displays) Displays"
        case .paused(.battery): return "Paused on Battery Power"
        case .paused(.lowPowerMode): return "Paused in Low Power Mode"
        case .paused: return "Paused"
        case .failed: return "Couldn’t Start"
        }
    }
}
