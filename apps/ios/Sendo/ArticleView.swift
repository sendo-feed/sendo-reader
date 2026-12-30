import SwiftUI

struct ArticleView: View {
    @Binding var library: Library
    @State var session: Library.Reading
    @State private var largeText = false

    var body: some View {
        if let story = library.stories.first(where: { $0.id == session.current }) {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Cover(artwork: story.artwork)
                        .frame(height: 192)
                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                    Text(story.source + "  ·  " + story.age)
                        .font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                    Text(story.title)
                        .font(.title.bold())
                        .lineSpacing(4)
                    ForEach(story.paragraphs.indices, id: \.self) { index in
                        Text(story.paragraphs[index])
                            .font(largeText ? .title3 : .body)
                            .lineSpacing(8)
                            .textSelection(.enabled)
                    }
                }
                .padding(20)
                .frame(maxWidth: 680)
                .frame(maxWidth: .infinity)
            }
            .id(story.id)
            .navigationTitle("\(session.position + 1) / \(session.ids.count)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(largeText ? "Standard text" : "Large text",
                           systemImage: "textformat.size") { largeText.toggle() }
                }
                ToolbarItemGroup(placement: .bottomBar) {
                    Button(story.isRead ? "Mark as unread" : "Mark as read",
                           systemImage: story.isRead ? "envelope.open" : "envelope.badge") {
                        library.toggleRead(story.id)
                    }
                    Spacer()
                    Button(story.isSaved ? "Unsave" : "Save",
                           systemImage: story.isSaved ? "star.fill" : "star") {
                        library.toggleSaved(story.id)
                    }
                    .foregroundStyle(story.isSaved ? AnyShapeStyle(Color.savedGold) : AnyShapeStyle(.tint))
                    .sensoryFeedback(.selection, trigger: story.isSaved)
                    Spacer()
                    Button("Previous", systemImage: "chevron.up") {
                        if let previous = library.move(from: session, by: -1) { session = previous }
                    }.disabled(session.position == 0)
                    Spacer()
                    Button("Next", systemImage: "chevron.down") {
                        if let next = library.move(from: session, by: 1) { session = next }
                    }.disabled(session.position == session.ids.count - 1)
                }
            }
        }
    }
}
