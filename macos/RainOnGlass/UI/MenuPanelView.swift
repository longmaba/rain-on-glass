import SwiftUI

/// Full-row hover-highlight button style shared by the preset rows and the menu rows.
struct PanelRowButtonStyle: ButtonStyle {
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(.quaternary)
                    .opacity((hovering || configuration.isPressed) ? 1 : 0)
            )
            .contentShape(Rectangle())
            .onHover { hovering = $0 }
    }
}

/// The menu-bar panel, modelled on Control Center modules.
struct MenuPanelView: View {
    let model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            header
            if case .failed(let message) = model.controller.status {
                failureCallout(message)
            }
            Divider().padding(.vertical, 6)
            presetsSection
            Divider().padding(.vertical, 6)
            slidersSection
            Divider().padding(.vertical, 6)
            switchesSection
            Divider().padding(.vertical, 6)
            menuRows
        }
        .frame(width: 300)
        .padding(.vertical, 6)
    }

    // MARK: header

    private var header: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(.quaternary)
                if model.settings.isEnabled { Circle().fill(Color.accentColor) }
            }
                .overlay(
                    Image(systemName: "cloud.rain.fill")
                        .font(.system(size: 15))
                        .foregroundStyle(model.settings.isEnabled ? .white : .secondary)
                )
                .frame(width: 32, height: 32)
            VStack(alignment: .leading, spacing: 1) {
                Text("Rain on Glass").font(.headline)
                Text(StatusText.string(for: model.controller.status))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Toggle("Show Rain", isOn: binding(\.isEnabled))
                .labelsHidden()
                .toggleStyle(.switch)
                .accessibilityLabel("Show Rain")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func failureCallout(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.yellow)
            Text(message)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(3)
            Spacer()
            Button("Try Again") { model.controller.retry() }
                .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 6)
    }

    // MARK: presets

    private var presetsSection: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Presets")
                .font(.caption)
                .fontWeight(.semibold)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 14)
                .padding(.bottom, 2)
            presetRow(symbol: "drop.fill", name: "Default",
                      selected: model.settings.isDefaultLook) {
                model.settings.resetLook()
            }
            ForEach(model.schema.presets) { preset in
                let selected = model.settings.selectedPreset == preset.name && !model.settings.isDefaultLook
                presetRow(symbol: PresetSymbol.name(for: preset.name), name: preset.name.titleCased,
                          selected: selected) {
                    model.settings.applyPreset(preset.name)
                }
            }
        }
    }

    private func presetRow(symbol: String, name: String, selected: Bool,
                           action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                ZStack {
                    Circle().fill(.quaternary)
                    if selected { Circle().fill(Color.accentColor) }
                }
                    .overlay(
                        Image(systemName: symbol)
                            .font(.system(size: 12))
                            .foregroundStyle(selected ? .white : .primary)
                    )
                    .frame(width: 26, height: 26)
                Text(name)
                Spacer()
            }
        }
        .buttonStyle(PanelRowButtonStyle())
        .padding(.horizontal, 6)
    }

    // MARK: sliders

    /// Shared row label: a 20-pt centred icon slot (empty when no symbol), 6-pt gap, title.
    /// All rows in the slider/switch sections use it so titles and slider edges line up on one grid.
    private func rowLabel(_ title: String, symbol: String?) -> some View {
        HStack(spacing: 6) {
            Group {
                if let symbol {
                    Image(systemName: symbol)
                } else {
                    Color.clear.frame(width: 20, height: 1)
                }
            }
            .frame(width: 20)
            Text(title)
        }
    }

    private func sliderRow(title: String, symbol: String, key: String) -> some View {
        Group {
            if let spec = model.schema[key] {
                HStack(spacing: 8) {
                    rowLabel(title, symbol: symbol)
                        .frame(width: 88, alignment: .leading)
                    Slider(value: valueBinding(key), in: spec.min...spec.max)
                        .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 2)
            }
        }
    }

    private var slidersSection: some View {
        VStack(spacing: 2) {
            sliderRow(title: "Rain", symbol: "cloud.rain", key: "rainIntensity")
            sliderRow(title: "Fog", symbol: "cloud.fog", key: "fogAmount")
            sliderRow(title: "Wind", symbol: "wind", key: "wind")
        }
    }

    // MARK: switches

    private func switchRow(title: String, symbol: String, key: String) -> some View {
        HStack {
            rowLabel(title, symbol: symbol)
            Spacer()
            Toggle(title, isOn: valueBinding(key).bool)
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 3)
    }

    private var switchesSection: some View {
        VStack(spacing: 0) {
            if model.schema["lightning"] != nil {
                switchRow(title: "Lightning", symbol: "bolt.fill", key: "lightning")
            }
            HStack {
                rowLabel("Rain Sound", symbol: "speaker.wave.2.fill")
                Spacer()
                Toggle("Rain Sound", isOn: binding(\.soundEnabled))
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .controlSize(.small)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 3)
            if model.settings.soundEnabled {
                HStack(spacing: 8) {
                    rowLabel("Volume", symbol: nil)
                        .frame(width: 88, alignment: .leading)
                    Slider(value: binding(\.volume), in: 0...1)
                        .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 2)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .animation(.default, value: model.settings.soundEnabled)
    }

    // MARK: menu rows

    private var menuRows: some View {
        VStack(spacing: 2) {
            Button {
                model.settingsWindow.show()
            } label: {
                menuRowLabel("Settings…", shortcut: "⌘,")
            }
            .buttonStyle(PanelRowButtonStyle())
            .keyboardShortcut(",")
            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                menuRowLabel("Quit Rain on Glass", shortcut: "⌘Q")
            }
            .buttonStyle(PanelRowButtonStyle())
            .keyboardShortcut("q")
        }
        .padding(.horizontal, 6)
    }

    private func menuRowLabel(_ title: String, shortcut: String) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(shortcut).foregroundStyle(.secondary)
        }
    }

    // MARK: bindings

    private func binding<T>(_ keyPath: ReferenceWritableKeyPath<WallpaperSettings, T>) -> Binding<T> {
        Binding(get: { model.settings[keyPath: keyPath] }, set: { model.settings[keyPath: keyPath] = $0 })
    }

    private func valueBinding(_ key: String) -> Binding<Double> {
        Binding(
            get: { model.settings.value(for: key) },
            set: { model.settings.setValue($0, for: key) }
        )
    }
}

private extension Binding where Value == Double {
    /// View a 0/1 numeric look parameter as a Bool.
    var bool: Binding<Bool> {
        Binding<Bool>(get: { wrappedValue >= 0.5 }, set: { wrappedValue = $0 ? 1 : 0 })
    }
}
