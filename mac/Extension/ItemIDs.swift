import FileProvider
import Foundation

// Stable item identifiers. macOS wants an item's identifier to stay the same when it is renamed or
// moved, but the drive only knows paths. So this Mac keeps a table path <-> identifier for every item it
// has shown to the system. A new item's identifier is its path at first sight (or a random one if that
// string is already taken); a rename or move only changes the path in the table, for a folder also the
// paths of everything inside it. The table lives in the app group container, used by the extension only.
final class ItemIDs {
    static let shared = ItemIDs()

    private var pathByID: [String: String] = [:]
    private var idByPath: [String: String] = [:]
    private let lock = NSLock()
    private let file: URL?

    private init() {
        file = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: DriveConfig.appGroup)?
            .appendingPathComponent("item-ids.json")
        if let file, let data = try? Data(contentsOf: file),
           let saved = try? JSONDecoder().decode([String: String].self, from: data) {
            pathByID = saved
            for (id, path) in saved { idByPath[path] = id }
        }
    }

    private func save() {
        guard let file, let data = try? JSONEncoder().encode(pathByID) else { return }
        try? data.write(to: file, options: .atomic)
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body()
    }

    // Identifier for a drive path ("" = root); registers it if new.
    func id(for path: String) -> NSFileProviderItemIdentifier {
        if path.isEmpty { return .rootContainer }
        return NSFileProviderItemIdentifier(locked { () -> String in
            if let id = idByPath[path] { return id }
            let id = pathByID[path] == nil ? path : "~" + UUID().uuidString
            pathByID[id] = path
            idByPath[path] = id
            save()
            return id
        })
    }

    // Identifier only if this path is already known.
    func existingID(for path: String) -> NSFileProviderItemIdentifier? {
        locked { idByPath[path].map { NSFileProviderItemIdentifier($0) } }
    }

    // Drive path for an identifier ("" = root), or nil if unknown.
    func path(for id: NSFileProviderItemIdentifier) -> String? {
        if id == .rootContainer { return "" }
        return locked { () -> String? in
            if let path = pathByID[id.rawValue] { return path }
            // Items shown before this table existed have their path as identifier: adopt them.
            let raw = id.rawValue
            guard !raw.hasPrefix("~"), raw != NSFileProviderItemIdentifier.workingSet.rawValue,
                  raw != NSFileProviderItemIdentifier.trashContainer.rawValue, idByPath[raw] == nil else { return nil }
            pathByID[raw] = raw
            idByPath[raw] = raw
            save()
            return raw
        }
    }

    // A file "a/x" -> "b/y", or a folder "a/" -> "b/" with everything inside it.
    func move(from: String, to: String) {
        locked {
            let affected = idByPath.filter { $0.key == from || (from.hasSuffix("/") && $0.key.hasPrefix(from)) }
            for (old, id) in affected {
                let new = to + old.dropFirst(from.count)
                idByPath[old] = nil
                if let clash = idByPath[new], clash != id { pathByID[clash] = nil } // stale item at the target
                idByPath[new] = id
                pathByID[id] = new
            }
            if !affected.isEmpty { save() }
        }
    }

    // Forget a path (and, for a folder, everything inside it).
    func remove(_ path: String) {
        locked {
            let gone = idByPath.filter { $0.key == path || (path.hasSuffix("/") && $0.key.hasPrefix(path)) }
            for (p, id) in gone { idByPath[p] = nil; pathByID[id] = nil }
            if !gone.isEmpty { save() }
        }
    }
}
