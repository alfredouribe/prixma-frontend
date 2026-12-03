/**
 * Expo config plugin (iOS only).
 *
 * Why this exists
 * ----------------
 * Follow-up to the Scene-lifecycle crash fixed by `withIosSceneDelegate.js`. The human confirmed
 * that crash (builds 2, 5, 6 of iOS, crashing identically on every cold launch) never produced a
 * single Sentry event, in any build. Root cause confirmed by reading the real, installed
 * `@sentry/react-native@8.28.0` source (not assumed):
 *
 *   - The only `Sentry.init({dsn, ...})` call in this project lives in `app/_layout.tsx` — plain
 *     JS, evaluated only after the RN bridge loads the JS bundle.
 *   - The crash this project just fixed happened during `UIApplicationMain`/Scene connection,
 *     which runs BEFORE the JS bundle is ever evaluated. So `Sentry.init()` never ran on any of
 *     the crashing launches, which means the native Sentry Cocoa SDK was never started at all —
 *     no DSN, no crash handler installed, nothing to persist or upload. Zero events isn't a
 *     delivery problem, it's that nothing was ever listening.
 *   - `app.json`'s `@sentry/react-native/expo` plugin config had neither `useNativeInit` nor
 *     `options.dsn` set. Confirmed by reading
 *     `node_modules/@sentry/react-native/plugin/build/withSentryIOS.js`: the AppDelegate edit
 *     that calls `RNSentrySDK.start()` (`modifyAppDelegate`) only runs
 *     `if (useNativeInit)` — which defaults to `false` — so without that flag the official plugin
 *     never touches `AppDelegate.swift` at all, regardless of any other Sentry config.
 *   - Confirmed by reading `node_modules/@sentry/react-native/ios/RNSentrySDK.m`/`.h`:
 *     `RNSentrySDK.start()` (the no-arg Swift-callable form, `+ (void)start`) reads a
 *     `sentry.options.json` resource bundled into the app and calls
 *     `[SentrySDK startWithOptions:]` with it — so even with `useNativeInit: true`, native init
 *     has no DSN to report to unless that options file exists and contains one.
 *   - Confirmed by reading `node_modules/@sentry/react-native/plugin/build/withSentry.js`
 *     (`writeSentryOptions`) and `node_modules/@sentry/react-native/scripts/sentry-xcode.sh`
 *     (the "sentry.options.json Block", `SENTRY_COPY_OPTIONS_FILE`): the plugin's `options` config
 *     key (distinct from the `url`/`organization`/`project` keys already in `app.json`, which only
 *     control sentry-cli's source-map upload) writes `<projectRoot>/sentry.options.json`, and the
 *     Xcode "Bundle React Native code and images" build phase copies that file straight into the
 *     app bundle's Resources at build time — independent of any Xcode project resource reference.
 *     This is the officially documented "capture app-start errors" feature (see the comment above
 *     `registerFeatureMarker(CAPTURE_APP_START_ERRORS_INTEGRATION_NAME)` in
 *     `node_modules/@sentry/react-native/dist/js/sdk.js`: "shipping sentry.options.json is what
 *     opts users in ... native reads it before JS runs"). It is explicitly labeled `@experimental`
 *     in `RNSentrySDK.h`, worth knowing but not a reason to skip it — it's the only mechanism this
 *     SDK offers for a pre-JS native crash handler.
 *
 * Why a CUSTOM plugin instead of just setting `useNativeInit: true` in `app.json`
 * --------------------------------------------------------------------------------
 * `useNativeInit` is a single top-level boolean the official plugin forwards identically to BOTH
 * `withSentryAndroid` and `withSentryIOS` (see `withSentry.js`) — there is no per-platform knob in
 * its public config. Setting it at the top level would also inject `RNSentrySDK.start()` into
 * `MainApplication.kt` on Android, which is out of scope for this iOS-only task ("no toques nada de
 * Android"). This plugin reimplements, iOS-only, the exact same AppDelegate edit Sentry's own
 * `withSentryIOS.js` (`modifyAppDelegate`) makes when `useNativeInit: true` — using only Expo's
 * public `withAppDelegate` mod, not Sentry's internal (non-exported) plugin file paths, so it
 * doesn't silently break on a dependency patch bump.
 *
 * NOTE on `app.json`'s `options.dsn` key (added alongside this plugin, not inside it): that part
 * DOES run through the official top-level plugin, which writes `sentry.options.json` for BOTH
 * platforms (it's a cross-platform file, not something this plugin can scope to iOS). Confirmed by
 * reading `node_modules/@sentry/react-native/sentry.gradle.kts`: Android's Gradle plugin
 * unconditionally packages `sentry.options.json` into the app's assets on every variant, regardless
 * of `useNativeInit`. That file is inert on Android — nothing in `MainApplication.kt` reads it
 * unless Android's own `useNativeInit` is set, which it isn't — but it IS a real (harmless) change
 * to what lands in the Android asset bundle. Flagged here for transparency; not reverted because
 * there is no way to get the DSN to iOS's native init without it.
 *
 * What this plugin does
 * ----------------------
 * Inserts `RNSentrySDK.start()` as the first statement inside
 * `application(_:didFinishLaunchingWithOptions:)` in `AppDelegate.swift`, and adds
 * `import RNSentry` if missing. This must run on the CNG-regenerated file on every prebuild, so it
 * re-derives everything from the current file contents rather than depending on a prior manual
 * edit surviving.
 *
 * Verified without a Mac/Xcode: downloaded the real `expo-template-bare-minimum@54.0.35` (matching
 * this project's installed `expo@54.0.35`, same method already used by `withIosSceneDelegate.js`
 * and `withIosPodResourceBundleDeploymentTarget.js`) and confirmed the regex below matches its
 * `application(_:didFinishLaunchingWithOptions:)` signature exactly (the parameter list uses only
 * square brackets, never a literal `)`, so `[^)]*` does not truncate early). Also confirmed this
 * plugin's edit is independent of, and compatible with, `withIosSceneDelegate.js`'s edits to the
 * same function: that plugin only removes the `#if os(iOS) || os(tvOS) ... #endif` window-creation
 * block from the BODY and adds unrelated methods/classes elsewhere — it never touches the
 * `func application(...) -> Bool {` signature line or what immediately follows the opening brace,
 * which is all this plugin's regex depends on. NOT verified against a real `swiftc`/Xcode compile
 * or a real EAS build — confirm on the next real iOS build.
 */
const { withAppDelegate } = require('expo/config-plugins');

// Matches `func application(...) -> Bool {` regardless of the parameter list's exact wording
// (confirmed against the real template: its parameter list contains no literal `)`, only `[...]`),
// then the newline right after the opening brace, capturing the next line's indentation so the
// inserted call lines up with the rest of the method body.
const APPLICATION_METHOD_ANCHOR = /(func application\([^)]*\) -> Bool \{)\s*\n(\s*)/s;

const IMPORT_ANCHOR = /(import \S+\n)/;

function withSentryIosNativeInit(config) {
  return withAppDelegate(config, (config) => {
    if (config.modResults.language !== 'swift') {
      throw new Error(
        `withSentryIosNativeInit expected a Swift AppDelegate (expo-template-bare-minimum@54.x), got "${config.modResults.language}". ` +
          'Re-verify this plugin against the Objective-C template before it can run.'
      );
    }

    let contents = config.modResults.contents;

    if (contents.includes('RNSentrySDK.start()')) {
      // Already applied (e.g. a second prebuild pass without --clean) — idempotent no-op.
      return config;
    }

    if (!APPLICATION_METHOD_ANCHOR.test(contents)) {
      throw new Error(
        'withSentryIosNativeInit: could not find `application(_:didFinishLaunchingWithOptions:)` ' +
          'in AppDelegate.swift. The expo-template-bare-minimum AppDelegate.swift template likely ' +
          'changed, or withIosSceneDelegate.js changed its signature — re-verify before shipping a build.'
      );
    }
    contents = contents.replace(APPLICATION_METHOD_ANCHOR, '$1\n$2RNSentrySDK.start()\n$2');

    if (!contents.includes('import RNSentry')) {
      if (!IMPORT_ANCHOR.test(contents)) {
        throw new Error('withSentryIosNativeInit: could not find any `import` statement in AppDelegate.swift to anchor `import RNSentry`.');
      }
      contents = contents.replace(IMPORT_ANCHOR, '$1import RNSentry\n');
    }

    config.modResults.contents = contents;
    return config;
  });
}

module.exports = withSentryIosNativeInit;
