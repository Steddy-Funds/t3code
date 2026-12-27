import ExpoModulesCore
import Foundation

/// Bridges App Shortcuts (Siri, Action Button, Spotlight) and the on-device fire-and-forget queue
/// to JavaScript (see app-target/T3AppShortcuts.swift).
public class T3AppIntentsModule: Module {
  private static let launchKey = "T3PendingLaunchHref"
  private static let launchNotification = Notification.Name("T3PendingLaunchHref")
  private static let fireQueueNotification = Notification.Name("T3FireAndForgetQueueChanged")
  private static let fireQueuePingNotification = Notification.Name("T3FireAndForgetQueuePing")
  private static let fireItemSettledNotification = Notification.Name("T3FireAndForgetItemSettled")
  /// Long enough to cover a cold launch, short enough that a stale request never replays.
  private static let maxAgeSeconds: TimeInterval = 120

  private var launchObserver: NSObjectProtocol?
  private var fireQueueObserver: NSObjectProtocol?
  private var pingObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("T3AppIntents")
    Events("onLaunchHref", "onFireQueueChanged")

    Function("consumeLaunchHref") { () -> String? in
      let defaults = UserDefaults.standard
      guard let entry = defaults.dictionary(forKey: Self.launchKey) else { return nil }
      defaults.removeObject(forKey: Self.launchKey)
      guard let href = entry["href"] as? String,
        let at = entry["at"] as? TimeInterval,
        Date().timeIntervalSince1970 - at <= Self.maxAgeSeconds
      else { return nil }
      return href
    }

    Function("notifyFireItemSettled") { (itemId: String, outcome: String) in
      NotificationCenter.default.post(
        name: Self.fireItemSettledNotification,
        object: nil,
        userInfo: ["itemId": itemId, "outcome": outcome]
      )
    }

    OnStartObserving {
      self.launchObserver = NotificationCenter.default.addObserver(
        forName: Self.launchNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onLaunchHref", [:])
      }
      self.fireQueueObserver = NotificationCenter.default.addObserver(
        forName: Self.fireQueueNotification, object: nil, queue: .main
      ) { [weak self] notification in
        var payload: [String: Any] = [:]
        if let itemId = notification.userInfo?["itemId"] as? String {
          payload["itemId"] = itemId
        }
        self?.sendEvent("onFireQueueChanged", payload)
      }
      self.pingObserver = NotificationCenter.default.addObserver(
        forName: Self.fireQueuePingNotification, object: nil, queue: nil
      ) { notification in
        (notification.userInfo?["ack"] as? () -> Void)?()
      }
    }

    OnStopObserving {
      if let observer = self.launchObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      if let observer = self.fireQueueObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      if let observer = self.pingObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      self.launchObserver = nil
      self.fireQueueObserver = nil
      self.pingObserver = nil
    }
  }
}
