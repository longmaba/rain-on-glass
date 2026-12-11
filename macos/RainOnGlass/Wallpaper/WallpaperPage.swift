import Foundation
import WebKit
import os

/// Stats decoded from JSON.stringify(RAIN.stats()).
struct RendererStats {
    let fps: Double
    let width: Int
    let height: Int
    let gpuMs: Double?
    let drops: Int
    let droplets: Int
    let suspended: Bool
    let maxFps: Int
}

/// Owns one WKWebView and the bridge conversation: load, apply, phase tracking, crash recovery.
final class WallpaperPage: NSObject {
    enum Phase: Equatable {
        case loading, ready, failed(String)
    }

    let webView: WKWebView
    private(set) var phase: Phase = .loading {
        didSet {
            guard phase != oldValue else { return }
            onPhaseChange?(phase)
        }
    }
    var onPhaseChange: ((Phase) -> Void)?
    var onBackgroundResult: ((_ url: String?, _ ok: Bool, _ message: String?) -> Void)?

    private let assetServer: WebAssetServer
    private var desiredState: PageState?
    private var loadTimeoutTask: Task<Void, Never>?
    private var crashTimes: [Date] = []
    private var invalidated = false
    private let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "com.longmaba.RainOnGlass",
                                category: "page")

    /// Weak proxy: the user content controller retains its message handlers; this breaks the cycle.
    private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
        weak var target: (any WKScriptMessageHandler)?
        init(target: any WKScriptMessageHandler) { self.target = target }
        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage) {
            target?.userContentController(userContentController, didReceive: message)
        }
    }

    init(assetServer: WebAssetServer) {
        self.assetServer = assetServer
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.suppressesIncrementalRendering = true
        config.preferences.isElementFullscreenEnabled = false
        if let bridgeURL = Bundle.main.url(forResource: "bridge", withExtension: "js"),
           let source = try? String(contentsOf: bridgeURL, encoding: .utf8) {
            let script = WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
            config.userContentController.addUserScript(script)
        }
        config.setURLSchemeHandler(assetServer, forURLScheme: WebAssetServer.scheme)
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        config.userContentController.add(WeakScriptMessageHandler(target: self), name: "rain")
        webView.navigationDelegate = self
        webView.underPageBackgroundColor = .black
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = false
        #if DEBUG
        webView.isInspectable = true
        #endif
    }

    /// Load the page with a fresh random seed; `state` becomes the desired state.
    func load(_ state: PageState) {
        desiredState = state
        phase = .loading
        let seed = Int.random(in: 1...99_999)
        let url = state.pageURL(seed: seed)
        webView.load(URLRequest(url: url))
        loadTimeoutTask?.cancel()
        loadTimeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(45))
            guard let self, !Task.isCancelled else { return }
            if self.phase == .loading {
                self.phase = .failed("The renderer did not come up within 45 seconds")
            }
        }
    }

    /// Update the desired state; sent to the page now if ready, otherwise right after 'ready'.
    func apply(_ state: PageState) {
        let changed = state != desiredState
        desiredState = state
        guard changed, phase == .ready else { return }
        sendApply(state)
    }

    private func sendApply(_ state: PageState) {
        let js = "window.RainWallpaper && window.RainWallpaper.apply(\(state.json()))"
        webView.evaluateJavaScript(js) { [weak self] _, error in
            if let error { self?.logger.error("apply failed: \(error.localizedDescription)") }
        }
    }

    @discardableResult
    func evaluate(_ js: String) async throws -> Any? {
        try await webView.evaluateJavaScript(js)
    }

    func stats() async -> RendererStats? {
        guard let result = try? await evaluate("JSON.stringify(RAIN.stats())") as? String,
              let data = result.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let renderer = json["renderer"] as? [String: Any]
        let sim = json["sim"] as? [String: Any]
        return RendererStats(
            fps: (json["fps"] as? NSNumber)?.doubleValue ?? 0,
            width: (renderer?["width"] as? NSNumber)?.intValue ?? 0,
            height: (renderer?["height"] as? NSNumber)?.intValue ?? 0,
            gpuMs: (renderer?["gpuMs"] as? NSNumber)?.doubleValue,
            drops: (sim?["drops"] as? NSNumber)?.intValue ?? 0,
            droplets: (sim?["droplets"] as? NSNumber)?.intValue ?? 0,
            suspended: (json["suspended"] as? NSNumber)?.boolValue ?? false,
            maxFps: (json["maxFps"] as? NSNumber)?.intValue ?? 0
        )
    }

    func snapshotJPEG() async -> Data? {
        guard let dataURL = try? await evaluate("window.RainWallpaper.snapshot()") as? String,
              let comma = dataURL.firstIndex(of: ",") else { return nil }
        return Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...]))
    }

    func flashLightning() {
        webView.evaluateJavaScript("window.RAIN && window.RAIN.flash()") { _, _ in }
    }

    /// Stop loading and remove the message handler; call before release.
    func invalidate() {
        guard !invalidated else { return }
        invalidated = true
        loadTimeoutTask?.cancel()
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "rain")
    }
}

extension WallpaperPage: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == "rain", let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }
        switch type {
        case "ready":
            loadTimeoutTask?.cancel()
            if phase != .ready {
                phase = .ready
            }
            if let state = desiredState {
                sendApply(state)
            }
        case "error":
            let text = body["message"] as? String ?? "unknown renderer error"
            phase = .failed(text)
        case "background":
            let ok = (body["ok"] as? NSNumber)?.boolValue ?? false
            onBackgroundResult?(body["url"] as? String, ok, body["message"] as? String)
        case "log":
            let level = body["level"] as? String ?? "info"
            let text = body["message"] as? String ?? ""
            if level == "error" { logger.error("\(text, privacy: .public)") } else { logger.warning("\(text, privacy: .public)") }
        default:
            break
        }
    }
}

extension WallpaperPage: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard navigationAction.targetFrame?.isMainFrame == true, let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if url.scheme == WebAssetServer.scheme && url.host == "app" {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: any Error) {
        // A cancelled load is just a superseding load(), not a failure.
        if (error as NSError).code == NSURLErrorCancelled { return }
        phase = .failed(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        phase = .failed(error.localizedDescription)
    }

    /// The web content process died: reload automatically, at most 3 times per 60 s.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let now = Date()
        crashTimes = crashTimes.filter { now.timeIntervalSince($0) < 60 }
        crashTimes.append(now)
        if crashTimes.count > 3 {
            phase = .failed("The renderer keeps crashing")
            return
        }
        if let state = desiredState {
            load(state)
        }
    }
}
