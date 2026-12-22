import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(
  contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820), styleMask: [.titled], backing: .buffered, defer: false)
let page = WKWebView(frame: window.contentView!.bounds, configuration: WKWebViewConfiguration())
window.contentView!.addSubview(page)
let occlusion = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
if page.responds(to: occlusion) {
  typealias Set = @convention(c) (AnyObject, Selector, Bool) -> Void
  unsafeBitCast(page.method(for: occlusion), to: Set.self)(page, occlusion, false)
}
page.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
window.orderBack(nil)
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
  if let title = page.title, title.hasPrefix("DONE ") {
    print(title.dropFirst(5))
    exit(0)
  }
}
app.run()
