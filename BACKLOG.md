# Backlog

- Autostart: writes an unquoted Run value. Consider quoting it so Electron can
  parse the path back (needs care: changing the value's format on installed
  machines).
- Watch folder with "Move to Uploaded" OFF still ignores files that land while
  the app is closed (1.5.0 offers them only when the setting is on, since with
  it off every old file would be offered again). The confirm list is still
  in memory: Quit asks first, but a Windows shutdown or a crash drops it
  (files stay in the folder). Consider remembering offered files, or
  persisting the list.
- Migration queue: autoResume ignores a persisted paused status (since 1.5.0 the
  tray flyout shows it with a Resume button, so it is no longer silent); history rewrites
  a 5,000-entry file on every update (a leftover .tmp from April suggests atomic
  writes have failed before). Consider capping/archiving history.
- keytar fell back to the electron-store _token on at least one machine, so the
  bearer token is in plaintext in taxone-settings.json. ARCHITECTURE.md claims
  tokens are never plaintext on disk. Find out why the fallback fired.
- Desktop consent screen lists "Scan documents" and "Print files" permissions for
  Phase 2/3 features that do not exist yet. The page is in the web repo
  (abr9t/taxone resources/views/desktop/authorize.blade.php): fix it there.
- App icons (assets/) still show the TaxOne "T".
- preload.js defines searchClients twice in the window.taxone bridge (identical,
  so harmless, but the second silently wins).
- uploader.js requires form-data, which package.json does not declare; it only
  arrives as a transitive dependency of axios. Declare it.
- Route API requests through Electron's net module (Chromium stack: Windows
  certificate store and system proxy), so firms whose network re-signs TLS work
  without IT exempting the host. Until then such networks get the "could not
  verify the security certificate" message. A later Electron on Node >= 23.8
  could alternatively use --use-system-ca.
- cross-env is an unused devDependency since npm run dev moved to
  scripts/dev.js. Remove it (lockfile change).
- Server allowlist: only single-label https://<firm>.quework.app is accepted.
  A firm on a custom domain or any other host is signed out on upgrade (host
  and token removed) and cannot sign in until a release widens the allowlist.
  Widen it, or support per-firm custom domains, before onboarding such a firm.
- Gate startWatching() on a valid stored host. After startup rejects the host,
  Settings > Save still starts the watcher. It sends nothing today (upload and
  search refuse with E_NOT_AUTHENTICATED), but files get enqueued into a
  confirm window that cannot upload them.
- test/dev-launcher.test.js couldInclude() only looks at a glob's first path
  segment, so a brace glob such as {src,scripts}/**/* in electron-builder.yml
  files: would package scripts/dev.js without failing the test. Expand braces,
  or match with a real glob library.
- The startup `delete process.env.NODE_TLS_REJECT_UNAUTHORIZED` in main.js has
  no test of its own; the pinned agent covers the API client either way. Add
  one that loads main.js with the variable set and checks it is gone and
  logged.
- scripts/dev.js sets NODE_ENV=development, which nothing in the app reads.
  Drop it, or use it.
- Code signing (deferred, see ARCHITECTURE.md "Code signing — deferred").
  Unsigned updates are trusted on GitHub account security and the release
  pipeline alone. Revisit when installs grow past a handful of firms or a
  second maintainer gets write access: Azure Trusted Signing (key not
  exportable) or an OV certificate on a hardware token; electron-builder then
  writes publisherName and electron-updater refuses installers from anyone
  else. Plan the first signed release: it is installed by apps whose
  app-update.yml has no publisherName yet.
- An install that is never quit never installs an update: Windows shutdown
  does not emit quit, and nothing restarts on its own. If installs lag,
  consider installing a downloaded update at the next launch, before the
  queue resumes.
- The tag build is a fresh build of the tested commit, not the tested bytes.
  Consider promoting the dry-run artifact (or comparing its sha512 with the
  tag build's latest.yml) so the installer that ships is the one tested.
- npm audit --omit=dev reports five pre-existing advisories this branch does
  not touch: axios (direct), form-data and follow-redirects (via axios),
  fast-uri (via electron-store) and xlsx (direct, no fix upstream). Update
  axios, and replace or contain xlsx (it only writes the queue export).
- Migration queue: a throw from onFileUpdate/onProgress while recording a
  skip or a success (inside _uploadFile's inner try) is treated as an upload
  error: an uploaded file is marked failed, kept out of history, and retried
  if the message looks retryable. Move that bookkeeping out of the upload's
  try. Also, a throw on the retry update skips the back-off (bounded by
  maxRetries).
- Updater: a config.json that cannot be written makes launches look like
  first launches. startUpdates() reads lastLaunchedVersion and then fails
  to record the new one, so if the key was never written every launch is a
  first launch, and after an update every launch of the new version is:
  no check 5 minutes after launch, only the 6-hourly one. Logged as "Could
  not read or record lastLaunchedVersion"; consider recording the version
  somewhere that does not share the store's failure.
- Release workflow: narrow the write token. GH_TOKEN is passed to the
  publish step only, but `contents: write` is granted to the whole publish
  job, so the job token every step can reach is a write token (checkout and
  setup-node take github.token by default; npm ci and npm test run in the
  same job). Split into a read-only build job that uploads the three files
  as an artifact and a write job that only downloads and publishes them.
- Going private needs a new update feed first. Installed apps read app-update.yml
  with provider: github and no token, so a private repo would silently stop all updates
  and break the web app’s /download/ redirect. Before going private, move releases to our 
  own host (for example Cloudflare R2 behind a custom domain such as downloads.quework.app) 
  and ship a version whose app-update.yml points there.
- Intune detection must be by existence, never by version. Detect on the HKCU uninstall 
  key fb2f6324-7194-5753-aa0e-d1c9da0ecd6e. The app updates itself, so a version rule would 
  make Intune reinstall 1.2.0 over newer builds.
- Test-doc hygiene. UPGRADE-TEST.md checks should not be able to print PASS when a step silently
  didn’t run. The old web-request offline check passed while the machine was online (fixed in this PR
  with Test-NetConnection). Review the remaining PASS lines for the same flaw.
- 429 back-off: the queue waits for Retry-After as a whole but keeps its
  concurrency (1 today). If concurrency is ever raised, lower it after a 429.
- Tray flyout follow-ups: no per-file progress bar for a single large upload;
  the flyout is not shown on macOS-style menu bars (no mac build is made).
- "Print to Quework": a virtual printer that drops a PDF into the watch folder.
  Needs a printer driver or port monitor; an installer change and probably code
  signing first.
