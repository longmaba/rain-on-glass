import SwiftUI

// MARK: shared pieces

/// One schema parameter row: bools as toggles, numbers as slider + readout.
struct ParamRow: View {
    let spec: ParamSpec
    let settings: WallpaperSettings

    var body: some View {
        if spec.isBool {
            Toggle(spec.label.titleCased, isOn: boolBinding)
        } else {
            LabeledContent(spec.label.titleCased) {
                HStack(spacing: 8) {
                    Slider(value: binding, in: spec.min...spec.max)
                    Text(ParamFormat.string(settings.value(for: spec.key), step: spec.step))
                        .font(.body.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(width: 48, alignment: .trailing)
                }
            }
        }
    }

    private var binding: Binding<Double> {
        Binding(get: { self.settings.value(for: spec.key) }, set: { self.settings.setValue($0, for: spec.key) })
    }

    private var boolBinding: Binding<Bool> {
        Binding(get: { self.settings.value(for: spec.key) >= 0.5 },
                set: { self.settings.setValue($0 ? 1 : 0, for: spec.key) })
    }
}

extension AppModel {
    func binding<T>(_ keyPath: ReferenceWritableKeyPath<WallpaperSettings, T>) -> Binding<T> {
        Binding(get: { self.settings[keyPath: keyPath] }, set: { self.settings[keyPath: keyPath] = $0 })
    }
}

// MARK: General

struct GeneralSettingsTab: View {
    let model: AppModel
    @State private var loginEnabled = false
    @State private var loginError: String?

    var body: some View {
        Form {
            Section {
                Toggle("Show Rain on Desktop", isOn: model.binding(\.isEnabled))
                Toggle("Open at Login", isOn: loginBinding)
                if let loginError {
                    Text(loginError)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Picker("Show On", selection: model.binding(\.displayMode)) {
                    Text("All Displays").tag(DisplayMode.all)
                    Text("Main Display Only").tag(DisplayMode.mainOnly)
                }
            }
            Section("Sound") {
                Toggle("Rain Sound", isOn: model.binding(\.soundEnabled))
                LabeledContent("Volume") {
                    HStack(spacing: 6) {
                        Image(systemName: "speaker.fill")
                            .foregroundStyle(.secondary)
                        Slider(value: model.binding(\.volume), in: 0...1)
                            .disabled(!model.settings.soundEnabled)
                        Image(systemName: "speaker.wave.3.fill")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Section {
                Toggle("Pause on Battery Power", isOn: model.binding(\.pauseOnBattery))
                Toggle("Pause in Low Power Mode", isOn: model.binding(\.pauseInLowPowerMode))
            } header: {
                Text("Energy")
            } footer: {
                Text("Rain on Glass always stops drawing while the screen is locked, the display is asleep, or the desktop is completely covered.")
            }
        }
        .formStyle(.grouped)
        .onAppear { loginEnabled = LoginItem.isEnabled }
    }

    private var loginBinding: Binding<Bool> {
        Binding(
            get: { loginEnabled },
            set: { on in
                do {
                    try LoginItem.setEnabled(on)
                    loginEnabled = on
                    loginError = nil
                } catch {
                    loginError = error.localizedDescription
                }
            }
        )
    }
}

// MARK: Rain

struct RainSettingsTab: View {
    let model: AppModel

    /// The group names shown on this tab, in order: Rain, Glass, Optics(Drops), then any other look
    /// group that isn't Rain/Glass/Optics/Scene/Camera (future web params surface automatically).
    private var groups: [(header: String, group: String)] {
        var result: [(String, String)] = []
        let fixed: [(String, String)] = [("Rain", "Rain"), ("Glass", "Glass"), ("Drops", "Optics")]
        for (header, group) in fixed where !model.schema.params(inGroup: group).isEmpty {
            result.append((header, group))
        }
        for group in model.schema.groups where !["Rain", "Glass", "Optics", "Scene", "Camera", "Quality", "Audio"].contains(group) {
            result.append((group, group))
        }
        return result
    }

    private var keys: [String] {
        groups.flatMap { model.schema.lookParams(inGroup: $0.group) }.map(\.key)
    }

    var body: some View {
        Form {
            Section {
                Picker("Preset", selection: presetBinding) {
                    Text("Default").tag("default")
                    ForEach(model.schema.presets) { preset in
                        Text(preset.name.titleCased).tag(preset.name)
                    }
                    if !model.settings.isDefaultLook && model.settings.selectedPreset == nil {
                        Text("Custom").tag("custom")
                    }
                }
                .pickerStyle(.menu)
            }
            ForEach(groups, id: \.group) { header, group in
                Section(header) {
                    ForEach(model.schema.lookParams(inGroup: group)) { spec in
                        ParamRow(spec: spec, settings: model.settings)
                    }
                }
            }
            Section {
                Button("Restore Defaults") {
                    model.settings.reset(keys: keys)
                }
            }
        }
        .formStyle(.grouped)
    }

    private var presetBinding: Binding<String> {
        Binding(
            get: {
                if model.settings.isDefaultLook { return "default" }
                return model.settings.selectedPreset ?? "custom"
            },
            set: { selection in
                if selection == "default" { model.settings.resetLook() }
                else if selection != "custom" { model.settings.applyPreset(selection) }
            }
        )
    }
}

// MARK: Scene

struct SceneSettingsTab: View {
    let model: AppModel
    @State private var importerShown = false

    private var sceneKeys: [String] {
        model.schema.lookParams(inGroup: "Scene").map(\.key)
    }

    private var cameraKeys: [String] {
        model.schema.lookParams(inGroup: "Camera").map(\.key)
    }

    var body: some View {
        Form {
            Section("Behind the Glass") {
                Picker("Scene", selection: model.binding(\.backgroundSource)) {
                    Text("Night City").tag(BackgroundSource.city)
                    Text("Desktop Picture").tag(BackgroundSource.desktopPicture)
                    Text("Image or Video").tag(BackgroundSource.custom)
                }
                switch model.settings.backgroundSource {
                case .custom:
                    HStack {
                        Text(customFileName)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .foregroundStyle(model.settings.customBackgroundURL == nil ? .secondary : .primary)
                        Spacer()
                        Button("Choose…") { importerShown = true }
                    }
                case .desktopPicture:
                    Text("Uses the current desktop picture of each display.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                case .city:
                    EmptyView()
                }
                if let error = model.controller.backgroundError {
                    Label {
                        Text(error)
                            .foregroundStyle(.secondary)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.yellow)
                    }
                    .font(.caption)
                }
            }
            if !sceneKeys.isEmpty {
                Section("Scene") {
                    ForEach(model.schema.lookParams(inGroup: "Scene").filter {
                        $0.key != "traffic" || model.settings.backgroundSource == .city
                    }) { spec in
                        ParamRow(spec: spec, settings: model.settings)
                    }
                }
            }
            if !cameraKeys.isEmpty {
                Section("Camera") {
                    ForEach(model.schema.lookParams(inGroup: "Camera")) { spec in
                        ParamRow(spec: spec, settings: model.settings)
                    }
                }
            }
            Section {
                Button("Restore Defaults") {
                    model.settings.reset(keys: sceneKeys + cameraKeys)
                }
            }
        }
        .formStyle(.grouped)
        .fileImporter(isPresented: $importerShown, allowedContentTypes: [.image, .movie]) { result in
            if case .success(let url) = result {
                model.settings.setCustomBackground(url)
                model.settings.backgroundSource = .custom
            }
        }
    }

    private var customFileName: String {
        model.settings.customBackgroundURL?.lastPathComponent ?? "None"
    }
}

// MARK: Performance

struct PerformanceSettingsTab: View {
    let model: AppModel
    @State private var renderingText = "—"

    var body: some View {
        Form {
            Section {
                Picker("Quality", selection: model.binding(\.quality)) {
                    Text("Low").tag(Quality.low)
                    Text("Medium").tag(Quality.medium)
                    Text("High").tag(Quality.high)
                    Text("Ultra").tag(Quality.ultra)
                }
                .pickerStyle(.segmented)
                Picker("Frame Rate", selection: model.binding(\.frameRate)) {
                    Text("15").tag(15)
                    Text("24").tag(24)
                    Text("30").tag(30)
                    Text("60").tag(60)
                }
                .pickerStyle(.segmented)
            } footer: {
                Text("Quality sets the render resolution, the blur quality and how often the scene behind the glass refreshes. Lower quality and frame rates use less energy.")
            }
            Section("Status") {
                LabeledContent("Rendering", value: renderingText)
            }
        }
        .formStyle(.grouped)
        .task {
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private func refresh() async {
        if case .paused = model.controller.status {
            renderingText = "Paused"
            return
        }
        if case .off = model.controller.status {
            renderingText = "Off"
            return
        }
        guard let stats = await model.controller.stats() else {
            renderingText = "—"
            return
        }
        var text = "\(stats.width) × \(stats.height) · \(Int(stats.fps.rounded())) fps"
        if let gpuMs = stats.gpuMs {
            text += String(format: " · %.1f ms GPU", gpuMs)
        }
        renderingText = text
    }
}

// MARK: About

struct AboutSettingsTab: View {
    let model: AppModel

    var body: some View {
        VStack(spacing: 10) {
            Spacer()
            Image(nsImage: NSImage(named: "AppIcon") ?? NSApp.applicationIconImage)
                .resizable()
                .frame(width: 96, height: 96)
            Text("Rain on Glass")
                .font(.title2)
                .fontWeight(.bold)
            Text("Version \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"))")
                .foregroundStyle(.secondary)
            Text("Real-time rain on your desktop.")
            HStack(spacing: 16) {
                Link("Website", destination: URL(string: "https://rain-on-glass.longmaba.workers.dev")!)
                Link("GitHub", destination: URL(string: "https://github.com/longmaba/rain-on-glass")!)
            }
            Spacer()
            Text(Bundle.main.object(forInfoDictionaryKey: "NSHumanReadableCopyright") as? String ?? "")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity)
    }
}
