# Android push notifications

Android notifications go through Firebase Cloud Messaging, using a Firebase project you own. Without
one, the app and server work as normal but send no Android notifications.

1. In the [Firebase console](https://console.firebase.google.com/), create a project. Google
   Analytics isn't needed.
2. Add an Android app to it with the package name `com.johnbillion.confidence`. Download its
   `google-services.json` and put it at `tauri/gen/android/app/google-services.json` (git ignores
   it). Skip the SDK steps; the build already has them.
3. Rebuild and install the app and open it. It registers for push each time it connects to a
   server.
4. In Project settings → Cloud Messaging, check that "Firebase Cloud Messaging API (V1)" says
   Enabled.
5. In Project settings → Service accounts, click "Generate new private key". Copy the file to the
   server and install it there:

   ```sh
   node server/bin/confidence.js push-key ~/Downloads/your-project-firebase-adminsdk-*.json
   ```

   This checks the file, installs it readable only by you, and sends a test notification to your
   phone. No restart is needed. Then delete the downloaded file. The key is like a password: it can
   send messages to every device registered in the project.

Settings in every app say under the notifications setting whether push is set up on the server.
