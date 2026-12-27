import AppIntents
import Foundation

// Compiled into the app target by plugins/withIosAppShortcuts.cjs: iOS reads App Shortcuts only
// from the app's own metadata, which a CocoaPods static library never contributes.

enum T3LaunchInbox {
  static let key = "T3PendingLaunchHref"
  static let notification = Notification.Name("T3PendingLaunchHref")

  static func post(_ href: String) {
    UserDefaults.standard.set(["href": href, "at": Date().timeIntervalSince1970], forKey: key)
    NotificationCenter.default.post(name: notification, object: nil)
  }
}

enum T3FireQueueStore {
  static let notification = Notification.Name("T3FireAndForgetQueueChanged")

  private struct QueuedEntry: Codable {
    let id: String
    let commandId: String
    let threadId: String
    let messageId: String
    let firedAt: String
    let source: String
    let status: String
    let text: String
  }

  static func enqueueText(_ text: String, source: String) throws {
    let fm = FileManager.default
    guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
      throw CocoaError(.fileNoSuchFile)
    }
    let queueDir = docs
      .appendingPathComponent("fire-and-forget", isDirectory: true)
      .appendingPathComponent("queue", isDirectory: true)
    try fm.createDirectory(at: queueDir, withIntermediateDirectories: true)

    let id = UUID().uuidString.lowercased()
    let entry = QueuedEntry(
      id: id,
      commandId: "fire:\(id)",
      threadId: UUID().uuidString.lowercased(),
      messageId: UUID().uuidString.lowercased(),
      firedAt: ISO8601DateFormatter().string(from: Date()),
      source: source,
      status: "pending",
      text: text
    )
    let data = try JSONEncoder().encode(entry)
    let target = queueDir.appendingPathComponent("\(id).json")
    try data.write(to: target, options: .atomic)
    NotificationCenter.default.post(name: notification, object: nil)
  }
}

@available(iOS 16.0, *)
struct T3FireAndForgetIntent: AppIntent {
  static let title: LocalizedStringResource = "Fire and Forget"
  static let description = IntentDescription(
    "Saves a message on device and sends it to your agent now or when back online."
  )
  static let openAppWhenRun = false

  @Parameter(title: "Message", requestValueDialog: "What's on your mind?")
  var message: String

  @MainActor
  func perform() async throws -> some IntentResult & ProvidesDialog {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return .result(dialog: "Nothing saved.")
    }
    try T3FireQueueStore.enqueueText(trimmed, source: "siri")
    return .result(dialog: "Saved. I'll send it right away or when you're back online.")
  }
}

@available(iOS 16.0, *)
struct T3VoiceNoteIntent: AppIntent {
  static let title: LocalizedStringResource = "Voice Note"
  static let description = IntentDescription(
    "Records a high-quality voice note and sends it with the best model, or saves it offline."
  )
  static let openAppWhenRun = true

  @MainActor
  func perform() async throws -> some IntentResult {
    T3LaunchInbox.post("/fire-voice")
    return .result()
  }
}

@available(iOS 16.0, *)
struct T3AskIntent: AppIntent {
  static let title: LocalizedStringResource = "Ask Agent"
  static let description = IntentDescription("Opens a new task with your request filled in.")
  static let openAppWhenRun = true

  @Parameter(title: "Request", requestValueDialog: "What should the agent do?")
  var request: String

  @MainActor
  func perform() async throws -> some IntentResult {
    var components = URLComponents()
    components.path = "/new"
    components.queryItems = [URLQueryItem(name: "prompt", value: request)]
    // URLComponents leaves "+" alone, but the app reads queries as form data, where "+" is a space.
    components.percentEncodedQuery = components.percentEncodedQuery?
      .replacingOccurrences(of: "+", with: "%2B")
    T3LaunchInbox.post(components.string ?? "/new")
    return .result()
  }
}

@available(iOS 16.0, *)
struct T3AppShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: T3FireAndForgetIntent(),
      phrases: [
        "Fire and forget with \(.applicationName)",
        "Fire and forget in \(.applicationName)",
        "Tell \(.applicationName)",
        "Note to \(.applicationName)",
        "Send a note to \(.applicationName)"
      ],
      shortTitle: "Fire and Forget",
      systemImageName: "paperplane.fill"
    )
    AppShortcut(
      intent: T3VoiceNoteIntent(),
      phrases: [
        "Voice note in \(.applicationName)",
        "Record a voice note in \(.applicationName)",
        "Record in \(.applicationName)",
        "Talk to \(.applicationName)"
      ],
      shortTitle: "Voice Note",
      systemImageName: "waveform"
    )
    AppShortcut(
      intent: T3AskIntent(),
      phrases: [
        "Ask \(.applicationName)",
        "New task in \(.applicationName)"
      ],
      shortTitle: "Ask",
      systemImageName: "text.bubble"
    )
  }
}
