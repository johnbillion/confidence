import SwiftUI

extension View {
    /// Hover feedback for a control that keeps its system look: lighter in dark mode, darker in light mode.
    func hoverHighlight() -> some View { modifier(HoverHighlight()) }

    /// Hover feedback for a row: a faint fill behind it.
    func hoverBackground(cornerRadius: CGFloat = 6) -> some View { modifier(HoverBackground(cornerRadius: cornerRadius)) }

    /// A sidebar row's hover fill, spread across the row's width.
    func sidebarHover() -> some View {
        padding(.vertical, 2)
            .padding(.horizontal, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
            .hoverBackground()
    }
}

private struct HoverHighlight: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var isEnabled
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .brightness(hovering && isEnabled ? (scheme == .dark ? 0.12 : -0.08) : 0)
            .onHover { hovering = $0 }
    }
}

private struct HoverBackground: ViewModifier {
    let cornerRadius: CGFloat
    @Environment(\.isEnabled) private var isEnabled
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .background(Color.primary.opacity(hovering && isEnabled ? 0.07 : 0), in: .rect(cornerRadius: cornerRadius))
            .onHover { hovering = $0 }
    }
}

/// Icon buttons and disclosure headers: no border, a fill on hover and press, and an accent ring when focused.
struct QuietButtonStyle: ButtonStyle {
    var padding: CGFloat = 4
    var cornerRadius: CGFloat = 6

    func makeBody(configuration: Configuration) -> some View {
        QuietButton(configuration: configuration, padding: padding, cornerRadius: cornerRadius)
    }
}

private struct QuietButton: View {
    let configuration: ButtonStyleConfiguration
    let padding: CGFloat
    let cornerRadius: CGFloat
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.isFocused) private var isFocused
    @State private var hovering = false

    var body: some View {
        configuration.label
            .padding(padding)
            .contentShape(.rect(cornerRadius: cornerRadius))
            .background(fill, in: .rect(cornerRadius: cornerRadius))
            .overlay {
                RoundedRectangle(cornerRadius: cornerRadius)
                    .strokeBorder(Color.accentColor, lineWidth: 2)
                    .opacity(isFocused ? 1 : 0)
            }
            .opacity(isEnabled ? 1 : 0.4)
            // Draws its own ring, so the system one doesn't double it.
            .focusEffectDisabled()
            .onHover { hovering = $0 }
    }

    private var fill: Color {
        guard isEnabled else { return .clear }
        if configuration.isPressed { return .primary.opacity(0.14) }
        return hovering ? .primary.opacity(0.08) : .clear
    }
}
