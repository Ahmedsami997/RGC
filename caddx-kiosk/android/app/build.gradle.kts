plugins {
    id("com.android.application")
}

val caddxUrl: String = (project.findProperty("caddxUrl") as String?) ?: ""

// Key the app sends to the CaddX AI server (must match CADDX_KIOSK_KEY in Vercel).
// Comes from the CADDX_KIOSK_KEY GitHub secret; empty = no key (server lock off).
// It keeps casual visitors of the web address from using the AI; it is not a strong
// secret (anyone with the APK could read it). Spaces, quotes and odd characters are dropped.
val kioskKey: String = (System.getenv("CADDX_KIOSK_KEY") ?: "")
    .trim().filter { it >= ' ' && it != '"' && it != '\\' }

// Version: CI passes a number that goes up on every build, so screens can tell
// builds apart (shown in the diagnostics line) and Android accepts each as an update.
val buildNumber: Int = System.getenv("CADDX_BUILD_NUMBER")?.toIntOrNull() ?: 7

// The club's own signing key (GitHub secrets, see README). With the same key on
// every build, a new APK installs as an UPDATE: no uninstall, settings and
// permissions are kept. Without it, the build falls back to a throw-away debug key.
fun env(name: String): String? = System.getenv(name)?.takeIf { it.isNotEmpty() }
val keystorePassword: String? = env("CADDX_KEYSTORE_PASSWORD")
val keyAliasName: String? = env("CADDX_KEY_ALIAS")
val keystorePath: String? = env("CADDX_KEYSTORE_FILE")
    ?.takeIf { file(it).exists() && keystorePassword != null && keyAliasName != null }

android {
    namespace = "bh.royalgolfclub.caddx"
    compileSdk = 35

    defaultConfig {
        applicationId = "bh.royalgolfclub.caddx"
        minSdk = 26
        targetSdk = 35
        versionCode = buildNumber
        versionName = "1.7.$buildNumber"
        // Kiosk panels are ARM; leaving out x86 keeps the app smaller.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
        buildConfigField("String", "CADDX_URL", "\"" + caddxUrl.replace("\"", "") + "\"")
        buildConfigField("String", "CADDX_KIOSK_KEY", "\"" + kioskKey + "\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        if (keystorePath != null) {
            create("club") {
                storeFile = file(keystorePath)
                storePassword = keystorePassword
                keyAlias = keyAliasName
                // An unset GitHub secret arrives as an empty string: use the store password then.
                keyPassword = env("CADDX_KEY_PASSWORD") ?: keystorePassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (keystorePath != null) signingConfigs.getByName("club") else signingConfigs.getByName("debug")
        }
    }

    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    // Offline speech recognition (no Google services needed). The English model is
    // downloaded into src/main/assets/model-en-us by the build (see .github/workflows/caddx.yml).
    implementation("com.alphacephei:vosk-android:0.3.75@aar")
    implementation("net.java.dev.jna:jna:5.18.1@aar")
}
