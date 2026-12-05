// `pairwindow <code> <expires-epoch-ms> [icon.icns]`: the Mac's pairing-code window. A floating dark glass
// panel with the code in large digits and a countdown; it closes itself when the code expires, when Close
// is pressed, or when the bridge kills it after the iPad pairs. Built on first use like the other helpers.
import AppKit
import SwiftUI

let args = CommandLine.arguments
guard args.count >= 3, let expiresMs = Double(args[2]) else { fputs("usage: pairwindow <code> <expires-ms> [icon]\n", stderr); exit(2) }
let code = args[1]
let expires = Date(timeIntervalSince1970: expiresMs / 1000)
let total = max(1, expires.timeIntervalSinceNow)
let icon = args.count > 3 ? NSImage(contentsOfFile: args[3]) : nil

struct PairView: View {
  @State private var now = Date()
  let tick = Timer.publish(every: 0.25, on: .main, in: .common).autoconnect()

  var left: Double { max(0, expires.timeIntervalSince(now)) }

  var body: some View {
    VStack(spacing: 18) {
      HStack(spacing: 12) {
        if let icon { Image(nsImage: icon).resizable().frame(width: 40, height: 40) }
        VStack(alignment: .leading, spacing: 2) {
          Text("Pair with Helm").font(.system(size: 17, weight: .semibold))
          Text("Enter this code on your iPad").font(.system(size: 13)).foregroundStyle(.secondary)
        }
        Spacer()
      }
      HStack(spacing: 8) {
        ForEach(Array(code.enumerated()), id: \.offset) { i, ch in
          Text(String(ch))
            .font(.system(size: 40, weight: .medium, design: .rounded).monospacedDigit())
            .frame(width: 46, height: 62)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.white.opacity(0.08)))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(.white.opacity(0.14)))
            .padding(.leading, i == 3 ? 10 : 0) // 123 456: easier to read across the room
        }
      }
      VStack(spacing: 8) {
        ProgressView(value: left, total: total).progressViewStyle(.linear).tint(left < 20 ? .orange : .white.opacity(0.7))
        HStack {
          Text(String(format: "Expires in %d:%02d", Int(left) / 60, Int(left) % 60))
            .font(.system(size: 12).monospacedDigit()).foregroundStyle(.secondary)
          Spacer()
          Button("Close") { NSApp.terminate(nil) }.keyboardShortcut(.cancelAction).controlSize(.small)
        }
      }
    }
    .padding(24)
    .frame(width: 400)
    .onReceive(tick) { now = $0; if left <= 0 { NSApp.terminate(nil) } }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory) // no Dock icon
let panel = NSPanel(contentRect: .zero, styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel], backing: .buffered, defer: false)
panel.titleVisibility = .hidden
panel.titlebarAppearsTransparent = true
panel.isMovableByWindowBackground = true
panel.level = .floating
panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
panel.appearance = NSAppearance(named: .darkAqua)
let glass = NSVisualEffectView()
glass.material = .hudWindow
glass.blendingMode = .behindWindow
glass.state = .active
let host = NSHostingView(rootView: PairView())
host.translatesAutoresizingMaskIntoConstraints = false
glass.addSubview(host)
NSLayoutConstraint.activate([
  host.leadingAnchor.constraint(equalTo: glass.leadingAnchor), host.trailingAnchor.constraint(equalTo: glass.trailingAnchor),
  host.topAnchor.constraint(equalTo: glass.topAnchor), host.bottomAnchor.constraint(equalTo: glass.bottomAnchor),
])
panel.contentView = glass
panel.setContentSize(host.fittingSize)
panel.center()
panel.orderFrontRegardless()
signal(SIGTERM) { _ in exit(0) }
app.run()
