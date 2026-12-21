const express = require('express');
const cors = require('cors');
const multer = require('multer');
const AdmZip = require('adm-zip');
const Jimp = require('jimp');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const ANDROID_HOME = process.env.ANDROID_HOME || '/opt/android-sdk';
const BUILD_TOOLS_DIR = process.env.BUILD_TOOLS_DIR || path.join(ANDROID_HOME, 'build-tools', '34.0.0');
const ANDROID_JAR = process.env.ANDROID_JAR || path.join(ANDROID_HOME, 'platforms', 'android-34', 'android.jar');

function findTool(name, fallbackPaths = []) {
  const candidates = [
    path.join(BUILD_TOOLS_DIR, name),
    path.join(ANDROID_HOME, 'platform-tools', name),
    ...fallbackPaths
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return name;
}

const AAPT2 = findTool('aapt2');
const D8 = findTool('d8');
const ZIPALIGN = findTool('zipalign');
const APKSIGNER = findTool('apksigner');
const KEYTOOL = findTool('keytool', ['/usr/bin/keytool', '/opt/java/openjdk/bin/keytool']);

function sanitizeAppName(rawName) {
  const cleaned = String(rawName || 'MeuApp')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '\\\'')
    .trim();
  return cleaned || 'MeuApp';
}

function sanitizePackageName(appName, rawPackageId = '') {
  const candidate = String(rawPackageId || '').trim().toLowerCase();
  const validPkgRegex = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
  if (validPkgRegex.test(candidate) && candidate.length <= 120) {
    return candidate;
  }

  const slug = String(appName || 'webapp')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
  const safePart = slug && /^[a-z]/.test(slug) ? slug.slice(0, 20) : `app${slug.slice(0, 17) || 'builder'}`;
  return `com.apkbuilder.${safePart}`;
}

function sanitizeVersionCode(rawVersionCode) {
  const parsed = parseInt(String(rawVersionCode || '1'), 10);
  if (Number.isInteger(parsed) && parsed > 0) {
    return String(parsed);
  }
  return '1';
}

function sanitizeVersionName(rawVersionName) {
  const cleaned = String(rawVersionName || '1.0')
    .replace(/["'<>]/g, '')
    .trim();
  return cleaned || '1.0';
}

function ensureKeystore(workDir) {
  if (process.env.KEYSTORE_BASE64 && process.env.KEYSTORE_PASSWORD && process.env.KEY_ALIAS) {
    const ksPath = path.join(workDir, 'release.keystore');
    fs.writeFileSync(ksPath, Buffer.from(process.env.KEYSTORE_BASE64, 'base64'));
    return {
      keystorePath: ksPath,
      storePass: process.env.KEYSTORE_PASSWORD,
      keyAlias: process.env.KEY_ALIAS,
      keyPass: process.env.KEY_PASSWORD || process.env.KEYSTORE_PASSWORD
    };
  }

  const ksPath = path.join(workDir, 'debug.keystore');
  const storePass = 'android';
  const keyAlias = 'androiddebugkey';
  const keyPass = 'android';

  execFileSync(KEYTOOL, [
    '-genkeypair',
    '-v',
    '-keystore', ksPath,
    '-storepass', storePass,
    '-alias', keyAlias,
    '-keypass', keyPass,
    '-keyalg', 'RSA',
    '-keysize', '2048',
    '-validity', '10000',
    '-dname', 'CN=APK Builder,OU=Dev,O=Railway,L=Mafra,ST=SC,C=BR'
  ], { stdio: 'pipe' });

  return { keystorePath: ksPath, storePass, keyAlias, keyPass };
}

function writeAssets(assetsDir, req) {
  fs.mkdirSync(assetsDir, { recursive: true });

  if (req.files && req.files.htmlZip && req.files.htmlZip[0]) {
    const zip = new AdmZip(req.files.htmlZip[0].buffer);
    zip.extractAllTo(assetsDir, true);
    if (!fs.existsSync(path.join(assetsDir, 'index.html'))) {
      const entries = zip.getEntries().filter((e) => !e.isDirectory && e.entryName.toLowerCase().endsWith('.html'));
      if (entries.length > 0) {
        const firstHtml = fs.readFileSync(path.join(assetsDir, entries[0].entryName));
        fs.writeFileSync(path.join(assetsDir, 'index.html'), firstHtml);
      }
    }
    return;
  }

  let htmlContent = '';
  if (req.files && req.files.htmlFile && req.files.htmlFile[0]) {
    htmlContent = req.files.htmlFile[0].buffer.toString('utf8');
  } else if (typeof req.body?.htmlContent === 'string') {
    htmlContent = req.body.htmlContent;
  } else if (typeof req.body?.html === 'string') {
    htmlContent = req.body.html;
  }

  if (!htmlContent || !htmlContent.trim()) {
    throw new Error('Envie htmlContent/html no corpo ou um arquivo HTML/ZIP.');
  }

  fs.writeFileSync(path.join(assetsDir, 'index.html'), htmlContent, 'utf8');
}

async function writeIconResource(resDir, req) {
  const drawableDir = path.join(resDir, 'drawable');
  fs.mkdirSync(drawableDir, { recursive: true });

  const ICON_SCALE_FACTOR = 0.90;

  const outIconPath = path.join(drawableDir, 'app_icon.png');
  let iconBuffer = null;

  if (req.files && req.files.iconFile && req.files.iconFile[0]) {
    iconBuffer = req.files.iconFile[0].buffer;
  } else if (typeof req.body?.iconBase64 === 'string' && req.body.iconBase64.trim()) {
    const base64Clean = req.body.iconBase64.replace(/^data:image\/[^;]+;base64,/, '').trim();
    if (base64Clean) {
      iconBuffer = Buffer.from(base64Clean, 'base64');
    }
  } else if (typeof req.body?.iconDataUrl === 'string' && req.body.iconDataUrl.trim()) {
    const base64Clean = req.body.iconDataUrl.replace(/^data:image\/[^;]+;base64,/, '').trim();
    if (base64Clean) {
      iconBuffer = Buffer.from(base64Clean, 'base64');
    }
  }

  if (iconBuffer && iconBuffer.length > 0) {
    try {
      const image = await Jimp.read(iconBuffer);
      image.cover(512, 512);
      if (ICON_SCALE_FACTOR !== 1) {
        const scaledW = Math.max(1, Math.round(512 * ICON_SCALE_FACTOR));
        const scaledH = Math.max(1, Math.round(512 * ICON_SCALE_FACTOR));
        image.resize(scaledW, scaledH);

        const canvas = new Jimp(512, 512, 0x000000ff);
        const offsetX = Math.floor((512 - scaledW) / 2);
        const offsetY = Math.floor((512 - scaledH) / 2);
        canvas.composite(image, offsetX, offsetY);
        await canvas.writeAsync(outIconPath);
        return;
      }
      await image.writeAsync(outIconPath);
      return;
    } catch (err) {
      console.warn('[icon] Falha ao processar ícone recebido, tentando gravar buffer direto:', err.message);
      try {
        fs.writeFileSync(outIconPath, iconBuffer);
        return;
      } catch (writeErr) {
        console.warn('[icon] Falha ao gravar buffer direto, usando fallback:', writeErr.message);
      }
    }
  }

  const fallbackImage = new Jimp(512, 512, 0x3b186bff);
  await fallbackImage.writeAsync(outIconPath);
}

async function generateAndroidProject(workDir, appName, packageName, versionCode, versionName, req) {
  const srcDir = path.join(workDir, 'src');
  const pkgPath = path.join(srcDir, ...packageName.split('.'));
  const resDir = path.join(workDir, 'res');
  const valuesDir = path.join(resDir, 'values');
  const mipmapDir = path.join(resDir, 'mipmap-anydpi-v26');
  const assetsDir = path.join(workDir, 'assets');
  const classesDir = path.join(workDir, 'classes');
  const dexDir = path.join(workDir, 'dex');

  fs.mkdirSync(pkgPath, { recursive: true });
  fs.mkdirSync(valuesDir, { recursive: true });
  fs.mkdirSync(mipmapDir, { recursive: true });
  fs.mkdirSync(classesDir, { recursive: true });
  fs.mkdirSync(dexDir, { recursive: true });

  writeAssets(assetsDir, req);
  await writeIconResource(resDir, req);

  fs.writeFileSync(
    path.join(valuesDir, 'strings.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${sanitizeAppName(appName)}</string>
</resources>
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(valuesDir, 'styles.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.App.FullScreen" parent="android:Theme.DeviceDefault.NoActionBar.Fullscreen">
        <item name="android:windowBackground">#12091D</item>
        <item name="android:windowFullscreen">true</item>
        <item name="android:windowContentOverlay">@null</item>
    </style>
</resources>
`,
    'utf8'
  );

  const adaptiveIconXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/app_icon"/>
    <foreground android:drawable="@drawable/app_icon"/>
</adaptive-icon>
`;
  fs.writeFileSync(path.join(mipmapDir, 'ic_launcher.xml'), adaptiveIconXml, 'utf8');
  fs.writeFileSync(path.join(mipmapDir, 'ic_launcher_round.xml'), adaptiveIconXml, 'utf8');

  fs.writeFileSync(
    path.join(workDir, 'AndroidManifest.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${packageName}"
    android:versionCode="${versionCode}"
    android:versionName="${versionName}">

    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="34"/>

    <uses-permission android:name="android.permission.INTERNET"/>
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>

    <application
        android:allowBackup="true"
        android:hardwareAccelerated="true"
        android:icon="@mipmap/ic_launcher"
        android:roundIcon="@mipmap/ic_launcher_round"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:theme="@style/Theme.App.FullScreen"
        android:usesCleartextTraffic="true">

        <activity
            android:name="${packageName}.MainActivity"
            android:configChanges="orientation|screenSize|keyboardHidden|uiMode"
            android:exported="true"
            android:windowSoftInputMode="adjustResize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN"/>
                <category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter>
        </activity>
    </application>
</manifest>
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(pkgPath, 'MainActivity.java'),
    `package ${packageName};

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

public class MainActivity extends Activity {
    private static final int FILE_CHOOSER_REQUEST_CODE = 1001;
    private static final int STUDIO_PHOTO_REQUEST_CODE = 1003;

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private String escapeJsString(String value) {
        if (value == null) return "";
        return value
            .replace("\\\\", "\\\\\\\\")
            .replace("'", "\\\\'")
            .replace("\\r", "\\\\r")
            .replace("\\n", "\\\\n");
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        webView = new WebView(this);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> callback,
                FileChooserParams fileChooserParams
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;

                String mimeType = "*/*";
                if (fileChooserParams != null && fileChooserParams.getAcceptTypes() != null) {
                    for (String t : fileChooserParams.getAcceptTypes()) {
                        if (t != null && t.contains("image")) {
                            mimeType = "image/*";
                            break;
                        }
                    }
                }

                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(mimeType);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                try {
                    startActivityForResult(
                        Intent.createChooser(intent, "Escolher arquivo"),
                        FILE_CHOOSER_REQUEST_CODE
                    );
                    return true;
                } catch (Exception e) {
                    if (filePathCallback != null) {
                        filePathCallback.onReceiveValue(null);
                        filePathCallback = null;
                    }
                    return false;
                }
            }
        });

        setContentView(webView);
        applyImmersiveMode();
        webView.loadUrl("file:///android_asset/index.html");
    }

    private void launchStudioGalleryPicker() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                Intent pickImages = new Intent("android.provider.action.PICK_IMAGES");
                pickImages.setType("image/*");
                pickImages.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivityForResult(pickImages, STUDIO_PHOTO_REQUEST_CODE);
                return;
            } catch (Exception ignored) {}
        }

        try {
            Intent pickGallery = new Intent(
                Intent.ACTION_PICK,
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            );
            pickGallery.setType("image/*");
            pickGallery.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(pickGallery, STUDIO_PHOTO_REQUEST_CODE);
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                fallback.addCategory(Intent.CATEGORY_OPENABLE);
                fallback.setType("image/*");
                fallback.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivityForResult(
                    Intent.createChooser(fallback, "Escolher foto"),
                    STUDIO_PHOTO_REQUEST_CODE
                );
            } catch (Exception e2) {
                Toast.makeText(
                    MainActivity.this,
                    "Erro ao abrir galeria: " + e2.getMessage(),
                    Toast.LENGTH_LONG
                ).show();
            }
        }
    }

    public class AndroidBridge {
        @JavascriptInterface
        public void pickPhotoForStudio() {
            mainHandler.post(() -> launchStudioGalleryPicker());
        }

        @JavascriptInterface
        public void savePngToGallery(String dataUrl, String fileName) {
            new Thread(() -> {
                try {
                    if (dataUrl == null || dataUrl.trim().isEmpty()) {
                        mainHandler.post(() -> {
                            Toast.makeText(MainActivity.this, "Sem imagem para salvar", Toast.LENGTH_SHORT).show();
                            if (webView != null) {
                                webView.evaluateJavascript(
                                    "if (window.onNativeImageSaved) { window.onNativeImageSaved(false); }",
                                    null
                                );
                            }
                        });
                        return;
                    }

                    String cleanBase64 = dataUrl.contains(",")
                        ? dataUrl.substring(dataUrl.indexOf(",") + 1)
                        : dataUrl;
                    byte[] bytes = Base64.decode(cleanBase64.trim(), Base64.DEFAULT);

                    String safeName = (fileName == null || fileName.trim().isEmpty())
                        ? ("studio_roge_" + System.currentTimeMillis() + ".png")
                        : fileName.trim();
                    if (!safeName.toLowerCase().endsWith(".png")) {
                        safeName += ".png";
                    }

                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Images.Media.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");

                    Uri uri;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        values.put(
                            MediaStore.Images.Media.RELATIVE_PATH,
                            Environment.DIRECTORY_PICTURES + "/StudioRoge"
                        );
                        values.put(MediaStore.Images.Media.IS_PENDING, 1);
                        uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) throw new IllegalStateException("Falha ao criar item na galeria");

                        try (OutputStream out = resolver.openOutputStream(uri)) {
                            if (out == null) throw new IllegalStateException("Stream de saída nulo");
                            out.write(bytes);
                            out.flush();
                        }

                        values.clear();
                        values.put(MediaStore.Images.Media.IS_PENDING, 0);
                        resolver.update(uri, values, null, null);
                    } else {
                        uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) throw new IllegalStateException("Falha ao criar item na galeria");
                        try (OutputStream out = resolver.openOutputStream(uri)) {
                            if (out == null) throw new IllegalStateException("Stream de saída nulo");
                            out.write(bytes);
                            out.flush();
                        }
                    }

                    mainHandler.post(() -> {
                        Toast.makeText(MainActivity.this, "Salvo", Toast.LENGTH_SHORT).show();
                        if (webView != null) {
                            webView.evaluateJavascript(
                                "if (window.onNativeImageSaved) { window.onNativeImageSaved(true); }",
                                null
                            );
                        }
                    });
                } catch (Exception e) {
                    final String errMsg = e.getMessage() != null ? e.getMessage() : "erro ao salvar";
                    mainHandler.post(() -> {
                        Toast.makeText(MainActivity.this, "Erro ao salvar: " + errMsg, Toast.LENGTH_LONG).show();
                        if (webView != null) {
                            webView.evaluateJavascript(
                                "if (window.onNativeImageSaved) { window.onNativeImageSaved(false); }",
                                null
                            );
                        }
                    });
                }
            }).start();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode == STUDIO_PHOTO_REQUEST_CODE) {
            if (resultCode == RESULT_OK && data != null) {
                Uri uri = data.getData();
                if (uri == null && data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    uri = data.getClipData().getItemAt(0).getUri();
                }
                if (uri != null) {
                    final Uri finalUri = uri;
                    new Thread(() -> {
                        try {
                            String mimeType = getContentResolver().getType(finalUri);
                            if (mimeType == null || mimeType.isEmpty()) mimeType = "image/jpeg";
                            InputStream in = getContentResolver().openInputStream(finalUri);
                            if (in == null) return;
                            ByteArrayOutputStream out = new ByteArrayOutputStream();
                            byte[] buf = new byte[8192];
                            int n;
                            while ((n = in.read(buf)) != -1) {
                                out.write(buf, 0, n);
                            }
                            in.close();
                            byte[] bytes = out.toByteArray();
                            if (bytes.length > 0) {
                                String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                                String dataUrl = "data:" + mimeType + ";base64," + b64;
                                String safeDataUrl = escapeJsString(dataUrl);
                                mainHandler.post(() -> {
                                    if (webView != null) {
                                        webView.evaluateJavascript(
                                            "if (window.onNativePhotoPicked) { window.onNativePhotoPicked('" + safeDataUrl + "'); }",
                                            null
                                        );
                                    }
                                });
                            }
                        } catch (Exception ignored) {}
                    }).start();
                }
            }
            return;
        }

        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            if (filePathCallback == null) return;
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            if (results == null && resultCode == RESULT_OK && data != null && data.getData() != null) {
                results = new Uri[] { data.getData() };
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    private void applyImmersiveMode() {
        View decorView = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            decorView.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_FULLSCREEN
            );
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveMode();
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
`,
    'utf8'
  );

  return { srcDir, resDir, assetsDir, classesDir, dexDir };
}

function collectJavaFiles(dir) {
  let results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(collectJavaFiles(full));
    } else if (entry.name.endsWith('.java')) {
      results.push(full);
    }
  }
  return results;
}

function collectClassFiles(dir) {
  let results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(collectClassFiles(full));
    } else if (entry.name.endsWith('.class')) {
      results.push(full);
    }
  }
  return results;
}

async function compileApk(workDir, appName, packageId, req) {
  const packageName = sanitizePackageName(appName, packageId);
  const versionCode = sanitizeVersionCode(req.body?.versionCode);
  const versionName = sanitizeVersionName(req.body?.versionName);
  const { srcDir, resDir, assetsDir, classesDir, dexDir } = await generateAndroidProject(
    workDir,
    appName,
    packageName,
    versionCode,
    versionName,
    req
  );

  const compiledResZip = path.join(workDir, 'compiled_res.zip');
  const unsignedApk = path.join(workDir, 'app-unsigned.apk');
  const alignedApk = path.join(workDir, 'app-aligned.apk');
  const signedApk = path.join(workDir, 'app-release.apk');

  execFileSync(AAPT2, [
    'compile',
    '--dir', resDir,
    '-o', compiledResZip
  ], { stdio: 'pipe' });

  execFileSync(AAPT2, [
    'link',
    '-o', unsignedApk,
    '-I', ANDROID_JAR,
    '--manifest', path.join(workDir, 'AndroidManifest.xml'),
    '-A', assetsDir,
    '--java', srcDir,
    '--auto-add-overlay',
    compiledResZip
  ], { stdio: 'pipe' });

  const javaFiles = collectJavaFiles(srcDir);
  execFileSync('javac', [
    '-source', '17',
    '-target', '17',
    '-encoding', 'UTF-8',
    '-cp', ANDROID_JAR,
    '-d', classesDir,
    ...javaFiles
  ], { stdio: 'pipe' });

  const classFiles = collectClassFiles(classesDir);
  execFileSync(D8, [
    '--lib', ANDROID_JAR,
    '--output', dexDir,
    ...classFiles
  ], { stdio: 'pipe' });

  const apkZip = new AdmZip(unsignedApk);
  const dexPath = path.join(dexDir, 'classes.dex');
  apkZip.addFile('classes.dex', fs.readFileSync(dexPath));
  apkZip.writeZip(unsignedApk);

  execFileSync(ZIPALIGN, [
    '-f',
    '-p',
    '4',
    unsignedApk,
    alignedApk
  ], { stdio: 'pipe' });

  const signer = ensureKeystore(workDir);
  execFileSync(APKSIGNER, [
    'sign',
    '--ks', signer.keystorePath,
    '--ks-key-alias', signer.keyAlias,
    '--ks-pass', `pass:${signer.storePass}`,
    '--key-pass', `pass:${signer.keyPass}`,
    '--out', signedApk,
    alignedApk
  ], { stdio: 'pipe' });

  return signedApk;
}

app.get('/', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'apk-builder',
    timestamp: new Date().toISOString()
  });
});

app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

app.post(
  '/build',
  upload.fields([
    { name: 'htmlFile', maxCount: 1 },
    { name: 'htmlZip', maxCount: 1 },
    { name: 'iconFile', maxCount: 1 }
  ]),
  async (req, res) => {
    const buildId = crypto.randomBytes(6).toString('hex');
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `apk-${buildId}-`));

    try {
      const appName = req.body?.appName || req.body?.name || 'MeuApp';
      const packageId = req.body?.packageId || '';
      const signedApkPath = await compileApk(workDir, appName, packageId, req);
      const safeFileName = `${String(appName).replace(/[^a-zA-Z0-9_-]/g, '_') || 'app'}.apk`;

      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);

      const apkBuffer = fs.readFileSync(signedApkPath);
      fs.rmSync(workDir, { recursive: true, force: true });
      return res.status(200).send(apkBuffer);
    } catch (err) {
      fs.rmSync(workDir, { recursive: true, force: true });
      console.error(`[build:${buildId}] Erro:`, err);
      return res.status(500).json({
        error: 'Falha ao compilar o APK.',
        details: err.message
      });
    }
  }
);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`apk-builder a correr na porta ${PORT}`);
});
