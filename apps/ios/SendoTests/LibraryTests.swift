import XCTest
@testable import Sendo

final class LibraryTests: XCTestCase {
    func testUnreadQueueSurvivesReadingAndGoingBack() throws {
        var library = Library()
        library.scope = .unread
        let ids = library.visible.map(\.id)
        let session = try XCTUnwrap(library.open(try XCTUnwrap(ids.first)))
        XCTAssertEqual(session.ids, ids)
        XCTAssertEqual(library.visible.map(\.id), Array(ids.dropFirst()))
        XCTAssertNil(library.move(from: session, by: -1))
        let next = try XCTUnwrap(library.move(from: session, by: 1))
        XCTAssertEqual(library.move(from: next, by: -1), session)
        XCTAssertEqual(library.unreadCount, ids.count - 2)
        library.toggleRead(session.current)
        XCTAssertEqual(library.visible.first?.id, session.current)
    }

    func testSavedAndReadAreIndependent() throws {
        var library = Library()
        let story = try XCTUnwrap(library.visible.first { !$0.isSaved && !$0.isRead })
        let count = library.unreadCount
        library.toggleSaved(story.id)
        XCTAssertEqual(library.unreadCount, count)
        library.scope = .saved
        let session = try XCTUnwrap(library.open(story.id))
        XCTAssertTrue(library.visible.contains { $0.id == story.id && $0.isRead })
        library.toggleSaved(session.current)
        XCTAssertFalse(library.visible.contains { $0.id == story.id })
        XCTAssertEqual(library.unreadCount, count - 1)
        library = Library()
        XCTAssertEqual(library.unreadCount, count)
        XCTAssertFalse(library.visible.contains { $0.id == story.id && $0.isSaved })
    }

    func testSearchAndEndOfQueue() throws {
        var library = Library()
        let first = try XCTUnwrap(library.visible.first)
        library.query = "存在しない記事のタイトル"
        XCTAssertTrue(library.visible.isEmpty)
        XCTAssertNil(library.open(first.id))
        library.query = try XCTUnwrap(first.paragraphs.last)
        let session = try XCTUnwrap(library.open(first.id))
        XCTAssertEqual(session.ids, [first.id])
        XCTAssertNil(library.move(from: session, by: 1))
        library.query = "  "
        library.scope = .unread
        for story in library.visible { library.toggleRead(story.id) }
        XCTAssertEqual(library.unreadCount, 0)
        XCTAssertTrue(library.visible.isEmpty)
    }
}
