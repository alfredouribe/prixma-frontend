/**
 * Expo config plugin (iOS only).
 *
 * Why this exists
 * ----------------
 * TestFlight builds (versionCode 5 and 6) crashed on every cold launch, before any JS ever
 * rendered, with:
 *
 *   EXC_BREAKPOINT (SIGTRAP)
 *   0  UIKitCore  ___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption_block_invoke
 *   ...
 *   3  UIKitCore  -[UIApplication workspace:didCreateScene:withTransitionContext:completion:]
 *   ...
 *   24 UIKitCore  UIApplicationMain
 *
 * Root cause (confirmed by reading real, installed/downloaded source, not assumed):
 *   - `expo-template-bare-minimum@54.0.35`'s generated `ios/<name>/AppDelegate.swift` (verified
 *     by downloading that exact template version from npm, matching this project's installed
 *     `expo@54.0.35` the same way `withIosPodResourceBundleDeploymentTarget.js` already does for
 *     the Podfile) implements ONLY the pre-iOS-13 `UIApplicationDelegate` lifecycle: it creates
 *     `window = UIWindow(frame: UIScreen.main.bounds)` directly inside
 *     `application(_:didFinishLaunchingWithOptions:)` and never declares `UIWindowSceneDelegate`
 *     conformance anywhere. Confirmed by grepping every `.swift`/`.h`/`.mm` file under
 *     `node_modules/expo/ios/AppDelegates/` and `node_modules/expo-modules-core/ios/` for
 *     `configurationForConnecting`/`UIWindowSceneDelegate`/`UISceneSession` — zero matches.
 *     `ExpoAppDelegate` (the base class `AppDelegate` extends) has a literal
 *     `// TODO: - Configuring and Discarding Scenes` comment and implements nothing there.
 *   - A prior attempt at fixing this crash added `UIApplicationSceneManifest` (with only
 *     `UIApplicationSupportsMultipleScenes: false`) to `app.json`'s `ios.infoPlist`, confirmed
 *     present in the compiled `Info.plist` of build 6 — but the crash was identical. That
 *     confirms the OS-level runtime check this project is hitting does not merely look for the
 *     *presence* of the manifest key; it checks whether the app actually behaves like a
 *     scene-adopting app (a real `UIWindowSceneDelegate` wired up via
 *     `application(_:configurationForConnecting:options:)`), and this template provides neither.
 *     Declaring the manifest without a working scene delegate is an inconsistent half-adoption,
 *     not a fix.
 *
 * Fix
 * ---
 * Fully adopt the UIScene lifecycle, the same way Xcode's own SwiftUI/UIKit "App" templates do
 * for a single-window app:
 *   1. `app.json` → `ios.infoPlist.UIApplicationSceneManifest.UISceneConfigurations
 *      .UIWindowSceneSessionRoleApplication` now points `UISceneDelegateClassName` at
 *      `$(PRODUCT_MODULE_NAME).SceneDelegate` (the standard Xcode-template convention for a
 *      Swift class in the main app module — no extra Xcode target wiring needed, since it's
 *      resolved by `NSClassFromString` at runtime, not by a project file reference).
 *   2. This plugin (via `withAppDelegate`, which hands back `{ path, contents, language }` for
 *      the generated `AppDelegate.swift` — see `getFileInfo`/`getAppDelegate` in
 *      `node_modules/@expo/config-plugins/build/ios/Paths.js`) edits that same file on every
 *      prebuild (CNG regenerates it fresh each time, so this must be idempotent and must not
 *      depend on manual edits surviving):
 *        a. Removes the `#if os(iOS) || os(tvOS) ... window = UIWindow(...); factory
 *           .startReactNative(...) #endif` block from `didFinishLaunchingWithOptions` — on a
 *           scene-adopting app, UIKit never shows a window created this way (it has no
 *           `UIWindowScene`), and leaving it in place risks a second, scene-less window
 *           alongside the real one. Matched with an exact regex and THROWS if not found, so a
 *           future template change fails prebuild loudly instead of silently leaving a broken
 *           dual-window setup (same philosophy as the Podfile plugin's anchor).
 *        b. Inserts `application(_:configurationForConnecting:options:)` on the `AppDelegate`
 *           class (NOT marked `override` — confirmed this method is not declared anywhere on
 *           `ExpoAppDelegate`, it's a first-time implementation of an `@objc optional`
 *           `UIApplicationDelegate` protocol requirement, so `override` would fail to compile).
 *        c. Appends a new `SceneDelegate: UIResponder, UIWindowSceneDelegate` class to the same
 *           file (Swift has no one-class-per-file requirement; every `.swift` file in the
 *           target's Sources build phase compiles together, so no Xcode project file changes
 *           are needed). It creates the real `UIWindow(windowScene:)`, mirrors it onto
 *           `AppDelegate.window` (cheap backward-compat for any native module that still reads
 *           `UIApplication.shared.delegate?.window`, the pre-scene convention), and starts React
 *           Native in it via the exact same
 *           `factory.startReactNative(withModuleName:in:launchOptions:)` call the template
 *           already uses for the old window (confirmed in
 *           `node_modules/react-native/Libraries/AppDelegate/RCTReactNativeFactory.mm`: it just
 *           sets `window.rootViewController` and calls `makeKeyAndVisible` — works identically
 *           regardless of who created the window).
 *        d. Also forwards `scene(_:openURLContexts:)` and `scene(_:continue:)` to
 *           `RCTLinkingManager`, mirroring the `application(_:open:options:)` /
 *           `application(_:continue:restorationHandler:)` overrides already in the template.
 *           This is NOT optional cosmetics: on a scene-adopting app, UIKit routes URL opens and
 *           Universal Links through the `UIWindowSceneDelegate` scene(...) methods INSTEAD OF
 *           the old `UIApplicationDelegate` methods — without this, Expo Router deep links
 *           (push notification taps, the `prixma://` scheme used by password reset, etc.) would
 *           silently stop working the moment scene adoption fixes the crash. Doing this removes
 *           that would-be regression as part of the same change.
 *        e. Adds `import UIKit` (the template doesn't declare it explicitly today, relying on
 *           it being re-exported transitively via `import React`; explicit is safer and cannot
 *           regress anything).
 *
 * Verification performed without a Mac/Xcode (see agent report for the full writeup):
 * confirmed against the real, downloaded `expo-template-bare-minimum@54.0.35` AppDelegate.swift
 * (fetched from the npm registry, the version matching this project's installed `expo@54.0.35`,
 * same method as the Podfile plugin) and against the real installed
 * `node_modules/expo/ios/AppDelegates/ExpoAppDelegate.swift` /
 * `node_modules/react-native/Libraries/AppDelegate/RCTReactNativeFactory.{h,mm}`. Ran this
 * plugin's exact merge/removal logic as a standalone Node script against that real downloaded
 * AppDelegate.swift text and confirmed the resulting file is a syntactically coherent Swift
 * file with balanced braces and both classes correctly closed. NOT verified against a real
 * `swiftc`/Xcode compile or a real `pod install`/EAS build — `expo prebuild --platform ios`
 * refuses to run on Windows, and no Swift toolchain is available in this environment either.
 * Confirm on the next real EAS iOS build/TestFlight install.
 */
const { withAppDelegate } = require('expo/config-plugins');

// The exact pre-scene window-creation block from
// expo-template-bare-minimum@54.0.35's ios/<name>/AppDelegate.swift (the version matching this
// project's installed expo@54.0.35). Removed because a scene-adopting app must create its
// window in the SceneDelegate instead (see file header above).
const WINDOW_BLOCK = /#if os\(iOS\) \|\| os\(tvOS\)\n\s*window = UIWindow\(frame: UIScreen\.main\.bounds\)\n\s*factory\.startReactNative\(\n\s*withModuleName: "main",\n\s*in: window,\n\s*launchOptions: launchOptions\)\n#endif\n\n/;

// Unique line right before the "// Linking API" comment's method — used as the insertion point
// for the new `configurationForConnecting` override. Unique in the whole file.
const LINKING_API_ANCHOR = /\s*\/\/ Linking API/;

// The tail end of `ReactNativeDelegate.bundleURL()` — its release branch plus the `#endif`/`}`/`}`
// that close the method, the class, and (so far) the file. Matched as one block (not just the
// first line) so the replacement can be the whole block plus the new class appended AFTER it,
// instead of splicing new content in the middle of it. Unique in the whole file.
const BUNDLE_URL_ANCHOR =
  /return Bundle\.main\.url\(forResource: "main", withExtension: "jsbundle"\)\n#endif\n  \}\n\}/;

const IMPORT_ANCHOR = /^import Expo$/m;

function withIosSceneDelegate(config) {
  return withAppDelegate(config, (config) => {
    if (config.modResults.language !== 'swift') {
      throw new Error(
        `withIosSceneDelegate expected a Swift AppDelegate (expo-template-bare-minimum@54.x), got "${config.modResults.language}". ` +
          'The scene-lifecycle crash fix needs to be re-verified against the Objective-C template before this plugin can run.'
      );
    }

    let contents = config.modResults.contents;

    // (e) Explicit UIKit import — defensive, see file header.
    if (!IMPORT_ANCHOR.test(contents)) {
      throw new Error('withIosSceneDelegate: could not find "import Expo" in AppDelegate.swift to anchor the UIKit import.');
    }
    contents = contents.replace(IMPORT_ANCHOR, 'import Expo\nimport UIKit');

    // (a) Remove the old pre-scene window creation — it would never be shown once the app
    // adopts scenes, and risks a second scene-less window alongside the real one.
    if (!WINDOW_BLOCK.test(contents)) {
      throw new Error(
        'withIosSceneDelegate: could not find the expected pre-scene window-creation block in ' +
          'AppDelegate.swift. The expo-template-bare-minimum AppDelegate.swift template likely ' +
          'changed — re-verify against the installed expo version before shipping a build.'
      );
    }
    contents = contents.replace(WINDOW_BLOCK, '');

    // (b) Insert the scene configuration factory method, right before the existing
    // "// Linking API" override (NOT `override` — this is a first-time implementation of an
    // `@objc optional` UIApplicationDelegate requirement, not declared anywhere on
    // ExpoAppDelegate).
    if (!LINKING_API_ANCHOR.test(contents)) {
      throw new Error('withIosSceneDelegate: could not find the "// Linking API" anchor in AppDelegate.swift.');
    }
    contents = contents.replace(
      LINKING_API_ANCHOR,
      `
  // Scenes: tells UIKit which delegate class configures the single window-based scene this
  // app supports (see UIApplicationSceneManifest in app.json's ios.infoPlist). Required for
  // UIKit to consider the app as having adopted the scene lifecycle.
  public func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let configuration = UISceneConfiguration(
      name: "Default Configuration",
      sessionRole: connectingSceneSession.role)
    configuration.delegateClass = SceneDelegate.self
    return configuration
  }

  // Linking API`
    );

    // (c) + (d) Append the SceneDelegate class that actually creates the window and forwards
    // linking events, after ReactNativeDelegate.bundleURL()'s release branch.
    if (!BUNDLE_URL_ANCHOR.test(contents)) {
      throw new Error('withIosSceneDelegate: could not find ReactNativeDelegate.bundleURL() in AppDelegate.swift.');
    }
    contents = contents.replace(
      BUNDLE_URL_ANCHOR,
      (matched) => `${matched}

// Adopts the UIScene lifecycle this app now declares via UIApplicationSceneManifest in
// Info.plist (UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate"). Without this,
// UIKit creates a scene for the app but has nothing to hand it to, which is exactly the
// inconsistency that caused ___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption to
// crash on every cold launch.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
    guard let windowScene = scene as? UIWindowScene else {
      return
    }

    let window = UIWindow(windowScene: windowScene)
    self.window = window

    // Mirror onto the app delegate's own \`window\` property too, for any native module that
    // still reads \`UIApplication.shared.delegate?.window\` the pre-scene way.
    if let appDelegate = UIApplication.shared.delegate as? AppDelegate {
      appDelegate.window = window

      if let factory = appDelegate.reactNativeFactory {
        factory.startReactNative(
          withModuleName: "main",
          in: window,
          launchOptions: nil)
      }
    }
  }

  // Scene-based apps receive URL opens here instead of
  // application(_:open:options:) on the app delegate.
  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    guard let url = URLContexts.first?.url else {
      return
    }
    _ = RCTLinkingManager.application(UIApplication.shared, open: url, options: [:])
  }

  // Scene-based apps receive Universal Links here instead of
  // application(_:continue:restorationHandler:) on the app delegate.
  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    _ = RCTLinkingManager.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
  }
}`
    );

    config.modResults.contents = contents;
    return config;
  });
}

module.exports = withIosSceneDelegate;
