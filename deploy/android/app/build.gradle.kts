plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.conclavehub"
    compileSdk {
        version = release(37) { minorApiLevel = 2 } // Compose 1.13 needs 37.1+
    }

    defaultConfig {
        applicationId = "dev.conclavehub"
        minSdk = 29 // Android 10, no Google services
        targetSdk = 37
        versionCode = 4
        versionName = "0.4.0"
    }

    signingConfigs {
        val ksPath = System.getenv("CONCLAVEHUB_KEYSTORE_PATH")
        if (!ksPath.isNullOrBlank()) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = System.getenv("CONCLAVEHUB_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("CONCLAVEHUB_KEY_ALIAS")
                keyPassword = System.getenv("CONCLAVEHUB_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            // Uses release keystore when CONCLAVEHUB_KEYSTORE_PATH is set (CI / Play Store), else debug key for local sideloading.
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("sideload") {
            dimension = "distribution"
            buildConfigField("boolean", "OTA_ENABLED", "true")
        }
        create("play") {
            dimension = "distribution"
            buildConfigField("boolean", "OTA_ENABLED", "false")
        }
    }

    // libtermux.so only backs TerminalSession (local process spawn), which this app never uses.
    packaging { jniLibs { excludes += "**/libtermux.so" } }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.11.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
    implementation("com.github.termux.termux-app:terminal-view:v0.118.3")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0") // QR scanner without Google services
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
