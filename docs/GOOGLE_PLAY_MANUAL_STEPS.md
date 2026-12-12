# Velox AI — Google Play: manual steps after the P0 code fixes (2026-12-12)

The code changes are in the repo. The items below can only be done from your
accounts (GitHub, Supabase, Vercel, Play Console) and are required before a
Play submission will be accepted. Nothing here needs a secret printed in chat
or committed to git.

## 1. GitHub Actions secrets (upload key signing)

The workflow `.github/workflows/build-apk.yml` now FAILS CLOSED without
upload-key secrets (the old throwaway-key fallback is removed) and builds
both the Play AAB (`bundleRelease`) and the APK, signed with the same key.

Set these repository secrets (Settings -> Secrets and variables -> Actions):

- `KEYSTORE_BASE64` — base64 of your permanent upload keystore (.jks/.p12).
  One-time local command (do not paste the output anywhere public):

  ```sh
  base64 -w 0 android/app/velox-release.jks > keystore.b64
  ```

  then paste the file contents into the GitHub secret. `*.b64`/`*.base64` are
  git-ignored — never commit them. (Legacy `ANDROID_KEYSTORE_BASE64` etc.
  still work during migration; the canonical names above take precedence.)

- `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD` — the matching passwords
  and alias for that same keystore.

Use the SAME keystore that is already on this machine
(`android/app/velox-release.jks`, keystore.properties) so CI, local builds
and `assetlinks.json` all share one identity. If you enroll in Play App
Signing, add the Play-generated SHA-256 fingerprint next to the upload-key
fingerprint in `public/.well-known/assetlinks.json`.

After setting secrets, run the workflow once (Actions tab -> "Build Android
AAB + APK" -> Run workflow) and download the `VeloxAI-release-aab` artifact.

## 2. Verify the AAB before uploading (proves targetSdk + signing)

```sh
# bundletool (download from GitHub releases):
java -jar bundletool.jar validate --bundle=app-release.aab
java -jar bundletool.jar dump manifest --bundle=app-release.aab | grep targetSdk
```

Expected: `targetSdkVersion="36"`, package `com.veloxai.app`, and the signing
certificate SHA-256 `D8:A3:3B:43:...:C0:E2` (the local upload key):

```sh
keytool -list -v -keystore velox-release.jks -alias velox   # same SHA-256
```

Increment `versionCode`/`versionName` in `android/app/build.gradle` for every
new Play upload (Play rejects re-uploads of the same versionCode).

## 3. Supabase migrations to run (SQL Editor or `supabase db push`)

Apply the new migration:

- `supabase/migrations/20261212120000_ai_content_reports.sql`
  (creates `public.ai_content_reports` with owner-insert RLS; clients can
  only insert their own reports; moderators read with service_role in the
  Supabase dashboard -> Table Editor).

Confirm these env vars exist on Vercel (server-only): `SUPABASE_URL`,
`SUPABASE_ANON_KEY` (or `VITE_` variants), `SUPABASE_SERVICE_ROLE_KEY`
(required by `/api/delete-account` and the fail-closed rate-limit RPCs).

## 4. Public URLs to enter in Play Console

After the next Vercel deploy, verify these load without login:

- Privacy policy: https://velox-ai-five.vercel.app/privacy
- Account deletion (web): https://velox-ai-five.vercel.app/delete-account
- Asset links: https://velox-ai-five.vercel.app/.well-known/assetlinks.json

In Play Console, declare (Data safety): account info, messages/content,
photos/files, audio (voice dictation), device IDs (push endpoints +
user_agent), with encryption in transit, deletion via the URL above, and
the processors listed in the privacy policy (Gemini, Cloudflare,
Pollinations fallback, Supabase, Vercel, search/weather providers).
No ads -> declare none.

## 5. In-app flows to smoke-test on a real build

- Register/login, chat, image generate/edit.
- Tap "إبلاغ" (Flag) on an AI text message and on a generated image; confirm
  a row appears in `ai_content_reports` (Supabase dashboard).
- Settings -> "حذف الحساب نهائياً": wrong password must be refused; correct
  password deletes the account; the same credentials must then fail login,
  and `user_chats`/`user_tasks`/`push_subscriptions` rows must be gone
  (cascade).
- Sign out, then confirm background task polling and cloud sync stop.

## 6. Reviewer access

The Android shell loads the hosted web app (`server.url`). Provide Play
Console reviewers with a demo account/instructions (App access page) so the
review can pass the login screen, and confirm they can reach chat, image
generation, reporting and account deletion.

## 7. Optional but recommended before first upload

- Password-reset (forgot password) flow end-to-end (P1 from the audit).
- `POST_NOTIFICATIONS` runtime permission on Android 13+ and an on-device
  push test inside the real AAB shell.
- Store listing assets: screenshots, feature graphic, content rating.
- Replace the Formspree placeholder in `public/delete-account.html` with
  your real support endpoint/mailto (the in-app and logged-in web deletion
  paths work without it).
