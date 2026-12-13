import FileProvider
import UniformTypeIdentifiers
import os

// One file or folder of the drive, at a drive path ("Sales/Q1 plan.docx"; folders end in "/").
// Its identifier comes from ItemIDs, so it survives renames and moves.
final class FileProviderItem: NSObject, NSFileProviderItem {
    let path: String
    let itemIdentifier: NSFileProviderItemIdentifier
    let parentItemIdentifier: NSFileProviderItemIdentifier
    let filename: String
    let isFolder: Bool
    let size: Int64?
    let modified: Date?
    let etag: String

    init(path: String, isFolder: Bool, size: Int64? = nil, modified: Date? = nil, etag: String = "") {
        self.path = path
        self.itemIdentifier = ItemIDs.shared.id(for: path)
        self.parentItemIdentifier = path.isEmpty ? .rootContainer : ItemIDs.shared.id(for: FileProviderItem.parentPath(of: path))
        self.filename = path.isEmpty ? DriveConfig.displayName : FileProviderItem.name(ofPath: path)
        self.isFolder = isFolder
        self.size = size
        self.modified = modified
        self.etag = etag
    }

    static var root: FileProviderItem { FileProviderItem(path: "", isFolder: true) }

    // "Sales/2027/plan.docx" -> "Sales/2027/", "Sales/" -> "", "a.txt" -> "".
    static func parentPath(of path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        guard let slash = trimmed.lastIndex(of: "/") else { return "" }
        return String(trimmed[...slash])
    }

    static func folder(_ f: DriveFolder) -> FileProviderItem { FileProviderItem(path: f.path, isFolder: true) }

    static func file(_ f: DriveFile) -> FileProviderItem {
        FileProviderItem(path: f.path, isFolder: false, size: f.size,
                         modified: DriveDate.parse(f.modified), etag: f.etag)
    }

    // An item as the change log describes it (file or folder, after a save, move or new folder).
    static func from(change c: DriveChange) -> FileProviderItem {
        let isFolder = c.path.hasSuffix("/")
        return FileProviderItem(path: c.path, isFolder: isFolder, size: isFolder ? nil : c.size,
                                modified: DriveDate.parse(c.at), etag: c.etag ?? "")
    }

    static func name(ofPath path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    // The drive path for a name inside a parent item; nil if the parent is unknown.
    static func path(name: String, in parent: NSFileProviderItemIdentifier, folder: Bool) -> String? {
        guard let prefix = ItemIDs.shared.path(for: parent) else { return nil }
        return prefix + name + (folder ? "/" : "")
    }

    var contentType: UTType {
        isFolder ? .folder : (UTType(filenameExtension: (filename as NSString).pathExtension) ?? .data)
    }

    // Open, save, rename, move and delete. Deleting sends the file to the drive's own Trash (30 days).
    var capabilities: NSFileProviderItemCapabilities {
        if itemIdentifier == .rootContainer { return [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems] }
        return isFolder
            ? [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems, .allowsRenaming, .allowsReparenting, .allowsDeleting]
            : [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting]
    }

    var documentSize: NSNumber? { size.map { NSNumber(value: $0) } }
    var contentModificationDate: Date? { modified }
    var itemVersion: NSFileProviderItemVersion {
        // the date is part of the metadata version, so Finder takes a corrected date for files it already has
        NSFileProviderItemVersion(contentVersion: Data(etag.utf8),
                                  metadataVersion: Data("\(etag)|\(path)|\(modified?.timeIntervalSince1970 ?? 0)".utf8))
    }
}

// Dates from the drive: ISO 8601 with or without fractions of a second (a date that didn't parse showed as
// 1 January 1970 in Finder), or SQLite's "2026-12-13 04:37:56".
private let dateLog = Logger(subsystem: "dev.ruy.companydrive", category: "dates")

enum DriveDate {
    private static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
    static func parse(_ s: String?) -> Date? {
        guard let s, !s.isEmpty else { return nil }
        if let d = withFraction.date(from: s) ?? plain.date(from: s) { return d }
        let t = s.replacingOccurrences(of: " ", with: "T")
        let z = t.hasSuffix("Z") ? t : t + "Z"
        if let d = withFraction.date(from: z) ?? plain.date(from: z) { return d }
        dateLog.error("unreadable date from the drive: \(s, privacy: .public)")
        return nil
    }
}
