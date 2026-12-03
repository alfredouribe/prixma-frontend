/**
 * Expo config plugin (iOS only).
 *
 * Why this exists
 * ----------------
 * EAS iOS archive builds were failing in Xcode with errors like:
 *
 *   The iOS deployment target 'IPHONEOS_DEPLOYMENT_TARGET' is set to 9.0, but the range of
 *   supported deployment target versions is 15.0 to 27.1.x. (in target 'SDWebImage-SDWebImage'
 *   from project 'Pods')
 *
 * ...for `SDWebImage-SDWebImage`, `react-native-maps-ReactNativeMapsPrivacy`,
 * `RevenueCat-RevenueCat`, and `PurchasesHybridCommon-PurchasesHybridCommon`, even after
 * setting `ios.deploymentTarget` via `expo-build-properties`.
 *
 * Root cause (confirmed by reading the installed source, not assumed):
 *   - `expo-build-properties`'s `ios.deploymentTarget` only (a) patches the app's own Xcode
 *     target (`IOSConfig...updateDeploymentTargetXcodeProject`) and (b) writes
 *     `Podfile.properties.json`, which the Podfile template only uses for the top-level
 *     `platform :ios, podfile_properties['ios.deploymentTarget'] || '15.1'` line.
 *   - The actual per-pod enforcement happens in `react_native_post_install` (called from the
 *     generated `ios/Podfile`'s `post_install` block — see
 *     `node_modules/expo-template-bare-minimum/ios/Podfile`), which calls
 *     `ReactNativePodsUtils.updateOSDeploymentTarget(installer)`
 *     (node_modules/react-native/scripts/cocoapods/utils.rb). That function iterates
 *     `installer.target_installation_results.pod_target_installation_results` and only touches
 *     each pod's `native_target.build_configurations` — it never visits
 *     `target_installation_result.resource_bundle_targets`.
 *   - CocoaPods auto-generates a *separate* native target for every `resource_bundle`
 *     (including the `*-Privacy` bundles Apple now requires), named `<Pod>-<BundleName>`
 *     (e.g. `SDWebImage-SDWebImage`, `RevenueCat-RevenueCat`). Those targets are never touched
 *     by the hook above, so they keep whatever `IPHONEOS_DEPLOYMENT_TARGET` their own podspec
 *     declared (9.0 / 11.0 / 13.0 here) — which newer Xcode versions reject at archive time
 *     (minimum supported is 15.0+).
 *
 * Fix
 * ---
 * Because this project uses Continuous Native Generation (no `ios/` committed to git), we
 * can't hand-edit `ios/Podfile` — `expo prebuild` regenerates it from
 * `expo-template-bare-minimum` on every build. Instead, this plugin patches the generated
 * Podfile text (via `withDangerousMod`, which runs after the template files already exist on
 * disk) to insert a few extra lines inside the *existing* `post_install do |installer| ... end`
 * block, right after the `react_native_post_install(...)` call. Those lines loop over
 * `installer.pods_project.targets` (ALL native targets in the generated Pods.xcodeproj,
 * including resource bundle targets — unlike `pod_target_installation_results`, which only
 * exposes their `.resource_bundle_targets` sub-collection, not an easy aggregate) and raise
 * `IPHONEOS_DEPLOYMENT_TARGET` up to the configured minimum wherever it's lower.
 *
 * The insertion point is matched with `CodeGenerator.mergeContents` anchored on the literal
 * `:ccache_enabled => ccache_enabled?(podfile_properties),` line — the last argument of the
 * real `react_native_post_install(...)` call. Verified by downloading and reading the actual
 * `ios/Podfile` from `expo-template-bare-minimum@54.0.35` (the exact template version that
 * matches this project's installed `expo@54.0.35`, confirmed via `node_modules/expo/package.json`
 * — NOT the `54.0.0` tag, whose Podfile already reads differently: it has
 * `:ccache_enabled => podfile_properties['apple.ccacheEnabled'] == 'true',` instead. The
 * template is versioned in lockstep with `expo`'s own patch version, so re-check this anchor
 * against `expo-template-bare-minimum@<installed expo version>` (not `@54.0.0`) whenever
 * `expo` gets bumped. If the call's shape changes again, `mergeContents` throws a loud
 * `ERR_NO_MATCH` at prebuild time instead of silently inserting in the wrong place — update
 * the anchor then.
 *
 * Verification performed without a Mac/Xcode (see agent report for the full writeup):
 * confirmed against the real installed `node_modules/react-native` and
 * `node_modules/expo-build-properties` source, and against the real
 * `expo-template-bare-minimum@54.0.35` Podfile fetched from the npm registry (the version that
 * actually matches this project). Also ran this plugin's exact merge logic as a standalone
 * Node script against that real downloaded Podfile text and confirmed the output is a
 * syntactically coherent, correctly-nested `post_install` block. NOT verified against a real
 * `pod install` or EAS build — `expo prebuild --platform ios` refuses to run on Windows ("Run
 * npx expo prebuild again from macOS or Linux"), and no Ruby interpreter is available in this
 * environment either, so the merged Podfile could not be syntax-checked by `ruby -c` or fed
 * through a real `pod install`. Confirm on the next real EAS iOS build.
 */
const { withDangerousMod, IOSConfig, CodeGenerator } = require('expo/config-plugins');
const fs = require('fs');

const DEFAULT_MIN_DEPLOYMENT_TARGET = '15.1';

// The last argument line of the real `react_native_post_install(...)` call in the
// expo-template-bare-minimum@54.0.35 Podfile (the version matching this project's installed
// expo@54.0.35). Unique in the whole file.
const ANCHOR = /:ccache_enabled => ccache_enabled\?\(podfile_properties\),/;

function withIosPodResourceBundleDeploymentTarget(config, { deploymentTarget } = {}) {
  const minTarget = deploymentTarget || DEFAULT_MIN_DEPLOYMENT_TARGET;

  return withDangerousMod(config, [
    'ios',
    async (config) => {
      const podfilePath = IOSConfig.Paths.getPodfilePath(config.modRequest.projectRoot);
      const contents = fs.readFileSync(podfilePath, 'utf-8');

      const newSrc =
        `    # expo-build-properties / react_native_post_install only raise\n` +
        `    # IPHONEOS_DEPLOYMENT_TARGET on each pod's MAIN native target, never on CocoaPods'\n` +
        `    # auto-generated resource bundle targets (e.g. "*-Privacy" bundles). Force every\n` +
        `    # target in the Pods project, including resource bundles, up to the real minimum.\n` +
        `    min_deployment_target = ${minTarget}\n` +
        `    installer.pods_project.targets.each do |target|\n` +
        `      target.build_configurations.each do |build_configuration|\n` +
        `        current = build_configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET']\n` +
        `        if current.nil? || current.to_f < min_deployment_target\n` +
        `          build_configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${minTarget}'\n` +
        `        end\n` +
        `      end\n` +
        `    end`;

      const { contents: mergedContents } = CodeGenerator.mergeContents({
        src: contents,
        newSrc,
        tag: 'prixma-ios-pod-resource-bundle-deployment-target',
        anchor: ANCHOR,
        offset: 2,
        comment: '    #',
      });

      fs.writeFileSync(podfilePath, mergedContents);

      return config;
    },
  ]);
}

module.exports = withIosPodResourceBundleDeploymentTarget;
