import Foundation

// Shared settings between the app and the File Provider extension, kept in the app group.
enum DriveConfig {
    static let appGroup = "7X36HVTXYB.dev.ruy.companydrive"
    static let oldAppGroup = "7X36HVTXYB.dev.ruy.companyxdrive" // "CompanyX Drive", before 0.2
    static let domainID = "drive"
    // The app's own name. The Finder location takes the drive's name from its Settings page
    // ("SodaPop Drive"), saved here as `driveName`; this is only the fallback.
    static let appName = "Company Drive"
    static var displayName: String { defaults.string(forKey: "driveName") ?? appName }

    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup)! }

    static var apiBase: URL? {
        get { defaults.string(forKey: "apiBase").flatMap(URL.init(string:)) }
        set { defaults.set(newValue?.absoluteString, forKey: "apiBase") }
    }

    // Access key (dev token) until sign-in with the work email (Cloudflare Access) is built.
    static var token: String? {
        get { defaults.string(forKey: "token") }
        set { defaults.set(newValue, forKey: "token") }
    }

    static var isConfigured: Bool { apiBase != nil && !(token ?? "").isEmpty }

    // The drive the Finder location was made for. When the app signs in to another drive, the location
    // starts over: its cached files and sync position belong to the old drive.
    static var domainDrive: String? {
        get { defaults.string(forKey: "domainDrive") }
        set { defaults.set(newValue, forKey: "domainDrive") }
    }
    // Setup codes found in downloads and already offered, so a still-mounted download asks once.
    static var offeredSetupCodes: [String] {
        get { defaults.stringArray(forKey: "offeredSetupCodes") ?? [] }
        set { defaults.set(Array(newValue.suffix(20)), forKey: "offeredSetupCodes") }
    }
}

// Files the drive never stores (the API refuses them too): macOS, Windows and Office helper files,
// and the drive's own reserved folders at the top.
enum DriveNames {
    static func isHelperFile(_ name: String) -> Bool {
        name == ".DS_Store" || name.hasPrefix("._") || name == "Thumbs.db" || name == "desktop.ini"
            || name.hasPrefix(".~lock.") || name.hasPrefix("~$")
    }
    static func isExcluded(path: String) -> Bool {
        let parts = path.split(separator: "/").map(String.init)
        if let first = parts.first, ["_versions", "_system", ".r2-explorer"].contains(first) { return true }
        return parts.contains(where: isHelperFile)
    }
}

struct DriveFolder: Decodable { let path: String; let name: String }
struct DriveFile: Decodable { let path: String; let name: String; let size: Int64; let modified: String; let etag: String }
struct DriveListing: Decodable { let prefix: String; let folders: [DriveFolder]; let files: [DriveFile]; let cursor: String? }
private struct SignedLink: Decodable { let url: String }
private struct UploadLink: Decodable { let url: String; let uploadId: String }

// One row of the change log.
struct DriveChange: Decodable {
    let id: Int
    let path: String
    let action: String // save, delete, restore, move, folder
    let email: String
    let size: Int64?
    let etag: String?
    let conflict: Int?
    let from_path: String?
    let at: String
}
private struct ChangeEnvelope: Decodable { let change: DriveChange }
private struct CommitResult: Decodable { let change: DriveChange; let conflict: Bool }
private struct ChangesSince: Decodable { let changes: [DriveChange]; let latest: Int }

struct DriveUsage: Decodable {
    struct Cost: Decodable { let totalUsd: Double; let usedOfFreePct: Double; let freeGb: Double }
    struct Storage: Decodable { let totalBytes: Int64 }
    let summary: String
    let cost: Cost
    let storage: Storage
}

struct DriveBranding: Codable, Equatable {
    struct Colors: Codable, Equatable { let accent: String; let panel: String }
    let name: String
    let company: String
    let colors: Colors
    let logo: String?
    let version: String? // the drive's version, which is also the Mac app version it hands out
}

enum DriveAPIError: Error {
    case notConfigured
    case http(Int, String)
    case badResponse

    var status: Int? { if case .http(let s, _) = self { return s } else { return nil } }
}

// Talks to the company drive API (api/ in this repo).
struct DriveAPI {
    let base: URL
    let token: String

    static func fromConfig() throws -> DriveAPI {
        guard let base = DriveConfig.apiBase, let token = DriveConfig.token, !token.isEmpty else { throw DriveAPIError.notConfigured }
        return DriveAPI(base: base, token: token)
    }

    private func request(_ path: String, method: String = "GET", body: [String: Any]? = nil) -> URLRequest {
        var req = URLRequest(url: URL(string: path, relativeTo: base)!)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 60
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        return req
    }

    private func send<T: Decodable>(_ req: URLRequest, as type: T.Type) async throws -> T {
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw DriveAPIError.badResponse }
        guard http.statusCode == 200 else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String ?? ""
            throw DriveAPIError.http(http.statusCode, message)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func query(_ path: String, _ items: [String: String]) -> String {
        var comps = URLComponents(string: path)!
        comps.queryItems = items.map { URLQueryItem(name: $0.key, value: $0.value) }
        return comps.string!
    }

    // Lists one folder ("" = root, else "Sales/"), following pages.
    func list(prefix: String) async throws -> (folders: [DriveFolder], files: [DriveFile]) {
        var folders: [DriveFolder] = [], files: [DriveFile] = []
        var cursor: String? = nil
        repeat {
            var items = ["prefix": prefix]
            if let cursor { items["cursor"] = cursor }
            let page = try await send(request(query("api/v1/files", items)), as: DriveListing.self)
            folders += page.folders
            files += page.files
            cursor = page.cursor
        } while cursor != nil
        return (folders, files)
    }

    // Downloads a file through a signed link into a temporary file.
    func download(path: String) async throws -> URL {
        let link = try await send(request("api/v1/download-url", method: "POST", body: ["path": path]), as: SignedLink.self)
        let (tmp, response) = try await URLSession.shared.download(from: URL(string: link.url)!)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw DriveAPIError.badResponse }
        return tmp
    }

    // Saves a file: staging upload straight to R2 (with progress), then "commit". baseEtag = the
    // version this Mac had; if someone else saved since, the server keeps both and says conflict.
    func save(path: String, file: URL, baseEtag: String?, progress: Progress?) async throws -> (change: DriveChange, conflict: Bool) {
        let link = try await send(request("api/v1/upload-url", method: "POST", body: ["path": path]), as: UploadLink.self)
        var put = URLRequest(url: URL(string: link.url)!)
        put.httpMethod = "PUT"
        put.timeoutInterval = 3600
        let status: Int = try await withCheckedThrowingContinuation { cont in
            let task = URLSession.shared.uploadTask(with: put, fromFile: file) { _, response, error in
                if let error { cont.resume(throwing: error); return }
                cont.resume(returning: (response as? HTTPURLResponse)?.statusCode ?? 0)
            }
            progress?.addChild(task.progress, withPendingUnitCount: 90)
            task.resume()
        }
        guard status == 200 else { throw DriveAPIError.http(status, "upload failed") }
        var body: [String: Any] = ["path": path, "uploadId": link.uploadId]
        if let baseEtag, !baseEtag.isEmpty { body["baseEtag"] = baseEtag }
        let result = try await send(request("api/v1/commit", method: "POST", body: body), as: CommitResult.self)
        if let progress { progress.completedUnitCount = progress.totalUnitCount }
        return (result.change, result.conflict)
    }

    func createFolder(path: String) async throws -> DriveChange {
        try await send(request("api/v1/folder", method: "POST", body: ["path": path]), as: ChangeEnvelope.self).change
    }

    func move(from: String, to: String) async throws -> DriveChange {
        try await send(request("api/v1/move", method: "POST", body: ["from": from, "to": to]), as: ChangeEnvelope.self).change
    }

    @discardableResult
    func delete(path: String) async throws -> DriveChange {
        try await send(request("api/v1/delete", method: "POST", body: ["path": path]), as: ChangeEnvelope.self).change
    }

    @discardableResult
    func deleteFolder(path: String) async throws -> DriveChange {
        try await send(request("api/v1/delete-folder", method: "POST", body: ["path": path]), as: ChangeEnvelope.self).change
    }

    // Changes since #after, oldest first, and the newest change id.
    func changes(after: Int, limit: Int = 500) async throws -> (changes: [DriveChange], latest: Int) {
        let r = try await send(request(query("api/v1/changes", ["after": String(after), "limit": String(limit)])), as: ChangesSince.self)
        return (r.changes, r.latest)
    }

    // Trades a one-time setup code (from the web app) for this Mac's own key. No sign-in needed.
    struct Setup: Decodable { let token: String; let email: String; let drive: String; let apiBase: String }
    static func redeem(base: URL, code: String, deviceName: String) async throws -> Setup {
        var req = URLRequest(url: URL(string: "api/v1/setup/redeem", relativeTo: base)!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["code": code, "name": deviceName])
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw DriveAPIError.badResponse }
        guard http.statusCode == 200 else { throw DriveAPIError.http(http.statusCode, "setup code not accepted") }
        return try JSONDecoder().decode(Setup.self, from: data)
    }

    // A one-time code (60 s) the web page trades for a browser key: "Open the web app" signs it in.
    struct SigninCode: Decodable { let code: String }
    func webSigninCode() async throws -> String {
        try await send(request("api/v1/web-signin", method: "POST", body: [:]), as: SigninCode.self).code
    }

    func usage() async throws -> DriveUsage {
        try await send(request("api/v1/usage"), as: DriveUsage.self)
    }

    // The look an admin set on the web Settings page: name, company line, colours, logo.
    func branding() async throws -> DriveBranding {
        try await send(request("api/v1/branding"), as: DriveBranding.self)
    }

    func logo(_ path: String) async throws -> Data {
        let (data, response) = try await URLSession.shared.data(for: request(path))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw DriveAPIError.badResponse }
        return data
    }
}
