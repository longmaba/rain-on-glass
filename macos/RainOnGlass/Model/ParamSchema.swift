import Foundation
import JavaScriptCore

/// One entry of the web app's RG.PARAM_SCHEMA. Bools are numeric here: def 0/1, min 0, max 1, step 1.
struct ParamSpec: Codable, Equatable, Identifiable {
    let key: String
    let group: String
    let label: String
    let def: Double
    let min: Double
    let max: Double
    let step: Double
    let isBool: Bool
    var id: String { key }

    enum CodingKeys: String, CodingKey {
        case key, group, label, def, min, max, step, isBool
    }
}

/// One entry of RG.PRESETS: a name plus the values it overrides (bools as 0/1).
struct Preset: Codable, Equatable, Identifiable {
    let name: String
    let values: [String: Double]
    var id: String { name }
}

enum ParamSchemaError: Error, Equatable {
    case javaScriptException(String)
    case emptySchema
    case missingFile
    case decodingFailed
}

/// The web app's js/params.js is the single source of truth for the tweakable parameters; it is evaluated
/// with JavaScriptCore and mapped into plain data.
struct ParamSchema {
    let params: [ParamSpec]      // file order
    let presets: [Preset]        // file order

    private let byKey: [String: ParamSpec]

    init(params: [ParamSpec], presets: [Preset]) {
        self.params = params
        self.presets = presets
        self.byKey = Dictionary(params.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    }

    subscript(key: String) -> ParamSpec? { byKey[key] }

    var groups: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for p in params where seen.insert(p.group).inserted { result.append(p.group) }
        return result
    }

    func params(inGroup group: String) -> [ParamSpec] { params.filter { $0.group == group } }

    /// Every user-facing look parameter: everything except the Quality/Audio hardware groups and the
    /// pointer-only wipeSize.
    var lookParams: [ParamSpec] {
        params.filter { $0.group != "Quality" && $0.group != "Audio" && $0.key != "wipeSize" }
    }

    func lookParams(inGroup group: String) -> [ParamSpec] {
        lookParams.filter { $0.group == group }
    }

    struct LoadResult: Decodable {
        let params: [ParamSpec]
        let presets: [Preset]
    }

    static func load(paramsJS source: String) throws -> ParamSchema {
        let extractor = """

        ;(function () {
          var schema = RG.PARAM_SCHEMA.map(function (s) {
            var isBool = s.type === 'bool';
            return { key: s.key, group: s.group, label: s.label,
              def: isBool ? (s.def ? 1 : 0) : s.def,
              min: isBool ? 0 : s.min, max: isBool ? 1 : s.max, step: isBool ? 1 : s.step,
              isBool: isBool };
          });
          var presets = [];
          for (var name in RG.PRESETS) {
            var vals = {};
            for (var k in RG.PRESETS[name]) {
              var v = RG.PRESETS[name][k];
              vals[k] = typeof v === 'boolean' ? (v ? 1 : 0) : v;
            }
            presets.push({ name: name, values: vals });
          }
          return JSON.stringify({ params: schema, presets: presets });
        })()
        """
        guard let context = JSContext() else { throw ParamSchemaError.decodingFailed }
        var exception: String?
        context.exceptionHandler = { _, exc in exception = exc?.toString() }
        context.evaluateScript("var window = this;")
        context.evaluateScript(source)
        let result = context.evaluateScript(extractor)
        if let exception { throw ParamSchemaError.javaScriptException(exception) }
        guard let json = result?.toString(), let data = json.data(using: .utf8) else {
            throw ParamSchemaError.decodingFailed
        }
        guard let decoded = try? JSONDecoder().decode(LoadResult.self, from: data) else {
            throw ParamSchemaError.decodingFailed
        }
        if decoded.params.isEmpty { throw ParamSchemaError.emptySchema }
        return ParamSchema(params: decoded.params, presets: decoded.presets)
    }

    static func loadBundled() throws -> ParamSchema {
        guard let url = Bundle.main.url(forResource: "params", withExtension: "js", subdirectory: "web/js"),
              let source = try? String(contentsOf: url, encoding: .utf8) else {
            throw ParamSchemaError.missingFile
        }
        return try load(paramsJS: source)
    }
}
