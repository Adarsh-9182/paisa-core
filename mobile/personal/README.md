# AskPaisaAI mobile

The Android and iOS apps package the personal finance workspace, including the rupee calculators and CSV statement parser. The same screens are installable as a web app at `/mobile/index.html`. Transactions, savings goals and the financial profile are stored locally for each installation.

## Build

From the repository root, run the following commands with Node.js 22 or newer.

```sh
npm ci
cd mobile/personal
npm ci
npm run sync
```

Open the Android project with `npm run android`, or use Java 21 and Android SDK 35 to run `./gradlew assembleDebug` in `android/`. The APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`.

Open the iOS project with `npm run ios` on a Mac with Xcode installed. Select the App scheme and an iPhone simulator. Installing a native build on a physical iPhone requires configuring Apple signing in Xcode.

For the web app on iPhone, open the hosted mobile URL in Safari and choose **Share → Add to Home Screen**. Open the app once online to cache the workspace for offline use.
