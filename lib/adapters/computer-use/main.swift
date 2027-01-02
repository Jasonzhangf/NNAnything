import AppKit
import ApplicationServices

typealias Object = [String: Any]
struct Failure: Error {
    let code: String
    let exitCode: Int32
    init(_ code: String, _ exitCode: Int32 = 2) { self.code = code; self.exitCode = exitCode }
}
struct Reference: Decodable {
    let pid: Int32
    let bundleId: String
    let started: Int64
}
struct Request: Decodable {
    let op: String
    let app: Reference?
    let bundleId, path, window, role, id, title, text: String?
    let x, y, width, height: Int?
}
func require<T>(_ value: T?) throws -> T {
    guard let value else { throw Failure("MISSING_PARAMETER",4) }
    return value
}
func unique<T>(_ list: [T]) throws -> T {
    guard let first = list.first else { throw Failure("NOT_FOUND") }
    guard list.count == 1 else { throw Failure("AMBIGUOUS") }
    return first
}

let usagePayload: Object = [
    "ok": true,
    "usage": "nn-computer reads one JSON request on stdin and emits one JSON receipt on stdout.",
    "flags": ["--help", "-h"],
    "ops": [
        "app.list", "app.current", "app.select", "app.open", "app.activate",
        "display.list",
        "window.list", "window.focus", "window.move", "window.resize",
        "element.list", "element.find", "element.read", "element.press",
        "text.set"
    ]
]

let cliFlagTable: [String: () throws -> Never] = [
    "--help": { try emit(usagePayload); exit(0) },
    "-h": { try emit(usagePayload); exit(0) },
]

func tableURL() throws -> URL {
    let root = try require(Bundle.main.executableURL).resolvingSymlinksInPath().deletingLastPathComponent()
    return root.appendingPathComponent("nn-computer.operations.json")
}

func loadAndValidateRules() throws -> [[String: Any]] {
    let url = try tableURL()
    guard let data = try? Data(contentsOf: url) else {
        throw Failure("TABLE_FILE_MISSING", 4)
    }
    guard let parsed = try? JSONSerialization.jsonObject(with: data),
          let rules = parsed as? [[String: Any]], !rules.isEmpty else {
        throw Failure("TABLE_FILE_INVALID", 4)
    }
    let keys: [Data] = try rules.map { rule in
        guard let when = rule["when"] as? [String: Any],
              let canonical = try? JSONSerialization.data(withJSONObject: when, options: [.sortedKeys]) else {
            throw Failure("TABLE_FILE_INVALID", 4)
        }
        return canonical
    }
    var seen = Set<Data>()
    guard !keys.contains(where: { !seen.insert($0).inserted }) else {
        throw Failure("TABLE_RULE_AMBIGUOUS", 4)
    }
    return rules
}

func decodeRequest(_ data: Data) throws -> Request {
    guard !data.isEmpty,
          let text = String(data: data, encoding: .utf8),
          !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let raw = (try? JSONSerialization.jsonObject(with: data)) as? Object else {
        throw Failure("INVALID_JSON_INPUT", 4)
    }
    guard let request = try? JSONDecoder().decode(Request.self, from: data) else {
        throw Failure("INVALID_JSON_INPUT", 4)
    }
    let fields = Mirror(reflecting: request).children.compactMap(\.label)
    guard Set(raw.keys).isSubset(of: fields) else {
        throw Failure("UNKNOWN_FIELD", 4)
    }
    return request
}

func plan(_ request: Request, rules: [[String: Any]]) throws -> String {
    var facts = ["op":request.op]
    facts["role"] = request.role
    let input = try JSONSerialization.data(withJSONObject: ["facts":facts,"rules":rules])
    let engineURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".cargo/bin/appsdk-table-engine")
    guard FileManager.default.isExecutableFile(atPath: engineURL.path) else {
        throw Failure("TABLE_ENGINE_MISSING", 4)
    }
    let engine = Process(), stdin = Pipe(), stdout = Pipe()
    engine.executableURL = engineURL
    engine.standardInput = stdin
    engine.standardOutput = stdout
    engine.standardError = stdout
    try engine.run()
    stdin.fileHandleForWriting.write(input)
    stdin.fileHandleForWriting.closeFile()
    let output = stdout.fileHandleForReading.readDataToEndOfFile()
    engine.waitUntilExit()
    guard engine.terminationStatus == 0 else {
        throw Failure(String(decoding: output, as: UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines),4)
    }
    struct Plan: Decodable { let action: String }
    return try JSONDecoder().decode(Plan.self,from:output).action
}

typealias App = NSRunningApplication
let workspace = NSWorkspace.shared
func stamp(_ app: App) -> Int64? {
    // NSRunningApplication.launchDate is absent for some regular applications.
    var info = proc_bsdinfo()
    let bytes = Int32(MemoryLayout.size(ofValue:info))
    guard proc_pidinfo(app.processIdentifier,PROC_PIDTBSDINFO,0,&info,bytes) == bytes,
          info.pbi_start_tvsec > 0 else { return nil }
    return Int64(info.pbi_start_tvsec) * 1_000_000 + Int64(info.pbi_start_tvusec)
}
func describe(_ app: App) throws -> Object {
    guard let bundle = app.bundleIdentifier, let when = stamp(app), !app.isTerminated else {
        throw Failure("INCOMPLETE_APP_IDENTITY")
    }
    return ["pid":app.processIdentifier, "bundleId":bundle, "started":when,
            "active":app.isActive, "hidden":app.isHidden, "name":app.localizedName ?? NSNull() as Any]
}
func resolve(_ ref: Reference) throws -> App {
    guard ref.pid > 0, let app = App(processIdentifier:ref.pid), !app.isTerminated,
          app.bundleIdentifier == ref.bundleId, stamp(app) == ref.started else { throw Failure("STALE_APP") }
    return app
}
func launch(_ path: String) throws -> App {
    guard path.hasPrefix("/") else { throw Failure("INVALID_APPLICATION",4) }
    func local(_ path: String) throws -> URL {
        guard !path.utf8.contains(0), let resolved = realpath(path,nil) else {
            throw Failure("LOCAL_VOLUME_UNCONFIRMED",4)
        }
        defer { free(resolved) }
        let target = URL(fileURLWithPath:String(cString:resolved))
        guard (try? target.resourceValues(forKeys:[.volumeIsLocalKey]).volumeIsLocal) == true else {
            throw Failure("LOCAL_VOLUME_UNCONFIRMED",4)
        }
        return target
    }
    let url = try local(path)
    guard url.pathExtension == "app", let bundle = Bundle(url:url), bundle.bundleIdentifier != nil,
          let executable = bundle.executableURL
        else { throw Failure("INVALID_APPLICATION",4) }
    _ = try local(executable.path)
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    config.promptsUserIfNeeded = false
    var result: Result<App,Error>?
    workspace.openApplication(at:url,configuration:config) { app, error in
        if let app { result = .success(app) }
        else { result = .failure(error ?? Failure("OPEN_FAILED")) }
    }
    let deadline = Date().addingTimeInterval(10)
    while result == nil && Date() < deadline {
        RunLoop.current.run(mode:.default,before:deadline)
    }
    guard let result else { throw Failure("OPEN_UNCONFIRMED") }
    let app = try result.get()
    guard app.bundleURL?.resolvingSymlinksInPath() == url.resolvingSymlinksInPath() else {
        throw Failure("OPEN_PATH_MISMATCH")
    }
    return app
}
func awaitState(_ condition: () throws -> Bool) throws {
    let limit = ProcessInfo.processInfo.systemUptime + 1.5
    while try !condition() {
        guard ProcessInfo.processInfo.systemUptime < limit else { throw Failure("POSTCONDITION_UNCONFIRMED") }
        RunLoop.current.run(until:Date().addingTimeInterval(0.025))
    }
}

typealias AX = AXUIElement
func get<T>(_ e: AX, _ key: String) throws -> T {
    var raw: CFTypeRef?
    let rc = AXUIElementCopyAttributeValue(e,key as CFString,&raw)
    guard rc == .success, let value = raw as? T else { throw Failure("AX_READ_\(key)_\(rc.rawValue)") }
    return value
}
func optionalString(_ e: AX, _ key: String) throws -> String? {
    var raw: CFTypeRef?
    let rc = AXUIElementCopyAttributeValue(e,key as CFString,&raw)
    if rc == .attributeUnsupported || rc == .noValue { return nil }
    guard rc == .success, let value = raw as? String else { throw Failure("AX_READ_\(key)_\(rc.rawValue)") }
    return value
}
func set(_ e: AX, _ key: String, _ value: CFTypeRef) throws {
    let rc = AXUIElementSetAttributeValue(e,key as CFString,value)
    if rc != .success { throw Failure("AX_SET_\(key)_\(rc.rawValue)") }
}
func perform(_ e: AX, _ action: String) throws {
    let rc = AXUIElementPerformAction(e,action as CFString)
    if rc != .success { throw Failure("AX_ACTION_\(rc.rawValue)") }
}
func frame(_ e: AX) throws -> CGRect {
    var rect = CGRect.zero
    let pos: AXValue = try get(e,"AXPosition"), size: AXValue = try get(e,"AXSize")
    guard AXValueGetValue(pos,.cgPoint,&rect.origin), AXValueGetValue(size,.cgSize,&rect.size) else {
        throw Failure("FRAME_UNKNOWN")
    }
    return rect
}
func geometry(_ r: CGRect) -> Object {
    ["x":r.origin.x,"y":r.origin.y,"width":r.width,"height":r.height]
}
func candidates(_ window: AX, _ q: Request, enumerate: Bool = false) throws -> [AX] {
    let role = try require(q.role)
    guard !role.isEmpty, enumerate || q.id?.isEmpty == false || q.title?.isEmpty == false else {
        throw Failure("ELEMENT_SELECTOR_REQUIRED",4)
    }
    var pending = [window], found = [AX](), remaining = 1024
    while let item = pending.popLast() {
        remaining -= 1
        guard remaining >= 0 else { throw Failure("INCOMPLETE_TREE") }
        if try get(item,"AXRole") as String == role {
            let id = try optionalString(item,"AXIdentifier"), title = try optionalString(item,"AXTitle")
            if (q.id == nil || q.id == id) && (q.title == nil || q.title == title) {
                found.append(item)
                if !enumerate && found.count > 1 { throw Failure("AMBIGUOUS") }
            }
        }
        var raw: CFTypeRef?
        let rc = AXUIElementCopyAttributeValue(item,"AXChildren" as CFString,&raw)
        if rc == .attributeUnsupported || rc == .noValue { continue }
        guard rc == .success, let kids = raw as? [AX], kids.count + pending.count <= remaining
            else { throw Failure("INCOMPLETE_TREE") }
        pending.append(contentsOf:kids)
    }
    return found
}
func elementInfo(_ item: AX) throws -> Object {
    var info: Object = ["role":try get(item,"AXRole") as String]
    info["id"] = try optionalString(item,"AXIdentifier")
    info["title"] = try optionalString(item,"AXTitle")
    return info
}

func execute(_ action: String, _ q: Request) throws -> Object {
    switch action {
    case "list":
        let running = workspace.runningApplications.filter { $0.activationPolicy == .regular }
        var apps = [Object](), missing = [Int32]()
        for app in running {
            if let row = try? describe(app) { apps.append(row) }
            else { missing.append(app.processIdentifier) }
        }
        return ["scope":"regular","apps":apps,"unknownPids":missing]
    case "select":
        let id = try require(q.bundleId)
        return ["app":try describe(unique(App.runningApplications(withBundleIdentifier:id)))]
    case "current":
        guard let app = workspace.frontmostApplication else { throw Failure("NO_FRONT_APP") }
        return ["app":try describe(app)]
    case "open": return ["app":try describe(launch(require(q.path)))]
    case "displays":
        return ["displays": NSScreen.screens.map { screen -> Object in
            let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as! NSNumber
            return ["id":number,"scale":screen.backingScaleFactor,"frame":geometry(CGDisplayBounds(number.uint32Value))]
        }]
    default: break
    }
    let ref = try require(q.app)
    let app = try resolve(ref)
    if action == "activate" {
        guard app.isActive || app.activate(options:[]) else { throw Failure("ACTIVATION_DENIED") }
        try awaitState { try resolve(ref).isActive && workspace.frontmostApplication?.processIdentifier == ref.pid }
        let active = try resolve(ref)
        guard active.isActive else { throw Failure("FOCUS_CHANGED") }
        return ["app":try describe(active)]
    }
    guard AXIsProcessTrusted() else { throw Failure("AX_PERMISSION_REQUIRED",4) }
    let root = AXUIElementCreateApplication(ref.pid)
    AXUIElementSetMessagingTimeout(root,1)
    func windows() throws -> [AX] { try get(root,"AXWindows") }
    if action == "windows" {
        return ["windows":try windows().map { win -> Object in
            var row = geometry(try frame(win))
            row["title"] = try optionalString(win,"AXTitle")
            return row
        }]
    }
    let title = try require(q.window)
    guard !title.isEmpty else { throw Failure("WINDOW_TITLE_REQUIRED",4) }
    func selected() throws -> AX {
        try unique(windows().filter { try optionalString($0,"AXTitle") == title })
    }
    let win = try selected()
    func focused() throws -> Bool { CFEqual(try get(root,"AXFocusedWindow") as AX,win) }
    func recheck() throws {
        guard try resolve(ref).isActive, try CFEqual(selected(),win), try focused() else { throw Failure("FOCUS_CHANGED") }
    }
    if action == "focus" {
        guard try resolve(ref).isActive else { throw Failure("APP_NOT_ACTIVE") }
        if try !focused() { try perform(win,"AXRaise") }
        try awaitState(focused)
        try recheck()
        return ["focused":true]
    }
    try recheck()
    if action == "move" || action == "resize" {
        let before = try frame(win)
        var target = before
        if action == "move" {
            target.origin = CGPoint(x:try require(q.x),y:try require(q.y))
            if target != before { try set(win,"AXPosition",require(AXValueCreate(.cgPoint,&target.origin))) }
        } else {
            let width = try require(q.width), height = try require(q.height)
            guard width > 0 && height > 0 else { throw Failure("INVALID_SIZE",4) }
            target.size = CGSize(width:width,height:height)
            if target != before { try set(win,"AXSize",require(AXValueCreate(.cgSize,&target.size))) }
        }
        try awaitState { try frame(win) == target }
        try recheck()
        return ["before":geometry(before),"frame":geometry(try frame(win))]
    }
    if action == "elements" {
        let elements = try candidates(win,q,enumerate:true).map(elementInfo)
        try recheck()
        return ["elements":elements]
    }
    let item = try unique(candidates(win,q))
    guard try optionalString(item,"AXSubrole") != "AXSecureTextField" else { throw Failure("PROTECTED_FIELD",4) }
    func current() throws {
        guard try CFEqual(unique(candidates(win,q)),item) else { throw Failure("STALE_ELEMENT") }
        try recheck()
    }
    try current()
    switch action {
    case "find": return ["element":try elementInfo(item)]
    case "read":
        return ["value":try get(item,"AXValue") as String]
    case "press":
        guard try get(item,"AXEnabled") as Bool else { throw Failure("DISABLED") }
        try perform(item,"AXPress")
        return ["status":"dispatched"]
    case "replace":
        let text = try require(q.text)
        guard try get(item,"AXEnabled") as Bool else { throw Failure("NOT_EDITABLE") }
        try set(item,"AXFocused",kCFBooleanTrue)
        try awaitState { try get(item,"AXFocused") as Bool }
        try current()
        guard try CFEqual(get(root,"AXFocusedUIElement") as AX,item) else { throw Failure("FOCUS_CHANGED") }
        try set(item,"AXValue",text as CFString)
        try awaitState { try get(item,"AXValue") as String == text }
        try current()
        return ["verified":true]
    default: throw Failure("INVALID_PLAN",4)
    }
}

func emit(_ value: Object) throws {
    let data = try JSONSerialization.data(withJSONObject:value,options:[.sortedKeys])
    FileHandle.standardOutput.write(data)
    print()
}
do {
    let args = Array(CommandLine.arguments.dropFirst())
    if let first = args.first {
        guard args.count == 1, let handler = cliFlagTable[first] else {
            throw Failure("UNKNOWN_ARGUMENT", 4)
        }
        try handler()
    }
    let rules = try loadAndValidateRules()
    let data = FileHandle.standardInput.readDataToEndOfFile()
    let request = try decodeRequest(data)
    let action = try plan(request, rules: rules)
    var receipt = try execute(action, request)
    receipt["op"] = request.op
    try emit(receipt)
} catch {
    let failure = error as? Failure ?? Failure(String(describing:error),4)
    try emit(["ok":false,"error":failure.code])
    exit(failure.exitCode)
}
