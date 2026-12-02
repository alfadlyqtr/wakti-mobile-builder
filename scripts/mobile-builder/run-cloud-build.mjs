#!/usr/bin/env node
/**
 * Wakti Cloud Mobile App Builder Worker (macOS Xcode -> TestFlight & Linux Gradle -> Google Play).
 * Claims a single-use job from `project-app-package`, builds a real Capacitor 6 native app,
 * signs with persistent project credentials, uploads artifacts to Wakti private storage,
 * and submits directly to Apple App Store Connect (TestFlight) / Google Play Console.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";

const BUILD_ID = process.env.WAKTI_BUILD_ID || "";
const PLATFORM = (process.env.WAKTI_PLATFORM || "").toLowerCase();
const CLAIM_TOKEN = process.env.WAKTI_CLAIM_TOKEN || "";
const API_URL = process.env.WAKTI_API_URL || "";
const ANON_KEY = process.env.WAKTI_ANON_KEY || "";
const RUN_ID = process.env.GITHUB_RUN_ID || process.env.CM_BUILD_ID || "";

if (!BUILD_ID || !CLAIM_TOKEN || !API_URL || (PLATFORM !== "ios" && PLATFORM !== "android")) {
  console.error("Missing required WAKTI_* environment variables");
  process.exit(1);
}

function maskSecret(val) {
  if (!val || typeof val !== "string") return;
  for (const line of val.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length >= 6) console.log(`::add-mask::${trimmed}`);
  }
}

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    cwd: opts.cwd || process.cwd(),
    env: { ...process.env, ...(opts.env || {}) },
    encoding: "utf8",
  });
  if (res.status !== 0 && !opts.allowFail) {
    const tail = opts.capture ? `${res.stdout || ""}\n${res.stderr || ""}`.slice(-1800) : "";
    throw new Error(`Command "${cmd} ${args[0] || ""}" exited with code ${res.status}${tail ? `: ${tail}` : ""}`);
  }
  return res;
}

async function postApi(body) {
  const headers = { "Content-Type": "application/json" };
  if (ANON_KEY) {
    headers["Authorization"] = `Bearer ${ANON_KEY}`;
    headers["apikey"] = ANON_KEY;
  }
  const res = await fetch(API_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `API HTTP ${res.status}`);
  }
  return json;
}

async function uploadToSignedUrl(signedUrl, filePath, contentType) {
  if (!signedUrl || !fs.existsSync(filePath)) return false;
  const bytes = fs.readFileSync(filePath);
  const res = await fetch(signedUrl, {
    method: "PUT",
    headers: { "Content-Type": contentType, "x-upsert": "true" },
    body: bytes,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Artifact upload failed (${res.status}): ${txt.slice(0, 200)}`);
  }
  return true;
}

async function downloadFile(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
}

async function main() {
  let callbackToken = "";
  const report = async (status, stepMessage, extra = {}) => {
    if (!callbackToken) return;
    try {
      await postApi({
        action: "runner_update_job",
        buildId: BUILD_ID,
        callbackToken,
        status,
        stepMessage,
        workflowRunId: RUN_ID,
        ...extra,
      });
    } catch (e) {
      console.warn("Progress update warning:", e.message);
    }
  };

  try {
    const claimed = await postApi({
      action: "runner_claim_job",
      buildId: BUILD_ID,
      claimToken: CLAIM_TOKEN,
      workflowRunId: RUN_ID,
    });

    callbackToken = claimed.callbackToken;
    maskSecret(callbackToken);

    const { project, files, meta, credentials, uploadTargets } = claimed;
    if (credentials?.apple) {
      maskSecret(credentials.apple.p8Content);
      maskSecret(credentials.apple.iosCertPrivateKeyPem);
      maskSecret(credentials.apple.issuerId);
      maskSecret(credentials.apple.keyId);
    }
    if (credentials?.google) {
      maskSecret(credentials.google.serviceAccountJson);
    }
    if (credentials?.androidKeystore) {
      maskSecret(credentials.androidKeystore.storePassword);
      maskSecret(credentials.androidKeystore.keyPassword);
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wakti-app-"));
    console.log(`Working directory: ${workDir}`);

    await report("preparing", "Scaffolding native Capacitor 6 project & installing SDKs…");

    for (const [relPath, content] of Object.entries(files || {})) {
      const full = path.join(workDir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(content), "utf8");
    }

    run("npm", ["install", "--no-audit", "--no-fund"], { cwd: workDir });

    // Prepare app icon & splash assets
    const assetsDir = path.join(workDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const rawIcon = path.join(os.tmpdir(), "raw-icon.img");
    await downloadFile(meta.iconUrl, rawIcon);

    if (PLATFORM === "ios") {
      // Apple rejects icons with alpha/transparency (ITMS-90717). Convert via BMP using macOS `sips` to strip alpha cleanly.
      const bmpPath = path.join(os.tmpdir(), "icon-opaque.bmp");
      run("sips", ["-s", "format", "bmp", rawIcon, "--out", bmpPath]);
      run("sips", ["-z", "1024", "1024", "-s", "format", "png", bmpPath, "--out", path.join(assetsDir, "icon-only.png")]);
      fs.copyFileSync(path.join(assetsDir, "icon-only.png"), path.join(assetsDir, "splash.png"));
      if (meta.splashImageUrl) {
        const rawSplash = path.join(os.tmpdir(), "raw-splash.img");
        await downloadFile(meta.splashImageUrl, rawSplash)
          .then(() => {
            run("sips", ["-s", "format", "png", rawSplash, "--out", path.join(assetsDir, "splash.png")]);
          })
          .catch(() => {});
      }

      run("npx", ["cap", "add", "ios"], { cwd: workDir });
      run("npx", [
        "@capacitor/assets",
        "generate",
        "--ios",
        "--iconBackgroundColor",
        meta.backgroundColor || "#0c0f14",
        "--splashBackgroundColor",
        meta.splashBg || "#0c0f14",
      ], { cwd: workDir });

      await report("building", "Configuring iOS permissions, entitlements, and CocoaPods…");

      // Merge Info.plist keys cleanly via Python plistlib
      const infoPlistPath = path.join(workDir, "ios/App/App/Info.plist");
      const mergePayloadPath = path.join(os.tmpdir(), "plist-merge.json");
      fs.writeFileSync(mergePayloadPath, JSON.stringify(meta.infoPlistDict || {}), "utf8");
      execFileSync("python3", [
        "-c",
        `import json, plistlib, sys
plist_path, merge_path = sys.argv[1], sys.argv[2]
with open(plist_path, 'rb') as f:
    pl = plistlib.load(f)
with open(merge_path, 'r', encoding='utf-8') as f:
    additions = json.load(f)
pl.update(additions)
with open(plist_path, 'wb') as f:
    plistlib.dump(pl, f)
`,
        infoPlistPath,
        mergePayloadPath,
      ]);

      // Localized EN & AR InfoPlist.strings + Entitlements
      for (const lang of ["en", "ar"]) {
        const lproj = path.join(workDir, `ios/App/App/${lang}.lproj`);
        fs.mkdirSync(lproj, { recursive: true });
        const content = files[`ios-localization/${lang}.lproj/InfoPlist.strings`];
        if (content) fs.writeFileSync(path.join(lproj, "InfoPlist.strings"), content, "utf8");
      }
      if (files["GoogleService-Info.plist"]) {
        fs.writeFileSync(path.join(workDir, "ios/App/App/GoogleService-Info.plist"), files["GoogleService-Info.plist"], "utf8");
      }
      // Enforce iOS 15.0+ deployment target (prevents Apple ITMS-90068 warning)
      const podfilePath = path.join(workDir, "ios/App/Podfile");
      if (fs.existsSync(podfilePath)) {
        const podfile = fs.readFileSync(podfilePath, "utf8")
          .replace(/platform\s*:ios\s*,\s*'[^']+'/g, "platform :ios, '15.0'");
        fs.writeFileSync(podfilePath, podfile, "utf8");
      }
      const pbxPath = path.join(workDir, "ios/App/App.xcodeproj/project.pbxproj");
      let pbx = fs.readFileSync(pbxPath, "utf8")
        .replace(/IPHONEOS_DEPLOYMENT_TARGET = 1[0-4]\.[0-9]+;/g, "IPHONEOS_DEPLOYMENT_TARGET = 15.0;");
      if (meta.hasEntitlements && files["ios-App.entitlements"]) {
        fs.writeFileSync(path.join(workDir, "ios/App/App/App.entitlements"), files["ios-App.entitlements"], "utf8");
        if (!pbx.includes("CODE_SIGN_ENTITLEMENTS")) {
          pbx = pbx.replace(/INFOPLIST_FILE = App\/Info\.plist;/g, "INFOPLIST_FILE = App/Info.plist;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;");
        }
      }
      fs.writeFileSync(pbxPath, pbx, "utf8");

      run("npx", ["cap", "sync", "ios"], { cwd: workDir });

      await report("signing", "Provisioning Apple Distribution certificate & profile via App Store Connect…");

      const apple = credentials?.apple || {};
      const p8Path = path.join(os.tmpdir(), `AuthKey_${apple.keyId}.p8`);
      const certKeyPath = path.join(os.tmpdir(), "ios_dist_cert_key.pem");
      fs.writeFileSync(p8Path, apple.p8Content, { mode: 0o600 });
      fs.writeFileSync(certKeyPath, apple.iosCertPrivateKeyPem, { mode: 0o600 });

      const ascEnv = {
        APP_STORE_CONNECT_ISSUER_ID: apple.issuerId,
        APP_STORE_CONNECT_KEY_IDENTIFIER: apple.keyId,
        APP_STORE_CONNECT_PRIVATE_KEY: `@file:${p8Path}`,
      };

      // Ensure Bundle ID is registered on Apple Developer Portal
      const listRes = run("app-store-connect", [
        "bundle-ids", "list",
        "--bundle-id-identifier", project.bundleId,
        "--strict-match-identifier",
        "--json",
      ], { cwd: workDir, env: ascEnv, capture: true, allowFail: true });

      let bundleResourceId = "";
      try {
        const parsed = JSON.parse(listRes.stdout || "[]");
        if (Array.isArray(parsed) && parsed[0]?.id) bundleResourceId = parsed[0].id;
      } catch { /* ignore */ }

      if (!bundleResourceId) {
        const created = run("app-store-connect", [
          "bundle-ids", "create",
          project.bundleId,
          "--name", project.name.replace(/[^a-zA-Z0-9 ]/g, " ").trim().slice(0, 45) || "Wakti App",
          "--json",
        ], { cwd: workDir, env: ascEnv, capture: true, allowFail: true });
        try {
          const parsed = JSON.parse(created.stdout || "{}");
          bundleResourceId = parsed?.id || (Array.isArray(parsed) && parsed[0]?.id) || "";
        } catch { /* ignore */ }
      }

      if (bundleResourceId && Array.isArray(meta.iosCapabilities) && meta.iosCapabilities.length > 0) {
        for (const cap of meta.iosCapabilities) {
          run("app-store-connect", [
            "bundle-ids", "enable-capabilities",
            bundleResourceId,
            "--capability", cap,
          ], { cwd: workDir, env: ascEnv, allowFail: true });
        }
      }

      // Auto-bump build number above latest TestFlight build if App Store App ID is known
      let finalBuildNumber = Number(project.buildNumber) || 1;
      if (apple.appStoreAppId && /^\d+$/.test(String(apple.appStoreAppId))) {
        const latestRes = run("app-store-connect", [
          "get-latest-testflight-build-number",
          String(apple.appStoreAppId),
        ], { cwd: workDir, env: ascEnv, capture: true, allowFail: true });
        const latestNum = parseInt(String(latestRes.stdout || "").trim(), 10);
        if (Number.isFinite(latestNum) && latestNum >= finalBuildNumber) {
          finalBuildNumber = latestNum + 1;
          execFileSync("python3", [
            "-c",
            `import plistlib, sys
p, b = sys.argv[1], sys.argv[2]
with open(p, 'rb') as f: pl = plistlib.load(f)
pl['CFBundleVersion'] = b
with open(p, 'wb') as f: plistlib.dump(pl, f)`,
            infoPlistPath,
            String(finalBuildNumber),
          ]);
        }
      }

      run("keychain", ["initialize"], { cwd: workDir, env: ascEnv });
      run("app-store-connect", [
        "fetch-signing-files",
        project.bundleId,
        "--type", "IOS_APP_STORE",
        `--certificate-key=@file:${certKeyPath}`,
        "--create",
      ], { cwd: workDir, env: ascEnv });
      run("keychain", ["add-certificates"], { cwd: workDir, env: ascEnv });
      run("xcode-project", ["use-profiles", "--project", "ios/App/App.xcodeproj"], { cwd: workDir, env: ascEnv });

      await report("building", "Archiving & compiling signed iOS release (.IPA) with Xcode…");
      run("xcode-project", [
        "build-ipa",
        "--workspace", "ios/App/App.xcworkspace",
        "--scheme", "App",
      ], { cwd: workDir, env: ascEnv });

      const ipaDir = path.join(workDir, "build/ios/ipa");
      const ipaFile = fs.readdirSync(ipaDir).find((f) => f.endsWith(".ipa"));
      if (!ipaFile) throw new Error("Xcode archive succeeded, but no .ipa file was produced");
      const ipaFullPath = path.join(ipaDir, ipaFile);

      if (uploadTargets?.ipaUploadUrl) {
        await uploadToSignedUrl(uploadTargets.ipaUploadUrl, ipaFullPath, "application/octet-stream");
      }

      let storeSubmitted = false;
      let storeDetail = "Signed .IPA built and ready to download.";
      if (claimed.uploadToStore !== false) {
        await report("uploading", "Uploading signed .IPA directly to Apple App Store Connect & TestFlight…");
        run("app-store-connect", [
          "publish",
          "--path", ipaFullPath,
          "--max-find-build-wait", "1",
        ], { cwd: workDir, env: ascEnv });
        storeSubmitted = true;
        storeDetail = `Uploaded to Apple App Store Connect & TestFlight (v${project.version} build ${finalBuildNumber}). Apple processes new builds in ~5–10 minutes.`;
      }

      await report("succeeded", storeDetail, {
        buildNumber: finalBuildNumber,
        ipaStoragePath: uploadTargets?.ipaStoragePath || null,
        storeSubmitted,
        storeTrack: storeSubmitted ? "testflight" : null,
        storeStatusDetail: storeDetail,
      });
      return;
    }

    // =========================================================================
    // ANDROID CAPACITOR 6 NATIVE GRADLE BUILD (.AAB + .APK + GOOGLE PLAY)
    // =========================================================================
    fs.copyFileSync(rawIcon, path.join(assetsDir, "icon-only.png"));
    fs.copyFileSync(rawIcon, path.join(assetsDir, "splash.png"));
    if (meta.splashImageUrl) {
      const splashExt = /\.jpe?g(\?|$)/i.test(meta.splashImageUrl) ? "jpg" : "png";
      const splashTarget = path.join(assetsDir, `splash.${splashExt}`);
      await downloadFile(meta.splashImageUrl, splashTarget)
        .then(() => {
          if (splashExt !== "png" && fs.existsSync(path.join(assetsDir, "splash.png"))) {
            fs.unlinkSync(path.join(assetsDir, "splash.png"));
          }
        })
        .catch(() => {});
    }

    run("npx", ["cap", "add", "android"], { cwd: workDir });
    run("npx", [
      "@capacitor/assets",
      "generate",
      "--android",
      "--iconBackgroundColor",
      meta.backgroundColor || "#0c0f14",
      "--splashBackgroundColor",
      meta.splashBg || "#0c0f14",
    ], { cwd: workDir }).status;

    if (files["google-services.json"]) {
      fs.writeFileSync(path.join(workDir, "android/app/google-services.json"), files["google-services.json"], "utf8");
    }

    // Merge permissions into AndroidManifest.xml
    const manifestPath = path.join(workDir, "android/app/src/main/AndroidManifest.xml");
    let manifestXml = fs.readFileSync(manifestPath, "utf8");
    if (Array.isArray(meta.androidPermissions)) {
      const permLines = meta.androidPermissions
        .filter((p) => !manifestXml.includes(p))
        .map((p) => `    <uses-permission android:name="${p}" />`)
        .join("\n");
      if (permLines) {
        manifestXml = manifestXml.replace("</manifest>", `${permLines}\n</manifest>`);
      }
    }
    if (meta.androidIntentFiltersXml && !manifestXml.includes("android:autoVerify=\"true\"")) {
      manifestXml = manifestXml.replace("</activity>", `${meta.androidIntentFiltersXml}\n        </activity>`);
    }
    fs.writeFileSync(manifestPath, manifestXml, "utf8");

    run("npx", ["cap", "sync", "android"], { cwd: workDir });

    await report("signing", "Preparing persistent Android upload keystore…");
    const ksPath = path.join(os.tmpdir(), "wakti-upload.keystore");
    let ks = credentials?.androidKeystore || null;
    let newlyGeneratedKeystore = null;

    if (ks?.keystoreBase64) {
      fs.writeFileSync(ksPath, Buffer.from(ks.keystoreBase64, "base64"));
    } else {
      const storePassword = Buffer.from(fs.readFileSync("/dev/urandom").subarray(0, 12)).toString("hex");
      const keyPassword = storePassword;
      const alias = "app";
      maskSecret(storePassword);
      run("keytool", [
        "-genkeypair", "-v",
        "-keystore", ksPath,
        "-alias", alias,
        "-keyalg", "RSA",
        "-keysize", "2048",
        "-validity", "10000",
        "-storepass", storePassword,
        "-keypass", keyPassword,
        "-dname", `CN=${(project.name || "App").replace(/[,=]/g, " ")}, OU=Mobile, O=Wakti, C=QA`,
      ]);
      const listOut = run("keytool", ["-list", "-v", "-keystore", ksPath, "-storepass", storePassword], { capture: true });
      const shaMatch = /SHA256:\s*([0-9A-F:]{59,95})/i.exec(listOut.stdout || "");
      const sha256 = shaMatch ? shaMatch[1].toUpperCase() : "";
      ks = { alias, storePassword, keyPassword, sha256 };
      newlyGeneratedKeystore = {
        keystoreBase64: fs.readFileSync(ksPath).toString("base64"),
        storePassword,
        keyPassword,
        alias,
        sha256,
      };
    }

    // Configure versionCode, versionName, and release signingConfig in android/app/build.gradle
    const gradlePath = path.join(workDir, "android/app/build.gradle");
    let gradle = fs.readFileSync(gradlePath, "utf8");
    gradle = gradle
      .replace(/versionCode\s+\d+/, `versionCode ${Number(project.buildNumber) || 1}`)
      .replace(/versionName\s+"[^"]*"/, `versionName "${project.version}"`);

    const signingBlock = `
    signingConfigs {
        release {
            storeFile file("${ksPath.replace(/\\/g, "/")}")
            storePassword "${ks.storePassword}"
            keyAlias "${ks.alias || "app"}"
            keyPassword "${ks.keyPassword}"
        }
    }`;
    gradle = gradle.replace(/buildTypes\s*\{/, `${signingBlock}\n    buildTypes {`);
    gradle = gradle.replace(/(buildTypes\s*\{[\s\S]*?release\s*\{)/, `$1\n            signingConfig signingConfigs.release`);
    fs.writeFileSync(gradlePath, gradle, "utf8");

    await report("building", "Compiling signed Android App Bundle (.AAB) & APK with Gradle…");
    const androidDir = path.join(workDir, "android");
    fs.chmodSync(path.join(androidDir, "gradlew"), 0o755);
    run("./gradlew", ["bundleRelease", "assembleRelease", "--no-daemon"], { cwd: androidDir });

    const aabPath = path.join(androidDir, "app/build/outputs/bundle/release/app-release.aab");
    const apkPath = path.join(androidDir, "app/build/outputs/apk/release/app-release.apk");
    if (!fs.existsSync(aabPath)) throw new Error("Gradle finished without producing app-release.aab");

    await report("uploading", "Uploading signed .AAB & .APK to Wakti & Google Play…");
    if (uploadTargets?.aabUploadUrl) {
      await uploadToSignedUrl(uploadTargets.aabUploadUrl, aabPath, "application/octet-stream");
    }
    if (uploadTargets?.apkUploadUrl && fs.existsSync(apkPath)) {
      await uploadToSignedUrl(uploadTargets.apkUploadUrl, apkPath, "application/vnd.android.package-archive");
    }

    // Let project-app-package finalize keystore storage, live assetlinks.json sync, and Google Play upload
    await postApi({
      action: "runner_finalize_android",
      buildId: BUILD_ID,
      callbackToken,
      workflowRunId: RUN_ID,
      aabStoragePath: uploadTargets?.aabStoragePath || null,
      apkStoragePath: (uploadTargets?.apkStoragePath && fs.existsSync(apkPath)) ? uploadTargets.apkStoragePath : null,
      newKeystore: newlyGeneratedKeystore,
    });
  } catch (err) {
    console.error("Cloud build failed:", err);
    await report("failed", "Build failed", {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }
}

main();
