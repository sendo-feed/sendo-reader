import SwiftUI

@main
struct SendoApp: App {
    var body: some Scene {
        WindowGroup { Inbox() }
    }
}

extension Color {
    static let sendo = Color(red: 0.06, green: 0.46, blue: 0.43)
    static let savedGold = Color(red: 0.94, green: 0.62, blue: 0.09)
}

struct Inbox: View {
    @Environment(\.colorScheme) private var colorScheme
    @State private var library = Library()
    @State private var reading: Library.Reading?
    @State private var searching = false
    @State private var showingHelp = false
    @State private var confirmReset = false
    @FocusState private var searchFocused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if searching { searchBar }
                Picker("Filter", selection: $library.scope) {
                    ForEach(Library.Scope.allCases, id: \.self) { scope in
                        Text(scope == .unread ? "Unread  \(library.unreadCount)" : scope.rawValue)
                            .tag(scope)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                Divider()
                storyList
            }
            .navigationTitle("Sendo")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 7) {
                        Image("SendoMark").resizable().frame(width: 25, height: 25)
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        Text("Sendo").font(.title3.bold())
                    }
                }
                ToolbarItem(placement: .topBarLeading) {
                    if !searching {
                        Button("Search", systemImage: "magnifyingglass") {
                            searching = true
                            searchFocused = true
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("More", systemImage: "ellipsis.circle") {
                        Button("Gestures", systemImage: "questionmark.circle") {
                            showingHelp = true
                        }
                        Button("Reset sample data", systemImage: "arrow.counterclockwise") {
                            confirmReset = true
                        }
                    }
                }
            }
            .alert("Gestures", isPresented: $showingHelp) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("一覧で右にスワイプするとスター、左にスワイプすると既読・未読を切り替えられます。本文から一覧に戻るには、画面の左端から右にスワイプします。")
            }
            .confirmationDialog("サンプルを最初の状態に戻しますか？",
                                isPresented: $confirmReset, titleVisibility: .visible) {
                Button("Reset", role: .destructive) {
                    closeSearch()
                    library = Library()
                }
                Button("Cancel", role: .cancel) {}
            }
            .navigationDestination(item: $reading) { session in
                ArticleView(library: $library, session: session)
            }
        }
        .tint(colorScheme == .dark ? .mint : .sendo)
    }

    private var storyList: some View {
        let stories = library.visible
        return List {
            ForEach(stories) { story in
                Button {
                    searchFocused = false
                    reading = library.open(story.id)
                } label: {
                    StoryRow(story: story)
                }
                .buttonStyle(.plain)
                .listRowInsets(EdgeInsets(top: 14, leading: 16, bottom: 14, trailing: 16))
                .swipeActions(edge: .leading) {
                    Button(story.isSaved ? "Unsave" : "Save",
                           systemImage: story.isSaved ? "star.slash" : "star.fill") {
                        library.toggleSaved(story.id)
                    }.tint(.orange)
                }
                .swipeActions(edge: .trailing) {
                    Button(story.isRead ? "Mark as unread" : "Mark as read",
                           systemImage: story.isRead ? "envelope" : "envelope.open") {
                        library.toggleRead(story.id)
                    }.tint(.sendo)
                }
            }
        }
        .listStyle(.plain)
        .scrollDismissesKeyboard(.immediately)
        .overlay {
            if stories.isEmpty {
                if !library.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    ContentUnavailableView("記事が見つかりません。", systemImage: "magnifyingglass")
                } else if library.scope == .saved {
                    ContentUnavailableView("保存した記事はありません。", systemImage: "star",
                        description: Text("一覧で記事を右にスワイプすると保存できます。"))
                } else {
                    ContentUnavailableView("すべて読み終えました。", systemImage: "checkmark.circle")
                }
            }
        }
    }

    private var searchBar: some View {
        HStack {
            TextField("Search", text: $library.query)
                .textFieldStyle(.roundedBorder)
                .focused($searchFocused)
                .submitLabel(.search)
                .autocorrectionDisabled()
            Button("Cancel", action: closeSearch)
        }.padding(.horizontal).padding(.top, 8)
    }

    private func closeSearch() {
        searchFocused = false
        searching = false
        library.query = ""
    }
}

private struct StoryRow: View {
    let story: Story
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    if !story.isRead {
                        Circle().fill(.tint).frame(width: 7, height: 7)
                    }
                    Text(story.source).fontWeight(.medium)
                    Text("·").accessibilityHidden(true)
                    Text(story.age)
                    if story.isSaved {
                        Image(systemName: "star.fill").foregroundStyle(Color.savedGold)
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                Text(story.title)
                    .font(.headline.weight(story.isRead ? .regular : .semibold))
                    .foregroundStyle(story.isRead ? Color.secondary : Color.primary)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
                Text(story.paragraphs.first ?? "")
                    .font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !typeSize.isAccessibilitySize {
                Cover(artwork: story.artwork)
                    .frame(width: 86, height: 86)
                    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue((story.isRead ? "既読" : "未読") + (story.isSaved ? "、保存済み" : ""))
    }
}

#Preview { Inbox() }
