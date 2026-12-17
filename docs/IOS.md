# iPhone and Apple Watch app (build it yourself)

The companion requires Xcode, XcodeGen, your own Apple Developer team and a Tailscale-mode server. The native app uses automatic identity and does not support token sign-in. There is no App Store or TestFlight build.

1. In `ios/project.yml`, replace `YOURTEAMID` and the `com.example` prefix with your own team and bundle identifiers.
2. Set `WKCompanionAppBundleIdentifier` in `ios/RouteCrafterWatch/Info.plist` to the iPhone app’s bundle ID.
3. In `ios/RouteCrafter/AccessPath.swift`, set `lab`, `direct` and `publicServer` to your server’s addresses. `lab` is the address on first launch; `publicServer` is the optional Google and Apple listener ([configuration](CONFIGURATION.md#optional-google-and-apple-sign-in)).
4. Put those hostnames in `WKAppBoundDomains` in `ios/RouteCrafter/Info.plist` to enable offline maps and recording from the web planner, and the public one in the `applinks:` entry of `ios/RouteCrafter/RouteCrafter.entitlements`. Without a public listener, remove the associated-domains and Sign in with Apple entries there.
5. Run `cd ios && xcodegen generate && open RouteCrafter.xcodeproj`. Select the iPhone target, enable signing and run on your device. Enable Tailscale. To use a different server, enter its full HTTPS address in Settings.

In the app, approve Location and Apple Health permissions when prompted. Health write and read are separate permissions. iOS does not disclose whether Health read access was denied. An empty Health import can mean no accessible workouts or no GPS routes. Test GPS and background recording on a physical iPhone with iOS 17 or later. [Apple workout routes](https://developer.apple.com/documentation/healthkit/creating-a-workout-route)

For permit-opening alerts, enable the live availability feed, supply your own APNs key and set `APNS_TOPIC` to the built app’s bundle ID.
