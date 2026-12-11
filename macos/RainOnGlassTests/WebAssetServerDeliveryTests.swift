import Testing
import Foundation
import WebKit
@testable import RainOnGlass

/// Delivery-level tests through the WKURLSchemeHandler interface with a fake task that records every
/// callback and flags violations (anything arriving after stop()/didFinish).
@Suite(.serialized)
struct WebAssetServerDeliveryTests {

    final class FakeSchemeTask: NSObject, WKURLSchemeTask {
        let request: URLRequest
        var response: HTTPURLResponse?
        var receivedData = Data()
        var finishCount = 0
        var violation: String?

        var onFirstData: (() -> Void)?
        private var stopped = false
        private var finished = false
        private var dataCallbackFired = false

        init(url: URL, rangeHeader: String? = nil) {
            var request = URLRequest(url: url)
            if let rangeHeader {
                request.setValue(rangeHeader, forHTTPHeaderField: "Range")
            }
            self.request = request
        }

        func stop() { stopped = true }

        private func check(_ what: String) {
            if stopped && violation == nil { violation = "\(what) arrived after stop()" }
            if finished && violation == nil { violation = "\(what) arrived after didFinish()" }
        }

        func didReceive(_ response: URLResponse) {
            check("didReceive(response)")
            self.response = response as? HTTPURLResponse
        }

        func didReceive(_ data: Data) {
            check("didReceive(data)")
            receivedData.append(data)
            if !dataCallbackFired {
                dataCallbackFired = true
                onFirstData?()
            }
        }

        func didFinish() {
            check("didFinish")
            finished = true
            finishCount += 1
        }

        func didFailWithError(_ error: any Error) {
            check("didFailWithError")
        }
    }

    /// A throwaway web view so the handler methods match their real calling convention.
    private func startOnMain(_ server: WebAssetServer, _ task: FakeSchemeTask, webView: WKWebView) async {
        await MainActor.run {
            server.webView(webView, start: task)
        }
    }

    static func waitUntil(_ timeout: TimeInterval, _ condition: @escaping () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            try? await Task.sleep(for: .milliseconds(25))
        }
        return condition()
    }

    private func makeVideoServer() throws -> (WebAssetServer, URL, Data) {
        // 3 MB deterministic temp file registered as video media.
        var bytes = [UInt8](repeating: 0, count: 3 * 1024 * 1024)
        for i in bytes.indices { bytes[i] = UInt8((i * 31 + 7) % 251) }
        let data = Data(bytes)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        try data.write(to: file)
        let server = WebAssetServer(webRoot: Bundle.main.resourceURL!.appendingPathComponent("web"))
        return (server, file, data)
    }

    @Test func fullVideoRequest() async throws {
        let (server, file, data) = try makeVideoServer()
        defer { try? FileManager.default.removeItem(at: file) }
        let item = try #require(BackgroundResolver.mediaItem(forFile: file))
        let background = server.register(item)
        let webView = WKWebView()
        let task = FakeSchemeTask(url: URL(string: "rainonglass://app\(background.url)")!)
        await startOnMain(server, task, webView: webView)
        let done = await Self.waitUntil(10) { task.finishCount > 0 || task.violation != nil }
        #expect(done)
        #expect(task.violation == nil)
        #expect(task.response?.statusCode == 200)
        #expect(task.response?.value(forHTTPHeaderField: "Accept-Ranges") == "bytes")
        #expect(task.response?.value(forHTTPHeaderField: "Content-Length") == "\(data.count)")
        #expect(task.receivedData == data)
        #expect(task.finishCount == 1)
    }

    @Test func rangedVideoRequest() async throws {
        let (server, file, data) = try makeVideoServer()
        defer { try? FileManager.default.removeItem(at: file) }
        let item = try #require(BackgroundResolver.mediaItem(forFile: file))
        let background = server.register(item)
        let webView = WKWebView()
        let task = FakeSchemeTask(url: URL(string: "rainonglass://app\(background.url)")!,
                                  rangeHeader: "bytes=100-199")
        await startOnMain(server, task, webView: webView)
        let done = await Self.waitUntil(10) { task.finishCount > 0 || task.violation != nil }
        #expect(done)
        #expect(task.violation == nil)
        #expect(task.response?.statusCode == 206)
        #expect(task.response?.value(forHTTPHeaderField: "Content-Range") == "bytes 100-199/\(data.count)")
        #expect(task.receivedData == data.subdata(in: 100..<200))
    }

    @Test func unsatisfiableRange() async throws {
        let (server, file, data) = try makeVideoServer()
        defer { try? FileManager.default.removeItem(at: file) }
        let item = try #require(BackgroundResolver.mediaItem(forFile: file))
        let background = server.register(item)
        let webView = WKWebView()
        let task = FakeSchemeTask(url: URL(string: "rainonglass://app\(background.url)")!,
                                  rangeHeader: "bytes=\(data.count)-")
        await startOnMain(server, task, webView: webView)
        let done = await Self.waitUntil(10) { task.finishCount > 0 }
        #expect(done)
        #expect(task.response?.statusCode == 416)
        #expect(task.receivedData.isEmpty)
    }

    @Test func unknownPathIs404() async throws {
        let server = WebAssetServer(webRoot: Bundle.main.resourceURL!.appendingPathComponent("web"))
        let webView = WKWebView()
        let task = FakeSchemeTask(url: URL(string: "rainonglass://app/nope.js")!)
        await startOnMain(server, task, webView: webView)
        let done = await Self.waitUntil(10) { task.finishCount > 0 }
        #expect(done)
        #expect(task.response?.statusCode == 404)
    }

    @Test func staticMainJS() async throws {
        let server = WebAssetServer(webRoot: Bundle.main.resourceURL!.appendingPathComponent("web"))
        let webView = WKWebView()
        let task = FakeSchemeTask(url: URL(string: "rainonglass://app/js/main.js")!)
        await startOnMain(server, task, webView: webView)
        let done = await Self.waitUntil(10) { task.finishCount > 0 }
        #expect(done)
        #expect(task.response?.statusCode == 200)
        let expected = try Data(contentsOf: Bundle.main.resourceURL!
            .appendingPathComponent("web/js/main.js"))
        #expect(task.receivedData == expected)
    }

    @Test func stopHaltsDelivery() async throws {
        let (server, file, _) = try makeVideoServer()
        defer { try? FileManager.default.removeItem(at: file) }
        let item = try #require(BackgroundResolver.mediaItem(forFile: file))
        let background = server.register(item)
        let webView = WKWebView()
        let task = FakeSchemeTask(url: URL(string: "rainonglass://app\(background.url)")!)
        // Deterministic: the stop is issued synchronously when the first data chunk arrives, so the
        // delivery loop must observe it before the next chunk.
        task.onFirstData = {
            task.stop()
            server.webView(webView, stop: task)
        }
        await startOnMain(server, task, webView: webView)
        try? await Task.sleep(for: .milliseconds(500))
        #expect(task.receivedData.count == 1024 * 1024) // exactly the first chunk, nothing more
        #expect(task.violation == nil)
        #expect(task.finishCount == 0)
    }
}
