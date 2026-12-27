import AVFoundation
import AppIntents
import Foundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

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
    let text: String?
    let audioFileName: String?
    let durationMs: Int?
  }

  private static func fireRootDirectory() throws -> URL {
    guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
      throw CocoaError(.fileNoSuchFile)
    }
    return docs.appendingPathComponent("fire-and-forget", isDirectory: true)
  }

  private static func sanitizedExtension(for file: IntentFile) -> String {
    let candidates = [
      (file.filename as NSString).pathExtension,
      file.type?.preferredFilenameExtension,
    ].compactMap { $0 }
    for raw in candidates {
      let lower = raw.lowercased()
      let isAsciiAlphanumeric = lower.unicodeScalars.allSatisfy {
        ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57)
      }
      if !lower.isEmpty, lower.count <= 8, isAsciiAlphanumeric {
        return lower
      }
    }
    return "m4a"
  }

  private static func persistAudioFile(
    _ file: IntentFile,
    id: String,
    ext: String,
    in audioDir: URL,
    to audioTarget: URL
  ) throws -> Bool {
    let fm = FileManager.default
    if let url = file.fileURL {
      let accessed = url.startAccessingSecurityScopedResource()
      defer {
        if accessed {
          url.stopAccessingSecurityScopedResource()
        }
      }
      let resolvedURL = url.resolvingSymlinksInPath()
      let tempURL = audioDir.appendingPathComponent(".\(id).\(ext).tmp")
      if fm.fileExists(atPath: tempURL.path) {
        try? fm.removeItem(at: tempURL)
      }
      do {
        try fm.copyItem(at: resolvedURL, to: tempURL)
        let values = try tempURL.resourceValues(forKeys: [.fileSizeKey])
        guard let fileSize = values.fileSize, fileSize > 0 else {
          try? fm.removeItem(at: tempURL)
          return false
        }
        try fm.moveItem(at: tempURL, to: audioTarget)
        return true
      } catch {
        try? fm.removeItem(at: tempURL)
        let fallbackData = file.data
        guard !fallbackData.isEmpty else {
          throw error
        }
        try fallbackData.write(to: audioTarget, options: .atomic)
        return true
      }
    }

    let audioData = file.data
    guard !audioData.isEmpty else {
      return false
    }
    try audioData.write(to: audioTarget, options: .atomic)
    return true
  }

  private static func readDurationMs(at url: URL) async -> Int? {
    let asset = AVURLAsset(url: url)
    guard let dur = try? await asset.load(.duration), dur.isNumeric, !dur.isIndefinite else {
      return nil
    }
    let seconds = CMTimeGetSeconds(dur)
    guard seconds.isFinite, seconds > 0, seconds < 86_400 else {
      return nil
    }
    return Int((seconds * 1000).rounded())
  }

  static func enqueueText(_ text: String, source: String) throws -> String {
    let fm = FileManager.default
    let queueDir = try fireRootDirectory().appendingPathComponent("queue", isDirectory: true)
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
      text: text,
      audioFileName: nil,
      durationMs: nil
    )
    let data = try JSONEncoder().encode(entry)
    let target = queueDir.appendingPathComponent("\(id).json")
    try data.write(to: target, options: .atomic)
    return id
  }

  static func enqueueAudio(_ file: IntentFile, source: String) async throws -> (id: String, durationMs: Int?)? {
    let fm = FileManager.default
    let root = try fireRootDirectory()
    let audioDir = root.appendingPathComponent("audio", isDirectory: true)
    let queueDir = root.appendingPathComponent("queue", isDirectory: true)
    try fm.createDirectory(at: audioDir, withIntermediateDirectories: true)
    try fm.createDirectory(at: queueDir, withIntermediateDirectories: true)

    let id = UUID().uuidString.lowercased()
    let ext = sanitizedExtension(for: file)
    let audioFileName = "\(id).\(ext)"
    let audioTarget = audioDir.appendingPathComponent(audioFileName)

    guard try persistAudioFile(file, id: id, ext: ext, in: audioDir, to: audioTarget) else {
      return nil
    }

    let entry = QueuedEntry(
      id: id,
      commandId: "fire:\(id)",
      threadId: UUID().uuidString.lowercased(),
      messageId: UUID().uuidString.lowercased(),
      firedAt: ISO8601DateFormatter().string(from: Date()),
      source: source,
      status: "pending",
      text: nil,
      audioFileName: audioFileName,
      durationMs: nil
    )
    let target = queueDir.appendingPathComponent("\(id).json")
    do {
      let data = try JSONEncoder().encode(entry)
      try data.write(to: target, options: .atomic)
    } catch {
      try? fm.removeItem(at: audioTarget)
      throw error
    }
    let durationMs = await readDurationMs(at: audioTarget)
    return (id: id, durationMs: durationMs)
  }
}

enum T3FireBackgroundOutcome: String, Sendable {
  case sent
  case queued
  case failed
  case cancelled
  case cold
}

enum T3FireBackgroundBridge {
  static let pingNotification = Notification.Name("T3FireAndForgetQueuePing")
  static let runtimeReadyNotification = Notification.Name("T3FireAndForgetRuntimeReady")
  static let settledNotification = Notification.Name("T3FireAndForgetItemSettled")

  private final class AckFlag {
    var observed = false
  }

  private final class BackgroundTaskLease: @unchecked Sendable {
    private let lock = NSLock()
    private var taskId: UIBackgroundTaskIdentifier = .invalid
    private var ended = false
    private var expired = false
    private var onExpire: (@Sendable () -> Void)?

    func setTaskId(_ id: UIBackgroundTaskIdentifier) {
      let shouldEnd: Bool
      lock.lock()
      if ended {
        shouldEnd = true
      } else {
        taskId = id
        shouldEnd = false
      }
      lock.unlock()
      if shouldEnd && id != .invalid {
        endTaskOnMain(id)
      }
    }

    func setExpirationHandler(_ handler: (@Sendable () -> Void)?) {
      let alreadyExpired: Bool
      lock.lock()
      onExpire = handler
      alreadyExpired = expired
      lock.unlock()
      if alreadyExpired {
        handler?()
      }
    }

    func handleSystemExpiration() {
      let handler: (@Sendable () -> Void)?
      let idToEnd: UIBackgroundTaskIdentifier
      lock.lock()
      expired = true
      handler = onExpire
      onExpire = nil
      idToEnd = ended ? .invalid : taskId
      ended = true
      taskId = .invalid
      lock.unlock()

      if idToEnd != .invalid {
        endTaskOnMain(idToEnd)
      }
      handler?()
    }

    func end() {
      let idToEnd: UIBackgroundTaskIdentifier
      lock.lock()
      guard !ended else {
        lock.unlock()
        return
      }
      ended = true
      onExpire = nil
      idToEnd = taskId
      taskId = .invalid
      lock.unlock()

      if idToEnd != .invalid {
        endTaskOnMain(idToEnd)
      }
    }

    private func endTaskOnMain(_ id: UIBackgroundTaskIdentifier) {
      if Thread.isMainThread {
        MainActor.assumeIsolated {
          UIApplication.shared.endBackgroundTask(id)
        }
      } else {
        Task { @MainActor in
          UIApplication.shared.endBackgroundTask(id)
        }
      }
    }
  }

  private final class SingleShotWaiter<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false
    private var settledValue: Value?
    private var continuation: CheckedContinuation<Value, Never>?
    private var observer: NSObjectProtocol?
    private var timeoutTask: Task<Void, Never>?

    func setObserver(_ token: NSObjectProtocol) {
      let shouldRemoveImmediately: Bool
      lock.lock()
      if finished {
        shouldRemoveImmediately = true
      } else {
        observer = token
        shouldRemoveImmediately = false
      }
      lock.unlock()
      if shouldRemoveImmediately {
        NotificationCenter.default.removeObserver(token)
      }
    }

    func setTimeoutTask(_ task: Task<Void, Never>) {
      let shouldCancelImmediately: Bool
      lock.lock()
      if finished {
        shouldCancelImmediately = true
      } else {
        timeoutTask = task
        shouldCancelImmediately = false
      }
      lock.unlock()
      if shouldCancelImmediately {
        task.cancel()
      }
    }

    func attachContinuation(_ continuation: CheckedContinuation<Value, Never>) {
      let immediateValue: Value?
      lock.lock()
      if let value = settledValue {
        immediateValue = value
      } else {
        self.continuation = continuation
        immediateValue = nil
      }
      lock.unlock()
      if let value = immediateValue {
        continuation.resume(returning: value)
      }
    }

    func finish(_ value: Value) {
      let cont: CheckedContinuation<Value, Never>?
      let token: NSObjectProtocol?
      let task: Task<Void, Never>?

      lock.lock()
      guard !finished else {
        lock.unlock()
        return
      }
      finished = true
      settledValue = value
      cont = continuation
      continuation = nil
      token = observer
      observer = nil
      task = timeoutTask
      timeoutTask = nil
      lock.unlock()

      task?.cancel()
      if let token {
        NotificationCenter.default.removeObserver(token)
      }
      cont?.resume(returning: value)
    }
  }

  static func isRuntimeObserving() -> Bool {
    let flag = AckFlag()
    let ack: () -> Void = {
      flag.observed = true
    }
    NotificationCenter.default.post(
      name: pingNotification,
      object: nil,
      userInfo: ["ack": ack]
    )
    return flag.observed
  }

  private static func waitForRuntimeReady(
    graceSeconds: TimeInterval,
    lease: BackgroundTaskLease
  ) async -> Bool {
    let waiter = SingleShotWaiter<Bool>()
    lease.setExpirationHandler {
      waiter.finish(false)
    }
    defer { lease.setExpirationHandler(nil) }

    let graceNanos = UInt64(max(0, graceSeconds) * 1_000_000_000)

    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        let observer = NotificationCenter.default.addObserver(
          forName: runtimeReadyNotification,
          object: nil,
          queue: nil
        ) { _ in
          waiter.finish(true)
        }
        waiter.setObserver(observer)

        if isRuntimeObserving() {
          waiter.attachContinuation(continuation)
          waiter.finish(true)
          return
        }

        let timeoutTask = Task {
          if (try? await Task.sleep(nanoseconds: graceNanos)) != nil {
            waiter.finish(false)
          }
        }
        waiter.setTimeoutTask(timeoutTask)
        waiter.attachContinuation(continuation)
      }
    } onCancel: {
      waiter.finish(false)
    }
  }

  static func notifyAndWaitForDelivery(
    itemId: String,
    timeoutSeconds: TimeInterval = 20,
    readyGraceSeconds: TimeInterval = 1.0
  ) async -> T3FireBackgroundOutcome {
    if Task.isCancelled {
      NotificationCenter.default.post(
        name: T3FireQueueStore.notification,
        object: nil,
        userInfo: ["itemId": itemId]
      )
      return .queued
    }

    let lease = BackgroundTaskLease()
    await MainActor.run {
      let taskId = UIApplication.shared.beginBackgroundTask(withName: "T3 fire background send") {
        lease.handleSystemExpiration()
      }
      lease.setTaskId(taskId)
    }
    defer { lease.end() }

    let isReady: Bool
    if isRuntimeObserving() {
      isReady = true
    } else {
      isReady = await waitForRuntimeReady(graceSeconds: readyGraceSeconds, lease: lease)
    }

    guard isReady else {
      NotificationCenter.default.post(
        name: T3FireQueueStore.notification,
        object: nil,
        userInfo: ["itemId": itemId]
      )
      return .cold
    }

    let waiter = SingleShotWaiter<T3FireBackgroundOutcome>()
    lease.setExpirationHandler {
      waiter.finish(.queued)
    }
    defer { lease.setExpirationHandler(nil) }

    let timeoutNanos = UInt64(max(0, timeoutSeconds) * 1_000_000_000)

    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        let observer = NotificationCenter.default.addObserver(
          forName: settledNotification,
          object: nil,
          queue: nil
        ) { notification in
          guard let settledId = notification.userInfo?["itemId"] as? String,
            settledId == itemId
          else {
            return
          }
          let rawOutcome = notification.userInfo?["outcome"] as? String
          let outcome = rawOutcome.flatMap(T3FireBackgroundOutcome.init(rawValue:)) ?? .queued
          waiter.finish(outcome)
        }
        waiter.setObserver(observer)

        let timeoutTask = Task {
          if (try? await Task.sleep(nanoseconds: timeoutNanos)) != nil {
            waiter.finish(.queued)
          }
        }
        waiter.setTimeoutTask(timeoutTask)

        waiter.attachContinuation(continuation)

        NotificationCenter.default.post(
          name: T3FireQueueStore.notification,
          object: nil,
          userInfo: ["itemId": itemId]
        )
      }
    } onCancel: {
      waiter.finish(.queued)
    }
  }
}

@available(iOS 16.0, *)
struct T3FireResultSnippetView: View {
  let systemImage: String
  let tint: Color
  let title: String
  let subtitle: String?

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: systemImage)
        .font(.title2)
        .foregroundStyle(tint)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.headline)
          .foregroundStyle(.primary)
        if let subtitle, !subtitle.isEmpty {
          Text(subtitle)
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .lineLimit(2)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
  }
}

@available(iOS 16.0, *)
@MainActor
private struct T3FireIntentFeedback {
  let dialog: IntentDialog
  let view: T3FireResultSnippetView

  static func empty(subtitle: String? = nil) -> T3FireIntentFeedback {
    T3FireIntentFeedback(
      dialog: "Nothing saved.",
      view: T3FireResultSnippetView(
        systemImage: "minus.circle.fill",
        tint: .secondary,
        title: "Nothing saved",
        subtitle: subtitle
      )
    )
  }

  static func forOutcome(
    _ outcome: T3FireBackgroundOutcome,
    durationMs: Int? = nil
  ) -> T3FireIntentFeedback {
    let duration = formatDuration(durationMs)
    func withDuration(_ detail: String) -> String {
      if let duration {
        return "\(duration) · \(detail)"
      }
      return detail
    }

    switch outcome {
    case .sent:
      return T3FireIntentFeedback(
        dialog: "Sent to your agent.",
        view: T3FireResultSnippetView(
          systemImage: "checkmark.circle.fill",
          tint: .green,
          title: "Sent",
          subtitle: duration ?? "Delivered to your agent"
        )
      )
    case .queued:
      return T3FireIntentFeedback(
        dialog: "Saved on this device. Will send when back online.",
        view: T3FireResultSnippetView(
          systemImage: "clock.fill",
          tint: .orange,
          title: "Saved on this device",
          subtitle: withDuration("Will send when back online")
        )
      )
    case .cold:
      return T3FireIntentFeedback(
        dialog: "Saved on this device. Open the app to send.",
        view: T3FireResultSnippetView(
          systemImage: "arrow.up.circle.fill",
          tint: .orange,
          title: "Saved on this device",
          subtitle: withDuration("Open the app to send")
        )
      )
    case .failed:
      return T3FireIntentFeedback(
        dialog: "Saved on this device. Open app to retry.",
        view: T3FireResultSnippetView(
          systemImage: "exclamationmark.triangle.fill",
          tint: .red,
          title: "Couldn't send",
          subtitle: withDuration("Open app to retry")
        )
      )
    case .cancelled:
      return T3FireIntentFeedback(
        dialog: "Removed from queue.",
        view: T3FireResultSnippetView(
          systemImage: "minus.circle.fill",
          tint: .secondary,
          title: "Removed from queue",
          subtitle: withDuration("Not saved")
        )
      )
    }
  }

  private static func formatDuration(_ durationMs: Int?) -> String? {
    guard let durationMs, durationMs > 0 else { return nil }
    let totalSeconds = max(0, Int((Double(durationMs) / 1000.0).rounded()))
    let minutes = totalSeconds / 60
    let seconds = totalSeconds % 60
    return String(format: "%d:%02d", minutes, seconds)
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
  func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      let feedback = T3FireIntentFeedback.empty()
      return .result(dialog: feedback.dialog, view: feedback.view)
    }
    let itemId = try T3FireQueueStore.enqueueText(trimmed, source: "siri")
    let outcome = await T3FireBackgroundBridge.notifyAndWaitForDelivery(itemId: itemId)
    let feedback = T3FireIntentFeedback.forOutcome(outcome)
    return .result(dialog: feedback.dialog, view: feedback.view)
  }
}

@available(iOS 16.0, *)
struct T3SendVoiceNoteIntent: AppIntent {
  static let title: LocalizedStringResource = "Send Voice Note"
  static let description = IntentDescription(
    "Saves a voice recording and sends it to your agent in the background without opening the app."
  )
  static let openAppWhenRun = false

  @Parameter(title: "Audio", supportedContentTypes: [.audio])
  var audio: IntentFile

  @MainActor
  func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
    guard let saved = try await T3FireQueueStore.enqueueAudio(audio, source: "voice-note") else {
      let feedback = T3FireIntentFeedback.empty(subtitle: "Recording was empty")
      return .result(dialog: feedback.dialog, view: feedback.view)
    }
    let outcome = await T3FireBackgroundBridge.notifyAndWaitForDelivery(itemId: saved.id)
    let feedback = T3FireIntentFeedback.forOutcome(outcome, durationMs: saved.durationMs)
    return .result(dialog: feedback.dialog, view: feedback.view)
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
