import AppKit

final class Practice: NSObject {
    let field = NSTextField(frame: NSRect(x: 20, y: 190, width: 300, height: 28))
    let result = NSTextField(labelWithString: "Ready")
    let window = NSWindow(contentRect: NSRect(x: 120, y: 140, width: 450, height: 260),
                          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
    @objc func search() { result.stringValue = "Result " + field.stringValue }
    func show() {
        window.title = "Practice"
        field.setAccessibilityIdentifier("query")
        result.setAccessibilityIdentifier("result")
        result.frame = NSRect(x: 20, y: 100, width: 400, height: 26)
        window.contentView!.addSubview(field)
        window.contentView!.addSubview(result)
        let option = NSButton(checkboxWithTitle:"Option",target:self,action:#selector(search))
        option.frame = NSRect(x: 20, y: 50, width: 120, height: 25)
        option.setAccessibilityIdentifier("option")
        window.contentView!.addSubview(option)
        for (i, id) in ["go","other"].enumerated() {
            let button = NSButton(title: "Same", target: self, action: #selector(search))
            button.frame = NSRect(x: 20 + 110*i, y: 140, width: 95, height: 30)
            button.setAccessibilityIdentifier(id)
            window.contentView!.addSubview(button)
        }
        window.center()
        window.makeKeyAndOrderFront(nil)
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let practice = Practice()
practice.show()
let stop = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("stop")
let watcher = DispatchSource.makeFileSystemObjectSource(fileDescriptor: open(stop.path, O_EVTONLY), eventMask: .write, queue: .main)
watcher.setEventHandler {
    FileManager.default.createFile(atPath: stop.deletingLastPathComponent().appendingPathComponent("done").path, contents: nil)
    app.terminate(nil)
}
watcher.resume()
DispatchQueue.main.asyncAfter(deadline: .now() + 60) { app.terminate(nil) }
app.run()
