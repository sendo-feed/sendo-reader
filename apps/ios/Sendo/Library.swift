// サンプルは起動ごとに元に戻す。通信と永続化はしない。
import Foundation

struct Story: Identifiable {
    enum Artwork { case coast, sound, house, moon, type, hills }
    let id: String
    let source: String
    let age: String
    let artwork: Artwork
    let title: String
    let paragraphs: [String]
    var isRead = false
    var isSaved = false
}

struct Library {
    enum Scope: String, CaseIterable {
        case all = "All", unread = "Unread", saved = "Saved"
    }

    private(set) var stories = Story.samples
    var scope: Scope = .all
    var query = ""

    var unreadCount: Int { stories.filter { !$0.isRead }.count }

    var visible: [Story] {
        let word = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return stories.filter { story in
            if scope == .unread && story.isRead { return false }
            if scope == .saved && !story.isSaved { return false }
            return word.isEmpty || ([story.title, story.source] + story.paragraphs)
                .contains { $0.localizedStandardContains(word) }
        }
    }

    // 一覧の絞り込みが変わっても、開いた時点の順で前後へ進める。
    struct Reading: Hashable {
        let ids: [Story.ID]
        let position: Int
        var current: Story.ID { ids[position] }
    }

    mutating func move(from session: Reading, by offset: Int) -> Reading? {
        let next = session.position + offset
        guard session.ids.indices.contains(next) else { return nil }
        let destination = Reading(ids: session.ids, position: next)
        markRead(destination.current)
        return destination
    }

    mutating func open(_ id: Story.ID) -> Reading? {
        let ids = visible.map(\.id)
        guard let position = ids.firstIndex(of: id) else { return nil }
        markRead(id)
        return Reading(ids: ids, position: position)
    }

    private mutating func markRead(_ id: Story.ID) {
        guard let index = stories.firstIndex(where: { $0.id == id }) else { return }
        stories[index].isRead = true
    }

    mutating func toggleRead(_ id: Story.ID) {
        guard let index = stories.firstIndex(where: { $0.id == id }) else { return }
        stories[index].isRead.toggle()
    }

    mutating func toggleSaved(_ id: Story.ID) {
        guard let index = stories.firstIndex(where: { $0.id == id }) else { return }
        stories[index].isSaved.toggle()
    }
}
