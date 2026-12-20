import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    let recordings = RecordingCoordinator()
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var wasInBackground = false

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene,
              let app = UIApplication.shared.delegate as? AppDelegate else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = MeetingViewController(recordings: app.recordings)
        self.window = window
        window.makeKeyAndVisible()
    }
    func sceneDidEnterBackground(_ scene: UIScene) { wasInBackground = true }
    func sceneDidBecomeActive(_ scene: UIScene) {
        if wasInBackground { (window?.rootViewController as? MeetingViewController)?.returnedToMeeting() }
        wasInBackground = false
    }
}
