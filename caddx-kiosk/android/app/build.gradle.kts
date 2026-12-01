plugins {
    id("com.android.application")
}

val caddxUrl: String = (project.findProperty("caddxUrl") as String?) ?: ""

android {
    namespace = "bh.royalgolfclub.caddx"
    compileSdk = 35

    defaultConfig {
        applicationId = "bh.royalgolfclub.caddx"
        minSdk = 26
        targetSdk = 35
        versionCode = 6
        versionName = "1.6.0"
        // Kiosk panels are ARM; leaving out x86 keeps the app smaller.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
        buildConfigField("String", "CADDX_URL", "\"" + caddxUrl.replace("\"", "") + "\"")
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Signed with the debug key so the APK installs directly on the kiosk.
            // For Play Store distribution, replace with your own signing config.
            signingConfig = signingConfigs.getByName("debug")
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
