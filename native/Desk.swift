import AppKit
import QuickLookThumbnailing

let args = CommandLine.arguments

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data((text + "\n").utf8))
    exit(1)
}

func thumbnail(_ size: Double, _ path: String) -> Never {
    let request = QLThumbnailGenerator.Request(
        fileAt: URL(fileURLWithPath: path),
        size: CGSize(width: size, height: size),
        scale: 1,
        representationTypes: .thumbnail
    )
    QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { made, _ in
        guard let image = made?.cgImage,
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        else { fail("No thumbnail") }
        FileHandle.standardOutput.write(png)
        exit(0)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { fail("Timed out") }
    dispatchMain()
}

final class Share: NSObject, NSApplicationDelegate, NSSharingServicePickerDelegate, NSSharingServiceDelegate {
    let items: [URL]
    var panel: NSPanel?
    init(_ paths: [String]) { items = paths.map { URL(fileURLWithPath: $0) } }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let at = NSRect(origin: NSEvent.mouseLocation, size: NSSize(width: 1, height: 1))
        let panel = NSPanel(contentRect: at, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.level = .popUpMenu
        panel.orderFrontRegardless()
        self.panel = panel
        NSApp.activate(ignoringOtherApps: true)
        guard let view = panel.contentView else { fail("No window") }
        let picker = NSSharingServicePicker(items: items)
        picker.delegate = self
        picker.show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
    }
    func sharingServicePicker(_ picker: NSSharingServicePicker, didChoose service: NSSharingService?) {
        if service == nil { exit(0) }
    }
    func sharingServicePicker(_ picker: NSSharingServicePicker, delegateFor service: NSSharingService) -> NSSharingServiceDelegate? { self }
    func sharingService(_ service: NSSharingService, didShareItems items: [Any]) { exit(0) }
    func sharingService(_ service: NSSharingService, didFailToShareItems items: [Any], error: Error) { exit(0) }
}

if args.count == 4, args[1] == "thumb", let size = Double(args[2]) {
    thumbnail(size, args[3])
} else if args.count == 3, args[1] == "trusted" {
    let ask = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: args[2] == "ask"] as CFDictionary
    print(AXIsProcessTrustedWithOptions(ask), terminator: "")
} else if args.count > 2, args[1] == "share" {
    let share = Share(Array(args.dropFirst(2)))
    NSApplication.shared.setActivationPolicy(.accessory)
    NSApplication.shared.delegate = share
    NSApplication.shared.run()
} else {
    fail("Use thumb <size> <file>, trusted <check|ask> or share <files>")
}
