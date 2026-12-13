import FileProvider
import ServiceManagement
import SwiftUI
import UniformTypeIdentifiers

// The menu bar helper. It
// - adds the company's drive to Finder, named as on its Settings page (the File Provider extension syncs);
// - shows space used and this month's cost, and how many files are still uploading;
// - nudges the system every 30 s to fetch changes made elsewhere (web app, other Macs);
// - opens "Open on my Mac" links (companydrive://open?path=…) in the right Craft app;
// - holds the sign-in (API address + access key until work-email sign-in exists) and "start at login".
@main
struct CompanyDriveApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var drive = DriveState.shared

    var body: some Scene {
        MenuBarExtra {
            MenuPanel().environmentObject(drive)
        } label: {
            Image(systemName: drive.menuIcon)
        }
        .menuBarExtraStyle(.window)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { @MainActor in
            await AppName.waitForRenamedPredecessor()
            if AppUpdate.quitOtherCopies() { return } // a newer copy is already running
            // check 1: opened straight from the installer disk (it stops working once that is ejected)
            if await AppLocation.offerMoveToApplications() { return }
            let drive = DriveState.shared
            switch await drive.connectFromDownload() {
            case .connected: return
            case .declined, .failed: await drive.start()
            case .noInstaller:
                // check 2: not connected yet and the installer isn't open (ejected before the first launch)
                if DriveConfig.isConfigured { await drive.start() } else { await drive.waitForInstaller() }
            }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        // a "Connect this Mac" link answers the "Open the installer" question too
        if NSApp.modalWindow != nil { NSApp.abortModal() }
        for url in urls { Task { @MainActor in await DriveState.shared.open(url) } }
    }
}

// MARK: - state

@MainActor
final class DriveState: ObservableObject {
    static let shared = DriveState()

    @Published var status = "Starting…"
    @Published var usage: DriveUsage?
    @Published var uploading: Progress?
    @Published var uploadText: String?
    @Published var problem: String?
    @Published var lastSync: Date?
    @Published var checking = false

    static let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
    static let appBuild = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"

    // The drive hands out a newer Mac app than this one (it doesn't update itself).
    var newerAppOnDrive: String? {
        guard let v = branding?.version, Self.isNewer(v, than: Self.appVersion) else { return nil }
        return v
    }
    static func isNewer(_ a: String, than b: String) -> Bool {
        let pa = a.split(separator: ".").map { Int($0) ?? 0 }, pb = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0..<max(pa.count, pb.count) {
            let x = i < pa.count ? pa[i] : 0, y = i < pb.count ? pb[i] : 0
            if x != y { return x > y }
        }
        return false
    }

    // The line under the drive's name: "Up to date · checked 2 min ago" once a check has run.
    func statusLine(at now: Date) -> String {
        guard status == "Up to date", let lastSync else { return status }
        let seconds = now.timeIntervalSince(lastSync)
        if seconds < 60 { return "Up to date · checked just now" }
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return "Up to date · checked \(f.localizedString(for: lastSync, relativeTo: now))"
    }
    @Published var branding: DriveBranding?
    @Published var logo: NSImage?

    private var timers: [Timer] = []

    var domain: NSFileProviderDomain {
        NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier(DriveConfig.domainID), displayName: DriveConfig.displayName)
    }
    var manager: NSFileProviderManager? { NSFileProviderManager(for: domain) }

    var menuIcon: String {
        if problem != nil { return "exclamationmark.icloud" }
        if uploadText != nil { return "icloud.and.arrow.up" }
        return "icloud"
    }

    func start() async {
        importOldConfig()
        guard DriveConfig.isConfigured else {
            status = "Not signed in"
            openSettings()
            return
        }
        let kept = await startOverIfAnotherDrive()
        await refreshBranding()
        // Finder names the drive's location after the app's file (macOS ignores the name given to it
        // when an app has one location), so the app takes the drive's name and opens again from there.
        if await AppName.adopt(driveName) { return }
        await connect()
        await reimportIfItemsChanged()
        if let kept {
            problem = "Files from the previous drive that weren't uploaded were kept in Finder."
            NSWorkspace.shared.activateFileViewerSelecting([kept])
        }
        timers.forEach { $0.invalidate() }
        timers = [
            Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in Task { @MainActor in await self.syncNow() } },
            Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { _ in Task { @MainActor in await self.refreshUsage() } },
            Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in Task { @MainActor in self.refreshUploads() } },
        ]
    }

    // Signed in to a different drive than the one the Finder location holds (or an install from before
    // this check): remove the location, keeping files not yet uploaded in a folder macOS makes, and let
    // connect() add a fresh one. Without this Finder kept the old drive's file list under the new name.
    // Returns the folder with the old drive's unsaved files, if there were any.
    private func startOverIfAnotherDrive() async -> URL? {
        guard let base = DriveConfig.apiBase?.absoluteString, DriveConfig.domainDrive != base else { return nil }
        var kept: URL?
        defer { forgetItemTable() }
        if let folder = try? await NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData),
           let left = try? FileManager.default.contentsOfDirectory(atPath: folder.path), !left.isEmpty {
            kept = folder
        }
        DriveConfig.defaults.removeObject(forKey: "driveName")
        UserDefaults.standard.removeObject(forKey: "branding")
        UserDefaults.standard.removeObject(forKey: "brandingLogo")
        branding = nil
        logo = nil
        DriveConfig.domainDrive = base
        return kept
    }

    // When this app describes files differently from the version before (2: dates), macOS has to ask again
    // for every item: it keeps what it was told until a file changes. Once per change, no download.
    private static let itemFormat = 2
    private func reimportIfItemsChanged() async {
        guard DriveConfig.defaults.integer(forKey: "itemFormat") < Self.itemFormat, let manager else { return }
        do {
            try await manager.reimportItems(below: .rootContainer)
            DriveConfig.defaults.set(Self.itemFormat, forKey: "itemFormat")
        } catch {
            // tried again at the next start
        }
    }

    // Adds the drive to Finder (no-op if it's there) and loads the usage line.
    func connect() async {
        do {
            try await NSFileProviderManager.add(domain)
            problem = nil
            status = "Up to date"
            await refreshUsage()
            await syncNow()
            uploading = try? await manager?.globalProgress(for: .uploading)
        } catch {
            problem = "Couldn't add the drive to Finder: \(error.localizedDescription)"
        }
    }

    func syncNow() async {
        guard DriveConfig.isConfigured, let manager else { return }
        do {
            try await manager.signalEnumerator(for: .workingSet)
            lastSync = Date()
        } catch {
            // The extension reports its own errors; Finder shows them on the files.
        }
    }

    // "Check for changes now": visible for at least a second, even when the check is instant.
    func checkNow() async {
        guard !checking else { return }
        checking = true
        let started = Date()
        await syncNow()
        await refreshUsage()
        let left = 1 - Date().timeIntervalSince(started)
        if left > 0 { try? await Task.sleep(for: .seconds(left)) }
        checking = false
    }

    @Published var updating: String? // "Downloading…", "Installing…" while the app updates itself

    // Update: download the drive's Mac app (no sign-in needed), check it is signed by the same developer
    // and newer, put it in this app's place and open it. Falls back to the download in the browser.
    func updateApp() async {
        guard updating == nil, let base = DriveConfig.apiBase else { return }
        let download = base.appending(path: "download/mac")
        updating = "Downloading…"
        do {
            try await AppUpdate.install(from: download) { self.updating = $0 }
            // install() opens the new version and quits this one
        } catch {
            updating = nil
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.messageText = "Couldn't update the app"
            alert.informativeText = "\(error.localizedDescription)\n\nDownload it in your browser instead, then open install-drive.dmg and drag Connect Drive.app onto Applications."
            alert.addButton(withTitle: "Download")
            alert.addButton(withTitle: "Cancel")
            if alert.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.open(download) }
        }
    }

    // Name, colours and logo from the web Settings page; kept so the panel looks right offline too.
    func refreshBranding() async {
        if branding == nil, let saved = UserDefaults.standard.data(forKey: "branding"),
           let b = try? JSONDecoder().decode(DriveBranding.self, from: saved) {
            branding = b
            logo = UserDefaults.standard.data(forKey: "brandingLogo").flatMap(NSImage.init(data:))
        }
        guard let api = try? DriveAPI.fromConfig(), let b = try? await api.branding() else { return }
        var image: NSImage?
        var logoData: Data?
        if let path = b.logo, let data = try? await api.logo(path) { logoData = data; image = NSImage(data: data) }
        branding = b
        logo = image
        if b.name != DriveConfig.defaults.string(forKey: "driveName") {
            DriveConfig.defaults.set(b.name, forKey: "driveName")
            // Adding the domain again under the same identifier renames the Finder location.
            if DriveConfig.isConfigured { try? await NSFileProviderManager.add(domain) }
        }
        UserDefaults.standard.set(try? JSONEncoder().encode(b), forKey: "branding")
        UserDefaults.standard.set(logoData, forKey: "brandingLogo")
    }

    var driveName: String { branding?.name ?? DriveConfig.displayName }

    func refreshUsage() async {
        await refreshBranding()
        do {
            usage = try await DriveAPI.fromConfig().usage()
            problem = nil
        } catch DriveAPIError.http(let code, _) where code == 401 {
            problem = "The access key was not accepted. Sign in again in Settings."
        } catch {
            problem = "Can't reach the drive. Changes upload when the connection is back."
        }
    }

    func refreshUploads() {
        guard let p = uploading, p.totalUnitCount > 0, !p.isFinished, p.fractionCompleted < 1 else {
            if uploadText != nil { uploadText = nil; status = "Up to date" }
            return
        }
        let files = p.fileTotalCount ?? 0
        let pct = Int(p.fractionCompleted * 100)
        uploadText = files > 1 ? "Uploading \(files) files · \(pct)%" : "Uploading · \(pct)%"
        status = uploadText!
    }

    // MARK: actions

    func showInFinder() async {
        guard let manager else { return }
        if let url = try? await manager.getUserVisibleURL(for: .rootContainer) { NSWorkspace.shared.open(url) }
    }

    // Opens the drive's web page signed in as this Mac's person (a one-time code after the #), or the
    // plain page when that isn't possible (no connection; a drive behind Cloudflare Access signs in itself).
    func openWebApp() {
        guard let base = DriveConfig.apiBase else { return }
        Task {
            if let code = try? await DriveAPI.fromConfig().webSigninCode() {
                let root = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
                if let url = URL(string: "\(root)/#/signin?code=\(code)") { NSWorkspace.shared.open(url); return }
            }
            NSWorkspace.shared.open(base)
        }
    }

    // A plain window (a menu bar app has no Dock icon or main window to hang it on).
    private var settingsWindow: NSWindow?
    func openSettings() {
        if settingsWindow == nil {
            // A Form has no height of its own: without a size the window opened as a bare title bar.
            let w = NSWindow(contentViewController: NSHostingController(rootView: SettingsView().environmentObject(self)))
            w.title = "\(DriveConfig.displayName) Settings"
            w.styleMask = [.titled, .closable, .resizable]
            w.setContentSize(NSSize(width: 560, height: 560))
            w.contentMinSize = NSSize(width: 480, height: 420)
            w.isReleasedWhenClosed = false
            settingsWindow = w
        }
        NSApp.activate(ignoringOtherApps: true)
        settingsWindow?.center()
        settingsWindow?.makeKeyAndOrderFront(nil)
    }

    // Settings: a setup code (ABCD-EFGH) or an access key.
    func signIn(apiBase: URL, token: String) async -> String? {
        if token.range(of: #"^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$"#, options: .regularExpression) != nil {
            return await connect(apiBase: apiBase, setupCode: token)
        }
        let api = DriveAPI(base: apiBase, token: token)
        do {
            _ = try await api.usage()
        } catch DriveAPIError.http(let code, _) where code == 401 {
            return "That access key didn't work."
        } catch {
            return "Couldn't reach \(apiBase.host() ?? "the drive"). Check the address."
        }
        DriveConfig.apiBase = apiBase
        DriveConfig.token = token
        await start()
        return nil
    }

    func removeFromFinder() async {
        try? await NSFileProviderManager.remove(domain)
        forgetItemTable()
        status = "Removed from Finder"
    }

    // The Finder extension's identifier table and its list of own changes (ItemIDs): a fresh Finder
    // location starts from the drive as it is, not from a table that no longer matches it.
    private func forgetItemTable() {
        guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: DriveConfig.appGroup) else { return }
        for name in ["item-ids.json", "own-changes.json"] {
            try? FileManager.default.removeItem(at: group.appendingPathComponent(name))
        }
    }

    // "Open on my Mac": companydrive://open?path=<drive path> (or companyxdrive://, the name before 0.2). Finds the file in the Finder drive
    // (downloading it if needed) and opens it in its Craft app; a folder opens in Finder.
    func open(_ url: URL) async {
        guard url.scheme == "companydrive" || url.scheme == "companyxdrive" else { return }
        if url.host == "setup" { await setUp(from: url); return }
        if url.host == "settings" { openSettings(); return }
        guard url.host == "open",
              let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "path" })?.value,
              !path.isEmpty, !path.split(separator: "/").contains(".."),
              let manager else { return }
        var local: URL?
        if let found = try? await manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(path)) {
            local = found
        } else if let root = try? await manager.getUserVisibleURL(for: .rootContainer) {
            let guess = root.appendingPathComponent(path)
            if FileManager.default.fileExists(atPath: guess.path) { local = guess } else {
                NSWorkspace.shared.activateFileViewerSelecting([root])
                problem = "Couldn't find \(path) in the drive yet."
                return
            }
        }
        guard let local else { return }
        CraftApps.open(local)
    }

    // Setup link from the web app: companydrive://setup?api=<drive address>&code=ABCD-EFGH.
    // Asks first, since a link can come from anywhere: connecting to a stranger's drive would send your
    // files there.
    func setUp(from url: URL) async {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard let apiText = items.first(where: { $0.name == "api" })?.value, let api = URL(string: apiText),
              api.scheme == "https", let host = api.host(),
              let code = items.first(where: { $0.name == "code" })?.value else { return }
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Connect this Mac to the drive at \(host)?"
        alert.informativeText = "Only connect if you just clicked “Connect this Mac” on your company's drive page. Files you put in this drive will be stored there."
        alert.addButton(withTitle: "Connect")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        if let error = await connect(apiBase: api, setupCode: code) {
            problem = error
            openSettings()
        }
    }

    // First launch from a download made by "Get the Mac app": the disk image it came in, still mounted,
    // holds a hidden .setup.config with the drive's address, name and a one-time setup code (written by
    // the drive, api/src/dmgconfig.ts). Asks first, like a setup link, and offers each code once.
    // True when it connected (connect starts everything); false to start as usual.
    enum DownloadOutcome { case connected, declined, failed, noInstaller }

    func connectFromDownload() async -> DownloadOutcome {
        guard let found = DownloadConfig.find() else { return .noInstaller }
        // asked once per code while connected (updates); a Mac not connected yet is always asked
        if DriveConfig.isConfigured, DriveConfig.offeredSetupCodes.contains(found.code) { return .noInstaller }
        DriveConfig.offeredSetupCodes.append(found.code)
        // the same drive: an update of the app, nothing to ask
        if DriveConfig.isConfigured, DriveConfig.apiBase?.absoluteString == found.drive.absoluteString { return .noInstaller }
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Connect this Mac to \(found.name)?"
        var text = "This app was downloaded from \(found.drive.host() ?? found.drive.absoluteString). Files you put in this drive will be stored there."
        if DriveConfig.isConfigured, let current = DriveConfig.apiBase?.host() {
            text += "\n\nThis Mac is connected to the drive at \(current) now. It will switch drives; files not yet uploaded are kept."
        }
        alert.informativeText = text
        alert.addButton(withTitle: "Connect")
        alert.addButton(withTitle: "Not Now")
        guard alert.runModal() == .alertFirstButtonReturn else { return .declined }
        if let error = await connect(apiBase: found.drive, setupCode: found.code, eject: found.volume) {
            problem = error
            let failed = NSAlert()
            failed.alertStyle = .warning
            failed.messageText = "Couldn't connect to \(found.name)"
            failed.informativeText = error + "\n\nOn the drive's web page, choose Get the Mac app → Trouble connecting → Connect this Mac."
            failed.addButton(withTitle: "Open the Drive's Page")
            failed.addButton(withTitle: "OK")
            NSApp.activate(ignoringOtherApps: true)
            if failed.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.open(found.drive) }
            return .failed
        }
        return .connected
    }

    // Not connected and no installer open (ejected before the first launch): ask for it, and connect as
    // soon as it is opened again, from the button or by hand.
    func waitForInstaller() async {
        status = "Waiting for the installer"
        var missing = false
        while !DriveConfig.isConfigured {
            if DownloadConfig.find() != nil {
                if await connectFromDownload() == .connected { return }
                break
            }
            let alert = NSAlert()
            alert.messageText = "Open the installer to connect"
            alert.informativeText = (missing ? "install-drive.dmg isn't in your Downloads folder. Download it again from your drive's web page.\n\n" : "")
                + "This app gets your drive's address from the installer (install-drive.dmg), which was closed before the app opened. Open it again and this Mac connects.\n\nNo installer? On your drive's web page, choose Get the Mac app → Trouble connecting → Connect this Mac."
            alert.addButton(withTitle: "Open Installer")
            alert.addButton(withTitle: "Set Up by Hand")
            alert.addButton(withTitle: "Quit")
            NSApp.activate(ignoringOtherApps: true)
            // the installer opened by hand while this is shown ends it (see the mount watch)
            let watch = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didMountNotification, object: nil, queue: .main) { _ in
                if DownloadConfig.find() != nil, NSApp.modalWindow != nil { NSApp.abortModal() }
            }
            let answer = alert.runModal()
            NSWorkspace.shared.notificationCenter.removeObserver(watch)
            switch answer {
            case .alertFirstButtonReturn:
                let dmg = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads/install-drive.dmg")
                missing = !NSWorkspace.shared.open(dmg)
                if !missing {
                    for _ in 0..<60 where DownloadConfig.find() == nil { try? await Task.sleep(for: .milliseconds(500)) }
                }
            case .alertSecondButtonReturn:
                break
            case .alertThirdButtonReturn:
                NSApp.terminate(nil)
                return
            default:
                continue // .abort: the installer was opened, or a "Connect this Mac" link arrived
            }
            if answer == .alertSecondButtonReturn { break }
        }
        if !DriveConfig.isConfigured { await start() } // Settings: drive address and setup code by hand
    }

    // Trades a setup code for this Mac's own key and signs in with it.
    func connect(apiBase: URL, setupCode: String, eject installer: URL? = nil) async -> String? {
        do {
            let setup = try await DriveAPI.redeem(base: apiBase, code: setupCode, deviceName: Host.current().localizedName ?? "Mac")
            DriveConfig.apiBase = apiBase
            DriveConfig.token = setup.token
            // connected: the installer disk has done its job (Finder closes its window)
            if let installer { try? NSWorkspace.shared.unmountAndEjectDevice(at: installer) }
            await start()
            status = "Connected as \(setup.email)"
            return nil
        } catch DriveAPIError.http(let code, _) where code == 404 {
            return "That setup code is wrong, used or expired. Make a new one on the drive's web page."
        } catch {
            return "Couldn't reach \(apiBase.host() ?? "the drive"). Check the address."
        }
    }

    // Reads the spike's config.json once, so existing installs keep working.
    private func importOldConfig() {
        guard !DriveConfig.isConfigured else { return }
        // "CompanyX Drive" (this app before 0.2) kept its sign-in in another app group.
        if let old = UserDefaults(suiteName: DriveConfig.oldAppGroup),
           let base = old.string(forKey: "apiBase").flatMap(URL.init(string:)), let token = old.string(forKey: "token"), !token.isEmpty {
            DriveConfig.apiBase = base
            DriveConfig.token = token
            return
        }
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/CompanyX Drive/config.json")
        guard let data = try? Data(contentsOf: file),
              let config = try? JSONDecoder().decode([String: String].self, from: data),
              let base = config["apiBase"].flatMap(URL.init(string:)), let token = config["token"] else { return }
        DriveConfig.apiBase = base
        DriveConfig.token = token
    }
}

// MARK: - app name

// Renames this app's bundle to "<drive name>.app" in its Applications folder and opens it again from
// there. Only the file name changes: the signature covers the bundle's contents, not its name, and the
// menu bar, Activity Monitor and notifications keep the name inside the app.
// An update arrives as "Connect Drive.app" (before 0.2.12: "Company Drive.app") next to the renamed one:
// that older copy is removed, as Finder's Replace would, and so is a leftover "Company Drive.app". Nothing happens when the app runs from elsewhere (a disk image, macOS's
// read-only copy of a quarantined app) or can't write to the folder (a Mac user who isn't an admin).
enum AppName {
    // True when it renamed the app and a relaunch is on its way (stop starting up).
    @MainActor static func adopt(_ driveName: String) async -> Bool {
        let fm = FileManager.default
        let current = Bundle.main.bundleURL.standardizedFileURL
        let folder = current.deletingLastPathComponent()
        guard folder.lastPathComponent == "Applications", !current.path.contains("/AppTranslocation/"),
              fm.isWritableFile(atPath: folder.path) else { return false }
        let name = driveName.components(separatedBy: CharacterSet(charactersIn: "/:\\")).joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 60, !name.hasPrefix(".") else { return false }
        let target = folder.appendingPathComponent("\(name).app")
        guard target.lastPathComponent != current.lastPathComponent else { return false }
        if fm.fileExists(atPath: target.path) {
            // only an older (or the same) version of this app gives way
            guard let other = Bundle(url: target), other.bundleIdentifier == Bundle.main.bundleIdentifier,
                  build(other) <= build(Bundle.main) else { return false }
            do { try fm.removeItem(at: target) } catch { return false }
        }
        do { try fm.moveItem(at: current, to: target) } catch { return false }
        // the installer's name before 0.2.12, left by a Mac that never renamed it (older copies only)
        let legacy = folder.appendingPathComponent("Company Drive.app")
        if legacy.lastPathComponent != current.lastPathComponent, let other = Bundle(url: legacy),
           other.bundleIdentifier == Bundle.main.bundleIdentifier, build(other) <= build(Bundle.main) {
            try? fm.removeItem(at: legacy)
        }
        LSRegisterURL(target as CFURL, true)
        // macOS opens the renamed app (a helper process of ours would be ended with this app when it was
        // opened from Finder); the new one waits for this one to quit (waitForRenamedPredecessor)
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.arguments = relaunchArguments
        do { _ = try await NSWorkspace.shared.openApplication(at: target, configuration: config) } catch {
            return false // renamed but not reopened: carry on in this one, which runs from the new name too
        }
        NSApp.terminate(nil)
        return true
    }

    private static let afterRename = "--after-rename"
    // tells the app opened next to wait for this one to quit (waitForRenamedPredecessor)
    static var relaunchArguments: [String] { [afterRename, String(ProcessInfo.processInfo.processIdentifier)] }

    // Opened by adopt() as the renamed app: wait (up to 10 s) for the old one to quit before starting.
    static func waitForRenamedPredecessor() async {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: afterRename), i + 1 < args.count, let pid = pid_t(args[i + 1]) else { return }
        for _ in 0..<50 where kill(pid, 0) == 0 {
            try? await Task.sleep(for: .milliseconds(200))
        }
    }

    private static func build(_ bundle: Bundle) -> Int {
        Int(bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
    }
}

// MARK: - app update

enum AppUpdate {
    struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    @MainActor static func install(from url: URL, step: @escaping @MainActor (String) -> Void) async throws {
        let fm = FileManager.default
        let current = Bundle.main.bundleURL.standardizedFileURL
        guard !current.path.contains("/AppTranslocation/"), !current.path.hasPrefix("/Volumes/"),
              fm.isWritableFile(atPath: current.deletingLastPathComponent().path) else {
            throw Failure("This app can't replace itself where it is.")
        }
        let (file, response) = try await URLSession.shared.download(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure("The drive didn't send the app.") }
        let work = fm.temporaryDirectory.appendingPathComponent("drive-update-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: work, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: work) }
        let dmg = work.appendingPathComponent("install-drive.dmg")
        try fm.moveItem(at: file, to: dmg)
        step("Installing…")

        // (cleaned up by hand before reopening: NSApp.terminate ends the app before any defer runs)
        let mount = try await attach(dmg)
        let fresh = work.appendingPathComponent("new.app")
        do {
            let apps = (try? fm.contentsOfDirectory(at: mount, includingPropertiesForKeys: nil)) ?? []
            guard let found = apps.first(where: { $0.pathExtension == "app" && Bundle(url: $0)?.bundleIdentifier == Bundle.main.bundleIdentifier })
            else { throw Failure("The download doesn't hold this app.") }
            try verifySignature(found)
            guard build(of: found) > build(of: current) else { throw Failure("The drive's app isn't newer than this one.") }
            try fm.copyItem(at: found, to: fresh)
        } catch { detach(mount); throw error }
        detach(mount)
        _ = try fm.replaceItemAt(current, withItemAt: fresh)
        try? fm.removeItem(at: work)

        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.arguments = AppName.relaunchArguments
        _ = try await NSWorkspace.shared.openApplication(at: current, configuration: config)
        NSApp.terminate(nil)
    }

    // Signed by the same developer (team) as this app, with this app's identifier, and intact.
    static func verifySignature(_ app: URL) throws {
        var mine: SecCode?, info: CFDictionary?
        guard SecCodeCopySelf([], &mine) == errSecSuccess, let mine,
              SecCodeCopySigningInformation(unsafeBitCast(mine, to: SecStaticCode.self), SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String,
              let id = Bundle.main.bundleIdentifier
        else { throw Failure("This app's own signature couldn't be read.") }
        var code: SecStaticCode?, requirement: SecRequirement?
        let text = "anchor apple generic and identifier \"\(id)\" and certificate leaf[subject.OU] = \"\(team)\""
        guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess,
              SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode), requirement) == errSecSuccess
        else { throw Failure("The download isn't signed by this app's developer.") }
    }

    private static func attach(_ dmg: URL) async throws -> URL {
        let out = Pipe()
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
        p.arguments = ["attach", "-nobrowse", "-readonly", "-noautoopen", "-plist", dmg.path]
        p.standardOutput = out
        try p.run()
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        guard p.terminationStatus == 0,
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let entities = plist["system-entities"] as? [[String: Any]],
              let point = entities.compactMap({ $0["mount-point"] as? String }).first
        else { throw Failure("The download couldn't be opened.") }
        return URL(fileURLWithPath: point, isDirectory: true)
    }

    private static func detach(_ mount: URL) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
        p.arguments = ["detach", mount.path, "-quiet"]
        try? p.run()
        p.waitUntilExit()
    }

    static func build(of app: URL) -> Int {
        Int(Bundle(url: app)?.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
    }

    // Another copy of this app still running (an older one left open while a new one was installed):
    // an older or equal one is asked to quit; when a newer one runs, this one quits (returns true).
    @MainActor static func quitOtherCopies() -> Bool {
        guard let id = Bundle.main.bundleIdentifier else { return false }
        let me = ProcessInfo.processInfo.processIdentifier
        let mine = build(of: Bundle.main.bundleURL)
        for other in NSRunningApplication.runningApplications(withBundleIdentifier: id) where other.processIdentifier != me {
            let theirs = other.bundleURL.map { build(of: $0) } ?? 0
            if theirs > mine { NSApp.terminate(nil); return true }
            other.terminate()
        }
        return false
    }
}

// MARK: - app location

// Opened straight from the installer disk (or from macOS's read-only copy of it, App Translocation):
// it would stop working once the disk is ejected and never take the drive's name. Offers to copy itself
// to Applications and open from there; the copy then finds the still-open installer and connects.
enum AppLocation {
    @MainActor static func offerMoveToApplications() async -> Bool {
        let fm = FileManager.default
        let current = Bundle.main.bundleURL.standardizedFileURL
        let translocated = current.path.contains("/AppTranslocation/")
        let readOnly = (try? current.resourceValues(forKeys: [.volumeIsReadOnlyKey]))?.volumeIsReadOnly == true
        guard translocated || current.path.hasPrefix("/Volumes/") || readOnly else { return false }
        // Already in an Applications folder but still marked as downloaded (a copy made by a program, not
        // dragged in Finder), so macOS runs it from a read-only copy: clear the mark and open it from there.
        if translocated, let original = originalURL(of: current),
           original.deletingLastPathComponent().lastPathComponent == "Applications", !original.path.hasPrefix("/Volumes/") {
            clearQuarantine(original)
            await reopen(original)
            return true
        }
        let apps = URL(fileURLWithPath: "/Applications", isDirectory: true)
        let target = apps.appendingPathComponent(current.lastPathComponent)
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Move \(current.deletingPathExtension().lastPathComponent) to Applications?"
        alert.informativeText = "It's running from the installer, so it would stop working when the installer is closed. It needs to be in your Applications folder."
        guard fm.isWritableFile(atPath: apps.path) else {
            alert.informativeText += "\n\nDrag it onto Applications in the installer window, then open it from Applications."
            alert.addButton(withTitle: "Quit")
            alert.runModal()
            NSApp.terminate(nil)
            return true
        }
        alert.addButton(withTitle: "Move to Applications")
        alert.addButton(withTitle: "Quit")
        guard alert.runModal() == .alertFirstButtonReturn else { NSApp.terminate(nil); return true }
        if fm.fileExists(atPath: target.path) {
            // an older (or the same) copy gives way; a newer one is simply opened
            if let other = Bundle(url: target), other.bundleIdentifier == Bundle.main.bundleIdentifier,
               build(other) <= build(Bundle.main) {
                try? fm.removeItem(at: target)
            }
        }
        if !fm.fileExists(atPath: target.path) {
            do { try fm.copyItem(at: current, to: target); clearQuarantine(target) } catch {
                let failed = NSAlert()
                failed.messageText = "Couldn't move it to Applications"
                failed.informativeText = "Drag it onto Applications in the installer window, then open it from Applications."
                failed.runModal()
                NSApp.terminate(nil)
                return true
            }
        }
        await reopen(target)
        return true
    }

    @MainActor private static func reopen(_ app: URL) async {
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.arguments = AppName.relaunchArguments
        _ = try? await NSWorkspace.shared.openApplication(at: app, configuration: config)
        NSApp.terminate(nil)
    }

    // The copy keeps the "downloaded" mark, so macOS would run it from a read-only copy again (Finder
    // clears it when you drag the app yourself). This app passed macOS's check when it was opened.
    private static func clearQuarantine(_ app: URL) {
        _ = app.withUnsafeFileSystemRepresentation { path in path.map { removexattr($0, "com.apple.quarantine", 0) } }
    }

    // Where a read-only copy macOS made (App Translocation) really lives.
    private static func originalURL(of url: URL) -> URL? {
        guard let lib = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY),
              let sym = dlsym(lib, "SecTranslocateCreateOriginalPathForURL") else { return nil }
        typealias Original = @convention(c) (CFURL, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> Unmanaged<CFURL>?
        let original = unsafeBitCast(sym, to: Original.self)
        return original(url as CFURL, nil)?.takeRetainedValue() as URL?
    }

    private static func build(_ bundle: Bundle) -> Int {
        Int(bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
    }
}

// MARK: - download config

// The .setup.config a personalized download carries (see connectFromDownload). The file is a fixed
// 4 KB: JSON padded with spaces; an unpersonalized download keeps its placeholder, which isn't JSON.
struct DownloadConfig {
    let drive: URL
    let name: String
    let code: String
    var volume: URL? = nil // the installer disk it was read from (nil: next to the app)

    static func find() -> DownloadConfig? {
        var places = [Bundle.main.bundleURL.deletingLastPathComponent()]
        let keys: [URLResourceKey] = [.volumeIsLocalKey]
        for volume in FileManager.default.mountedVolumeURLs(includingResourceValuesForKeys: keys, options: []) ?? []
        where (try? volume.resourceValues(forKeys: Set(keys)))?.volumeIsLocal == true {
            places.append(volume)
        }
        for (i, place) in places.enumerated() {
            if var found = read(place.appendingPathComponent(".setup.config")) {
                if i > 0, place.path.hasPrefix("/Volumes/") { found.volume = place }
                return found
            }
        }
        return nil
    }

    private static func read(_ file: URL) -> DownloadConfig? {
        guard let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size == 4096,
              let data = try? Data(contentsOf: file),
              let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespaces),
              let json = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String],
              json["v"] == "1",
              let drive = json["drive"].flatMap(URL.init(string:)), drive.scheme == "https", drive.host() != nil,
              let code = json["code"], !code.isEmpty else { return nil }
        return DownloadConfig(drive: drive, name: json["name"].flatMap { $0.isEmpty ? nil : $0 } ?? "your company's drive", code: code)
    }
}

// MARK: - Craft apps

// Opens drive files in the free Craft apps by type, not the system default: Pages imports a .docx as a
// new copy each time, and those copies never save back to the drive.
enum CraftApps {
    static let byExtension: [String: String] = {
        var map: [String: String] = [:]
        for e in ["docx", "doc", "odt", "rtf", "md", "txt"] { map[e] = "WordCraft" }
        for e in ["xlsx", "xls", "ods", "csv"] { map[e] = "GridCraft" }
        for e in ["pptx", "ppt", "odp"] { map[e] = "DeckCraft" }
        for e in ["pdf"] { map[e] = "PdfCraft" }
        for e in ["png", "jpg", "jpeg", "psd", "tif", "tiff", "webp", "heic"] { map[e] = "PhotoCraft" }
        for e in ["mp4", "mov", "m4v", "fcproj"] { map[e] = "FilmCraft" }
        return map
    }()

    static func appURL(named name: String) -> URL? {
        let candidates = ["/Applications/\(name).app", NSHomeDirectory() + "/Applications/\(name).app"]
        return candidates.map(URL.init(fileURLWithPath:)).first { FileManager.default.fileExists(atPath: $0.path) }
    }

    static func app(for file: URL) -> URL? {
        byExtension[file.pathExtension.lowercased()].flatMap(appURL(named:))
    }

    static func open(_ file: URL) {
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: file.path, isDirectory: &isDir), isDir.boolValue {
            NSWorkspace.shared.open(file)
        } else if let app = app(for: file) {
            NSWorkspace.shared.open([file], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(file)
        }
    }

    // Makes the installed Craft apps the default for their file types, so a double-click in Finder
    // uses them too. Only when the person asks (button in Settings).
    static func makeDefault() async -> [String] {
        var done: [String] = []
        for (ext, name) in byExtension.sorted(by: { $0.key < $1.key }) where !["txt", "md", "csv"].contains(ext) {
            guard let app = appURL(named: name), let type = UTType(filenameExtension: ext) else { continue }
            do {
                try await NSWorkspace.shared.setDefaultApplication(at: app, toOpen: type)
                done.append(".\(ext) → \(name)")
            } catch {}
        }
        return done
    }
}

// MARK: - views

struct MenuPanel: View {
    @EnvironmentObject var drive: DriveState

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                if let logo = drive.logo {
                    Image(nsImage: logo).resizable().aspectRatio(contentMode: .fit)
                        .frame(width: 28, height: 28)
                        .padding(2)
                        .background(.white, in: RoundedRectangle(cornerRadius: 7))
                        .accessibilityHidden(true)
                } else {
                    Image(systemName: drive.menuIcon).font(.title2).foregroundStyle(.tint)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(drive.driveName).font(.headline)
                    TimelineView(.periodic(from: .now, by: 30)) { context in
                        Text(drive.statusLine(at: context.date)).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            if let problem = drive.problem {
                Text(problem).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            if let u = drive.usage {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressView(value: min(1, max(0.01, u.cost.usedOfFreePct / 100)))
                    Text(u.summary).font(.callout).fixedSize(horizontal: false, vertical: true)
                }
            }
            if let up = drive.uploading, drive.uploadText != nil {
                ProgressView(value: up.fractionCompleted)
            }
            Divider()
            Button { Task { await drive.showInFinder() } } label: { Label("Open in Finder", systemImage: "folder") }
            Button { drive.openWebApp() } label: { Label("Open the web app", systemImage: "globe") }
            if let newer = drive.newerAppOnDrive {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.down.circle.fill").foregroundStyle(.tint)
                    Text("Version \(newer) is on the drive").font(.callout)
                    Spacer()
                    if let step = drive.updating {
                        ProgressView().controlSize(.small)
                        Text(step).font(.caption).foregroundStyle(.secondary)
                    } else {
                        Button("Update") { Task { await drive.updateApp() } }.buttonStyle(.bordered).controlSize(.small)
                    }
                }
            }
            Button { Task { await drive.checkNow() } } label: {
                if drive.checking {
                    Label { Text("Checking…") } icon: { ProgressView().controlSize(.small) }
                } else {
                    Label("Check for changes now", systemImage: "arrow.clockwise")
                }
            }
            .disabled(drive.checking)
            Button { drive.openSettings() } label: { Label("Settings…", systemImage: "gearshape") }
            Divider()
            Button("Quit \(drive.driveName)") { NSApp.terminate(nil) }
            Text("Version \(DriveState.appVersion)").font(.caption).foregroundStyle(.tertiary)
        }
        .buttonStyle(.borderless)
        .padding(16)
        .frame(width: 300)
        .tint(tint)
    }

    @Environment(\.colorScheme) private var colorScheme
    // The scheme's accent on a light panel, its lighter `panel` colour on a dark one (both readable).
    private var tint: Color? {
        guard let c = drive.branding?.colors else { return nil }
        return Color(hex: colorScheme == .dark ? c.panel : c.accent)
    }
}

extension Color {
    init?(hex: String) {
        let s = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

struct SettingsView: View {
    @EnvironmentObject var drive: DriveState
    @State private var apiBase = DriveConfig.apiBase?.absoluteString ?? ""
    @State private var token = DriveConfig.token ?? ""
    @State private var message: String?
    @State private var busy = false
    @State private var startAtLogin = SMAppService.mainApp.status == .enabled
    @State private var craftResult: String?

    var body: some View {
        Form {
            Section("Sign in") {
                TextField("Drive address", text: $apiBase, prompt: Text("https://drive.company.com"))
                SecureField("Setup code or access key", text: $token)
                HStack {
                    if let message { Text(message).foregroundStyle(.red).font(.callout) }
                    Spacer()
                    Button(busy ? "Connecting…" : "Save and connect") { Task { await save() } }
                        .disabled(busy || apiBase.isEmpty || token.isEmpty)
                        .keyboardShortcut(.defaultAction)
                }
                Text("Easiest: on the drive's web page, choose Get the Mac app → Connect this Mac. Or type the drive address and a setup code from that page here.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("This Mac") {
                Toggle("Start \(drive.driveName) when I log in", isOn: $startAtLogin)
                    .onChange(of: startAtLogin) { _, on in
                        do { if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } }
                        catch { startAtLogin = SMAppService.mainApp.status == .enabled }
                    }
                HStack {
                    Text("Open documents in the Craft apps when I double-click them in Finder")
                    Spacer()
                    Button("Use Craft apps") { Task { craftResult = (await CraftApps.makeDefault()).joined(separator: ", ") } }
                }
                if let craftResult {
                    Text(craftResult.isEmpty ? "No Craft apps found in Applications." : "Done: \(craftResult)")
                        .font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    Spacer()
                    Button("Remove from Finder", role: .destructive) { Task { await drive.removeFromFinder() } }
                }
            }
            Section("About") {
                LabeledContent("App version", value: "\(DriveState.appVersion) (\(DriveState.appBuild))")
                LabeledContent("Drive version", value: drive.branding?.version ?? "—")
                if let newer = drive.newerAppOnDrive {
                    HStack {
                        Text("Version \(newer) of this app is on the drive.").font(.callout)
                        Spacer()
                        Button(drive.updating ?? "Update") { Task { await drive.updateApp() } }.disabled(drive.updating != nil)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .frame(minWidth: 480, idealWidth: 560, maxWidth: .infinity, minHeight: 420, idealHeight: 560, maxHeight: .infinity)
    }

    private func save() async {
        let trimmed = apiBase.trimmingCharacters(in: .whitespaces)
        guard let url = URL(string: trimmed.hasPrefix("http") ? trimmed : "https://\(trimmed)"), url.host() != nil else {
            message = "That address doesn't look right."
            return
        }
        busy = true
        message = await drive.signIn(apiBase: url, token: token.trimmingCharacters(in: .whitespaces))
        busy = false
    }
}
