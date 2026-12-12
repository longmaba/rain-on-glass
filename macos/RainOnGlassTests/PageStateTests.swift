import Testing
import Foundation
@testable import RainOnGlass

struct PageStateTests {
    private func makeState() -> PageState {
        withStore { defaults in
            let settings = WallpaperSettings(schema: testSchema, defaults: defaults)
            return PageState.make(settings: settings, isPrimary: true, suspendReason: nil, background: nil, screenLongSide: 2560)
        }
    }

    @Test func pageURLFormat() {
        let state = makeState()
        let url = state.pageURL(seed: 7)
        #expect(url.scheme == "rainonglass")
        #expect(url.host == "app")
        #expect(url.path == "/index.html")
        let query = url.query ?? ""
        #expect(query.contains("ui=0"))
        #expect(query.contains("seed=7"))
        #expect(query.contains("fps=60"))
        // Default 60 fps + High (divisor 2): the scene behind the glass refreshes at 30 fps,
        // and a 2560-pt screen gets the full budget (ratio 1).
        #expect(query.contains("bgfps=30"))
        // High reuses the bloom between background redraws: drawn on every 2nd frame.
        #expect(query.contains("bloomevery=2"))
        #expect(query.contains("pixelRatio=1"))
        // Bool-safe: lightning must be a plain integer, not 1.0 (RG.parseParam bool handling).
        #expect(query.contains("lightning=1"))
        #expect(!query.contains("lightning=1.0"))
        // Schema default look: rainIntensity at its params.js default.
        #expect(query.contains("rainIntensity=\(testSchema["rainIntensity"]!.def)"))
        // Integral values print without a fraction.
        #expect(query.contains("maxDroplets=16000"))
        #expect(!query.contains("16000.0"))
    }

    @Test func urlAlwaysWritesAudioZero() {
        // main.js only starts URL-requested audio from a user gesture, so the URL must carry audio=0
        // even when the desired state wants sound on; the first apply() then starts it via setParams.
        withStore { defaults in
            let settings = WallpaperSettings(schema: testSchema, defaults: defaults)
            settings.soundEnabled = true
            let state = PageState.make(settings: settings, isPrimary: true, suspendReason: nil, background: nil, screenLongSide: 2560)
            #expect(state.params["audio"] == 1)
            let query = state.pageURL(seed: 7).query ?? ""
            #expect(query.contains("audio=0"))
            #expect(!query.contains("audio=1"))
        }
    }

    @Test func jsonRoundTrips() {
        let state = makeState()
        let json = state.json()
        let data = json.data(using: .utf8)!
        let object = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
        #expect((object["maxFps"] as? NSNumber)?.intValue == 60)
        #expect((object["backgroundFps"] as? NSNumber)?.doubleValue == 30)
        #expect((object["bloomInterval"] as? NSNumber)?.intValue == 2)
        #expect((object["suspended"] as? NSNumber)?.boolValue == false)
        #expect(object["background"] == nil, "background must be omitted when nil")
        #expect((object["params"] as? [String: Any])?["rainIntensity"] as? Double == testSchema["rainIntensity"]!.def)
    }

    @Test func ultraDrawsBloomEveryFrame() {
        withStore { defaults in
            let settings = WallpaperSettings(schema: testSchema, defaults: defaults)
            settings.quality = .ultra
            let state = PageState.make(settings: settings, isPrimary: true, suspendReason: nil,
                                       background: nil, screenLongSide: 2560)
            #expect(state.bloomInterval == 1)
            #expect((state.pageURL(seed: 7).query ?? "").contains("bloomevery=1"))
        }
    }

    @Test func fractionalBackgroundRate() {
        // 30 fps + Low (divisor 4): the background refreshes at 7.5 fps, printed with its fraction.
        withStore { defaults in
            let settings = WallpaperSettings(schema: testSchema, defaults: defaults)
            settings.frameRate = 30
            settings.quality = .low
            let state = PageState.make(settings: settings, isPrimary: true, suspendReason: nil,
                                       background: nil, screenLongSide: 2560)
            #expect(state.backgroundFps == 7.5)
            #expect((state.pageURL(seed: 7).query ?? "").contains("bgfps=7.5"))
        }
    }

    @Test func jsonIncludesBackgroundWhenSet() {
        var state = makeState()
        state.background = PageState.Background(kind: .image, url: "/media/abc")
        let object = try! JSONSerialization.jsonObject(with: state.json().data(using: .utf8)!) as! [String: Any]
        let bg = object["background"] as? [String: Any]
        #expect(bg?["kind"] as? String == "image")
        #expect(bg?["url"] as? String == "/media/abc")
    }

    @Test func makeGivesAudioOnlyToPrimaryUnsuspended() {
        withStore { defaults in
            let settings = WallpaperSettings(schema: testSchema, defaults: defaults)
            settings.soundEnabled = true
            let primary = PageState.make(settings: settings, isPrimary: true, suspendReason: nil, background: nil, screenLongSide: 2560)
            #expect(primary.params["audio"] == 1)
            let secondary = PageState.make(settings: settings, isPrimary: false, suspendReason: nil, background: nil, screenLongSide: 2560)
            #expect(secondary.params["audio"] == 0)
            let suspendedPage = PageState.make(settings: settings, isPrimary: true, suspendReason: .locked, background: nil, screenLongSide: 2560)
            #expect(suspendedPage.params["audio"] == 0)
            #expect(suspendedPage.suspended)
            #expect(primary.maxFps == 60)
        }
    }
}
