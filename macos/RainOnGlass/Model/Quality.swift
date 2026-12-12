import Foundation

enum Quality: String, Codable, CaseIterable {
    case low, medium, high, ultra

    /// Target long side of the render canvas in pixels. The renderer caps the canvas at 2560 px on its
    /// long side, so a fixed pixel ratio made every preset render the same 2560x1440 on a large Retina
    /// display; a pixel budget keeps the presets distinct everywhere.
    var renderWidth: Double {
        switch self {
        case .low: return 1280
        case .medium: return 1920
        case .high: return 2560
        case .ultra: return 2560
        }
    }

    var bokehSamples: Double {
        switch self {
        case .low: return 48
        case .medium: return 64
        case .high: return 96
        case .ultra: return 128
        }
    }

    var waterResolution: Double { 1.0 }

    /// The scene behind the glass is redrawn on every Nth frame (passes 1-3: city, bokeh, fog blur).
    var backgroundDivisor: Int {
        switch self {
        case .low: return 4
        case .medium: return 3
        case .high: return 2
        case .ultra: return 1
        }
    }

    /// Between two background redraws the bloom is redrawn on every Nth frame and reused in between.
    var bloomInterval: Int {
        switch self {
        case .low, .medium, .high: return 2
        case .ultra: return 1
        }
    }

    /// Pixel ratio that makes the canvas's long side land on the render budget for a screen whose long
    /// side is `points` points, clamped to 0.5...2.0 and rounded to 2 decimals.
    func pixelRatio(forLongSidePoints points: Double) -> Double {
        let raw = min(2.0, max(0.5, renderWidth / points))
        return (raw * 100).rounded() / 100
    }
}

enum DisplayMode: String, Codable, CaseIterable {
    case all, mainOnly
}

enum BackgroundSource: String, Codable, CaseIterable {
    case city, desktopPicture, custom
}

let allowedFrameRates = [15, 24, 30, 60]
