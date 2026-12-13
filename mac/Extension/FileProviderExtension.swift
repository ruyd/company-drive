import FileProvider
import UniformTypeIdentifiers
import os

private let log = Logger(subsystem: "dev.ruy.companydrive", category: "extension")

// The File Provider extension: macOS asks it for items, folder listings and file contents, hands it
// every save, new file, rename, move and delete made in Finder or in an app, and shows the drive in
// Finder's sidebar like iCloud Drive. All of it goes through the drive API (api/).
//
// Items are drive paths ("Sales/Q1 plan.docx", folders end in "/") behind stable identifiers (ItemIDs). Changes made elsewhere
// (the web app, another Mac) come in through the working set: "changes since #N" from the API. The
// menu bar app nudges the system to ask for them every 30 seconds.
final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension {
    let domain: NSFileProviderDomain

    required init(domain: NSFileProviderDomain) {
        self.domain = domain
        super.init()
        log.info("extension started for domain \(domain.identifier.rawValue, privacy: .public)")
    }

    func invalidate() {}

    // MARK: reading

    func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
              completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        if identifier == .rootContainer {
            completionHandler(FileProviderItem.root, nil)
            return Progress()
        }
        if identifier == .trashContainer || identifier == .workingSet {
            completionHandler(nil, NSFileProviderError(.noSuchItem))
            return Progress()
        }
        guard let path = ItemIDs.shared.path(for: identifier) else {
            completionHandler(nil, NSFileProviderError(.noSuchItem))
            return Progress()
        }
        Task {
            do {
                completionHandler(try await lookUp(path), nil)
            } catch {
                log.error("item(\(identifier.rawValue, privacy: .public)) failed: \(String(describing: error), privacy: .public)")
                completionHandler(nil, fpError(error))
            }
        }
        return Progress()
    }

    // Finds one item by listing its parent folder.
    private func lookUp(_ path: String) async throws -> FileProviderItem {
        let listing = try await DriveAPI.fromConfig().list(prefix: FileProviderItem.parentPath(of: path))
        if let f = listing.files.first(where: { $0.path == path }) { return FileProviderItem.file(f) }
        if let d = listing.folders.first(where: { $0.path == path }) { return FileProviderItem.folder(d) }
        throw NSFileProviderError(.noSuchItem)
    }

    func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?,
                       request: NSFileProviderRequest,
                       completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        guard let path = ItemIDs.shared.path(for: itemIdentifier) else {
            completionHandler(nil, nil, NSFileProviderError(.noSuchItem))
            return progress
        }
        Task {
            do {
                let item = try await lookUp(path)
                let tmp = try await DriveAPI.fromConfig().download(path: path)
                log.info("downloaded \(path, privacy: .public)")
                progress.completedUnitCount = 1
                completionHandler(tmp, item, nil)
            } catch {
                log.error("fetch(\(path, privacy: .public)) failed: \(String(describing: error), privacy: .public)")
                completionHandler(nil, nil, fpError(error))
            }
        }
        return progress
    }

    // MARK: writing

    func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
                    options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 100)
        let type = itemTemplate.contentType ?? .data
        let isFolder = type.conforms(to: .folder) && !type.conforms(to: .package)
        guard let path = FileProviderItem.path(name: itemTemplate.filename, in: itemTemplate.parentItemIdentifier, folder: isFolder) else {
            completionHandler(nil, [], false, NSFileProviderError(.noSuchItem))
            return progress
        }

        // Helper files, packages (.app, .pages bundles: folders posing as files) and links stay on this Mac.
        if DriveNames.isExcluded(path: path) || type.conforms(to: .package) || type.conforms(to: .symbolicLink) {
            log.info("kept local only: \(path, privacy: .public)")
            completionHandler(nil, [], false, NSFileProviderError(.excludedFromSync))
            return progress
        }
        Task {
            do {
                let api = try DriveAPI.fromConfig()
                if isFolder {
                    do {
                        let change = try await api.createFolder(path: path)
                        ItemIDs.shared.noteOwn(change)
                        completionHandler(FileProviderItem.from(change: change), [], false, nil)
                    } catch let e as DriveAPIError where e.status == 409 && options.contains(.mayAlreadyExist) {
                        completionHandler(try await lookUp(path), [], false, nil)
                    }
                    log.info("new folder \(path, privacy: .public)")
                    return
                }
                let file = try url ?? emptyFile()
                let (change, _) = try await api.save(path: path, file: file, baseEtag: nil, progress: progress)
                ItemIDs.shared.noteOwn(change)
                log.info("new file \(path, privacy: .public)")
                completionHandler(FileProviderItem.from(change: change), [], false, nil)
            } catch {
                log.error("create(\(path, privacy: .public)) failed: \(String(describing: error), privacy: .public)")
                completionHandler(nil, [], false, fpError(error))
            }
        }
        return progress
    }

    func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion,
                    changedFields: NSFileProviderItemFields, contents newContents: URL?,
                    options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 100)
        guard let oldPath = ItemIDs.shared.path(for: item.itemIdentifier) else {
            completionHandler(nil, [], false, NSFileProviderError(.noSuchItem))
            return progress
        }
        let isFolder = oldPath.hasSuffix("/")
        Task {
            do {
                let api = try DriveAPI.fromConfig()
                var path = oldPath
                var latest: DriveChange?

                // Rename or move: item carries the new name and parent.
                if changedFields.contains(.filename) || changedFields.contains(.parentItemIdentifier) {
                    guard let newPath = FileProviderItem.path(name: item.filename, in: item.parentItemIdentifier, folder: isFolder) else {
                        throw NSFileProviderError(.noSuchItem)
                    }
                    if newPath != oldPath {
                        if DriveNames.isExcluded(path: newPath) { throw NSFileProviderError(.excludedFromSync) }
                        latest = try await api.move(from: oldPath, to: newPath)
                        ItemIDs.shared.noteOwn(latest)
                        ItemIDs.shared.move(from: oldPath, to: newPath) // same identifier, new path
                        path = newPath
                        log.info("moved \(oldPath, privacy: .public) -> \(newPath, privacy: .public)")
                    }
                }

                // New contents: a save. baseVersion is the version this Mac edited, so the server can
                // tell if someone else saved in between (it then keeps both).
                if changedFields.contains(.contents), !isFolder, let url = newContents {
                    let baseEtag = String(data: version.contentVersion, encoding: .utf8)
                    let (change, conflict) = try await api.save(path: path, file: url, baseEtag: baseEtag, progress: progress)
                    ItemIDs.shared.noteOwn(change)
                    latest = change
                    log.info("saved \(path, privacy: .public)\(conflict ? " (over someone else's change; both kept)" : "", privacy: .public)")
                }

                if let latest, latest.path == path, !(isFolder && latest.action == "move") {
                    completionHandler(FileProviderItem.from(change: latest), [], false, nil)
                } else {
                    // Only metadata changed here (dates, tags), or a folder moved: describe it as it now is.
                    completionHandler(FileProviderItem(
                        path: path, isFolder: isFolder,
                        size: item.documentSize??.int64Value, modified: item.contentModificationDate ?? nil,
                        etag: String(data: version.contentVersion, encoding: .utf8) ?? ""), [], false, nil)
                }
            } catch {
                log.error("modify(\(oldPath, privacy: .public)) failed: \(String(describing: error), privacy: .public)")
                completionHandler(nil, [], false, fpError(error))
            }
        }
        return progress
    }

    func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion,
                    options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (Error?) -> Void) -> Progress {
        guard let path = ItemIDs.shared.path(for: identifier) else {
            completionHandler(nil) // never on the drive
            return Progress()
        }
        Task {
            do {
                let api = try DriveAPI.fromConfig()
                let change = path.hasSuffix("/") ? try await api.deleteFolder(path: path) : try await api.delete(path: path)
                ItemIDs.shared.noteOwn(change)
                ItemIDs.shared.remove(path)
                log.info("deleted \(path, privacy: .public) (in the drive's Trash)")
                completionHandler(nil)
            } catch let e as DriveAPIError where e.status == 404 {
                ItemIDs.shared.remove(path)
                completionHandler(nil) // already gone
            } catch {
                log.error("delete(\(path, privacy: .public)) failed: \(String(describing: error), privacy: .public)")
                completionHandler(fpError(error))
            }
        }
        return Progress()
    }

    // MARK: listing and changes

    func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier,
                    request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        if containerItemIdentifier == .workingSet { return WorkingSetEnumerator() }
        if containerItemIdentifier == .trashContainer { throw NSFileProviderError(.noSuchItem) }
        guard let prefix = ItemIDs.shared.path(for: containerItemIdentifier), prefix.isEmpty || prefix.hasSuffix("/") else {
            throw NSFileProviderError(.noSuchItem)
        }
        return FolderEnumerator(identifier: containerItemIdentifier)
    }

    private func emptyFile() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: url)
        return url
    }
}

// API and network errors in the words the system understands (it retries the retryable ones).
func fpError(_ error: Error) -> Error {
    if error is NSFileProviderError { return error }
    if case DriveAPIError.notConfigured = error { return NSFileProviderError(.notAuthenticated) }
    if let e = error as? DriveAPIError, let status = e.status {
        switch status {
        case 401, 403: return NSFileProviderError(.notAuthenticated)
        case 404: return NSFileProviderError(.noSuchItem)
        case 409: return NSFileProviderError(.filenameCollision)
        case 400, 413: return NSFileProviderError(.cannotSynchronize)
        default: return NSFileProviderError(.serverUnreachable)
        }
    }
    return NSFileProviderError(.serverUnreachable)
}

// The newest change id, as a sync anchor.
private func latestAnchor() async -> NSFileProviderSyncAnchor? {
    guard let latest = try? await DriveAPI.fromConfig().changes(after: Int(Int32.max), limit: 1).latest else { return nil }
    return NSFileProviderSyncAnchor(Data(String(latest).utf8))
}

// Lists one folder from the API. Its changes arrive through the working set.
final class FolderEnumerator: NSObject, NSFileProviderEnumerator {
    let identifier: NSFileProviderItemIdentifier
    init(identifier: NSFileProviderItemIdentifier) { self.identifier = identifier }
    private var prefix: String { ItemIDs.shared.path(for: identifier) ?? "" }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        guard ItemIDs.shared.path(for: identifier) != nil else {
            observer.finishEnumeratingWithError(NSFileProviderError(.noSuchItem))
            return
        }
        let prefix = self.prefix
        Task {
            do {
                let listing = try await DriveAPI.fromConfig().list(prefix: prefix)
                let items: [NSFileProviderItem] = listing.folders.map(FileProviderItem.folder) + listing.files.map(FileProviderItem.file)
                log.info("listed \(prefix, privacy: .public): \(items.count) items")
                observer.didEnumerate(items)
                observer.finishEnumerating(upTo: nil)
            } catch {
                log.error("list(\(prefix, privacy: .public)) failed: \(String(describing: error), privacy: .public)")
                observer.finishEnumeratingWithError(fpError(error))
            }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        Task { observer.finishEnumeratingChanges(upTo: await latestAnchor() ?? anchor, moreComing: false) }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        Task { completionHandler(await latestAnchor()) }
    }
}

// Changes from everywhere (web app, other Macs, this Mac) since the last anchor, from the change log.
final class WorkingSetEnumerator: NSObject, NSFileProviderEnumerator {
    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        observer.finishEnumerating(upTo: nil)
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        guard let after = Int(String(data: anchor.rawValue, encoding: .utf8) ?? "") else {
            observer.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
            return
        }
        Task {
            do {
                let limit = 500
                let (changes, _) = try await DriveAPI.fromConfig().changes(after: after, limit: limit)
                let (updated, deleted) = WorkingSetEnumerator.replay(changes)
                if !deleted.isEmpty { observer.didDeleteItems(withIdentifiers: deleted.map { NSFileProviderItemIdentifier($0) }) }
                if !updated.isEmpty { observer.didUpdate(Array(updated.values)) }
                let next = changes.last?.id ?? after
                if !changes.isEmpty { log.info("changes \(after)→\(next): \(updated.count) updated, \(deleted.count) deleted") }
                observer.finishEnumeratingChanges(upTo: NSFileProviderSyncAnchor(Data(String(next).utf8)), moreComing: changes.count == limit)
            } catch {
                log.error("changes since \(after) failed: \(String(describing: error), privacy: .public)")
                observer.finishEnumeratingWithError(fpError(error))
            }
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        Task { completionHandler(await latestAnchor()) }
    }

    // Replays changes in order, keeping the identifier table in step; the last word on each item wins.
    // A move keeps the item's identifier (for a folder, its contents' too), so nothing is downloaded again.
    static func replay(_ changes: [DriveChange]) -> (updated: [String: FileProviderItem], deleted: Set<String>) {
        let ids = ItemIDs.shared
        var updated: [String: FileProviderItem] = [:]
        var deleted = Set<String>()
        // this Mac's own changes are already applied here (see ItemIDs.noteOwn)
        for c in changes where !DriveNames.isExcluded(path: c.path) && !ids.isOwn(c) {
            switch c.action {
            case "delete":
                if let id = ids.existingID(for: c.path)?.rawValue {
                    updated[id] = nil
                    deleted.insert(id)
                    ids.remove(c.path)
                }
            case "move":
                if let from = c.from_path { ids.move(from: from, to: c.path) }
                fallthrough
            default: // save, restore, folder, move
                let item = FileProviderItem.from(change: c)
                deleted.remove(item.itemIdentifier.rawValue)
                updated[item.itemIdentifier.rawValue] = item
            }
        }
        return (updated, deleted)
    }
}
