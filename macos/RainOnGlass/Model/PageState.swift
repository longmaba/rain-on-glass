import Foundation

/// The complete desired state of one wallpaper page, sent to the bridge as JSON and baked into the
/// initial page URL (main.js pre-warms the simulation with the URL parameters before the first frame).
struct PageState: Equatable, Encodable {
    struct Background: Equatable, Encodable {
        enum Kind: String, Encodable {
            case image, video
        }
        let kind: Kind
        let url: String
    }

    var params: [String: Double]
    var maxFps: Int
    var backgroundFps: Double
    var bloomInterval: Int
    var suspended: Bool
    var background: Background?

    /// JSON with sorted keys; `background` omitted entirely when nil.
    func json() -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(self), let string = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return string
    }

    /// Locale-independent, bool-safe number formatting: integral values print without a fraction (1, 0,
    /// 16000 — RG.parseParam reads "1.0" for a bool as false), everything else via Swift's interpolation.
    static func format(_ value: Double) -> String {
        if value == value.rounded() && abs(value) < 1e15 {
            return String(format: "%.0f", value)
        }
        return "\(value)"
    }

    func pageURL(seed: Int) -> URL {
        var parts = ["ui=0", "seed=\(seed)", "fps=\(maxFps)", "bgfps=\(Self.format(backgroundFps))", "bloomevery=\(bloomInterval)"]
        for key in params.keys.sorted() {
            if let value = params[key] {
                // audio is always written as 0: main.js only starts URL-requested audio from a user
                // gesture, so sound must come up through the first apply()'s setParams instead.
                if key == "audio" {
                    parts.append("audio=0")
                    continue
                }
                parts.append("\(key)=\(Self.format(value))")
            }
        }
        let query = parts.joined(separator: "&")
        return URL(string: "\(WebAssetServer.scheme)://app/index.html?\(query)")!
    }

    static func make(settings: WallpaperSettings, isPrimary: Bool, suspendReason: SuspendReason?,
                     background: Background?, screenLongSide: Double) -> PageState {
        let audioOn = settings.soundEnabled && isPrimary && suspendReason == nil
        return PageState(
            params: settings.pageParams(audioOn: audioOn,
                                        pixelRatio: settings.quality.pixelRatio(forLongSidePoints: screenLongSide)),
            maxFps: settings.frameRate,
            backgroundFps: Double(settings.frameRate) / Double(settings.quality.backgroundDivisor),
            bloomInterval: settings.quality.bloomInterval,
            suspended: suspendReason != nil,
            background: background
        )
    }
}
