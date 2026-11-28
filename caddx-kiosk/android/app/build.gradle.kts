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
        versionCode = 1
        versionName = "1.0.0"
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
