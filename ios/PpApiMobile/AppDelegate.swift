import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        NativeBridge.prepareSecureStorageForInstall()
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = MobileViewController()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        UpdateManager.shared.persistNow()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        UpdateManager.shared.persistNow()
    }
}
