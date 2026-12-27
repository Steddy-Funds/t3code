import ExpoModulesCore
import UIKit
import UserNotifications

public final class T3MailPushSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    let payload = Self.extractPayload(from: userInfo)
    guard let environmentId = payload["environmentId"] as? String,
          let clearedMailIds = payload["clearedMailIds"] as? [String],
          !environmentId.isEmpty
    else {
      completionHandler(.noData)
      return
    }
    let badge = (userInfo["aps"] as? [AnyHashable: Any])?["badge"] as? Int
    let clearedSet = Set(clearedMailIds)
    Task {
      let center = UNUserNotificationCenter.current()
      if !clearedSet.isEmpty {
        let delivered = await center.deliveredNotifications()
        let matching = delivered.compactMap { notification -> String? in
          let itemPayload = Self.extractPayload(from: notification.request.content.userInfo)
          guard let itemEnvironmentId = itemPayload["environmentId"] as? String,
                let itemMailId = itemPayload["mailId"] as? String,
                itemEnvironmentId == environmentId,
                clearedSet.contains(itemMailId)
          else {
            return nil
          }
          return notification.request.identifier
        }
        if !matching.isEmpty {
          center.removeDeliveredNotifications(withIdentifiers: matching)
        }
      }
      if let badge, badge >= 0 {
        try? await center.setBadgeCount(badge)
      }
      await MainActor.run {
        completionHandler(.newData)
      }
    }
  }

  private static func extractPayload(from userInfo: [AnyHashable: Any]) -> [AnyHashable: Any] {
    if let body = userInfo["body"] as? [AnyHashable: Any],
       body["environmentId"] is String {
      return body
    }
    return userInfo
  }
}
