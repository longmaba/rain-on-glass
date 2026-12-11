import Foundation

enum Quality: String, Codable, CaseIterable {
    case low, medium, high, ultra

    var pixelRatio: Double {
        switch self {
        case .low: return 0.75
        case .medium: return 1.0
        case .high: return 1.5
        case .ultra: return 2.0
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

    var waterResolution: Double {
        switch self {
        case .low: return 0.75
        case .medium, .high, .ultra: return 1.0
        }
    }
}

enum DisplayMode: String, Codable, CaseIterable {
    case all, mainOnly
}

enum BackgroundSource: String, Codable, CaseIterable {
    case city, desktopPicture, custom
}

let allowedFrameRates = [15, 24, 30, 60]
