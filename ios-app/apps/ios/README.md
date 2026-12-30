# Fairy for iOS

This SwiftUI app opens the production Fairy Portal in a persistent `WKWebView`. When Cloudflare Access sends the main frame to its team login domain, the app opens the Portal in the system Safari view so it can use passkeys. Login and subsequent Portal activity use that same Safari session. Closing the Safari view returns to the Open Fairy button.

## Build and install

With Xcode and XcodeGen installed, run `bash ios-app/apps/ios/build-ipa.sh` from the Fairy monorepo root. Import `ios-app/apps/ios/build/Fairy-SideStore.ipa` from Files into SideStore on an iPhone with Developer Mode enabled. SideStore signs the device build during installation. Keep the existing `app.ibobby.agent` app identifier when refreshing or updating the installation.

Set `FairyPortalHost` and `FairyAccessHost` in `project.yml` before building for another deployment. XcodeGen embeds them in the app's Info.plist.

## Device acceptance

1. Open the app without an existing session and confirm that Cloudflare Access requests authentication before displaying the Portal. Sign in, relaunch the app, and confirm the session persists.
2. Select DeepSeek-V4.1-Flash and send a prompt long enough to observe the reply appearing in increments.
3. Open Code, select Mac and PC in turn, and verify that both DSH workspaces show their conversation lists.
4. In a Code conversation on an iPhone, tap the composer. With the keyboard open, confirm the page stays visible and the composer and send/stop controls are above the keyboard without the statistics row. Choose one or more images, continue typing without dragging the page back into view, then dismiss the keyboard and confirm the statistics row returns. Repeat in Safari and from the home-screen installation if used.
5. Open a configured Port Forward service on each computer and confirm the downstream application renders.
